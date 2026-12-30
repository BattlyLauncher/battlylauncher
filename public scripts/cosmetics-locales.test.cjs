'use strict';

// node --test "public scripts/cosmetics-locales.test.cjs"
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  stdin: {
    resolveDir: path.resolve(__dirname, '../src/renderer/cosmetics/locales'),
    contents: `
      export { supportedLanguages } from '../../../shared/languages';
      export { normalizePetName } from '../../../shared/skins/cosmetics';
      export { cosmeticCopy, cosmeticLanguage } from './copy';
      export { emoteCopy } from './emotes';
      export { walletCopy } from './wallet';
      export { cosmeticName } from './names';
      export { petCopy } from './pets';
    `,
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
});
const source = { exports: {} };
new Function('module', bundle.outputFiles[0].text)(source);
const {
  supportedLanguages,
  normalizePetName,
  cosmeticLanguage,
  cosmeticName,
  cosmeticCopy,
  walletCopy,
  emoteCopy,
  petCopy,
} = source.exports;
const messages = [cosmeticCopy, emoteCopy, walletCopy, petCopy];
const items = [
  'cap crown beanie sprout cat bunny wizard tophat samurai propeller horns halo',
  'shades visor hearts monocle pilot ninja headphones moustache',
  'hiker satchel jetpack quiver blade shield turtle gift tank radio',
  'aurora angel ember bat prism frost raven butterfly dragon bee',
  'orbit stars rain ashes fireflies mist blossom void bubbles embers',
]
  .join(' ')
  .split(' ');
const moves = 'wave clap bow cheer shuffle spin robot heart jumpjack salute'.split(' ');

test('all supported locales cover the 50 cosmetics, 10 emotes and six companion species', () => {
  for (const locale of supportedLanguages) {
    const names = items.map((id) => cosmeticName(id, '', locale));
    assert.ok(
      names.every((name) => name.trim()),
      locale,
    );
    assert.equal(new Set(names).size, 50, locale);
    const emotes = emoteCopy(locale);
    assert.equal(new Set(moves.map((id) => emotes[id])).size, 10, locale);
    assert.ok(emotes.plus.includes(emotes.cheer), locale);
    const pets = petCopy(locale);
    for (const id of ['cat', 'bee', 'owl', 'fox', 'axolotl', 'dragon']) {
      assert.ok(pets[id]?.trim(), locale + ' ' + id);
      assert.equal(normalizePetName(pets[id]), pets[id], locale + ' default pet name ' + id);
      assert.notEqual(cosmeticName(id, '', locale), pets[id], locale + ' ' + id);
    }
    const wallet = walletCopy(locale);
    assert.equal(new Set([wallet.pet, wallet.cosmetic, wallet.emote, wallet.gift]).size, 4);
    assert.equal(cosmeticName('new-model', 'API name', locale), 'API name');
  }
});

test('labels, purchase messages, errors and interpolated values have matching translations', () => {
  const placeholders = (value) => (value.match(/\{\w+\}/g) || []).sort();
  for (const locale of supportedLanguages) {
    for (const copy of messages) {
      const current = copy(locale);
      const reference = copy('en');
      assert.deepEqual(Object.keys(current).sort(), Object.keys(reference).sort(), locale);
      for (const [key, text] of Object.entries(current)) {
        assert.ok(text.trim() && !text.includes('\uFFFD'), locale + ' ' + key);
        assert.deepEqual(placeholders(text), placeholders(reference[key]), locale + ' ' + key);
      }
    }
    assert.deepEqual(placeholders(cosmeticCopy(locale).missing), ['{n}']);
    assert.deepEqual(placeholders(emoteCopy(locale).joinTitle), ['{host}']);
    assert.equal(cosmeticCopy(locale).wallet, 'Battly Coins');
  }
});

test('locale variants select the same language across all dressing room sections', () => {
  const variants = [
    'ar-EG',
    'de_AT',
    'EN-us',
    'es-MX',
    'fr-CA',
    'it-IT',
    'ja-JP',
    'ko_KR',
    'nl-BE',
    'pl-PL',
    ' PT_br ',
    'ru-RU',
    'tr-TR',
    'uk-UA',
    'zh-Hans-CN',
    'zh_CN',
  ];
  for (const variant of variants) {
    const locale = variant.trim().slice(0, 2).toLowerCase();
    assert.equal(cosmeticLanguage(variant), locale);
    for (const copy of messages) assert.equal(copy(variant), copy(locale));
    for (const id of items) {
      assert.equal(cosmeticName(id, '', variant), cosmeticName(id, '', locale), variant + ' ' + id);
    }
  }
  for (const unknown of ['xx', '', 'constructor', '__proto__']) {
    for (const copy of messages) assert.equal(copy(unknown), copy('en'));
    assert.equal(cosmeticName('dragon', '', unknown), 'Dragon wings');
  }
});
