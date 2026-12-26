const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');
const { CoreLaunchFailure } = require('../dist/main/minecraft/core-launch-failure');
const { IsolatedCoreAdapter } = require('../dist/main/minecraft/isolated-core-adapter');
const { EventEmitter } = require('node:events');
const { configureDownloadRecovery } = require('../dist/main/minecraft/launch-download-retry');
const { isMinecraftLaunchEvent } = require('../dist/shared/minecraft/launch-contract');
const { launchDiagnostics } = require('../dist/main/minecraft/launch-diagnostics');
const { isMinecraftCrashReport } = require('../dist/shared/minecraft/crash-report-contract');

const timeout =
  'Failed to download critical file: ' +
  'c'.repeat(40) +
  ' - Network inactivity timeout after 10000 ms';
const vulkan = 'java.lang.UnsatisfiedLinkError: Failed to locate library: vulkan-1.dll';
const denied = 'minecraft-java-core launch failed: spawn EPERM';
const prefix =
  'minecraft-java-core launch failed: Failed to download critical file: ucrtbase.dll - ';
const ids = (report) => report.issues.map((issue) => issue.id);

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-guide-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const service = new CrashAnalysisService(
    { snapshot: async () => ({ runtime: { ramMaxGb: 2 } }) },
    {},
  );
  const log = join(root, 'game.log');
  const analyze = async (data, error, code = 1) => {
    await fs.writeFile(log, data);
    return service.analyze({
      gameDirectory: root,
      launchStartedAt: Date.now() - 1000,
      launchLogPath: log,
      instanceId: null,
      exit: error ? null : { code, signal: null },
      launchError: error,
    });
  };
  return { root, analyze };
}

test('the Java command was prepared but spawn EPERM prevented startup', async (t) => {
  const { analyze } = await fixture(t);
  const report = await analyze(
    '[memory-preflight] {"severity":"unknown"}\n[inicio] Comando de Java preparado (51 argumentos)\nmessage: spawn EPERM\nerrno: -4048',
    new Error(denied),
  );
  assert.ok(isMinecraftCrashReport(report));
  assert.deepEqual(ids(report), ['java-spawn-denied']);
  assert.equal(report.issues[0].guidance.windows?.policy, undefined);
  assert.doesNotMatch(JSON.stringify(report), /Avast|Defender|AppLocker/);
});

test('a completed download rejected during rename is not a network timeout', async (t) => {
  const { root, analyze } = await fixture(t);
  const dll = join(root, "Java user's files", 'ucrtbase.dll');
  const message =
    prefix + "EPERM: operation not permitted, rename '" + dll + ".tmp' -> '" + dll + "'";
  const report = await analyze('PROGRESO Java 100%\n[error] ' + message, new Error(message));
  assert.deepEqual(ids(report), ['file-replace-denied']);
  assert.equal(report.issues[0].guidance.file, 'ucrtbase.dll');
  assert.equal(report.issues[0].evidence.length, 1);
  assert.equal(report.issues[0].repairs.length, 0);
});

test('log-only reports cannot request Windows process inspection', async (t) => {
  const { root, analyze } = await fixture(t);
  const data =
    prefix + "EBUSY: resource busy or locked, rename 'a' -> '" + join(root, 'game.log') + "'";
  const report = await analyze(JSON.stringify({ event: { message: data } }));
  assert.equal(report.issues[0].guidance.windows, undefined);
  assert.equal(report.issues[0].guidance.file, 'game.log');
  assert.deepEqual(
    ids(await analyze('[CHAT] ' + data + '\n[CHAT] ' + timeout + '\n[CHAT] ' + vulkan)),
    [],
  );
});

test(
  'Windows names are local evidence only for the exact failed operation',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { root, analyze } = await fixture(t);
    const probe = require('../dist/main/minecraft/windows-file-holders');
    const file = join(root, 'runtime', 'javaw.exe');
    const policy = t.mock.method(probe, 'windowsBlockPolicy', async (target) =>
      target === file ? 'AppLocker' : undefined,
    );
    const holders = t.mock.method(probe, 'findWindowsFileHolders', async () => ['test-host.exe']);
    const report = await analyze('', new CoreLaunchFailure(denied, file));
    assert.equal(report.issues[0].guidance.windows.policy, 'AppLocker');
    assert.equal(policy.mock.callCount(), 1);
    assert.equal(holders.mock.callCount(), 0);
    assert.doesNotMatch(JSON.stringify(report), /javaw\.exe/);
    const log = join(root, 'debug.log');
    const blocked = await analyze(
      '',
      new Error("EBUSY: resource busy or locked, unlink '" + log + "'"),
    );
    assert.deepEqual(ids(blocked), ['access-denied']);
    assert.equal(blocked.issues[0].guidance.file, 'debug.log');
    assert.deepEqual(blocked.issues[0].guidance.windows.holders, ['test-host.exe']);
    assert.deepEqual(holders.mock.calls[0].arguments, [log, [root]]);
    assert.doesNotMatch(blocked.rawLog, /test-host/);
  },
);

test('timeout preserves duration, hides opaque asset IDs and excludes generic server timeouts', async (t) => {
  const { analyze } = await fixture(t);
  const report = await analyze(
    '[error] ' + timeout,
    new CoreLaunchFailure('minecraft-java-core launch failed: ' + timeout),
  );
  assert.deepEqual(ids(report), ['download-inactivity']);
  assert.equal(report.issues[0].guidance.inactivityMs, 10000);
  assert.equal(report.issues[0].guidance.file, undefined);
  assert.equal(report.issues[0].guidance.windows, undefined);
  assert.deepEqual(ids(await analyze('Disconnected from server: Timed out')), []);
  assert.equal(await analyze('[WARN] ' + timeout, undefined, 0), null);
});

test('Vulkan probe is advisory unless fatal, and ignored after OpenGL recovery', async (t) => {
  const { analyze } = await fixture(t);
  const signal =
    '[LWJGL] Failed to load a library. Possible solutions:\n[main/WARN]: Failed to load Vulkan loader\n' +
    vulkan;
  const report = await analyze(signal);
  assert.deepEqual(ids(report), ['vulkan-loader']);
  assert.equal(report.issues[0].confidence, 'medium');
  assert.equal(await analyze(signal, undefined, 0), null);
  const recovered =
    signal + '\n[Render thread/INFO]: Using graphics backend OpenGL, using drivers: 3.3.0\n';
  assert.deepEqual(ids(await analyze(recovered + 'java.lang.OutOfMemoryError: Java heap space')), [
    'java-heap',
  ]);
  assert.deepEqual(ids(await analyze(recovered + 'java.lang.UnsatisfiedLinkError: other.dll')), [
    'native-library',
  ]);
  assert.equal((await analyze('Caused by: ' + vulkan)).issues[0].severity, 'critical');
  const logs = [
    { name: 'launch.log', content: signal },
    { name: 'latest.log', content: recovered },
  ];
  assert.deepEqual(launchDiagnostics(logs), []);
  assert.deepEqual(
    ids(await analyze(recovered + '[LWJGL] Failed to load a library. Possible solutions:')),
    [],
  );
});

test('environment memory limit is actionable only with an associated heap error', async (t) => {
  const { analyze } = await fixture(t);
  const env = 'Picked up _JAVA_OPTIONS: -Dkey=private-value -Xmx512M';
  assert.deepEqual(ids(await analyze(env)), []);
  const report = await analyze(env + '\njava.lang.OutOfMemoryError: Java heap space');
  assert.deepEqual(ids(report), ['java-environment-memory']);
  assert.match(report.issues[0].evidence[0].line, /_JAVA_OPTIONS.*-Xmx512M/);
  assert.doesNotMatch(JSON.stringify(report), /private-value/);
  assert.equal(report.issues[0].repairs.length, 0);
});

const cases = {
  'java-spawn-missing': 'Error: spawn C:/Minecraft/Java 8/bin/javaw.exe ENOENT',
  'download-integrity':
    'Minecraft core download failed after 3 attempts\nCaused by: Minecraft core checksum mismatch',
  'legacy-launchwrapper':
    'ClassCastException: java.base/jdk.internal.loader.ClassLoaders$AppClassLoader cannot be cast to java.base/java.net.URLClassLoader\n at net.minecraft.launchwrapper.Launch.<init>(Launch.java:34)',
  'forge-java-module':
    'IllegalAccessError: class cpw.mods.modlauncher.SecureJarHandler cannot access class sun.security.util.ManifestEntryVerifier because module java.base does not export sun.security.util',
  'linux-library-mapping':
    'java.lang.UnsatisfiedLinkError: /tmp/liblwjgl64.so: failed to map segment from shared object',
  'x11-display': 'Failed to initialize GLFW\nX11: The DISPLAY environment variable is missing',
};
for (const [id, content] of Object.entries(cases))
  test('community case: ' + id, async (t) => {
    const { analyze } = await fixture(t);
    const report = await analyze(content);
    assert.deepEqual(ids(report), [id]);
    assert.equal(report.issues[0].repairs.length, 0);
  });
test('unrelated sources do not jointly trigger a compound rule', () => {
  const sources = cases['legacy-launchwrapper']
    .split('\n')
    .map((content, index) => ({ name: String(index), content }));
  assert.deepEqual(launchDiagnostics(sources), []);
});

function profile(root) {
  const descriptor = {
    version: 'test',
    url: 'https://example.invalid/core',
    sha256: 'b'.repeat(64),
  };
  return {
    engine: 'minecraft-java-core',
    root,
    gameDirectory: root,
    version: { id: '1.21.1', type: 'release' },
    authorization: {
      type: 'offline',
      name: 'Test',
      uuid: 'test-id',
      accessToken: 'test-token',
      clientToken: 'test-client',
    },
    javaArguments: [],
    gameArguments: [],
    memory: { minimumMiB: 512, maximumMiB: 1024 },
    window: { width: 800, height: 600, fullscreen: false },
    core: {
      descriptor,
      loader: { enabled: false, type: 'vanilla', build: '' },
      timeoutMs: 10000,
      downloadConcurrency: 50,
      ignored: [],
      verify: true,
      beforeLaunch: null,
      resourceUrl: null,
    },
  };
}

test('download notices accept only bounded, local program names', () => {
  const notice = { type: 'download-retry', reason: 'locked', attempt: 1, holders: ['javaw.exe'] };
  assert.ok(isMinecraftLaunchEvent(notice));
  assert.ok(!isMinecraftLaunchEvent({ ...notice, reason: 'network' }));
  assert.ok(!isMinecraftLaunchEvent({ ...notice, holders: ['C:\\Apps\\javaw.exe'] }));
  assert.ok(!isMinecraftLaunchEvent({ ...notice, attempt: 0 }));
});

test('the queue advances past a stalled item, preserves progress and retries until it recovers', async (t) => {
  const delays = [];
  t.mock.method(require('node:timers/promises'), 'setTimeout', async (ms) => delays.push(ms));
  const settings = profile('demo');
  const notices = [];
  const batches = [];
  const progress = [];
  const starts = [];
  const files = ['first/shared.bin', 'trouble', 'last/shared.bin'].map((path) => ({
    path,
    length: 100,
  }));
  const helpers = { replaceFileWithRetry: async () => {} };
  class Queue extends EventEmitter {
    async downloadFileMultiple(pending, size, limit, wait) {
      batches.push({ pending, size, limit, wait });
      let done = 0;
      for (const file of pending) {
        const name = file.path.split('/').pop();
        this.emit('file-start', name);
        if (name === 'trouble' && batches.length <= 8) {
          this.emit('progress', done + 30, size);
          this.emit('error', new Error(timeout));
          assert.fail('retry must stay inside the download queue');
        }
        await helpers.replaceFileWithRetry(file.path + '.tmp', file.path);
        this.emit('file-complete', name);
        done += file.length;
        this.emit('progress', done, size);
      }
    }
  }
  configureDownloadRecovery(Queue, helpers, settings, (e) => notices.push(e));
  const queue = new Queue();
  queue.on('error', assert.fail);
  queue.on('file-start', (name) => starts.push(name));
  queue.on('progress', (current, total) => progress.push([current, total]));
  await queue.downloadFileMultiple(files, 300, 1, 60000);
  assert.equal(batches.length, 9);
  assert.deepEqual(batches[1], { pending: [files[2], files[1]], size: 200, limit: 1, wait: 60000 });
  assert.deepEqual(batches[2].pending, [files[1]]);
  assert.deepEqual(starts, ['shared.bin', 'trouble', 'shared.bin']);
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.deepEqual(
    notices.map((e) => e.attempt),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.deepEqual(progress.at(-1), [300, 300]);
  assert.ok(
    progress.every(([current, total], i) => total === 300 && (!i || current >= progress[i - 1][0])),
  );
});

test('temporary file locks retry the verified copy without collecting names in the game log', async (t) => {
  t.mock.method(require('node:timers/promises'), 'setTimeout', async () => {});
  const probe = require('../dist/main/minecraft/windows-file-holders');
  const { AsyncLocalStorage } = require('node:async_hooks');
  const launch = new AsyncLocalStorage();
  t.mock.method(probe, 'findWindowsFileHolders', async (target) => {
    assert.equal(launch.getStore(), undefined);
    assert.equal(target, 'ucrtbase.dll');
    return ['javaw.exe'];
  });
  let requests = 0;
  const sources = [];
  const helpers = {
    async replaceFileWithRetry(tmp) {
      sources.push(tmp);
      if (sources.length <= 3) throw Object.assign(new Error('locked'), { code: 'EPERM' });
    },
  };
  class Queue extends EventEmitter {
    async downloadFileMultiple(files) {
      requests++;
      await helpers.replaceFileWithRetry('verified.tmp', files[0].path);
    }
  }
  const events = [];
  configureDownloadRecovery(Queue, helpers, profile('demo'), (e) => events.push(e));
  await launch.run(true, () => new Queue().downloadFileMultiple([{ path: 'ucrtbase.dll' }], 500));
  assert.equal(requests, 1);
  assert.deepEqual(sources, Array(4).fill('verified.tmp'));
  assert.deepEqual(events.at(-1), {
    type: 'download-retry',
    reason: 'locked',
    attempt: 3,
    holders: ['javaw.exe'],
  });
  assert.ok(events.every((e) => e.type === 'download-retry'));
});

test('permanent errors stop, wrong hashes never count as a successful download', async (t) => {
  t.mock.method(require('node:timers/promises'), 'setTimeout', async () => {});
  for (const cause of [
    'HTTP 404: Not Found',
    'HTTP 403: Forbidden',
    'ENOSPC',
    'spawn EPERM',
    'SHA-1 mismatch for data',
  ]) {
    let runs = 0;
    class Queue extends EventEmitter {
      async downloadFileMultiple() {
        runs++;
        if (runs > 2) throw new Error('infinite retry');
        throw new Error(prefix + cause);
      }
    }
    const events = [];
    configureDownloadRecovery(Queue, undefined, profile('demo'), (e) => events.push(e));
    await assert.rejects(
      new Queue().downloadFileMultiple([{ path: 'data', length: 1 }], 1),
      new RegExp(cause),
    );
    assert.equal(runs, cause.startsWith('SHA') ? 2 : 1);
    assert.equal(events.length, runs - 1);
  }
  const { analyze } = await fixture(t);
  assert.deepEqual(ids(await analyze(prefix + 'SHA-1 mismatch for data')), ['download-integrity']);
});

test(
  'cancelling an automatic retry stops the installation before the next request',
  { timeout: 10000 },
  async (t) => {
    const { root } = await fixture(t);
    const options = { ...profile(root), installOnly: true };
    await fs.writeFile(
      join(root, 'index.js'),
      `
    const {EventEmitter}=require('node:events');
    const {appendFileSync}=require('node:fs');
    const {join}=require('node:path');
    exports.Downloader=class extends EventEmitter {
      async downloadFileMultiple() {
        appendFileSync(join(__dirname,'requests.txt'),'X');
        throw new Error('Failed to download critical file: data - HTTP 503: Service Unavailable');
      }
    };
    exports.Launch=class extends EventEmitter {
      Launch() { return this.start(); }
      start() { throw new Error('unexpected game launch'); }
      DownloadGame() {
        return new exports.Downloader().downloadFileMultiple([{path:'data',length:32}],32);
      }
    };
  `,
    );
    const adapter = new IsolatedCoreAdapter(
      { load: async () => {}, installedPath: root },
      options.core.descriptor,
    );
    const events = [];
    const handle = await adapter.launch(options, (event) => {
      events.push(event);
      if (event.type === 'download-retry') handle.cancel();
    });
    t.after(() => handle.cancel());
    assert.equal((await handle.completion).signal, 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 1150));
    assert.equal(await fs.readFile(join(root, 'requests.txt'), 'utf8'), 'X');
    assert.equal(handle.cancel(), false);
    assert.ok(!events.some((event) => event.state === 'failed' || event.type === 'process'));
  },
);

test('a single worker retries pending downloads before starting Java and keeps spawn evidence private', async (t) => {
  const { root } = await fixture(t);
  const options = profile(root);
  const executable = join(root, 'unavailable', 'java.exe');
  const adapter = new IsolatedCoreAdapter(
    { load: async () => {}, installedPath: root },
    options.core.descriptor,
  );
  await fs.writeFile(
    join(root, 'index.js'),
    `
    const {EventEmitter}=require('node:events');
    const {spawn}=require('node:child_process');
    let runs = 0;
    exports.Downloader=class extends EventEmitter {
      async downloadFileMultiple(files, size, limit, wait) {
        if (++runs===1) {
          if(limit!==50 || wait!==10000) throw new Error('Bad initial settings');
          const error = new Error(${JSON.stringify(timeout)});
          if (this.listenerCount('error')) this.emit('error',error);
          throw error;
        }
        if (runs!==2 || limit!==4 || wait!==30000) throw new Error('Bad retry settings');
      }
    };
    exports.Launch=class extends EventEmitter{
      async Launch(opts) {
        this.emit('phase',{phase:'downloading'});
        const download = new exports.Downloader();
        download.on('error', e => this.emit('error',e));
        await download.downloadFileMultiple([{path:'asset',size:80}],80,opts.downloadFileMultiple,opts.timeout);
        this.emit('data','Launching with arguments [test]');
        spawn(${JSON.stringify(executable)},['-version']);
      }
    };
  `,
  );
  const events = [];
  const handle = await adapter.launch(options, (event) => events.push(event));
  await assert.rejects(handle.completion, (error) => {
    assert.ok(error instanceof CoreLaunchFailure);
    assert.equal(error.javaExecutable, executable);
    assert.equal(JSON.stringify(error), '{}');
    return true;
  });
  assert.deepEqual(
    events.filter((e) => e.type === 'download-retry'),
    [{ type: 'download-retry', reason: 'network', attempt: 1 }],
  );
  assert.equal(events.filter((e) => e.phase === 'downloading').length, 1);
  assert.equal(events.filter((e) => e.state === 'failed').length, 1);
  assert.ok(events.every(isMinecraftLaunchEvent));
  assert.equal(options.core.downloadConcurrency, 50);
  assert.equal(options.core.timeoutMs, 10000);
});
