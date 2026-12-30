const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const timers = require('node:timers/promises');
const { configureDownloadRecovery } = require('../dist/main/minecraft/launch-download-retry');

const root = resolve("fixture's game");
const dll = { path: join(root, 'runtime', 'java', 'bin', 'ucrtbase.dll'), size: 12 };
function denied(file = dll.path) {
  return new Error(
    "Failed to download critical file: ucrtbase.dll - EPERM: operation not permitted, rename '" +
      file +
      ".12.tmp' -> '" +
      file +
      "'",
  );
}

test('a bundled core can retry a blocked rename without repeating completed downloads', async (t) => {
  const delays = [];
  t.mock.method(timers, 'setTimeout', async (ms) => delays.push(ms));
  const batches = [];
  class Queue extends EventEmitter {
    async downloadFileMultiple(files, size) {
      batches.push({ files, size });
      if (batches.length === 1) {
        this.emit('file-start', 'complete.jar');
        this.emit('file-complete', 'complete.jar');
        this.emit('file-start', 'ucrtbase.dll', 'Java');
        this.emit('error', denied());
      }
    }
  }
  const complete = { path: join(root, 'complete.jar'), size: 23 };
  const notices = [];
  configureDownloadRecovery(Queue, undefined, { root, gameDirectory: root }, (e) =>
    notices.push(e),
  );
  const queue = new Queue();
  queue.on('error', assert.fail);
  await queue.downloadFileMultiple([complete, dll], 35);
  assert.deepEqual(batches, [
    { files: [complete, dll], size: 35 },
    { files: [dll], size: 12 },
  ]);
  assert.deepEqual(delays, [1000]);
  assert.deepEqual(notices, [{ type: 'download-retry', reason: 'locked', attempt: 1 }]);
});

test('persistent rename failures stop and spawn, unrelated paths and file opens never retry', async (t) => {
  t.mock.method(timers, 'setTimeout', async () => {});
  for (const [failure, expected] of [
    [denied(), 3],
    [denied(join(root, 'different', 'ucrtbase.dll')), 1],
    [new Error('spawn EPERM'), 1],
    [new Error("EPERM: operation not permitted, open '" + dll.path + "'"), 1],
  ]) {
    let runs = 0;
    class Queue extends EventEmitter {
      async downloadFileMultiple() {
        assert.ok(++runs <= expected);
        throw failure;
      }
    }
    const notices = [];
    configureDownloadRecovery(Queue, undefined, { root, gameDirectory: root }, (e) =>
      notices.push(e),
    );
    const queue = new Queue();
    const errors = [];
    queue.on('error', (error) => errors.push(error));
    await assert.rejects(queue.downloadFileMultiple([dll], 12), (error) => error === failure);
    assert.deepEqual(errors, [failure]);
    assert.equal(runs, expected);
    assert.equal(notices.length, expected - 1);
  }
});

test('a denied replacement already retried by the core helper never restarts the batch', async (t) => {
  t.mock.method(timers, 'setTimeout', async () => {});
  t.mock.method(
    require('../dist/main/minecraft/windows-file-holders'),
    'findWindowsFileHolders',
    async () => [],
  );
  let requests = 0;
  const helpers = {
    async replaceFileWithRetry() {
      throw Object.assign(denied(), { code: 'EPERM' });
    },
  };
  class Queue extends EventEmitter {
    async downloadFileMultiple() {
      requests++;
      await helpers.replaceFileWithRetry(dll.path + '.tmp', dll.path);
    }
  }
  const notices = [];
  configureDownloadRecovery(Queue, helpers, { root, gameDirectory: root }, (e) => notices.push(e));
  await assert.rejects(new Queue().downloadFileMultiple([dll], 12), /EPERM/);
  assert.equal(requests, 1);
  assert.equal(notices.length, 2);
});
