'use strict';

// Explicit integration run with the two throwaway wallets on the local QA API.
// node "public scripts/cosmetics-history.integration.cjs" --local-api
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

if (!process.argv.includes('--local-api'))
  throw new Error('Requires --local-api and the QA instance');

if (!process.versions.electron) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'battly-coins-profile-'));
  const captures = fs.mkdtempSync(path.join(os.tmpdir(), 'battly-coins-captures-'));
  try {
    const child = spawnSync(
      require('electron'),
      [__filename, '--local-api', '--user-data-dir=' + profile, '--captures=' + captures],
      {
        stdio: 'inherit',
        windowsHide: true,
        timeout: 90000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
      },
    );
    if (child.error) throw child.error;
    console.log(captures);
    process.exitCode = child.status ?? 1;
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const { build } = require('esbuild');
  const profile = app.commandLine.getSwitchValue('user-data-dir');
  app.setPath('userData', profile);
  app.disableHardwareAcceleration();
  const captures = app.commandLine.getSwitchValue('captures');
  const root = path.join(__dirname, '../src');
  const buildBundle = (entry, outfile, options = {}) =>
    build({
      entryPoints: [path.join(root, entry)],
      bundle: true,
      platform: 'node',
      external: ['electron'],
      outfile: path.join(profile, outfile),
      ...options,
    });

  async function check() {
    await Promise.all([
      buildBundle('main/skins/cosmetics-service.ts', 'service.cjs'),
      buildBundle('preload/index.ts', 'preload.cjs'),
      buildBundle('renderer/cosmetics/shop.ts', 'shop.js', {
        platform: 'browser',
        globalName: 'shopModule',
        loader: { '.svg': 'dataurl' },
      }),
    ]);
    const { CosmeticsService } = require(path.join(profile, 'service.cjs'));
    let user = 'pruebas';
    const calls = [];
    const shop = new CosmeticsService(
      async () => ({ token: (user === 'pruebas' ? 'c' : 'd').repeat(64) }),
      async () => assert.fail('Checkout blocked'),
      async (url, options) => {
        const { pathname, search } = new URL(url);
        assert.match(
          pathname,
          /^\/api\/v2\/cosmetics\/(catalog|library|history|purchase|emotes(\/(purchase|groups))?)$/,
        );
        if (options.method === 'POST') {
          assert.equal(user, 'pruebas');
          assert.match(pathname, /\/purchase$/);
          assert.ok(['cat', 'robot'].includes(JSON.parse(options.body).id));
        }
        calls.push([user, options.method, pathname]);
        return fetch('http://127.0.0.1:38485' + pathname + search, {
          ...options,
          redirect: 'error',
        });
      },
    );
    for (const [channel, method] of Object.entries({
      catalog: 'catalog',
      library: 'library',
      purchase: 'purchase',
      history: 'history',
      emotes: 'emotes',
      'emotes:groups': 'emoteGroups',
      'emotes:purchase': 'purchaseEmote',
    }))
      ipcMain.handle('cosmetics:' + channel, (_event, ...args) => shop[method](...args));
    ipcMain.handle('skins:get-library', () => ({ skins: [] }));
    const html = path.join(profile, 'shop.html');
    fs.writeFileSync(
      html,
      '<!doctype html><html lang="es"><body style="background:#192637"></body></html>',
    );
    const win = new BrowserWindow({
      width: 1120,
      height: 630,
      useContentSize: true,
      show: false,
      webPreferences: {
        preload: path.join(profile, 'preload.cjs'),
        offscreen: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    const web = win.webContents;
    web.setWindowOpenHandler(() => ({ action: 'deny' }));
    web.session.webRequest.onBeforeRequest((request, done) => {
      done({
        cancel: request.url !== pathToFileURL(html).href && !request.url.startsWith('data:'),
      });
    });
    const run = (script) => web.executeJavaScript(script);
    const click = (selector) =>
      run('document.querySelector(' + JSON.stringify(selector) + ').click()');
    async function waitFor(selector) {
      for (let i = 0; i < 200; i++) {
        if (await run('!!document.querySelector(' + JSON.stringify(selector) + ')')) return;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      throw new Error(
        'Missing ' + selector + ' in ' + (await run('document.body.innerText')).slice(0, 400),
      );
    }
    const capture = async (label) => {
      await run('document.fonts.ready.then(()=>true)');
      await new Promise((resolve) => setTimeout(resolve, 250));
      const image = await web.capturePage();
      assert.ok(!image.isEmpty());
      fs.writeFileSync(path.join(captures, label + '.png'), image.toPNG());
    };
    const open = async (lang = 'es') => {
      await run(
        'document.documentElement.lang=' +
          JSON.stringify(lang) +
          ';shopModule.openShop(' +
          JSON.stringify({ name: user, uuid: 'fixture-' + user }) +
          ');void 0',
      );
      await waitFor('dialog[open][aria-busy=false] .cos-activity:enabled');
    };
    const close = async () => {
      await run('document.querySelector("dialog[open]").close()');
      await waitFor('body:not(:has(dialog))');
    };
    const history = async () => {
      await click('.cos-activity');
      await waitFor('.cos-history[aria-busy=false] .cos-transaction');
      return run(
        'Array.from(document.querySelectorAll(".cos-transaction"),n=>[n.dataset.kind,n.innerText.replace(/\\n/g," ")])',
      );
    };
    const pressed = () =>
      run(
        'Array.from(document.querySelectorAll(".cos-heart[aria-pressed=true]"),n=>n.dataset.favorite)',
      );
    try {
      await win.loadFile(html);
      const font = (file) =>
        'url(data:font/woff2;base64,' +
        fs.readFileSync(path.join(root, 'renderer/assets', file)).toString('base64') +
        ')';
      const fa = fs
        .readFileSync(path.join(root, 'renderer/assets/fontawesome/css/all.min.css'), 'utf8')
        .replace(/url\(\.\.\/webfonts\/([^)]*)\)/g, (_match, file) =>
          font('fontawesome/webfonts/' + file),
        );
      await web.insertCSS(
        fa +
          '@font-face{font-family:Poppins;src:' +
          font('fonts/Poppins-Regular.woff2') +
          '}@font-face{font-family:Poppins;font-weight:700;src:' +
          font('fonts/Poppins-Bold.woff2') +
          '}' +
          fs.readFileSync(path.join(profile, 'shop.css'), 'utf8'),
      );
      await run(fs.readFileSync(path.join(profile, 'shop.js'), 'utf8'));
      await open();
      assert.equal(await run('document.querySelectorAll(".cos-card").length'), 50);
      const before = await shop.library();
      for (const id of ['cat', 'aurora', 'jetpack', 'hearts', 'wizard'])
        await click('[data-favorite="' + id + '"]');
      await click('.cos-saved');
      assert.equal(await run('document.querySelectorAll(".cos-card").length'), 5);
      await capture('favoritos');
      let cost = 0;
      if (!before.owned.includes('cat')) {
        await click('[data-item="cat"]');
        await click('.cos-details .cos-primary');
        await click('.cos-confirm[open] .cos-primary');
        await waitFor('dialog[open][aria-busy=false] [data-item="cat"] .fa-box-open');
        cost += 200;
      }
      const emotes = await shop.emotes();
      if (!emotes.items.find((item) => item.id === 'robot').owned) {
        await click('.em-tab');
        await waitFor('.em-card[data-move="robot"]');
        await click('.em-card[data-move="robot"]');
        await click('.em-footer .cos-primary');
        await click('.em-confirm[open] .cos-primary');
        await waitFor('dialog[open][aria-busy=false] .em-footer [data-audience]');
        cost += 350;
      }
      const entries = await history();
      assert.ok(entries.some(([kind, label]) => kind === 'cosmetic' && label.includes('-200')));
      assert.ok(entries.some(([kind, label]) => kind === 'emote' && label.includes('-350')));
      assert.ok(entries.some(([kind]) => kind === 'plus'));
      assert.ok(entries.some(([kind]) => kind === 'credit'));
      const after = await shop.library();
      assert.equal(after.coins, before.coins - cost);
      assert.equal(
        await run('document.querySelector(".cos-wallet").innerText.trim()'),
        new Intl.NumberFormat('es').format(after.coins),
      );
      await capture('historial');
      console.log({ user, before: before.coins, after: after.coins, entries });
      await close();
      user = 'invitado';
      await open();
      assert.deepEqual(await pressed(), []);
      await click('[data-favorite="cap"]');
      const other = await history();
      assert.deepEqual(
        other.map(([kind]) => kind),
        ['credit'],
      );
      console.log({ user, entries: other });
      await close();
      user = 'pruebas';
      win.setContentSize(820, 570);
      for (const lang of [
        'ar',
        'pl',
        'tr',
        'ko',
        'nl',
        'uk',
        'en',
        'ja',
        'fr',
        'pt',
        'it',
        'ru',
        'de',
        'zh',
        'es',
      ]) {
        await open(lang);
        assert.equal((await pressed()).length, 5);
        assert.equal((await pressed()).includes('cap'), false);
        assert.equal(
          await run(
            'document.querySelector(".cos-header").scrollWidth <= document.querySelector(".cos-header").clientWidth',
          ),
          true,
          lang + ' header width',
        );
        assert.equal(
          await run(
            'document.querySelector(".cos-tools").scrollWidth <= document.querySelector(".cos-tools").clientWidth',
          ),
          true,
          lang + ' tools width',
        );
        if (lang === 'ar' || lang === 'uk') {
          await click('.cos-saved');
          await capture('favoritos-' + lang);
          await history();
          await capture('historial-' + lang);
        }
        await close();
      }
      assert.equal(win.isVisible(), false);
      console.log('Both wallets and 15 languages passed.', calls.length, 'local requests.');
    } finally {
      win.destroy();
    }
  }
  app
    .whenReady()
    .then(check)
    .then(
      () => app.exit(0),
      (error) => {
        console.error(error);
        app.exit(1);
      },
    );
}
