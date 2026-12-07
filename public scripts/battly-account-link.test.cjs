const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { AccountStore } = require('../dist/main/accounts/account-store');
const { authenticatedCatalogFetch } = require('../dist/main/mods/battly-catalog-transport');
const { battlyServiceAccount } = require('../dist/shared/accounts/account');

async function profile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'battly-account-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.json');
  await writeFile(
    path,
    JSON.stringify({
      accounts: [
        { uuid: 'battly-1', type: 'battly', name: 'SameName', token: 'unlinked-token' },
        { uuid: 'battly-2', type: 'battly', name: 'ServiceIdentity', token: 'linked-token' },
        { uuid: 'ms-1', type: 'microsoft', name: 'SameName', access_token: 'minecraft-token' },
        {
          uuid: 'ms-2',
          type: 'microsoft',
          name: 'OtherPlayer',
          access_token: 'other-minecraft-token',
        },
      ],
      'selected-account': 'ms-1',
    }),
  );
  return { path, store: new AccountStore(path) };
}

test('links the chosen service identity while keeping Microsoft selected for Minecraft', async (t) => {
  const { path, store } = await profile(t);
  assert.equal(await store.selectedBattlyInternal(), null);
  const linked = await store.linkBattly('ms-1', 'battly-2');
  assert.equal(linked.selectedAccountUuid, 'ms-1');
  assert.equal(battlyServiceAccount(linked.accounts).uuid, 'battly-2');
  assert.doesNotMatch(JSON.stringify(linked), /linked-token|minecraft-token/);
  const reopened = new AccountStore(path);
  assert.equal((await reopened.selectedInternal()).access_token, 'minecraft-token');
  assert.equal((await reopened.selectedBattlyInternal()).token, 'linked-token');

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.pathname, '/mods/catalog/curseforge/mod/123');
    assert.equal(init.headers.get('authorization'), 'Bearer linked-token');
    return Response.json({ ok: true });
  });
  const catalog = authenticatedCatalogFetch(
    async () => (await reopened.selectedBattlyInternal()).token,
  );
  assert((await catalog('https://api.battlylauncher.com/mods/catalog/curseforge/mod/123')).ok);
});

test('validates account types, keeps links after reauthentication and removes links on sign-out', async (t) => {
  const { store } = await profile(t);
  await assert.rejects(store.linkBattly('battly-1', 'battly-2'), /Microsoft/);
  await assert.rejects(store.linkBattly('ms-1', 'ms-2'), /inicia sesión/i);
  await Promise.all([store.linkBattly('ms-1', 'battly-2'), store.linkBattly('ms-2', 'battly-1')]);
  await store.saveAuthenticated({
    uuid: 'battly-2',
    type: 'battly',
    name: 'Renamed',
    token: 'new-token',
  });
  await store.select('ms-1');
  assert.equal((await store.selectedBattlyInternal()).token, 'new-token');
  await store.remove('battly-2');
  assert.equal(await store.selectedBattlyInternal(), null);
  await store.select('ms-2');
  assert.equal((await store.selectedBattlyInternal()).uuid, 'battly-1');
  await store.linkBattly('ms-2', null);
  assert.equal(await store.selectedBattlyInternal(), null);
});
