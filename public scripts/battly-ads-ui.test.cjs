'use strict';
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { build } = require('esbuild');
const root = path.resolve(__dirname, '..');

app
  .whenReady()
  .then(async () => {
    const output = path.join(root, 'artifacts', 'ads-qa');
    await fs.mkdir(output, { recursive: true });
    const widget = await build({
      stdin: {
        contents:
          `import { mountBattlyAds } from './src/renderer/ui/battly-ads';
           import { replaceInstanceContent } from './src/renderer/ui/instance-ad';
           window.renderCards = (count) => {
             const cards = document.createDocumentFragment();
             for (let n = 0; n < count; n++) {
               const card = document.createElement('div');
               card.dataset.instanceCard = n;
               card.textContent = 'Instancia ' + n;
               cards.append(card);
             }
             replaceInstanceContent(document.querySelector('[data-instances-list]'), cards);
           };
           mountBattlyAds();`,
        resolveDir: root,
      },
      bundle: true,
      write: false,
      loader: { '.css': 'empty' },
      platform: 'browser',
    });
    const style = await fs.readFile(path.join(root, 'src/renderer/ui/battly-ads.css'), 'utf8');
    const instances = await fs.readFile(path.join(root, 'src/renderer/styles/instance-library.css'), 'utf8');
    const html = await fs.readFile(path.join(root, 'src/renderer/index.html'), 'utf8');
    const list = html.match(/<div\s+class="instances-container grid-view"[^>]+>[\s\S]*?<\/div>/)[0];
    const window = new BrowserWindow({
      show: false,
      useContentSize: true,
      width: 1000,
      height: 660,
      webPreferences: { backgroundThrottling: false },
    });
    try {
      await window.loadURL(
        'data:text/html;charset=utf-8,' +
          encodeURIComponent(`
            <!doctype html><html lang="es"><meta charset="utf-8"><style>
            body{font:16px system-ui;background:#0d1520;color:#eef4fc;margin:2rem}
            section{padding:1rem;border:1px solid #344860;border-radius:12px;margin-bottom:1rem}
            body[data-panel="home"] [data-fixture-panel="mods"], body[data-panel="mods"] [data-fixture-panel="home"]{display:none}
            ${style}
            ${instances}
            </style><body data-panel="home" data-accounts="ready" data-battly-plus="false">
              <section data-fixture-panel="home"><h2>Inicio</h2><p>Últimas novedades de Battly</p><aside class="battly-sponsored" data-ad-slot="home" hidden></aside></section>
              <section data-fixture-panel="mods"><h2>Battly Mods</h2><p>Catálogo de contenido</p><aside class="battly-sponsored" data-ad-slot="mods" hidden></aside></section>
              <section data-panel-view="music"><h2>Para ti</h2><div data-ad-surface hidden><aside class="battly-sponsored" data-ad-slot="music" hidden></aside></div></section>
              <div class="modal" aria-modal="true" hidden><h2>Instancias</h2>${list}</div>
              <dialog id="worlds"><h2>Battly Worlds</h2><section data-ad-surface hidden><h3>Salas públicas</h3><aside class="battly-sponsored" data-ad-slot="worlds" hidden></aside></section></dialog>
            </body></html>`),
      );
      const run = (script) => window.webContents.executeJavaScript(script);
      await run(`
            window.qa = { offers: [], views: [], online: true, fill: true, visible: false };
            Object.defineProperty(navigator, 'onLine', { get: () => qa.online });
            document.hasFocus = () => true;
            Object.defineProperty(document, 'hidden', { get: () => false });
            // Fixtures simulate browser intersection states to cover occlusion deterministically.
            window.IntersectionObserver = class {
                constructor(callback) { this.callback = callback; this.listeners = new Map(); }
                observe(slot) {
                    const listener = () => this.callback([{ intersectionRatio: qa.visible ? 1 : 0, isVisible: qa.visible }]);
                    this.listeners.set(slot, listener);
                    slot.addEventListener('qa:visibility', listener);
                }
                unobserve(slot) {
                    slot.removeEventListener('qa:visibility', this.listeners.get(slot));
                    this.listeners.delete(slot);
                }
            };
            window.battly = {
                getBattlyAd: async slot => {
                    qa.offers.push(slot);
                    if (!qa.fill) return null;
                    const canvas = document.createElement('canvas');
                    canvas.width = slot === 'home' ? 360 : 600;
                    canvas.height = slot === 'home' ? 150 : 120;
                    const ctx = canvas.getContext('2d');
                    ctx.fillStyle = '#0a88c8';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.fillStyle = '#f9c841';
                    ctx.fillRect(canvas.width * .8, 0, canvas.width * .2, canvas.height);
                    const id = slot === 'instances' ? qa.instanceId ?? 'first' : ['music', 'worlds'].includes(slot) ? 'shared-creative' : slot;
                    const layoutType = slot === 'instances' ? 'image-only' : 'text-image';
                    return { id, layoutType, title: 'Construye tu próximo mundo', description: 'Creatividad de prueba de Battly Ads', image: canvas.toDataURL(), target: 'https://example.com/', clickUrl: 'https://battlylauncher.com/api/ad/click/demo?v=fixture-' + slot, view: 'test-' + slot };
                },
                recordBattlyAdView: async view => {
                    qa.views.push(view);
                    return 'https://battlylauncher.com/api/ad/click/demo?iid=demo';
                }
            };
            void 0;
        `);
      await run(widget.outputFiles[0].text);
      const state = () =>
        run(`({ offers: qa.offers, views: qa.views,
            home: !document.querySelector('[data-ad-slot="home"]').hidden,
            mods: !document.querySelector('[data-ad-slot="mods"]').hidden })`);
      const renderImage = (slot) => run(`(async () => {
        const image = document.querySelector('[data-ad-slot="${slot}"] img');
        await image.decode();
        const rect = image.getBoundingClientRect();
        return { width: rect.width, ratio: rect.width / rect.height };
      })()`);
      assert.deepEqual(await state(), { offers: ['home'], views: [], home: true, mods: false });
      const earlyClick = await run("document.querySelector('[data-ad-slot=home] a').href");
      assert.equal(earlyClick, 'https://battlylauncher.com/api/ad/click/demo?v=fixture-home');
      assert.deepEqual((await state()).views, []);
      const homeImage = await renderImage('home');
      assert.ok(Math.abs(homeImage.ratio - 360 / 150) < .02);
      await run(
        `qa.visible = true; document.querySelector('[data-ad-slot="home"]').dispatchEvent(new Event('qa:visibility'));`,
      );
      await new Promise((resolve) => setTimeout(resolve, 1100));
      assert.deepEqual((await state()).views, ['test-home']);
      await fs.writeFile(
        path.join(output, 'launcher-inicio-fixture.png'),
        (await window.webContents.capturePage()).toPNG(),
      );
      await run(`document.body.dataset.panel = 'mods';`);
      assert.equal((await state()).mods, true);
      const modsImage = await renderImage('mods');
      assert.ok(Math.abs(modsImage.ratio - 600 / 120) < .02);
      assert.ok(modsImage.width > homeImage.width);
      await fs.writeFile(
        path.join(output, 'launcher-mods-fixture.png'),
        (await window.webContents.capturePage()).toPNG(),
      );
      await run(`qa.online = false; window.dispatchEvent(new Event('offline'));`);
      assert.deepEqual(await state(), {
        offers: ['home', 'mods'],
        views: ['test-home'],
        home: false,
        mods: false,
      });
      await run(`qa.online = true; qa.fill = false; window.dispatchEvent(new Event('online'));`);
      assert.equal((await state()).mods, false);
      await run(`document.body.dataset.battlyPlus = 'true'; document.body.dataset.panel = 'home';`);
      assert.deepEqual(await state(), {
        offers: ['home', 'mods', 'mods'],
        views: ['test-home'],
        home: false,
        mods: false,
      });
      await run(`
        qa.fill = true;
        document.body.dataset.panel = 'music';
        document.querySelector('[data-panel-view="music"] [data-ad-surface]').hidden = false;
        document.querySelector('.modal').hidden = false;
        document.querySelector('.modal').classList.add('is-active');
      `);
      assert.equal((await state()).offers.length, 3, 'Battly+ never requests the additional slots');
      await run(`document.body.dataset.battlyPlus = 'false';`);
      assert.equal((await state()).offers.length, 3, 'No instance offer until there are results');
      await run(`
        window.cards = document.querySelector('[data-instances-list]');
        cards.style.width = '936px';
        window.ad = cards.querySelector('[data-ad-slot="instances"]');
        window.gap = () => [...cards.children].indexOf(ad);
        renderCards(12);
      `);
      assert.equal((await state()).offers.at(-1), 'instances');
      await renderImage('instances');
      const start = await run('gap()');
      assert.ok(start > 0 && start < 12 && start % 4 <= 1, 'Keep instance order without grid holes');
      assert.ok(await run('ad.clientWidth === 3 * cards.firstElementChild.clientWidth + 24'));
      await run(`renderCards(12);`);
      assert.equal(await run('gap()'), start, 'Filtering should keep a valid position stable');
      for (const [width, span] of [[748, 3], [556, 2], [360, 1], [936, 3]]) {
        await run(`cards.style.width = '${width}px'`);
        assert.ok(await run(`cards.scrollWidth === cards.clientWidth && ad.style.gridColumn === 'span ${span}'`));
      }
      await run(`cards.classList.replace('grid-view', 'list-view');renderCards(5)`);
      assert.ok(await run('gap() > 0 && gap() < 5 && ad.clientWidth <= 720'));
      await run(`ad.querySelector('button').click(); renderCards(0)`);
      assert.equal(await run('ad.offsetHeight'), 0, 'No banner on empty searches');
      await run(`cards.classList.replace('list-view', 'grid-view'); renderCards(1)`);
      assert.equal(await run('gap()'), 1, 'One visible instance remains first');
      await run(`ad.querySelector('.battly-sponsored-feedback button').click();renderCards(12)`);
      assert.ok(await run('ad.querySelector("a") !== null && cards.contains(ad)'));
      assert.equal((await state()).offers.filter(slot => slot === 'instances').length, 1);
      const beforeReopen = await run('gap()');
      await run(`
        document.querySelector('.modal').hidden = true;
        document.querySelector('.modal').classList.remove('is-active');
        document.querySelector('#worlds').showModal();
      `);
      assert.ok(!(await state()).offers.includes('worlds'), 'A closed public tab never requests an ad');
      await run(`document.querySelector('#worlds [data-ad-surface]').hidden = false;`);
      assert.equal((await state()).offers.at(-1), 'worlds');
      await renderImage('worlds');
      await run(`
        document.querySelector('#worlds').close();
        document.body.dataset.panel = 'home';
        document.body.dataset.panel = 'music';
      `);
      assert.equal((await state()).offers.at(-1), 'music');
      await renderImage('music');
      await fs.writeFile(
        path.join(output, 'launcher-ocultar-anuncio.png'),
        (await window.webContents.capturePage()).toPNG(),
      );
      await run(`
        const musicSlot = document.querySelector('[data-ad-slot="music"]');
        musicSlot.dispatchEvent(new Event('qa:visibility'));
        const dismiss = musicSlot.querySelector('button');
        dismiss.focus();
        dismiss.click();
      `);
      await new Promise(resolve => setTimeout(resolve, 1100));
      assert.deepEqual((await state()).views, ['test-home'], 'Dismissing before the view threshold does not count an impression');
      assert.ok(await run(`!document.querySelector('[data-ad-slot="music"] a')`));
      await fs.writeFile(
        path.join(output, 'launcher-deshacer-anuncio.png'),
        (await window.webContents.capturePage()).toPNG(),
      );
      await run(`
        const undo = document.querySelector('[data-ad-slot="music"] .battly-sponsored-feedback button');
        if (document.activeElement !== undo) throw Error('Undo did not retain keyboard focus');
        undo.click();
      `);
      await new Promise(resolve => setTimeout(resolve, 1100));
      assert.deepEqual((await state()).views, ['test-home'], 'The visibility of the undo message is not counted as an ad impression');
      await renderImage('music');
      await run(`document.querySelector('[data-ad-slot="music"] .battly-sponsored-dismiss').click();`);
      await run(`document.querySelector('#worlds').showModal();`);
      await run(`document.querySelector('#worlds [data-ad-surface]').hidden = true; document.querySelector('#worlds [data-ad-surface]').hidden = false;`);
      assert.ok(await run(`document.querySelector('[data-ad-slot="worlds"]').hidden`), 'The same dismissed creative stays hidden in another placement');
      await run(`
        document.querySelector('#worlds').close();
        document.querySelector('.modal').hidden = false;
        document.querySelector('.modal').classList.add('is-active');
      `);
      assert.ok(await run(`!document.querySelector('[data-ad-slot="instances"]').hidden`), 'Other ads remain available in the session');
      assert.notEqual(await run('gap()'), beforeReopen, 'Reopening changes placement when possible');
      const beforeRotation = await run('gap()');
      await run(`
        qa.instanceId = 'second';
        const now = Date.now;
        Date.now = () => now() + 300001;
        window.dispatchEvent(new Event('focus'));
      `);
      await renderImage('instances');
      assert.notEqual(await run('gap()'), beforeRotation, 'Rotating creatives changes placement');
      assert.equal((await state()).offers.filter(slot => slot === 'instances').length, 2);
      console.log('Electron: visibility, no fill, offline, Battly+, and session dismissal checked across placements');
    } finally {
      window.destroy();
    }
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
