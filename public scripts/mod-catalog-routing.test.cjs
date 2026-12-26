const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  authenticatedCatalogFetch,
  catalogImageTransport,
  publicModrinthAssetFetch,
} = require('../dist/main/mods/battly-catalog-transport');
const { ModrinthClient } = require('../dist/main/mods/modrinth-client');

test('Modrinth metadata, images and files use public endpoints without Battly authentication', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), authorization: new Headers(init.headers).get('authorization') });
    return url.hostname === 'api.modrinth.com' ? Response.json([]) : new Response('asset');
  });
  const getToken = t.mock.fn(async () => 'fixture-token');
  const image = catalogImageTransport(authenticatedCatalogFetch(getToken, true));

  await new ModrinthClient().projectVersions('AANobbMI', '1.21.1', 'fabric');
  await image('https://cdn.modrinth.com/data/AANobbMI/icon.png');
  await publicModrinthAssetFetch('https://cdn.modrinth.com/data/AANobbMI/versions/fixture/mod.jar');

  assert.deepEqual(
    calls.map(({ url }) => new URL(url).hostname),
    ['api.modrinth.com', 'cdn.modrinth.com', 'cdn.modrinth.com'],
  );
  assert(calls.every(({ authorization }) => authorization === null));
  assert.equal(getToken.mock.callCount(), 0);
});

test('CurseForge metadata and assets use the Battly API with the account token', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-token');
    calls.push(url);
    return new Response('asset');
  });
  const getToken = async () => 'fixture-token';
  const proxy = authenticatedCatalogFetch(getToken);
  const image = catalogImageTransport(authenticatedCatalogFetch(getToken, true));
  const curseForgeFile = 'https://mediafilez.forgecdn.net/files/1234/567/a.jar';
  const curseForgeImage = 'https://media.forgecdn.net/avatars/1234/567/icon.webp';
  await proxy('https://api.battlylauncher.com/mods/catalog/curseforge/mod/123');
  await proxy(curseForgeFile);
  await image(curseForgeImage);
  assert.equal(calls[0].pathname, '/mods/catalog/curseforge/mod/123');
  assert.equal(calls[1].searchParams.get('url'), curseForgeFile);
  assert.equal(calls[2].searchParams.get('url'), curseForgeImage);
  assert.equal(calls[2].searchParams.get('kind'), 'image');
  assert(calls.every((url) => url.hostname === 'api.battlylauncher.com'));

  await assert.rejects(proxy('https://api.modrinth.com/v2/project/AANobbMI'), /Invalid catalog/);
  await assert.rejects(
    proxy('https://api.battlylauncher.com/mods/catalog/modrinth/search'),
    /Invalid catalog/,
  );
  assert.equal(calls.length, 3);
});

test('CurseForge retries a temporary file error but stops on an unavailable file', async (t) => {
  const statuses = [502, 504, 200, 404];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url.href);
    return new Response('fixture', {
      status: statuses.shift(),
      headers: { 'Retry-After': '0.001' },
    });
  });
  const proxy = authenticatedCatalogFetch(async () => 'fixture-token');
  const file = 'https://edge.forgecdn.net/files/1234/567/test%20file.zip';
  assert.equal((await proxy(file)).status, 200);
  assert.equal(calls.length, 3);
  assert.equal((await proxy(file)).status, 404);
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls).size, 1);
  assert.equal(
    new URL(calls[0]).searchParams.get('url'),
    'https://mediafilez.forgecdn.net/files/1234/567/test%20file.zip',
  );
  await assert.rejects(proxy('https://edge.forgecdn.net.example.org/files/a.zip'), /Invalid catalog/);
  assert.equal(calls.length, 4);
});

test('cancelling while the catalog is busy prevents further file downloads', async (t) => {
  const controller = new AbortController();
  const download = t.mock.method(globalThis, 'fetch', async () => {
    controller.abort();
    return new Response('busy', { status: 502 });
  });
  const proxy = authenticatedCatalogFetch(async () => 'fixture-token');
  await assert.rejects(
    proxy('https://edge.forgecdn.net/files/1234/567/test.zip', { signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.equal(download.mock.callCount(), 1);
});
