const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve, dirname, basename } = require('node:path');
const AdmZip = require('adm-zip');
const yauzl = require('yauzl');
const {
  hasMixinConfig,
  readCrashModInventory,
  resolveDeclaredMod,
  resolveMixinOwner,
} = require('../dist/main/minecraft/crash-mod-inventory');

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-mixin-owner-'));
  assert.equal(dirname(root), resolve(tmpdir()));
  assert(basename(root).startsWith('battly-mixin-owner-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const directory = join(root, 'mods');
  await fs.mkdir(directory);
  const jar = async (filename, entries) => {
    const zip = new AdmZip();
    for (const [name, data] of Object.entries(entries)) {
      zip.addFile(name, Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)));
    }
    const path = join(directory, filename);
    await fs.writeFile(path, zip.toBuffer());
    return path;
  };
  const scan = (loader, ...configs) => readCrashModInventory(root, loader, new Set(configs));
  return { root, jar, scan };
}

const declared = { package: 'qa.mods', mixins: ['arrows.DrawMixin'], client: ['RenderMixin'] };
const forge = (id) => ({ 'META-INF/mods.toml': '[[mods]]\nmodId="' + id + '"\n' });
const fabric = (id, fields = {}) => ({ 'fabric.mod.json': { id, ...fields } });

test('one pass matches exact Forge resources despite unrelated files, renamed JARs and misleading names', async (t) => {
  const { jar, scan } = await fixture(t);
  const open = t.mock.method(yauzl, 'open');
  const stream = t.mock.method(yauzl.ZipFile.prototype, 'openReadStream');
  const path = await jar('renamed.jar', { ...forge('archery'), 'arrows.mixins.json': declared });
  await jar('arrows.jar', { ...forge('arrows'), 'other/arrows.mixins.json': declared });
  await jar('extra.jar', { 'common/library.class': '' });
  const inventory = await scan('forge', 'arrows.mixins.json', 'unknown.json');
  assert.deepEqual(resolveMixinOwner(inventory, 'arrows.mixins.json'), {
    id: 'archery',
    path,
    canDisable: true,
  });
  assert.equal(resolveMixinOwner(inventory, 'Arrows.mixins.json'), undefined);
  assert.equal(resolveMixinOwner(inventory, 'arrows.mixins.json', 'arrows'), undefined);
  for (const mixin of [
    'arrows.DrawMixin',
    'qa.mods.arrows.DrawMixin',
    'RenderMixin',
    'qa/mods/RenderMixin',
  ]) {
    assert.equal(
      resolveMixinOwner(inventory, 'arrows.mixins.json', undefined, mixin).id,
      'archery',
    );
  }
  for (const mixin of ['DrawMixin', 'other.RenderMixin', 'arrows.Draw', 'rendermixin']) {
    assert.equal(resolveMixinOwner(inventory, 'arrows.mixins.json', 'archery', mixin), undefined);
  }
  assert.equal(resolveMixinOwner(inventory, 'unknown.json'), undefined);
  assert.equal(hasMixinConfig(inventory, 'arrows.mixins.json'), true);
  assert.equal(hasMixinConfig(inventory, 'unknown.json'), false);
  assert.equal(open.mock.callCount(), 3);
  assert.deepEqual(stream.mock.calls.map((c) => c.arguments[0].fileName).sort(), [
    'META-INF/mods.toml',
    'META-INF/mods.toml',
    'arrows.mixins.json',
  ]);
});

test('ordinary resources and server-only Mixin classes cannot implicate a client mod', async (t) => {
  const { jar, scan } = await fixture(t);
  await jar('owner.jar', {
    ...fabric('owner'),
    'options.json': { feature: true },
    'server.mixins.json': { mixins: [], server: ['DedicatedMixin'] },
    'empty.mixins.json': {},
    'mixed.mixins.json': { client: ['ClientMixin'], server: ['DedicatedMixin'] },
  });
  const configs = ['options.json', 'server.mixins.json', 'empty.mixins.json', 'mixed.mixins.json'];
  const inventory = await scan('fabric', ...configs);
  for (const name of configs) {
    assert.equal(hasMixinConfig(inventory, name), true);
    assert.equal(resolveMixinOwner(inventory, name, 'owner', 'DedicatedMixin'), undefined);
  }
  assert.equal(
    resolveMixinOwner(inventory, 'mixed.mixins.json', 'owner', 'ClientMixin').id,
    'owner',
  );
});

test('duplicate JSON fields cannot switch declared owners or replace a list of Mixins', async (t) => {
  const { jar, scan } = await fixture(t);
  await jar('duplicate.jar', {
    'fabric.mod.json': '{"id":"original","id":"second"}',
    'duplicate.json': declared,
  });
  await jar('repeated.jar', {
    ...fabric('third'),
    'repeated.json': '{"mixins":["First"],"mixins":["Second"]}',
  });
  const inventory = await scan('fabric', 'duplicate.json', 'repeated.json');
  assert.equal(resolveDeclaredMod(inventory, 'second'), undefined);
  assert.equal(resolveMixinOwner(inventory, 'duplicate.json'), undefined);
  assert.equal(resolveMixinOwner(inventory, 'repeated.json'), undefined);
});

test('colliding resources, ambiguous owners and unknown archives cannot authorize a repair', async (t) => {
  const { jar, scan } = await fixture(t);
  await jar('a.jar', { ...forge('a'), 'dup.json': declared, 'lib.json': declared });
  await jar('b.jar', { ...forge('b'), 'dup.json': declared });
  await jar('library.jar', { 'lib.json': declared, 'orphan.json': declared });
  await jar('invalid.jar', {
    'META-INF/mods.toml': '[[dependencies.forge]]\nmodId="a"',
    'empty.json': declared,
  });
  await jar('two.jar', {
    'META-INF/mods.toml': '[[mods]]\nmodId="one"\n[[mods]]\nmodId="two"',
    'multi.json': declared,
  });
  await jar('duplicate.jar', {
    'META-INF/mods.toml': '[[mods]]\nmodId="oneid"\nmodId="oneid"',
    'repeat.json': declared,
  });
  await jar('duplicate-id.jar', { ...forge('same'), 'same.json': declared });
  await jar('same.jar', forge('same'));
  await jar('wrong-loader.jar', { ...fabric('cross'), 'wrong.json': declared });
  await jar('builtin.jar', { ...forge('minecraft'), 'builtin.json': declared });
  const configs = [
    'dup.json',
    'lib.json',
    'orphan.json',
    'empty.json',
    'multi.json',
    'repeat.json',
    'same.json',
    'wrong.json',
    'builtin.json',
  ];
  const inventory = await scan('forge', ...configs);
  for (const name of configs) {
    assert.equal(hasMixinConfig(inventory, name), true, name);
    assert.equal(resolveMixinOwner(inventory, name), undefined, name);
  }
  for (const name of ['same', 'oneid', 'two', 'one', 'cross', 'minecraft']) {
    assert.equal(resolveDeclaredMod(inventory, name), undefined, name);
  }
});

test('required client dependencies prevent disabling for Forge and NeoForge, not optional or server-only requirements', async (t) => {
  for (const loader of ['forge', 'neoforge']) {
    const { jar, scan } = await fixture(t);
    const meta = loader === 'forge' ? 'META-INF/mods.toml' : 'META-INF/neoforge.mods.toml';
    const dependency = (id, fields) =>
      '\n[[dependencies.consumer]]\nmodId="' + id + '"\n' + fields + '\n';
    for (const name of ['owner', 'optional', 'server']) {
      await jar(name + '.jar', {
        [meta]: '[[mods]]\nmodId="' + name + '"',
        [name + '.json']: declared,
      });
    }
    await jar('another.jar', {
      [meta]:
        '[[mods]]\nmodId="consumer"\n' +
        dependency('owner', loader === 'forge' ? 'mandatory = true' : 'type = "required"') +
        dependency('optional', loader === 'forge' ? 'mandatory = false' : 'type = "optional"') +
        dependency('server', 'side = "SERVER"'),
    });
    const inventory = await scan(loader, 'owner.json', 'optional.json', 'server.json');
    assert.equal(resolveMixinOwner(inventory, 'owner.json').canDisable, false, loader);
    assert.equal(resolveMixinOwner(inventory, 'optional.json').canDisable, true, loader);
    assert.equal(resolveMixinOwner(inventory, 'server.json').canDisable, true, loader);
  }
});

test('Fabric providers, Quilt metadata preference and legacy Forge dependencies are respected', async (t) => {
  const { jar, scan } = await fixture(t);
  await jar('owner.jar', {
    ...fabric('fabric_owner', { provides: ['alias'] }),
    'quilt.mod.json': { quilt_loader: { id: 'quilt_owner' } },
    'mcmod.info': [{ modid: 'legacy_owner' }],
    'mixins/mod.json': declared,
  });
  await jar('dependent.jar', {
    ...fabric('dependent', { depends: { alias: '*' } }),
    'quilt.mod.json': { quilt_loader: { id: 'dependent', depends: [{ id: 'quilt_owner' }] } },
    'mcmod.info': [{ modid: 'dependent', dependencies: ['required-after:legacy_owner@[1,)'] }],
  });
  for (const [loader, owner] of [
    ['fabric', 'fabric_owner'],
    ['quilt', 'quilt_owner'],
    ['forge', 'legacy_owner'],
  ]) {
    const inventory = await scan(loader, 'mixins/mod.json');
    const found = resolveMixinOwner(inventory, 'mixins/mod.json');
    assert.equal(found.id, owner);
    assert.equal(found.canDisable, false);
  }
});

test('an unfinished archive scan never grants a repair and a plain launch scan skips Mixin indexing', async (t) => {
  const { root, jar, scan } = await fixture(t);
  await jar('ok.jar', { ...fabric('owner'), 'ok.json': declared });
  const ordinary = await readCrashModInventory(root, 'fabric');
  assert.equal(ordinary.mixins, undefined);
  assert.equal(ordinary.filesById.get('owner').length, 1);
  await fs.writeFile(join(root, 'mods', 'unreadable.jar'), 'invalid zip');
  const incomplete = await scan('fabric', 'ok.json');
  assert.equal(resolveMixinOwner(incomplete, 'ok.json').canDisable, false);
});
