const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const sockets = require('socket.io-client');
const { BattlyWorldsService } = require('../dist/main/social/battly-worlds-service');
const { joinWorldsForSupport } = require('../dist/main/social/worlds-support-join');
const { InstanceStore } = require('../dist/main/minecraft/instance-store');
const { CurseForgeModpackInstaller } = require('../dist/main/mods/curseforge-modpack-installer');
const {
  authenticatedCatalogFetch,
  battlyCatalogBase,
} = require('../dist/main/mods/battly-catalog-transport');

const guest = { username: 'guest', token: 'test-only' };
const payload = Buffer.from('mod content');
const mod = {
  kind: 'mod',
  name: 'fabric-api.jar',
  size: payload.length,
  provider: 'modrinth',
  enabled: false,
  url: 'https://cdn.modrinth.com/data/project/versions/id/fabric-api.jar',
  digest: createHash('sha512').update(payload).digest('hex'),
  sha256: createHash('sha256').update(payload).digest('hex'),
};
const draft = { name: 'Local', version: '1.21.1', loader: 'fabric', loaderVersion: '0.16.10' };

async function fixture(t, catalog) {
  const root = await mkdtemp(join(tmpdir(), 'battly-worlds-guest-'));
  const instances = join(root, 'instances');
  const store = new InstanceStore(instances, join(root, 'archive'));
  const id = randomUUID();
  const room = {
    fullCode: 'test-room-code',
    version: 'fabric-loader-0.16.10-1.21.1',
    sharedContent: { version: 1, id, files: [mod] },
  };
  const lookups = [];
  const download = t.mock.fn(async () => new Response(payload));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(sockets, 'io', () =>
    Object.assign(new EventEmitter(), { connect() {}, disconnect() {} }),
  );
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (catalog && url.href.startsWith(battlyCatalogBase().href)) {
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.get('Authorization'), 'Bearer ' + guest.token);
      return catalog(url, init);
    }
    if (url.href === mod.url) return download(init);
    if (url.pathname.endsWith('/nodes')) {
      return Response.json([{ url: 'tcp://worlds.battlylauncher.com:1234' }]);
    }
    if (/\/rooms\/[A-Z0-9]{6}$/.test(url.pathname)) {
      lookups.push([init.method, url.search]);
      if (room.sharedContent && url.searchParams.get('content') !== '1') {
        return Response.json(
          { message: 'Update Battly to join this modded world' },
          { status: 409 },
        );
      }
      return Response.json(room);
    }
    return Response.json({ invites: [] });
  });
  const runtime = {
    connect: t.mock.fn(async () => {}),
    stop: async () => {},
    request: async () => ({ state: 'guest-ok', url: '127.0.0.1:25565' }),
  };
  const downloads = join(root, 'downloads');
  await mkdir(downloads);
  const service = new BattlyWorldsService(runtime, undefined, undefined, {
    downloads,
    contentRoot: () => root,
    curseForge:
      catalog &&
      (() =>
        new CurseForgeModpackInstaller(instances, {
          apiBaseUrl: new URL('curseforge/', battlyCatalogBase()).href,
          fetchImplementation: authenticatedCatalogFetch(async () => guest.token, false, 0),
        })),
  });
  t.after(async () => {
    await service.stop();
    await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  });
  async function enter(code = 'ABC123') {
    const connecting = await service.act(guest, { type: 'join', code });
    assert.equal(connecting.state, 'connecting', connecting.message);
    t.mock.timers.tick(1200);
    const snapshot = await service.snapshot(guest);
    assert.equal(snapshot.state, 'joined', snapshot.message);
    assert.equal(snapshot.code, code);
    assert.equal(snapshot.address, '127.0.0.1:25565');
    return snapshot;
  }
  return {
    service,
    store,
    instances,
    id,
    room,
    enter,
    runtime,
    lookups,
    download,
    downloads,
    root,
  };
}

const manualPayload = Buffer.from('local test file');
const restricted = {
  kind: 'mod',
  name: 'c2me_betterlight-1.0.2-all.jar',
  size: manualPayload.length,
  provider: 'curseforge',
  enabled: false,
  manual: true,
  fileId: 10555676,
  projectId: 1771166,
  slug: 'c2me-better-light-add-on',
  digest: createHash('sha1').update(manualPayload).digest('hex'),
  sha256: createHash('sha256').update(manualPayload).digest('hex'),
};
async function restrictedRoom(t, catalog, file = restricted) {
  const fx = await fixture(t, catalog);
  const { room, service, enter, id } = fx;
  room.sharedContent = { version: 2, id, files: [mod, file] };
  const waiting = Promise.withResolvers();
  service.subscribe((event) => {
    if (event.type === 'content-manual') waiting.resolve(event);
  });
  await enter();
  // The download watcher must see real file-system changes after joining the fake room.
  t.mock.timers.reset();
  return { ...fx, waiting: waiting.promise };
}

function catalogFile(file = restricted, changes = {}) {
  return Response.json({
    data: {
      data: {
        id: file.fileId,
        modId: file.projectId,
        fileName: file.name,
        fileLength: file.size,
        hashes: [{ algo: 1, value: file.digest }],
        downloadUrl: null,
        ...changes,
      },
    },
  });
}

for (const file of [
  restricted,
  { ...restricted, name: 'A resource pack.zip', kind: 'pack', enabled: true, fileId: 3000002 },
]) {
  test(
    'a fresh guest downloads a CurseForge ' + file.kind + ' through Battly Mods without a browser',
    async (t) => {
      const calls = [];
      const catalog = async (url) => {
        calls.push(url.pathname);
        if (url.pathname.endsWith('/file')) {
          const path =
            file.kind === 'mod'
              ? '10555/676/c2me_betterlight-1.0.2-all.jar'
              : '3000/2/A%20resource%20pack.zip';
          assert.equal(
            url.searchParams.get('url'),
            'https://mediafilez.forgecdn.net/files/' + path,
          );
          return new Response(manualPayload);
        }
        return catalogFile(file);
      };
      const { service, store, id, downloads, download } = await restrictedRoom(t, catalog, file);
      const progress = [];
      service.subscribe((event) => {
        if (event.type === 'content-manual') assert.fail('Unexpected manual download');
        if (event.type === 'content-progress') progress.push(event.completed);
      });
      const created = await service.prepareGuestInstance(
        guest,
        id,
        null,
        store,
        AbortSignal.timeout(6000),
      );
      assert.deepEqual(calls, [
        '/mods/catalog/curseforge/mod/' + file.projectId + '/file/' + file.fileId,
        '/mods/catalog/file',
      ]);
      assert.deepEqual(progress, [1, 2]);
      assert.deepEqual(await readdir(downloads), []);
      assert.equal(download.mock.callCount(), 1);
      assert.equal(download.mock.calls[0].arguments[0].headers, undefined);
      assert.equal(
        (await service.prepareGuestInstance(guest, id, created.id, store)).id,
        created.id,
      );
      assert.equal(calls.length, 2);
    },
  );
}

test('a verified browser download takes precedence over another catalog request', async (t) => {
  const catalog = t.mock.fn();
  const { service, store, downloads, id } = await restrictedRoom(t, catalog);
  await writeFile(join(downloads, restricted.name), manualPayload);
  await service.prepareGuestInstance(guest, id, null, store, AbortSignal.timeout(6000));
  assert.equal(catalog.mock.callCount(), 0);
});

test('a missing catalog file falls back to the exact manual download and resumes', async (t) => {
  const catalog = t.mock.fn(async () => new Response(null, { status: 404 }));
  const { service, store, waiting, downloads, id } = await restrictedRoom(t, catalog);
  const result = service.prepareGuestInstance(guest, id, null, store, AbortSignal.timeout(6000));
  assert.equal((await waiting).name, restricted.name);
  assert.equal(catalog.mock.callCount(), 1);
  await writeFile(join(downloads, restricted.name), manualPayload);
  const created = await result;
  assert.equal((await service.prepareGuestInstance(guest, id, created.id, store)).id, created.id);
});

test('a transient file failure retries the transfer without repeating metadata or requesting a browser', async (t) => {
  let requests = 0;
  const catalog = t.mock.fn(async (url) => {
    if (!url.pathname.endsWith('/file')) return catalogFile();
    return ++requests === 1 ? new Response(null, { status: 503 }) : new Response(manualPayload);
  });
  const { service, store, id } = await restrictedRoom(t, catalog);
  await service.prepareGuestInstance(guest, id, null, store, AbortSignal.timeout(6000));
  assert.equal(requests, 2);
  assert.equal(catalog.mock.callCount(), 3);
  assert.equal((await store.list()).length, 1);
});

test('a corrupted CurseForge download cannot trigger a manual prompt or leave a partial instance', async (t) => {
  const catalog = async (url) =>
    url.pathname.endsWith('/file')
      ? new Response(Buffer.alloc(manualPayload.length))
      : catalogFile();
  const { service, store, id } = await restrictedRoom(t, catalog);
  await assert.rejects(
    service.prepareGuestInstance(guest, id, null, store, AbortSignal.timeout(5000)),
    /integrity/,
  );
  assert.deepEqual(await store.list(), []);
});

for (const [label, changes] of [
  ['different project', { modId: 1 }],
  ['different version', { id: 2 }],
  ['wrong size', { fileLength: restricted.size + 1 }],
  ['wrong SHA-1', { hashes: [{ algo: 1, value: 'a'.repeat(40) }] }],
  ['wrong type', { fileName: 'mod.zip' }],
  ['unknown CDN', { downloadUrl: 'https://example.test/mod.jar' }],
]) {
  test('Worlds rejects CurseForge metadata before downloading for ' + label, async (t) => {
    const catalog = t.mock.fn(async () => catalogFile(restricted, changes));
    const { service, store, id } = await restrictedRoom(t, catalog);
    await assert.rejects(
      service.prepareGuestInstance(guest, id, null, store, AbortSignal.timeout(5000)),
      /CurseForge/,
    );
    assert.equal(catalog.mock.callCount(), 1);
    assert.deepEqual(await store.list(), []);
  });
}

test('an authentic catalog file with the wrong room SHA-256 cannot enter an instance', async (t) => {
  const catalog = async (url) =>
    url.pathname.endsWith('/file') ? new Response(manualPayload) : catalogFile();
  const { service, store, id } = await restrictedRoom(t, catalog, {
    ...restricted,
    sha256: 'a'.repeat(64),
  });
  await assert.rejects(
    service.prepareGuestInstance(guest, id, null, store, AbortSignal.timeout(5000)),
    /no coinciden/,
  );
  assert.deepEqual(await store.list(), []);
});

test('leaving during the Battly Mods download aborts the request without opening the picker', async (t) => {
  const started = Promise.withResolvers();
  const catalog = async (url, { signal }) => {
    if (!url.pathname.endsWith('/file')) return catalogFile();
    started.resolve();
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  };
  const { service, store, id } = await restrictedRoom(t, catalog);
  service.subscribe((event) => {
    if (event.type === 'content-manual') assert.fail('Unexpected manual download');
  });
  const result = assert.rejects(
    service.prepareGuestInstance(guest, id, null, store, AbortSignal.timeout(5000)),
    { name: 'AbortError' },
  );
  await started.promise;
  await service.leaveRoom();
  await result;
  assert.deepEqual(await store.list(), []);
});

test('a guest verifies installed files, including restricted mods, before opening any browser', async (t) => {
  const catalog = t.mock.fn();
  const { store, service, id, root, download } = await restrictedRoom(t, catalog);
  const old = await store.create(draft);
  const mods = join(await store.directoryPathInternal(old.id), 'mods');
  await mkdir(mods);
  await writeFile(join(mods, 'another-name.jar'), manualPayload);
  await mkdir(join(root, 'mods'));
  await writeFile(join(root, 'mods', 'global.jar'), payload);
  const picker = t.mock.fn();
  const progress = [];
  service.subscribe((event) => {
    if (event.type === 'content-manual') picker();
    if (event.type === 'content-progress') progress.push(event.completed);
  });
  const created = await service.prepareGuestInstance(
    guest,
    id,
    null,
    store,
    AbortSignal.timeout(5000),
  );
  assert.notEqual(created.id, old.id);
  assert.equal(picker.mock.callCount(), 0);
  assert.equal(catalog.mock.callCount(), 0);
  assert.deepEqual(progress, [1, 2]);
  assert.equal(download.mock.callCount(), 0);
  await writeFile(join(mods, 'another-name.jar'), 'changed');
  assert.equal((await service.prepareGuestInstance(guest, id, created.id, store)).id, created.id);
  assert.deepEqual(await readdir(mods), ['another-name.jar']);
});

test('manual transfer opens the exact file page, ignores partial and corrupt downloads and resumes', async (t) => {
  const { service, store, id, waiting, downloads, download } = await restrictedRoom(t);
  assert.deepEqual(service.guestFiles(guest, id)[1], {
    manual: true,
    kind: 'mod',
    provider: 'curseforge',
    size: restricted.size,
    name: restricted.name,
  });
  await writeFile(join(downloads, restricted.name), Buffer.alloc(manualPayload.length));
  await writeFile(join(downloads, restricted.name + '.part'), manualPayload);
  const progress = [];
  service.subscribe((event) => {
    if (event.type === 'content-progress') progress.push(event.completed);
  });
  const result = service.prepareGuestInstance(guest, id, null, store, AbortSignal.timeout(6000));
  const event = await waiting;
  assert.equal(event.index, 1);
  const open = t.mock.fn(async () => {});
  const picker = { open, select: async () => join(downloads, restricted.name) };
  await assert.rejects(service.manualFile(guest, id, 0, 'open', picker), /sala cambió/);
  await assert.rejects(
    service.manualFile({ ...guest, token: 'wrong' }, id, 1, 'open', picker),
    /sala cambió/,
  );
  await assert.rejects(service.manualFile(guest, id, 1, 'https://example.test', picker));
  await service.manualFile(guest, id, 1, 'open', picker);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(
    open.mock.calls[0].arguments[0],
    'https://www.curseforge.com/minecraft/mc-mods/c2me-better-light-add-on/files/10555676',
  );
  await assert.rejects(service.manualFile(guest, id, 1, 'select', picker), /no coincide/);
  assert.deepEqual(await store.list(), []);
  await writeFile(join(downloads, 'c2me_betterlight-1.0.2-all (1).jar'), manualPayload);
  const instance = await result;
  assert.deepEqual(progress, [1, 2]);
  const dest = join(await store.directoryPathInternal(instance.id), 'mods');
  assert.deepEqual(await readFile(join(dest, restricted.sha256 + '.jar')), manualPayload);
  assert.equal(download.mock.callCount(), 1);
  await assert.rejects(service.manualFile(guest, id, 1, 'open', picker), /sala cambió/);
});

test('manual selection works outside Downloads and ignores dismissal', async (t) => {
  const { service, store, id, waiting, root } = await restrictedRoom(t);
  const path = join(root, 'renamed.jar');
  await writeFile(path, manualPayload);
  const result = service.prepareGuestInstance(guest, id, null, store, AbortSignal.timeout(6000));
  await waiting;
  await service.manualFile(guest, id, 1, 'select', { select: async () => undefined });
  await service.manualFile(guest, id, 1, 'select', { select: async () => path });
  const created = await result;
  assert.equal((await service.prepareGuestInstance(guest, id, created.id, store)).id, created.id);
  assert.deepEqual(await readFile(path), manualPayload);
});

test('leaving during the browser step cancels preparation without reserving the store', async (t) => {
  const { service, store, waiting, id, download } = await restrictedRoom(t);
  const result = assert.rejects(service.prepareGuestInstance(guest, id, null, store), {
    name: 'AbortError',
  });
  await waiting;
  assert.deepEqual(await store.list(), []);
  await service.leaveRoom();
  await result;
  assert.equal(download.mock.callCount(), 0);
  assert.deepEqual(await store.list(), []);
});

test('large rooms can return 1000 files in a preview over 1 MiB without starting downloads', async (t) => {
  const { service, room, enter, lookups, download, id } = await fixture(t);
  room.sharedContent.files = Array.from({ length: 1000 }, (_, i) => ({
    ...mod,
    name: `mod-${i}.jar`,
    url: 'https://cdn.modrinth.com/data/project/versions/id/' + 'a'.repeat(980) + i + '.jar',
    sha256: createHash('sha256').update(String(i)).digest('hex'),
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(room)) > 1024 ** 2);
  await enter();
  assert.deepEqual(lookups, [['GET', '?content=1&manual=1&large=1']]);
  assert.equal(service.guestFiles(guest, id).length, 1000);
  assert.equal(download.mock.callCount(), 0);
});

test('a partial room shows only the count and downloads only verified files', async (t) => {
  const { service, room, enter, store, id, download } = await fixture(t);
  room.omittedFileCount = 2;
  room.omittedFileNames = ['do-not-show.jar'];
  const joined = await enter();
  assert.equal(joined.omittedFileCount, 2);
  assert.equal(joined.omittedFileNames, undefined);
  assert.equal(joined.sharedContentId, id);
  assert.equal(service.guestFiles(guest, id).length, 1);
  const instance = await service.prepareGuestInstance(guest, id, null, store);
  const folder = await store.directoryPathInternal(instance.id);
  assert.deepEqual(await readdir(join(folder, 'mods')), [mod.sha256 + '.jar']);
  assert.equal(download.mock.callCount(), 1);
  await service.leaveRoom();
  assert.equal(service.current().omittedFileCount, undefined);
});

test('a fully omitted room informs the guest without creating an empty instance', async (t) => {
  const { room, enter, store, download } = await fixture(t);
  room.sharedContent = null;
  room.omittedFileCount = 1;
  const joined = await enter();
  assert.equal(joined.omittedFileCount, 1);
  assert.equal(joined.sharedContentId, undefined);
  assert.equal(download.mock.callCount(), 0);
  assert.deepEqual(await store.list(), []);
});

test('a guest requests the content contract even in a room without shared files', async (t) => {
  const { service, room, enter, lookups, download } = await fixture(t);
  room.sharedContent = null;
  const joined = await enter();
  assert.deepEqual(lookups, [['GET', '?content=1&manual=1&large=1']]);
  assert.equal(joined.sharedContentId, undefined);
  assert.throws(() => service.guestFiles(guest, undefined), /sala cambió/);
  assert.equal(download.mock.callCount(), 0);
});

test('Remote can prepare the tunnel, then launch only a verified local instance', async (t) => {
  const { service, store, download, runtime, lookups } = await fixture(t);
  const controller = new AbortController();
  const launch = t.mock.fn(async () => ({ ok: true }));
  const joinRoom = (id) =>
    joinWorldsForSupport(service, guest, ['abc123', id], controller.signal, () => store, launch);
  const connected = joinRoom('');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.current().state, 'connecting');
  t.mock.timers.tick(1200);
  await service.snapshot(guest);
  t.mock.timers.tick(800);
  assert.equal((await connected).state, 'joined');
  assert.deepEqual(lookups, [['GET', '?content=1&manual=1&large=1']]);
  assert.equal(launch.mock.callCount(), 0);
  const wrongVersion = await store.create({ ...draft, version: '1.20.1' });
  await assert.rejects(joinRoom(wrongVersion.id), /remote_world_instance_incompatible/);
  const local = await store.create(draft);
  const result = await joinRoom(local.id);
  assert.equal(result.launch.ok, false);
  assert.equal(launch.mock.callCount(), 0);
  const mods = join(await store.directoryPathInternal(local.id), 'mods');
  await mkdir(mods);
  await writeFile(join(mods, 'mod.jar'), payload);
  assert.equal((await joinRoom(local.id)).launch.ok, true);
  assert.deepEqual(launch.mock.calls[0].arguments, [local.id, { host: '127.0.0.1', port: 25565 }]);
  controller.abort();
  await assert.rejects(joinRoom(local.id), { name: 'AbortError' });
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(runtime.connect.mock.callCount(), 1);
  assert.equal(download.mock.callCount(), 0);
});

test('joining exposes only a preview, then explicit preparation installs in a new instance', async (t) => {
  const { service, store, enter, id, lookups, download } = await fixture(t);
  const joined = await enter();
  assert.equal(joined.sharedContentId, id);
  assert.deepEqual(service.guestFiles(guest, id), [
    { name: mod.name, kind: mod.kind, provider: mod.provider, size: mod.size },
  ]);
  assert.throws(() => service.guestFiles({ ...guest, token: 'different' }, id), /sala cambió/);
  assert.throws(() => service.guestFiles(guest, randomUUID()), /sala cambió/);
  assert.equal(download.mock.callCount(), 0);
  assert.deepEqual(await store.list(), []);
  const progress = [];
  service.subscribe((event) => {
    if (event.type === 'content-progress') progress.push(event);
  });
  const instance = await service.prepareGuestInstance(guest, id, null, store);
  assert.equal(instance.version, draft.version);
  assert.equal(instance.loader, draft.loader);
  assert.equal(instance.loaderVersion, draft.loaderVersion);
  const folder = await store.directoryPathInternal(instance.id);
  assert.deepEqual(await readFile(join(folder, 'mods', mod.sha256 + '.jar')), payload);
  assert.deepEqual(progress, [{ type: 'content-progress', id, completed: 1, total: 1 }]);
  assert.equal(download.mock.callCount(), 1);
  assert.deepEqual(lookups, [
    ['GET', '?content=1&manual=1&large=1'],
    ['GET', '?content=1&manual=1&large=1'],
  ]);
});

test('play overlay enters only the current compatible guest tunnel with the running files', async (t) => {
  const { service, room, store, enter, download } = await fixture(t);
  const { code } = await enter();
  const local = await store.create(draft);
  const directory = await store.directoryPathInternal(local.id);
  const signal = new AbortController().signal;
  const port = (version = room.version) =>
    service.localGuestPort(guest, code, version, directory, signal);
  await assert.rejects(port('1.21.1'), /versión/);
  await assert.rejects(port('fabric-loader-0.16.9-1.21.1'), /versión/);
  await assert.rejects(port(), /no coinciden/);
  const mods = join(directory, 'mods');
  await mkdir(mods);
  await writeFile(join(mods, 'same-bytes.jar'), payload);
  assert.equal(await port(), 25565);
  await assert.rejects(
    service.localGuestPort(guest, 'ZZZ000', room.version, directory, signal),
    /sala cambió/,
  );
  await assert.rejects(
    service.localGuestPort({ ...guest, username: 'other' }, code, room.version, directory, signal),
    /sala cambió/,
  );
  await assert.rejects(
    service.localGuestPort(guest, code, room.version, directory, AbortSignal.abort()),
    { name: 'AbortError' },
  );
  await writeFile(join(mods, 'unexpected.jar'), 'other content');
  await assert.rejects(port(), /no coinciden/);
  assert.equal(download.mock.callCount(), 0);
});

test('using a local instance verifies the loader and installed files without writing to it', async (t) => {
  const { service, store, enter, id, download } = await fixture(t);
  await enter();
  const wrong = await store.create({ ...draft, loaderVersion: '0.16.9' });
  const local = await store.create(draft);
  const prepare = (instance) => service.prepareGuestInstance(guest, id, instance.id, store);
  await assert.rejects(prepare(wrong), /cargador/);
  await assert.rejects(prepare(local), /no coinciden/);
  const mods = join(await store.directoryPathInternal(local.id), 'mods');
  await mkdir(mods);
  await writeFile(join(mods, 'renamed.jar'), payload);
  assert.equal((await prepare(local)).id, local.id);
  assert.deepEqual(await readdir(mods), ['renamed.jar']);
  assert.equal(download.mock.callCount(), 0);
});

test('a changed server inventory prevents committing the instance', async (t) => {
  const { service, store, instances, enter, room, id } = await fixture(t);
  await enter();
  room.sharedContent.id = randomUUID();
  await assert.rejects(
    service.prepareGuestInstance(guest, id, null, store),
    /cambiado los archivos/,
  );
  assert.deepEqual(await readdir(instances), []);
});

test('switching rooms invalidates the previous preview and installation request', async (t) => {
  const { service, store, enter, room, id, download } = await fixture(t);
  await enter();
  await service.leaveRoom();
  room.fullCode = 'another-test-room';
  room.sharedContent.id = randomUUID();
  const next = await enter('NEW456');
  assert.equal(next.sharedContentId, room.sharedContent.id);
  assert.throws(() => service.guestFiles(guest, id), /sala cambió/);
  await assert.rejects(service.prepareGuestInstance(guest, id, null, store), /sala cambió/);
  assert.equal(download.mock.callCount(), 0);
  assert.deepEqual(await store.list(), []);
});

for (const leave of [false, true]) {
  test(
    (leave ? 'leaving the room' : 'cancelling') + ' aborts a pending transfer and clears staging',
    async (t) => {
      const { service, store, instances, enter, download, id } = await fixture(t);
      await enter();
      const controller = new AbortController();
      const started = Promise.withResolvers();
      download.mock.mockImplementation(({ signal }) => {
        started.resolve();
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      const result = assert.rejects(
        service.prepareGuestInstance(guest, id, null, store, controller.signal),
        { name: 'AbortError' },
      );
      await started.promise;
      await assert.rejects(
        service.prepareGuestInstance(guest, id, null, store),
        /Ya se está preparando/,
      );
      if (leave) await service.leaveRoom();
      else controller.abort();
      await result;
      assert.deepEqual(await readdir(instances), []);
      assert.equal(service.current().state, leave ? 'idle' : 'joined');
      if (leave) {
        assert.equal(service.current().sharedContentId, undefined);
        assert.throws(() => service.guestFiles(guest, id), /sala cambió/);
      }
    },
  );
}

test('a local network component startup failure is distinguished from a host failure', async (t) => {
  const { service, runtime, room, enter, download } = await fixture(t);
  runtime.connect.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Local startup failed'), { code: 'BATTLY_WORLDS_START_FAILED' });
  });
  const failure = await service.act(guest, { type: 'join', code: 'ABC123' });
  assert.equal(failure.state, 'error');
  assert.equal(failure.deviceFailed, true);
  assert.equal(failure.serviceReady, true);
  assert.equal(failure.version, room.version);
  assert.equal(failure.sharedContentId, undefined);
  assert.equal(download.mock.callCount(), 0);
  assert.equal((await enter()).deviceFailed, false);
});
