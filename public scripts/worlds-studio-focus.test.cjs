const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');

// Exercise the real WorldsDesktop and NativeSurface without registering OS
// shortcuts or taking focus from a running game.
function fixture(t, native = false) {
  const pid = 123;
  const shortcuts = new Map(),
    commands = [],
    sent = [],
    actions = [],
    shares = [];
  const tracker = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill() {
      this.stdout.end();
    },
  });
  tracker.stdin.on('data', (data) => commands.push(data.toString()));
  let win;
  class Window extends EventEmitter {
    constructor(options) {
      super();
      win = this;
      this.options = options;
      this.focusable = options.focusable;
      this.visible = false;
      this.focused = false;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {},
        send: (...args) => sent.push(args),
        focus: () => actions.push('content-focus'),
        isDestroyed: () => false,
        setFrameRate() {},
        isLoadingMainFrame: () => false,
        getZoomFactor: () => 1,
        invalidate() {},
        stopPainting() {},
        startPainting() {},
      });
    }
    isDestroyed() {
      return false;
    }
    isVisible() {
      return this.visible;
    }
    isFocused() {
      return this.focused;
    }
    setMenu() {}
    setAlwaysOnTop() {}
    setContentSize() {}
    setBounds() {}
    setFocusable(value) {
      this.focusable = value;
    }
    setIgnoreMouseEvents(value) {
      this.ignored = value;
    }
    getNativeWindowHandle() {
      return Buffer.alloc(8);
    }
    loadURL() {
      return Promise.resolve();
    }
    showInactive() {
      this.visible = true;
      actions.push('show');
    }
    hide() {
      this.visible = false;
      actions.push('hide');
    }
    focus() {
      this.focused = true;
      actions.push('focus');
    }
    blur() {
      this.focused = false;
      actions.push('blur');
    }
    destroy() {}
  }
  const electron = {
    BrowserWindow: Window,
    screen: { screenToDipRect: (_, r) => r },
    Notification: class {
      static isSupported() {
        return true;
      }
      constructor() {
        throw new Error('in-game alerts must stay inside the overlay');
      }
    },
    globalShortcut: {
      register(key, fn) {
        if (shortcuts.has(key)) return false;
        shortcuts.set(key, fn);
        return true;
      },
      unregister: (key) => shortcuts.delete(key),
    },
  };
  const filename = resolve('dist/main/social/worlds-desktop.js');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  runInNewContext(readFileSync(filename, 'utf8'), {
    module,
    exports: module.exports,
    Buffer,
    URL,
    console,
    process: { platform: 'win32', pid: 42, env: {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    require(id) {
      if (id === 'electron') return electron;
      if (id === 'node:child_process') return { spawn: () => tracker };
      return localRequire(id);
    },
  });
  const hosting = Promise.withResolvers();
  const desktop = new module.exports.WorldsDesktop(
    () => null,
    process.cwd(),
    resolve('dist'),
    undefined,
    async (version) => {
      shares.push(version);
      await hosting.promise;
    },
    undefined,
    { studio: true },
  );
  t.after(() => {
    hosting.resolve();
    desktop.stop();
    assert.equal(shortcuts.size, 0);
  });
  function frame(focus = 'game') {
    win.focused = focus === 'overlay';
    tracker.stdout.write(
      JSON.stringify({
        visible: focus !== 'other',
        gameFocused: focus === 'game',
        overlayFocused: win.focused,
        x: 0,
        y: 0,
        width: 1280,
        height: 720,
        fullscreen: false,
        exclusiveFullscreen: false,
      }) + '\n',
    );
  }
  function snapshot(state, code = '') {
    desktop.emit({
      type: 'snapshot',
      snapshot: { state, code, invites: [], members: [], participants: [] },
    });
  }
  if (native) desktop.setNativeClient(pid, true);
  desktop.gameStarted(pid, '1.21.1');
  snapshot('idle');
  if (!native) {
    frame();
    win.webContents.emit('did-finish-load');
  }
  return {
    desktop,
    frame,
    shortcuts,
    commands,
    actions,
    sent,
    shares,
    snapshot,
    hosting,
    get win() {
      return win;
    },
    poll: (active) => desktop.pollSurface(pid, { active, strip: true, width: 1280, height: 720 }),
    prompt() {
      desktop.lanOpened();
      t.mock.timers.tick(3500);
    },
    lastPrompt: () => sent.findLast(([channel]) => channel === 'worlds:lan-prompt'),
  };
}

test('LAN acceptance keeps the studio HUD visible without taking Minecraft input', async (t) => {
  const f = fixture(t);
  f.prompt();
  assert.equal(f.lastPrompt()[1], true);
  assert.equal(f.win.visible, true);
  assert.ok(f.shortcuts.has('N'));
  const accept = f.shortcuts.get('Y');
  accept();
  accept(); // A second queued hotkey must not start another room.
  assert.deepEqual(f.shares, ['1.21.1']);
  assert.equal(f.shortcuts.has('Y') || f.shortcuts.has('N'), false);
  assert.deepEqual(f.lastPrompt().slice(1), [false, true]);
  assert.equal(f.win.visible, true, 'Keep the HUD while waiting for the first snapshot');
  f.snapshot('starting');
  f.snapshot('scanning');
  f.hosting.resolve();
  await new Promise(setImmediate);
  f.snapshot('connecting');
  f.snapshot('hosting', 'QA1234');
  f.desktop.setLive(true);
  f.frame();
  assert.ok(f.sent.some(([, event]) => event?.snapshot?.code === 'QA1234'));
  assert.equal(f.win.visible, true);
  assert.equal(f.win.focusable, false);
  assert.equal(f.win.ignored, true);
  assert.deepEqual(f.actions, ['show']);
  assert.ok(!f.commands.includes('open\n'));
});

test('Alt+Tab immediately releases LAN keys but a single lost frame does not flash the HUD', (t) => {
  const f = fixture(t);
  f.prompt();
  f.frame('other');
  assert.equal(f.shortcuts.has('Y') || f.shortcuts.has('N'), false);
  assert.equal(f.win.visible, true);
  f.frame();
  assert.ok(f.shortcuts.has('Y') && f.shortcuts.has('N'));
  assert.deepEqual(f.actions, ['show']);
  f.frame('other');
  f.frame('other');
  assert.equal(f.win.visible, false);
  f.frame();
  assert.deepEqual(f.actions, ['show', 'hide', 'show']);
  f.shortcuts.get('N')();
  assert.deepEqual(f.shares, []);
  assert.equal(f.shortcuts.has('Y') || f.shortcuts.has('N'), false);
});

test('Escape from Ctrl+B resumes the game without hiding and showing the room HUD', (t) => {
  const f = fixture(t);
  f.snapshot('hosting', 'QA1234');
  f.desktop.setLive(true);
  f.shortcuts.get('CommandOrControl+B')();
  f.frame('overlay');
  assert.equal(f.win.focusable, true);
  assert.equal(f.win.ignored, false);
  let prevented = false;
  f.win.webContents.emit(
    'before-input-event',
    {
      preventDefault() {
        prevented = true;
      },
    },
    { type: 'keyDown', key: 'Escape' },
  );
  assert.equal(prevented, false, 'a picker or a dialog in the renderer gets first refusal');
  assert.equal(f.win.ignored, false);
  assert.equal(f.commands.includes('resume\n'), false);
  f.desktop.expand(false); // The renderer reached the last layer.
  assert.equal(f.win.ignored, true);
  assert.equal(f.commands.filter((cmd) => cmd === 'resume\n').length, 1);
  f.frame();
  t.mock.timers.tick(300);
  assert.equal(f.win.focusable, false);
  assert.equal(f.win.visible, true);
  assert.deepEqual(
    f.actions.filter((a) => ['hide', 'show'].includes(a)),
    ['show'],
  );
  f.frame('other');
  f.frame('other');
  assert.equal(f.win.visible, false);
  f.frame();
  assert.equal(f.win.visible, true);
  assert.equal(f.win.focused, false);
  assert.equal(f.win.ignored, true);
});

test('a fast Ctrl+B waits for the previous handoff before reopening and ignores its late blur', (t) => {
  const f = fixture(t);
  f.snapshot('hosting', 'QA1234');
  const toggle = f.shortcuts.get('CommandOrControl+B');
  toggle();
  f.frame('overlay');
  f.desktop.expand(false);
  toggle();
  assert.equal(f.win.ignored, true);
  assert.equal(f.commands.filter((cmd) => cmd === 'open\n').length, 1);
  f.win.focused = false;
  f.win.emit('blur');
  f.frame();
  f.win.emit('blur'); // A stale event delivered after the new focus.
  t.mock.timers.tick(500);
  assert.equal(f.win.focused, true);
  assert.equal(f.win.ignored, false);
  assert.equal(f.win.focusable, true);
  assert.equal(f.commands.filter((cmd) => cmd === 'open\n').length, 2);
  assert.equal(f.actions.includes('hide'), false);
  assert.equal(f.sent.findLast(([c]) => c === 'worlds:overlay-expanded')[1], true);
});

test('a closure while the native renderer loads reaches Worlds without a system popup', async (t) => {
  const f = fixture(t, true);
  const closed = { type: 'closed', code: 'QA1234', message: 'Test' };
  f.desktop.emit(closed);
  await f.poll(true);
  f.win.webContents.emit('did-finish-load');
  const stale = f.sent.filter(([, event]) => event === closed);
  assert.equal(stale.length, 1);
  assert.notEqual(stale[0][0], 'play:event');
});

test('a Windows closure goes to the renderer without launching a system popup', (t) => {
  const f = fixture(t);
  const closed = { type: 'closed', code: 'QA1234', message: 'Test' };
  f.desktop.emit(closed);
  assert.equal(f.sent.filter(([, event]) => event === closed).length, 1);
});

test('Alt+Tab during resume cancels a queued reopen and always leaves a passive HUD', (t) => {
  const f = fixture(t);
  f.snapshot('hosting', 'QA1234');
  const toggle = f.shortcuts.get('CommandOrControl+B');
  for (const reopen of [false, true]) {
    toggle();
    f.frame('overlay');
    f.desktop.expand(false);
    if (reopen) toggle();
    f.frame('other');
    f.frame('other');
    t.mock.timers.tick(500);
    assert.equal(f.win.visible, false);
    f.frame();
    assert.equal(f.win.visible, true);
    assert.equal(f.win.focusable, false);
    assert.equal(f.win.ignored, true);
    assert.equal(f.win.focused, false);
  }
});

test('Ctrl+H and two rapid menu toggles respect the last choice during resume', (t) => {
  const f = fixture(t);
  f.snapshot('hosting', 'QA1234');
  const toggle = f.shortcuts.get('CommandOrControl+B');
  const hide = f.shortcuts.get('CommandOrControl+H');
  toggle();
  f.frame('overlay');
  f.desktop.expand(false);
  toggle();
  toggle();
  f.frame();
  assert.equal(f.win.focusable, false);
  assert.equal(f.commands.filter((cmd) => cmd === 'resume\n').length, 1);
  toggle();
  f.frame('overlay');
  hide();
  hide();
  f.frame();
  assert.equal(f.win.visible, true);
  assert.equal(f.win.ignored, true);
  assert.equal(f.win.focusable, false);
  assert.equal(f.actions.includes('hide'), false);
});

test('native Windows wakes for a LAN offer and only binds Y/N with game focus', async (t) => {
  const f = fixture(t, true);
  f.prompt();
  await f.poll(true);
  assert.ok(f.win?.options.webPreferences.offscreen, 'LAN should wake the game surface');
  f.win.webContents.emit('did-finish-load');
  assert.equal(f.lastPrompt()[1], true);
  f.frame();
  assert.ok(f.shortcuts.has('Y') && f.shortcuts.has('N'));
  f.frame('other');
  assert.equal(f.shortcuts.has('Y') || f.shortcuts.has('N'), false);
  f.frame();
  await f.poll(false);
  assert.equal(f.shortcuts.has('Y') || f.shortcuts.has('N'), false);
  await f.poll(true);
  f.shortcuts.get('Y')();
  assert.deepEqual(f.shares, ['1.21.1']);
  assert.equal(f.shortcuts.has('Y') || f.shortcuts.has('N'), false);
  assert.deepEqual(f.actions, []);
});
