const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { inflateRawSync } = require('node:zlib');
const { NativeSurface } = require('../dist/main/overlay/native-surface');

function nativeSession(t) {
  const changes = [];
  const inputs = [];
  const webContents = Object.assign(new EventEmitter(), {
    focus() {},
    sendInputEvent(event) {
      inputs.push(event);
    },
    setFrameRate() {},
    startPainting() {},
    stopPainting() {},
    invalidate() {},
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    getZoomFactor: () => 1,
  });
  const surface = new NativeSurface(
    { webContents, setContentSize() {} },
    {
      expanded: (value) => changes.push(value),
      visibility: () => true,
      shortcuts: () => ({}),
      shortcut() {},
      sample() {},
    },
  );
  t.after(() => surface.close());
  const viewport = { width: 640, height: 360 };
  let seq = -1;
  const poll = async (events = [], extra = {}) => {
    const data = await surface.poll({ ...viewport, seq, active: true, events, ...extra });
    const flags = data.readUInt32BE(4);
    // OverlayChannel retains the previous texture for a visible header-only response.
    if (!(flags & 2)) seq = -1;
    else if (data.length > 32) seq = data.readUInt32BE(8);
    return { flags, data };
  };
  const paint = (value) => {
    const pixels = Buffer.alloc(viewport.width * viewport.height * 4, value);
    webContents.emit('paint', {}, viewport, {
      getSize: () => viewport,
      isEmpty: () => false,
      toBitmap: () => pixels,
    });
    return pixels;
  };
  return { changes, inputs, paint, poll, surface };
}

for (const close of [{ type: 'close' }, { type: 'key', key: 'Escape' }]) {
  test(`native ${close.key || close.type} never presents the previous menu as the compact HUD`, async (t) => {
    const { changes, inputs, paint, poll, surface } = nativeSession(t);
    await poll([{ type: 'open' }]);
    paint(70);
    assert.ok((await poll()).data.length > 32);
    if (close.type === 'key') {
      const dialog = await poll([close]);
      assert.equal(dialog.flags, 3, 'renderer may consume Escape without closing the overlay');
      assert.deepEqual(
        inputs.map((e) => [e.type, e.keyCode]),
        [
          ['keyDown', 'Escape'],
          ['keyUp', 'Escape'],
        ],
      );
      surface.setOpen(false); // The renderer reached the last layer.
    }
    const pending = await poll(close.type === 'close' ? [close] : []);
    assert.equal(pending.flags, 4, 'drop old pixels but keep polling for the HUD');
    assert.equal(pending.data.length, 32);
    assert.equal((await poll()).flags, 4);
    const pixels = paint(21);
    const compact = await poll();
    assert.equal(compact.flags, 2);
    assert.deepEqual(inflateRawSync(compact.data.subarray(32)), pixels);
    assert.equal((await poll()).flags, 2, 'unchanged HUD should remain visible');
    assert.deepEqual(changes, [true, false]);
  });
}

test('a late compressed frame cannot restore the menu after closing or changing focus', async (t) => {
  const { paint, poll, surface } = nativeSession(t);
  await poll([{ type: 'open' }]);
  paint(70);
  await poll();
  paint(90);
  const inFlight = poll();
  surface.setOpen(false);
  paint(12);
  const cancelled = await inFlight;
  assert.equal(cancelled.flags, 4);
  assert.equal(cancelled.data.length, 32);
  assert.equal((await poll()).flags, 2);
  assert.equal((await poll([], { active: false })).flags, 0);
  const back = await poll([{ type: 'open' }], { resetInput: true });
  assert.equal(back.flags & 1, 1);
  assert.equal(back.flags & 2, 0);
  const pixels = paint(88);
  const restored = await poll();
  assert.equal(restored.flags, 3);
  assert.deepEqual(inflateRawSync(restored.data.subarray(32)), pixels);
});

test('destroying a surface mid-paint cannot leave the game in overlay input mode', async (t) => {
  const { paint, poll, surface } = nativeSession(t);
  await poll([{ type: 'open' }]);
  paint(70);
  const inFlight = poll();
  surface.close();
  const final = await inFlight;
  assert.equal(final.flags, 0);
  assert.equal(final.data.length, 32);
  assert.equal(surface.open, false);
});
