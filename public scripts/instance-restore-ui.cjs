// Run with Electron after build:local. All profile, game and screenshot writes go to a fresh temp folder.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');

const scratch = mkdtempSync(join(tmpdir(), 'battly-restore-ui-'));
const project = resolve(__dirname, '..');
const userData = join(scratch, 'profile');
app.setPath('userData', userData);
app.disableHardwareAcceleration();

app
  .whenReady()
  .then(async () => {
    const { CrashAnalysisService } = require('../dist/main/minecraft/crash-analysis-service');
    const { configureProtectedData } = require('../dist/main/storage/protected-data');
    const { ModInstaller } = require('../dist/main/mods/mod-installer');
    const { desktopChannels } = require('../dist/shared/desktop-api');
    const { supportedLanguages } = require('../dist/shared/languages');
    session.defaultSession.webRequest.onBeforeRequest(({ url }, done) =>
      done({ cancel: !/^(?:file|data|about):/.test(url) }),
    );
    const root = join(scratch, 'survival');
    const target = join(root, 'mods', 'lighting.jar');
    mkdirSync(join(root, 'mods'), { recursive: true });
    writeFileSync(target, 'previous');
    configureProtectedData(randomBytes(32), () => false);
    const service = () =>
      new CrashAnalysisService(
        { snapshot: async () => ({ runtime: { ramMaxGb: 4 } }) },
        {
          directoryPathInternal: async () => root,
          readInternal: async () => ({ name: 'Survival', version: '1.21' }),
        },
        null,
        { userData, isGameDirectory: () => false },
      );
    const client = {
      projectVersions: async () => [
        {
          id: 'release',
          dependencies: [],
          files: [
            {
              filename: 'lighting.jar',
              primary: true,
              size: 6,
              url: 'https://example.test/lighting.jar',
              sha512: createHash('sha512').update('update').digest('hex'),
            },
          ],
        },
      ],
    };
    await new ModInstaller(client, root, async () => new Response('update')).install(
      {
        projectId: 'lighting',
        projectType: 'mod',
        destinationInstanceId: 'Survival',
        loader: 'fabric',
        gameVersion: '1.21',
      },
      undefined,
      undefined,
      undefined,
      service().modCommit('Survival'),
    );
    const afterRestart = service();
    const log = join(root, 'launch.log');
    writeFileSync(log, 'java.lang.RuntimeException: Lighting failed during game startup');
    const report = await afterRestart.analyze({
      exit: { code: 1, signal: null },
      gameDirectory: root,
      instanceId: 'Survival',
      launchLogPath: log,
      launchStartedAt: Date.now() - 1000,
    });
    assert.ok(report);
    let restores = 0;
    ipcMain.handle(desktopChannels.getCrashRepairHistory, async () => [
      {
        instanceId: 'Other',
        label: 'Unrelated',
        canUndo: false,
        appliedAt: new Date().toISOString(),
      },
      ...(await afterRestart.getRepairHistory()),
    ]);
    ipcMain.handle(desktopChannels.rollbackCrashRepair, async (_, id) => {
      restores++;
      return afterRestart.rollback(id);
    });
    const preload = join(scratch, 'preload.cjs');
    writeFileSync(
      preload,
      `
    const { contextBridge, ipcRenderer } = require('electron');
    contextBridge.exposeInMainWorld('battly', {
      getCrashRepairHistory: () => ipcRenderer.invoke('${desktopChannels.getCrashRepairHistory}'),
      rollbackCrashRepair: (id) => ipcRenderer.invoke('${desktopChannels.rollbackCrashRepair}', id),
    });
  `,
    );
    const renderer = join(project, 'dist/renderer/index.html');
    assert.ok(existsSync(renderer));
    const html = readFileSync(renderer, 'utf8');
    const styles = (html.match(/<link[^>]*rel="stylesheet"[^>]*>/g) ?? [])
      .filter((link) => link.includes('./assets/'))
      .join('');
    const dialog = html.match(/<dialog\b[^>]*data-crash-report-dialog[^>]*>[\s\S]*?<\/dialog>/)[0];
    const page = join(scratch, 'qa.html');
    writeFileSync(
      page,
      `<html lang="es"><head><meta charset="UTF-8"><base href="${pathToFileURL(renderer).href}">${styles}</head><body data-panel="home">${dialog}</body></html>`,
    );
    const win = new BrowserWindow({
      width: 980,
      height: 552,
      show: false,
      useContentSize: true,
      webPreferences: { preload, offscreen: true, backgroundThrottling: false },
    });
    await win.loadFile(page);
    const bundle = require('esbuild').buildSync({
      stdin: {
        loader: 'ts',
        resolveDir: join(project, 'src/renderer'),
        contents: `
        import { openCrashReport } from './ui/crash-report';
        import { UiTranslator } from './i18n/ui-translator';
        import es from './i18n/locales/es.json';
        const dictionary = new UiTranslator(es);
        dictionary.setStrings(es);
        dictionary.start();
        window.setLanguage = (lang, strings) => {
          document.documentElement.lang = lang;
          document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
          dictionary.setStrings(strings);
        };
        window.dialog = document.querySelector('dialog');
        window.show = (report) => openCrashReport(report, {
          instanceId: report.instanceId,
          profile: { name: 'Survival', version: '1.21', loader: 'fabric', loaderVersion: '0.16' },
          start: () => { window.launched = true; },
        }, () => {});
        window.click = (label) => {
          const button = [...dialog.querySelectorAll('button')].find((item) => item.checkVisibility() && item.innerText.trim() === label);
          if (!button) throw Error(label + ' missing in ' + dialog.innerText);
          button.click();
        };
      `,
      },
      loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' },
      bundle: true,
      format: 'iife',
      write: false,
    }).outputFiles[0].text;
    const js = (code) => win.webContents.executeJavaScript(code);
    const click = (label) => js('click(' + JSON.stringify(label) + ')');
    const untilText = async (label) => {
      for (let i = 0; i < 100; i++) {
        if ((await js('dialog.innerText')).includes(label)) return;
        await delay(50);
      }
      throw Error(label + ' missing in ' + (await js('dialog.innerText')));
    };
    const capture = async (name) => {
      await js('document.fonts.ready.then(() => true)');
      await delay(300);
      assert.ok(await js('dialog.scrollWidth === dialog.clientWidth'));
      writeFileSync(join(scratch, name + '.png'), (await win.webContents.capturePage()).toPNG());
    };
    await js(bundle + '; void 0');
    await js('show(' + JSON.stringify(report) + ')');
    await click('Restaurar instancia');
    await untilText('lighting.jar');
    assert.doesNotMatch(await js('dialog.innerText'), /Unrelated/);
    await capture('history');
    await click('Restaurar');
    await untilText('¿Volver al estado anterior?');
    await capture('confirm');
    await click('Cancelar');
    await untilText('lighting.jar');
    assert.equal(restores, 0);
    assert.equal(readFileSync(target, 'utf8'), 'update');
    win.setContentSize(600, 540);
    const languages = [...supportedLanguages.filter((lang) => lang !== 'es'), 'es'];
    for (const language of languages) {
      const pack = readFileSync(
        join(project, 'src/renderer/i18n/locales', language + '.json'),
        'utf8',
      );
      const labels = JSON.parse(pack).crashPanel;
      await js(`setLanguage("${language}", ${pack})`);
      await untilText(labels.restoreInstance);
      await untilText(labels.modUpdate);
      await js('dialog.querySelector(".cr-history .cr-btn").click()');
      await untilText(labels.confirmRestore);
      await untilText(labels.restoreScope);
      assert.ok(await js('dialog.scrollWidth === dialog.clientWidth'));
      if (language === 'ar' || language === 'en') await capture('confirm-' + language);
      await js('dialog.querySelector(".cr-controls button").click()');
      await untilText('lighting.jar');
    }
    assert.equal(restores, 0);
    await click('Restaurar');
    await capture('compact');
    await click('Restaurar');
    await untilText('Battly ha restaurado el estado anterior.');
    assert.equal(restores, 1);
    assert.equal(readFileSync(target, 'utf8'), 'previous');
    await capture('restored');
    await click('Iniciar Minecraft');
    assert.equal(await js('window.launched'), true);
    console.log('Instance restore UI passed', languages.join(', '), scratch);
    app.exit(0);
  })
  .catch((error) => {
    console.error(error, scratch);
    app.exit(1);
  });
