const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { writeFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const release = require('../dist/main/social/terracotta-release');
const {
  TerracottaRuntime,
  TerracottaStartError,
} = require('../dist/main/social/terracotta-runtime');

async function setup(t, spawn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'Battly conexión '));
  const binary = path.join(root, 'cache', 'terracotta.exe');
  const sessions = path.join(root, 'sessions');
  const runtime = new TerracottaRuntime(path.dirname(binary), sessions);
  t.after(async () => {
    await runtime.stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  t.mock.method(release, 'terracottaRelease', () => ({ prepare: async () => binary }));
  const calls = t.mock.method(childProcess, 'spawn', spawn);
  t.mock.method(global, 'fetch', () => {
    throw Error('Unexpected network request');
  });
  return { runtime, sessions, binary, calls: calls.mock };
}

function spawnError(code) {
  return Object.assign(new Error('spawn ' + code + ' private_path secret_room secret_token'), {
    code,
    errno: -4094,
  });
}

test('a sync UNKNOWN and an asynchronous busy failure recover before connecting once', async (t) => {
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  let attempts = 0;
  const { runtime, sessions, binary } = await setup(t, (file, args, options) => {
    assert.equal(file, binary);
    assert.equal(options.cwd, path.dirname(binary));
    assert.equal(args[0], process.platform === 'win32' ? '--hmcl2' : '--hmcl');
    assert.equal(args[1], path.join(options.env.BATTLY_TERRACOTTA_ROOT, 'port.json'));
    assert.equal(path.dirname(options.env.BATTLY_TERRACOTTA_ROOT), sessions);
    assert.match(options.env.BATTLY_TERRACOTTA_SECRET, /^[0-9a-f]{64}$/);
    if (++attempts === 1) {
      throw spawnError('UNKNOWN');
    }
    if (attempts === 2) {
      const failed = new EventEmitter();
      process.nextTick(() => failed.emit('error', spawnError('EBUSY')));
      return failed;
    }
    writeFileSync(args[1], JSON.stringify({ port: 23456 }));
    process.nextTick(() => child.emit('spawn'));
    return child;
  });
  const requests = [];
  t.mock.method(runtime, 'request', async (url) => {
    requests.push(url.split('?')[0]);
    if (url.startsWith('/panic')) {
      child.exitCode = 0;
      child.emit('exit', 0);
    }
    return {};
  });
  await runtime.connect('guest', 'Player', [], 'secret_room');
  await runtime.stop();
  assert.equal(attempts, 3);
  assert.deepEqual(requests, ['/meta', '/state/guesting', '/state/ide', '/panic']);
  assert.deepEqual(await fs.readdir(sessions), []);
});

for (const [code, expected] of [
  ['UNKNOWN', 3],
  ['EPERM', 1],
  ['EACCES', 1],
  ['ENOENT', 1],
]) {
  test(`spawn ${code}: bounded retries, safe diagnostics and cleanup`, async (t) => {
    const { runtime, sessions, calls } = await setup(t, () => {
      throw spawnError(code);
    });
    await assert.rejects(runtime.connect('guest', 'Player', [], 'secret_room'), (error) => {
      assert.ok(error instanceof TerracottaStartError);
      assert.equal(error.code, 'BATTLY_WORLDS_START_FAILED');
      assert.doesNotMatch(error.message, /spawn|private_path|secret_/);
      if (code === 'EPERM' || code === 'EACCES') {
        assert.match(error.message, /permisos/);
      }
      return true;
    });
    assert.equal(calls.callCount(), expected);
    const diagnostic = await runtime.diagnostics();
    assert.match(diagnostic, new RegExp(`arranque.*${code}.*-4094.*intentos: ${expected}`));
    assert.doesNotMatch(diagnostic, /private_path|secret_/);
    assert.deepEqual(await fs.readdir(sessions), []);
  });
}

test('a process that exited after startup is not spawned again', async (t) => {
  const { runtime, sessions, calls } = await setup(t, () => {
    const child = Object.assign(new EventEmitter(), { exitCode: 23, signalCode: null });
    process.nextTick(() => {
      child.emit('spawn');
      child.emit('exit', 23);
    });
    return child;
  });
  await assert.rejects(runtime.start(), TerracottaStartError);
  assert.equal(calls.callCount(), 1);
  assert.match(await runtime.diagnostics(), /salida al iniciar · 23/);
  assert.deepEqual(await fs.readdir(sessions), []);
});

test('a failed local handshake tears down the child and never exposes the response', async (t) => {
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const { runtime, sessions, calls } = await setup(t, (_file, args) => {
    writeFileSync(args[1], JSON.stringify({ port: 23456 }));
    process.nextTick(() => child.emit('spawn'));
    return child;
  });
  t.mock.method(runtime, 'request', async (url) => {
    if (url === '/meta') {
      throw new Error('secret_token');
    }
    if (url.startsWith('/panic')) {
      child.exitCode = 0;
      child.emit('exit', 0);
    }
    return {};
  });
  await assert.rejects(runtime.start(), TerracottaStartError);
  assert.equal(calls.callCount(), 1);
  assert.equal(child.exitCode, 0);
  const diagnostic = await runtime.diagnostics();
  assert.match(diagnostic, /conexión local/);
  assert.doesNotMatch(diagnostic, /secret_token/);
  assert.deepEqual(await fs.readdir(sessions), []);
});

test('diagnostics only include known native log markers', async (t) => {
  const { runtime, sessions } = await setup(t, () => assert.fail('Unexpected spawn'));
  await fs.mkdir(sessions);
  await fs.writeFile(
    path.join(sessions, 'last-connection-error.json'),
    JSON.stringify({
      markers: ['Cannot find scaffolding server.', 'MC server is at secret_room', 'secret_token'],
    }),
  );
  const diagnostic = await runtime.diagnostics();
  assert.match(diagnostic, /Cannot find scaffolding server/);
  assert.doesNotMatch(diagnostic, /secret_/);
});
