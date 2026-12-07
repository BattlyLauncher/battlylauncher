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
