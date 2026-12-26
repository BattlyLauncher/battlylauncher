'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { SettingsStore } = require('../dist/main/settings/settings-store');
const { InstanceStore } = require('../dist/main/minecraft/instance-store');
const { supportInstance, supportInstanceDraft, supportSettings, supportSettingsPatch } = require('../dist/main/social/remote-settings');

async function fixture(t) {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-settings-test-'));
    t.after(() => fs.rm(root, { force: true, recursive: true, maxRetries: 3 }));
    return root;
}

test('support settings and managed Java expose only the fields shown in the panel', async t => {
    const profile = join(await fixture(t), 'profile.json');
    await fs.writeFile(profile, JSON.stringify({
        'java-path': 'C:/private-fixture/javaw.exe',
        'privacy-security-settings': { pinHash: 'private-fixture' },
        googleTokens: { refreshToken: 'private-fixture', accessToken: 'private-fixture' },
        'jvm-args-by-version': { '1.21': 'private-fixture' },
        'startup-sound-enabled': true, launchboost: true,
    }));
    const store = new SettingsStore(profile, () => ({ totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3 }));
    const java = { selectedMajor: 21, runtimes: [
        { major: 21, installed: true, selected: true, version: '21.0.7+6', path: 'C:/private-fixture/javaw.exe' },
        { major: 17, installed: true, selected: false, version: 'C:/private-fixture/java', path: null },
    ] };
    const snapshot = await store.snapshot();
    const visible = supportSettings(snapshot, java, false);
    assert.deepEqual(Object.keys(visible).sort(), ['java', 'memory', 'premium', 'runtime']);
    assert.deepEqual(Object.keys(visible.memory).sort(), ['maximumGb', 'minimumGb', 'totalGb']);
    assert.deepEqual(Object.keys(visible.runtime).sort(),
        ['autoRamEnabled','backupInstances','backupIntervalMinutes','backupSharedWorlds','clickSoundVolume','clickSounds', 'downloadConcurrency', 'hideLauncherOnGameStart', 'launchBoostEnabled', 'minimizeWhilePreparing',
            'ogIntroEnabled','ramMaxGb', 'ramMinGb','showMusicOnGameStart','simpleMode', 'startupSoundEnabled', 'windowFullscreen', 'windowHeight', 'windowWidth']);
    assert.deepEqual(visible.java.runtimes[0], { major: 21, installed: true, selected: true, version: '21.0.7+6' });
    assert.equal(visible.java.runtimes[1].version, null);
    assert.equal(visible.runtime.startupSoundEnabled, true);
    assert.equal(visible.runtime.launchBoostEnabled, false);
    assert.equal(supportSettings(snapshot, java, true).runtime.launchBoostEnabled, true);
    assert.doesNotMatch(JSON.stringify(visible), /private-fixture|googleTokens|privacy|pinHash|jvmArgs|javaPath/);
});

test('support settings reject unknown fields, incorrect types and invalid RAM limits', () => {
    for (const invalid of [
        {}, { runtime: [] }, { runtime: {} }, { runtime: { windowFullscreen: 1 } },
        { runtime: { windowFullscreen: true }, privacy: {} }, { runtime: { jvmArgs: '-Dexample' } },
        { runtime: { javaPath: 'C:/fixture' } }, { runtime: { ramMaxGb: '4' } },
        { runtime: { ramMaxGb: NaN } }, { runtime: { ramMinGb: 0.1 } }, { runtime: { ramMaxGb: 65 } },
    ]) assert.throws(() => supportSettingsPatch(invalid), /remote_settings_invalid|remote_ram_invalid/);
    assert.deepEqual(supportSettingsPatch({ runtime: { ramMaxGb: 4, windowFullscreen: false } }),
        { ramMaxGb: 4, windowFullscreen: false });
});

test('remote patches preserve other profile data and local settings during concurrent updates', async t => {
    const profile = join(await fixture(t), 'profile.json');
    const initial = {
        'privacy-security-settings': { pinSalt: 'local-salt', pinHash: 'local-pin' },
        googleTokens: { refreshToken: 'fixture' }, 'jvm-args-by-version': { private: '-Dfixture' },
        'java-path': 'C:/fixture/javaw.exe', lang: 'es', launchboost: false, 'startup-sound-enabled': false,
        dbStores: {
            ram: { key: { key: 1234, value: { uuid: '1234', ramMin: '1', ramMax: '4', extra: 'preserve' } } },
            screen: { key: { key: 1234, value: { uuid: '1234', screen: { width: '1024', height: '600', fullscreen: false } } } },
            unrelated: { key: { key: 1234, value: { extra: 'local' } } },
        },
    };
    await fs.writeFile(profile, JSON.stringify(initial));
    const store = new SettingsStore(profile, () => ({ totalBytes: 8 * 1024 ** 3, freeBytes: 6 * 1024 ** 3 }));
    const signal = new AbortController().signal;
    const save = (runtime, premium = false) => store.saveSupportRuntime(supportSettingsPatch({ runtime }), premium, signal);
    const read = async () => JSON.parse(await fs.readFile(profile, 'utf8'));
    await assert.rejects(save({ ramMaxGb: 9 }), /remote_ram_invalid/);
    await assert.rejects(save({ ramMinGb: 5 }), /remote_ram_invalid/);
    await assert.rejects(save({ launchBoostEnabled: true, ramMinGb: 2 }), /remote_settings_premium/);
    await assert.rejects(store.saveSupportRuntime({ windowFullscreen: true }, false, AbortSignal.abort()));
    assert.deepEqual(await read(), initial);
    await Promise.all([save({ ramMinGb: 2, ramMaxGb: 6 }), save({ windowFullscreen: true }),
        save({ startupSoundEnabled: true, launchBoostEnabled: true }, true)]);
    const expected = structuredClone(initial);
    Object.assign(expected.dbStores.ram.key.value, { ramMin: '2', ramMax: '6' });
    expected.dbStores.screen.key.value.screen.fullscreen = true;
    expected['startup-sound-enabled'] = true;
    expected.launchboost = true;
    assert.deepEqual(await read(), expected);
    await save({ autoRamEnabled: true });
    await assert.rejects(save({ ramMinGb: 1 }), /remote_ram_automatic/);
    assert.equal((await store.snapshot()).runtime.autoRamEnabled, true);
    await save({ autoRamEnabled: false, ramMaxGb: 5.5 });
    assert.equal((await store.snapshot()).runtime.ramMaxGb, 5.5);
    await save({ windowWidth: 1600, windowHeight: 900, hideLauncherOnGameStart: false, minimizeWhilePreparing: true, downloadConcurrency: 8 });
    const runtime = (await store.snapshot()).runtime;
    assert.deepEqual([runtime.windowWidth, runtime.windowHeight, runtime.hideLauncherOnGameStart, runtime.minimizeWhilePreparing, runtime.downloadConcurrency],
        [1600, 900, false, true, 8]);
    await assert.rejects(async () => save({ downloadConcurrency: 8.5 }), /remote_settings_invalid/);
});

test('instance inventory and edits preserve local Java, RAM and JVM configuration', async t => {
    const root = await fixture(t);
    const instances = new InstanceStore(join(root, 'instances'), join(root, 'archive'));
    const draft = { name: 'Local', version: '1.21.1', loader: null, loaderVersion: null, description: '' };
    const launchProfile = { javaVersion: 'custom-path', javaPath: 'C:/private-fixture/javaw.exe',
        ramMinGb: 1, ramMaxGb: 4, jvmArgs: '-Dprivate-fixture=on' };
    const existing = await instances.create({ ...draft, launchProfile });
    assert.deepEqual(supportInstance(existing), { ...draft, id: existing.id });
    for (const denied of [{ launchProfile }, { iconDataUrl: null }, { javaPath: '' }, { jvmArgs: '' }]) {
        assert.throws(() => supportInstanceDraft({ ...draft, ...denied }), /remote_instance_fields_invalid/);
    }
    await instances.update(existing.id, supportInstanceDraft({ ...draft, name: 'Renamed' }));
    const created = await instances.create(supportInstanceDraft({ ...draft, name: 'New' }));
    const inventory = await instances.list();
    assert.deepEqual(inventory.find(i => i.id === existing.id).launchProfile, launchProfile);
    assert.equal(created.launchProfile, undefined);
    assert.doesNotMatch(JSON.stringify(inventory.map(supportInstance)), /private-fixture|jvmArgs|launchProfile|javaPath/);
});

test('additional remote preferences survive a fresh launcher settings read', async t => {
  const profile = join(await fixture(t), 'profile.json');
  await fs.writeFile(profile, '{}');
  const runtime = { showMusicOnGameStart:true, simpleMode:true, clickSounds:true, clickSoundVolume:27,
    ogIntroEnabled:true, backupSharedWorlds:true, backupInstances:true, backupIntervalMinutes:45 };
  await new SettingsStore(profile).saveSupportRuntime(supportSettingsPatch({runtime}),false,new AbortController().signal);
  const loaded = (await new SettingsStore(profile).snapshot()).runtime;
  for (const [k,v] of Object.entries(runtime)) assert.equal(loaded[k],v,k);
  for (const invalid of [{clickSoundVolume:101},{backupIntervalMinutes:-1},{simpleMode:1}]) {
    assert.throws(()=>supportSettingsPatch({runtime:invalid}),/remote_settings_invalid/);
  }
});
