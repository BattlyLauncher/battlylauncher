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

async function fixture(t) {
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
  const service = new BattlyWorldsService(runtime);
  t.after(async () => {
    await service.stop();
    await rm(root, { force: true, recursive: true });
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
  return { service, store, instances, id, room, enter, runtime, lookups, download };
}

test('a guest requests the content contract even in a room without shared files', async (t) => {
  const { service, room, enter, lookups, download } = await fixture(t);
  room.sharedContent = null;
  const joined = await enter();
  assert.deepEqual(lookups, [['GET', '?content=1']]);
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
  assert.deepEqual(lookups, [['GET', '?content=1']]);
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
    ['GET', '?content=1'],
    ['GET', '?content=1'],
  ]);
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
