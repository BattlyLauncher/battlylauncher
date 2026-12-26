const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve, dirname, basename } = require('node:path');
const AdmZip = require('adm-zip');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');
const { spawn } = require('node:child_process');
const {
  SodiumDriverMonitor,
  stopForSodiumRepair,
} = require('../dist/main/minecraft/sodium-driver-monitor');
const {
  detectSodiumDriverFailure,
  driverDownloadPage,
} = require('../dist/shared/minecraft/sodium-driver');
const { formatLog4jText, Log4jLogDecoder } = require('../dist/shared/minecraft/log4j-log');

async function fixture(t, content) {
  const root = await mkdtemp(join(tmpdir(), 'battly-diagnosis-'));
  assert.equal(resolve(dirname(root)), resolve(tmpdir()));
  assert(basename(root).startsWith('battly-diagnosis-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  await mkdir(join(root, 'mods'));
  const log = join(root, 'launch.log');
  await writeFile(log, content);
  const service = new CrashAnalysisService(
    { snapshot: async () => ({ runtime: { ramMaxGb: 4 } }) },
    {},
  );
  const analyze = (overrides = {}) =>
    service.analyze({
      exit: { code: 1, signal: null },
      gameDirectory: root,
      instanceId: null,
      launchLogPath: log,
      launchStartedAt: Date.now() - 1000,
      ...overrides,
    });
  return { root, log, service, analyze };
}
const ids = (report) => report.issues.map((issue) => issue.id);
function jar(path, entries) {
  const zip = new AdmZip();
  for (const [name, value] of Object.entries(entries)) zip.addFile(name, Buffer.from(value));
  zip.writeZip(path);
}

const sodiumDriverLog = `2026-12-21T22:37:23.813Z   <log4j:Event logger="Sodium-EarlyDriverScanner" timestamp="1797892643811" level="ERROR" thread="Render thread">
2026-12-21T22:37:23.813Z     <log4j:Message><![CDATA[The game failed to start because the currently installed Intel Graphics Driver is not compatible.
2026-12-21T22:37:23.814Z Installed version: 10.18.10.4252
2026-12-21T22:37:23.814Z Required version: 10.18.10.5161 (or newer)
2026-12-21T22:37:23.814Z For more information, please see: [REDACTED_URL]
2026-12-21T22:37:23.814Z   </log4j:Event>`;
test('Sodium rejecting Intel graphics is fatal even on exit 0 and only disables the actual mod', async (t) => {
  const f = await fixture(
    t,
    'Caused by: java.io.IOException: No space left on device\n' + sodiumDriverLog,
  );
  const target = join(f.root, 'mods', 'renamed.jar');
  jar(target, { 'fabric.mod.json': JSON.stringify({ id: 'sodium' }) });
  const original = await readFile(target);
  const companion = join(f.root, 'mods', 'sodium-extra.jar');
  jar(companion, {
    'fabric.mod.json': JSON.stringify({ id: 'sodium-extra', depends: { sodium: '*' } }),
  });
  const report = await f.analyze({ exit: { code: 0, signal: null } });
  const issue = report.issues[0];
  assert.equal(issue.id, 'sodium-driver');
  assert.equal(issue.severity, 'critical');
  assert.equal(issue.driver.vendor, 'intel');
  assert.equal(issue.driver.installed, '10.18.10.4252');
  assert.equal(issue.driver.required, '10.18.10.5161');
  assert.match(report.rawLog, /Intel Graphics Driver/);
  assert.match(issue.evidence[0].line, /Intel Graphics Driver/);
  assert.deepEqual(
    issue.repairs.map((entry) => entry.kind),
    ['disable-mod'],
  );
  assert.equal(issue.repairs[0].label, 'Desactivar Sodium');
  const applied = await f.service.apply(report.id, issue.repairs[0].id);
  assert.equal(applied.ok, true);
  await assert.rejects(readFile(target), /ENOENT/);
  await readFile(companion);
  assert.equal((await f.service.rollback(applied.repairId)).ok, true);
  assert.deepEqual(await readFile(target), original);
  const second = await f.service.apply(report.id, issue.repairs[0].id);
  assert.equal(second.ok, true);
  await assert.rejects(readFile(target), /ENOENT/);
  await assert.rejects(f.service.apply(report.id, issue.repairs[0].id), /no longer/);
  assert.equal((await f.service.rollback(second.repairId)).ok, true);
  assert.deepEqual(await readFile(target), original);
  await writeFile(target, 'Replaced after undo');
  await assert.rejects(f.service.apply(report.id, issue.repairs[0].id), /cambió/);
  assert.equal(await readFile(target, 'utf8'), 'Replaced after undo');
});
test('a modified Sodium backup cannot be restored or authorize another disable', async (t) => {
  const f = await fixture(t, sodiumDriverLog);
  const target = join(f.root, 'mods', 'renamed.jar');
  jar(target, { 'fabric.mod.json': JSON.stringify({ id: 'sodium' }) });
  const report = await f.analyze();
  const repair = report.issues[0].repairs[0];
  const applied = await f.service.apply(report.id, repair.id);
  const backup = join(f.root, '.battly-crash-backups', report.id, 'mods', 'renamed.jar');
  await writeFile(backup, 'Replaced while disabled');
  await assert.rejects(f.service.rollback(applied.repairId), /cambió/);
  await assert.rejects(f.service.apply(report.id, repair.id), /no longer/);
  await assert.rejects(readFile(target), /ENOENT/);
  assert.equal(await readFile(backup, 'utf8'), 'Replaced while disabled');
});
test('the live driver report is isolated from stale files and validates its own evidence', async (t) => {
  const f = await fixture(t, 'Caused by: java.io.IOException: No space left on device');
  const report = await f.analyze({
    exit: null,
    sodiumDriverLog: sodiumDriverLog + '\naccessToken=secret',
  });
  assert.deepEqual(ids(report), ['sodium-driver']);
  assert.equal(report.exitCode, null);
  assert.doesNotMatch(report.rawLog, /secret|No space left/);
  assert.deepEqual(report.issues[0].repairs, []);
  await writeFile(f.log, sodiumDriverLog);
  assert.equal(
    await f.analyze({
      exit: null,
      sodiumDriverLog: '[Sodium-Workarounds] Intel graphics driver warning',
    }),
    null,
  );
});
test('a live Sodium error produces a usable report before the native dialog closes or XML ends', async (t) => {
  const f = await fixture(t, '');
  const mod = join(f.root, 'mods', 'performance.jar');
  jar(mod, { 'fabric.mod.json': JSON.stringify({ id: 'sodium' }) });
  let report;
  const monitor = new SodiumDriverMonitor(async (sodiumDriverLog) => {
    report = await f.analyze({ exit: null, sodiumDriverLog });
    return !!report;
  });
  for (const line of sodiumDriverLog.split('\n').slice(0, 4)) {
    monitor.observe({ type: 'log', stream: 'game', message: line.slice(25) });
  }
  assert.equal(await monitor.finish(), true);
  assert.equal(report.issues[0].driver.required, '10.18.10.5161');
  const repair = report.issues[0].repairs[0];
  assert.equal(repair.kind, 'disable-mod');
  await writeFile(mod, 'Different file');
  await assert.rejects(f.service.apply(report.id, repair.id), /cambió/);
  assert.equal(await readFile(mod, 'utf8'), 'Different file');
});
test('JSONL driver rejection never infers Sodium from a filename or chooses between two owners', async (t) => {
  const content = sodiumDriverLog
    .split('\n')
    .map((line) =>
      JSON.stringify({
        event: { type: 'log', message: line.slice(25) },
      }),
    )
    .join('\n');
  const f = await fixture(t, content);
  jar(join(f.root, 'mods', 'sodium.jar'), {
    'fabric.mod.json': JSON.stringify({ id: 'unrelated' }),
  });
  for (const copies of [0, 2]) {
    for (let i = 0; i < copies; i++) {
      jar(join(f.root, 'mods', `mod-${i}.jar`), {
        'fabric.mod.json': JSON.stringify({ id: 'sodium' }),
      });
    }
    const report = await f.analyze();
    assert.equal(report.issues[0].id, 'sodium-driver');
    assert.deepEqual(report.issues[0].repairs, []);
  }
});
test('a redacted URL can remove the end of a CDATA message without hiding the logger or error', () => {
  const fragment =
    '<log4j:Event logger="Sodium-EarlyDriverScanner" level="ERROR">\n' +
    '<log4j:Message><![CDATA[Driver failure\nSee [REDACTED_URL]';
  for (const suffix of ['', '\n</log4j:Event>']) {
    const text = formatLog4jText(fragment + suffix);
    assert.equal(
      text,
      '[game/ERROR] [Sodium-EarlyDriverScanner] Driver failure\nSee [REDACTED_URL]',
    );
  }
  const decoder = new Log4jLogDecoder();
  assert.deepEqual(decoder.push(fragment), []);
  assert.deepEqual(decoder.push(' details]]></log4j:Message></log4j:Event>'), [
    '[game/ERROR] [Sodium-EarlyDriverScanner] Driver failure\nSee [REDACTED_URL] details',
  ]);
});

test('links come from Battly, not log URLs, and only the old Intel driver gets the 5161 package', () => {
  const intel = detectSodiumDriverFailure(sodiumDriverLog);
  for (const required of ['15.33.53.5161', '10.18.10.5161']) {
    assert.match(
      driverDownloadPage({ ...intel, required }, true),
      /^https:\/\/www\.intel\.la\/.*\/18606\//,
    );
  }
  assert.match(driverDownloadPage({ ...intel, required: null }, false), /download-center/);
  const nvidia = detectSodiumDriverFailure(
    '[Render thread/ERROR] [Sodium-EarlyDriverScanner] The game failed to start because the currently installed NVIDIA Graphics Driver is not compatible.\nInstalled version: 526.11\nRequired version: 536.23 (or newer)\nhttps://example.invalid',
  );
  assert.deepEqual(nvidia, { vendor: 'nvidia', installed: '526.11', required: '536.23' });
  assert.equal(new URL(driverDownloadPage(nvidia, true)).hostname, 'www.nvidia.com');
});

test('regular warnings, incompatible LWJGL, chat and post-startup logs never trigger a live repair', async () => {
  const scanner = '[Sodium-EarlyDriverScanner] ';
  const failure =
    'The game failed to start because the currently installed Intel Graphics Driver is not compatible.';
  for (const text of [
    '[Sodium-Workarounds] You can sometimes fix these issues by upgrading your graphics driver.',
    scanner +
      'The game failed to start because the currently active LWJGL version is not compatible.',
    '[CHAT] ' + scanner + failure,
    scanner + 'warning\n[main/INFO] ' + failure,
  ]) {
    assert.equal(detectSodiumDriverFailure(text), null);
  }
  const monitor = new SodiumDriverMonitor(async () => assert.fail('already rendering'));
  monitor.observe({
    type: 'log',
    stream: 'game',
    message: '[Render thread/INFO] Sound engine started',
  });
  monitor.observe({ type: 'log', stream: 'game', message: sodiumDriverLog });
  assert.equal(await monitor.finish(), false);
});

test('a truncated scanner error shows once even if the native dialog keeps Java alive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered = [];
  const monitor = new SodiumDriverMonitor(async (log) => {
    delivered.push(detectSodiumDriverFailure(log));
    return true;
  });
  for (const message of sodiumDriverLog.split('\n').slice(0, 2)) {
    monitor.observe({ type: 'log', stream: 'game', message });
  }
  assert.equal(monitor.blocked, true);
  t.mock.timers.tick(500);
  assert.deepEqual(delivered, [{ vendor: 'intel', installed: null, required: null }]);
  monitor.observe({ type: 'log', stream: 'game', message: sodiumDriverLog });
  assert.equal(await monitor.finish(), true);
  assert.equal(delivered.length, 1);
});

test('a report not delivered to the renderer still allows normal exit diagnostics', async () => {
  const monitor = new SodiumDriverMonitor(async () => false);
  monitor.observe({ type: 'log', stream: 'game', message: sodiumDriverLog });
  assert.equal(await monitor.finish(), false);
});

test('stopping after confirmation is limited to the exact failed game and waits for its PID', async (t) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  t.after(() => {
    if (child.exitCode === null && !child.killed) child.kill();
  });
  const launchId = Symbol('failed');
  const other = Symbol('unrelated');
  const target = { launchId, pid: child.pid };
  const active = new Map([
    [launchId, {}],
    [other, {}],
  ]);
  const games = new Map([[launchId, { pid: child.pid }]]);
  const neverCancel = () => assert.fail('must not close another game');
  assert.equal(await stopForSodiumRepair(target, active, games, neverCancel), false);
  active.delete(other);
  games.set(launchId, { pid: process.pid });
  assert.equal(await stopForSodiumRepair(target, active, games, neverCancel), false);
  games.set(launchId, { pid: child.pid });
  let stopped = false;
  assert.equal(
    await stopForSodiumRepair(target, active, games, (id) => {
      assert.equal(id, launchId);
      active.clear();
      games.clear();
      setTimeout(() => {
        stopped = child.kill();
      }, 120);
      return true;
    }),
    true,
  );
  assert.equal(stopped, true);
});
