const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withTransferDeadline } = require('../dist/main/mods/modpack-transfer');

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  return (ms) => t.mock.timers.tick(ms);
}

for (const seconds of [45, 120]) {
  test(`progress renews the ${seconds}s idle deadline and completion clears it`, async (t) => {
    const tick = clock(t);
    const saved = await withTransferDeadline(
      undefined,
      seconds * 1000,
      async (signal, progress) => {
        for (let part = 0; part < 4; part++) {
          tick((seconds - 1) * 1000);
          assert.equal(signal.aborted, false);
          progress();
        }
        return signal;
      },
    );
    tick(900_000);
    assert.equal(saved.aborted, false);
  });
}

test('a stalled reader surfaces the deadline even when the stream reports AbortError', async (t) => {
  const tick = clock(t);
  await assert.rejects(
    withTransferDeadline(undefined, 45_000, async (signal, progress) => {
      tick(10_000);
      progress();
      tick(44_999);
      assert.equal(signal.aborted, false);
      tick(1);
      assert.equal(signal.aborted, true);
      throw new DOMException('Aborted', 'AbortError');
    }),
    { name: 'TimeoutError' },
  );
});

test('the 15 minute ceiling still applies to a transfer trickling data', async (t) => {
  const tick = clock(t);
  await assert.rejects(
    withTransferDeadline(undefined, 120_000, async (signal, progress) => {
      for (let part = 0; part < 8; part++) {
        tick(100_000);
        progress();
      }
      tick(99_999);
      assert.equal(signal.aborted, false);
      tick(1);
      assert.equal(signal.aborted, true);
    }),
    { name: 'TimeoutError' },
  );
});
