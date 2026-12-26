const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { MesaRecoveryAdapter } = require('../dist/main/minecraft/mesa-recovery-adapter');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');

async function analyze(root, exit, messages) {
  const launchLogPath = join(root, 'launch.log');
  await writeFile(launchLogPath, messages.join('\n'));
  const service = new CrashAnalysisService(
    { snapshot: async () => ({ runtime: { ramMaxGb: 4 } }) },
    {},
  );
  return service.analyze({
    gameDirectory: root,
    instanceId: null,
    launchLogPath,
    launchStartedAt: Date.now() - 1000,
    exit,
  });
}

for (const repeated of [false, true])
  test(`GLFW code zero retries Mesa and records ${repeated ? 'failed' : 'enabled'}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'battly-mesa-zero-'));
    let launches = 0,
      preparations = 0;
    const adapter = {
      engine: 'minecraft-java-core',
      launch: async (options, emit) => {
        launches++;
        if (launches === 1 || repeated)
          emit({
            type: 'log',
            stream: 'game',
            message: 'GLFW error 65542: WGL: The driver does not appear to support OpenGL',
          });
        emit({ type: 'exit', code: 0, signal: null });
        return { completion: Promise.resolve({ code: 0, signal: null }), cancel: () => true };
      },
    };
    try {
      const wrapper = new MesaRecoveryAdapter(
        adapter,
        {
          prepare: async (options) => {
            preparations++;
            return options;
          },
        },
        root,
        'win32',
      );
      const events = [];
      const handle = await wrapper.launch(
        { gameDirectory: root, version: { id: '1.20.1' }, javaPath: 'C:/java/bin/javaw.exe' },
        (event) => events.push(event),
      );
      const exit = await handle.completion;
      assert.equal(launches, 2);
      assert.equal(preparations, 1);
      assert.equal(exit.code, 0);
      assert.deepEqual(
        events.filter((event) => event.type === 'exit'),
        [{ type: 'exit', code: 0, signal: null }],
      );
      const log = events.filter((event) => event.type === 'log').map((event) => event.message);
      const report = await analyze(root, exit, log);
      if (repeated) {
        assert.equal(report.exitCode, 0);
        assert.deepEqual(
          report.issues.map((issue) => issue.id),
          ['opengl-driver'],
        );
        assert.deepEqual(report.issues[0].repairs, []);
      } else {
        assert.equal(report, null);
      }
      assert.equal(await analyze(root, { code: 0, signal: null }, log), null);
      const state = JSON.parse(
        await readFile(
          join(
            root,
            (await readdir(root)).find((name) => name.endsWith('.json')),
          ),
          'utf8',
        ),
      );
      assert.equal(state.state, repeated ? 'failed' : 'enabled');
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

for (const scenario of ['download-failed', 'cancelled', 'rendered', 'chat', 'retry-rendered']) {
  test('Mesa zero exit distinguishes ' + scenario, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'battly-mesa-result-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    let launches = 0;
    const fault = 'GLFW error 65543: WGL: Failed to create OpenGL context';
    const adapter = {
      engine: 'minecraft-java-core',
      async launch(options, emit) {
        launches++;
        const log = (message) => emit({ type: 'log', stream: 'game', message });
        log(scenario === 'chat' ? '[CHAT] ' + fault : fault);
        if (scenario === 'rendered' || (scenario === 'retry-rendered' && launches === 2)) {
          log('Created: 1024x1024x4 minecraft:textures/atlas/blocks.png-atlas');
        }
        return { completion: Promise.resolve({ code: 0, signal: null }), cancel: () => true };
      },
    };
    const messages = [];
    const runtime = {
      async prepare(options) {
        if (scenario === 'cancelled') handle.cancel();
        if (scenario === 'download-failed') throw new Error('test download failed');
        return options;
      },
    };
    const wrapper = new MesaRecoveryAdapter(adapter, runtime, root, 'win32');
    const handle = await wrapper.launch(
      { gameDirectory: root, version: { id: '1.20.1' }, javaPath: 'C:/java/bin/javaw.exe' },
      (event) => {
        if (event.type === 'log') messages.push(event.message);
      },
    );
    const exit = await handle.completion;
    assert.equal(exit.code, 0);
    assert.equal(launches, scenario === 'retry-rendered' ? 2 : 1);
    const report = await analyze(root, exit, messages);
    if (scenario === 'download-failed') {
      assert.equal(report.issues[0].id, 'opengl-driver');
      assert.match(report.issues[0].evidence[0].line, /65543/);
    } else {
      assert.equal(report, null);
    }
  });
}

test('a later non-graphics failure preserves proven Mesa rendering', async () => {
  const root = await mkdtemp(join(tmpdir(), 'battly-mesa-rendered-'));
  let launches = 0;
  const adapter = {
    engine: 'minecraft-java-core',
    launch: async (options, emit) => {
      launches++;
      emit({
        type: 'log',
        stream: 'game',
        message:
          launches === 1
            ? 'GLFW error 65542'
            : 'Created: 1024x1024x4 minecraft:textures/atlas/blocks.png-atlas',
      });
      return { completion: Promise.resolve({ code: 1, signal: null }), cancel: () => true };
    },
  };
  try {
    const wrapper = new MesaRecoveryAdapter(
      adapter,
      { prepare: async (options) => options },
      root,
      'win32',
    );
    const handle = await wrapper.launch(
      { gameDirectory: root, version: { id: '1.20.1' }, javaPath: 'C:/java/bin/javaw.exe' },
      () => {},
    );
    assert.equal((await handle.completion).code, 1);
    const state = JSON.parse(
      await readFile(
        join(
          root,
          (await readdir(root)).find((name) => name.endsWith('.json')),
        ),
        'utf8',
      ),
    );
    assert.equal(state.state, 'enabled');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
