const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const sockets = require('socket.io-client');
const { BattlyWorldsService } = require('../dist/main/social/battly-worlds-service');

const user = { token: 'test-only', username: 'test-host' };
const version = 'Fabric 1.21.1 (0.16.10)';
const code = 'ABC123';

async function setup(t, respond, empty = false, filename = 'private-name.jar') {
  const directory = await mkdtemp(join(tmpdir(), 'battly-host-'));
  const game = { directory, launchId: Symbol(), version };
  t.after(() => rm(directory, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 }));
  if (!empty) {
    await mkdir(join(directory, 'mods'));
    await writeFile(join(directory, 'mods', filename), 'test mod');
  }
  const closed = [],
    rooms = [],
    events = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(sockets, 'io', () =>
    Object.assign(new EventEmitter(), { connect() {}, disconnect() {} }),
  );
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const path = new URL(input).pathname;
    if (path.endsWith('/nodes')) {
      return Response.json([{ url: 'tcp://worlds.battlylauncher.com:1234' }]);
    }
    if (path.endsWith('/rooms')) {
      const body = JSON.parse(init.body);
      rooms.push(body);
      return (
        respond?.(body, init.signal) ??
        Response.json({ shortCode: code, contentId: empty ? null : randomUUID() })
      );
    }
    if (path.endsWith('/close')) closed.push(path.split('/').at(-2));
    return Response.json({ invites: [] });
  });
  const service = new BattlyWorldsService(
    {
      connect: async () => {},
      request: async () => ({ state: 'host-ok', room: 'test-room-code' }),
      stop: async () => {},
    },
    undefined,
    () => ({ ...game }),
  );
  service.subscribe((e) => {
    if (e.type === 'snapshot') events.push(e.snapshot);
  });
  t.after(() => service.stop());
  const start = () => service.act(user, { type: 'host', version });
  const poll = async () => {
    t.mock.timers.tick(1200);
    return service.snapshot(user);
  };
  return { service, start, poll, game, rooms, closed, events };
}

test('PC sends only hashes and pack metadata for the active game; no paths or filenames', async (t) => {
  const { start, poll, rooms, events, service, closed } = await setup(t);
  assert.equal((await start()).state, 'scanning');
  const room = await poll();
  assert.equal(room.state, 'hosting', room.message);
  assert.equal(room.hostContent, 'shared');
  assert.equal(room.code, code);
  assert.equal(room.sharedContentId, undefined);
  assert.equal(rooms[0].version, 'fabric-loader-0.16.10-1.21.1');
  const inventory = rooms[0].sharedContent;
  assert.equal(inventory.version, 1);
  assert.equal(inventory.manualDownloads, true);
  assert.equal(inventory.allowPartial, true);
  assert.equal(inventory.files.length, 1);
  assert.deepEqual(Object.keys(inventory.files[0]).sort(), [
    'enabled',
    'fingerprint',
    'kind',
    'sha1',
    'sha256',
    'sha512',
    'size',
  ]);
  assert.ok(events.some((e) => e.hostContent === 'scanning'));
  assert.ok(events.some((e) => e.hostContent === 'resolving'));
  assert.doesNotMatch(JSON.stringify({ rooms, events }), /private-name|battly-host-/);
  await poll();
  assert.equal(rooms.length, 1);
  await service.leaveRoom();
  assert.deepEqual(closed, [code]);
});

test('one registration shares the verified subset and identifies missing mods and packs locally', async (t) => {
  const { start, poll, game, rooms, service, closed } = await setup(t, () =>
    Response.json({ shortCode: code, contentId: randomUUID(), omittedFileIndices: [1, 2] }),
  );
  await writeFile(join(game.directory, 'mods', 'available.jar'), 'public mod');
  await mkdir(join(game.directory, 'resourcepacks'));
  await writeFile(join(game.directory, 'resourcepacks', 'private.zip'), 'custom pack');
  await writeFile(join(game.directory, 'options.txt'), 'resourcePacks:["file/private.zip"]');
  await start();
  const room = await poll();
  assert.equal(room.state, 'hosting', room.message);
  assert.equal(room.hostContent, 'partial');
  assert.equal(room.omittedFileCount, 2);
  assert.deepEqual(room.omittedFileNames, ['private-name.jar', 'private.zip']);
  assert.deepEqual((await poll()).omittedFileNames, room.omittedFileNames);
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].sharedContent.files.length, 3);
  assert.doesNotMatch(JSON.stringify(rooms), /private|available|battly-host-/);
  assert.deepEqual(closed, []);
  await service.leaveRoom();
  assert.equal(service.current().omittedFileNames, undefined);
  assert.equal(service.current().omittedFileCount, undefined);
});

test('all unknown files still allow the host to open a room with an explicit warning', async (t) => {
  const { start, poll, closed } = await setup(t, () =>
    Response.json({ shortCode: code, contentId: null, omittedFileIndices: [0] }),
  );
  await start();
  const room = await poll();
  assert.equal(room.state, 'hosting', room.message);
  assert.equal(room.hostContent, 'unshared');
  assert.equal(room.code, code);
  assert.deepEqual(room.omittedFileNames, ['private-name.jar']);
  assert.deepEqual(closed, []);
});

for (const indices of [[0, 0], [1], [-1], [0.5], ['0'], null, [], '0']) {
  test(
    'a missing content ID is rejected for invalid omission indices ' + JSON.stringify(indices),
    async (t) => {
      const { start, poll, closed } = await setup(t, () =>
        Response.json({ shortCode: code, contentId: null, omittedFileIndices: indices }),
      );
      await start();
      assert.equal((await poll()).state, 'error');
      assert.deepEqual(closed, [code]);
    },
  );
}

test('a room with no shared files works with no content ID', async (t) => {
  const { start, poll, rooms } = await setup(t, undefined, true);
  await start();
  assert.equal((await poll()).state, 'hosting');
  assert.deepEqual(rooms[0].sharedContent, { version: 1, files: [] });
});

test('a server that silently ignores shared files never leaves a joinable room', async (t) => {
  const { start, poll, closed, events } = await setup(t, () => Response.json({ shortCode: code }));
  await start();
  const room = await poll();
  assert.equal(room.state, 'error');
  assert.equal(room.hostContent, 'failed');
  assert.match(room.message, /no ha guardado/);
  assert.deepEqual(closed, [code]);
  assert.equal(
    events.some((e) => e.code || e.state === 'hosting'),
    false,
  );
});

for (const [code, fileIndex, message] of [
  ['WORLDS_FILE_COUNT_LIMIT', undefined, /más de 1000 archivos/],
  ['WORLDS_FILE_SIZE_LIMIT', 0, /«private-name\.jar».*512 MB/],
  ['WORLDS_TOTAL_SIZE_LIMIT', 0, /5 GB en total/],
]) {
  test('the host explains ' + code + ' without sending local names', async (t) => {
    const { start, poll, rooms } = await setup(t, () =>
      Response.json({ fileIndex, code, message: 'invalid' }, { status: 400 }),
    );
    await start();
    const room = await poll();
    assert.equal(room.state, 'error');
    assert.match(room.message, message);
    assert.doesNotMatch(JSON.stringify(rooms), /private-name/);
  });
}

for (const status of [422, 503]) {
  test('a rejected file is identified locally for HTTP ' + status, async (t) => {
    const { start, poll } = await setup(t, () =>
      Response.json({ fileIndex: 0, message: 'catalog error' }, { status }),
    );
    await start();
    const room = await poll();
    assert.equal(room.state, 'error');
    assert.match(room.message, /private-name\.jar/);
    assert.match(room.message, status === 503 ? /catálogo/ : /descarga directa/);
    assert.doesNotMatch(room.message, /Sustitúyelo|quítalo/);
  });
}

test('a mod filename that looks like a network failure keeps the actual catalog error', async (t) => {
  const { start, poll } = await setup(
    t,
    () => Response.json({ fileIndex: 0 }, { status: 422 }),
    false,
    'timeout.jar',
  );
  await start();
  const room = await poll();
  assert.equal(room.state, 'error');
  assert.match(room.message, /descarga directa para «timeout\.jar»/);
});

test('a legacy API cannot distinguish a restricted download from an unknown mod', async (t) => {
  const { start, poll } = await setup(
    t,
    () => Response.json({ fileIndex: 0, message: 'No exact public download' }, { status: 422 }),
    false,
    'c2me_betterlight-1.0.2-all.jar',
  );
  await start();
  const room = await poll();
  assert.match(room.message, /descarga directa para «c2me_betterlight-1\.0\.2-all\.jar»/);
  assert.match(room.message, /Reinstalar el archivo no/);
  assert.doesNotMatch(room.message, /Sustitúyelo|quítalo/);
});

for (const [status, code, message] of [
  [422, 'WORLDS_FILE_NOT_VERIFIED', /Modrinth ni en CurseForge/],
  [400, undefined, /Comprueba el archivo/],
]) {
  test('an unverifiable file gets a specific message for HTTP ' + status, async (t) => {
    const { start, poll } = await setup(t, () => Response.json({ fileIndex: 0, code }, { status }));
    await start();
    const room = await poll();
    assert.equal(room.state, 'error');
    assert.match(room.message, /private-name\.jar/);
    assert.match(room.message, message);
    assert.doesNotMatch(room.message, /descarga directa|Sustitúyelo|quítalo/);
  });
}

test('the overlay and native Battly Client use the same game version when hosting', async (t) => {
  const { game, service, poll, rooms } = await setup(t);
  game.version = 'battly-1.21.11';
  for (const label of [game.version, '1.21.11']) {
    await service.act(user, { type: 'host', version: label });
    const room = await poll();
    assert.equal(room.state, 'hosting', room.message);
    assert.equal(rooms.at(-1).version, '1.21.11');
    await service.leaveRoom();
  }
});

test('a new game using the same folder and version cannot take over a pending room', async (t) => {
  const { start, poll, game, rooms } = await setup(t);
  await start();
  game.launchId = Symbol();
  assert.equal((await poll()).state, 'error');
  assert.equal(rooms.length, 0);
});

test('leaving during catalogue lookup cancels registration without a failure notice', async (t) => {
  const started = Promise.withResolvers();
  const { service, start, events } = await setup(
    t,
    (_body, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started.resolve();
      }),
  );
  await start();
  t.mock.timers.tick(1200);
  await started.promise;
  assert.equal((await service.snapshot(user)).hostContent, 'resolving');
  const room = await service.act(user, { type: 'leave' });
  assert.equal(room.state, 'idle');
  assert.equal(room.hostContent, undefined);
  assert.equal(
    events.some((e) => e.state === 'error' || e.code),
    false,
  );
});
