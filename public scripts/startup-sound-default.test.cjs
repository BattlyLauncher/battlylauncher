const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { SettingsStore } = require('../dist/main/settings/settings-store');
const { startupIntroVolume } = require('../dist/main/startup-presentation');
const { normalizeRuntimeSettings } = require('../dist/shared/settings/settings-contract');
const { ThemeService } = require('../dist/main/themes/theme-service');

test('startup sound defaults to enabled and preserves an explicit disabled preference', async () => {
  assert.equal(normalizeRuntimeSettings({}).startupSoundEnabled, true);
  assert.equal(normalizeRuntimeSettings({ startupSoundEnabled: false }).startupSoundEnabled, false);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'battly-startup-sound-'));
  try {
    const file = path.join(directory, 'profile.json');
    await fs.writeFile(file, '{}');
    const store = new SettingsStore(file);
    const snapshot = await store.snapshot();
    assert.equal(snapshot.runtime.startupSoundEnabled, true);
    assert.equal((await store.startupSoundPreference()).volume, 0.8);
    await store.save({ ...snapshot, runtime: { ...snapshot.runtime, startupSoundEnabled: false } });
    const reopened = new SettingsStore(file);
    assert.equal((await reopened.snapshot()).runtime.startupSoundEnabled, false);
    assert.equal((await reopened.startupSoundPreference()).volume, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('Battly Boost mutes the intro without changing the saved sound preference', () => {
  const runtime = normalizeRuntimeSettings({ launchBoostEnabled: true, startupSoundEnabled: true });
  assert.equal(startupIntroVolume(runtime, 0.8), 0);
  assert.equal(runtime.startupSoundEnabled, true);
  assert.equal(startupIntroVolume({ ...runtime, launchBoostEnabled: false }, 0.8), 0.8);
  assert.equal(
    startupIntroVolume({ launchBoostEnabled: false, startupSoundEnabled: false }, 0.8),
    0,
  );
});

test('a free account can select a built-in theme sound and save its volume', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'battly-theme-sound-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(directory, 'profile.json');
  await fs.writeFile(file, '{}');
  const store = new SettingsStore(file);
  let theme = { id: 'my-theme', name: 'Mi tema' };
  let update;
  const service = new ThemeService(
    'https://api.battlylauncher.com/api/themes/',
    store,
    async (url, init) => {
      switch (url.pathname) {
        case '/api/v2/sounds/list':
          return Response.json({ success: true, isPremium: false });
        case '/api/themes/my':
          return Response.json([theme]);
        case '/api/themes/default':
          return Response.json({ id: 'battly-default-theme', name: 'Battly' });
        case '/api/themes/update':
          update = JSON.parse(init.body);
          assert(!Object.hasOwn(update, 'animated'));
          theme = { ...theme, ...update };
          return Response.json({ ok: true });
        default:
          assert.fail(`Unexpected request: ${url.pathname}`);
      }
    },
  );
  const initial = await service.library('fixture');
  assert.equal(initial.themes.find((entry) => entry.isDefault).startupVolume, 0.8);
  const saved = await service.save('fixture', {
    ...theme,
    startupSound: 'start3',
    startupVolume: 0.65,
  });
  assert.equal(update.startupSound, 'start3');
  assert.equal(update.startupVolume, 0.65);
  assert.equal(saved.activeThemeId, theme.id);
  assert.deepEqual(await new SettingsStore(file).startupSoundPreference(), {
    sound: 'start3',
    volume: 0.65,
  });
  await service.save('fixture', {
    ...theme,
    startupSound: 'https://cdn.battlylauncher.com/public/sounds/custom.mp3',
    startupVolume: 0,
  });
  assert.equal(update.startupSound, 'start');
  assert.deepEqual(await new SettingsStore(file).startupSoundPreference(), {
    sound: 'start',
    volume: 0,
  });
});

test('click volume is independent of startup volume and survives reopening the profile', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'battly-click-volume-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(directory, 'profile.json');
  await fs.writeFile(file, '{}');
  const store = new SettingsStore(file);
  const initial = await store.snapshot();
  assert.equal(initial.runtime.clickSoundVolume, 50);
  await store.save({
    ...initial,
    runtime: { ...initial.runtime, clickSounds: true, clickSoundVolume: 73 },
  });
  const reopened = new SettingsStore(file);
  const saved = await reopened.snapshot();
  assert.equal(saved.runtime.clickSounds, true);
  assert.equal(saved.runtime.clickSoundVolume, 73);
  assert.equal((await reopened.startupSoundPreference()).volume, 0.8);
  await reopened.save({ ...saved, runtime: { ...saved.runtime, clickSoundVolume: 0 } });
  assert.equal((await new SettingsStore(file).snapshot()).runtime.clickSoundVolume, 0);
});
