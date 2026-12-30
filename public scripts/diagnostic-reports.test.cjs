const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { LauncherAnalytics } = require('../dist/main/diagnostics/launcher-analytics');
const { DiagnosticReports } = require('../dist/main/diagnostics/diagnostic-reports');
const { operationIncident } = require('../dist/main/diagnostics/operation-incident');
const { defaultPrivacySettings, normalizePrivacySettings } = require('../dist/shared/settings/settings-contract');

const context = (extra = {}) => ({
  privacy: defaultPrivacySettings,
  identity: { userId: 'fixture-account', token: 'fixture-secret-token' },
  diagnosticSubject: 'selected-fixture',
  metadata: {
    launcherVersion: '3.1.2',
    patchVersion: '3.1.2-patch4',
    os: 'Windows',
    osVersion: '10.0.19045',
    architecture: 'x64',
    electronVersion: '43.4.1',
  },
  ...extra,
});
const tick = () => new Promise((resolve) => setImmediate(resolve));
const mockCrash = () => ({
  report: { exitCode: 1, issues: [], rawLog: '', fingerprint: 'fixture-crash-identifier' },
  gameDirectory: 'must-never-leave-the-client',
  version: '1.21.1',
});
const fakeIncident = {
  category: 'wrong-java',
  message: 'Java version not supported',
  game: { version: '1.21.1' },
};
const success = () => Response.json({ success: true, sessionId: 'a'.repeat(24) });
const isReport = (url) => url === 'https://api.battlylauncher.com/api/analytics/diagnostics';

test('migrated settings allow reports by default and respect an explicit opt-out', () => {
  const reports = new DiagnosticReports(async () => assert.fail('unexpected upload'));
  reports.configure(context({ privacy: normalizePrivacySettings({ presenceShareStatus: false }) }));
  assert.ok(reports.capture('mods:install'));
  reports.configure(context({ privacy: normalizePrivacySettings({ diagnosticReportsEnabled: false }) }));
  assert.equal(reports.capture('mods:install'), undefined);
});

test('a Minecraft crash reaches transport once with default settings, a filtered log and a usable manifest', async (t) => {
  const gameDirectory = await fs.mkdtemp(join(tmpdir(), 'battly-diag-'));
  t.after(async () => {
    await fs.rm(join(gameDirectory, 'mods', 'fabric-api-0.123.jar'), { force: true });
    await fs.rm(join(gameDirectory, 'options.txt'), { force: true });
    await fs.rmdir(join(gameDirectory, 'mods'));
    await fs.rmdir(gameDirectory);
  });
  await fs.mkdir(join(gameDirectory, 'mods'));
  await fs.writeFile(join(gameDirectory, 'mods', 'fabric-api-0.123.jar'), '');
  await fs.writeFile(
    join(gameDirectory, 'options.txt'),
    'renderDistance:16\nlastServer:private.example\n',
  );
  const uploads = [];
  const analytics = new LauncherAnalytics(async (url, opts) => {
    if (isReport(url)) uploads.push(JSON.parse(opts.body));
    return success();
  });
  t.after(() => analytics.close());
  analytics.configure(context());
  await tick();
  const launch = analytics.diagnostics.capture('minecraft:start-instance');
  const input = mockCrash();
  input.gameDirectory = gameDirectory;
  input.loader = 'fabric';
  input.report.rawLog =
    '[CHAT] private message\njava.lang.OutOfMemoryError: Java heap space\n    at net.minecraft.RenderEngine.render(RenderEngine.java:123)\n';
  input.report.issues = [
    {
      id: 'java-heap',
      title: 'Minecraft agotó la memoria',
      confidence: 'high',
      severity: 'critical',
      evidence: [],
      repairs: [],
    },
  ];
  launch.minecraft(input);
  launch.failed({ ok: false, code: 'failed' }, 'operation-result');
  for (let i = 0; i < 80 && !uploads.length; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await analytics.flush();
  }
  await analytics.flush();
  assert.equal(uploads.length, 1);
  const [detail] = uploads;
  assert.equal(detail.kind, 'minecraft');
  assert.equal(detail.operation, 'minecraft:crashed');
  assert.equal(detail.category, 'java-heap');
  assert.match(detail.stack, /OutOfMemoryError/);
  assert.ok(detail.game.mods.includes('fabric-api-0.123.jar'));
  assert.ok(detail.game.options.includes('renderDistance=16'));
  assert.doesNotMatch(JSON.stringify(detail), /private|fixture|CHAT|battly-diag-/);
});

test('ordinary telemetry remains independent and cannot send detailed reports without all permissions', async () => {
  let builds = 0;
  const reports = new DiagnosticReports(
    async () => assert.fail('unexpected upload'),
    async () => {
      builds++;
      return fakeIncident;
    },
  );
  for (const field of ['telemetryEnabled', 'analyticsLogsEnabled', 'diagnosticReportsEnabled']) {
    reports.configure(context({ privacy: { ...context().privacy, [field]: false } }));
    assert.equal(reports.capture('mods:install'), undefined);
  }
  for (const input of [
    { identity: null },
    { diagnosticSubject: null },
    { privacy: { telemetryEnabled: true, analyticsLogsEnabled: true } },
  ]) {
    reports.configure(context(input));
    assert.equal(reports.capture('minecraft:start-instance'), undefined);
  }
  reports.configure(context());
  const previous = reports.capture('minecraft:start-instance');
  reports.configure(context({ diagnosticSubject: 'another-microsoft-account' }));
  previous.minecraft(mockCrash());
  previous.failed(new Error('previous'), 'unknown');
  await tick();
  await reports.flush();
  assert.equal(builds, 0);
});

test('send only public mod IDs, categorized exception causes and useful frame locations to the authenticated endpoint', async (t) => {
  const calls = [];
  const analytics = new LauncherAnalytics(async (url, opts) => {
    calls.push({ url, opts });
    return success();
  });
  t.after(() => analytics.close());
  analytics.configure(context());
  await tick();
  const error = new Error('Falló la descarga de la dependencia', {
    cause: Object.assign(new Error('timeout https://private.test/?s=x'), { code: 'ETIMEDOUT' }),
  });
  error.stack = [
    'Error: sensitive header',
    '    at ModInstaller.install (C:\\Users\\Private Name\\app\\mod-installer.js:22:13)',
    '    at Object.dispatch (/home/secret-user/.battly/index.js:18:1)',
    '    [CHAT] private message',
  ].join('\n');
  const capture = analytics.diagnostics.capture('mods:install');
  capture.mod({
    projectId: 'AANobbMI',
    projectType: 'mod',
    gameVersion: '1.21.1',
    loader: 'fabric',
    versionId: 'vxyZZZa0',
    destinationInstanceId: 'private-id',
    destinationWorld: 'private-world',
  });
  capture.failed(error, 'network');
  await analytics.flush();
  await tick();
  const uploads = calls.filter(({ url }) => isReport(url));
  assert.equal(uploads.length, 1);
  const { opts } = uploads[0];
  assert.equal(opts.headers.Authorization, 'Bearer fixture-secret-token');
  assert.equal(opts.redirect, 'error');
  const body = JSON.parse(opts.body);
  assert.match(body.reportId, /^[\da-f-]{36}$/);
  assert.equal(body.kind, 'operation');
  assert.equal(body.code, 'ETIMEDOUT');
  assert.equal(body.category, 'network');
  assert.equal(body.appVersion, '3.1.2');
  assert.equal(body.patch, '3.1.2-patch4');
  assert.equal(body.system.arch, 'x64');
  assert.equal(body.game.loader, 'fabric');
  assert.deepEqual(body.game.options, [
    'provider=modrinth',
    'projectType=mod',
    'projectId=AANobbMI',
    'versionId=vxyZZZa0',
  ]);
  assert.match(body.stack, /ModInstaller.install \(mod-installer\.js:22:13\)/);
  assert.match(body.stack, /Caused by: Error: timeout/);
  assert.doesNotMatch(
    opts.body,
    /fixture|selected|Private Name|secret-user|sensitive header|private|userId|[\\/]{2}/i,
  );
  assert.ok(Buffer.byteLength(opts.body) <= 61440);
});

test('remove paths, credentials, chat, arbitrary data and skip cancellation; errors still preserve code and cause', async () => {
  const uploads = [];
  const reports = new DiagnosticReports(async (body) => uploads.push(body));
  reports.configure(context());
  reports.capture('mods:install').failed(new Error('Aborted'), 'cancelled');
  reports.capture('servers:create').failed(
    {
      ok: false,
      code: 'EACCES',
      message: 'Access denied /home/Private Folder/data/app',
      details: 'not allowed',
    },
    'permission',
  );
  reports
    .capture('auth:start')
    .failed(
      { ok: false, code: 'not-allowed', error: 'private login details' },
      'authentication-result',
    );
  reports
    .capture('mods:import-mrpack')
    .failed(
      { ok: false, message: 'Access failed: Authorization=private', password: 'private' },
      'unknown',
    );
  for (let i = 0; i < 5; i++) {
    await reports.flush();
  }
  assert.equal(uploads.length, 3);
  assert.equal(uploads[0].code, 'EACCES');
  assert.match(uploads[0].message, /Access denied/);
  assert.doesNotMatch(
    JSON.stringify(uploads),
    /private|not.allowed|password|Aborted|home|data\/app/i,
  );
  const failure = new Error('Ошибка '.repeat(1900));
  failure.cause = failure;
  const detail = operationIncident('mods:install', 'unknown', failure, 'secret');
  assert.ok(detail.truncated && detail.message.length <= 1400);
  assert.ok(detail.stack.length <= 9000);
  assert.match(detail.stack, /diagnostic-reports.test.cjs/);
});

test('group bursts before collecting files and keep a slot for Minecraft without duplicate failed IPC', async () => {
  const uploads = [];
  let builds = 0;
  const reports = new DiagnosticReports(
    async (body) => uploads.push(body),
    async () => {
      builds++;
      return fakeIncident;
    },
  );
  reports.configure(context());
  for (let i = 0; i < 2000; i++) {
    reports.capture('mods:install').failed({ ok: false, message: 'Failed' }, 'unknown');
  }
  for (let i = 0; i < 200; i++) {
    reports.capture('other:op-' + i).failed({ ok: false, message: 'Timeout' }, 'network');
  }
  for (let i = 0; i < 10; i++) {
    const capture = reports.capture('minecraft:start-instance');
    capture.minecraft(mockCrash());
    capture.failed({ ok: false }, 'operation-result');
  }
  await tick();
  for (let i = 0; i < 10; i++) {
    await reports.flush();
  }
  assert.equal(builds, 1);
  assert.equal(uploads.length, 4);
  assert.equal(uploads.filter((body) => body.operation === 'mods:install').length, 1);
  assert.deepEqual(
    uploads.filter((body) => body.kind === 'minecraft').map((body) => body.operation),
    ['minecraft:crashed'],
  );
  assert.doesNotMatch(JSON.stringify(uploads), /must-never|start-instance/);
});

test('revocation cancels an active upload, a waiting build and the rest of the queue, even after re-enabling', async () => {
  let release, signal;
  const postCalls = [];
  const reports = new DiagnosticReports(
    (body, s) => {
      signal = s;
      postCalls.push(body);
      return new Promise((resolve, reject) =>
        s.addEventListener('abort', () => reject(Error('aborted')), { once: true }),
      );
    },
    () => new Promise((resolve) => (release = resolve)),
  );
  reports.configure(context());
  const capture = reports.capture('minecraft:start-play-version');
  capture.minecraft(mockCrash());
  reports.capture('mods:install').failed(new Error('failed'), 'unknown');
  reports.capture('servers:create').failed(new Error('failed'), 'unknown');
  await tick();
  const pending = reports.flush();
  await reports.flush();
  assert.equal(postCalls.length, 1);
  reports.configure(
    context({ privacy: { ...context().privacy, diagnosticReportsEnabled: false } }),
  );
  assert.ok(signal.aborted);
  reports.configure(context());
  release(fakeIncident);
  await tick();
  await pending;
  await reports.flush();
  assert.equal(postCalls.length, 1);
});

test('back off a busy server, reuse reportId, stop after three attempts and do not break ordinary telemetry', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const uploads = [],
    metrics = [];
  const analytics = new LauncherAnalytics(async (url, opts) => {
    if (!isReport(url)) {
      metrics.push(url);
      return success();
    }
    uploads.push(JSON.parse(opts.body));
    return new Response('', { status: 429, headers: { 'Retry-After': '100' } });
  });
  t.after(() => analytics.close());
  analytics.configure(context());
  await tick();
  analytics.diagnostics.capture('mods:install').failed(new Error('failed'), 'unknown');
  for (let i = 0; i < 3; i++) {
    await analytics.flush();
    await tick();
    assert.equal(uploads.length, i + 1);
    now += 99000;
    await analytics.flush();
    await tick();
    assert.equal(uploads.length, i + 1);
    now += 35000;
  }
  await analytics.flush();
  await tick();
  assert.equal(uploads.length, 3);
  assert.equal(new Set(uploads.map((u) => u.reportId)).size, 1);
  assert.ok(metrics.some((url) => url.endsWith('/heartbeat')));
});

test('drop oversized payloads, unavailable routes and old reports without a retry storm', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const reports = new DiagnosticReports(
    async (body) => {
      calls.push(body);
      throw { status: 404 };
    },
    async () => ({ ...fakeIncident, log: '🍄'.repeat(20000) }),
  );
  reports.configure(context());
  reports.capture('minecraft:start-instance').minecraft(mockCrash());
  await tick();
  await reports.flush();
  assert.equal(calls.length, 0);
  reports.capture('mods:install').failed({ ok: false }, 'unknown');
  now += 601000;
  await reports.flush();
  assert.equal(calls.length, 0);
  reports.capture('servers:create').failed({ ok: false }, 'unknown');
  await reports.flush();
  assert.equal(calls.length, 1);
  assert.equal(reports.capture('mods:install'), undefined);
});
