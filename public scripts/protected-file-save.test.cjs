const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { readBoundedRegularFile, writeFileAtomically } = require('../dist/main/files/atomic-file');
const { configureProtectedData, isEncryptedData } = require('../dist/main/storage/protected-data');

test('a brief Windows lock does not lose a protected save', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'battly-protected-save-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const path = join(dir, 'profile.json');
  configureProtectedData(randomBytes(32), (file) => file === path);
  const read = async () => (await readBoundedRegularFile(path, 1024)).toString();
  await writeFileAtomically(path, 'original');
  const rename = fs.rename;
  const failures = ['EPERM', 'EBUSY'];
  const move = t.mock.method(fs, 'rename', async (pending, target) => {
    assert.equal(target, path);
    assert.equal(await read(), 'original');
    assert.ok(isEncryptedData(await fs.readFile(pending)));
    if (failures.length) {
      throw Object.assign(new Error('locked'), { code: failures.shift() });
    }
    return rename(pending, target);
  });
  await writeFileAtomically(path, 'updated');
  assert.equal(move.mock.callCount(), 3);
  assert.equal(await read(), 'updated');
  move.mock.mockImplementation(async () => {
    throw Object.assign(new Error('read only'), { code: 'EROFS' });
  });
  await assert.rejects(writeFileAtomically(path, 'failed'), { code: 'EROFS' });
  assert.equal(move.mock.callCount(), 4);
  assert.equal(await read(), 'updated');
  assert.deepEqual(await fs.readdir(dir), ['profile.json']);
});
