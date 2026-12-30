const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { scanWorldsContent } = require('../dist/main/social/worlds-host-content');
const { curseForgeFingerprint } = require('../dist/main/minecraft/bypack-sources');

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-worlds-host-'));
  t.after(() => fs.rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 }));
  const game = join(root, 'game');
  await fs.mkdir(game);
  const put = async (name, data) => {
    const file = join(game, name);
    await fs.mkdir(dirname(file), { recursive: true });
    await fs.writeFile(file, data);
    return file;
  };
  const scan = (signal = new AbortController().signal) => scanWorldsContent(game, signal);
  return { root, game, put, scan };
}

test('ordinary LAN games carry an empty v1 inventory without creating files', async (t) => {
  const { game, scan } = await fixture(t);
  assert.deepEqual(await scan(), { sharedContent: { version: 1, files: [] }, names: [] });
  assert.deepEqual(await fs.readdir(game), []);
});

test('only active packs are shared, in Minecraft order and without local names', async (t) => {
  const { put, scan } = await fixture(t);
  const bytes = Buffer.from('A B\tCD\nEF\rG');
  await put('mods/private.jar', bytes);
  await put('mods/Z.JAR', 'other');
  await put('mods/.ignore.jar', 'hidden');
  await put('mods/old.jar.disabled', 'disabled');
  await put('mods/nested/deep.jar', 'nested');
  await put('saves/world/world.zip', 'private');
  await put('resourcepacks/a.zip', 'a');
  await put('resourcepacks/z.zip', 'z');
  await put('resourcepacks/off.zip', 'off');
  await put('options.txt', 'fullscreen:true\r\nresourcePacks:["vanilla","file/z.zip","a.zip"]\r\n');
  const { sharedContent, names } = await scan();
  assert.deepEqual(names, ['Z.JAR', 'private.jar', 'z.zip', 'a.zip']);
  assert.deepEqual(
    sharedContent.files.map((file) => file.enabled),
    [false, false, true, true],
  );
  assert.deepEqual(
    sharedContent.files.map((file) => file.kind),
    ['mod', 'mod', 'pack', 'pack'],
  );
  const digest = (algorithm) => createHash(algorithm).update(bytes).digest('hex');
  assert.deepEqual(sharedContent.files[1], {
    kind: 'mod',
    enabled: false,
    size: bytes.length,
    sha256: digest('sha256'),
    sha512: digest('sha512'),
    sha1: digest('sha1'),
    fingerprint: 2620794179,
  });
  assert.doesNotMatch(JSON.stringify(sharedContent), /private|\.zip|\.jar|name|url|path/i);
});

test('the two passes keep the original CurseForge fingerprint across stream chunks', async (t) => {
  const { put, scan } = await fixture(t);
  const bytes = Buffer.concat([Buffer.alloc(256 * 1024 - 2, 65), Buffer.from(' xyz\t\n')]);
  const path = await put('mods/example.jar', bytes);
  const {
    sharedContent: { files },
  } = await scan();
  assert.equal(files[0].fingerprint, 1192628542);
  assert.equal(files[0].fingerprint, await curseForgeFingerprint(path));
  assert.equal(files[0].sha512, createHash('sha512').update(bytes).digest('hex'));
});

test('an active unpacked resource pack or unreadable options cannot create a partial inventory', async (t) => {
  const { put, scan } = await fixture(t);
  await put('resourcepacks/loose/pack.mcmeta', '{}');
  await put('options.txt', 'resourcePacks:["file/loose"]');
  await assert.rejects(scan(), /loose.*ZIP/);
  await put('options.txt', 'resourcePacks:[');
  await assert.rejects(scan(), /options.txt/);
  await put('options.txt', 'resourcePacks:["vanilla"]');
  assert.equal((await scan()).names.length, 0);
});

test('duplicate contents and empty files are rejected with a local filename', async (t) => {
  const { put, scan } = await fixture(t);
  await put('mods/a.jar', 'same');
  await put('mods/b.jar', 'same');
  await assert.rejects(scan(), /b.jar.*duplicado/);
  await put('mods/b.jar', '');
  await assert.rejects(scan(), /b.jar/);
});

test('the inventory never follows a linked directory or artifact', async (t) => {
  const { root, game, scan } = await fixture(t);
  const outside = join(root, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(join(outside, 'private.jar'), 'secret');
  const mods = join(game, 'mods');
  await fs.symlink(outside, mods, 'junction');
  await assert.rejects(scan(), /enlaces simbólicos/);
  await fs.unlink(mods);
  await fs.mkdir(mods);
  await fs.symlink(outside, join(mods, 'link.jar'), 'junction');
  await assert.rejects(scan(), /link.jar/);
});

test('inactive ZIPs are skipped before size checks, even without options.txt', async (t) => {
  const { put, scan } = await fixture(t);
  const unused = await put('resourcepacks/unused.zip', '');
  const stat = fs.lstat;
  t.mock.method(fs, 'lstat', (path, ...args) => {
    assert.notEqual(path, unused);
    return stat(path, ...args);
  });
  assert.deepEqual((await scan()).names, []);
  await put('options.txt', 'resourcePacks:["vanilla"]');
  assert.deepEqual((await scan()).names, []);
});

test('file and total caps report the exact cause before reading archive contents', async (t) => {
  const { put, scan } = await fixture(t);
  const paths = new Set();
  const stat = fs.lstat;
  let bytes = 512 * 1024 ** 2 + 1;
  t.mock.method(fs, 'lstat', async (path, ...args) => {
    const info = await stat(path, ...args);
    if (paths.has(path)) info.size = bytes;
    return info;
  });
  paths.add(await put('mods/0.jar', '0'));
  await assert.rejects(scan(), /«0\.jar».*512 MB/);
  bytes--;
  for (let i = 1; i < 10; i++) paths.add(await put('mods/' + i + '.jar', String(i)));
  await put('mods/last.jar', 'x');
  await assert.rejects(scan(), /5 GB en total/);
});

test('1000 files pass, an inactive ZIP is ignored and enabling it trips only the count cap', async (t) => {
  const { put, scan } = await fixture(t);
  for (let i = 0; i < 1000; i += 25) {
    await Promise.all(
      Array.from({ length: 25 }, (_, n) => put('mods/' + (i + n) + '.jar', String(i + n))),
    );
  }
  await put('resourcepacks/last.zip', 'textures');
  assert.equal((await scan()).names.length, 1000);
  await put('options.txt', 'resourcePacks:["vanilla","file/last.zip"]');
  await assert.rejects(scan(), /más de 1000 archivos/);
});

function observeStreams(t, observe) {
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    const read = handle.createReadStream.bind(handle);
    t.mock.method(handle, 'createReadStream', (options) => {
      const stream = read(options);
      observe(stream);
      return stream;
    });
    return handle;
  });
}

test('a change between the two fingerprint passes invalidates the inventory', async (t) => {
  const { put, scan } = await fixture(t);
  const path = await put('mods/replaced.jar', 'original');
  let passes = 0;
  observeStreams(t, () => {
    if (++passes === 2) writeFileSync(path, 'updated');
  });
  await assert.rejects(scan(), /replaced.jar/);
  assert.equal(passes, 2);
});

test('cancellation interrupts fingerprinting and releases the file', async (t) => {
  const { put, scan } = await fixture(t);
  const path = await put('mods/cancel.jar', Buffer.alloc(1024 * 1024));
  const controller = new AbortController();
  observeStreams(t, (stream) => stream.once('data', () => controller.abort()));
  await assert.rejects(scan(controller.signal), { name: 'AbortError' });
  await fs.unlink(path);
  await assert.rejects(scan(controller.signal), { name: 'AbortError' });
});
