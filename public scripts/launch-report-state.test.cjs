const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { LaunchReportState } = require('../dist/main/minecraft/launch-report-state');
const { MinecraftClientReadyObserver } = require('../dist/main/minecraft/client-ready-observer');
const { IsolatedCoreAdapter } = require('../dist/main/minecraft/isolated-core-adapter');
const { SodiumDriverMonitor } = require('../dist/main/minecraft/sodium-driver-monitor');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');
const { LaunchModDuplicatesError } = require('../dist/main/minecraft/launch-mod-preflight');
const { LaunchMemoryCancelledError } = require('../dist/main/minecraft/launch-memory-preflight');
const { isMinecraftCrashReport } = require('../dist/shared/minecraft/crash-report-contract');

async function analyze(state, exit, extra = {}) {
  const service = new CrashAnalysisService(
    { snapshot: async () => ({ runtime: { ramMaxGb: 4 } }) },
    {},
  );
  const gameDirectory = join(tmpdir(), 'battly-absent-' + randomUUID());
  return service.analyze({
    clientReady: state.clientReady,
    exit,
    instanceId: null,
    gameDirectory,
    launchLogPath: join(gameDirectory, 'launch.log'),
    launchStartedAt: Date.now(),
    ...extra,
  });
}

const driverLog = [
  '[Render thread/ERROR] [Sodium-EarlyDriverScanner]: The game failed to start because the currently installed Intel Graphics Driver is not compatible.',
  'Installed version: 10.18.10.4252',
  'Required version: 10.18.10.5161 (or newer)',
].join('\n');

test('only confirmed readiness changes the title, even when two games overlap', async () => {
  const playing = new LaunchReportState();
  const launching = new LaunchReportState();
  const observer = new MinecraftClientReadyObserver((event) => playing.observe(event), 'linux');
  playing.observe({ type: 'state', state: 'running' });
  launching.observe({ type: 'process', pid: 123 });
  assert.equal(playing.clientReady, false);
  observer.observe({
    type: 'log',
    stream: 'game',
    message: '[Render thread/INFO]: Sound engine started',
  });
  const exit = { code: 1, signal: null };
  for (const state of [playing, launching]) {
    state.observe({ type: 'exit', ...exit });
    state.observe({ type: 'client-ready' });
    assert.equal(state.beginFinalization(), true);
    assert.equal(state.beginFinalization(), false);
    assert.equal(await state.shouldAnalyze(), true);
  }
  const playReport = await analyze(playing, exit);
  assert.equal(playReport.clientReady, true);
  assert.equal(isMinecraftCrashReport(playReport), true);
  assert.equal(isMinecraftCrashReport({ ...playReport, clientReady: 'false' }), false);
  assert.equal((await analyze(launching, exit)).clientReady, undefined);
});

test('only accepted cancellation suppresses the report, never a signal or a rejected late request', async () => {
  const state = new LaunchReportState();
  const adapter = new IsolatedCoreAdapter({ load: () => new Promise(() => {}) }, {});
  const handle = await adapter.launch({}, (event) => state.observe(event));
  assert.equal(
    state.cancel(() => handle.cancel()),
    true,
  );
  const exit = await handle.completion;
  assert.equal(exit.signal, 'SIGTERM');
  assert.equal(state.beginFinalization(), true);
  assert.equal(await state.shouldAnalyze(), false);
  const other = new LaunchReportState();
  assert.equal(
    other.cancel(() => false),
    false,
  );
  other.observe({ type: 'exit', ...exit });
  assert.equal(
    other.cancel(() => assert.fail('already exited')),
    false,
  );
  assert.equal(other.beginFinalization(), true);
  assert.equal(await other.shouldAnalyze(), true);
  assert.equal(isMinecraftCrashReport(await analyze(other, exit)), true);
});

test('Sodium stops are separate from user cancellation and only delivered live reports suppress a second one', async () => {
  for (const delivered of [true, false]) {
    const state = new LaunchReportState();
    const monitor = new SodiumDriverMonitor(async () => delivered);
    monitor.observe({ type: 'log', stream: 'game', message: driverLog });
    state.observe({ type: 'exit', code: null, signal: 'SIGTERM' });
    assert.equal(state.beginFinalization(), true);
    assert.equal(await state.shouldAnalyze(undefined, monitor), !delivered);
    assert.equal(state.cancelled, false);
  }
});

test('preflight and fatal Sodium stay startup reports even if a window appeared early', async () => {
  const state = new LaunchReportState();
  state.observe({ type: 'client-ready' });
  const launchError = new LaunchModDuplicatesError(['sample'], 'fabric');
  assert.equal(await state.shouldAnalyze(launchError), true);
  const preflight = await analyze(state, null, { launchError });
  assert.equal(preflight.stage, 'preflight');
  assert.equal(preflight.clientReady, undefined);
  const sodium = await analyze(state, null, { sodiumDriverLog: driverLog });
  assert.equal(sodium.issues[0].id, 'sodium-driver');
  assert.equal(sodium.clientReady, undefined);
  assert.equal(await state.shouldAnalyze(new LaunchMemoryCancelledError()), false);
});
