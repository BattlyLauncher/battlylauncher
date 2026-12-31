const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  utimes,
  rm,
  rename,
  symlink,
  unlink,
} = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve, dirname, basename } = require('node:path');
const AdmZip = require('adm-zip');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');
const { readBoundedRegularFile } = require('../dist/main/files/atomic-file');
const { configureProtectedData, isEncryptedData } = require('../dist/main/storage/protected-data');

async function fixture(t) {
  const tmp = await mkdtemp(join(tmpdir(), 'battly-repair-history-'));
  assert.equal(resolve(dirname(tmp)), resolve(tmpdir()));
  assert(basename(tmp).startsWith('battly-repair-history-'));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const userData = join(tmp, 'launcher');
  const root = join(tmp, 'game');
  const log = join(root, 'launch.log');
  const config = join(root, 'config', 'example.toml');
  await mkdir(join(root, 'mods'), { recursive: true });
  await mkdir(dirname(config));
  await writeFile(config, 'broken config');
  configureProtectedData(randomBytes(32), () => false);
  const state = {
    settings: { runtime: { ramMaxGb: 8, ramMinGb: 2, autoRamEnabled: true } },
    instance: {
      name: 'Test',
      version: '1.21',
      launchProfile: { jvmArgs: '-Dtoken=privateValue -invalidOption', ramMinGb: 1, ramMaxGb: 8 },
    },
    directory: root,
  };
  const restart = (install = null) =>
    new CrashAnalysisService(
      {
        snapshot: async () => state.settings,
        save: async (value) => {
          state.settings = value;
        },
      },
      {
        directoryPathInternal: async () => state.directory,
        readInternal: async () => state.instance,
        update: async (_, value) => {
          state.instance = value;
        },
      },
      install,
      { userData, isGameDirectory: (path) => path === state.directory },
    );
  const analyze = async (service, message, instanceId = null) => {
    await writeFile(log, message);
    return service.analyze({
      exit: { code: 1, signal: null },
      gameDirectory: root,
      instanceId,
      launchLogPath: log,
      launchStartedAt: Date.now() - 1000,
    });
  };
  const mod = async (id) => {
    const zip = new AdmZip();
    zip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ id, name: id, version: '1.0' })));
    const path = join(root, 'mods', id + '.jar');
    await writeFile(path, zip.toBuffer());
    return path;
  };
  return {
    tmp,
    root,
    restart,
    analyze,
    config,
    state,
    mod,
    file: join(userData, 'repairs', 'v1', 'history.json'),
  };
}

async function apply(service, report, kind) {
  const action = report.issues
    .flatMap((issue) => issue.repairs)
    .find((repair) => repair.kind === kind);
  assert.ok(action, kind);
  const result = await service.apply(report.id, action.id);
  assert.ok(result.ok);
  return result.repairId;
}

const configFailure = 'Failed loading config file: config/example.toml';
const memoryFailure = 'Could not reserve enough space for object heap';

const fmlError = [
  'Failed to start FML: com.electronwill.nightconfig.core.io.ParsingException: Not enough data available',
  '\tat com.electronwill.nightconfig.toml.TomlParser.parse(TomlParser.java:62)',
  '\tat net.neoforged.fml.loading.FMLConfig.loadFrom(FMLConfig.java:125)',
].join('\n');

test('NeoForge parser failure offers an opt-in reset of only fml.toml and supports undo', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const file = join(f.root, 'config', 'fml.toml');
  await writeFile(file, '[invalid');
  const report = await f.analyze(service, fmlError, 'demo');
  assert.equal(report.issues[0].id, 'broken-config');
  assert.equal(report.issues[0].repairs[0].label, 'Restablecer fml.toml');
  assert.equal(await readFile(file, 'utf8'), '[invalid');
  const id = await apply(service, report, 'quarantine-file');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal(await readFile(f.config, 'utf8'), 'broken config');
  assert.equal((await f.restart().rollback(id)).ok, true);
  assert.equal(await readFile(file, 'utf8'), '[invalid');
});

test('FML repair distinguishes files written in the same millisecond as the crash log', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const config = join(f.root, 'config', 'fml.toml');
  const log = join(f.root, 'launch.log');
  await writeFile(config, '[invalid');
  await writeFile(log, fmlError);
  const base = Math.floor(Date.now() / 1000) - 1;
  const logged = base + 0.0005;
  await utimes(log, logged, logged);
  for (const [timestamp, expected] of [[logged, 1], [base + 0.0009, 0]]) {
    await utimes(config, timestamp, timestamp);
    const report = await service.analyze({
      exit: { code: 1, signal: null },
      gameDirectory: f.root,
      instanceId: 'demo',
      launchLogPath: log,
      launchStartedAt: base * 1000,
    });
    assert.equal(report.issues[0].id, 'broken-config');
    assert.equal(report.issues[0].repairs.length, expected);
  }
});

test('only a consecutive FML parser stack qualifies, including modular NeoForge 4', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const modular = fmlError.replace(
    'at net.neoforged',
    'at MC-BOOTSTRAP/fml_loader@4.0.45/net.neoforged',
  );
  const report = await f.analyze(service, modular);
  assert.equal(report.issues[0].id, 'broken-config');
  assert.deepEqual(report.issues[0].repairs, []);
  await writeFile(join(f.root, 'config', 'fml.toml'), 'example=true');
  for (const log of [
    '[CHAT] ' + fmlError,
    fmlError.replace('FMLConfig', 'ModConfig'),
    fmlError.replace('at net.', 'other exception\n at net.'),
  ]) {
    assert.ok(
      !(await f.analyze(service, log)).issues.some((issue) => issue.id === 'broken-config'),
    );
  }
});

test('Continuity can be disabled only for its own renderer failure with one local match', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const path = await f.mod('continuity');
  const log =
    'java.lang.NullPointerException: Cannot invoke "net.fabricmc.fabric.api.renderer.v1.Renderer.meshBuilder()" because the return value of "net.fabricmc.fabric.api.renderer.v1.RendererAccess.getRenderer()" is null\n\tat knot//me.pepperbell.continuity.impl.client.ProcessingContextImpl.<init>(ProcessingContextImpl.java:20)';
  for (const unrelated of [
    '[CHAT] ' + log,
    log.replace('pepperbell.continuity', 'example.another'),
  ]) {
    assert.ok(!(await f.analyze(service, unrelated)).issues.some((issue) => issue.repairs.length));
  }
  const report = await f.analyze(service, log);
  assert.equal(report.issues[0].id, 'fabric-missing-renderer');
  assert.equal(report.issues[0].mods[0].id, 'continuity');
  const id = await apply(service, report, 'disable-mod');
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal((await service.rollback(id)).ok, true);
  assert.ok((await readFile(path)).length);
});

test('repair history survives restart, has no logs or paths and records an undo exactly once', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  assert.deepEqual(await service.getRepairHistory(), []);
  const report = await f.analyze(
    service,
    configFailure +
      '\n--accessToken privateValue\n[CHAT] privateMessage\nAuthorization: privateKey\nmail@example.org',
  );
  const exported = service.logForExport(report.id);
  assert.match(exported, /Failed loading config/);
  assert.doesNotMatch(exported, /privateValue|privateMessage|privateKey|mail@example/);
  assert.throws(() => service.logForExport(f.config), /no está disponible/);
  const id = await apply(service, report, 'quarantine-file');
  assert.ok(isEncryptedData(await readFile(f.file)));
  const restarted = f.restart();
  const [entry] = await restarted.getRepairHistory();
  assert.equal(entry.canUndo, true);
  assert.equal(entry.repairId, id);
  assert.equal(entry.reportId, report.id);
  assert.equal(entry.undoneAt, null);
  assert.ok(Number.isFinite(Date.parse(entry.appliedAt)));
  assert.doesNotMatch(
    JSON.stringify(entry),
    /gameDirectory|backup|config\/|private|rawLog|battly-repair-history/,
  );
  assert.equal((await restarted.rollback(id)).ok, true);
  assert.equal(await readFile(f.config, 'utf8'), 'broken config');
  const [undone] = await f.restart().getRepairHistory();
  assert.equal(undone.canUndo, false);
  assert.ok(Number.isFinite(Date.parse(undone.undoneAt)));
  assert.equal((await f.restart().rollback(id)).ok, false);
});

test('undo rechecks changed destinations, backup stamps and the current game directory', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const report = await f.analyze(service, configFailure);
  const id = await apply(service, report, 'quarantine-file');
  const reopened = f.restart();
  f.state.directory = f.tmp;
  assert.equal((await reopened.getRepairHistory())[0].canUndo, false);
  await assert.rejects(reopened.rollback(id), /carpeta/);
  f.state.directory = f.root;
  assert.equal((await reopened.getRepairHistory())[0].canUndo, true);
  await writeFile(f.config, 'regenerated');
  await assert.rejects(reopened.rollback(id), /existe/);
  assert.equal(await readFile(f.config, 'utf8'), 'regenerated');
  await unlink(f.config);
  const backup = join(f.root, '.battly-crash-backups', report.id, 'config', 'example.toml');
  await writeFile(backup, 'modified backup');
  assert.equal((await reopened.getRepairHistory())[0].canUndo, false);
  await assert.rejects(reopened.rollback(id), /cambió/);
  await assert.rejects(readFile(f.config), { code: 'ENOENT' });
});

test('a replaced parent directory cannot redirect a restoration outside the instance', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const report = await f.analyze(service, configFailure);
  const id = await apply(service, report, 'quarantine-file');
  const outside = join(f.tmp, 'outside');
  await rename(dirname(f.config), outside);
  await symlink(outside, dirname(f.config), 'junction');
  await assert.rejects(f.restart().rollback(id), /instancia|simbólicos/);
  await assert.rejects(readFile(join(outside, 'example.toml')), { code: 'ENOENT' });
});

test('global memory undo preserves unrelated settings and refuses a changed minimum or auto mode', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const id = await apply(service, await f.analyze(service, memoryFailure), 'adjust-memory');
  const runtime = f.state.settings.runtime;
  assert.equal(runtime.autoRamEnabled, false);
  const minimum = runtime.ramMinGb;
  runtime.ramMinGb = 0.5;
  await assert.rejects(f.restart().rollback(id), /RAM/);
  runtime.ramMinGb = minimum;
  runtime.autoRamEnabled = true;
  assert.equal((await f.restart().getRepairHistory())[0].canUndo, false);
  runtime.autoRamEnabled = false;
  runtime.windowWidth = 1440;
  assert.ok((await f.restart().rollback(id)).ok);
  assert.deepEqual(f.state.settings.runtime, {
    ramMinGb: 2,
    ramMaxGb: 8,
    autoRamEnabled: true,
    windowWidth: 1440,
  });
});

test('instance JVM and memory repairs can be undone independently without exposing arguments', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const report = await f.analyze(
    service,
    memoryFailure + "\nUnrecognized VM option 'invalidOption'",
    'test',
  );
  const ram = await apply(service, report, 'adjust-memory');
  const jvm = await apply(service, report, 'remove-jvm-argument');
  const entries = await f.restart().getRepairHistory();
  assert.deepEqual(
    entries.map((entry) => entry.repairId),
    [jvm, ram],
  );
  assert.doesNotMatch(JSON.stringify(entries), /privateValue|invalidOption/);
  assert.doesNotMatch(await readFile(f.file, 'utf8'), /privateValue|invalidOption/);
  assert.doesNotMatch((await readBoundedRegularFile(f.file, 65536)).toString(), /privateValue/);
  assert.equal(f.state.instance.launchProfile.jvmArgs, '-Dtoken=privateValue');
  f.state.instance.name = 'Renamed';
  assert.ok((await f.restart().rollback(ram)).ok);
  assert.equal(f.state.instance.name, 'Renamed');
  assert.equal(f.state.instance.launchProfile.ramMaxGb, 8);
  f.state.instance.launchProfile.jvmArgs = '-changed';
  await assert.rejects(f.restart().rollback(jvm), /argumentos/);
  f.state.instance.launchProfile.jvmArgs = '-Dtoken=privateValue';
  assert.ok((await f.restart().rollback(jvm)).ok);
  assert.equal(f.state.instance.launchProfile.jvmArgs, '-Dtoken=privateValue -invalidOption');
});

test('a multi-mod conflict restores all files or none when one destination is occupied', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const first = await f.mod('exampleone');
  const second = await f.mod('exampletwo');
  const report = await f.analyze(
    service,
    [
      'HARD_DEP_INCOMPATIBLE_PRESELECTED exampleone 1.0 {depends minecraft @ [1.20]}',
      'HARD_DEP_INCOMPATIBLE_PRESELECTED exampletwo 1.0 {depends minecraft @ [1.20]}',
    ].join('\n'),
  );
  const id = await apply(service, report, 'resolve-mod-conflict');
  await writeFile(first, 'new');
  await assert.rejects(f.restart().rollback(id), /existe/);
  await assert.rejects(readFile(second), { code: 'ENOENT' });
  await unlink(first);
  assert.ok((await service.rollback(id)).ok);
  const repeated = await apply(service, report, 'resolve-mod-conflict');
  assert.ok((await f.restart().rollback(repeated)).ok);
  assert.ok((await readFile(first)).length > 3);
  assert.ok((await readFile(second)).length > 3);
});

test('dependency undo excludes reused dependencies and leaves modified installs alone', async (t) => {
  const f = await fixture(t);
  const existing = await f.mod('common');
  await f.mod('example');
  const service = f.restart(async () => [existing, await f.mod('required')]);
  const report = await f.analyze(
    service,
    [
      'Loading Minecraft 1.21 with Fabric Loader 0.16',
      'HARD_DEP_NO_CANDIDATE example 1.0 {depends required @ [>=1.0]}',
    ].join('\n'),
  );
  const id = await apply(service, report, 'install-mod-dependency');
  const target = join(f.root, 'mods', 'required.jar');
  assert.ok((await service.rollback(id)).ok);
  await assert.rejects(readFile(target), { code: 'ENOENT' });
  assert.ok((await readFile(existing)).length);
  const again = await apply(service, report, 'install-mod-dependency');
  assert.ok((await service.rollback(again)).ok);
  const last = await apply(service, report, 'install-mod-dependency');
  await writeFile(target, 'changed');
  await assert.rejects(f.restart().rollback(last), /cambió/);
  assert.equal(await readFile(target, 'utf8'), 'changed');
  assert.ok((await readFile(existing)).length);
});

test('active reports can repeat an undone repair unless the user has since changed the target', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const originalArgs = '-invalidOption -Dpath="a  b"  -invalidOption   -Dtoken=privateValue';
  f.state.instance.launchProfile.jvmArgs = originalArgs;
  for (const [kind, message, instanceId, change] of [
    [
      'adjust-memory',
      memoryFailure,
      null,
      () => {
        f.state.settings.runtime.ramMaxGb = 9;
      },
    ],
    [
      'adjust-memory',
      memoryFailure,
      'test',
      () => {
        f.state.instance.launchProfile.ramMinGb = 2;
      },
    ],
    [
      'remove-jvm-argument',
      "Unrecognized VM option 'invalidOption'",
      'test',
      () => {
        assert.equal(f.state.instance.launchProfile.jvmArgs, originalArgs);
        f.state.instance.launchProfile.jvmArgs += ' -addedLater';
      },
    ],
    ['quarantine-file', configFailure, null, () => writeFile(f.config, 'new content')],
  ]) {
    const report = await f.analyze(service, message, instanceId);
    for (let i = 0; i < 2; i++) {
      const id = await apply(service, report, kind);
      if (kind === 'remove-jvm-argument') {
        assert.equal(
          f.state.instance.launchProfile.jvmArgs,
          '-Dpath="a  b"   -Dtoken=privateValue',
        );
      }
      assert.equal((await service.rollback(id)).ok, true);
    }
    await change();
    await assert.rejects(apply(service, report, kind), /cambió|cambiaron/);
  }
  const records = await service.getRepairHistory();
  assert.equal(records.length, 8);
  assert.ok(records.every((entry) => entry.undoneAt && !entry.canUndo));
});

test('an unauthenticated history cannot authorize changes or overwrite the original backup', async (t) => {
  const f = await fixture(t);
  const service = f.restart();
  const report = await f.analyze(service, configFailure);
  const id = await apply(service, report, 'quarantine-file');
  await writeFile(f.file, JSON.stringify({ version: 1, records: [{ repairId: id }] }));
  await assert.rejects(f.restart().rollback(id), /historial/);
  await assert.rejects(readFile(f.config), { code: 'ENOENT' });
  const backup = join(f.root, '.battly-crash-backups', report.id, 'config', 'example.toml');
  assert.equal(await readFile(backup, 'utf8'), 'broken config');
});
