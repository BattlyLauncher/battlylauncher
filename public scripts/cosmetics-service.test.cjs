const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const { CosmeticsService } = require('../dist/main/skins/cosmetics-service');
const { normalizePetName } = require('../dist/shared/skins/cosmetics');
const { remoteOperations } = require('../dist/shared/social/remote-operations');

const endpoint = 'https://api.battlylauncher.com/api/v2/cosmetics/';
const badges = 'https://api.battlylauncher.com/api/v2/badges/';
const cat = { kind: 'cat', name: 'León', color: 'mint' };
const dragon = { kind: 'dragon', name: '星 7', color: 'ember' };
const pets = {
  coins: 700,
  petShopEnabled: true,
  pet: cat,
  petCatalog: [
    { kind: 'cat', price: 0, owned: true },
    { kind: 'bee', price: 200, owned: false },
    { kind: 'owl', price: 200, owned: false },
    { kind: 'fox', price: 300, owned: false },
    { kind: 'axolotl', price: 300, owned: false },
    { kind: 'dragon', price: 500, owned: false },
  ],
};
const cap = {
  id: 'cap',
  name: 'Gorra',
  slot: 'hat',
  rarity: 'common',
  price: 0,
  boxes: [[0, -4.65, -9.25, -4.65, 9.3, 2.95, 9.3, 0x328cfc, 1, 11]],
};
const pack = {
  id: 'plus',
  name: 'Plus',
  coins: 700,
  priceCents: 599,
  currency: 'eur',
  bonus: ['cap'],
};
const catalog = { items: [cap], packs: [pack], checkoutEnabled: true, historyEnabled: true };
const empty = { coins: 700, owned: ['cap'], equipped: {} };
const equipped = { hat: { id: 'cap', color: -1 } };
const url = 'https://checkout.stripe.com/c/pay/cs_test_example#fixture';
const dance = {
  id: 'dance',
  name: 'Baile',
  price: 250,
  durationMs: 6500,
  owned: false,
  plusGift: false,
};
const idle = { groups: [], current: null, serverTime: 1800000000000 };
const emotes = { ...idle, coins: 700, items: [dance] };
const group = {
  id: dance.id,
  sessionId: '0123456789abcdef0123456789abcdef',
  audience: 'friends',
  host: 'Test',
  participants: 1,
  startedAt: idle.serverTime,
  endsAt: idle.serverTime + dance.durationMs,
  durationMs: dance.durationMs,
  hosting: false,
};

function fixture() {
  const calls = [];
  const opened = [];
  const replies = [];
  const state = {
    user: { username: 'test', token: 'fixture-only' },
    lookups: 0,
    callers: calls,
    opened,
    reply: (...values) => replies.push(...values),
  };
  state.shop = new CosmeticsService(
    async () => {
      state.lookups++;
      if (!state.user) {
        throw new Error('not signed in');
      }
      return state.user;
    },
    async (href) => opened.push(href),
    async (href, options) => {
      calls.push({ href, ...options, body: options.body && JSON.parse(options.body) });
      assert.ok(replies.length, 'unexpected request');
      const reply = replies.shift();
      if (typeof reply === 'function') {
        return reply();
      }
      return reply instanceof Response ? reply : Response.json(reply);
    },
  );
  return state;
}

test('preload exposes only typed shop calls and excludes them from remote commands', async () => {
  const preload = require.resolve('../dist/preload/index');
  const localRequire = createRequire(preload);
  const calls = [];
  const window = {};
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => (window[name] = value) },
    ipcRenderer: {
      on() {},
      invoke: async (...args) => {
        calls.push(args);
      },
    },
  };
  runInNewContext(readFileSync(preload, 'utf8'), {
    exports: {},
    require: (name) => (name === 'electron' ? electron : localRequire(name)),
  });
  const { cosmetics } = window.battly;
  assert.ok(Object.isFrozen(cosmetics));
  await cosmetics.catalog();
  await cosmetics.library('ignored account');
  await cosmetics.history('7.50', 'ignored token');
  await cosmetics.purchase('dragon', 500, 'ignored token');
  await cosmetics.equip(equipped);
  await cosmetics.checkout('plus', 599, 'ignored URL');
  await cosmetics.pets('ignored account');
  await cosmetics.purchasePet('dragon', 500, true, 'ignored token');
  await cosmetics.equipPet(dragon, 'ignored account');
  await cosmetics.equipPet(null);
  await cosmetics.emotes('ignored token');
  await cosmetics.purchaseEmote('dance', 250, 'ignored account');
  await cosmetics.emoteGroups();
  await cosmetics.playEmote('dance', 'friends');
  await cosmetics.joinEmote(group.sessionId);
  await cosmetics.leaveEmote('ignored session');
  assert.deepEqual(calls, [
    ['cosmetics:catalog'],
    ['cosmetics:library'],
    ['cosmetics:history', '7.50'],
    ['cosmetics:purchase', 'dragon', 500],
    ['cosmetics:equip', equipped],
    ['cosmetics:checkout', 'plus', 599],
    ['cosmetics:pets'],
    ['cosmetics:pets:purchase', 'dragon', 500, true],
    ['cosmetics:pets:equip', dragon],
    ['cosmetics:pets:equip', null],
    ['cosmetics:emotes'],
    ['cosmetics:emotes:purchase', 'dance', 250],
    ['cosmetics:emotes:groups'],
    ['cosmetics:emotes:play', 'dance', 'friends'],
    ['cosmetics:emotes:join', group.sessionId],
    ['cosmetics:emotes:leave'],
  ]);
  for (const [channel] of calls) {
    assert.ok(!Object.values(remoteOperations).includes(channel));
  }
});

test('history only exposes dated or legacy coin entries for the active inventory account', async () => {
  const f = fixture();
  const entries = [
    { kind: 'purchase', amount: 700, at: null, id: 'plus' },
    { kind: 'cosmetic', amount: -300, at: 1800000000000, id: 'cap' },
    { kind: 'emote', amount: -250, at: 1800000000000, id: 'cheer' },
    { kind: 'cosmetic', amount: -350, at: 1800000000000, id: 'dragon' },
    { kind: 'pet', amount: -500, at: 1800000000000, id: 'dragon' },
    { kind: 'gift', amount: -350, at: 1800000000000, id: 'dragon' },
    { kind: 'credit', amount: 30, at: null },
    { kind: 'debit', amount: -5, at: null },
    { kind: 'plus', amount: 3600, at: 1800000000000 },
    { kind: 'refund', amount: -700, at: null, id: 'plus' },
  ];
  const page = { coins: -12, entries, nextCursor: '7.50' };
  f.reply(
    empty,
    {
      ...page,
      entries: entries.map((entry) => ({ ...entry, receipt: 'private' })),
      owner: 'private',
    },
    { coins: -12, entries: [] },
  );
  await f.shop.library();
  assert.deepEqual(await f.shop.history(), page);
  assert.deepEqual(await f.shop.history(page.nextCursor), {
    coins: -12,
    entries: [],
    nextCursor: null,
  });
  assert.deepEqual(
    f.callers.slice(1).map((call) => call.href),
    [endpoint + 'history', endpoint + 'history?cursor=7.50'],
  );
  for (const call of f.callers.slice(1)) {
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.Authorization, 'Bearer fixture-only');
    assert.equal(call.redirect, 'error');
  }
  f.reply(() => {
    f.user = { username: 'other', token: 'other-fixture' };
    return Response.json(page);
  });
  await assert.rejects(f.shop.history(), { message: 'ACCOUNT_CHANGED' });
  await assert.rejects(f.shop.history('7.50'), { message: 'ACCOUNT_CHANGED' });
  assert.equal(f.callers.length, 4);
});

test('history rejects malformed IPC cursors and invalid or unbounded server pages', async () => {
  const f = fixture();
  f.reply(empty);
  await f.shop.library();
  for (const value of [null, '', 50, {}, '1&account=other', 'a'.repeat(257)]) {
    await assert.rejects(f.shop.history(value), { message: 'COSMETICS_UNAVAILABLE' });
  }
  assert.equal(f.callers.length, 1);
  const entry = { kind: 'plus', amount: 300, at: 1800000000000 };
  for (const bad of [
    { coins: 2.5 },
    { entries: null },
    { entries: Array(51).fill(entry) },
    { nextCursor: '7.50' },
    { nextCursor: 'unsafe&' },
    { entries: [], nextCursor: '7.100' },
    ...[
      { amount: 1.5 },
      { amount: '300' },
      { id: '../' },
      { at: -1 },
      { at: 'yesterday' },
      { at: Number.MAX_SAFE_INTEGER },
      { kind: 'unknown' },
      { kind: 'pet', amount: 1 },
      { kind: 'gift', amount: 0 },
    ].map((fields) => ({
      entries: [{ ...entry, ...fields }],
    })),
  ]) {
    f.reply({ coins: 300, entries: [entry], ...bad });
    await assert.rejects(f.shop.history('7.50'), { message: 'COSMETICS_UNAVAILABLE' });
  }
});

test('pet purchases only debit confirmed server prices and never equip as a side effect', async () => {
  const f = fixture();
  const catalog = {
    ...pets,
    petCatalog: pets.petCatalog.map((item) =>
      item.kind === 'dragon' ? { ...item, price: 425 } : item,
    ),
  };
  const purchase = { coins: 275, kind: 'dragon', owned: true };
  f.reply(
    {
      ...catalog,
      username: 'private',
      badges: ['first_pet'],
      pet: { ...cat, owner: 'private' },
      petCatalog: catalog.petCatalog.map((item) => ({ ...item, receipt: 'private' })),
    },
    { ...purchase, receipt: 'private' },
    { pet: { ...dragon, owner: 'private' } },
    { pet: null },
    { pet: cat },
  );
  assert.deepEqual(await f.shop.pets(), catalog);
  assert.deepEqual(await f.shop.purchasePet('dragon', 425, true), purchase);
  assert.equal(f.callers.length, 2);
  assert.deepEqual(await f.shop.equipPet({ ...dragon, token: 'ignored' }), dragon);
  assert.equal(await f.shop.equipPet(null), null);
  assert.deepEqual(await f.shop.equipPet({ ...cat, name: '  Leo\u0301n  ' }), cat);
  assert.deepEqual(
    f.callers.map((r) => [r.method, r.href, r.body]),
    [
      ['GET', badges + 'me', undefined],
      ['POST', badges + 'pet/purchase', { kind: 'dragon', price: 425, confirm: true }],
      ['POST', badges + 'pet', dragon],
      ['POST', badges + 'pet', { kind: 'off' }],
      ['POST', badges + 'pet', cat],
    ],
  );
  for (const call of f.callers) {
    assert.equal(call.headers.Authorization, 'Bearer fixture-only');
    assert.equal(call.redirect, 'error');
  }
  assert.deepEqual(f.opened, []);
});

test('pet names match the server Unicode rules and malformed IPC never reaches the API', async () => {
  const f = fixture();
  const sixteen = '𐐀'.repeat(16);
  assert.equal(normalizePetName(sixteen), sixteen);
  assert.equal(normalizePetName('  น Nimbus_2-7 '), 'น Nimbus_2-7');
  for (const name of ['', ' ', null, 'a  b', 'a\nb', '#bad', '🐝', sixteen + '1']) {
    assert.equal(normalizePetName(name), null);
    await assert.rejects(f.shop.equipPet({ ...cat, name }), { message: 'INVALID_PET' });
  }
  for (const bad of [
    undefined,
    [],
    { kind: 'off' },
    { ...cat, kind: 'butterfly' },
    { ...cat, color: '#123' },
  ]) {
    await assert.rejects(f.shop.equipPet(bad), { message: 'INVALID_PET' });
  }
  for (const args of [
    ['owl', 200],
    ['owl', 200, false],
    ['owl', 200, 'true'],
    ['cat', -1, true],
    ['owl', 1.5, true],
    ['owl', '200', true],
    ['off', 100, true],
    ['../shop', 100, true],
  ]) {
    await assert.rejects(f.shop.purchasePet(...args), { message: 'INVALID_PET_PURCHASE' });
  }
  assert.equal(f.callers.length, 0);
});

test('pet flows require the account that fetched the pet inventory', async () => {
  const f = fixture();
  await assert.rejects(f.shop.purchasePet('bee', 200, true), { message: 'ACCOUNT_CHANGED' });
  f.reply(pets, empty);
  await f.shop.pets();
  f.user = { token: 'session-two' };
  await f.shop.library();
  await assert.rejects(f.shop.purchasePet('bee', 200, true), { message: 'ACCOUNT_CHANGED' });
  await assert.rejects(f.shop.equipPet(cat), { message: 'ACCOUNT_CHANGED' });
  await assert.rejects(f.shop.equipPet(null), { message: 'ACCOUNT_CHANGED' });
  f.reply(() => {
    f.user = { token: 'session-three' };
    return Response.json(pets);
  });
  await assert.rejects(f.shop.pets(), { message: 'ACCOUNT_CHANGED' });
  f.user = null;
  await assert.rejects(f.shop.pets(), { message: 'ACCOUNT_REQUIRED' });
  assert.equal(f.callers.length, 3);
});

test('invalid pet catalogs and unexpected purchase or equip replies are rejected', async () => {
  const f = fixture();
  const bad = { message: 'COSMETICS_UNAVAILABLE' };
  const item = pets.petCatalog[0];
  for (const fields of [
    { petCatalog: [] },
    { petCatalog: [item, item] },
    { coins: 1.5 },
    { petShopEnabled: 'true' },
    { pet: dragon },
    { pet: { ...cat, name: '???' } },
    { pet: { ...cat, color: 'red' } },
    ...[{ kind: 'unknown' }, { price: -1 }, { price: 3.5 }, { owned: 1 }].map((fields) => ({
      petCatalog: [{ ...item, ...fields }],
    })),
  ]) {
    f.reply({ ...pets, ...fields });
    await assert.rejects(f.shop.pets(), bad);
  }
  const paused = { ...pets, pet: null, coins: -12, petShopEnabled: false };
  f.reply(paused, pets);
  assert.deepEqual(await f.shop.pets(), paused);
  await f.shop.pets();
  for (const fields of [{ kind: 'owl' }, { owned: false }, { coins: '200' }]) {
    f.reply({ kind: 'bee', coins: 500, owned: true, ...fields });
    await assert.rejects(f.shop.purchasePet('bee', 200, true), bad);
  }
  for (const value of [undefined, null, dragon, { ...cat, name: 'Luna' }]) {
    f.reply({ pet: value });
    await assert.rejects(f.shop.equipPet(cat), bad);
  }
});

test('badges error codes are localized safely without replaying purchase attempts', async () => {
  const f = fixture();
  f.reply(pets);
  await f.shop.pets();
  for (const [status, code, message = code] of [
    [409, 'PRICE_CHANGED'],
    [409, 'INSUFFICIENT_COINS'],
    [503, 'PET_SHOP_PAUSED'],
    [403, 'PET_NOT_OWNED'],
    [400, 'INVALID_PET'],
    [400, 'INVALID_PET_PURCHASE'],
    [401, 'NO_TOKEN', 'ACCOUNT_REQUIRED'],
    [429, 'TOO_MANY', 'RATE_LIMIT'],
    [500, 'private details', 'COSMETICS_UNAVAILABLE'],
  ]) {
    const before = f.callers.length;
    f.reply(Response.json({ code }, { status }));
    await assert.rejects(f.shop.purchasePet('bee', 200, true), { message });
    assert.equal(f.callers.length, before + 1);
  }
});

test('emotes refresh the wallet and return only public group fields from authenticated calls', async () => {
  const f = fixture();
  const gift = { ...dance, id: 'wave', owned: true, plusGift: true };
  const bought = { ...idle, coins: 450, items: [{ ...dance, owned: true }, gift] };
  const groups = { ...idle, groups: [group] };
  const joined = { ...groups, current: { ...group, participants: 2 } };
  f.reply(
    { ...emotes, user: 'private', items: [{ ...dance, privateId: 'hidden' }] },
    bought,
    { ...groups, groups: [{ ...group, token: 'hidden' }] },
    joined,
    idle,
  );
  assert.deepEqual(await f.shop.emotes(), emotes);
  assert.deepEqual(await f.shop.purchaseEmote('dance', 250), bought);
  assert.deepEqual(await f.shop.emoteGroups(), groups);
  assert.deepEqual(await f.shop.joinEmote(group.sessionId), joined);
  assert.deepEqual(await f.shop.leaveEmote(), idle);
  for (const audience of ['solo', 'friends', 'open']) {
    const active = { ...idle, current: { ...group, hosting: true, audience } };
    f.reply(active);
    assert.deepEqual(await f.shop.playEmote('dance', audience), active);
  }
  assert.deepEqual(
    f.callers.map((r) => [r.href.slice(endpoint.length), r.body]),
    [
      ['emotes', undefined],
      ['emotes/purchase', { id: 'dance', price: 250 }],
      ['emotes/groups', undefined],
      ['emotes/join', { sessionId: group.sessionId }],
      ['emotes/leave', {}],
      ['emotes/play', { id: 'dance', audience: 'solo' }],
      ['emotes/play', { id: 'dance', audience: 'friends' }],
      ['emotes/play', { id: 'dance', audience: 'open' }],
    ],
  );
  for (const request of f.callers) {
    assert.equal(request.headers.Authorization, 'Bearer fixture-only');
    assert.equal(request.redirect, 'error');
    assert.equal(request.method, request.body ? 'POST' : 'GET');
  }
  assert.deepEqual(f.opened, []);
});

test('invalid emote IPC parameters are rejected locally', async () => {
  const f = fixture();
  await assert.rejects(f.shop.purchaseEmote('dance', -1), { message: 'INVALID_ITEM' });
  await assert.rejects(f.shop.playEmote('dance', 'everyone'), { message: 'INVALID_ITEM' });
  await assert.rejects(f.shop.playEmote('../other', 'solo'), { message: 'INVALID_ITEM' });
  await assert.rejects(f.shop.joinEmote('X'.repeat(32)), { message: 'GROUP_CLOSED' });
  await assert.rejects(f.shop.joinEmote(null), { message: 'GROUP_CLOSED' });
  assert.equal(f.callers.length, 0);
});

test('refuses malformed items, group IDs, time ranges, audiences and account responses', async () => {
  const f = fixture();
  for (const reply of [
    { ...emotes, items: [dance, dance] },
    { ...emotes, items: [{ ...dance, plusGift: 'false' }] },
    { ...emotes, items: [{ ...dance, durationMs: 0 }] },
    { ...emotes, coins: 1.5 },
    { ...emotes, groups: [{ ...group, sessionId: 'invalid' }] },
    { ...emotes, current: { ...group, endsAt: group.startedAt } },
    { ...emotes, current: { ...group, audience: 'everyone' } },
    { ...emotes, serverTime: 'invalid' },
  ]) {
    f.reply(reply);
    await assert.rejects(f.shop.emotes(), { message: 'COSMETICS_UNAVAILABLE' });
  }
});

test('emote purchases and actions are bound to the session that loaded the catalog', async () => {
  const f = fixture();
  f.reply(emotes, empty);
  await f.shop.emotes();
  f.user = { username: 'test', token: 'second-fixture' };
  await f.shop.library();
  await assert.rejects(f.shop.purchaseEmote('dance', 250), { message: 'ACCOUNT_CHANGED' });
  await assert.rejects(f.shop.playEmote('dance', 'solo'), { message: 'ACCOUNT_CHANGED' });
  await assert.rejects(f.shop.joinEmote(group.sessionId), { message: 'ACCOUNT_CHANGED' });
  await assert.rejects(f.shop.leaveEmote(), { message: 'ACCOUNT_CHANGED' });
  await assert.rejects(f.shop.emoteGroups(), { message: 'ACCOUNT_CHANGED' });
  f.user = null;
  await assert.rejects(f.shop.emotes(), { message: 'ACCOUNT_REQUIRED' });
  assert.equal(f.callers.length, 2);
});

test('emote shop and group errors are safe to translate', async () => {
  const f = fixture();
  f.reply(emotes);
  await f.shop.emotes();
  for (const [status, error] of [
    [409, 'GROUP_CLOSED'],
    [409, 'PRICE_CHANGED'],
    [409, 'INSUFFICIENT_COINS'],
    [403, 'NOT_OWNED'],
    [403, 'FRIENDS_ONLY'],
    [403, 'PRIVACY'],
    [429, 'RATE_LIMIT'],
  ]) {
    f.reply(Response.json({ error }, { status }));
    await assert.rejects(f.shop.joinEmote(group.sessionId), { message: error });
  }
});

test('anonymous catalog exposes only desktop fields and preserves model geometry', async () => {
  const f = fixture();
  f.user = null;
  f.reply({
    ...catalog,
    packs: [{ ...pack, googlePlayProductId: 'mobile-only' }],
    secret: 'private',
  });
  assert.deepEqual(await f.shop.catalog(), catalog);
  assert.equal(f.lookups, 0);
  const [request] = f.callers;
  assert.equal(request.href, endpoint + 'catalog');
  assert.equal(request.method, 'GET');
  assert.equal(request.headers.Authorization, undefined);
  assert.equal(request.redirect, 'error');
  await assert.rejects(f.shop.library(), { message: 'ACCOUNT_REQUIRED' });
  assert.equal(f.callers.length, 1);
});

test('history follows availability without sending credentials or reading the wallet', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const f = fixture();
  const legacy = { ...catalog, historyEnabled: undefined };
  f.reply(legacy, new Response(null, { status: 404 }), legacy);
  assert.equal((await f.shop.catalog()).historyEnabled, false);
  assert.equal((await f.shop.catalog()).historyEnabled, false);
  assert.equal(f.callers.length, 3);
  const probe = f.callers[1];
  assert.equal(probe.href, endpoint + 'history');
  assert.equal(probe.method, 'HEAD');
  assert.equal(probe.redirect, 'error');
  assert.equal(probe.headers, undefined);
  t.mock.timers.tick(300001);
  f.reply(legacy, new Response(null, { status: 401 }));
  assert.equal((await f.shop.catalog()).historyEnabled, true);
  assert.equal(f.lookups, 0);
});

test('malformed catalogs, unbounded payloads and references to unknown bonuses are rejected', async () => {
  const f = fixture();
  for (const data of [
    { ...catalog, items: [{ ...cap, boxes: [[0, 0]] }] },
    { ...catalog, items: [{ ...cap, boxes: [[0, 0, 0, 0, 0, 1, 1, 0, 0, 1]] }] },
    { ...catalog, items: [cap, cap] },
    { ...catalog, items: [{ ...cap, price: -1 }] },
    { ...catalog, packs: [{ ...pack, bonus: ['other'] }] },
    { ...catalog, packs: [{ ...pack, currency: 'usd' }] },
    { ...catalog, checkoutEnabled: 'yes' },
    new Response(JSON.stringify(catalog), { headers: { 'content-length': '3000000' } }),
  ]) {
    f.reply(data);
    await assert.rejects(f.shop.catalog(), { message: 'COSMETICS_UNAVAILABLE' });
  }
});

test('purchase uses the displayed price and equip refreshes a partial library response', async () => {
  const f = fixture();
  const bought = { ...empty, coins: 200, owned: ['cap', 'dragon'] };
  const worn = { ...bought, equipped };
  f.reply({ ...empty, playAccountId: 'private' }, bought, { equipped }, worn, bought);
  assert.deepEqual(await f.shop.library(), empty);
  assert.deepEqual(await f.shop.purchase('dragon', 500), bought);
  assert.deepEqual(await f.shop.equip(equipped), worn);
  assert.deepEqual(await f.shop.equip({}), bought);
  assert.deepEqual(
    f.callers.map((r) => [r.href, r.body]),
    [
      [endpoint + 'library', undefined],
      [endpoint + 'purchase', { id: 'dragon', price: 500 }],
      [endpoint + 'equip', { equipped }],
      [endpoint + 'library', undefined],
      [endpoint + 'equip', { equipped: {} }],
    ],
  );
  for (const request of f.callers) {
    assert.equal(request.headers.Authorization, 'Bearer fixture-only');
    assert.equal(request.redirect, 'error');
    assert.equal(request.method, request.body ? 'POST' : 'GET');
    if (request.body) {
      assert.equal(request.headers['Content-Type'], 'application/json');
    }
    assert.ok(request.signal instanceof AbortSignal);
  }
});

test('negative balances after refunds are preserved and unowned equipment is rejected', async () => {
  const f = fixture();
  f.reply({ ...empty, coins: -100 }, { ...empty, owned: [], equipped });
  assert.equal((await f.shop.library()).coins, -100);
  await assert.rejects(f.shop.library(), { message: 'COSMETICS_UNAVAILABLE' });
});

test('invalid IPC parameters never trigger a request', async () => {
  const f = fixture();
  for (const id of ['../foo', '', 'cap?', null]) {
    await assert.rejects(f.shop.purchase(id, 500), { message: 'INVALID_ITEM' });
  }
  for (const price of [-1, 1.1, '500', NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(f.shop.purchase('dragon', price), { message: 'INVALID_ITEM' });
    await assert.rejects(f.shop.checkout('plus', price), { message: 'INVALID_PACK' });
  }
  for (const bad of [
    null,
    [],
    { other: equipped.hat },
    { hat: { ...equipped.hat, extra: true } },
    { hat: { id: 'cap', color: 0x1000000 } },
    { hat: { id: 'cap', color: -2 } },
  ]) {
    await assert.rejects(f.shop.equip(bad), { message: 'INVALID_OUTFIT' });
  }
  assert.equal(f.callers.length, 0);
});

test('the inventory account cannot silently change before a mutation or while opening checkout', async () => {
  const f = fixture();
  f.reply(empty);
  await f.shop.library();
  f.user = { username: 'test', token: 'other-fixture' };
  await assert.rejects(f.shop.purchase('dragon', 500), { message: 'ACCOUNT_CHANGED' });
  await assert.rejects(f.shop.equip({}), { message: 'ACCOUNT_CHANGED' });
  await assert.rejects(f.shop.checkout('plus', 599), { message: 'ACCOUNT_CHANGED' });
  assert.equal(f.callers.length, 1);
  f.reply(empty, () => {
    f.user = { username: 'third', token: 'third-fixture' };
    return Response.json({ url });
  });
  await f.shop.library();
  await assert.rejects(f.shop.checkout('plus', 599), { message: 'ACCOUNT_CHANGED' });
  assert.deepEqual(f.opened, []);
});

test('only known errors reach the renderer and failed purchases are never replayed', async () => {
  const f = fixture();
  f.reply(empty);
  await f.shop.library();
  for (const [response, code] of [
    [Response.json({ error: 'PRICE_CHANGED' }, { status: 409 }), 'PRICE_CHANGED'],
    [Response.json({ error: 'INSUFFICIENT_COINS' }, { status: 409 }), 'INSUFFICIENT_COINS'],
    [Response.json({ error: 'CHECKOUT_DISABLED' }, { status: 503 }), 'CHECKOUT_DISABLED'],
    [new Response('Unauthorized', { status: 401 }), 'ACCOUNT_REQUIRED'],
    [new Response('Too many requests', { status: 429 }), 'RATE_LIMITED'],
    [Response.json({ error: 'private detail' }, { status: 500 }), 'COSMETICS_UNAVAILABLE'],
    [
      () => {
        throw new Error('fixture-only');
      },
      'COSMETICS_UNAVAILABLE',
    ],
  ]) {
    const before = f.callers.length;
    f.reply(response);
    await assert.rejects(f.shop.purchase('dragon', 500), { message: code });
    assert.equal(f.callers.length, before + 1);
  }
});

test('checkout uses a new UUID per attempt, opens Stripe externally and returns no URL', async () => {
  const f = fixture();
  f.reply(empty, { url }, { url });
  await f.shop.library();
  assert.equal(await f.shop.checkout('plus', 599), undefined);
  await f.shop.checkout('plus', 599);
  assert.deepEqual(f.opened, [url, url]);
  const [, first, second] = f.callers;
  assert.equal(first.href, endpoint + 'checkout');
  const { requestId } = first.body;
  assert.deepEqual(first.body, { packId: 'plus', priceCents: 599, requestId });
  assert.match(requestId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(requestId, second.body.requestId);
});

test('non-Stripe URLs, credentials, lookalikes and malformed checkout links stay closed', async () => {
  const f = fixture();
  f.reply(empty);
  await f.shop.library();
  for (const bad of [
    'http://checkout.stripe.com/c/pay/test',
    'https://checkout.stripe.com.example.org/c/pay/test',
    'https://checkout.stripe.com@example.org/c/pay/test',
    'https://user:pass@checkout.stripe.com/c/pay/test',
    'https://checkout.stripe.com:8080/c/pay/test',
    'https://checkout.stripe.com/',
    'file:///local',
    null,
  ]) {
    f.reply({ url: bad });
    await assert.rejects(f.shop.checkout('plus', 599), { message: 'CHECKOUT_UNAVAILABLE' });
  }
  assert.deepEqual(f.opened, []);
});
