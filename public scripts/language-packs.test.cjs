const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { buildSync } = require('esbuild');
const manifest = require('../resources/locales/interface-translations.json');
const corrections = require('../resources/locales/reviewed-corrections.json');

const root = path.resolve(__dirname, '..');
const bundle = buildSync({
  stdin: {
    contents: `
      export * from './src/shared/languages';
      export { normalizeInitialLanguage } from './src/shared/onboarding/onboarding-contract';
      export { LanguageService } from './src/renderer/i18n/language-service';
    `,
    resolveDir: root,
  },
  write: false,
  platform: 'node',
  bundle: true,
}).outputFiles[0].text;
const runtime = { exports: {} };
new Function('module', bundle)(runtime);
const { supportedLanguages, languageNames, normalizeInitialLanguage, LanguageService } =
  runtime.exports;

test('onboarding, settings and language packs expose the same 15 languages', () => {
  const expected = 'ar de en es fr it ja ko nl pl pt ru tr uk zh'.split(' ');
  assert.deepEqual([...supportedLanguages].sort(), expected);
  assert.deepEqual([...manifest.languages].sort(), expected);
  assert.deepEqual(Object.keys(languageNames).sort(), expected);
  for (const name of ['dialog-translations', 'game-settings-translations', 'source-translations'])
    assert.deepEqual(require(`../resources/locales/${name}.json`).languages, manifest.languages);
  for (const row of corrections.rows) assert.equal(row.length, expected.length, row[0]);
  for (const code of expected) assert.equal(normalizeInitialLanguage(code), code);
  assert.throws(() => normalizeInitialLanguage('xx'));
  for (const filename of ['index.html', 'legacy/panels/settings.html']) {
    const markup = fs.readFileSync(path.join(root, 'src/renderer', filename), 'utf8');
    const select = markup.match(
      /<select\b[^>]*(?:data-setting="language"|id="language-selector")[^>]*>([\s\S]*?)<\/select>/,
    );
    assert.ok(select, filename);
    const codes = [...select[1].matchAll(/<option\s+value="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(codes.sort(), expected, filename);
  }
});

test('offline startup uses the bundled translation and preserves placeholders in every language', async () => {
  const packs = Object.fromEntries(
    supportedLanguages.map((code) => [code, require(`../src/renderer/i18n/locales/${code}.json`)]),
  );
  const service = new LanguageService({
    storage: null,
    bundledFallback: packs.en,
    bundledLanguages: Object.fromEntries(
      supportedLanguages.map((code) => [code, async () => packs[code]]),
    ),
    fetchImplementation: async () => Response.error(),
  });
  const save = manifest.rows.find((row) => row[0] === 'Guardar');
  for (const [index, code] of manifest.languages.entries()) {
    const strings = await service.load(code);
    assert.equal(strings.version, corrections.revision, code);
    assert.equal(strings.common.save, save[index], code);
    assert.match(strings.settings.confirmChangePath, /%path%/, code);
    assert.ok(strings.crashPanel.restoreInstance, code);
    if (code !== 'en')
      assert.notEqual(strings.crashPanel.restoreScope, packs.en.crashPanel.restoreScope, code);
  }
});
