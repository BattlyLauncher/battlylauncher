const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { AccountStore } = require('../dist/main/accounts/account-store');
const { AuthCancelledError } = require('../dist/main/auth/auth-coordinator');
const { MicrosoftProvider } = require('../dist/main/auth/microsoft-provider');
const { MicrosoftSessionService } = require('../dist/main/auth/microsoft-session');
const { horizonSession } = require('../dist/main/minecraft/horizon-service');
const { configureConnectivity } = require('../dist/main/network/connectivity');

const uuid = '11111111-2222-3333-4444-555555555555';
const current = (extra = {}) => ({
  uuid,
  name: 'TestPlayer',
  type: 'microsoft',
  refresh_token: 'test+token&v=1',
  client_token: 'test-client',
  access_token: 'old-test',
  meta: { type: 'Xbox', access_token_expires_in: Date.now() - 10_000 },
  ...extra,
});
const renewed = (extra = {}) =>
  current({
    uuid: uuid.replaceAll('-', ''),
    access_token: 'new-test',
    refresh_token: 'rotated-test',
    meta: { type: 'Xbox', access_token_expires_in: Date.now() + 3600_000 },
    ...extra,
  });

async function fixture(t, refresh = () => renewed(), account = current()) {
  const dir = await mkdtemp(join(tmpdir(), 'battly-ms-session-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const path = join(dir, 'profile.json');
  await writeFile(
    path,
    JSON.stringify({
      accounts: [account, { uuid: 'b-1', name: 'Linked', type: 'battly', token: 'service-test' }],
      'selected-account': uuid,
      'battly-service-links': [{ microsoftUuid: uuid, battlyUuid: 'b-1' }],
    }),
  );
  const store = new AccountStore(path);
  const calls = [];
  const provider = new MicrosoftProvider({
    loadConfiguration: async () => ({ clientId: 'test', corePackage: {} }),
    runtime: {
      load: async () => ({
        Microsoft: class {
          async refresh(input) {
            calls.push(input);
            return refresh(input);
          }
        },
      }),
    },
  });
  const service = new MicrosoftSessionService(store, provider);
  t.after(() => service.stop());
  return { store, path, service, calls, account };
}

test('closing the Microsoft login window is treated as cancellation', async () => {
  const provider = new MicrosoftProvider({
    loadConfiguration: async () => ({ clientId: 'test', corePackage: {} }),
    runtime: {
      load: async () => ({
        Microsoft: class {
          async getAuth() {
            return false;
          }
        },
      }),
    },
  });
  await assert.rejects(
    provider.authenticate({ method: 'microsoft' }, new AbortController().signal),
    AuthCancelledError,
  );
});

test('startup forces a silent exchange, persists rotation and keeps links and UUID formatting', async (t) => {
  const valid = current({ meta: { access_token_expires_in: Date.now() + 10 * 3600_000 } });
  const { path, service, calls } = await fixture(t, undefined, valid);
  await service.watch(true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].meta.access_token_expires_in, 0);
  assert.equal(
    new URLSearchParams('refresh_token=' + calls[0].refresh_token).get('refresh_token'),
    valid.refresh_token,
  );
  const store = new AccountStore(path);
  const saved = await store.selectedInternal();
  assert.equal(saved.uuid, uuid);
  assert.equal(saved.access_token, 'new-test');
  assert.equal(saved.refresh_token, 'rotated-test');
  assert.equal((await store.selectedBattlyInternal()).uuid, 'b-1');
  assert.doesNotMatch(JSON.stringify(await store.list()), /rotated-test|new-test|service-test/);
  await service.forLaunch(saved);
  assert.equal(calls.length, 1);
});

test('expiry is recognized in seconds and milliseconds, and a missing rotation keeps the old refresh token', async (t) => {
  for (const units of [1, 1000]) {
    const account = current({
      meta: { access_token_expires_in: Math.floor((Date.now() + 3600_000) / units) },
    });
    const { store, service, calls } = await fixture(
      t,
      () => renewed({ refresh_token: undefined }),
      account,
    );
    await service.forLaunch(account);
    assert.equal(calls.length, 0);
    await store.saveAuthenticated({
      ...account,
      meta: { access_token_expires_in: Math.floor((Date.now() + 60_000) / units) },
    });
    const result = await service.forLaunch(await store.selectedInternal());
    assert.equal(calls.length, 1);
    assert.equal(result.refresh_token, account.refresh_token);
    assert.equal(result.access_token, 'new-test');
  }
});

test('scheduled refresh runs before expiry while Battly stays open', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const ready = Promise.withResolvers();
  const account = current({ meta: { access_token_expires_in: Date.now() + 6 * 60_000 } });
  const { service, calls } = await fixture(
    t,
    () => {
      ready.resolve();
      return renewed();
    },
    account,
  );
  await service.watch();
  t.mock.timers.tick(59_999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await ready.promise;
  assert.equal((await service.forLaunch(account)).access_token, 'new-test');
  assert.equal(calls.length, 1);
});

test('a forced Horizon renewal reschedules the background timer for the new expiry', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const account = current({ meta: { access_token_expires_in: Date.now() + 10 * 3600_000 } });
  const { service, calls } = await fixture(
    t,
    () => renewed({ meta: { access_token_expires_in: Date.now() + 6 * 60_000 } }),
    account,
  );
  await service.watch();
  const watch = t.mock.method(service, 'watch');
  await service.forLaunch(account, undefined, true);
  t.mock.timers.tick(59_999);
  assert.equal(watch.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(watch.mock.callCount(), 1);
  await watch.mock.calls[0].result;
  assert.equal(calls.length, 2);
  assert.equal(calls[1].refresh_token, 'rotated-test');
});

test('simultaneous launches share a refresh even when one waiter cancels', async (t) => {
  const deferred = Promise.withResolvers();
  const { service, calls, account } = await fixture(t, () => deferred.promise);
  const controller = new AbortController();
  const first = service.forLaunch(account, controller.signal);
  const second = service.forLaunch(account);
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  deferred.resolve(renewed());
  assert.equal((await second).access_token, 'new-test');
  assert.equal(calls.length, 1);
});

test('a late response cannot restore a removed Microsoft account, undo a new login or change selection', async (t) => {
  for (const action of ['logout', 'login', 'switch']) {
    const deferred = Promise.withResolvers();
    const started = Promise.withResolvers();
    const { store, service, account } = await fixture(t, () => {
      started.resolve();
      return deferred.promise;
    });
    const attempt = service.forLaunch(account);
    await started.promise;
    if (action === 'logout') await store.remove(uuid);
    if (action === 'login') await store.saveAuthenticated(current({ access_token: 'fresh-login' }));
    if (action === 'switch') await store.select('b-1');
    deferred.resolve(renewed());
    await assert.rejects(attempt, /cuenta de lanzamiento/);
    if (action === 'logout') assert.equal(await store.getInternal(uuid), null);
    if (action === 'login')
      assert.equal((await store.selectedInternal()).access_token, 'fresh-login');
    if (action === 'switch') assert.equal((await store.selectedInternal()).uuid, 'b-1');
  }
});

test('revocation and profile mismatch require sign-in, service errors do not leak credentials', async (t) => {
  for (const response of [
    { error: 'invalid_grant', refresh_token: 'secret-test' },
    renewed({ uuid: 'another-id' }),
    { error: 'secret-test', access_token: 'raw-secret' },
  ]) {
    const { store, service, account } = await fixture(t, () => response);
    await assert.rejects(service.forLaunch(account), (error) => {
      assert.doesNotMatch(error.message, /secret|rotated-test/);
      assert.match(error.message, /iniciar sesión/);
      return true;
    });
    assert.deepEqual(await store.selectedInternal(), account);
  }
});

test('offline launches, Battly accounts and temporary failures leave valid credentials untouched', async (t) => {
  const valid = current({ meta: { access_token_expires_in: Date.now() + 120_000 } });
  const { store, service, calls } = await fixture(
    t,
    () => {
      throw new Error('test outage');
    },
    valid,
  );
  configureConnectivity(() => false);
  t.after(() => configureConnectivity(() => true));
  await service.watch(true);
  assert.deepEqual(await service.forLaunch(valid), valid);
  configureConnectivity(() => true);
  assert.equal((await service.forLaunch(await store.getInternal('b-1'))).type, 'battly');
  assert.equal(calls.length, 0);
  assert.deepEqual(await service.forLaunch(valid), valid);
  assert.equal(calls.length, 1);
});

test('Horizon refreshes once on a 401 and rechecks both ownership and profile', async (t) => {
  const account = current({ meta: { access_token_expires_in: Date.now() + 3600_000 } });
  const { service, calls } = await fixture(t, undefined, account);
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push([url, init.headers.authorization]);
    if (init.headers.authorization !== 'Bearer new-test') return new Response('', { status: 401 });
    return Response.json(
      url.endsWith('/mcstore')
        ? { items: [{ name: 'game_minecraft' }] }
        : { id: uuid.replaceAll('-', ''), name: account.name },
    );
  });
  const signal = new AbortController().signal;
  const session = await horizonSession(account, signal, () =>
    service.forLaunch(account, signal, true),
  );
  assert.equal(session.access_token, 'new-test');
  assert.equal(calls.length, 1);
  assert.equal(seen.length, 4);
  assert.equal(seen[0][0], seen[2][0]);
  assert.equal(seen[1][0], seen[3][0]);
});

test('Horizon stops after a second 401 and does not retry missing entitlements', async (t) => {
  let count = 0;
  let status = 401;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }, { status }));
  const attempt = () =>
    horizonSession(current(), new AbortController().signal, async () => {
      count++;
      return renewed({ uuid });
    });
  await assert.rejects(attempt(), /ha caducado/);
  assert.equal(count, 1);
  status = 200;
  await assert.rejects(attempt(), /requiere/);
  assert.equal(count, 1);
});
