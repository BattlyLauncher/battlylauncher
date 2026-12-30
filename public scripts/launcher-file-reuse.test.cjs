const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const Handler = require('minecraft-launcher-core/components/handler');
const {
  checkModernAssets,
  reusableMojangObject,
} = require('../dist/main/minecraft/launcher-file-reuse');
test('installed assets perform zero downloads and repair only a missing or truncated file', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-reuse-'));
  const content = Buffer.from('verified resource');
  const hash = createHash('sha1').update(content).digest('hex');
  const dir = join(root, 'assets', 'objects', hash.slice(0, 2));
  const file = join(dir, hash);
  let downloads = 0;
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(join(root, 'assets', 'indexes'), { recursive: true });
    await fs.writeFile(file, content);
    await fs.writeFile(
      join(root, 'assets', 'indexes', '1.21.json'),
      JSON.stringify({ objects: { test: { hash, size: content.length } } }),
    );
    const handler = {
      options: {
        root,
        version: { number: '1.21' },
        overrides: { url: { resource: 'https://resources.download.minecraft.net' } },
      },
      version: { assetIndex: { url: 'unused' } },
      client: { emit() {} },
      downloadAsync: async () => {
        downloads++;
        await fs.writeFile(file, content);
      },
    };
    await checkModernAssets.call(handler);
    assert.equal(downloads, 0);
    await fs.unlink(file);
    await checkModernAssets.call(handler);
    assert.equal(downloads, 1);
    await fs.writeFile(file, 'broken');
    await checkModernAssets.call(handler);
    assert.equal(downloads, 2);
    await checkModernAssets.call(handler);
    assert.equal(downloads, 2);
    assert.equal(
      await reusableMojangObject(`https://launcher.mojang.com/v1/objects/${hash}/config.xml`, file),
      true,
    );
    await fs.writeFile(file, 'bad');
    assert.equal(
      await reusableMojangObject(`https://launcher.mojang.com/v1/objects/${hash}/config.xml`, file),
      false,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function soundFixture(t, { override = '17', custom = 'LabyMod-1.21' } = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-sound-index-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const indexes = join(root, 'assets', 'indexes');
  await fs.mkdir(indexes, { recursive: true });
  const sound = Buffer.from('local sound fixture');
  const hash = createHash('sha1').update(sound).digest('hex');
  const index = JSON.stringify({
    objects: { 'minecraft/sounds/ui/click.ogg': { hash, size: sound.length } },
  });
  const downloads = [];
  const handler = {
    options: {
      root,
      version: { number: '1.21', custom },
      overrides: {
        assetIndex: override,
        url: { resource: 'https://resources.download.minecraft.net' },
      },
      authorization: {},
    },
    version: {
      assetIndex: {
        id: '17',
        url: 'https://example.test/17.json',
        sha1: createHash('sha1').update(index).digest('hex'),
      },
      arguments: { game: ['--assetIndex', '${assets_index_name}'] },
    },
    isLegacy: () => false,
    client: { emit() {} },
    async downloadAsync(_url, directory, name, _retry, type) {
      downloads.push(type);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(join(directory, name), type === 'asset-json' ? index : sound);
    },
  };
  async function checkLaunch() {
    await checkModernAssets.call(handler);
    const args = await Handler.prototype.getLaunchOptions.call(handler);
    const id = args[args.indexOf('--assetIndex') + 1];
    assert.equal(id, '17');
    assert.equal(await fs.readFile(join(indexes, id + '.json'), 'utf8'), index);
    assert.deepEqual(
      await fs.readFile(join(root, 'assets', 'objects', hash.slice(0, 2), hash)),
      sound,
    );
  }
  return { indexes, index, handler, downloads, checkLaunch };
}

test('fresh client launch resolves the downloaded sound index through the actual MCLC arguments', async (t) => {
  const f = await soundFixture(t);
  await f.checkLaunch();
  assert.deepEqual(f.downloads, ['asset-json', 'assets']);
});

test('a cached canonical index must also be selected by the game without an explicit override', async (t) => {
  const f = await soundFixture(t, { override: '', custom: '' });
  await fs.writeFile(join(f.indexes, '17.json'), f.index);
  await f.checkLaunch();
  assert.deepEqual(f.downloads, ['assets']);
});

test('repairing old profiles reuses a matching version alias and ignores a stale client alias', async (t) => {
  const f = await soundFixture(t);
  await fs.writeFile(join(f.indexes, 'LabyMod-1.21.json'), '{"objects":{}}');
  await fs.writeFile(join(f.indexes, '1.21.json'), f.index);
  await f.checkLaunch();
  await f.checkLaunch();
  assert.deepEqual(f.downloads, ['assets']);
});

test('a failed index download does not replace an older cached index', async (t) => {
  const f = await soundFixture(t);
  const previous = '{"objects":{}}';
  const target = join(f.indexes, '17.json');
  await fs.writeFile(target, previous);
  f.handler.downloadAsync = async (_url, directory, name) => {
    await fs.writeFile(join(directory, name), 'incomplete');
  };
  await assert.rejects(checkModernAssets.call(f.handler), /index verification failed/);
  assert.equal(await fs.readFile(target, 'utf8'), previous);
  assert.deepEqual(await fs.readdir(f.indexes), ['17.json']);
});

test('the client cannot place the selected index outside the indexes directory', async (t) => {
  const f = await soundFixture(t, { override: '../invalid' });
  await assert.rejects(checkModernAssets.call(f.handler), /Invalid Minecraft asset index/);
  assert.deepEqual(f.downloads, []);
});
