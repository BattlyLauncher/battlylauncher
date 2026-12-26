const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, basename, dirname, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { createHash, randomBytes } = require('node:crypto');
const AdmZip = require('adm-zip');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');
const { configureProtectedData, isEncryptedData } = require('../dist/main/storage/protected-data');
const { ModInstaller } = require('../dist/main/mods/mod-installer');
const { ModBasketInstaller } = require('../dist/main/mods/mod-basket-installer');
const { CurseForgeCatalog } = require('../dist/main/mods/curseforge-catalog');
const { acquireModInstallLock } = require('../dist/main/mods/mod-install-lock');
const { InstanceStore } = require('../dist/main/minecraft/instance-store');
const { InstanceContentService } = require('../dist/main/minecraft/instance-content-service');
const { LocalModStore } = require('../dist/main/mods/local-mod-store');

const request = {
  projectType: 'mod',
  projectId: 'example',
  destinationInstanceId: 'survival',
  loader: 'fabric',
  gameVersion: '1.21',
};
const jar = (id, version = '2.0') => {
  const zip = new AdmZip();
  zip.addFile(
    'fabric.mod.json',
    Buffer.from(JSON.stringify({ schemaVersion: 1, id, name: id, version })),
  );
  return zip.toBuffer();
};

async function fixture(t) {
  const tmp = await fs.mkdtemp(join(tmpdir(), 'battly-instance-restore-'));
  assert.equal(resolve(dirname(tmp)), resolve(tmpdir()));
  assert(basename(tmp).startsWith('battly-instance-restore-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(tmp, 'instance');
  const mods = join(root, 'mods');
  const world = join(root, 'saves', 'Farm', 'level.dat');
  const userData = join(tmp, 'launcher');
  await fs.mkdir(mods, { recursive: true });
  await fs.mkdir(dirname(world), { recursive: true });
  await fs.writeFile(world, 'world');
  await fs.writeFile(join(root, 'options.txt'), 'custom');
  await fs.writeFile(join(mods, 'mine.disabled'), 'mine');
  const state = { directory: root, playing: false };
  configureProtectedData(randomBytes(32), () => false);
  const service = (install = null) =>
    new CrashAnalysisService(
      { snapshot: async () => ({ runtime: { ramMaxGb: 4 } }) },
      {
        readInternal: async () => ({ name: 'Survival', version: request.gameVersion }),
        directoryPathInternal: async (id) => {
          assert.equal(id, request.destinationInstanceId);
          return state.directory;
        },
      },
      install,
      {
        userData,
        isGameDirectory: () => false,
        canModifyMods: () => !state.playing,
      },
    );
  const payloads = { example: jar('example'), common: jar('common') };
  const client = {
    projectVersions: async (id) => [
      {
        id: id + '-v2',
        projectId: id,
        name: id,
        versionNumber: '2.0',
        gameVersions: [request.gameVersion],
        loaders: [request.loader],
        dependencies: id === 'example' ? [{ projectId: 'common', dependencyType: 'required' }] : [],
        files: [
          {
            filename: id + '.jar',
            size: payloads[id].length,
            primary: true,
            sha512: createHash('sha512').update(payloads[id]).digest('hex'),
            url: 'https://cdn.modrinth.com/' + id,
          },
        ],
      },
    ],
    project: async (id) => ({ title: id, serverSide: 'required' }),
  };
  const fetcher = async (url) => new Response(payloads[url.pathname.slice(1)]);
  const install = (download = fetcher, commit = service().modCommit('survival')) =>
    new ModInstaller(client, root, download).install(
      request,
      undefined,
      undefined,
      undefined,
      commit,
    );
  const checkOtherFiles = async () => {
    assert.equal(await fs.readFile(world, 'utf8'), 'world');
    assert.equal(await fs.readFile(join(root, 'options.txt'), 'utf8'), 'custom');
    assert.equal(await fs.readFile(join(mods, 'mine.disabled'), 'utf8'), 'mine');
  };
  return {
    root,
    mods,
    service,
    state,
    install,
    client,
    fetcher,
    payloads,
    userData,
    checkOtherFiles,
  };
}

test('one encrypted restore point survives restart and rolls back replacements and new dependencies together', async (t) => {
  const f = await fixture(t);
  const main = join(f.mods, 'example.jar');
  await fs.writeFile(main, 'original');
  await f.install();
  assert.deepEqual(await fs.readFile(main), f.payloads.example);
  await f.install(async () => {
    throw Error('reused jars should not be downloaded');
  });
  const history = await f.service().getRepairHistory();
  assert.equal(history.length, 1);
  const [entry] = history;
  assert.equal(entry.kind, 'mod-update');
  assert.equal(entry.instanceId, 'survival');
  assert.equal(entry.canUndo, true);
  assert.deepEqual(entry.modNames.sort(), ['common.jar', 'example.jar']);
  assert.ok(isEncryptedData(await fs.readFile(join(f.userData, 'repairs/v1/history.json'))));
  assert.doesNotMatch(
    JSON.stringify(history),
    /battly-instance-restore|gameDirectory|backup|stamp/i,
  );
  const release = acquireModInstallLock(f.root);
  try {
    await assert.rejects(f.service().rollback(entry.repairId), /otra instalación/);
  } finally {
    release();
  }
  assert.equal((await f.service().rollback(entry.repairId)).ok, true);
  assert.equal(await fs.readFile(main, 'utf8'), 'original');
  await assert.rejects(fs.stat(join(f.mods, 'common.jar')), { code: 'ENOENT' });
  assert.equal((await f.service().rollback(entry.repairId)).ok, false);
  await f.checkOtherFiles();
});

test('failed download, concurrent edits and an active game leave no partial changes', async (t) => {
  const f = await fixture(t);
  const dependency = join(f.mods, 'common.jar');
  await fs.writeFile(dependency, 'old');
  await assert.rejects(
    f.install((url) =>
      url.pathname === '/example' ? new Response('', { status: 503 }) : f.fetcher(url),
    ),
    /503/,
  );
  assert.equal(await fs.readFile(dependency, 'utf8'), 'old');
  await assert.rejects(
    f.install(async (url) => {
      if (url.pathname === '/example') await fs.writeFile(dependency, 'newer user file');
      return f.fetcher(url);
    }),
    /cambió/,
  );
  f.state.playing = true;
  await assert.rejects(f.install(), /Minecraft/);
  assert.equal(await fs.readFile(dependency, 'utf8'), 'newer user file');
  await assert.rejects(fs.stat(join(f.mods, 'example.jar')), { code: 'ENOENT' });
  assert.deepEqual(await f.service().getRepairHistory(), []);
  await f.checkOtherFiles();
});

test('basket changes a filename, rolls back a failed commit, then restores both jars after a restart', async (t) => {
  const f = await fixture(t);
  const old = jar('example', '1.0');
  const oldFile = join(f.mods, 'old-example.jar');
  await fs.writeFile(oldFile, old);
  const basket = new ModBasketInstaller(f.client, f.root, undefined, undefined, [], f.fetcher);
  const install = (progress) =>
    basket.install(
      { ...request, projectIds: ['example'] },
      undefined,
      progress,
      undefined,
      f.service().modCommit('survival'),
    );
  await assert.rejects(
    install((event) => {
      if (event.phase === 'installing' && event.current === 1) throw Error('write failed');
    }),
    /write failed/,
  );
  assert.deepEqual(await fs.readFile(oldFile), old);
  assert.deepEqual((await fs.readdir(f.mods)).sort(), ['mine.disabled', 'old-example.jar']);
  assert.deepEqual(await f.service().getRepairHistory(), []);
  assert.deepEqual((await install()).issues, []);
  const [entry] = await f.service().getRepairHistory();
  assert.equal(entry.kind, 'mod-update');
  assert.equal((await f.service().rollback(entry.repairId)).ok, true);
  assert.deepEqual(await fs.readFile(oldFile), old);
  assert.deepEqual((await fs.readdir(f.mods)).sort(), ['mine.disabled', 'old-example.jar']);
  await f.checkOtherFiles();
});

test('CurseForge installation of a new jar is reversible and does not remove any other file', async (t) => {
  const f = await fixture(t);
  const file = {
    id: 100,
    modId: 123,
    fileName: 'example.jar',
    gameId: 432,
    gameVersions: ['1.21', 'Fabric'],
    isAvailable: true,
    fileLength: f.payloads.example.length,
    dependencies: [],
    hashes: [{ algo: 1, value: createHash('sha1').update(f.payloads.example).digest('hex') }],
    downloadUrl: 'https://mediafilez.forgecdn.net/example.jar',
  };
  const catalog = new CurseForgeCatalog('https://example.test/curseforge/', async (url) => {
    if (url.hostname === 'mediafilez.forgecdn.net') return new Response(f.payloads.example);
    const data = url.pathname.endsWith('/file/100')
      ? file
      : { id: 123, name: 'Example', gameId: 432, classId: 6 };
    return Response.json({ success: true, data: { data } });
  });
  await catalog.install(
    { ...request, projectId: 'curseforge-123', versionId: '100' },
    f.root,
    undefined,
    undefined,
    undefined,
    f.service().modCommit('survival'),
  );
  const [entry] = await f.service().getRepairHistory();
  assert.equal(entry.kind, 'mod-install');
  await fs.writeFile(join(f.mods, 'other.jar'), 'user file');
  assert.equal((await f.service().rollback(entry.repairId)).ok, true);
  assert.deepEqual((await fs.readdir(f.mods)).sort(), ['mine.disabled', 'other.jar']);
  await f.checkOtherFiles();
});

test('modified jars, tampered backups, directory changes and junctions block the entire restore', async (t) => {
  const f = await fixture(t);
  const main = join(f.mods, 'example.jar');
  await fs.writeFile(main, 'original');
  await f.install();
  const [entry] = await f.service().getRepairHistory();
  const rollback = () => f.service().rollback(entry.repairId);
  f.state.directory = dirname(f.root);
  await assert.rejects(rollback(), /carpeta/);
  f.state.directory = f.root;
  const archive = join(f.root, '.replaced-mods', entry.reportId);
  const outside = join(dirname(f.root), 'outside');
  await fs.rename(archive, outside);
  await fs.symlink(outside, archive, 'junction');
  await assert.rejects(rollback(), /instancia|simbólicos/);
  await fs.unlink(archive);
  await fs.rename(outside, archive);
  await fs.writeFile(join(archive, 'example.jar'), 'altered');
  await assert.rejects(rollback(), /cambió/);
  assert.deepEqual(await fs.readFile(main), f.payloads.example);
  assert.deepEqual(await fs.readFile(join(f.mods, 'common.jar')), f.payloads.common);
  await fs.writeFile(main, 'user edit');
  await assert.rejects(rollback(), /instalado cambió/);
  assert.equal(await fs.readFile(main, 'utf8'), 'user edit');
  assert.equal((await f.service().getRepairHistory())[0].canUndo, false);
  await f.checkOtherFiles();
});

test('a dependency repair also restores an existing, replaced transitive dependency', async (t) => {
  const f = await fixture(t);
  const old = jar('common', '1.0');
  await fs.writeFile(join(f.mods, 'common.jar'), old);
  await fs.writeFile(join(f.mods, 'owner.jar'), jar('owner', '1.0'));
  const engine = f.service(async ({ commit }) => {
    const result = await f.install(f.fetcher, commit);
    return result.installed.map((name) => join(f.mods, name));
  });
  const log = join(f.root, 'launch.log');
  await fs.writeFile(
    log,
    'Loading Minecraft 1.21 with Fabric Loader 0.16\nHARD_DEP_NO_CANDIDATE owner 1.0 {depends example @ [>=1.0]}',
  );
  const report = await engine.analyze({
    exit: { code: 1, signal: null },
    gameDirectory: f.root,
    instanceId: 'survival',
    launchLogPath: log,
    launchStartedAt: Date.now() - 1000,
  });
  const repair = report.issues
    .flatMap((issue) => issue.repairs)
    .find((fix) => fix.kind === 'install-mod-dependency');
  assert.ok(repair);
  const result = await engine.apply(report.id, repair.id);
  assert.deepEqual(await fs.readFile(join(f.mods, 'common.jar')), f.payloads.common);
  assert.equal((await f.service().getRepairHistory()).length, 1);
  assert.equal((await f.service().rollback(result.repairId)).ok, true);
  assert.deepEqual(await fs.readFile(join(f.mods, 'common.jar')), old);
  await assert.rejects(fs.stat(join(f.mods, 'example.jar')), { code: 'ENOENT' });
  await f.checkOtherFiles();
});

test('successive updates roll back one at a time without making stale restore points valid', async (t) => {
  const f = await fixture(t);
  const mod = join(f.mods, 'example.jar');
  await fs.writeFile(mod, 'original');
  await f.install();
  const intermediate = f.payloads.example;
  f.payloads.example = jar('example', '3.0');
  await f.install();
  const [last, first] = await f.service().getRepairHistory();
  assert.equal(first.canUndo, false);
  await assert.rejects(f.service().rollback(first.repairId), /cambió/);
  assert.equal((await f.service().rollback(last.repairId)).ok, true);
  assert.deepEqual(await fs.readFile(mod), intermediate);
  assert.equal((await f.service().rollback(first.repairId)).ok, true);
  assert.equal(await fs.readFile(mod, 'utf8'), 'original');
  await f.checkOtherFiles();
});

test('archiving, toggling, importing and restoring are mutually exclusive in the same game directory', async (t) => {
  const f = await fixture(t);
  const store = new InstanceStore(join(f.root, 'instances'), join(f.root, 'archive'));
  const { id } = await store.create({ name: 'Isolated', version: '1.21' });
  const content = new InstanceContentService(store);
  const source = join(f.root, 'source.jar');
  await fs.writeFile(source, 'original');
  await content.import(id, 'mods', [source]);
  const directory = await store.directoryPathInternal(id);
  const local = new LocalModStore(join(directory, 'mods'), join(directory, 'archive'));
  const release = acquireModInstallLock(directory);
  try {
    for (const action of [
      () => content.act(id, 'mods', 'source.jar', 'toggle'),
      () => content.import(id, 'mods', [source]),
      () => local.toggle('source.jar'),
      () => local.archive('source.jar'),
      () => store.archive(id),
    ]) {
      await assert.rejects(action(), /otra instalación/);
    }
    assert.equal(await fs.readFile(join(directory, 'mods', 'source.jar'), 'utf8'), 'original');
  } finally {
    release();
  }
  await store.archive(id);
  assert.deepEqual(await store.list(), []);
});
