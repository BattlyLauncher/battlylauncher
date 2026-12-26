// Run with Electron from the project root. IPC, the file picker and links are simulated.
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const { readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const out = path.resolve('artifacts/qa/modpack-recovery');
mkdirSync(out, { recursive: true });
app.setPath('userData', path.join(out, 'electron'));
app.disableHardwareAcceleration();

app
  .whenReady()
  .then(async () => {
    const source = readFileSync('src/renderer/index.ts', 'utf8');
    const extract = (start, end) =>
      source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
    const html = readFileSync('src/renderer/index.html', 'utf8').match(
      /<dialog\s+class="modpack-install-modal"[\s\S]*?<\/dialog>/,
    )[0];
    const bundle = buildSync({
      stdin: {
        loader: 'ts',
        resolveDir: path.resolve('src/renderer'),
        contents: `
        import {modpackFailure, showModpackRecovery} from './ui/modpack-recovery';
        import {userErrorMessage} from './ui/user-error';
        import {translateUiText, setUiText} from './i18n/dialog-text';
        import {UiTranslator, setUserText} from './i18n/ui-translator';
        import {modpackInstallPercent} from '../shared/mods/modpack-install-contract';
        import defaultMinecraftIconUrl from './legacy/assets/images/icons/minecraft.png';
        import banner from './assets/instance-banners/vanilla.png';
        import strings from './i18n/locales/es.json';
        import english from './i18n/locales/en.json';
        const translator = new UiTranslator(strings);
        translator.start();
        translator.setStrings(strings);
        window.switchToEnglish = () => translator.setStrings(english);
        const catalogImageUrl = () => '', instanceLoaderBanner = () => banner;
        const launchProgressMessage = (_, value) => value;
        const activeModProject = {id:'curseforge-188',projectType:'modpack',title:'MinePack'};
        ${extract('function installModProject(', 'function modInstallRequest(')}
        ${extract('function setInstallArtwork(', 'async function offerOpenInstalledModpack(')}
        const button = document.createElement('button');
        const install = destinationServerId => installModProject(activeModProject,button,{
          projectId:activeModProject.id,projectType:'modpack',versionId:'678',destinationServerId
        });
        Object.assign(window,{install,importModpackFile,renderModpackInstallProgress,modpackFailure});
      `,
      },
      bundle: true,
      loader: { '.png': 'dataurl' },
      format: 'iife',
      write: false,
    }).outputFiles[0].text;
    const w = new BrowserWindow({
      show: false,
      width: 860,
      height: 620,
      webPreferences: { offscreen: true, backgroundThrottling: false },
    });
    const js = (body) => w.webContents.executeJavaScript(body);
    await w.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent('<!doctype html><body><p data-mod-status hidden></p>' + html),
    );
    await w.webContents.insertCSS(
      ['legacy/assets/js/libs/bulma.css', 'styles/main.css', 'styles/progress-modals.css']
        .map((f) => readFileSync('src/renderer/' + f, 'utf8'))
        .join('\n')
        .replaceAll(
          /\.\.\/assets\/fonts\/(Poppins-\w+\.woff2)/g,
          (_, file) =>
            'data:font/woff2;base64,' + readFileSync('src/renderer/assets/fonts/' + file, 'base64'),
        ),
    );
    await js(
      bundle +
        `
    window.q = selector => document.querySelector(selector);
    window.actions = () => [...q('[data-modpack-recovery]').children].map(b=>b.textContent);
    window.click = n => q('[data-modpack-recovery]').children[n].click();
    window.calls = [];
    window.fail = 'Se agotó el tiempo de espera al descargar «manifest-helper.jar» del modpack de Modrinth. Vuelve a intentarlo.';
    window.battly = {
      importMrpack: async () => {
        calls.push('file');
        if (calls.length > 1) return null;
        const progress = {
          phase:'downloading-files',current:2,total:5,item:'mod.jar',
          message:'Descargando mod.jar',pack:{name:'MinePack'}
        };
        renderModpackInstallProgress(progress);
        renderModpackInstallProgress({...progress,message:'Reintentando mod.jar (2/3)'});
        throw Error(fail);
      },
      openModrinthProject: async (...args) => {calls.push(args)},
      installMod: async request => {calls.push(request.versionId); throw Error(fail)}
    };
    void 0`,
    );
    await js('importModpackFile()');
    assert.equal(
      await js("q('[data-modpack-install-status]').textContent"),
      'No se pudo instalar el ModPack',
    );
    assert.equal(await js("q('[data-modpack-install-item]').textContent === fail"), true);
    assert.equal(await js("q('[data-install-artwork] strong').textContent"), 'MinePack');
    assert.equal(await js("getComputedStyle(q('progress')).display"), 'none');
    assert.match(await js("q('[data-modpack-install-log]').value"), /Descargando mod\.jar/);
    assert.match(await js("q('[data-modpack-install-log]').value"), /Reintentando mod\.jar/);
    assert.deepEqual(await js('actions()'), ['Elegir archivo']);
    assert.deepEqual(await js('calls'), ['file']);
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(path.join(out, 'timeout.png'), (await w.webContents.capturePage()).toPNG());
    await js('click(0)');
    assert.equal(await js("q('dialog').open"), false);
    assert.deepEqual(await js('calls'), ['file', 'file']);
    await js(
      "fail='El autor restringe la descarga desde otros launchers. Abre la página de CurseForge para descargar el archivo.';install()",
    );
    assert.deepEqual(await js('actions()'), ['Abrir en CurseForge', 'Elegir archivo']);
    await js('click(0)');
    assert.deepEqual(await js('calls.at(-1)'), ['curseforge-188', 'modpack']);
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(path.join(out, 'restricted.png'), (await w.webContents.capturePage()).toPNG());
    await js("install('server-1')");
    assert.deepEqual(await js('actions()'), ['Abrir en CurseForge']);
    await js(
      "fail='El archivo no tiene un enlace de descarga directa en CurseForge. Descárgalo desde la página del proyecto.';install()",
    );
    assert.deepEqual(await js('actions()'), ['Abrir en CurseForge', 'Elegir archivo']);
    assert.equal(await js("q('[data-modpack-install-item]').textContent === fail"), true);
    await js("fail='The operation was aborted due to timeout';install()");
    assert.deepEqual(await js('actions()'), ['Reintentar']);
    await js(
      "fail='No se pudo descargar «test.jar» de CurseForge (HTTP 503). Vuelve a intentarlo en unos minutos.';install()",
    );
    assert.deepEqual(await js('actions()'), ['Reintentar']);
    assert.equal(await js("q('[data-modpack-install-item]').textContent === fail"), true);
    await js("fail='Invalid archive';click(0)");
    assert.equal(await js('calls.at(-1)'), '678');
    assert.deepEqual(await js('actions()'), []);
    assert.doesNotMatch(
      await js(
        "modpackFailure('Se interrumpió la conexión al descargar https://example.com/secret').detail",
      ),
      /secret/,
    );
    const en = require('../src/renderer/i18n/locales/en.json').modpackRecovery;
    await js("switchToEnglish();fail='Se agotó el tiempo de espera. Vuelve a intentarlo.';install()");
    assert.equal(await js("q('[data-modpack-install-item]').textContent"), en.timeout);
    assert.deepEqual(await js('actions()'), ['Retry']);
    await js(
      "fail='No se pudo consultar el archivo 34567 del proyecto 8910 en CurseForge (HTTP 503). Vuelve a intentarlo en unos minutos.';install()",
    );
    const lookup = en.lookupHttp.replace('{0}', '34567').replace('{1}', '8910').replace('{2}', '503');
    assert.equal(await js("q('[data-modpack-install-item]').textContent"), lookup);
    const log = await js("q('[data-modpack-install-log]').value");
    assert.ok(log.endsWith(lookup), log);
    await js(
      "fail='Se interrumpió la conexión al descargar «Mis mods.jar» del modpack de Modrinth. Vuelve a intentarlo.';install()",
    );
    assert.equal(
      await js("q('[data-modpack-install-item]').textContent"),
      en.modrinthInterrupted.replace('{0}', 'Mis mods.jar'),
    );
    assert.deepEqual(await js('actions()'), ['Retry']);
    console.log(
      'PASS modpack selector, progress log, translated status, cancellation, safe recovery, server guard and catalog retry.',
    );
    w.destroy();
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
