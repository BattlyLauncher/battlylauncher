const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { test } = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { BattlyClientAdapter } = require('../dist/main/client/client-adapter');
const { LauncherService } = require('../dist/main/minecraft/launcher-service');
const { LaunchReportState } = require('../dist/main/minecraft/launch-report-state');
const { LaunchMemoryCancelledError } = require('../dist/main/minecraft/launch-memory-preflight');
const { MesaRecoveryAdapter } = require('../dist/main/minecraft/mesa-recovery-adapter');

const engine = 'minecraft-java-core';
const glfw = { type: 'log', stream: 'game', message: 'GLFW error 65542' };

async function options(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'battly-launch-cancel-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { engine, root, gameDirectory: root, version: { id: '1.21.11' }, ...extra };
}

// Use the same ID-scoped cancellation and finalization contract as both launch IPC handlers.
function start(service, config) {
  const id = Symbol('launch');
  const state = new LaunchReportState();
  const events = [];
  const analyses = [];
  const terminal = Promise.withResolvers();
  const started = service.start(
    config,
    (event) => {
      state.observe(event);
      events.push(event);
      if (event.type === 'state' && ['failed', 'exited'].includes(event.state)) {
        terminal.resolve(event.state);
      }
    },
    async (exit, error) => {
      assert.equal(state.beginFinalization(), true);
      analyses.push(await state.shouldAnalyze(error));
    },
    id,
  );
  return {
    events,
    started,
    analyses,
    terminal: terminal.promise,
    cancel: () => state.cancel(() => service.cancel(id)),
  };
}

async function checkEnd(run, expected, analyze) {
  assert.equal(await run.terminal, expected);
  assert.deepEqual(run.analyses, [analyze]);
  assert.equal(run.cancel(), false);
  assert.equal(
    run.events.filter((e) => e.type === 'state' && ['failed', 'exited'].includes(e.state)).length,
    1,
  );
}

test('cancelling while preparing an instance stops before its adapter starts', async (t) => {
  const ready = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const service = new LauncherService(
    [{ engine, launch: () => assert.fail('cancelled instance launched') }],
    async (config, emit) => {
      ready.resolve();
      await gate.promise;
      emit({ type: 'phase', phase: 'verifying' });
      return config;
    },
  );
  const run = start(service, await options(t, { instanceId: 'test-instance' }));
  await ready.promise;
  assert.equal(service.preparing, true);
  assert.equal(run.cancel(), true);
  assert.equal(run.cancel(), false);
  gate.resolve();
  await assert.rejects(run.started, LaunchMemoryCancelledError);
  await checkEnd(run, 'exited', false);
  assert.equal(
    run.events.some((event) => event.type === 'phase'),
    false,
  );
  assert.equal(service.active, false);
});

for (const [label, extra] of [
  ['version', {}],
  ['instance', { instanceId: 'sample' }],
  ['download', { installOnly: true }],
]) {
  test(label + ' cancellation absorbs an adapter failure and discards late progress', async (t) => {
    const completion = Promise.withResolvers();
    let send;
    const service = new LauncherService([
      {
        engine,
        async launch(config, emit) {
          send = emit;
          emit({ type: 'state', state: 'preparing' });
          return {
            completion: completion.promise,
            cancel: () => {
              emit({ type: 'state', state: 'failed' });
              completion.reject(new Error('worker shut down'));
              return true;
            },
          };
        },
      },
    ]);
    const run = start(service, await options(t, extra));
    await run.started;
    assert.equal(run.cancel(), true);
    send({ type: 'progress', current: 1, total: 1, item: 'stale' });
    send({ type: 'state', state: 'running' });
    await checkEnd(run, 'exited', false);
    assert.deepEqual(
      run.events.map((event) => event.state),
      ['preparing', 'exited'],
    );
    assert.equal(service.active, false);
  });
}

test('a cancellation requested before the adapter returns its handle reaches that handle once', async (t) => {
  const ready = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const completion = Promise.withResolvers();
  let stops = 0;
  const service = new LauncherService([
    {
      engine,
      async launch() {
        ready.resolve();
        await gate.promise;
        return {
          completion: completion.promise,
          cancel() {
            stops++;
            completion.reject(new Error('interrupted'));
            return true;
          },
        };
      },
    },
  ]);
  const run = start(service, await options(t, { installOnly: true }));
  await ready.promise;
  assert.equal(run.cancel(), true);
  gate.resolve();
  await run.started;
  await checkEnd(run, 'exited', false);
  assert.equal(stops, 1);
});

test('a failed download is still reported after a rejected or late cancellation', async (t) => {
  const completion = Promise.withResolvers();
  let send;
  let stops = 0;
  const service = new LauncherService([
    {
      engine,
      async launch(config, emit) {
        send = emit;
        return {
          completion: completion.promise,
          cancel() {
            stops++;
            return false;
          },
        };
      },
    },
  ]);
  const run = start(service, await options(t, { installOnly: true }));
  await run.started;
  assert.equal(run.cancel(), false);
  send({ type: 'state', state: 'failed' });
  assert.equal(run.cancel(), false);
  completion.reject(new Error('download failed'));
  await checkEnd(run, 'failed', true);
  assert.equal(stops, 1);
});

test('cancelling the selected instance preserves a concurrent game failure', async (t) => {
  const game = Promise.withResolvers();
  const instance = Promise.withResolvers();
  const service = new LauncherService([
    {
      engine,
      async launch(config, emit) {
        if (!config.instanceId) {
          emit({ type: 'state', state: 'running' });
          return { completion: game.promise, cancel: () => assert.fail('wrong launch') };
        }
        return {
          completion: instance.promise,
          cancel() {
            instance.reject(new Error('stopped'));
            return true;
          },
        };
      },
    },
  ]);
  const playing = start(service, await options(t));
  await playing.started;
  const opening = start(service, await options(t, { instanceId: 'second' }));
  await opening.started;
  assert.equal(opening.cancel(), true);
  await checkEnd(opening, 'exited', false);
  assert.equal(service.active, true);
  game.reject(new Error('Java crashed'));
  await checkEnd(playing, 'failed', true);
  assert.equal(service.active, false);
});

test('Windows wrappers keep the client lease and report the crash if Java refuses cancellation', async (t) => {
  const config = await options(t);
  const ready = Promise.withResolvers();
  const completion = Promise.withResolvers();
  let releases = 0;
  let send;
  const mesa = new MesaRecoveryAdapter(
    {
      engine,
      async launch(config, emit) {
        send = emit;
        ready.resolve();
        return { completion: completion.promise, cancel: () => false };
      },
    },
    { prepare: () => assert.fail('unexpected Mesa attempt') },
    config.root,
    'win32',
  );
  const client = new BattlyClientAdapter(mesa, {
    lease: async () => ({
      environment: {},
      close: () => {
        releases++;
      },
    }),
  });
  const run = start(new LauncherService([client]), config);
  await run.started;
  await ready.promise;
  await setImmediate();
  assert.equal(run.cancel(), false);
  assert.equal(releases, 0);
  send({ type: 'state', state: 'failed' });
  assert.equal(run.cancel(), false);
  completion.reject(new Error('real crash'));
  await checkEnd(run, 'failed', true);
  assert.equal(releases, 1);
});

test('cancelling Mesa while preparing the retry aborts its download, not the finished JVM', async (t) => {
  const config = await options(t);
  const preparing = Promise.withResolvers();
  let launches = 0;
  let previousEvents;
  const mesa = new MesaRecoveryAdapter(
    {
      engine,
      async launch(options, emit) {
        launches++;
        previousEvents = emit;
        emit(glfw);
        emit({ type: 'exit', code: 1, signal: null });
        return {
          completion: Promise.resolve({ code: 1, signal: null }),
          cancel: () => assert.fail('finished JVM'),
        };
      },
    },
    {
      prepare: (config, emit, signal) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          preparing.resolve(signal);
        }),
    },
    config.root,
    'win32',
  );
  const run = start(new LauncherService([mesa]), config);
  await run.started;
  const signal = await preparing.promise;
  previousEvents({ type: 'state', state: 'failed' });
  assert.equal(run.cancel(), true);
  assert.equal(signal.aborted, true);
  await checkEnd(run, 'exited', false);
  assert.equal(launches, 1);
});

test('an immediate stop before Mesa reads its state cannot launch Java', async (t) => {
  const config = await options(t);
  const mesa = new MesaRecoveryAdapter(
    { engine, launch: () => assert.fail('cancelled game started') },
    { prepare: () => assert.fail('unexpected Mesa download') },
    config.root,
    'win32',
  );
  const handle = await mesa.launch(config, () => {});
  assert.equal(handle.cancel(), true);
  assert.equal(handle.cancel(), false);
  await assert.rejects(handle.completion, { name: 'AbortError' });
  assert.equal(handle.cancel(), false);
});

test('cancellation while Mesa acquires the retry handle reaches only the second JVM', async (t) => {
  const config = await options(t);
  const creating = Promise.withResolvers();
  const release = Promise.withResolvers();
  const completion = Promise.withResolvers();
  let launches = 0;
  let stops = 0;
  const mesa = new MesaRecoveryAdapter(
    {
      engine,
      async launch(config, emit) {
        if (++launches === 1) {
          emit(glfw);
          emit({ type: 'state', state: 'failed' });
          return {
            completion: Promise.resolve({ code: 1, signal: null }),
            cancel: () => assert.fail('first JVM already exited'),
          };
        }
        creating.resolve();
        await release.promise;
        return {
          completion: completion.promise,
          cancel: () => {
            stops++;
            emit({ type: 'state', state: 'failed' });
            completion.reject(new Error('retry interrupted'));
            return true;
          },
        };
      },
    },
    { prepare: async (config) => config },
    config.root,
    'win32',
  );
  const run = start(new LauncherService([mesa]), config);
  await run.started;
  await creating.promise;
  assert.equal(run.cancel(), true);
  release.resolve();
  await checkEnd(run, 'exited', false);
  assert.equal(stops, 1);
  assert.equal(launches, 2);
});

test('an already enabled Mesa profile respects cancellation even if its runtime ignores the signal', async (t) => {
  const config = await options(t);
  const preparing = Promise.withResolvers();
  const release = Promise.withResolvers();
  let launches = 0;
  let preparations = 0;
  const mesa = new MesaRecoveryAdapter(
    {
      engine,
      async launch(config, emit) {
        if (++launches === 1) emit(glfw);
        return {
          completion: Promise.resolve({ code: launches === 1 ? 1 : 0, signal: null }),
          cancel: () => false,
        };
      },
    },
    {
      async prepare(config, emit, signal) {
        if (++preparations === 2) {
          preparing.resolve(signal);
          await release.promise;
        }
        return config;
      },
    },
    config.root,
    'win32',
  );
  const initial = await mesa.launch(config, () => {});
  assert.equal((await initial.completion).code, 0);
  assert.equal(initial.cancel(), false);
  const run = start(new LauncherService([mesa]), config);
  await run.started;
  const signal = await preparing.promise;
  assert.equal(run.cancel(), true);
  assert.equal(signal.aborted, true);
  release.resolve();
  await checkEnd(run, 'exited', false);
  assert.equal(launches, 2);
});

test('cancelling while Java is downloading interrupts the runtime request', async (t) => {
  const { ManagedJavaRuntimeService } = require('../dist/main/settings/managed-java-runtime-service');
  const { installLaunchJava } = require('../dist/main/minecraft/prepare-launch-java');
  const { root } = await options(t);
  const controller = new AbortController();
  let requests = 0;
  const service = new ManagedJavaRuntimeService(join(root, 'runtime'), {}, {
    platform: 'win32',
    architecture: 'x64',
    runtimeIndexUrl: 'https://fixture.test/index',
    fetchImplementation: async (_url, init) => {
      requests++;
      controller.abort();
      init.signal.throwIfAborted();
      throw new Error('Java request continued after cancellation');
    },
  });
  await assert.rejects(installLaunchJava(service, 17, () => {}, controller.signal), {
    name: 'AbortError',
  });
  assert.equal(requests, 1);
});
