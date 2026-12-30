const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const AdmZip = require('adm-zip');
const { BypackService } = require('../dist/main/minecraft/bypack-service');

const bytes = Buffer.from('mock mod');
const url = 'https://edge.forgecdn.net/files/1000/001/example.jar';

async function fixture(t, fetchImplementation) {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-bypack-transfer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const instances = join(root, 'instances');
  const path = join(root, 'test.bypack');
  const zip = new AdmZip();
  const file = {
    path: 'mods/example.jar',
    size: bytes.length,
    sha512: createHash('sha512').update(bytes).digest('hex'),
    remote: { provider: 'curseforge', projectId: '1', versionId: '1000001', url },
  };
  zip.addFile(
    'bypack.json',
    Buffer.from(
      JSON.stringify({
        format: 'battly-bypack',
        version: 1,
        instance: {
          name: 'Example',
          version: '1.12.2',
          loader: 'forge',
          loaderVersion: '14.23.5.2860',
        },
        directories: ['mods'],
        files: [file],
      }),
    ),
  );
  zip.writeZip(path);
  const service = new BypackService({}, instances, { fetchImplementation });
  return { instances, install: () => service.install(path) };
}

for (const mode of ['progress', 'idle', 'ceiling']) {
  test('bypack remote transfer: ' + mode, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    t.mock.method(performance, 'now', () => Date.now());
    // Node's native AbortSignal.timeout otherwise uses real time under mock timers.
    t.mock.method(AbortSignal, 'timeout', (ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
    const attempts = [];
    const { instances, install } = await fixture(t, async (_, { signal }) => {
      attempts.push(signal);
      let index = 0;
      return new Response(
        new ReadableStream(
          {
            pull(controller) {
              const ms =
                mode === 'idle' && index === 1 ? 120_000 : mode === 'ceiling' ? 100_000 : 60_000;
              t.mock.timers.tick(ms);
              signal.throwIfAborted();
              if (index === bytes.length) controller.close();
              else controller.enqueue(bytes.subarray(index, ++index));
            },
          },
          { highWaterMark: 0 },
        ),
      );
    });
    if (mode === 'progress') {
      const result = await install();
      assert.equal(attempts.length, 1);
      assert.deepEqual(await fs.readFile(join(instances, result.id, 'mods/example.jar')), bytes);
      t.mock.timers.tick(900_000);
      assert.equal(attempts[0].aborted, false);
    } else {
      await assert.rejects(install(), (e) => e.cause?.name === 'TimeoutError');
      assert.equal(attempts.length, 3);
      assert.equal(Date.now(), 3 * (mode === 'idle' ? 180_000 : 900_000));
      assert.deepEqual(await fs.readdir(instances), []);
    }
  });
}

test('bypack rejects wrong hashes, oversized responses and redirects to another provider', async (t) => {
  for (const [response, reason] of [
    [() => new Response(Buffer.alloc(bytes.length)), /hash mismatch/],
    [() => new Response(Buffer.alloc(bytes.length + 1)), /size mismatch/],
    [() => Response.redirect('https://cdn.modrinth.com/other.jar'), /proveedor permitido/],
  ]) {
    const requests = [];
    const { instances, install } = await fixture(t, async (input) => {
      requests.push(String(input));
      return response();
    });
    await assert.rejects(install(), (e) => reason.test(e.cause?.message));
    assert.deepEqual(requests, [url, url, url]);
    assert.deepEqual(await fs.readdir(instances), []);
  }
});
