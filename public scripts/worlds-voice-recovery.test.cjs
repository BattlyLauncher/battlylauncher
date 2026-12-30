'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const file = join(__dirname, '../src/renderer/social/worlds-voice.ts');
const renderer = new vm.Script(
  ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText,
  { filename: file },
);
const flush = () => new Promise((resolve) => setImmediate(resolve));
const offer = { type: 'offer', sdp: 'v=0\r\no=- 101 1 IN IP4 127.0.0.1' };
const ice = (candidate) => ({ type: 'candidate', candidate, sdpMid: '0', sdpMLineIndex: 0 });

// Each renderer owns an isolated microphone, playback elements and IPC listeners.
// The relay can drop or reorder individual signals without a real microphone or server.
function client(t, id, options = {}) {
  const sent = [],
    states = [],
    connections = [],
    playback = new Map();
  const track = { kind: 'audio', stop: t.mock.fn() };
  const media = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = t.mock.fn(async () => {
    await options.mic;
    return media;
  });
  const enumerateDevices = t.mock.fn(async () => options.devices ?? []);
  class Peer {
    signalingState = 'stable';
    connectionState = 'new';
    candidates = [];
    constructor() {
      connections.push(this);
      this.sdp = 'v=0\r\no=- ' + id.charCodeAt(0) + connections.length + ' 1 IN IP4 127.0.0.1';
    }
    addTrack() {}
    setConfiguration() {}
    async createOffer() {
      return { type: 'offer', sdp: this.sdp };
    }
    async createAnswer() {
      assert.equal(this.signalingState, 'have-remote-offer');
      return { type: 'answer', sdp: this.sdp };
    }
    async setLocalDescription(description) {
      this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
      if (description.type === 'answer') this.connected();
    }
    async setRemoteDescription(description) {
      this.remoteDescription = description;
      this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
      if (description.type === 'answer') this.connected();
    }
    async addIceCandidate({ candidate }) {
      assert.ok(this.remoteDescription);
      this.candidates.push(candidate);
      if (candidate === 'stale') throw new Error('Rejected candidate from old session');
    }
    connected() {
      this.connectionState = 'connected';
      this.onconnectionstatechange();
      this.track = { kind: 'audio' };
      this.ontrack({ track: this.track, streams: [this] });
    }
    close() {
      this.connectionState = 'closed';
    }
  }
  let receive;
  const api = {
    onWorldsEvent: (fn) => {
      receive = fn;
    },
    async worldsVoiceState(state) {
      states.push(state);
    },
    async worldsVoiceSignal(to, signal) {
      sent.push({ to, ...signal });
      options.relay?.(id, to, signal);
    },
  };
  const modules = {
    '../private-storage': { privateStorage: { getItem: () => null, setItem() {} } },
    './worlds-preferences': {
      loadWorldsPreferences: async () => options.preferences,
      worldsPreferences: () => ({ voiceAutoJoin: options.autoJoin ?? true, voiceSounds: false }),
      onWorldsPreferences() {},
      saveWorldsVoicePreferences() {},
    },
    './worlds-voice-meter': {
      WorldsVoiceMeter: class {
        add() {}
        remove() {}
        close() {}
      },
    },
    './worlds-voice-playback': {
      WorldsVoicePlayback: class {
        resume() {}
        async add(from, remote) {
          playback.set(from, remote);
          return remote;
        }
        remove(from) {
          playback.delete(from);
        }
        close() {
          playback.clear();
        }
      },
    },
  };
  const exports = {};
  renderer.runInNewContext({
    exports,
    require: (name) => {
      if (name.endsWith('.mp3')) return { default: name };
      assert.ok(modules[name], name);
      return modules[name];
    },
    window: { battly: api, addEventListener() {} },
    document: {
      body: { append() {} },
      createElement: () => ({
        async play() {
          if (options.play) await options.play();
          this.srcObject.playing = true;
        },
        remove() {},
      }),
    },
    navigator: { mediaDevices: { getUserMedia, enumerateDevices } },
    Audio: class {},
    RTCPeerConnection: Peer,
    Date,
    setTimeout,
    clearTimeout,
  });
  exports.bindWorldsVoice();
  const voice = (event) => receive({ type: 'voice', event });
  const command = (type) => voice({ type: 'command', command: { type } });
  t.after(() => command('disconnect'));
  return {
    sent,
    states,
    connections,
    playback,
    track,
    getUserMedia,
    enumerateDevices,
    command,
    ready: () =>
      voice({ type: 'ready', roomCode: 'TEST01', userId: id, channel: 'room', iceServers: [] }),
    signal: (from, signal) => voice({ type: 'signal', from, signal }),
    members: (...ids) =>
      voice({
        type: 'members',
        members: ids.map((userId) => ({
          userId,
          username: userId,
          voiceConnected: true,
          voiceChannel: 'room',
        })),
      }),
  };
}

test('an early offer and ICE survive microphone permission and a hung device list', async (t) => {
  const mic = Promise.withResolvers();
  const b = client(t, 'b', { mic: mic.promise, devices: new Promise(() => {}) });
  b.ready();
  b.members('a');
  await flush();
  assert.equal(b.getUserMedia.mock.callCount(), 1);
  b.signal('a', ice('stale'));
  b.signal('a', ice('valid'));
  b.signal('a', offer);
  await flush();
  assert.equal(b.connections.length, 0);
  mic.resolve();
  await flush();
  assert.equal(b.enumerateDevices.mock.callCount(), 1);
  assert.equal(b.states.at(-1).connected, true);
  assert.deepEqual(b.connections[0].candidates, ['stale', 'valid']);
  assert.deepEqual(
    b.sent.map((s) => s.type),
    ['answer'],
  );
  assert.equal(b.playback.get('a')?.playing, true);
});

test('disconnect cancels microphone permission and drops queued signals from the old call', async (t) => {
  const mic = Promise.withResolvers();
  const b = client(t, 'b', { mic: mic.promise });
  b.ready();
  b.members('a');
  await flush();
  assert.equal(b.getUserMedia.mock.callCount(), 1);
  b.signal('a', offer);
  b.command('disconnect');
  mic.resolve();
  await flush();
  assert.equal(b.track.stop.mock.callCount(), 1);
  assert.equal(b.states.at(-1).connected, false);
  b.command('connect');
  await flush();
  assert.equal(b.states.at(-1).connected, true);
  assert.equal(b.connections.length, 0);
  assert.deepEqual(b.sent, []);
});

test('repeated rosters schedule only one request for a lost offer and leaving cancels retries', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const b = client(t, 'b');
  b.ready();
  await flush();
  for (let i = 0; i < 10; i++) b.members('a', 'b');
  t.mock.timers.tick(4000);
  await flush();
  assert.deepEqual(b.sent, [{ to: 'a', type: 'restart' }]);
  b.members('a', 'b');
  b.command('disconnect');
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(b.sent.length, 1);
});

test('three renderers recover one missing offer without replacing either healthy call', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let dropped = false;
  const relay = (from, to, signal) => {
    if (!dropped && from === 'a' && to === 'b' && signal.type === 'offer') {
      dropped = true;
      return;
    }
    clients[to].signal(from, signal);
  };
  const clients = {
    a: client(t, 'a', { relay }),
    b: client(t, 'b', { relay }),
    c: client(t, 'c', { relay }),
  };
  for (const peer of Object.values(clients)) {
    peer.ready();
    peer.members('a', 'b', 'c');
  }
  await flush();
  const { a, b, c } = clients;
  assert.equal(dropped, true);
  assert.equal(b.playback.has('a'), false);
  const ac = a.playback.get('c'),
    bc = b.playback.get('c');
  assert.ok(ac?.playing && bc?.playing);
  t.mock.timers.tick(4000);
  await flush();
  assert.equal(a.playback.get('c'), ac);
  assert.equal(b.playback.get('c'), bc);
  assert.equal(c.connections.length, 2);
  for (const peer of [a, b, c]) {
    assert.equal(peer.playback.size, 2);
    for (const call of peer.playback.values()) {
      assert.equal(call.connectionState, 'connected');
      assert.equal(call.playing, true);
    }
  }
});

test('an unrelated roster update cannot discard an offer from a participant still joining', async (t) => {
  const c = client(t, 'c');
  c.ready();
  await flush();
  c.signal('a', offer);
  c.members('b', 'c');
  await flush();
  assert.deepEqual(c.sent, []);
  c.members('a', 'b', 'c');
  await flush();
  assert.equal(c.playback.get('a')?.playing, true);
});

test('manual connect before ready wins over disabled automatic join', async (t) => {
  const b = client(t, 'b', { autoJoin: false });
  b.command('connect');
  b.ready();
  await flush();
  assert.equal(b.getUserMedia.mock.callCount(), 1);
  assert.equal(b.states.at(-1).connected, true);
});

test('leaving before preferences load cancels automatic join', async (t) => {
  const preferences = Promise.withResolvers();
  const b = client(t, 'b', { preferences: preferences.promise });
  b.ready();
  b.command('disconnect');
  preferences.resolve();
  await flush();
  assert.equal(b.getUserMedia.mock.callCount(), 0);
});

test('a temporary playback error retries the speaker without reconnecting the call', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let attempts = 0;
  const b = client(t, 'b', {
    play: async () => {
      if (++attempts === 1) throw Error('Output not ready');
    },
  });
  b.ready();
  b.members('a');
  await flush();
  b.signal('a', offer);
  await flush();
  assert.equal(attempts, 1);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(b.playback.get('a')?.playing, true);
  assert.equal(attempts, 2);
  assert.equal(b.connections.length, 1);
  assert.deepEqual(
    b.sent.map((s) => s.type),
    ['answer'],
  );
});

test('a stuck audio filter falls back to the remote track, never to a previous call', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const file = join(__dirname, '../src/renderer/social/worlds-voice-playback.ts');
  const exports = {};
  class Node {
    delayTime = {};
    gain = {};
    stream = { getTracks: () => [] };
    connect() {}
    disconnect() {}
  }
  class AudioContext {
    createMediaStreamSource() {
      return new Node();
    }
    createAnalyser() {
      return new Node();
    }
    createDelay() {
      return new Node();
    }
    createGain() {
      return new Node();
    }
    createMediaStreamDestination() {
      return new Node();
    }
    async resume() {}
    async close() {}
  }
  const outputs = [];
  class Audio {
    constructor() {
      outputs.push(this);
    }
    play() {
      return new Promise(() => {});
    }
    pause() {}
  }
  vm.runInNewContext(
    ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText,
    {
      exports,
      AudioContext,
      Audio,
      setInterval: () => 1,
      clearInterval() {},
      setTimeout,
      clearTimeout,
    },
  );
  const playback = new exports.WorldsVoicePlayback();
  t.after(() => playback.close());
  const previous = playback.add('a', {});
  const stream = {};
  const active = playback.add('a', stream);
  assert.equal(await previous, undefined);
  assert.equal(outputs[0].srcObject, null);
  assert.equal(outputs[1].srcObject, stream);
  t.mock.timers.tick(2500);
  assert.equal(await active, stream);
  assert.equal(outputs[1].srcObject, null);
});
