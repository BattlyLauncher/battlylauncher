'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { AccountStore } = require('../dist/main/accounts/account-store');
const { RemoteAccountChanges, supportAccounts } = require('../dist/main/social/remote-accounts');

async function accounts(t) {
  const dir = await mkdtemp(join(tmpdir(), 'battly-remote-accounts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.json');
  await writeFile(path, JSON.stringify({
    accounts: [
      { uuid: 'first', type: 'battly', name: 'LocalPlayer', token: 'test-secret' },
      { uuid: 'second', type: 'microsoft', name: 'test@example.invalid', access_token: 'test-secret' },
    ],
    'selected-account': { selected: 'first' },
  }));
  const store = new AccountStore(path);
  const changes = new RemoteAccountChanges();
  const controller = new AbortController();
  return {
    store, controller, run: (params, confirm) => changes.request(params, controller.signal,
      () => store.list(), confirm, (action, id, check) => store[action](id, check)),
  };
}

test('support lists only saved profile labels, provider and status; changes target one confirmed local profile', async t => {
  const { store, run } = await accounts(t);
  const profiles = supportAccounts(await store.list());
  assert.deepEqual(profiles, [
    { id: 'first', name: 'LocalPlayer', provider: 'battly', selected: true, offline: false },
    { id: 'second', name: null, provider: 'microsoft', selected: false, offline: false },
  ]);
  assert.deepEqual(await run(['select', 'second'], async (action, account) => action === 'select' && account.uuid === 'second'),
    { changed: true, sessionEnded: true });
  assert.equal((await store.list()).selectedAccountUuid, 'second');
  await assert.rejects(run(['remove', 'first'], async () => false), /remote_account_declined/);
  assert.equal((await store.list()).accounts.length, 2);
  await run(['remove', 'first'], async () => true);
  assert.deepEqual((await store.list()).accounts.map(a => a.uuid), ['second']);
});

test('refuses stale, revoked, or overlapping profile changes', async t => {
  const { store, controller, run } = await accounts(t);
  await assert.rejects(run(['select', 'second'], async () => {
    await store.select('second');
    return true;
  }), /remote_account_changed/);
  let release;
  const shown = Promise.withResolvers();
  const pending = run(['remove', 'second'], () => new Promise(resolve => {
    release = resolve;
    shown.resolve();
  }));
  await shown.promise;
  await assert.rejects(run(['remove', 'first'], async () => true), /remote_account_pending/);
  controller.abort();
  release(true);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal((await store.list()).accounts.length, 2);
});
