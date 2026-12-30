'use strict';
// A separate Chromium profile and a fake wallet. No launcher preload, fetch or real accounts.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');

if (!process.versions.electron) {
  const { test } = require('node:test');
  const { spawnSync } = require('node:child_process');
  test('Pets in the fitting room, balances, confirmation, history and locale variants', () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'battly-pet-shop-'));
    try {
      const child = spawnSync(require('electron'), [__filename, '--user-data-dir=' + profile], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, child.stderr + child.stdout);
      assert.match(child.stdout, /Pet checks passed/);
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  });
} else {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', app.commandLine.getSwitchValue('user-data-dir'));
  app.commandLine.appendSwitch('use-angle', 'swiftshader');
  app.commandLine.appendSwitch('enable-unsafe-swiftshader');
  app
    .whenReady()
    .then(run)
    .then(
      () => app.exit(0),
      (err) => {
        console.error(err);
        app.exit(1);
      },
    );
  async function run() {
    const assets = path.resolve(__dirname, '../src/renderer/assets');
    const data = (file) =>
      'data:font/woff2;base64,' + fs.readFileSync(path.join(assets, file)).toString('base64');
    const fonts = ['Regular', 'Bold']
      .map(
        (weight, i) =>
          '@font-face{font-family:Poppins;font-weight:' +
          (i ? 700 : 400) +
          ';src:url(' +
          data('fonts/Poppins-' + weight + '.woff2') +
          ')}',
      )
      .join('');
    const icons = fs
      .readFileSync(path.join(assets, 'fontawesome/css/all.min.css'), 'utf8')
      .replace(
        /url\(\.?\.\/webfonts\/(fa-[\w-]+\.woff2)\)/g,
        (_, f) => 'url(' + data('fontawesome/webfonts/' + f) + ')',
      );
    const bundle = await require('esbuild').build({
      stdin: {
        contents:
          "export {openShop} from './shop';export {createMannequinSkin, CosmeticViewer} from './voxel';",
        resolveDir: path.resolve(__dirname, '../src/renderer/cosmetics'),
      },
      bundle: true,
      platform: 'browser',
      globalName: 'shop',
      write: false,
      outfile: 'test-pets.js',
      loader: { '.svg': 'dataurl' },
    });
    const win = new BrowserWindow({
      width: 1280,
      height: 720,
      show: false,
      useContentSize: true,
      webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
    });
    const web = win.webContents;
    web.setWindowOpenHandler(() => ({ action: 'deny' }));
    web.session.webRequest.onBeforeRequest((req, next) =>
      next({ cancel: !req.url.startsWith('data:') }),
    );
    const js = (code) => web.executeJavaScript(code);
    const shot = async (label) => {
      const dir = process.env.BATTLY_PET_SCREENSHOTS;
      if (!dir) return;
      fs.mkdirSync(dir, { recursive: true });
      await new Promise((resolve) => setTimeout(resolve, 300));
      fs.writeFileSync(path.join(dir, label + '.png'), (await web.capturePage()).toPNG());
    };
    try {
      await win.loadURL(
        'data:text/html,<!doctype html><html lang="es"><body style="background:%230b1424"></body></html>',
      );
      await web.insertCSS(
        fonts + icons + bundle.outputFiles.find((f) => f.path.endsWith('.css')).text,
      );
      await js(
        bundle.outputFiles.find((f) => f.path.endsWith('.js')).text + '\n(' + testPage + ')()',
      );
      await js('qa.open("es-MX")');
      await shot('battly-mascotas');
      await js('qa.confirm()');
      await shot('battly-mascotas-confirmar');
      await js('qa.exercise()');
      for (const [w, h, language] of [
        [1120, 630, 'es'],
        [980, 600, 'de-DE'],
        [820, 600, 'pt_BR'],
        [1280, 720, 'ar-EG'],
        [1366, 768, 'ja-JP'],
      ]) {
        win.setContentSize(w, h);
        await js('qa.open(' + JSON.stringify(language) + ')');
        await shot('battly-mascotas-' + language);
        await js('qa.checkLayout()');
      }
      console.log('Pet checks passed');
    } finally {
      win.destroy();
    }
  }
}

async function testPage() {
  const requireTrue = (ok, reason) => {
    if (!ok) throw new Error(reason);
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const one = (s) => document.querySelector(s);
  const click = async (s) => {
    const el = one(s);
    requireTrue(el && !el.disabled && !el.closest('[hidden]'), 'Cannot click ' + s);
    el.click();
    await sleep(30);
  };
  const input = (value) => {
    const el = one('.pet-name');
    el.value = value;
    el.dispatchEvent(new Event('input'));
  };
  const wallet = {
    coins: 845,
    petCatalog: ['cat', 'bee', 'owl', 'fox', 'axolotl', 'dragon'].map((kind, i) => ({
      kind,
      owned: i === 0,
      price: [0, 200, 200, 300, 300, 500][i],
    })),
    pet: null,
    petShopEnabled: true,
  };
  const calls = [],
    writes = [];
  let error = '';
  let visiblePet;
  const setPet = shop.CosmeticViewer.prototype.setPet;
  shop.CosmeticViewer.prototype.setPet = function (pet) {
    setPet.call(this, pet);
    visiblePet = pet;
  };
  const skin = shop.createMannequinSkin().toDataURL();
  window.battly = {
    getSkins: async () => ({ skins: [], currentSkinUrl: skin }),
    cosmetics: {
      catalog: async () => ({
        items: [
          {
            id: 'dragon',
            name: 'Dragon',
            slot: 'wings',
            price: 200,
            rarity: 'rare',
            boxes: [[0, 0, 0, 0, 2, 2, 2, 0xffff00, 0, 0]],
          },
        ],
        packs: [],
        historyEnabled: true,
      }),
      library: async () => ({ coins: wallet.coins, owned: [], equipped: {} }),
      history: async () => ({
        coins: wallet.coins,
        entries: ['pet', 'cosmetic', 'gift'].map((kind) => ({
          kind,
          amount: -500,
          id: 'dragon',
          at: null,
        })),
        nextCursor: null,
      }),
      pets: async () => structuredClone(wallet),
      purchasePet: async (...args) => {
        calls.push(args);
        if (error) throw new Error(error);
        const [kind, price, confirm] = args,
          item = wallet.petCatalog.find((x) => x.kind === kind);
        requireTrue(
          confirm === true && item.price === price && !item.owned && wallet.coins >= price,
          'bad purchase',
        );
        wallet.coins -= price;
        item.owned = true;
        return { coins: wallet.coins, kind, owned: true };
      },
      equipPet: async (pet) => {
        writes.push(pet);
        wallet.pet = pet;
        return pet;
      },
    },
  };
  let dialog;
  const open = async (lang) => {
    dialog?.close();
    await sleep(25);
    document.documentElement.lang = lang;
    dialog = shop.openShop({ uuid: 'fixture', name: 'Battler' });
    await sleep(70);
    await click('.pet-tab');
    requireTrue(dialog.dir === (lang.startsWith('ar') ? 'rtl' : 'ltr'), 'locale direction');
    requireTrue(document.querySelectorAll('.pet-card').length === 6, 'six pets');
    await click('[data-pet=dragon]');
    one('[data-pet=dragon]').scrollIntoView({ block: 'nearest' });
    await click('[data-pet-color=lilac]');
    input('Nova');
    await document.fonts.ready;
    await sleep(160);
  };
  const checkLayout = () => {
    for (const selector of ['.pet-count', '.pet-tally']) {
      requireTrue(getComputedStyle(one(selector)).direction === 'ltr', 'counter order ' + selector);
    }
    for (const selector of [
      '.cos-header',
      '.cos-tabs',
      '.pet-panel',
      '.pet-grid',
      '.pet-editor',
      '.pet-tools',
      '.pet-colors',
      '.pet-action',
      '.pet-info',
    ]) {
      for (const el of document.querySelectorAll(selector))
        requireTrue(
          el.scrollWidth <= el.clientWidth + 1,
          selector + ' overflow at ' + innerWidth + ' ' + el.scrollWidth + ' / ' + el.clientWidth,
        );
    }
    requireTrue(
      one('.pet-action').getBoundingClientRect().bottom <= dialog.getBoundingClientRect().bottom,
      'action cropped',
    );
    requireTrue(one('.cos-skin-info').textContent === '', '3D skin not loaded');
  };
  const confirm = async () => {
    checkLayout();
    requireTrue(!writes.length && !calls.length, 'preview changed server state');
    await click('.pet-action');
    requireTrue(
      one('.pet-pay') &&
        document.activeElement === one('.cos-confirm[open] .cos-actions button:first-child'),
      'cancel focused',
    );
    requireTrue(one('.cos-confirm[open]').textContent.includes('345'), 'remaining balance');
  };
  const exercise = async () => {
    await click('.cos-confirm[open] .cos-actions button:first-child');
    requireTrue(!calls.length, 'cancelled payment submitted');
    await click('.pet-action');
    const pay = one('.pet-pay');
    pay.click();
    pay.click();
    await sleep(40);
    requireTrue(
      JSON.stringify(calls) === '[["dragon",500,true]]' && writes.length === 0,
      'purchase must not equip or double charge',
    );
    requireTrue(one('.cos-wallet').textContent.includes('345'), 'server balance');
    input('bad!!');
    requireTrue(one('.pet-action').disabled, 'bad name');
    input('Nóva');
    await click('.pet-action');
    requireTrue(
      wallet.pet.name === 'Nóva' && wallet.pet.color === 'lilac' && wallet.pet.kind === 'dragon',
      'pet configuration',
    );
    input('Luna');
    await click('[data-pet-color=sun]');
    await click('.pet-action');
    requireTrue(wallet.pet.name === 'Luna' && wallet.pet.color === 'sun', 'update pet');
    await click('.pet-action');
    requireTrue(wallet.pet === null && visiblePet === null, 'remove pet from game and viewer');
    await click('[data-pet=dragon]');
    requireTrue(visiblePet?.kind === 'dragon' && wallet.pet === null, 'preview after removing');
    await click('.pet-tools button:nth-child(2)');
    requireTrue(document.querySelectorAll('.pet-card').length === 2, 'inventory');
    await click('[data-pet=cat]');
    await click('.pet-action');
    requireTrue(wallet.pet.kind === 'cat' && calls.length === 1, 'free pet');
    await click('.pet-tools button:first-child');
    await click('[data-pet=fox]');
    wallet.petCatalog[3].price = 315;
    error = 'PRICE_CHANGED';
    await click('.pet-action');
    await click('.pet-pay');
    requireTrue(one('.pet-status').textContent.includes('precio'), 'error translation');
    error = '';
    await click('.pet-status button');
    requireTrue(one('.pet-action').textContent.includes('315'), 'price from server');
    wallet.petShopEnabled = false;
    await click('.cos-refresh');
    requireTrue(one('.pet-action').disabled, 'paused shop');
    wallet.petShopEnabled = true;
    wallet.coins = 12;
    await click('.cos-refresh');
    await click('.pet-action');
    requireTrue(!one('.cos-packs').hidden && !one('.cos-confirm[open]'), 'low balance');
    await click('.cos-pack-title button');
    requireTrue(
      !one('.pet-panel').hidden && one('.pet-name').value === 'Zorro',
      'wallet returns to pet',
    );
    await click('.cos-activity');
    requireTrue(
      one('[data-kind=pet] strong').textContent === 'Dragón' &&
        one('[data-kind=cosmetic] strong').textContent.includes('Alas'),
      'pet vs wings',
    );
    requireTrue(one('[data-kind=gift]').textContent.includes('Regalo'), 'gifts');
    wallet.petCatalog[3].price = 300;
    wallet.coins = 345;
  };
  window.qa = { open, checkLayout, confirm, exercise };
}
