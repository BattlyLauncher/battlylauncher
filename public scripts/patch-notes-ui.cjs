'use strict';
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { supportedLanguages } = require('../dist/shared/languages');
const release = require('../src/renderer/ui/patch-notes.json');
const { battlyUpdate, version } = require('../package.json');

app.disableHardwareAcceleration();
app
  .whenReady()
  .then(async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'battly-notes-'));
    const renderer = path.resolve('dist/renderer/index.html');
    const styles = fs
      .readFileSync(renderer, 'utf8')
      .match(/<link[^>]*rel="stylesheet"[^>]*>/g)
      .filter((link) => link.includes('./assets/'))
      .join('');
    const page = path.join(temp, 'notes.html');
    fs.writeFileSync(
      page,
      `<html><head><meta charset="utf-8"><base href="${pathToFileURL(renderer).href}">${styles}</head><body data-panel="home"></body></html>`,
    );
    const win = new BrowserWindow({
      width: 980,
      height: 552,
      useContentSize: true,
      show: false,
      webPreferences: { offscreen: true, backgroundThrottling: false },
    });
    await win.loadFile(page);
    const script = buildSync({
      stdin: {
        loader: 'ts',
        resolveDir: path.resolve('src/renderer'),
        contents: `
        import { showPatchNotes } from './ui/patch-notes';
        import { UiTranslator } from './i18n/ui-translator';
        import es from './i18n/locales/es.json';
        const dictionary = new UiTranslator(es);
        dictionary.setStrings(es);
        dictionary.start();
        window.battly = { setPrivatePreference: async () => {} };
        window.openNotes = (language, strings, patch) => {
          document.documentElement.lang = language;
          document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
          dictionary.setStrings(strings);
          showPatchNotes(patch);
        };
        window.reopen = showPatchNotes;
      `,
      },
      loader: { '.css': 'empty', '.png': 'dataurl' },
      write: false,
      format: 'iife',
      bundle: true,
    }).outputFiles[0].text;
    const js = (code) => win.webContents.executeJavaScript(code);
    await js(script + ';void 0');
    assert.equal(release.version, battlyUpdate.type === 'full' ? version : battlyUpdate.patchVersion);
    assert.equal(battlyUpdate.notes, release.notes.es);
    assert.deepEqual(Object.keys(release.notes).sort(), [...supportedLanguages].sort());
    for (const language of supportedLanguages) {
      const pack = require('../src/renderer/i18n/locales/' + language + '.json');
      const patch = JSON.stringify({
        key: language,
        version: release.version,
        notes: release.notes.es,
      });
      const translation = release.notes[language];
      const lines = translation.split('\n').map((line) => line.replace(/^- /, ''));
      assert.equal(lines.length, release.notes.es.split('\n').length);
      if (language !== 'es') assert.notEqual(translation, release.notes.es);
      await js(`openNotes("${language}",${JSON.stringify(pack)},${patch})`);
      await js('document.fonts.ready.then(() => true)');
      const content = await js(`(() => {
      const dialog = document.querySelector('.patch-notes[open]');
      const body = dialog.querySelector('.patch-notes__body');
      const done = dialog.querySelector('.patch-notes__continue').getBoundingClientRect();
      return {
        readable: body.scrollWidth <= body.clientWidth + 1 && done.bottom <= innerHeight && done.height > 0,
        lines: [...body.querySelectorAll('li')].map((li) => li.textContent),
      };
    })()`);
      assert.equal(content.readable, true, language);
      assert.deepEqual(content.lines, lines, language);
      if (language === 'es' || language === 'ar') {
        await new Promise((resolve) => setTimeout(resolve, 220));
        fs.writeFileSync(
          path.join(temp, language + '.png'),
          (await win.webContents.capturePage()).toPNG(),
        );
      }
      await js(
        `document.querySelector('.patch-notes[open] .patch-notes__continue').click();reopen(${patch})`,
      );
      assert.equal(await js("!!document.querySelector('.patch-notes[open]')"), false);
    }
    await js(`reopen({version:"${release.version}",key:'custom',notes:'- Custom text'})`);
    assert.equal(
      await js("document.querySelector('.patch-notes[open] li').textContent"),
      'Custom text',
    );
    console.log('Patch notes passed:', supportedLanguages.length, temp);
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
