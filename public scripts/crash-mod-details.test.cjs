const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const AdmZip = require('adm-zip');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');
const { LaunchModDuplicatesError } = require('../dist/main/minecraft/launch-mod-preflight');
const { inspectLocalMod } = require('../dist/main/mods/local-mod-compatibility');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const expectedIcon = 'data:image/png;base64,' + png.toString('base64');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'battly-crash-mods-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(join(root, 'mods'));
  const service = new CrashAnalysisService(
    { snapshot: async () => ({ runtime: { ramMaxGb: 4 } }) },
    {},
  );
  const jar = (name, metadata, assets = {}) => {
    const zip = new AdmZip();
    for (const [file, value] of Object.entries({ ...metadata, ...assets })) {
      zip.addFile(file, Buffer.from(value));
    }
    zip.writeZip(join(root, 'mods', name));
  };
  const fabric = (name, mod, assets) =>
    jar(name, { 'fabric.mod.json': JSON.stringify(mod) }, assets);
  const diagnose = async (id, log, extra = {}) => {
    const launchLogPath = join(root, 'launch.log');
    await writeFile(launchLogPath, log);
    const report = await service.analyze({
      gameDirectory: root,
      instanceId: null,
      launchLogPath,
      launchStartedAt: Date.now() - 1000,
      exit: { code: 1, signal: null },
      ...extra,
    });
    const issue = report?.issues.find((item) => item.id === id);
    assert.ok(issue, id);
    return issue;
  };
  return { root, jar, fabric, diagnose };
}

test('Fabric reports both parties but links only the implicated file to its own repair', async (t) => {
  const { fabric, diagnose } = await fixture(t);
  fabric(
    'renamed.jar',
    { id: 'alpha', name: 'Alpha Mod', version: '2.1', icon: { 128: 'a.png', 2048: 'huge.png' } },
    { 'a.png': png, 'huge.png': Buffer.alloc(140 * 1024) },
  );
  fabric('alpha.jar', { id: 'other', name: 'Unrelated' });
  fabric(
    'companion.jar',
    { id: 'beta', name: 'Beta', version: '1.0', icon: 'icon.png' },
    { 'icon.png': png },
  );
  const issue = await diagnose(
    'fabric-incompatible-mods',
    [
      'Incompatible mods found!',
      "Mod 'Alpha' (alpha) 2.1 is incompatible with any version of mod 'Beta' (beta), but a matching version is present: 1.0!",
    ].join('\n'),
  );
  const [alpha, beta] = issue.mods;
  assert.equal(issue.mods.length, 2);
  assert.deepEqual(alpha, {
    id: 'alpha',
    name: 'Alpha Mod',
    version: '2.1',
    icon: expectedIcon,
    file: 'renamed.jar',
    repairId: issue.repairs.find((fix) => fix.kind === 'disable-mod').id,
  });
  assert.deepEqual(beta, {
    id: 'beta',
    name: 'Beta',
    version: '1.0',
    file: 'companion.jar',
    icon: expectedIcon,
  });
});

test('duplicate versions keep distinct filenames, versions, icons and repair IDs in preflight', async (t) => {
  const { fabric, diagnose } = await fixture(t);
  fabric(
    'first.jar',
    { id: 'item', version: '3.2', name: 'Item', icon: 'first.png' },
    { 'first.png': png },
  );
  fabric('second.jar', { id: 'item', version: '3.5', name: 'Item' });
  const issue = await diagnose('duplicate-mods', '', {
    launchError: new LaunchModDuplicatesError(['item'], 'fabric'),
  });
  assert.equal(issue.mods.length, 2);
  for (const mod of issue.mods) {
    const repair = issue.repairs.find((fix) => fix.id === mod.repairId);
    assert.ok(repair.label.includes(mod.file));
    assert.equal(repair.mod.version, mod.version);
    assert.equal(mod.version, mod.file === 'first.jar' ? '3.2' : '3.5');
    assert.equal(mod.icon, mod.file === 'first.jar' ? expectedIcon : undefined);
  }
});

test('explicit missing dependency is distinct from an installed version mismatch or a game requirement', async (t) => {
  const { fabric, diagnose } = await fixture(t);
  fabric('file.jar', { id: 'addon' });
  const log = [
    'Loading Minecraft 1.21.1 with Fabric Loader',
    'HARD_DEP_NO_CANDIDATE addon 1.4 {depends library @ [>=2.0]}',
    "Mod 'Add-on' (addon) 1.4 requires version 2.0 or later of mod 'My Library' (library), which is missing!",
    'HARD_DEP_INCOMPATIBLE_PRESELECTED addon 1.4 {depends minecraft @ [1.20.1]}',
  ].join('\n');
  const issue = await diagnose('fabric-incompatible-mods', log);
  assert.equal(issue.mods.length, 2);
  assert.equal(issue.mods[0].name, 'Add-on');
  assert.equal(issue.mods[0].version, '1.4');
  assert.deepEqual(issue.mods[1], { id: 'library', name: 'My Library', missing: true });
  fabric('lib.jar', { id: 'library', name: 'My Library', version: '1.2' });
  const next = await diagnose('fabric-incompatible-mods', log);
  assert.deepEqual(next.mods[1], {
    id: 'library',
    name: 'My Library',
    version: '1.2',
    file: 'lib.jar',
  });
});

test('Fabric reports each distinct game requirement once across repeated solver logs', async (t) => {
  const { diagnose } = await fixture(t);
  const api = 'HARD_DEP_INCOMPATIBLE_PRESELECTED fabric-api 0.160.6+26.3 {depends minecraft @ [~26.3-]}';
  const issue = await diagnose('fabric-incompatible-mods', [
    api, api, api.replace('fabric-api', 'Fabric-API'), api.replace('~26.3-', '>=26.3'),
    api.replace('fabric-api', 'addon'), api.replace('0.160.6', '0.160.7'),
  ].join('\n'));
  assert.equal(issue.description.split('fabric-api 0.160.6+26.3 necesita Minecraft ~26.3-').length, 2);
  assert.match(issue.description, /necesita Minecraft >=26\.3/);
  assert.match(issue.description, /addon 0\.160/);
  assert.match(issue.description, /fabric-api 0\.160\.7/);
});

test('Forge uses the declared logo and manifest version, without treating dependencies as owners', async (t) => {
  const { jar, diagnose } = await fixture(t);
  jar('packed.jar', {
    'META-INF/mods.toml': [
      '[[mods]]',
      'modId="alpha"',
      'displayName="Alpha"',
      'version="${file.jarVersion}"',
      'logoFile="assets/alpha/brand.png"',
      '[[dependencies.alpha]]',
      'modId="beta"',
    ].join('\n'),
    'META-INF/MANIFEST.MF': 'Implementation-Version: 2.0.5\n',
    'assets/alpha/brand.png': png,
  });
  const issue = await diagnose(
    'fml-incompatible-mods',
    [
      'Missing or unsupported mandatory dependencies:',
      "Mod ID: 'beta', Requested by: 'alpha', Expected range: '[2.0,)', Actual version: '[MISSING]'",
    ].join('\n'),
  );
  assert.deepEqual(issue.mods, [
    { id: 'alpha', name: 'Alpha', version: '2.0.5', icon: expectedIcon, file: 'packed.jar' },
    { id: 'beta', name: 'beta', missing: true },
  ]);
});

test('Zoomify universal JAR uses its inline NeoForge tables only on the matching loader', async (t) => {
  const { root, jar } = await fixture(t);
  const filename = 'zoomify-2.17.2+mc26.4-universal.jar';
  jar(filename, {
    'fabric.mod.json': JSON.stringify({
      id: 'zoomify',
      version: '2.17.2+mc26.4',
      depends: { 'fabric-api': '*' },
    }),
    'META-INF/neoforge.mods.toml': [
      "modLoader = 'klf'",
      `mods = [{modId = 'zoomify', version = '2.17.2+mc26.4', displayName = "Zoomify", description = 'Zoom, with {options}', logoFile = 'assets/zoomify/zoomify.png'}]`,
      'dependencies.zoomify = [',
      "  {modId = 'minecraft', type = 'required', versionRange = '[26.4,26.5)'},",
      "  {modId = 'yet_another_config_lib_v3', type = 'required', versionRange = '(,)'},",
      "  {modId = 'controlify', type = 'optional', versionRange = '[4.0.0-alpha,)', side = 'CLIENT'}]",
    ].join('\n'),
    'assets/zoomify/zoomify.png': png,
  });
  const file = join(root, 'mods', filename);
  const summary = { filename, enabled: true };
  const neo = await inspectLocalMod(file, summary, 'neoforge');
  assert.equal(neo.loader, 'neoforge');
  assert.equal(neo.id, 'zoomify');
  assert.equal(neo.name, 'Zoomify');
  assert.equal(neo.version, '2.17.2+mc26.4');
  assert.equal(neo.iconDataUrl, expectedIcon);
  assert.equal(neo.gameVersion, '26.4');
  assert.deepEqual(neo.dependencies, ['yet_another_config_lib_v3']);
  assert.deepEqual(neo.requirements, [
    { id: 'minecraft', ranges: ['[26.4,26.5)'], kind: 'required' },
    { id: 'yet_another_config_lib_v3', ranges: ['(,)'], kind: 'required' },
    { id: 'controlify', ranges: ['[4.0.0-alpha,)'], kind: 'optional' },
  ]);
  const fabric = await inspectLocalMod(file, summary, 'fabric');
  assert.deepEqual(fabric.dependencies, ['fabric-api']);
});

test('a live Sodium diagnostic uses Sodium itself and preserves the exact disable action', async (t) => {
  const { fabric, diagnose } = await fixture(t);
  fabric('sodium.jar', { id: 'sodium-extra', name: 'Sodium Extra' });
  fabric(
    'performance.jar',
    { id: 'sodium', version: '0.6.1', icon: 'brand.png' },
    { 'brand.png': png },
  );
  const sodiumDriverLog = [
    '[Render thread/ERROR] [Sodium-EarlyDriverScanner]: The game failed to start because the currently installed Intel Graphics Driver is not compatible.',
    'Installed version: 10.18.10.4252',
    'Required version: 10.18.10.5161 (or newer)',
  ].join('\n');
  const issue = await diagnose('sodium-driver', '', { sodiumDriverLog, exit: null });
  assert.deepEqual(issue.mods, [
    {
      id: 'sodium',
      name: 'Sodium',
      version: '0.6.1',
      file: 'performance.jar',
      icon: expectedIcon,
      repairId: issue.repairs[0].id,
    },
  ]);
});

test('invalid, oversized or external artwork is omitted and absent icons do not trigger downloads', async (t) => {
  const { fabric, diagnose } = await fixture(t);
  const fetch = t.mock.method(global, 'fetch', () => assert.fail('Unexpected network request'));
  const huge = Buffer.from(png);
  huge.writeUInt32BE(65535, 16);
  for (const [id, icon, data] of [
    ['link', 'https://example.invalid/icon.png'],
    ['outside', '../../outside.png'],
    ['embed', 'image.png', '<svg onload="bad"></svg>'],
    ['oversized', 'image.png', Buffer.alloc(140 * 1024)],
    ['large', 'image.png', huge],
  ]) {
    fabric(
      id + '.jar',
      { id, name: 'Mod\u202e\n<>', version: '<wrong>', icon },
      data ? { [icon]: data } : {},
    );
  }
  const issue = await diagnose(
    'mixin-conflict',
    ['link', 'outside', 'embed', 'oversized', 'large']
      .map((id) => 'Mixin apply for mod ' + id + ' failed')
      .join('\n'),
  );
  assert.equal(issue.mods.length, 5);
  for (const mod of issue.mods) {
    assert.equal(mod.icon, undefined);
    assert.equal(mod.version, undefined);
    assert.equal(mod.name, 'Mod');
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('solver-only conflicts show both IDs and never authorize a removal by themselves', async (t) => {
  const { fabric, diagnose } = await fixture(t);
  fabric('foo.jar', { id: 'foo', name: 'Foo', icon: 'icon.png' }, { 'icon.png': png });
  const issue = await diagnose(
    'fabric-incompatible-mods',
    [
      'Mod resolution failed',
      'Immediate reason: [HARD_NEGATIVE_DEP foo 2.0 {breaks bar @ [1.0]}]',
    ].join('\n'),
  );
  assert.deepEqual(issue.mods, [
    { id: 'foo', name: 'Foo', version: '2.0', file: 'foo.jar', icon: expectedIcon },
    { id: 'bar', name: 'bar' },
  ]);
  assert.deepEqual(issue.repairs, []);
});

test('Forge duplicate table needs two local declarations even when the log names the files', async (t) => {
  const { jar, diagnose } = await fixture(t);
  const log = "Found duplicate mods:\nMod ID: 'map', Mod files: [a.jar, b.jar]";
  jar('renamed-a.jar', { 'META-INF/mods.toml': '[[mods]]\nmodId="map"\nversion="2.1"' });
  assert.equal((await diagnose('duplicate-mods', log)).mods, undefined);
  jar('renamed-b.jar', { 'META-INF/mods.toml': '[[mods]]\nmodId="map"\nversion="2.5"' });
  const issue = await diagnose('duplicate-mods', log);
  assert.deepEqual(issue.mods.map((mod) => mod.file).sort(), ['renamed-a.jar', 'renamed-b.jar']);
  assert.deepEqual(issue.repairs, []);
});

test('the active Quilt loader selects its own metadata in a dual-loader JAR', async (t) => {
  const { jar, diagnose } = await fixture(t);
  jar('dual.jar', {
    'fabric.mod.json': JSON.stringify({ id: 'different', name: 'Other Loader' }),
    'quilt.mod.json': JSON.stringify({
      quilt_loader: {
        id: 'world',
        version: '4.1',
        metadata: { name: 'World', icon: 'assets/world/cover.png' },
      },
    }),
    'assets/world/cover.png': png,
  });
  const issue = await diagnose(
    'mixin-conflict',
    'Loading Minecraft 1.20.1 with Quilt Loader\nMixin apply for mod world failed',
  );
  assert.equal(issue.mods[0].name, 'World');
  assert.equal(issue.mods[0].version, '4.1');
  assert.equal(issue.mods[0].icon, expectedIcon);
});

test('a linked mods directory never contributes a filename, artwork or repair', async (t) => {
  const { root, diagnose } = await fixture(t);
  const directory = join(root, 'mods');
  const outside = join(root, 'elsewhere');
  await rm(directory, { recursive: true });
  await mkdir(outside);
  const zip = new AdmZip();
  zip.addFile(
    'fabric.mod.json',
    Buffer.from(JSON.stringify({ id: 'bad', name: 'Wrong', icon: 'icon.png' })),
  );
  zip.addFile('icon.png', png);
  zip.writeZip(join(outside, 'bad.jar'));
  await symlink(outside, directory, 'junction');
  const issue = await diagnose('mixin-conflict', 'Mixin apply for mod bad failed');
  assert.deepEqual(issue.mods, [{ id: 'bad', name: 'bad' }]);
  assert.deepEqual(issue.repairs, []);
});
