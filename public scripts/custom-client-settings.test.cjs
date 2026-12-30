const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  prepareLegacyGameOptionsBeforeSpawn: prepare,
} = require('../dist/main/minecraft/legacy-game-options');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'battly-client-settings-'));
  const gameDirectory = path.join(root, 'client-profiles', 'cmpack_1.8.8');
  const options = { root, gameDirectory, version: { id: '1.8.8', customId: 'cmpack_1.8.8' } };
  return {
    root,
    gameDirectory,
    options,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

test('CM-Pack inherits shared Minecraft settings and keeps subsequent changes across launches', () => {
  const f = fixture();
  try {
    const shared = 'lang:es_ES\nrenderDistance:10\nkey_key.forward:17\nsoundCategory_master:0.35\n';
    fs.writeFileSync(path.join(f.root, 'options.txt'), shared);
    fs.writeFileSync(path.join(f.root, 'optionsof.txt'), 'ofFastRender:true\n');
    fs.writeFileSync(path.join(f.root, 'optionsshaders.txt'), 'shaderPack=test.zip\n');
    prepare(f.options, () => {});
    assert.equal(fs.readFileSync(path.join(f.gameDirectory, 'options.txt'), 'utf8'), shared);
    assert.equal(
      fs.readFileSync(path.join(f.gameDirectory, 'optionsof.txt'), 'utf8'),
      'ofFastRender:true\n',
    );
    assert.equal(
      fs.readFileSync(path.join(f.gameDirectory, 'optionsshaders.txt'), 'utf8'),
      'shaderPack=test.zip\n',
    );
    const changed = shared.replace('10', '6');
    fs.writeFileSync(path.join(f.gameDirectory, 'options.txt'), changed);
    fs.writeFileSync(path.join(f.root, 'options.txt'), 'lang:en_US\n');
    prepare(f.options, () => {});
    assert.equal(fs.readFileSync(path.join(f.gameDirectory, 'options.txt'), 'utf8'), changed);
    assert.equal(fs.readFileSync(path.join(f.root, 'options.txt'), 'utf8'), 'lang:en_US\n');
  } finally {
    f.cleanup();
  }
});

test('an onboarding-only options file does not hide the saved gameplay settings', () => {
  const f = fixture();
  try {
    fs.mkdirSync(f.gameDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(f.root, 'options.txt'),
      'lang:es_ES\nrenderDistance:8\nonboardAccessibility:true\n',
    );
    fs.writeFileSync(path.join(f.gameDirectory, 'options.txt'), 'onboardAccessibility:false\n');
    prepare(f.options, () => {});
    const actual = fs.readFileSync(path.join(f.gameDirectory, 'options.txt'), 'utf8');
    assert.match(actual, /lang:es_ES/);
    assert.match(actual, /renderDistance:8/);
    assert.match(actual, /onboardAccessibility:false/);
    assert.doesNotMatch(actual, /onboardAccessibility:true/);
  } finally {
    f.cleanup();
  }
});

test('existing client settings, install-only requests and ordinary instances are preserved', () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'options.txt'), 'lang:es_ES\n');
    prepare({ ...f.options, installOnly: true }, () => {});
    assert(!fs.existsSync(f.gameDirectory));
    prepare({ ...f.options, version: { id: '1.8.8' } }, () => {});
    assert(!fs.existsSync(f.gameDirectory));
    fs.mkdirSync(f.gameDirectory, { recursive: true });
    fs.writeFileSync(path.join(f.gameDirectory, 'options.txt'), 'lang:en_US\nrenderDistance:4\n');
    prepare(f.options, () => {});
    assert.equal(
      fs.readFileSync(path.join(f.gameDirectory, 'options.txt'), 'utf8'),
      'lang:en_US\nrenderDistance:4\n',
    );
  } finally {
    f.cleanup();
  }
});

test('profile junctions cannot redirect the migration', () => {
  const f = fixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'battly-outside-settings-'));
  try {
    fs.writeFileSync(path.join(f.root, 'options.txt'), 'lang:es_ES\n');
    fs.mkdirSync(path.dirname(f.gameDirectory), { recursive: true });
    fs.symlinkSync(outside, f.gameDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    prepare(f.options, () => {});
    assert(!fs.existsSync(path.join(outside, 'options.txt')));
  } finally {
    fs.unlinkSync(f.gameDirectory);
    f.cleanup();
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const fullscreenCrash = [
  "[00:00:00] [Client thread/ERROR]: Couldn't toggle fullscreen",
  'org.lwjgl.LWJGLException: Failed to set display mode (-2).',
  '\tat org.lwjgl.opengl.WindowsDisplay.nSwitchDisplayMode(Native Method)',
  '\tat ave.am(SourceFile:486) [1.8.9.jar:?]',
  '\tat net.minecraft.client.main.Main.main(SourceFile:124) [1.8.9.jar:?]',
  '[00:00:01] [Client thread/FATAL]: Unreported exception thrown!',
  'java.lang.RuntimeException: No OpenGL context found in the current thread.',
].join('\r\n');

function fullscreenFixture(t) {
  const { root, gameDirectory, cleanup } = fixture();
  t.after(cleanup);
  fs.mkdirSync(path.join(gameDirectory, 'logs'), { recursive: true });
  const options = { root, gameDirectory, version: { id: '1.8.9' }, window: { fullscreen: false } };
  const file = path.join(gameDirectory, 'options.txt');
  const log = path.join(gameDirectory, 'logs', 'latest.log');
  const original = 'lang:es_ES\r\nfullscreen:true\r\nkey_key.fullscreen:87\r\nrenderDistance:10';
  fs.writeFileSync(file, original);
  fs.writeFileSync(log, fullscreenCrash);
  const events = [];
  const run = (changes = {}, args = []) =>
    prepare({ ...options, ...changes }, (e) => events.push(e), [
      '--gameDir',
      gameDirectory,
      ...args,
    ]);
  return { root, run, file, log, original, events };
}

test('1.8.9 recovers windowed launch after a failed fullscreen switch in the actual game folder', (t) => {
  const { root, run, file, original, events } = fullscreenFixture(t);
  fs.writeFileSync(path.join(root, 'options.txt'), original);
  run({ gameDirectory: root });
  run();
  assert.equal(
    fs.readFileSync(file, 'utf8'),
    original.replace('fullscreen:true', 'fullscreen:false'),
  );
  assert.equal(fs.readFileSync(file + '.battly-before-fullscreen.bak', 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(root, 'options.txt'), 'utf8'), original);
  assert.equal(events.length, 1);
  assert.match(events[0].message, /1\.8\.9/);
});

test('fullscreen preferences survive other crashes, deliberate settings and later edits', (t) => {
  const { run, file, log, original, events } = fullscreenFixture(t);
  run({ installOnly: true });
  run({ version: { id: '1.21.1' } });
  run({ core: { loader: { enabled: true } } });
  run({ window: { fullscreen: true } });
  run({ gameArguments: ['--fullscreen'] });
  run({}, ['--fullscreen']);
  for (const other of [
    fullscreenCrash.replace('1.8.9.jar', '1.7.10.jar'),
    fullscreenCrash.replace('ave.am(SourceFile:486)', 'ave.s(SourceFile:1225)'),
    fullscreenCrash.replace('No OpenGL context', 'Different error'),
    fullscreenCrash.replace('Failed to set display mode', 'Different error'),
    fullscreenCrash.replace("Couldn't toggle fullscreen", 'Different error'),
  ]) {
    fs.writeFileSync(log, other);
    run();
  }
  fs.writeFileSync(log, fullscreenCrash);
  fs.utimesSync(log, 1, 1);
  run();
  fs.unlinkSync(log);
  run();
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.existsSync(file + '.battly-before-fullscreen.bak'), false);
  assert.deepEqual(events, []);
});

test('a previous fullscreen backup is never replaced, even after another failed start', (t) => {
  const { run, file, original, events } = fullscreenFixture(t);
  const backup = file + '.battly-before-fullscreen.bak';
  fs.writeFileSync(backup, 'fullscreen:true\nrenderDistance:8\n');
  run();
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.readFileSync(backup, 'utf8'), 'fullscreen:true\nrenderDistance:8\n');
  assert.deepEqual(
    fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.pending')),
    [],
  );
  assert.deepEqual(events, []);
});
