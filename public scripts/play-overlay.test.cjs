'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { inflateRawSync } = require('node:zlib');
const { newProfile, overlayTint } = require('../dist/shared/social/play-overlay');
const { NativeSurface } = require('../dist/main/overlay/native-surface');
const { ProfileStore, normalizeProfile } = require('../dist/main/overlay/profile');
const { changedRows, changedRegion } = require('../dist/main/overlay/changed-pixels');
const { PlaySession } = require('../dist/main/overlay/session');
const { WorldsRoomChannel } = require('../dist/main/social/worlds-room-channel');
const {
  isNativeClientProfile,
  nativeClientVersions,
} = require('../dist/shared/minecraft/battly-client-contract');
const { BattlyClientAdapter } = require('../dist/main/client/client-adapter');
const { ClientBridge } = require('../dist/main/client/client-bridge');
const { WorldsDesktop } = require('../dist/main/social/worlds-desktop');
const { resolveMinecraftJava } = require('../dist/main/minecraft/minecraft-java-selection');

async function desktopIpc() {
  const ts = require('typescript');
  const file = join(__dirname, '../src/main/index.ts');
  const source = ts.createSourceFile(
    file,
    await readFile(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const register = source.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'registerDesktopIpc',
  );
  return { ts, register, source };
}

test('the desktop and overlay register each IPC channel only once at startup', async () => {
  const { ts, register, source } = await desktopIpc();
  const { desktopChannels } = require('../dist/shared/desktop-api');
  const handlers = new Map();
  for (const statement of register.body.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression))
      continue;
    const call = statement.expression;
    if (!['ipcMain.handle', 'trackedHandle'].includes(call.expression.getText())) continue;
    const key = call.arguments[0];
    const channel = ts.isStringLiteral(key) ? key.text : desktopChannels[key.name?.text];
    assert.ok(channel, 'Unknown IPC channel ' + key.getText());
    const line = source.getLineAndCharacterOfPosition(key.getStart()).line + 1;
    assert.ok(
      !handlers.has(channel),
      channel + ' registered on lines ' + handlers.get(channel) + ' and ' + line,
    );
    handlers.set(channel, line);
  }
  assert.ok(handlers.has(desktopChannels.prepareWorldsInstance));
  assert.ok(handlers.has('play:command'));
});

test('voice retries a rejected room handshake and ignores a late ack after reconnection', (t) => {
  const replies = [],
    events = [];
  const socket = Object.assign(new EventEmitter(), {
    connect() {
      this.connected = true;
      this.emit('connect');
    },
    disconnect() {
      this.connected = false;
      this.emit('disconnect');
    },
    timeout() {
      return this;
    },
  });
  t.mock.method(require('socket.io-client'), 'io', () => socket);
  socket.on('authenticate_room', (_, reply) => replies.push(reply));
  const room = new WorldsRoomChannel(
    { token: 'local', username: 'QA' },
    'TEST01',
    ({ event }) => events.push(event),
    () => {},
  );
  t.after(() => room.stop());
  room.ensureVoice();
  assert.equal(replies.length, 1);
  replies[0](null, { ok: false, error: 'rejected' });
  assert.ok(events.at(-1).message);
  room.ensureVoice();
  room.ensureVoice();
  assert.equal(replies.length, 2);
  socket.disconnect();
  socket.connect();
  replies[1](null, { ok: true, userId: 'stale' });
  room.ensureVoice();
  assert.equal(replies.length, 3);
  assert.equal(
    events.some((e) => e.type === 'ready'),
    false,
  );
  replies[2](null, { ok: true, userId: 'current' });
  room.ensureVoice();
  assert.equal(replies.length, 3);
  assert.equal(events.find((e) => e.type === 'ready').userId, 'current');
});

test('proximity restores distant voices when Play disconnects or changes rooms', async (t) => {
  const host = [];
  const socket = Object.assign(new EventEmitter(), {
    connect() {},
    disconnect() {
      this.emit('disconnect');
    },
  });
  const session = new PlaySession({
    root: __dirname,
    directory: 'local',
    host: (event) => host.push(event),
    player: async () => ({ username: 'QA', token: 'local' }),
    socket: () => socket,
    snapshot: () => ({ code: 'TEST01', state: 'joined' }),
    ui: { applyProfile() {}, setMeter() {}, sendStudio() {} },
  });
  t.after(() => session.close());
  await session.ready;
  session.profile.proximity = true;
  session.apply();
  const position = { x: 0, y: 0, z: 0, dimension: 'overworld' };
  session.sample({ position });
  const distant = {
    from: { userId: 'peer' },
    room: 'TEST01',
    data: { type: 'position', position: { ...position, x: 80 } },
  };
  socket.emit('play', distant);
  socket.disconnect();
  socket.connect();
  socket.emit('play', distant);
  session.room({ code: 'TEST02', state: 'joined' });
  socket.emit('play', distant);
  assert.deepEqual(
    host.filter((e) => e.type === 'peerDistance').map((e) => [e.userId, e.gain]),
    [
      ['peer', 0],
      ['peer', 1],
      ['peer', 0],
      ['peer', 1],
    ],
  );
});

test('Battly Client receives live voice flags through IPC without device metadata', async () => {
  const { ts, register } = await desktopIpc();
  const call = register.body.statements.find(
    (node) =>
      ts.isExpressionStatement(node) &&
      ts.isCallExpression(node.expression) &&
      node.expression.arguments[0]?.getText() === 'desktopChannels.worldsVoiceState',
  ).expression;
  const health = [];
  const context = {
    assertTrustedSender() {},
    playSession: undefined,
    resolveWorldsService: () => ({
      voiceState() {},
      voiceHealth: (...args) => health.push(args),
    }),
    resolveWorldsDesktop: () => ({ emit() {} }),
    clientVoiceState: {},
  };
  const { outputText } = ts.transpileModule('(' + call.arguments[1].getText() + ')', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  const report = require('node:vm').runInNewContext(outputText, context);
  const flags = { connected: true, muted: true, deafened: false, error: '' };
  report(
    {},
    { ...flags, devices: [{ deviceId: 'private', label: 'mic' }], inputDeviceId: 'private' },
  );
  assert.deepEqual({ ...context.clientVoiceState }, flags);
  report({}, { ...flags, connected: false });
  assert.equal(context.clientVoiceState.connected, false);
  report({}, { ...flags, connected: false, error: 'Connection failed', voiceFailed: true });
  assert.deepEqual(health, [[false, true], [false, false], [true, false]]);
});

test('only an overlay-capable launcher offers layered Escape to Minecraft', async (t) => {
  for (const enabled of [false, true]) {
    const bridge = new ClientBridge({
      native() {},
      overlay: enabled ? async () => Buffer.alloc(32) : undefined,
      session: async () => null,
    });
    const lease = await bridge.lease({ type: 'battly', name: 'Local', uuid: 'local' });
    t.after(() => {
      lease.close();
      bridge.close();
    });
    lease.claim();
    lease.process(process.pid);
    const response = await fetch(lease.environment.BATTLY_CLIENT_ENDPOINT + 'session', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + lease.environment.BATTLY_CLIENT_SECRET,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(response.status, 200);
    const session = await response.json();
    assert.equal(session.overlayEscape, enabled ? 1 : undefined);
  }
});

test('a rebinding reaches the game on the next frame and retries until acknowledged', async (t) => {
  let shortcuts = { menu: 'CommandOrControl+B', visibility: 'CommandOrControl+H', talk: 'V' };
  const bridge = new ClientBridge({
    native() {},
    overlay: async () => Buffer.alloc(32),
    overlayKeys: () => shortcuts,
    session() {
      throw new Error('the render loop cannot depend on account refresh');
    },
  });
  const lease = await bridge.lease({ type: 'battly', name: 'Local', uuid: 'local' });
  t.after(() => {
    lease.close();
    bridge.close();
  });
  lease.claim();
  lease.process(process.pid);
  const request = async (bindingRevision) => {
    const res = await fetch(lease.environment.BATTLY_CLIENT_ENDPOINT + 'overlay', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + lease.environment.BATTLY_CLIENT_SECRET,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ bindingRevision }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, 32);
    const keys = res.headers.get('x-battly-bindings');
    return keys ? JSON.parse(keys) : null;
  };
  assert.equal(await request(), null);
  assert.deepEqual(await request(0), { revision: 1, keys: shortcuts });
  assert.equal(await request(1), null);
  shortcuts = { ...shortcuts, talk: 'Z' };
  assert.deepEqual(await request(1), { revision: 2, keys: shortcuts });
  assert.deepEqual(await request(1), { revision: 2, keys: shortcuts });
  assert.equal(await request(2), null);
  delete shortcuts.talk;
  assert.deepEqual(await request(2), { revision: 3, keys: shortcuts });
});

test('compact voice drops PTT on blur or a stalled game, even if the polling worker is alive', async (t) => {
  const changes = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ui = new WorldsDesktop(() => null, '.', '.', undefined, undefined, undefined, {
    studio: true,
    action: (name, held) => changes.push([name, held]),
  });
  const pid = process.pid;
  ui.setNativeClient(pid, true);
  ui.gameStarted(pid, '26.4');
  t.after(() => ui.gameStopped());
  ui.applyProfile({ ...newProfile(), ptt: true });
  const down = { type: 'shortcut', key: 'V', held: true };
  const poll = (extra = {}) => ui.pollSurface(pid, { active: true, strip: true, ...extra });
  await poll({ events: [down] });
  t.mock.timers.tick(1800);
  await poll({ sample: { fps: 120 } });
  t.mock.timers.tick(800);
  assert.deepEqual(changes, [['talk', true]]);
  await poll();
  t.mock.timers.tick(1800);
  assert.deepEqual(changes, [
    ['talk', true],
    ['talk', false],
  ]);
  await poll({ events: [down] });
  await poll({ active: false });
  t.mock.timers.tick(4000);
  assert.deepEqual(changes, [
    ['talk', true],
    ['talk', false],
    ['talk', true],
    ['talk', false],
  ]);
});

test('the game process and Java selector recognize the same seven native client profiles', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'battly-native-profiles-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const supported = ['26.4', '26.3', '1.21.11', '1.20.1', '1.16.5', '1.12.2', '1.8.9'];
  assert.deepEqual([...nativeClientVersions].sort(), [...supported].sort());
  for (const id of ['26.4', 'vanilla-26.4', 'battly-26.40', 'battly-26.4-other', 'battly-1.19']) {
    assert.equal(isNativeClientProfile(id), false);
  }
  for (const v of supported) {
    let claimed = false;
    const id = 'battly-' + v;
    assert.ok(isNativeClientProfile('Battly-Client ' + v));
    const path = join(root, 'versions', id);
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, id + '.json'),
      JSON.stringify({ id, javaVersion: { majorVersion: 8 } }),
    );
    assert.equal((await resolveMinecraftJava(root, id)).major, 25);
    const client = new BattlyClientAdapter(
      {
        launch: async () => {
          assert.ok(claimed, id);
          return { completion: Promise.resolve({ code: 0 }), cancel: () => false };
        },
      },
      {
        lease: async () => ({
          environment: {},
          claim: () => {
            claimed = true;
          },
          close: () => {},
        }),
      },
    );
    const handle = await client.launch({ version: { id: v, customId: id } }, () => {});
    await handle.completion;
  }
});

test('theme accents stay legible on dark cards, match light themes and ignore the alpha suffix', () => {
  for (const value of [undefined, 'url(https://example.invalid)', '#3E8ED0', '']) {
    assert.equal(overlayTint(value), '#77cdff');
  }
  assert.equal(overlayTint('#FFE261cc'), '#ffe261');
  for (const value of ['#001122', '#2a0010', '#000000', '#654321', '#ff1010']) {
    const lifted = overlayTint(value);
    const [r, g, b] = lifted
      .slice(1)
      .match(/../g)
      .map((pair) => parseInt(pair, 16));
    const luma = (v) => (v < 11 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    const foreground = 0.2126 * luma(r) + 0.7152 * luma(g) + 0.0722 * luma(b);
    const surface = 0.2126 * luma(38) + 0.7152 * luma(56) + 0.0722 * luma(82);
    assert.ok((foreground + 0.05) / (surface + 0.05) >= 4.5, value);
  }
});

test('the overlay leaves emotes, outfits and their old key binding to the game', () => {
  const clean = normalizeProfile({
    layouts: { style: { pinned: true }, emote: { pinned: true }, music: { pinned: true } },
    shortcuts: { wheel: 'Alt+G' },
    outfits: [{ name: 'Old', equipped: {} }],
  });
  assert.deepEqual(Object.keys(clean.layouts), ['music']);
  assert.ok(!('outfits' in clean));
  assert.ok(!('wheel' in clean.shortcuts));
  assert.ok(!Object.values(clean.shortcuts).includes('Alt+G'));
});

test('a sleeping renderer can restore open panels without retaining content or mixing instances', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'battly-panels-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const start = () => {
    const session = new PlaySession({
      root,
      directory: 'local',
      version: '26.4',
      pid: 91,
      host() {},
      player: async () => null,
      snapshot: () => undefined,
      music: () => ({ playing: false }),
      ui: {
        applyProfile() {},
        setMeter() {},
        setLive() {},
        sendStudio(event) {
          events.push(event);
        },
      },
    });
    t.after(() => session.close());
    return session;
  };
  const session = start();
  await session.run('visible', {
    idle: true,
    live: false,
    metrics: false,
    resumePanels: ['voice', 'voice', 'unknown', { private: 'text' }, 'music', 'metrics'],
    resumeControls: {
      voiceDevices: true,
      musicQueue: true,
      audience: 'friends',
      emotePage: 1,
      chat: 'ignored',
    },
  });
  assert.deepEqual((await session.run('state')).resumePanels, ['voice', 'music', 'metrics']);
  assert.deepEqual((await session.run('state')).resumeControls, {
    voiceDevices: true,
    musicQueue: true,
  });
  await session.run('visible', { live: false, metrics: true });
  session.sample({
    heapMiB: 800,
    maxHeapMiB: 2048,
    position: { x: 1, y: 2, z: 3, dimension: 'minecraft:overworld' },
  });
  assert.equal((await session.run('state')).resumePanels.at(-1), 'metrics');
  assert.equal(events.findLast((event) => event.type === 'metrics').sample.fps, undefined);
  const second = await start().run('state');
  assert.equal(second.resumePanels, undefined);
  assert.equal(second.resumeControls, undefined);
  await session.run('visible', {
    idle: true,
    live: false,
    metrics: false,
    resumePanels: ['emote'],
    resumeControls: { audience: 'bad', emotePage: -1, voiceDevices: 3, musicQueue: 'true' },
  });
  assert.equal((await session.run('state')).resumePanels, undefined);
  assert.deepEqual((await session.run('state')).resumeControls, {
    voiceDevices: false,
    musicQueue: false,
  });
});

test('only the current Worlds transfer can request a picker and cancelling it leaves the room intact', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'battly-transfer-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const picked = [],
    sent = [];
  let room = { code: 'TEST01', sharedContentId: 'pack', state: 'joined' };
  const ready = [];
  const socket = Object.assign(new EventEmitter(), {
    connected: true,
    connect() {},
    disconnect() {},
    timeout() {
      return this;
    },
    async emitWithAck(_key, { action }) {
      sent.push(action);
      return { ok: true };
    },
  });
  const session = new PlaySession({
    root,
    directory: 'local',
    username: 'QA',
    version: '26.3',
    pid: 77,
    host() {},
    player: async () => ({ username: 'QA', premium: false, token: 'local' }),
    socket: () => socket,
    snapshot: () => room,
    ui: { applyProfile() {}, setMeter() {}, sendStudio() {} },
    prepare(_identity, id, signal) {
      assert.equal(id, 'pack');
      return new Promise((resolve, reject) => {
        ready.push({ signal, resolve });
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
    manual: async (_identity, id, index, action) => {
      picked.push([id, index, action]);
    },
  });
  t.after(() => session.close());
  await session.ready;
  const select = (index = 2, action = 'select') =>
    session.run('manual', { id: 'pack', index, action });
  await assert.rejects(select());
  await assert.rejects(session.run('prepare', 'different'));
  const transfer = session.run('prepare', 'pack');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ready.length, 1);
  await assert.rejects(session.run('prepare', 'pack'));
  await assert.rejects(select());
  session.event({
    type: 'content-manual',
    id: 'pack',
    index: 2,
    name: 'mod.jar',
    size: 621,
    total: 3,
    completed: 2,
  });
  await assert.rejects(select(0));
  await assert.rejects(select(2, 'other'));
  await select();
  assert.deepEqual(picked, [['pack', 2, 'select']]);
  session.event({ type: 'content-progress', id: 'pack', completed: 3, total: 3 });
  await assert.rejects(select());
  await session.run('cancelPrepare', 'different');
  assert.equal(ready[0].signal.aborted, false);
  await session.run('cancelPrepare', 'pack');
  assert.equal(await transfer, null);
  assert.equal(ready[0].signal.aborted, true);
  assert.equal(room.state, 'joined');
  assert.equal(sent.at(-1).type, 'progress-end');
  const second = session.run('prepare', 'pack');
  await new Promise((resolve) => setImmediate(resolve));
  ready[1].resolve({ name: 'New' });
  assert.deepEqual(await second, { name: 'New' });
  const third = session.run('prepare', 'pack');
  await new Promise((resolve) => setImmediate(resolve));
  room = { ...room, code: 'TEST02' };
  session.room(room);
  assert.equal(await third, null);
  assert.equal(ready[2].signal.aborted, true);
});

function compositor(t) {
  const events = [],
    sizes = [],
    keys = [],
    commands = [],
    expanded = [],
    samples = [];
  let live = false;
  let zoomFactor = 1;
  const webContents = Object.assign(new EventEmitter(), {
    focus() {},
    startPainting() {},
    stopPainting() {},
    setFrameRate() {},
    getZoomFactor: () => zoomFactor,
    setZoomFactor: (value) => {
      zoomFactor = value;
    },
    invalidate() {},
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    sendInputEvent: (e) => events.push(e),
    send: (channel, value) => commands.push([channel, value]),
    insertText: async (text) => {
      events.push({ type: 'text', text });
    },
  });
  const window = { webContents, setContentSize: (width, height) => sizes.push([width, height]) };
  const shortcuts = newProfile().shortcuts;
  const surface = new NativeSurface(window, {
    expanded: (open) => expanded.push(open),
    visibility: () => live,
    shortcut: (name, value) => keys.push([name, value]),
    shortcuts: () => shortcuts,
    sample: (sample) => samples.push(sample),
  });
  t.after(() => surface.close());
  let seq = 0;
  async function poll(input = [], options = {}) {
    const b = await surface.poll({
      seq,
      width: 1280,
      height: 720,
      active: true,
      canJoin: true,
      events: input,
      ...options,
    });
    assert.equal(b.readUInt32BE(), 0x424c5931);
    seq = b.readUInt32BE(8);
    return {
      seq,
      flags: b.readUInt32BE(4),
      port: b.readUInt16BE(24),
      left: b.readUInt16BE(16),
      columns: b.readUInt16BE(20),
      top: b.readUInt16BE(18),
      rows: b.readUInt16BE(22),
      pixels: b.length > 32 ? inflateRawSync(b.subarray(32)) : null,
    };
  }
  function paint(bytes, width, height) {
    // OSR may report a stale dirty rectangle after a monitor or DPI switch.
    webContents.emit(
      'paint',
      {},
      { x: 0, y: 0, width: 1, height: 1 },
      {
        isEmpty: () => false,
        getSize: () => ({ width, height }),
        toBitmap: () => Buffer.from(bytes),
      },
    );
  }
  return {
    surface,
    events,
    sizes,
    keys,
    commands,
    expanded,
    samples,
    shortcuts,
    webContents,
    poll,
    paint,
    show: () => {
      live = true;
    },
  };
}

test('coalesced paints preserve changes beyond the reported rectangle without stale pixels', async (t) => {
  const { webContents, poll } = compositor(t);
  const width = 1280,
    height = 720;
  const pixels = Buffer.alloc(width * height * 4);
  const image = {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.from(pixels),
  };
  const draw = (x, y, n) => {
    pixels[(y * width + x) * 4] = n;
    webContents.emit('paint', {}, { x, y, width: 1, height: 1 }, image);
  };
  await poll([{ type: 'open' }]);
  draw(4, 4, 36);
  assert.equal((await poll()).pixels.length, pixels.length);
  draw(18, 8, 2);
  draw(15, 9, 47);
  const value = await poll();
  assert.deepEqual([value.left, value.top, value.columns, value.rows], [15, 8, 4, 2]);
  assert.equal(value.pixels[12], 2);
  assert.equal(value.pixels[16], 47);
  // Chromium can repaint an antialiased edge outside the dirty area.
  pixels[(10 * width + 15) * 4] = 92;
  draw(15, 9, 47);
  const edge = await poll();
  assert.deepEqual([edge.left, edge.top, edge.columns, edge.rows], [15, 10, 1, 1]);
  assert.equal(edge.pixels[0], 92);
  draw(15, 9, 47);
  assert.equal((await poll()).pixels, null);
  draw(15, 9, 0);
  assert.deepEqual((await poll()).pixels, Buffer.alloc(4));
  assert.deepEqual((await poll([], { seq: -1 })).pixels, pixels);
});

test('dirty row packs are lossless for every single-row and disjoint edit', () => {
  for (const height of [1, 2, 3, 7, 30, 31, 32, 63]) {
    const stride = 12,
      base = Buffer.alloc(height * stride);
    assert.equal(changedRows(base, base, 3, height), undefined);
    assert.equal(changedRows(base, base.subarray(1), 3, height), undefined);
    for (let i = 0; i < height; i++)
      for (let j = i; j < height; j++) {
        const current = Buffer.from(base);
        current[i * stride] = 71;
        current[(j + 1) * stride - 1] = 48;
        const out = changedRows(base, current, 3, height);
        assert.equal(out.top, i);
        assert.equal(out.height, j - i + 1);
        const restored = Buffer.from(base);
        out.pixels.copy(restored, out.top * stride);
        assert.deepEqual(restored, current);
      }
  }
});

test('narrow changes keep correct texture coordinates, including disjoint panels and odd widths', () => {
  let seed = 47;
  const random = (n) => (seed = (seed * 16807) % 2147483647) % n;
  for (const width of [64, 77, 320, 1441]) {
    const h = 57,
      base = Buffer.alloc(width * h * 4);
    for (let i = 0; i < 80; i++) {
      const current = Buffer.from(base);
      for (let j = 0; j <= i % 7; j++) current[random(current.length)] = 255;
      const rect = changedRegion(base, current, width, h);
      assert.equal(rect.pixels.length, rect.width * rect.height * 4);
      const restored = Buffer.from(base);
      for (let row = 0; row < rect.height; row++) {
        rect.pixels.copy(
          restored,
          ((row + rect.top) * width + rect.left) * 4,
          row * rect.width * 4,
          (row + 1) * rect.width * 4,
        );
      }
      assert.deepEqual(restored, current);
      if (i % 7 === 0) assert.equal(rect.pixels.length, 4);
    }
  }
});

test('native frames recover from dropped deltas and never reuse hidden pixels after resize', async (t) => {
  const { poll, paint } = compositor(t);
  const bytes = Buffer.alloc(1280 * 720 * 4);
  assert.equal((await poll([{ type: 'open' }])).flags, 3);
  paint(bytes, 1280, 720);
  const first = await poll();
  assert.equal(first.rows, 720);
  assert.deepEqual(first.pixels, bytes);
  bytes[10 * 5120 + 14] = 91;
  paint(bytes, 1280, 720);
  const delta = await poll();
  assert.equal(delta.top, 10);
  assert.equal(delta.rows, 1);
  assert.deepEqual(delta.pixels, Buffer.from([0, 0, 91, 0]));
  assert.equal((await poll()).pixels, null);
  assert.deepEqual((await poll([], { seq: first.seq })).pixels, bytes);
  const resized = await poll([], { width: 1920, height: 1080 });
  assert.equal(resized.pixels, null);
  paint(bytes, 1280, 720);
  assert.equal((await poll([], { width: 1920, height: 1080 })).pixels, null);
  assert.equal((await poll([], { width: 0, height: 0 })).flags, 0);
  assert.equal((await poll()).pixels, null);
});

test('compact mode ignores input and a change of focus always releases drag and push-to-talk', async (t) => {
  const { poll, show, sizes, keys, shortcuts, events, expanded } = compositor(t);
  const down = { type: 'down', x: 0.5, y: 0.25 },
    press = { type: 'shortcut', key: shortcuts.talk, held: true };
  show();
  assert.equal((await poll([down, press])).flags, 2);
  assert.equal(events.length, 0);
  assert.deepEqual(keys, [['talk', true]]);
  const inactive = await poll([press, down], { active: false });
  assert.equal(inactive.flags, 0);
  assert.deepEqual(keys, [
    ['talk', true],
    ['talk', false],
  ]);
  await poll([{ type: 'open' }, down, { type: 'char', text: 'ñ' }, { type: 'char', text: '\n' }]);
  assert.deepEqual(
    events.map((e) => e.type),
    ['mouseDown', 'text'],
  );
  assert.equal(events[0].x, 640);
  assert.equal(events[0].y, 180);
  await poll([], { active: false });
  assert.equal(events.at(-1).type, 'mouseUp');
  assert.deepEqual(expanded, [true, false]);
  assert.equal((await poll([down])).flags, 2);
  assert.equal(events.length, 3);
  assert.deepEqual(sizes, [[1280, 720]]);
});

test('a focus round trip between polls releases the mouse and PTT even at the same size', async (t) => {
  const { poll, events, keys, shortcuts } = compositor(t);
  const down = { type: 'down', x: 0.4, y: 0.2 };
  await poll([{ type: 'shortcut', key: shortcuts.talk, held: true }]);
  await poll([], { resetInput: true });
  assert.deepEqual(keys, [
    ['talk', true],
    ['talk', false],
  ]);
  await poll([{ type: 'open' }, down]);
  await poll([], { resetInput: true });
  assert.deepEqual(
    events.map((e) => e.type),
    ['mouseDown', 'mouseUp'],
  );
  assert.equal(events.at(-1).x, -1);
  assert.equal(events.at(-1).y, -1);
});

test('fullscreen input uses the same scale as texture rendering and reverses the grab on a resize', async (t) => {
  const { poll, sizes, events, webContents } = compositor(t);
  const down = { type: 'down', x: 0.99, y: 0.99 };
  await poll([{ type: 'open' }, down], { width: 3840, height: 2160 });
  assert.deepEqual(sizes, [[1920, 1080]]);
  assert.equal(webContents.getZoomFactor(), 1.25);
  assert.equal(events[0].x, Math.round(1919 * 0.99));
  await poll();
  assert.equal(webContents.getZoomFactor(), 1);
  assert.equal(events.at(-1).type, 'mouseUp');
  assert.deepEqual(sizes.at(-1), [1280, 720]);
  await poll([{ type: 'hide' }]);
  assert.equal((await poll()).flags, 0);
});

test('active local Worlds are recognized without forwarding server names and transient toast areas are reserved', async (t) => {
  const { surface, poll, commands, samples } = compositor(t);
  const toast = [670, 0, 330, 245];
  await poll([{ type: 'open' }], {
    sample: {
      localPort: 32345,
      server: 'not-for-ui',
      hud: [toast, [0, 0, 42, 70]],
      toastArea: [...toast],
    },
  });
  assert.equal(samples[0].fps, undefined, 'restoring the window does not inject a zero FPS sample');
  assert.deepEqual(commands, [
    [
      'play:event',
      { type: 'hud', boxes: [toast, [0, 0, 42, 70]], notice: toast, localPort: 32345 },
    ],
  ]);
  await assert.rejects(
    surface.joinWorld(32345, () => true),
    /sala cambió/,
  );
  const another = surface.joinWorld(35678, () => true);
  assert.equal((await poll()).port, 35678);
  await another;
});

test('native room handoff is one-shot and cancelled on blur, reset, resize, stale membership or old clients', async (t) => {
  const { surface, poll } = compositor(t);
  const valid = () => true;
  await assert.rejects(surface.joinWorld(25565, valid));
  await poll([{ type: 'open' }]);
  for (const port of [0, 65536, 1.5, NaN]) await assert.rejects(surface.joinWorld(port, valid));
  const joining = surface.joinWorld(29999, valid);
  await assert.rejects(surface.joinWorld(20000, valid));
  const joinFrame = await poll();
  await joining;
  assert.equal(joinFrame.flags & 8, 8);
  assert.equal(joinFrame.port, 29999);
  assert.equal((await poll()).flags & 8, 0);
  for (const opts of [
    { active: false },
    { width: 900 },
    { canJoin: false },
    { events: [{ type: 'close' }] },
    {},
  ]) {
    await poll([{ type: 'open' }]);
    let current = true;
    const rejected = assert.rejects(
      surface.joinWorld(25565, () => current),
      /sala cambió/,
    );
    if (!Object.keys(opts).length) current = false;
    assert.equal((await poll([], opts)).flags & 8, 0);
    await rejected;
    assert.equal((await poll([{ type: 'open' }])).flags & 8, 0);
  }
});

test('profile storage separates players, instances and streaming layouts, and only persists settings', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'battly-layouts-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = new ProfileStore(root, 'minecraft-A', 'player');
  const defaults = await store.load();
  const first = await store.save(
    {
      ...defaults,
      ptt: true,
      token: 'never-save',
      message: 'never-save',
      layouts: {
        voice: { x: -1, y: 5, width: 900, opacity: 0, pinned: true, secret: 'never-save' },
        unknown: { pinned: true },
      },
    },
    defaults,
  );
  assert.deepEqual(first.layouts, {
    voice: { x: 0, y: 1, width: 720, opacity: 0.35, pinned: true },
  });
  const streamed = await store.save({ ...first, mode: 'streamer' }, first);
  assert.deepEqual(streamed.layouts, {});
  assert.equal(streamed.ptt, true);
  assert.deepEqual(await new ProfileStore(root, 'minecraft-A', 'player').load(), streamed);
  assert.equal((await readFile(store.path, 'utf8')).includes('never-save'), false);
  assert.deepEqual(
    (await store.save({ ...streamed, mode: 'default' }, streamed)).layouts,
    first.layouts,
  );
  for (const [path, user] of [
    ['minecraft-A', 'user2'],
    ['minecraft-B', 'player'],
  ]) {
    assert.deepEqual(await new ProfileStore(root, path, user).load(), defaults);
  }
  assert.throws(
    () => normalizeProfile({ shortcuts: { clip: defaults.shortcuts.shot } }),
    /atajos distintos/,
  );
  assert.equal(
    normalizeProfile({ shortcuts: { mute: 'Alt+F4' } }).shortcuts.mute,
    defaults.shortcuts.mute,
  );
});
