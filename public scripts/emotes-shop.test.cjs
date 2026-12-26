'use strict';

// node --test "public scripts/emotes-shop.test.cjs"
// Exercise the real shop in an offscreen Chromium renderer, with no launcher preload or network.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

if (!process.versions.electron) {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const { spawnSync } = require('node:child_process');

  test('Emotes shop, group sessions and Battly Coins in an isolated renderer', () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'battly-emotes-'));
    try {
      const child = spawnSync(require('electron'), [__filename, '--user-data-dir=' + profile], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 35000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, child.stderr + child.stdout);
      assert.match(child.stdout, /Emote checks passed/, child.stderr + child.stdout);
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  });
} else {
  const { app, BrowserWindow } = require('electron');
  const { build } = require('esbuild');
  app.setPath('userData', app.commandLine.getSwitchValue('user-data-dir'));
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
        outfile: 'test-emotes.js',
        loader: { '.svg': 'dataurl' },
      });
      const win = new BrowserWindow({
        width: 1120,
        height: 630,
        useContentSize: true,
        show: false,
        webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
      });
      const { webContents } = win;
      webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      webContents.session.webRequest.onBeforeRequest((request, done) => {
        done({ cancel: !request.url.startsWith('data:') });
      });
      try {
        await win.loadURL('data:text/html,<!doctype html><html lang="es"><body></body></html>');
        await webContents.insertCSS(
          bundle.outputFiles.find((file) => file.path.endsWith('.css')).text,
        );
        await webContents.executeJavaScript(
          bundle.outputFiles.find((file) => file.path.endsWith('.js')).text +
            '\n(' +
            exerciseEmotes +
            ')()',
        );
        console.log('Emote checks passed');
      } finally {
        win.destroy();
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

async function exerciseEmotes() {
  let visible = true;
  Object.defineProperties(document, {
    visibilityState: { get: () => (visible ? 'visible' : 'hidden') },
    hidden: { get: () => !visible },
    hasFocus: { value: () => visible },
  });
  const setVisible = (value) => {
    visible = value;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const skin = document.createElement('canvas');
  skin.width = skin.height = 64;
  const wallet = { coins: 300, owned: ['cap'], equipped: {} };
  const catalog = {
    checkoutEnabled: false,
    packs: [{ id: 'mini', name: 'Mini', coins: 300, priceCents: 299, currency: 'eur', bonus: [] }],
    items: [
      {
        id: 'cap',
        name: 'Gorra',
        slot: 'hat',
        rarity: 'common',
        price: 0,
        boxes: [[0, 0, 0, 0, 4, 4, 4, 0xabcdef, 1, 0]],
      },
    ],
  };
  const item = (id, price, durationMs, owned = false) => ({
    id,
    name: id,
    price,
    durationMs,
    owned,
    plusGift: id === 'cheer',
  });
  const items = [
    item('wave', 0, 2600, true),
    item('cheer', 100, 3200, true),
    item('robot', 250, 4400),
    item('spin', 150, 3200),
    item('heart', 500, 3300),
  ];
  const sessionId = 'c0ffee1234567890'.repeat(2);
  let elapsed = 0;
  const serverTime = () => Date.now() + elapsed;
  const monotonic = performance.now.bind(performance);
  Object.defineProperty(performance, 'now', { value: () => monotonic() + elapsed });
  const startedAt = serverTime();
  const group = {
    id: 'robot',
    sessionId,
    audience: 'open',
    host: 'TestHost',
    participants: 2,
    startedAt,
    endsAt: startedAt + 30000,
    durationMs: 4400,
    hosting: false,
  };
  const actions = [];
  let current = null;
  let groupError;
  let groups = [
    { ...group, audience: 'solo', sessionId: 'b'.repeat(32), host: 'HiddenSolo' },
    { ...group, hosting: true, sessionId: 'c'.repeat(32), host: 'TestUser' },
    group,
  ];
  let pendingPoll;
  let reads = 0;
  let polls = 0;
  const state = () => structuredClone({ current, groups, serverTime: serverTime() });
  const snapshot = () => ({ ...state(), coins: wallet.coins, items: structuredClone(items) });
  window.battly = {
    getSkins: async () => ({ skins: [], currentSkinUrl: skin.toDataURL() }),
    cosmetics: {
      catalog: async () => structuredClone(catalog),
      library: async () => structuredClone(wallet),
      emotes: async () => {
        reads++;
        return snapshot();
      },
      emoteGroups: async () => {
        polls++;
        const result = state();
        if (pendingPoll) await pendingPoll.promise;
        return result;
      },
      playEmote: async (id, audience) => {
        actions.push(['play', id, audience]);
        const selected = items.find((row) => row.id === id);
        if (!selected?.owned) throw new Error('NOT_OWNED');
        const now = serverTime();
        current = {
          ...group,
          id,
          audience,
          sessionId: 'a'.repeat(32),
          host: 'TestUser',
          participants: 1,
          startedAt: now,
          endsAt: now + (audience === 'solo' ? selected.durationMs : 30000),
          durationMs: selected.durationMs,
          hosting: true,
        };
        return state();
      },
      joinEmote: async (id) => {
        actions.push(['join', id]);
        if (groupError) throw new Error(groupError);
        if (id !== sessionId) throw new Error('GROUP_CLOSED');
        current = { ...group, participants: group.participants + 1 };
        return state();
      },
      leaveEmote: async () => {
        actions.push(['leave']);
        current = null;
        if (groupError) throw new Error(groupError);
        return state();
      },
      purchaseEmote: async (id, price) => {
        actions.push(['purchase', id, price]);
        const selected = items.find((row) => row.id === id);
        if (selected.price !== price) throw new Error('PRICE_CHANGED');
        if (price > wallet.coins) throw new Error('INSUFFICIENT_COINS');
        wallet.coins -= price;
        selected.owned = true;
        return snapshot();
      },
      checkout: async () => actions.push(['checkout']),
    },
  };

  // Drive polls and countdowns explicitly. Frame rendering, dialog events and data loads stay real.
  const timers = new Map();
  const countdowns = new Map();
  let nextTimer = -1;
  for (const kind of ['Interval', 'Timeout']) {
    const set = window['set' + kind].bind(window);
    const clear = window['clear' + kind].bind(window);
    window['set' + kind] = (fn, delay, ...args) => {
      if (delay !== 4000 && !(kind === 'Interval' && delay === 100)) return set(fn, delay, ...args);
      const callbacks = delay === 4000 ? timers : countdowns;
      const key = nextTimer--;
      callbacks.set(key, () => {
        if (kind === 'Timeout') callbacks.delete(key);
        fn(...args);
      });
      return key;
    };
    window['clear' + kind] = (key) => {
      if (!timers.delete(key) && !countdowns.delete(key)) clear(key);
    };
  }
  const dialog = shopModule.openShop({ name: 'TestUser' });
  const equal = (actual, expected, message) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(
        message +
          ' expected ' +
          JSON.stringify(expected) +
          ', got ' +
          JSON.stringify(actual) +
          '\n' +
          dialog.innerText,
      );
    }
  };
  const visibleNode = (selector) =>
    [...dialog.querySelectorAll(selector)].find((node) => node.getClientRects().length > 0);
  const find = (selector) => {
    const node = visibleNode(selector);
    if (!node) throw new Error('Missing ' + selector + '\n' + dialog.innerText);
    return node;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const click = async (selector) => {
    const el = find(selector);
    if (el.disabled) throw new Error('Disabled ' + selector + '\n' + dialog.innerText);
    el.click();
    await settle();
  };
  const checkPoll = async (expected) => {
    const previous = polls;
    for (const callback of [...timers.values()]) callback();
    await settle();
    equal(polls - previous, expected, 'number of group requests in four seconds');
  };
  const checkDeadline = (container, end) => {
    const timer = find(container + ' .em-time');
    equal(Number(timer.dataset.until), end, 'latest deadline for ' + container);
    const remaining = Math.ceil((end - serverTime()) / 1000);
    const displayed = Number.parseInt(timer.textContent, 10);
    equal(Math.abs(displayed - remaining) <= 1, true, 'visible seconds for ' + container);
  };
  const tab = '.cos-tabs .em-tab';
  const mode = (id) => '.em-modes [data-mode="' + id + '"]';
  const card = (id) => '.em-card[data-move="' + id + '"]';
  const audience = (id) => '.em-footer [data-audience="' + id + '"]';
  const primary = '.em-footer .cos-primary';
  const join = '.em-list .em-join';
  const leave = '.em-live .em-leave';
  const accept = '.em-confirm .cos-primary';
  const cancel = '.em-confirm .cos-actions button:first-child';
  const balance = () => find('.cos-wallet .cos-money').textContent.trim();
  const setFilter = (selector, value) => {
    const node = find(selector);
    node.value = value;
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input'));
  };
  const moves = () => [...dialog.querySelectorAll('.em-card')].map((node) => node.dataset.move);
  const leaveSession = async () => {
    const before = actions.length;
    await click(leave);
    equal(actions.length, before, 'leaving needs confirmation');
    await click(cancel);
    equal(actions.length, before, 'cancel leaves the group intact');
    await click(leave);
    await click(accept);
    equal(actions.slice(before), [['leave']], 'one confirmed leave');
    equal(!!visibleNode(leave), false, 'no active session');
    equal(!!visibleNode('.em-live'), false, 'clear live panel after leaving');
  };

  await settle();
  await checkPoll(0);
  await click(tab);
  equal(reads > 0, true, 'load the signed-in catalog');
  await click(mode('catalog'));
  setFilter('.em-filter', 'free');
  equal(moves(), ['wave'], 'free emotes');
  setFilter('.em-filter', 'plus');
  equal(moves(), ['cheer'], 'subscription gift');
  setFilter('.em-filter', 'owned');
  equal(moves(), ['wave', 'cheer'], 'owned emotes');
  setFilter('.em-filter', 'all');
  setFilter('.em-panel input', 'corazon');
  equal(moves(), ['heart'], 'accent insensitive localized search');
  setFilter('.em-panel input', '');
  setFilter('.em-panel .cos-sort:not(.em-filter)', 'high');
  equal(moves()[0], 'heart', 'sort by price');
  await click(card('robot'));
  equal(find(card('robot')).getAttribute('aria-pressed'), 'true', 'preview an unowned emote');
  if (visibleNode('.em-pause')) {
    await click('.em-pause');
    await click('.em-pause');
    await click('.em-replay');
  }
  await click(card('wave'));
  await click(audience('friends'));
  await click(audience('open'));
  await click(audience('solo'));
  equal(actions, [], 'preview and audience choices never start, join or buy');
  await click(mode('moves'));
  equal(!!visibleNode(card('robot')), false, 'unowned emote stays out of inventory');
  find(card('cheer') + ' .em-gift');
  await click(card('wave'));
  await click(audience('friends'));
  await click(primary);
  equal(actions, [['play', 'wave', 'friends']], 'start the chosen group');
  equal(find(primary).disabled, true, 'a running session prevents overlapping plays');
  const leaveButton = find(leave);
  leaveButton.focus();
  current.endsAt += 7000;
  await checkPoll(1);
  equal(document.activeElement === leaveButton, true, 'changing the live duration preserves focus');
  checkDeadline('.em-live', current.endsAt);
  await leaveSession();

  // A short solo emote can finish between two group requests.
  await click(audience('solo'));
  await click(primary);
  equal(actions.at(-1), ['play', 'wave', 'solo'], 'start a private emote');
  equal(find(leave).textContent.trim(), 'Detener', 'solo emotes can be stopped');
  equal(!!visibleNode('.em-live .em-facts'), false, 'solo emotes do not show group metadata');
  checkDeadline('.em-live', current.endsAt);
  const beforeExpiry = polls;
  elapsed += current.durationMs + 100;
  current = null;
  for (const tick of countdowns.values()) tick();
  await settle();
  equal(!!visibleNode('.em-live'), false, 'hide expired solo emote without waiting for the poll');
  equal(find(primary).disabled, false, 'allow immediate playback after the emote expires');
  equal(polls, beforeExpiry, 'local expiry does not fetch again');
  equal(actions.at(-1), ['play', 'wave', 'solo'], 'expiry does not send an unnecessary leave');

  await click(mode('groups'));
  setFilter('.em-group-tools input', 'testhost');
  find(join);
  setFilter('.em-group-tools select', 'friends');
  equal(!!visibleNode(join), false, 'filter by group visibility');
  await click('.em-list .cos-empty button');
  find(join);
  equal(dialog.querySelectorAll(join).length, 1, 'exclude solo and self-hosted sessions');
  equal(dialog.innerText.includes('HiddenSolo'), false, 'never advertise a private emote');
  const joinButton = find(join);
  joinButton.focus();
  group.endsAt += 6000;
  await checkPoll(1);
  equal(document.activeElement === joinButton, true, 'routine polling preserves focus');
  checkDeadline('.em-list', group.endsAt);
  await checkPoll(1);
  setVisible(false);
  await checkPoll(0);
  setVisible(true);
  await settle();
  await checkPoll(1);
  const before = actions.length;
  await click('.em-list .em-look');
  await click(join);
  equal(actions.length, before, 'joining needs confirmation');
  find('.em-confirm .em-temporary');
  checkDeadline('.em-confirm', group.endsAt);
  group.endsAt -= 3000;
  const focused = document.activeElement;
  await checkPoll(1);
  checkDeadline('.em-confirm', group.endsAt);
  equal(document.activeElement === focused, true, 'countdown refresh preserves dialog focus');
  await click(cancel);
  equal(actions.length, before, 'cancel does not join');
  await click(join);
  groups = [];
  await checkPoll(1);
  equal(!!visibleNode(accept), false, 'close confirmation when the group disappears');
  equal(actions.length, before, 'an expired group is never joined');
  groups = [group];
  await checkPoll(1);
  groupError = 'FRIENDS_ONLY';
  await click(join);
  await click(accept);
  equal(find('.em-note').textContent.includes('amigos'), true, 'translated group refusal');
  groupError = undefined;
  await click(join);
  pendingPoll = Promise.withResolvers();
  await checkPoll(1);
  await checkPoll(0);
  await click(accept);
  pendingPoll.resolve();
  pendingPoll = undefined;
  await settle();
  find(leave);
  equal(
    actions.slice(before),
    [
      ['join', sessionId],
      ['join', sessionId],
    ],
    'join without buying',
  );
  equal(balance(), '300', 'temporary access does not debit coins');
  groupError = 'GROUP_CLOSED';
  await leaveSession();
  equal(find('.em-note').textContent.includes('terminado'), true, 'explain already closed group');
  groupError = undefined;
  await click(mode('moves'));
  equal(!!visibleNode(card('robot')), false, 'borrowed emote is not permanent');

  await click(mode('catalog'));
  await click(card('spin'));
  const beforeBuy = actions.length;
  await click(primary);
  equal(find(accept + ' .cos-money').textContent.trim(), '150', 'confirm the quoted price');
  await click(cancel);
  equal(actions.length, beforeBuy, 'cancel does not buy');
  await click(primary);
  await click(accept);
  equal(actions.slice(beforeBuy), [['purchase', 'spin', 150]], 'buy at the displayed price');
  equal(balance(), '150', 'updated balance');
  await click(mode('moves'));
  find(card('spin'));
  await click(mode('catalog'));
  await click(card('heart'));
  equal(find('.em-footer .cos-shortfall').textContent.includes('350'), true, 'show missing coins');
  find(primary).click();
  await settle();
  equal(actions.length, beforeBuy + 1, 'insufficient funds never charge or launch checkout');
  await checkPoll(0);
  await click('.cos-pack-title button');
  equal(find(tab).getAttribute('aria-pressed'), 'true', 'return to emotes from the wallet');
  await checkPoll(1);

  // Closing a tab must detach its in-flight request without unlocking the next tab's request.
  const oldPoll = Promise.withResolvers();
  pendingPoll = oldPoll;
  await checkPoll(1);
  await click('.cos-tabs button:first-child');
  await checkPoll(0);
  group.endsAt += 8000;
  await click(tab);
  await click(mode('groups'));
  pendingPoll = Promise.withResolvers();
  await checkPoll(1);
  oldPoll.resolve();
  await settle();
  checkDeadline('.em-list', group.endsAt);
  await checkPoll(0);
  pendingPoll.resolve();
  pendingPoll = undefined;
  await settle();
  await checkPoll(1);
  const closed = new Promise((resolve) =>
    dialog.addEventListener('close', resolve, { once: true }),
  );
  dialog.close();
  await closed;
  await checkPoll(0);
  equal(timers.size, 0, 'release polling timers when closing the dialog');
  equal(countdowns.size, 0, 'release countdowns when closing the dialog');
}
