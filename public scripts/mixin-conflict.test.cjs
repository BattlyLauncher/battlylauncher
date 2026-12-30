const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve, dirname, basename } = require('node:path');
const AdmZip = require('adm-zip');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');

// Excerpts of Oa12PCa, including Forge's repeated warning and the actual failure.
const excerpt = readFile(join(__dirname, 'fixtures', 'mixin-arrow-redirect.txt'), 'utf8');
const mods = {
  opposing_force: ['Opposing-Force-1.20.1-2.0.3.jar', '2.0.3', 'AbstractArrowMixin'],
  godwand: ['godwand-forge-1.20.1-1.12.0.jar', '1.12.0', 'IceTimeArrowMixin'],
  spawn: ['spawn-4.0.8-1.20.1.jar', '4.0.8', 'AbstractArrowMixin'],
};

async function fixture(t, catalog = mods) {
  const root = await mkdtemp(join(tmpdir(), 'battly-arrow-mixin-'));
  assert.equal(dirname(root), resolve(tmpdir()));
  assert.ok(basename(root).startsWith('battly-arrow-mixin-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  const directory = join(root, 'mods');
  await mkdir(directory);
  await mkdir(join(root, 'logs'));
  const jar = async (id, name, version, mixin, config = id + '.mixins.json', requires) => {
    const zip = new AdmZip();
    const display = id.replaceAll('_', ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
    const metadata = [
      '[[mods]]',
      `modId="${id}"`,
      `version="${version}"`,
      `displayName="${display}"`,
    ];
    if (requires) {
      metadata.push(
        `[[dependencies.${id}]]`,
        `modId="${requires}"`,
        'mandatory=true',
        'side="CLIENT"',
      );
    }
    zip.addFile('META-INF/mods.toml', Buffer.from(metadata.join('\n') + '\n'));
    zip.addFile(
      'META-INF/MANIFEST.MF',
      Buffer.from('Manifest-Version: 1.0\nMixinConfigs: ' + config + '\n\n'),
    );
    zip.addFile(config, Buffer.from(JSON.stringify({ package: 'qa.' + id, mixins: [mixin] })));
    await writeFile(join(directory, name), zip.toBuffer());
  };
  for (const [id, data] of Object.entries(catalog)) await jar(id, ...data);
  const service = new CrashAnalysisService(
    { snapshot: async () => ({ runtime: { ramMaxGb: 15, ramMinGb: 14.5 } }) },
    {},
  );
  const analyze = async (content, code = 1, latest = '') => {
    const launchLogPath = join(root, 'launch.log');
    await writeFile(launchLogPath, content);
    await writeFile(join(root, 'logs', 'latest.log'), latest);
    return service.analyze({
      exit: { code, signal: null },
      gameDirectory: root,
      instanceId: null,
      launchLogPath,
      launchStartedAt: Date.now() - 1000,
    });
  };
  const inventory = async () => {
    const files = new Map();
    for (const file of await readdir(directory))
      files.set(file, await readFile(join(directory, file)));
    return files;
  };
  return { analyze, service, inventory, jar };
}

function assertNoMixinRepair(report) {
  for (const issue of report?.issues ?? []) {
    assert.ok(!issue.repairs.some((r) => ['disable-mod', 'resolve-mod-conflict'].includes(r.kind)));
  }
}

test('Forge redirect chain identifies three mods, isolates only the failed injector and restores every byte', async (t) => {
  const f = await fixture(t);
  const before = await f.inventory();
  const report = await f.analyze(await excerpt);
  const issue = report.issues[0];
  assert.equal(issue.id, 'mixin-conflict');
  const ids = Object.keys(mods).sort();
  assert.deepEqual([...issue.mixinConflict.participants].sort(), ids);
  assert.deepEqual(issue.mods.map((mod) => mod.id).sort(), ids);
  assert.equal(issue.mixinConflict.failed, 'opposing_force');
  assert.deepEqual(issue.mixinConflict.disable, ['opposing_force']);
  assert.equal(issue.repairs.length, 1);
  const [fix] = issue.repairs;
  assert.ok(['disable-mod', 'resolve-mod-conflict'].includes(fix.kind));
  assert.equal(fix.requiresFileSelection, false);
  assert.deepEqual(await f.inventory(), before);
  const result = await f.service.apply(report.id, fix.id);
  assert.ok(result.ok);
  const remaining = new Map(before);
  remaining.delete(mods.opposing_force[0]);
  assert.deepEqual(await f.inventory(), remaining);
  assert.ok((await f.service.rollback(result.repairId)).ok);
  assert.deepEqual(await f.inventory(), before);
});

test('redirect warnings alone do not explain an unrelated crash or a clean shutdown', async (t) => {
  const f = await fixture(t);
  const warnings = (await excerpt).split('Exception in thread')[0];
  assert.equal(await f.analyze(warnings, 0), null);
  for (const cause of [
    '',
    'java.lang.OutOfMemoryError: Java heap space',
    'java.lang.NullPointerException: unrelated',
  ]) {
    const report = await f.analyze(warnings + cause);
    assert.ok(!report.issues.some((issue) => issue.id === 'mixin-conflict'));
    assertNoMixinRepair(report);
  }
});

test('a different handler in the same mixin cannot join the failed redirect chain', async (t) => {
  const f = await fixture(t);
  await f.jar('unrelated', 'unrelated.jar', '1.0', 'AbstractArrowMixin');
  const raw = await excerpt;
  const independent = raw
    .split(/\r?\n/)[2]
    .replace('godwand$iceTimeArrowCrit', 'godwand$otherMethod')
    .replace('spawn.mixins.json', 'unrelated.mixins.json');
  const report = await f.analyze(independent + '\n' + raw);
  const issue = report.issues.find((item) => item.id === 'mixin-conflict');
  assert.ok(issue);
  assert.deepEqual([...issue.mixinConflict.participants].sort(), Object.keys(mods).sort());
  assert.ok(!issue.mods.some((mod) => mod.id === 'unrelated'));
});

test('new names, a different target and duplicate messages in latest.log still yield one repair', async (t) => {
  const f = await fixture(t, {
    cloud: ['alpha.jar', '2.0', 'SkyMixin'],
    sky: ['beta.jar', '1.0', 'CloudLayerMixin'],
    stars: ['gamma.jar', '1.1', 'SkyMixin'],
  });
  const renamed = (await excerpt)
    .replaceAll('opposing_force', 'cloud')
    .replaceAll('godwand', 'sky')
    .replaceAll('spawn', 'stars')
    .replaceAll('AbstractArrowMixin', 'SkyMixin')
    .replaceAll('IceTimeArrowMixin', 'CloudLayerMixin')
    .replaceAll('hostileTakeover$changeArrowCritParticles', 'cloud$render')
    .replaceAll('sky$iceTimeArrowCrit', 'sky$paint')
    .replaceAll('S$use', 'stars$draw');
  const warnings = renamed.split('Exception in thread')[0];
  const report = await f.analyze(renamed, 1, warnings);
  const issue = report.issues[0];
  assert.equal(issue.id, 'mixin-conflict');
  assert.deepEqual([...issue.mixinConflict.participants].sort(), ['cloud', 'sky', 'stars']);
  assert.deepEqual(issue.mixinConflict.disable, ['cloud']);
  assert.equal(issue.repairs.length, 1);
});

test('chat messages cannot nominate installed mods for a repair', async (t) => {
  const f = await fixture(t);
  const pasted = (await excerpt)
    .split(/\r?\n/)
    .map((line) => '[Render thread/INFO]: [CHAT] ' + line);
  const report = await f.analyze(pasted.join('\n') + '\njava.lang.NullPointerException: unrelated');
  assert.ok(
    !report.issues.some((issue) => ['binary-mod-conflict', 'mixin-conflict'].includes(issue.id)),
  );
  assertNoMixinRepair(report);
});

test('a final redirect can report both injections directly, without a prior warning', async (t) => {
  const f = await fixture(t);
  const report = await f.analyze(
    'Caused by: org.spongepowered.asm.mixin.injection.throwables.InvalidInjectionException: ' +
      '@Redirect conflict: opposing_force.mixins.json:AbstractArrowMixin->@Redirect::shoot(I)V ' +
      'failed because target was already remapped by godwand.mixins.json:IceTimeArrowMixin->@Redirect::ice(I)V',
  );
  const [issue] = report.issues;
  assert.deepEqual(issue.mixinConflict.participants, ['opposing_force', 'godwand']);
  assert.deepEqual(issue.mixinConflict.disable, ['opposing_force']);
  assert.equal(issue.repairs.length, 1);
});

test('a different overload and a nonfatal overwrite cannot implicate another mod', async (t) => {
  const f = await fixture(t);
  const report = await f.analyze(
    [
      '[main/WARN] Method overwrite conflict for draw in spawn.mixins.json:AbstractArrowMixin, previously written by other.Owner. Skipping method.',
      '[main/WARN] @Redirect conflict. Skipping opposing_force.mixins.json:AbstractArrowMixin->@Redirect::draw(I)V with priority 1, already redirected by spawn.mixins.json:AbstractArrowMixin->@Redirect::draw(I)V with priority 2',
      'Caused by: InjectionError: Critical injection failure: Redirector draw(D)V in opposing_force.mixins.json:AbstractArrowMixin failed injection check, (0/1) succeeded.',
    ].join('\n'),
  );
  assert.deepEqual(report.issues[0].mixinConflict.participants, ['opposing_force']);
});

test('a contradiction between mod metadata and the error never authorizes a repair', async (t) => {
  const f = await fixture(t);
  for (const reference of [
    'spawn.mixins.json:AbstractArrowMixin from mod godwand',
    'spawn.mixins.json:AnotherMixin',
  ]) {
    const report = await f.analyze(
      'Caused by: InjectionError: Critical injection failure: Callback method draw(I)V in ' +
        reference +
        ' failed injection check, (0/1) succeeded.',
    );
    assertNoMixinRepair(report);
  }
});

test('multiple failing mods cannot be treated as a single safe action', async (t) => {
  const f = await fixture(t);
  const report = await f.analyze(
    'Mixin apply for mod godwand failed\nMixin apply for mod spawn failed',
  );
  assert.deepEqual(report.issues[0].mods.map((item) => item.id).sort(), ['godwand', 'spawn']);
  assertNoMixinRepair(report);
});

test('quoting a failure in a warning or continuing past a harmless conflict never triggers a fix', async (t) => {
  const f = await fixture(t);
  const report = await f.analyze(
    [
      '[main/WARN]: Mixin apply for mod godwand failed',
      '[main/INFO]: Caused by: org.spongepowered.asm.mixin.injection.throwables.InjectionError: Critical injection failure: Redirector draw(D)V in spawn.mixins.json:AbstractArrowMixin failed injection check, (0/1) succeeded.',
      '[main/WARN] Method overwrite conflict for draw in spawn.mixins.json:AbstractArrowMixin, previously written by other.Owner. Skipping method.',
    ].join('\n'),
  );
  assert.ok(
    !report.issues.some((issue) => ['binary-mod-conflict', 'mixin-conflict'].includes(issue.id)),
  );
  assertNoMixinRepair(report);
});

test('a later unrelated root cause takes precedence over an earlier injection trace', async (t) => {
  const f = await fixture(t);
  const report = await f.analyze(
    (await excerpt) + '\nCaused by: java.lang.OutOfMemoryError: Java heap space',
  );
  assertNoMixinRepair(report);
});

test('latest.log cannot revive a handled injection error after the launcher captured the fatal exception', async (t) => {
  const f = await fixture(t);
  const oldTrace = await excerpt;
  const fatal = 'Exception in thread "main" java.lang.OutOfMemoryError: Java heap space';
  const report = await f.analyze(oldTrace + '\n' + fatal, 1, oldTrace);
  assert.ok(report.issues.some((issue) => issue.id === 'java-heap'));
  assertNoMixinRepair(report);
});

test('two JARs supplying the failed mixin config do not justify disabling either', async (t) => {
  const f = await fixture(t);
  await f.jar('other', 'other.jar', '1.0', 'AbstractArrowMixin', 'opposing_force.mixins.json');
  const report = await f.analyze(await excerpt);
  assertNoMixinRepair(report);
});

test('a similarly named JAR without the failed config cannot be selected', async (t) => {
  const f = await fixture(t, { godwand: mods.godwand, spawn: mods.spawn });
  await f.jar('something_else', mods.opposing_force[0], '1.0', 'AbstractArrowMixin');
  const report = await f.analyze(await excerpt);
  assertNoMixinRepair(report);
});

test('a mod required by another installed mod stays visible without a destructive suggestion', async (t) => {
  const f = await fixture(t);
  await f.jar('addon', 'addon.jar', '1.0', 'AddonMixin', 'addon.mixins.json', 'opposing_force');
  const report = await f.analyze(await excerpt);
  const issue = report.issues.find((item) => item.id === 'mixin-conflict');
  assert.ok(issue);
  assert.equal(issue.mixinConflict.failed, 'opposing_force');
  assert.deepEqual(issue.mixinConflict.disable, []);
  assertNoMixinRepair(report);
});

for (const [change, jar] of [
  [
    'replacing the failed mod',
    ['opposing_force', mods.opposing_force[0], '3.0', 'AbstractArrowMixin'],
  ],
  ['replacing another participant', ['godwand', mods.godwand[0], '2.0', 'IceTimeArrowMixin']],
  [
    'adding a mandatory dependent',
    ['addon', 'addon.jar', '1.0', 'AddonMixin', 'addon.mixins.json', 'opposing_force'],
  ],
]) {
  test(change + ' after diagnosis invalidates the proposed Mixin repair', async (t) => {
    const f = await fixture(t);
    const report = await f.analyze(await excerpt);
    const [action] = report.issues[0].repairs;
    assert.ok(action);
    await f.jar(...jar);
    const updated = await f.inventory();
    await assert.rejects(f.service.apply(report.id, action.id));
    assert.deepEqual(await f.inventory(), updated);
  });
}
