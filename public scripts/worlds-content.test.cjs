const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  parseWorldsContent,
  populateWorldsContent,
  verifyWorldsContent,
} = require('../dist/main/social/worlds-content');

const hash = (value, algorithm = 'sha256') => createHash(algorithm).update(value).digest('hex');
function file(value, kind = 'mod', enabled = false) {
  const mod = kind === 'mod';
  return {
    name: value + (mod ? '.jar' : '.zip'),
    kind,
    enabled,
    size: Buffer.byteLength(value),
    sha256: hash(value),
    digest: hash(value, mod ? 'sha512' : 'sha1'),
    provider: mod ? 'modrinth' : 'curseforge',
    url: mod
      ? 'https://cdn.modrinth.com/data/project/versions/id/' + value + '.jar'
      : 'https://edge.forgecdn.net/files/123/456/' + value + '.zip',
  };
}
const mod = file('fabric-api');
const pack = file('textures', 'pack', true);
const spare = file('extra', 'pack');
const inventory = (...files) => ({ version: 1, id: randomUUID(), files });
const { url: _url, ...packMetadata } = pack;
const restricted = {
  ...packMetadata,
  manual: true,
  slug: 'resource-pack',
  projectId: 123,
  fileId: 456,
};
const v2 = (...files) => ({ ...inventory(...files), version: 2 });

async function stage(t) {
  const root = await mkdtemp(join(tmpdir(), 'battly-worlds-content-'));
  // Windows can briefly report ENOTEMPTY after the final pack handle closes.
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 }));
  return root;
}

test('Worlds accepts legacy rooms and the v1 catalog and discards unknown data', () => {
  assert.equal(parseWorldsContent(null), undefined);
  assert.equal(parseWorldsContent(undefined), undefined);
  const content = parseWorldsContent(inventory({ ...mod, token: 'private' }, pack));
  assert.deepEqual(content.files[0], mod);
  assert.equal(new URL(content.files[1].url).hostname, 'mediafilez.forgecdn.net');
});

test('only v2 can carry a restricted file, with validated official identifiers and no URL', () => {
  const parsed = parseWorldsContent(v2(mod, { ...restricted, path: '../untrusted' }));
  assert.deepEqual(parsed.files, [mod, restricted]);
  assert.throws(() => parseWorldsContent(inventory(restricted)), /no es válida/);
  for (const change of [
    { url: pack.url },
    { url: null },
    { manual: 1 },
    { manual: false },
    { projectId: '123' },
    { fileId: -1 },
    { fileId: 0 },
    { fileId: 1.2 },
    { provider: 'modrinth', digest: 'c'.repeat(128) },
    { name: '../pack.zip' },
    { slug: '../test' },
    { slug: 'evil.com/x' },
    { slug: 'path%2fother' },
    { slug: 'project?ref=123' },
    { slug: 'a'.repeat(201) },
  ]) {
    assert.throws(() => parseWorldsContent(v2({ ...restricted, ...change })), /no es válida/);
  }
});

test('manual packs are rechecked on copy, keep their order and never trigger a CDN request', async (t) => {
  const content = parseWorldsContent(v2(restricted));
  const path = join(await stage(t), 'renamed.zip');
  const source = new Map([[restricted.sha256, path]]);
  const download = t.mock.method(globalThis, 'fetch', async () =>
    assert.fail('unexpected download'),
  );
  const signal = new AbortController().signal;
  await writeFile(path, 'textures');
  const good = await stage(t);
  await populateWorldsContent(content, good, signal, undefined, source);
  await verifyWorldsContent(content, good);
  await writeFile(path, 'badbytes');
  const bad = await stage(t);
  await assert.rejects(
    populateWorldsContent(content, bad, signal, undefined, source),
    /no coincide/,
  );
  assert.deepEqual(await readdir(join(bad, 'resourcepacks')), []);
  await assert.rejects(populateWorldsContent(content, await stage(t), signal), /no coincide/);
  assert.equal(download.mock.callCount(), 0);
});

test('Worlds rejects unsafe names, catalogs, malformed checksums and oversized lists', () => {
  for (const change of [
    { name: '../file.jar' },
    { name: 'a/b.jar' },
    { name: 'C:\\abc.jar' },
    { name: 'aux.jar' },
    { name: 'bad\u202E.exe.jar' },
    { name: 'x.zip' },
    { enabled: true },
    { enabled: 0 },
    { provider: 'untrusted' },
    { kind: 'shader' },
    { digest: '0'.repeat(40) },
    { sha256: 'z'.repeat(64) },
    { size: 0 },
    { size: 1.1 },
    { size: 512 * 1024 ** 2 + 1 },
    { url: 'https://cdn.modrinth.com.evil.test/data/f.jar' },
    { url: 'https://cdn.modrinth.com/v2/test' },
    { url: 'https://cdn.modrinth.com/data/../test' },
    { url: 'https://media.forgecdn.net/files/test' },
    { url: 'https://token@cdn.modrinth.com/data/test' },
    { url: 'https://cdn.modrinth.com:8443/data/test' },
    { url: 'http://cdn.modrinth.com/data/test' },
    { url: mod.url + '#test' },
  ]) {
    assert.throws(() => parseWorldsContent(inventory({ ...mod, ...change })), /no es válida/);
  }
  for (const invalid of [
    { ...inventory(mod), version: 2 },
    { ...inventory(mod), id: '../test' },
    inventory(),
    inventory(mod, mod),
    inventory(null),
    inventory(...Array.from({ length: 1001 }, (_, i) => file(String(i)))),
    inventory(
      ...Array.from({ length: 10 }, (_, i) => ({ ...file(String(i)), size: 512 * 1024 ** 2 })),
      { ...mod, size: 1 },
    ),
  ]) {
    assert.throws(() => parseWorldsContent(invalid), /no es válida/);
  }
});

test('a guest accepts the exact 5 GiB and 512 MiB boundaries', () => {
  const files = Array.from({ length: 10 }, (_, i) => ({
    ...file(String(i)),
    size: 512 * 1024 ** 2,
  }));
  assert.equal(parseWorldsContent(inventory(...files)).files.length, 10);
});

test('extra inactive ZIPs can stay on the guest, while active packs must still match', async (t) => {
  const root = await stage(t);
  const folder = join(root, 'resourcepacks');
  await mkdir(folder);
  await writeFile(join(folder, 'spare.zip'), 'unrelated');
  await writeFile(join(folder, 'local.zip'), 'textures');
  const options = join(root, 'options.txt');
  const content = parseWorldsContent(inventory(pack));
  await writeFile(options, 'resourcePacks:["vanilla","file/local.zip"]');
  await verifyWorldsContent(content, root);
  await writeFile(options, 'resourcePacks:["vanilla","file/spare.zip"]');
  await assert.rejects(verifyWorldsContent(content, root), /no coinciden/);
  await writeFile(options, 'resourcePacks:["vanilla","file/local.zip","file/spare.zip"]');
  await assert.rejects(verifyWorldsContent(content, root), /no coinciden/);
});

test('explicit install uses only CDN downloads, streams both providers and enables requested packs in order', async (t) => {
  const root = await stage(t);
  const pack2 = file('addon', 'pack', true);
  const content = parseWorldsContent(inventory(mod, pack, spare, pack2));
  const progress = [];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    requests.push([String(input), init.redirect, init.credentials, init.headers]);
    return new Response(new URL(input).pathname.split('/').at(-1).split('.')[0]);
  });
  await populateWorldsContent(content, root, new AbortController().signal, (n) => progress.push(n));
  assert.deepEqual(
    requests,
    content.files.map((f) => [f.url, 'error', 'omit', undefined]),
  );
  assert.deepEqual(progress, [1, 2, 3, 4]);
  assert.deepEqual(await readdir(join(root, 'mods')), [mod.sha256 + '.jar']);
  const options = join(root, 'options.txt');
  const packs = ['vanilla', 'file/' + pack.sha256 + '.zip', 'file/' + pack2.sha256 + '.zip'];
  assert.equal(await readFile(options, 'utf8'), 'resourcePacks:' + JSON.stringify(packs) + '\n');
  await verifyWorldsContent(content, root);
  await writeFile(options, 'resourcePacks:' + JSON.stringify(['vanilla', packs[2], packs[1]]));
  await assert.rejects(verifyWorldsContent(content, root), /no coinciden/);
  await rm(options);
  await assert.rejects(verifyWorldsContent(content, root), /no coinciden/);
});

test('existing mods are identified by content, with no writes, missing or extra mods', async (t) => {
  const root = await stage(t);
  const mods = join(root, 'mods');
  const content = parseWorldsContent(inventory(mod));
  await mkdir(mods);
  await assert.rejects(verifyWorldsContent(content, root), /no coinciden/);
  await writeFile(join(mods, 'renamed.jar'), 'fabric-api');
  await verifyWorldsContent(content, root);
  await assert.rejects(verifyWorldsContent(content, root, AbortSignal.abort()), {
    name: 'AbortError',
  });
  await writeFile(join(mods, 'another.jar'), 'fabric-api');
  await assert.rejects(verifyWorldsContent(content, root), /no coinciden/);
  await rename(join(mods, 'another.jar'), join(mods, 'another.jar.disabled'));
  await verifyWorldsContent(content, root);
  await writeFile(join(mods, 'renamed.jar'), 'fabric-xyz');
  await assert.rejects(verifyWorldsContent(content, root), /no coinciden/);
  assert.equal(await readFile(join(mods, 'renamed.jar'), 'utf8'), 'fabric-xyz');
});

test('existing symlinked content directories are refused', async (t) => {
  const root = await stage(t);
  const elsewhere = await stage(t);
  await writeFile(join(elsewhere, 'fabric-api.jar'), 'fabric-api');
  await symlink(elsewhere, join(root, 'mods'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    verifyWorldsContent(parseWorldsContent(inventory(mod)), root),
    /no coinciden/,
  );
});

test('failure of either hash, length or URL blocks the installation', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return calls === 4 ? Response.redirect(mod.url) : new Response('fabric-api');
  });
  for (const change of [{ digest: '0'.repeat(128) }, { sha256: '0'.repeat(64) }, { size: 1 }, {}]) {
    const root = await stage(t);
    const content = parseWorldsContent(inventory({ ...mod, ...change }));
    await assert.rejects(
      populateWorldsContent(content, root, new AbortController().signal),
      /verificar/,
    );
  }
  assert.equal(calls, 4);
});

test('cancellation stops before the next request', async (t) => {
  const root = await stage(t);
  const controller = new AbortController();
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('fabric-api'));
  const content = parseWorldsContent(inventory(mod, pack));
  await assert.rejects(
    populateWorldsContent(content, root, controller.signal, () => controller.abort()),
    { name: 'AbortError' },
  );
  assert.equal(request.mock.callCount(), 1);
});
