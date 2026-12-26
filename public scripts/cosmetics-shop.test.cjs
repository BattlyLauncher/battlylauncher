'use strict';

// node --test "public scripts/cosmetics-shop.test.cjs"
// The renderer runs in Chromium, but never loads the Battly preload or a real profile.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

function temporaryProfile() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'battly-shop-'));
}

if (!process.versions.electron) {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const { spawnSync } = require('node:child_process');

  test('Cosmetics shop, inventory and checkout in an isolated renderer', () => {
    const profile = temporaryProfile();
    try {
      const child = spawnSync(require('electron'), [__filename, '--user-data-dir=' + profile], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, child.stderr + child.stdout);
      assert.match(child.stdout, /Shop checks passed/, child.stderr + child.stdout);
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  });
} else {
  const { app, BrowserWindow } = require('electron');
  const { build } = require('esbuild');
  app.setPath('userData', app.commandLine.getSwitchValue('user-data-dir') || temporaryProfile());
  app.disableHardwareAcceleration();
  app
    .whenReady()
    .then(async () => {
      const bundle = await build({
        entryPoints: [path.resolve(__dirname, '../src/renderer/cosmetics/shop.ts')],
        bundle: true,
        platform: 'browser',
        globalName: 'shopModule',
        write: false,
        outfile: 'test-shop.js',
        loader: { '.svg': 'dataurl' },
      });
      const window = new BrowserWindow({
        width: 1120,
        height: 630,
        useContentSize: true,
        show: false,
        webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
      });
      const { webContents } = window;
      webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      webContents.session.webRequest.onBeforeRequest((request, done) => {
        done({ cancel: !request.url.startsWith('data:') });
      });
      try {
        await window.loadURL('data:text/html,<!doctype html><html lang="es"><body></body></html>');
        await webContents.insertCSS(
          bundle.outputFiles.find((file) => file.path.endsWith('.css')).text,
        );
        await webContents.executeJavaScript(
          bundle.outputFiles.find((file) => file.path.endsWith('.js')).text +
            '\n(' +
            exerciseShop +
            ')()',
        );
        console.log('Shop checks passed');
      } finally {
        window.destroy();
      }
    })
    .then(
      () => app.exit(0),
      (error) => {
        console.error(error);
        app.exit(1);
      },
    );
}

async function exerciseShop() {
  // data URLs do not have a Storage origin. The local integration suite uses actual disk storage.
  const preferences = new Map();
  let writeBlocked = false;
  Object.defineProperty(window, 'localStorage', {
    value: {
      getItem: (key) => preferences.get(key) ?? null,
      setItem: (key, value) => {
        if (writeBlocked) throw new Error('test quota');
        preferences.set(key, value);
      },
    },
  });
  // Use copies at the IPC boundary so an optimistic UI mutation cannot change the fixture.
  const item = (id, name, slot, price) => ({
    id,
    name,
    slot,
    price,
    rarity: 'rare',
    boxes: [[slot === 'hat' ? 0 : 1, 0, 0, 0, 4, 4, 4, 0xabcdef, 1, 0]],
  });
  const catalog = {
    checkoutEnabled: false,
    historyEnabled: true,
    items: [
      item('cap', 'Gorra', 'hat', 100),
      item('stars', 'Estrellas', 'aura', 0),
      item('aurora', 'Aurora', 'wings', 300),
    ],
    packs: [{ id: 'mini', name: 'Mini', coins: 300, priceCents: 299, currency: 'eur', bonus: [] }],
  };
  const aura = { id: 'stars', color: 0x123456 };
  const library = { coins: 200, owned: ['stars'], equipped: { aura } };
  const purchases = [],
    outfits = [],
    checkouts = [];
  let reads = 0;
  const historyRequests = [];
  const nextHistory = [];
  let unavailable = false;
  let nextLibrary;
  const skin = document.createElement('canvas');
  skin.width = skin.height = 64;
  let focused = true;
  let opening;
  document.hasFocus = () => focused;
  const setFocus = (value) => {
    focused = value;
    window.dispatchEvent(new Event(value ? 'focus' : 'blur'));
  };
  window.battly = {
    getSkins: async () => ({ skins: [], currentSkinUrl: skin.toDataURL() }),
    cosmetics: {
      catalog: async () => structuredClone(catalog),
      history: async (cursor) => {
        historyRequests.push(cursor);
        const next = nextHistory.shift();
        if (next instanceof Error) throw next;
        if (!next) throw new Error('unexpected history call');
        return next;
      },
      library: async () => {
        reads++;
        if (nextLibrary) {
          const pending = nextLibrary;
          nextLibrary = undefined;
          return pending.promise;
        }
        if (unavailable) throw new Error('test outage');
        return structuredClone(library);
      },
      purchase: async (id, price) => {
        purchases.push([id, price]);
        if (catalog.items.find((row) => row.id === id).price !== price)
          throw new Error('PRICE_CHANGED');
        library.coins -= price;
        library.owned.push(id);
        return structuredClone(library);
      },
      equip: async (outfit) => {
        outfits.push(structuredClone(outfit));
        library.equipped = structuredClone(outfit);
        return structuredClone(library);
      },
      checkout: async (id, price) => {
        checkouts.push([id, price]);
        if (opening) await opening.promise;
      },
    },
  };
  const equal = (actual, expected, step) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(
        step + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual),
      );
    }
  };
  let dialog = shopModule.openShop({ name: 'Test', uuid: 'first' });
  const find = (selector) => {
    const node = dialog.querySelector(selector);
    if (!node) throw new Error('Missing ' + selector + ' in ' + dialog.innerText);
    return node;
  };
  const text = (selector) => find(selector).textContent.trim();
  const click = (selector) => find(selector).click();
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    equal(dialog.getAttribute('aria-busy'), 'false', 'shop is ready');
  };
  const close = async () => {
    const closed = new Promise((resolve) =>
      dialog.addEventListener('close', resolve, { once: true }),
    );
    dialog.close();
    await closed;
    equal(dialog.isConnected, false, 'remove dialog on close');
  };
  const action = '.cos-details .cos-primary';
  const pay = '.cos-confirm .cos-primary';
  const funds = '.cos-wallet .cos-money';
  const pack = '[data-pack="mini"] button';
  await settle();
  equal(text(funds), '200', 'initial balance');
  equal(find('.cos-art').offsetHeight >= 100, true, 'the item preview must not collapse');
  equal(find('.cos-card-name').offsetHeight > 0, true, 'item name remains visible');
  equal(
    find('.cos-fitting').scrollHeight <= find('.cos-fitting').clientHeight + 1,
    true,
    'fitting room fits',
  );
  click('.cos-filters [data-slot="wings"]');
  equal(dialog.querySelectorAll('[data-item]').length, 1, 'slot filter');
  click('.cos-filters [data-slot="all"]');
  const search = find('.cos-search input');
  search.value = 'górRa';
  search.dispatchEvent(new Event('input'));
  equal(dialog.querySelectorAll('[data-item]').length, 1, 'search ignores accents and case');
  search.value = '';
  search.dispatchEvent(new Event('input'));
  const sort = find('.cos-sort');
  const favorite = '[data-favorite="cap"]';
  writeBlocked = true;
  click(favorite);
  equal(
    find(favorite).getAttribute('aria-pressed'),
    'false',
    'failed storage does not mark a favorite',
  );
  writeBlocked = false;
  click(favorite);
  equal(find(favorite).getAttribute('aria-pressed'), 'true', 'toggle favorite');
  equal(
    find('[data-item="aurora"]').getAttribute('aria-pressed'),
    'true',
    'favorite does not change preview',
  );
  click('.cos-saved');
  equal(dialog.querySelectorAll('[data-item]').length, 1, 'filtered favorites');
  click('.cos-filters [data-slot="wings"]');
  equal(dialog.querySelectorAll('[data-item]').length, 0, 'combine slot and favorites filters');
  click('.cos-filters [data-slot="all"]');
  click(favorite);
  equal(
    document.activeElement === find('.cos-saved'),
    true,
    'focus returns to filter after removing last favorite',
  );
  equal(text('.cos-empty').includes('corazón'), true, 'explain how to save items');
  click('.cos-empty button');
  click(favorite);
  equal(purchases, [], 'favorites never purchase items');
  sort.value = 'low';
  sort.dispatchEvent(new Event('change'));
  equal(find('[data-item]').dataset.item, 'stars', 'sort by price');
  click('[data-item="cap"]');
  click(action);
  equal(find('.cos-confirm').open, true, 'explicit confirmation');
  equal(
    [...dialog.querySelectorAll('.cos-line .cos-money')].map((n) => n.textContent),
    ['200', '100'],
    'old and new balance',
  );
  click('.cos-actions button:first-child');
  equal(find('.cos-confirm').open, false, 'confirmation cancelled');
  equal(purchases, [], 'cancelling never charges coins');

  click(action);
  click(pay);
  await settle();
  equal(purchases, [['cap', 100]], 'confirmed price');
  equal(text(funds), '100', 'charged once');
  equal(outfits, [], 'buying does not equip');
  click('.cos-tabs button:last-child');
  equal(dialog.querySelectorAll('[data-item]').length, 2, 'inventory only shows owned items');
  click('[data-item="cap"]');
  click(action);
  await settle();
  equal(outfits[0], { aura, hat: { id: 'cap', color: -1 } }, 'preserve other slots');
  const color = find('.cos-custom');
  color.value = '#ee33aa';
  color.dispatchEvent(new Event('input'));
  click(action);
  await settle();
  equal(outfits[1], { aura, hat: { id: 'cap', color: 0xee33aa } }, 'save color');
  click(action);
  await settle();
  equal(outfits[2], { aura }, 'remove only the hat');

  click('.cos-tabs button:first-child');
  click('[data-item="aurora"]');
  equal(text('.cos-shortfall'), 'Te faltan 200 Battly Coins.', 'low balance');
  click(action);
  equal(find('.cos-packs').hidden, false, 'open wallet');
  equal(find(pack).disabled, true, 'checkout disabled');
  click(pack);
  equal(checkouts, [], 'disabled checkout makes no request');
  equal(purchases.length, 1, 'no purchase with insufficient funds');
  catalog.historyEnabled = false;
  click('.cos-header .cos-square');
  await settle();
  equal(find('.cos-activity').hidden, true, 'no history button before rollout');
  equal(dialog.querySelectorAll('.cos-pack-title button').length, 1, 'only back in wallet header');
  catalog.historyEnabled = true;
  catalog.checkoutEnabled = true;
  click('.cos-header .cos-square');
  await settle();
  equal(find(pack).disabled, false, 'checkout enabled');
  equal(find('.cos-activity').hidden, false, 'history enabled on refresh');

  // The IPC call can finish before the browser actually takes focus.
  const before = reads;
  click(pack);
  await settle();
  equal(checkouts, [['mini', 299]], 'checkout uses cents');
  equal(reads, before, 'opening the browser is not a return to the launcher');
  equal(find(pack).disabled, true, 'cannot start a second pending checkout');
  equal(text(funds), '100', 'checkout never credits coins locally');
  setFocus(false);
  library.coins += 300;
  setFocus(true);
  await settle();
  equal(text(funds), '400', 'refresh balance on return');
  setFocus(true);
  equal(reads, before + 1, 'refresh only once');

  click('.cos-tabs button:first-child');
  click('[data-item="aurora"]');
  click(action);
  catalog.items[2].price = 350;
  click(pay);
  await settle();
  equal(text('.cos-banner span').includes('precio ha cambiado'), true, 'explain price change');
  equal(text(funds), '400', 'failed purchase preserves balance');
  click('.cos-banner button');
  await settle();
  equal(text(action + ' .cos-money'), '350', 'retry updates quote');
  equal(
    purchases,
    [
      ['cap', 100],
      ['aurora', 300],
    ],
    'refresh never retries a purchase',
  );
  unavailable = true;
  click('.cos-header .cos-square');
  await settle();
  equal(text(funds), '—', 'hide stale balance during an outage');
  equal(text(action), 'Actualizar', 'refresh replaces purchase until the inventory is known');
  unavailable = false;
  click('.cos-banner button');
  await settle();
  equal(text(funds), '400', 'restore inventory after an outage');

  // The browser can also return focus while checkout is still awaiting the IPC reply.
  click('.cos-wallet');
  opening = Promise.withResolvers();
  const beforeEarlyReturn = reads;
  click(pack);
  setFocus(false);
  library.coins += 300;
  setFocus(true);
  equal(reads, beforeEarlyReturn, 'do not refresh while checkout is in flight');
  opening.resolve();
  opening = undefined;
  await settle();
  equal(text(funds), '700', 'remember early focus and load the credited balance');
  equal(find(pack).disabled, false, 'early focus releases pending checkout');
  setFocus(true);
  equal(reads, beforeEarlyReturn + 1, 'early return refreshes only once');

  // If the external browser never takes focus, the user can still check their balance.
  const beforeManual = reads;
  click(pack);
  await settle();
  equal(find(pack).disabled, true, 'wait for browser or manual refresh');
  click('.cos-header .cos-square');
  await settle();
  equal(find(pack).disabled, false, 'manual refresh releases pending checkout');
  equal(text(funds), '700', 'manual refresh does not grant coins');
  setFocus(true);
  equal(reads, beforeManual + 1, 'late focus after manual refresh is ignored');
  equal(checkouts.length, 3, 'one checkout per action');
  equal(historyRequests, [], 'history only loads when requested');
  const page = {
    coins: 750,
    entries: [
      { kind: 'purchase', amount: 300, id: 'mini', at: 1800000000000 },
      { kind: 'cosmetic', amount: -100, id: 'cap', at: 1700000000000 },
    ],
    nextCursor: '4.50',
  };
  const older = {
    coins: 750,
    entries: [
      { kind: 'emote', amount: -250, id: 'cheer', at: null },
      { kind: 'plus', amount: 300, at: null },
      { kind: 'credit', amount: 500, at: null },
    ],
    nextCursor: null,
  };
  nextHistory.push(page, new Error('outage'), older);
  click('.cos-pack-title button:last-child');
  await settle();
  equal(text(funds), '750', 'history refreshes actual balance');
  equal(text('.cos-transaction[data-kind="purchase"] strong'), 'Mini', 'pack in history');
  equal(text('.cos-transaction[data-kind="cosmetic"] strong'), 'Gorra', 'localized wearable');
  equal(text('.cos-transaction .cos-money'), '+300', 'positive credit');
  const more = '.cos-history-status button';
  click(more);
  await settle();
  equal(dialog.querySelectorAll('.cos-transaction').length, 2, 'failure preserves prior page');
  equal(text(more), 'Reintentar', 'offers safe retry');
  click(more);
  await settle();
  equal(historyRequests, [undefined, '4.50', '4.50'], 'retry same cursor');
  equal(
    dialog.querySelectorAll('.cos-transaction').length,
    5,
    'previous transactions appended once',
  );
  equal(text('[data-kind="emote"] strong'), 'Victoria', 'localized emote');
  equal(text('[data-kind="plus"] time'), 'Sin fecha', 'legacy dates are not invented');
  equal(text('[data-kind="emote"] .cos-money'), '-250', 'negative spend');
  click('.cos-wallet');
  await settle();
  nextHistory.push(page, new Error('HISTORY_CHANGED'), older);
  click('.cos-activity');
  await settle();
  click(more);
  await settle();
  equal(
    dialog.querySelectorAll('.cos-transaction').length,
    3,
    'obsolete cursor restarts with a coherent page',
  );
  equal(historyRequests.at(-1), undefined, 'new version starts without a cursor');
  click('.cos-wallet');
  await settle();
  nextHistory.push({ entries: [], nextCursor: null, coins: 0 });
  click('.cos-activity');
  await settle();
  equal(text('.cos-history-status').includes('Todavía no tienes'), true, 'empty history');
  const stale = Promise.withResolvers();
  nextHistory.push(stale.promise);
  click('.cos-wallet');
  await settle();
  click('.cos-activity');
  click('.cos-tabs button:first-child');
  stale.resolve(page);
  await settle();
  equal(text(funds), '700', 'a hidden page cannot overwrite freshly fetched balance');
  equal(dialog.querySelector('.cos-history'), null, 'no hidden history after leaving');
  equal(checkouts.length, 3, 'history never starts checkout');

  // Another device buys and equips an item while the history panel is open.
  nextHistory.push({ ...page, coins: 700 });
  click('.cos-activity');
  await settle();
  library.owned.push('aurora');
  library.coins = 350;
  library.equipped = { ...library.equipped, wings: { id: 'aurora', color: 0xabcdef } };
  click('.cos-tabs button:last-child');
  await settle();
  equal(text(funds), '350', 'leaving history loads the latest balance');
  equal(text('[data-item="aurora"] .cos-price'), 'Equipado', 'newly equipped piece is visible');
  click('[data-item="aurora"]');
  nextHistory.push({ ...page, coins: -50 });
  click('.cos-activity');
  await settle();
  library.coins = -50;
  library.owned = ['stars'];
  library.equipped = { aura };
  click('.cos-pack-title button:first-child');
  await settle();
  equal(text(funds), '-50', 'negative balance after refund');
  equal(dialog.querySelector('[data-item="aurora"]'), null, 'refund hides paid item');
  equal(
    dialog.querySelector('.cos-details .cos-primary'),
    null,
    'refund clears stale inventory selection',
  );
  equal(
    dialog.querySelector('[data-gear="wings"] img'),
    null,
    'refund removes unavailable equipment',
  );

  nextHistory.push({ ...page, coins: -50 });
  click('.cos-activity');
  await settle();
  unavailable = true;
  click('.cos-tabs button:first-child');
  await settle();
  equal(text(funds), '—', 'network failure does not display stale funds');
  unavailable = false;
  click('.cos-banner button');
  await settle();
  equal(text(funds), '-50', 'library retry restores balance after leaving history');

  nextHistory.push(page);
  click('.cos-activity');
  await settle();
  const switching = Promise.withResolvers();
  nextLibrary = switching;
  const closed = new Promise((resolve) =>
    dialog.addEventListener('close', resolve, { once: true }),
  );
  click('.cos-tabs button:first-child');
  equal(
    dialog.querySelector('.cos-history'),
    null,
    'history immediately detached while checking account',
  );
  switching.reject(new Error('ACCOUNT_CHANGED'));
  await closed;
  equal(dialog.isConnected, false, 'account change during refresh closes the old shop');
  equal(purchases.length, 2, 'no history interaction has charged coins');

  dialog = shopModule.openShop({ name: 'Test', uuid: 'first' });
  await settle();
  nextHistory.push(new Error('ACCOUNT_CHANGED'));
  const changed = new Promise((resolve) =>
    dialog.addEventListener('close', resolve, { once: true }),
  );
  click('.cos-activity');
  await changed;
  equal(dialog.isConnected, false, 'account change during history load clears the old shop');

  dialog = shopModule.openShop({ name: 'Test', uuid: 'second' });
  await settle();
  equal(
    find(favorite).getAttribute('aria-pressed'),
    'false',
    'another UUID does not share favorites',
  );
  await close();
  dialog = shopModule.openShop({ name: 'Renamed', uuid: 'first' });
  await settle();
  equal(
    find(favorite).getAttribute('aria-pressed'),
    'true',
    'saved favorite survives reopening and renaming',
  );
  await close();

  const priorReads = reads;
  document.documentElement.lang = 'ar';
  dialog = shopModule.openShop();
  await settle();
  equal(dialog.dir, 'rtl', 'Arabic layout');
  equal(text('[data-item="cap"] .cos-card-name'), 'قبعة بيسبول', 'localized item name');
  equal(reads, priorReads, 'public catalog does not access the library');
  equal(find('.cos-activity').hidden, true, 'guests have no history button');
  equal(find('.cos-saved').hidden, true, 'no shared favorites for guests');
  equal(find(action).disabled, true, 'guest cannot buy');
  click('.cos-wallet');
  equal(find(pack).disabled, true, 'guest cannot start checkout');
  await close();
}
