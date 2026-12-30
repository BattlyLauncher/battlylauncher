// Run with Electron after build:local. No network, private logs, or user profiles.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const os = require('node:os');
const { join } = path;
const AdmZip = require('adm-zip');
const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');
const { configureProtectedData } = require('../dist/main/storage/protected-data');
const out = path.resolve('artifacts/qa/crash-v2');
fs.mkdirSync(out, { recursive: true });
app.setPath('userData', path.join(out, 'qa-profile'));
app.disableHardwareAcceleration();
app
  .whenReady()
  .then(async () => {
    const src = `
import {openCrashReport, openCrashHistory} from './ui/crash-report';
import {UiTranslator} from './i18n/ui-translator';
import es from './i18n/locales/es.json';
const dict = new UiTranslator(es);
dict.setStrings(es);
dict.start();
window.setLang = (lang,cat) => {document.documentElement.lang=lang;document.documentElement.dir=lang==='ar'?'rtl':'ltr';dict.setStrings(cat)};
window.actions=[];
window.battly={
  onCrashRepairProgress:fn=>{window.progress=fn;return ()=>window.progress=null},
  applyCrashRepair:async (id,repair)=>{
    actions.push(['apply',id,repair]);
    progress({reportId:id,repairId:repair,phase:'installing',mod:'Sodium'});
    return new Promise(resolve=>window.finish=(ok,saved='saved')=>resolve({ok,message:ok?'Solución aplicada':'No se pudo aplicar la solución de forma segura.',repairId:ok?saved:null}));
  },
  rollbackCrashRepair:async id=>{actions.push(['undo',id]);return {ok:true,message:'Reparación deshecha.',repairId:null}},
  uploadMinecraftLog:async text=>{actions.push(['upload',text]);return 'https://mclo.gs/example'},
  openLaunchLogs:async()=>actions.push(['folder']),
  openDiscord:async()=>actions.push(['discord']),
  saveCrashLog:async id=>{actions.push(['save',id]);return true},
  writeClipboardText:async text=>{actions.push(['copy',text]);return true},
  getCrashRepairHistory:async()=>[
    {label:'Desactivar Sodium',instanceId:null,appliedAt:'2026-12-21T17:05:11.234Z',repairId:'saved',canUndo:true},
    {label:'Asignar 4 GB',instanceId:'Survival',appliedAt:'2026-12-21T16:05:11.234Z',repairId:'old',canUndo:false,undoneAt:'2026-12-21T18:05:11.234Z'}
  ],
};
window.show=(data={})=>openCrashReport({
 id:'qa',issues:[],sources:[{name:'latest.log'}],exitCode:null,instanceId:null,rawLog:'Improperly specified VM option',...data
},{instanceId:null,profile:data.launchRequest ?? {version:'1.21.11',loader:'fabric',loaderVersion:'0.20.1'},start:bypass=>actions.push(['play',bypass])},page=>actions.push(['settings',page]));
window.historyPanel=openCrashHistory;
window.dialog=document.querySelector('dialog');
window.clickLabel=(label)=>{
  const button=Array.from(dialog.querySelectorAll('button')).find(b=>b.innerText.trim()===label && b.checkVisibility());
  if (!button) throw Error('Missing button '+label+' in '+dialog.innerText);
  button.click();
};
`;
    const bundle = require('esbuild').buildSync({
      stdin: { loader: 'ts', resolveDir: path.resolve('src/renderer'), contents: src },
      loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' },
      bundle: true,
      format: 'iife',
      write: false,
    }).outputFiles[0].text;
    const html = fs.readFileSync('dist/renderer/index.html', 'utf8');
    const body = html.match(/<dialog\b[^>]*data-crash-report-dialog[^>]*>[\s\S]*?<\/dialog>/)[0];
    const head = html
      .match(/<link[^>]*rel="stylesheet"[^>]*>/g)
      .filter((x) => x.includes('./assets/'))
      .join('');
    fs.writeFileSync(
      path.join(out, 'ui.html'),
      '<html lang="es"><head><meta charset="UTF-8"><base href="' +
        pathToFileURL(path.resolve('dist/renderer/index.html')).href +
        '">' +
        head +
        '</head><body data-panel="home">' +
        body +
        '</body></html>',
    );
    const w = new BrowserWindow({
      width: 980,
      height: 552,
      show: false,
      useContentSize: true,
      webPreferences: { offscreen: true, backgroundThrottling: false },
    });
    await w.loadFile(path.join(out, 'ui.html'));
    const js = (code) => w.webContents.executeJavaScript(code);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const snap = async (n) => {
      await js('document.fonts.ready.then(()=>true)');
      await wait(260);
      const sizes = await js(
        '({w:dialog.clientWidth,h:dialog.clientHeight,sw:dialog.scrollWidth,sh:dialog.scrollHeight})',
      );
      console.log(n, JSON.stringify(sizes));
      fs.writeFileSync(path.join(out, n + '.png'), (await w.webContents.capturePage()).toPNG());
      assert.equal(sizes.w, sizes.sw, n);
    };
    const click = (label) => js('clickLabel(' + JSON.stringify(label) + ')');
    const show = (report) => js('show(' + JSON.stringify(report) + ')');
    const text = () => js('dialog.innerText');
    const action = () => js('actions.at(-1)');
    await js(bundle + '; void 0');
    const base = {
      id: 'wrong-java',
      title: 'La versión de Java no es compatible',
      description:
        'Este contenido necesita Java 21 o superior. Selecciona esa versión en Ajustes > Java.',
      repairs: [],
      evidence: [],
    };
    const disabled = {
      id: 'sodium',
      kind: 'disable-mod',
      label: 'Desactivar Sodium',
      description:
        'Si el juego sigue esperando, Battly cerrará este intento antes de desactivar Sodium. Podrás deshacer el cambio.',
    };
    const sodium = {
      ...base,
      id: 'sodium-driver',
      driver: { vendor: 'intel', installed: '10.18.10.4252', required: '10.18.10.5161' },
      repairs: [disabled],
      evidence: [{ file: 'latest.log', line: '[Sodium-EarlyDriverScanner/ERROR]' }],
    };
    const report = {
      issues: [sodium],
      rawLog:
        '[Sodium-EarlyDriverScanner/ERROR]\nThe game failed to start because the currently installed Intel Graphics Driver is not compatible.\nInstalled version: 10.18.10.4252\nRequired version: 10.18.10.5161 (or newer)',
    };
    const keys = [
      ...fs.readFileSync('src/renderer/ui/crash-art.ts', 'utf8').matchAll(/case '([^']+)':/g),
    ]
      .map((m) => m[1])
      .filter((x) => x !== 'repaired');
    keys.push('unclassified-exception', 'reported-game-crash', 'unknown');
    for (const id of keys) {
      await show({ issues: [{ ...base, id }] });
      assert.equal(
        await js(
          'dialog.open && dialog.querySelector("[data-crash-scene]").src.length>0 && dialog.scrollWidth===dialog.clientWidth',
        ),
        true,
        id,
      );
    }
    console.log('Layout cases', keys.length);
    await show(report);
    await snap('sodium');
    assert.match(await text(), /Sodium necesita/);
    assert.equal(await js('dialog.scrollHeight===dialog.clientHeight'), true);
    assert.match(await js('dialog.querySelector("a").href'), /^https:\/\/www.intel.la\//);
    assert.equal(await js('dialog.querySelector("[data-crash-scene]").naturalWidth>0'), true);
    await click('Informe técnico');
    assert.equal(await js('dialog.querySelectorAll(".cr-evidence").length'), 1);
    await snap('technical');
    await click('Guardar registro');
    assert.deepEqual(await action(), ['save', 'qa']);
    await click('Copiar');
    assert.equal((await action())[0], 'copy');
    await click('Crear enlace en mclo.gs');
    await click('Cancelar');
    assert.equal(await js('actions.some(a=>a[0]==="upload")'), false);
    await click('Pedir ayuda');
    await click('Abrir Discord');
    assert.deepEqual(await action(), ['discord']);
    await click('Crear enlace en mclo.gs');
    await click('Subir a mclo.gs');
    assert.deepEqual(await action(), ['copy', 'https://mclo.gs/example']);
    assert.equal(await js('actions.filter(a=>a[0]==="upload").length'), 1);
    await click('Volver');
    await click('Volver');
    await click('Desactivar Sodium');
    await snap('confirm');
    assert.equal(await js('actions.some(a=>a[0]==="apply")'), false);
    await click('Desactivar Sodium');
    assert.match(await text(), /Instalando mod/);
    assert.deepEqual(await action(), ['apply', 'qa', 'sodium']);
    await js('finish(true)');
    await snap('done');
    assert.equal(await js('progress'), null);
    await click('Deshacer');
    assert.deepEqual(await action(), ['undo', 'saved']);
    await click('Historial');
    await snap('history');
    assert.equal(await js('dialog.querySelector(".cr-unavailable").clientWidth > 100'), true);
    await click('Deshacer');
    await click('Deshacer');
    assert.deepEqual(await action(), ['undo', 'saved']);
    await click('Volver');
    await show({ issues: [{ ...sodium, repairs: [] }] });
    assert.doesNotMatch(await text(), /Desactivar Sodium/);
    await show({});
    await snap('unknown');
    assert.match(await text(), /Discord/);
    await click('Informe técnico');
    assert.equal(
      (await js('dialog.querySelector("pre").textContent')).trim(),
      'Improperly specified VM option',
    );
    await show({ rawLog: '', clientReady: true });
    assert.match(await text(), /Minecraft se cerró inesperadamente/);
    assert.doesNotMatch(await text(), /mclo.gs|Informe técnico/);
    await show({
      issues: [
        {
          ...base,
          evidence: [
            { file: 'latest.log', line: 'first failure' },
            { file: 'latest.log', line: 'second failure' },
          ],
        },
      ],
      rawLog: 'first failure\n' + 'regular message\n'.repeat(60) + 'second failure',
    });
    await click('Informe técnico');
    assert.equal(await js('dialog.querySelectorAll(".cr-evidence").length'), 2);
    await js('dialog.querySelector(".cr-loghead button").click()');
    assert.ok(await js('dialog.querySelector("pre").scrollTop>100'));
    await show({ issues: [base] });
    await snap('java');
    await click('Ajustes de Java');
    assert.deepEqual(await action(), ['settings', 'java']);
    const duplicates = {
      stage: 'preflight',
      issues: [
        {
          ...base,
          id: 'duplicate-mods',
          title: 'Hay mods repetidos',
          repairs: ['1.0', '2.0'].map((version, i) => ({
            ...disabled,
            id: 'r' + i,
            label: 'Desactivar demo-' + version + '.jar',
            mod: { name: 'Demo Mod', version, gameVersion: '1.21.11' },
          })),
        },
      ],
    };
    await show(duplicates);
    await snap('duplicate');
    assert.equal(await js('dialog.scrollHeight===dialog.clientHeight'), true);
    assert.doesNotMatch(await text(), /Informe técnico|mclo.gs/);
    await click('Iniciar de todos modos');
    assert.deepEqual(await action(), ['play', true]);
    await show({});
    assert.doesNotMatch(await text(), /Revisa los mods|Iniciar de todos modos/);
    const ram = {
      ...base,
      id: 'java-heap',
      title: 'Minecraft se quedó sin memoria Java',
      description:
        'Minecraft usó toda la RAM que tenía asignada. Puedes aumentar el límite de este perfil.',
      repairs: [
        {
          id: 'memory',
          kind: 'adjust-memory',
          label: 'Asignar 4 GB',
          description: 'Aumenta el máximo de RAM dejando un margen de 2 GB para el sistema.',
        },
      ],
    };
    await show({ issues: [ram] });
    await snap('ram');
    await click('Reparar con Battly');
    await js('finish(false)');
    assert.match(await text(), /No se pudo aplicar/);
    await click('Reparar con Battly');
    await js('finish(true)');
    await click('Iniciar Minecraft');
    assert.deepEqual(await action(), ['play', false]);
    const network = {
      ...base,
      id: 'file-replace-denied',
      title: 'Windows no pudo sustituir un archivo',
      description: 'Cierra los programas que tienen abierto el archivo y vuelve a intentarlo.',
      guidance: {
        file: 'fabric-api.jar',
        windows: { holders: ['javaw.exe', '<img src=x onerror=alert()>'] },
      },
    };
    await show({ issues: [network, base] });
    assert.equal(await js('dialog.querySelectorAll("img[src=x]").length'), 0);
    network.guidance.windows.holders = ['javaw.exe', 'OneDrive.exe'];
    await show({ issues: [network, base] });
    await snap('locked');
    assert.equal(await js('dialog.querySelectorAll("img[src=x]").length'), 0);
    await click('Volver a intentarlo');
    assert.deepEqual(await action(), ['play', false]);
    const dependency = {
      id: 'install',
      kind: 'install-mod-dependency',
      label: 'Instalar fabric-api',
      description: 'Buscar la versión compatible en Modrinth.',
    };
    await show({
      issues: [
        {
          ...base,
          id: 'fabric-incompatible-mods',
          mods: [{ id: 'fabric-api', name: 'Fabric API', missing: true }],
          repairs: [disabled, dependency],
        },
      ],
    });
    assert.match(await text(), /Falta este mod/);
    await click('Reparar con Battly');
    await click('Reparar e iniciar');
    assert.deepEqual(await action(), ['apply', 'qa', 'install']);
    await js('finish(true)');
    assert.deepEqual(await action(), ['play', false]);
    await js('historyPanel()');
    assert.match(await text(), /Historial de reparaciones/);
    // Verify an actual local analysis, reversible quarantine and history after a restart.
    // Only the Electron boundary is simulated. The fixture never launches Minecraft.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'battly-report-ui-'));
    try {
      const game = join(tmp, 'game');
      const log = join(game, 'latest.log');
      const folder = join(game, 'mods');
      fs.mkdirSync(folder, { recursive: true });
      configureProtectedData(require('node:crypto').randomBytes(32), () => false);
      const service = () =>
        new CrashAnalysisService(
          { snapshot: async () => ({ runtime: { ramMaxGb: 4 } }) },
          {},
          null,
          { userData: join(tmp, 'private'), isGameDirectory: (p) => p === game },
        );
      const engine = service();
      const analyze = async (text) => {
        fs.writeFileSync(log, text);
        const report = await engine.analyze({
          gameDirectory: game,
          instanceId: null,
          launchLogPath: log,
          launchStartedAt: Date.now() - 1000,
          exit: { code: 1, signal: null },
        });
        assert.ok(report?.issues.length);
        await show(report);
        return report;
      };
      const mod = (id, name, version, file, asset) => {
        const zip = new AdmZip();
        zip.addFile(
          'fabric.mod.json',
          Buffer.from(JSON.stringify({ id, name, version, icon: 'asset.png' })),
        );
        zip.addFile(
          'asset.png',
          fs.readFileSync('src/renderer/legacy/assets/images/icons/' + asset + '.png'),
        );
        zip.writeZip(join(folder, file));
      };
      mod('example', 'Example Mod', '2.1', 'example-2.1.jar', 'fabric');
      mod('companion', 'Companion', '1.0', 'companion-1.0.jar', 'forge');
      const conflict = await analyze(
        "Incompatible mods found!\\nMod 'Example Mod' (example) 2.1 is incompatible with any version of mod 'Companion' (companion), but a matching version is present: 1.0!",
      );
      await snap('mods');
      assert.match(await text(), /Companion/);
      assert.equal(await js('dialog.querySelectorAll(".cr-mod-icon").length'), 2);
      await click('Desactivar');
      await click('Aplicar solución');
      const [op, reportId, repairId] = await action();
      assert.equal(op, 'apply');
      assert.equal(reportId, conflict.id);
      const result = await engine.apply(reportId, repairId);
      assert.equal(result.ok, true);
      await js('finish(true)');
      assert.equal(fs.readdirSync(folder).length, 1);
      const afterRestart = service();
      const history = await afterRestart.getRepairHistory();
      assert.equal(history[0].canUndo, true);
      await js(
        'dialog.close();window.battly.getCrashRepairHistory=async()=>' +
          JSON.stringify(history) +
          '; historyPanel()',
      );
      await click('Deshacer');
      await click('Deshacer');
      const rollback = await action();
      assert.deepEqual(rollback, ['undo', result.repairId]);
      assert.equal((await afterRestart.rollback(rollback[1])).ok, true);
      assert.equal(fs.readdirSync(folder).length, 2);
      const download = await analyze(
        'Error: Failed to download critical file: 62ef4f7c2da1d0ebf50c9462c9bfe7b27e865b0f - Network inactivity timeout after 10000 ms',
      );
      assert.equal(download.issues[0].id, 'download-inactivity');
      await snap('download');
      await analyze(
        'Caused by: java.lang.UnsatisfiedLinkError: Failed to locate library: vulkan-1.dll',
      );
      assert.equal(await js('dialog.querySelectorAll("a").length'), 3);
      await snap('vulkan');
      // The guard must target just the failing injector, even when three mods
      // try to redirect the same call. The other mods remain untouched.
      const forgeMods = [
        {
          id: 'opposing_force',
          name: 'Opposing Force',
          version: '2.0.3',
          file: 'Opposing-Force-1.20.1-2.0.3.jar',
        },
        {
          id: 'godwand',
          name: 'God Wand',
          version: '1.12.0',
          file: 'godwand-forge-1.20.1-1.12.0.jar',
        },
        { id: 'spawn', name: 'Spawn', version: '4.0.8', file: 'spawn-4.0.8-1.20.1.jar' },
      ];
      for (const { id, name, version, file } of forgeMods) {
        const archive = new AdmZip();
        const config = id + '.mixins.json';
        archive.addFile(
          'META-INF/mods.toml',
          Buffer.from(
            '[[mods]]\nmodId="' + id + '"\nversion="' + version + '"\ndisplayName="' + name + '"\n',
          ),
        );
        archive.addFile(
          'META-INF/MANIFEST.MF',
          Buffer.from('Manifest-Version: 1.0\nMixinConfigs: ' + config + '\n\n'),
        );
        archive.addFile(
          config,
          Buffer.from(
            JSON.stringify({
              package: 'qa.' + id,
              mixins: [id === 'godwand' ? 'IceTimeArrowMixin' : 'AbstractArrowMixin'],
            }),
          ),
        );
        archive.writeZip(join(folder, file));
      }
      const forgeLog =
        process.env.BATTLY_QA_MIXIN_LOG || join(__dirname, 'fixtures', 'mixin-arrow-redirect.txt');
      const forgeReport = await analyze(fs.readFileSync(forgeLog, 'utf8'));
      const [mixin] = forgeReport.issues;
      assert.equal(mixin.id, 'mixin-conflict');
      const [fix] = mixin.repairs;
      const showMixin = (props = {}) =>
        show({
          ...forgeReport,
          launchRequest: { version: '1.20.1', loader: 'forge', loaderVersion: '47.4.32' },
          issues: [{ ...mixin, ...props }],
        });
      await showMixin();
      await snap('mixin');
      assert.equal(await js('dialog.querySelectorAll(".cr-mod").length'), 3);
      assert.equal(await js('dialog.querySelectorAll("[data-crash-repair]").length'), 1);
      assert.equal(await js('dialog.scrollHeight === dialog.clientHeight'), true);
      assert.match(
        await js(
          'document.getElementById(dialog.querySelector("[data-crash-repair]").getAttribute("aria-describedby")).innerText',
        ),
        /deshacer el cambio/,
      );
      for (const mod of mixin.mods) assert.ok((await text()).includes(mod.file));
      const actionCount = await js('actions.length');
      await click('Desactivar Opposing Force');
      assert.deepEqual(await action(), ['apply', forgeReport.id, fix.id]);
      assert.equal(await js('actions.length'), actionCount + 1);

      const [, selectedReport, selectedRepair] = await action();
      const applied = await engine.apply(selectedReport, selectedRepair);
      assert.ok(applied.ok && applied.repairId);
      for (const mod of forgeMods)
        assert.equal(fs.existsSync(join(folder, mod.file)), mod.id !== 'opposing_force');
      await js('finish(true,' + JSON.stringify(applied.repairId) + ')');
      await click('Deshacer');
      assert.deepEqual(await action(), ['undo', applied.repairId]);
      assert.ok((await engine.rollback((await action())[1])).ok);
      for (const mod of forgeMods) assert.ok(fs.existsSync(join(folder, mod.file)));
      const [owner, companion, other] = mixin.mods;
      for (const variant of [
        { confidence: 'medium' },
        { mods: [owner, companion] },
        { mods: [owner, companion, { ...other, repairId: fix.id }] },
        { mods: [owner, companion, { ...other, id: 'godwand' }] },
        { mods: [owner, companion, { ...other, file: owner.file }] },
        { repairs: [mixin.repairs[0], disabled] },
        { repairs: [{ ...mixin.repairs[0], requiresFileSelection: true }] },
        { mixinConflict: { ...mixin.mixinConflict, disable: ['godwand'] } },
        { mixinConflict: { ...mixin.mixinConflict, disable: [] }, repairs: [] },
      ]) {
        await showMixin(variant);
        assert.equal(await js('dialog.querySelectorAll("[data-crash-repair]").length'), 0);
        assert.match(await text(), /no sabe con certeza/);
      }
      await snap('mixin-review');
      const { languages } = require('../resources/locales/interface-translations.json');
      for (const lang of [...languages.filter((code) => code !== 'es'), 'es']) {
        const cat = fs.readFileSync('src/renderer/i18n/locales/' + lang + '.json', 'utf8');
        await js('setLang("' + lang + '",' + cat + ')');
        await show(report);
        await snap('sodium-' + lang);
        await showMixin();
        const { crashPanel } = JSON.parse(cat);
        const contents = await text();
        assert.ok(contents.includes(crashPanel.mixinTitle), lang);
        assert.ok(
          contents.includes(crashPanel.mixinFailure.replace('{0}', 'Opposing Force')),
          lang,
        );
        assert.equal(await js('dialog.scrollWidth === dialog.clientWidth'), true, lang);
        if (lang === 'en' || lang === 'ar') await snap('mixin-' + lang);
      }
      w.setContentSize(1280, 720);
      await showMixin();
      await snap('mixin-wide');
      w.setContentSize(600, 540);
      await showMixin();
      await snap('mixin-compact');
      w.setContentSize(980, 552);

      w.setContentSize(1280, 720);
      await show(report);
      await snap('informe');
      await show(conflict);
      await snap('conflicto');
      await show(report);
      await click('Informe técnico');
      await snap('informe-tecnico');
      w.setContentSize(600, 540);
      await show(conflict);
      await snap('mods-compact');
    } finally {
      assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
      assert.ok(path.basename(tmp).startsWith('battly-report-ui-'));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
    console.log('Crash panel passed');
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
