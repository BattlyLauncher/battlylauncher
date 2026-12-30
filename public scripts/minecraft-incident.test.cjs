const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildMinecraftIncident } = require('../dist/main/diagnostics/minecraft-incident');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-incident-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const gameDirectory = join(root, 'instance');
  await fs.mkdir(gameDirectory);
  return {
    gameDirectory,
    version: '1.20.1',
    loader: 'forge',
    loaderVersion: 'latest',
    report: { exitCode: 1, rawLog: '', issues: [] },
  };
}

test('describes the failed game using its resolved loader, heap, causal stack and actual pack choices', async (t) => {
  const input = await fixture(t);
  const root = input.gameDirectory;
  for (const dir of ['mods', 'resourcepacks', 'shaderpacks', 'config'])
    await fs.mkdir(join(root, dir));
  for (const name of [
    'mods/fabric-api-0.123.jar',
    'mods/disabled.jar.disabled',
    'resourcepacks/Animated blocks.zip',
    'resourcepacks/Other.zip',
    'shaderpacks/Bright.zip',
    'shaderpacks/Dark.zip',
    'config/sodium-options.json',
    'config/session-secret.properties',
    'config/other.txt',
  ]) {
    await fs.writeFile(join(root, name), 'ForbiddenText');
  }
  await fs.writeFile(
    join(root, 'options.txt'),
    [
      'resourcePacks:["vanilla","file/Animated blocks.zip","file/ForbiddenText.zip"]',
      'preferredGraphicsBackend:vulkan',
      'server:ForbiddenText',
      'renderDistance:16',
      'fullscreen:false',
      'graphicsMode:ForbiddenText',
      'simulationDistance:10',
    ].join('\n'),
  );
  await fs.writeFile(
    join(root, 'config/iris.properties'),
    'shaderPack=Bright.zip\nenableShaders=true\ncomment=ForbiddenText',
  );
  const ctx = {
    minecraft: { id: '1.21.1' },
    loader: { type: 'fabric', build: 'latest' },
    javaPath: 'C:\\Users\\ForbiddenText',
    memory: { minimumMiB: 512, maximumMiB: 3072 },
  };
  input.report.rawLog = [
    '[launch-context] ' + JSON.stringify(ctx),
    '[launch-memory] {"maximumMiB":4096}',
    '[main/INFO] Loading Minecraft 1.21.1 with Fabric Loader 0.16.0',
    'Java Version: 21.0.6, Eclipse Adoptium',
    'Graphics card #0 name: NVIDIA GeForce RTX 4070',
    'java.lang.RuntimeException: Could not execute entrypoint',
    '\tat net.fabric.LoaderImpl.launch(LoaderImpl.java:50)',
    'Caused by: java.lang.OutOfMemoryError: Java heap space',
    '\tat example.mod.Machine.tick(Machine.java:302)',
    '\t... 14 more',
  ].join('\n');
  input.report.issues = [
    {
      id: 'java-heap',
      title: 'Minecraft se quedó sin memoria Java',
      confidence: 'high',
      severity: 'critical',
      evidence: [{ line: 'Java heap space', file: 'ForbiddenText' }],
      mods: [{ id: 'fabric-api', version: '0.123', file: 'ForbiddenText' }],
    },
  ];
  const result = await buildMinecraftIncident(input);
  assert.equal(result.category, 'java-heap');
  assert.equal(result.errorName, 'OutOfMemoryError');
  assert.match(result.message, /Java heap space/);
  assert.match(result.stack, /LoaderImpl.java:50[\s\S]*Caused by:[\s\S]*Machine.java:302/);
  assert.match(result.log, /fabric-api 0\.123/);
  assert.equal(result.system.java, '21.0.6');
  assert.equal(result.system.gpu, 'NVIDIA GeForce RTX 4070');
  assert.ok(result.system.ramMiB > 0);
  assert.equal(result.game.version, '1.21.1');
  assert.equal(result.game.loader, 'fabric');
  assert.equal(result.game.loaderVersion, '0.16.0');
  assert.equal(result.game.minMemoryMiB, 512);
  assert.equal(result.game.maxMemoryMiB, 4096);
  assert.deepEqual(result.game.mods, ['fabric-api-0.123.jar']);
  assert.deepEqual(result.game.configs, ['iris.properties', 'sodium-options.json']);
  assert.deepEqual(result.game.resourcepacks, ['active: Animated blocks.zip', 'Other.zip']);
  assert.deepEqual(result.game.shaders, ['active: Bright.zip', 'Dark.zip']);
  for (const value of [
    'preferredGraphicsBackend=vulkan',
    'renderDistance=16',
    'fullscreen=false',
    'enableShaders=true',
  ])
    assert.ok(result.game.options.includes(value));
  assert.doesNotMatch(JSON.stringify(result), /ForbiddenText|session-secret|disabled\.jar/);
});

test('uses the crash panel analysis for this launch, excluding a stale latest.log and launcher JSON metadata', async (t) => {
  const { gameDirectory } = await fixture(t);
  const analyzer = new CrashAnalysisService(
    { snapshot: async () => ({ runtime: { ramMaxGb: 2 } }) },
    {},
  );
  const launchLogPath = join(gameDirectory, 'launch.jsonl');
  await fs.mkdir(join(gameDirectory, 'logs'));
  const stale = join(gameDirectory, 'logs', 'latest.log');
  await fs.writeFile(stale, 'java.io.IOException: ForbiddenText');
  await fs.utimes(stale, new Date(0), new Date(0));
  const launchStartedAt = Date.now();
  await fs.writeFile(
    launchLogPath,
    [
      '[launch-memory] {"minimumMiB":512,"maximumMiB":2048}',
      'java.lang.RuntimeException: Mod crashed',
      'Caused by: java.lang.OutOfMemoryError: Java heap space',
      ' at net.example.Mod.tick(Mod.java:887)',
    ]
      .map((message) => JSON.stringify({ event: { message }, privateData: 'ForbiddenText' }))
      .join('\n'),
  );
  const report = await analyzer.analyze({
    gameDirectory,
    launchLogPath,
    launchStartedAt,
    instanceId: null,
    exit: { code: 1, signal: null },
    clientReady: true,
  });
  assert.ok(report);
  const result = await buildMinecraftIncident({ report, gameDirectory, version: '1.21.1' });
  assert.equal(result.category, 'java-heap');
  assert.match(result.stack, /Mod\.java:887/);
  assert.equal(result.game.maxMemoryMiB, 2048);
  assert.doesNotMatch(JSON.stringify(result), /ForbiddenText|launch\.jsonl|latest\.log/);
});

test('only includes typed rendering options and never reads nested or custom config text', async (t) => {
  const input = await fixture(t);
  const config = join(input.gameDirectory, 'config');
  await fs.mkdir(config);
  await fs.writeFile(
    join(config, 'sodium-options.json'),
    JSON.stringify({
      quality: { leaves_quality: 'FANCY', weather_quality: 'ForbiddenText', vignette: false },
      performance: {
        chunk_builder_threads: 4,
        always_defer_chunk_updates_v2: false,
        use_entity_culling: true,
        use_no_error_context: 'ForbiddenText',
        extra: 'ForbiddenText',
        animate_only_visible_textures: 123,
      },
      advanced: { use_advanced_staging_buffers: true, extra: 'ForbiddenText' },
      custom: { info: 'ForbiddenText', use_fog_occlusion: true },
    }),
  );
  await fs.writeFile(
    join(config, 'oculus.properties'),
    'enableShaders=false\nshaderPack=ForbiddenText',
  );
  const data = await buildMinecraftIncident(input);
  for (const pair of [
    'sodium.leaves_quality=FANCY',
    'sodium.vignette=false',
    'sodium.chunk_builder_threads=4',
    'sodium.always_defer_chunk_updates=false',
    'sodium.use_entity_culling=true',
    'sodium.use_advanced_staging_buffers=true',
    'enableShaders=false',
  ])
    assert.ok(data.game.options.includes(pair));
  assert.doesNotMatch(
    JSON.stringify(data),
    /ForbiddenText|weather_quality|use_no_error_context|use_fog_occlusion|animate_only_visible_textures/,
  );
  await fs.writeFile(
    join(config, 'sodium-options.json'),
    '{"performance":{"chunk_builder_threads":9999}}',
  );
  assert.doesNotMatch(JSON.stringify(await buildMinecraftIncident(input)), /chunk_builder_threads/);
});

test('counts the active marker in the per-pack limit and prefers packs in load order', async (t) => {
  const input = await fixture(t);
  const dir = join(input.gameDirectory, 'resourcepacks');
  await fs.mkdir(dir);
  const names = ['Animated '.repeat(16) + '1234.zip', 'Plain.zip'];
  for (const name of names) await fs.writeFile(join(dir, name), '');
  await fs.writeFile(
    join(input.gameDirectory, 'options.txt'),
    'resourcePacks:' + JSON.stringify(names.map((name) => 'file/' + name)),
  );
  const data = await buildMinecraftIncident(input);
  assert.equal(data.game.resourcepacks[0].length, 160);
  assert.deepEqual(
    data.game.resourcepacks,
    names.map((name) => 'active: ' + name),
  );
});

test('omits sensitive lines, paths, chats, identifiers and arbitrary console content', async (t) => {
  const input = await fixture(t);
  input.report.rawLog = [
    'java.io.IOException: Could not read C:\\Users\\ForbiddenText Here\\data',
    'Caused by: java.io.IOException: could not read /home/ForbiddenText/worlds',
    'java.lang.IllegalArgumentException: Bearer ForbiddenText',
    'java.lang.RuntimeException: email ForbiddenText@example.com',
    '[Render thread/ERROR]: [CHAT] Failed ForbiddenText',
    '[Render thread/INFO]: [CHAT] [launch-context] {"minecraft":{"id":"ForbiddenText"}}',
    '[Render thread/INFO]: [System Chat] Graphics card #0 name: ForbiddenText',
    'Caused by: java.io.IOException: Could not read file:///home/ForbiddenText Here/worlds',
    'java.lang.IllegalStateException: could not read ..\\ForbiddenText',
    'java.lang.RuntimeException: Unknown session_id=ForbiddenText',
    '[main/ERROR]: failed to load https://example.com/ForbiddenText',
    'java.lang.IllegalArgumentException: --username ForbiddenText',
    '[INFO] Setting user: ForbiddenText',
    'ForbiddenText',
    'java.util.zip.ZipException: zip END header not found',
  ].join('\n');
  const incident = await buildMinecraftIncident(input);
  assert.doesNotMatch(JSON.stringify(incident), /ForbiddenText|example\.com/);
  assert.equal(incident.errorName, 'ZipException');
  assert.equal(incident.category, 'game-exit-code');
});

test('preserves Forge module frames and the deepest cause in the selected trace', async (t) => {
  const input = await fixture(t);
  input.report.rawLog = [
    'java.lang.RuntimeException: Minecraft',
    '   at TRANSFORMER/minecraft@1.20.1/net.minecraft.client.Minecraft.run(Minecraft.java:180)',
    'Caused by: java.lang.IllegalStateException: Wrong render thread',
    '   at TRANSFORMER/some-mod@0.8.8/example.Texture.load(Texture.java:34)',
    '[main/WARN] Another unrelated failure during shutdown',
    'java.io.IOException: closed',
  ].join('\n');
  input.report.issues = [
    {
      id: 'mixin-conflict',
      title: 'Conflicto de mixins',
      confidence: 'medium',
      severity: 'critical',
      evidence: [{ line: 'Wrong render thread' }],
    },
  ];
  const result = await buildMinecraftIncident(input);
  assert.match(
    result.stack,
    /Minecraft\.java:180[\s\S]*example\.Texture\.load\(Texture\.java:34\)/,
  );
  assert.equal(result.errorName, 'IllegalStateException');
  assert.match(result.message, /Wrong render thread/);
});

test('safe mode never reports restored mods and linked folders are not traversed', async (t) => {
  const input = await fixture(t);
  const outside = join(input.gameDirectory, '..', 'other');
  await fs.mkdir(outside);
  await fs.writeFile(join(outside, 'ForbiddenText.jar'), '');
  await fs.symlink(outside, join(input.gameDirectory, 'mods'), 'junction');
  await fs.mkdir(join(input.gameDirectory, 'shaderpacks'));
  await fs.writeFile(join(input.gameDirectory, 'shaderpacks', 'Restored.zip'), '');
  assert.deepEqual((await buildMinecraftIncident(input)).game.mods, []);
  const safe = await buildMinecraftIncident({ ...input, safeMode: true });
  assert.deepEqual(safe.game.shaders, []);
  assert.ok(safe.game.options.includes('safeMode=true'));
});

test('caps large inventories, option files and Unicode traces while retaining the root cause', async (t) => {
  const input = await fixture(t);
  await fs.writeFile(
    join(input.gameDirectory, 'options.txt'),
    'renderDistance:9\n' + 'a'.repeat(100000),
  );
  await fs.mkdir(join(input.gameDirectory, 'mods'));
  for (let i = 0; i < 520; i += 20)
    await Promise.all(
      Array.from({ length: 20 }, (_, j) =>
        fs.writeFile(join(input.gameDirectory, 'mods', '测试'.repeat(60) + (i + j) + '.jar'), ''),
      ),
    );
  input.report.rawLog =
    'java.lang.RuntimeException: Minecraft\n' +
    '  at net.test.Example.launch(Foo.java:45)\n'.repeat(2500) +
    'Caused by: java.lang.IllegalStateException: invalid renderer\n';
  const result = await buildMinecraftIncident(input);
  assert.ok(result.truncated);
  assert.ok(result.stack.length <= 9000);
  assert.match(result.stack, /Caused by: java\.lang\.IllegalStateException/);
  assert.ok(result.game.mods.length > 0 && result.game.mods.length <= 500);
  assert.ok(!result.game.options.includes('renderDistance=9'));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 57 * 1024);
});
