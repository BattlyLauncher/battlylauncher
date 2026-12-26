const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const AdmZip = require('adm-zip');
const { CurseForgeModpackInstaller } = require('../dist/main/mods/curseforge-modpack-installer');
const { MrpackInstaller } = require('../dist/main/mods/mrpack-installer');

const bytes = Buffer.from('complete mod file');
const digest = (algorithm) => createHash(algorithm).update(bytes).digest('hex');
const metadata = () =>
  Response.json({
    data: {
      id: 34567,
      modId: 8910,
      fileName: 'example.jar',
      fileLength: bytes.length,
      hashes: [{ algo: 1, value: digest('sha1') }],
      downloadUrl: 'https://mediafilez.forgecdn.net/files/34/567/example.jar',
    },
  });

async function fixture(t, provider, download, lookup = metadata) {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-transfer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const instances = join(root, 'instances');
  const curse = provider === 'CurseForge';
  const archive = join(root, curse ? 'pack.zip' : 'pack.mrpack');
  const zip = new AdmZip();
  const manifest = curse
    ? {
        manifestType: 'minecraftModpack',
        minecraft: { version: '1.20.1', modLoaders: [] },
        files: [{ projectID: 8910, fileID: 34567 }],
      }
    : {
        game: 'minecraft',
        formatVersion: 1,
        dependencies: { minecraft: '1.20.1' },
        files: [
          {
            path: 'mods/example.jar',
            downloads: ['https://cdn.modrinth.com/data/project/versions/id/example.jar'],
            fileSize: bytes.length,
            hashes: { sha512: digest('sha512') },
          },
        ],
      };
  zip.addFile(
    curse ? 'manifest.json' : 'modrinth.index.json',
    Buffer.from(JSON.stringify({ name: 'Test pack', ...manifest })),
  );
  zip.writeZip(archive);
  const installer = curse
    ? new CurseForgeModpackInstaller(instances, {
        fetchImplementation: async (url, init) =>
          new URL(url).hostname === 'api.battlylauncher.com' ? lookup() : download(url, init),
      })
    : new MrpackInstaller(instances, () => 'test', download);
  return { instances, install: (signal) => installer.install(archive, signal) };
}

function reset(message, code) {
  return new TypeError(message, {
    cause: Object.assign(new Error('reset'), { code }),
  });
}

test('CurseForge retries a network TypeError while reading file metadata', async (t) => {
  let requests = 0;
  const pack = await fixture(
    t,
    'CurseForge',
    async () => new Response(bytes),
    () => {
      if (++requests === 1) throw reset('fetch failed', 'ECONNRESET');
      return metadata();
    },
  );
  const { id } = await pack.install();
  assert.equal(requests, 2);
  assert.deepEqual(await fs.readFile(join(pack.instances, id, 'mods/example.jar')), bytes);
});

test('CurseForge identifies a timed-out metadata lookup and discards staging', async (t) => {
  const lookup = t.mock.fn(() => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  const download = t.mock.fn();
  const pack = await fixture(t, 'CurseForge', download, lookup);
  await assert.rejects(pack.install(), (error) => {
    assert.match(error.message, /^Se agotó el tiempo de espera al /);
    assert.match(error.message, /CurseForge/);
    assert.match(error.message, /8910/);
    assert.match(error.message, /34567/);
    return true;
  });
  assert.equal(lookup.mock.callCount(), 3);
  assert.equal(download.mock.callCount(), 0);
  assert.deepEqual(await fs.readdir(pack.instances), []);
});

test('CurseForge retries a busy catalog and downloads the same file', async (t) => {
  const download = t.mock.fn(async () => new Response(bytes));
  download.mock.mockImplementationOnce(async () => new Response('busy', { status: 503 }));
  const pack = await fixture(t, 'CurseForge', download);
  const { id } = await pack.install();
  assert.equal(download.mock.callCount(), 2);
  const [first, retry] = download.mock.calls.map(({ arguments: args }) => String(args[0]));
  assert.equal(retry, first);
  assert.deepEqual(await fs.readFile(join(pack.instances, id, 'mods/example.jar')), bytes);
});

test('a persistently busy catalog reports the file and stops after three attempts', async (t) => {
  const download = t.mock.fn(async () => new Response(null, { status: 503 }));
  const pack = await fixture(t, 'CurseForge', download);
  await assert.rejects(
    pack.install(),
    /No se pudo descargar «example\.jar» de CurseForge \(HTTP 503\)/,
  );
  assert.equal(download.mock.callCount(), 3);
  assert.deepEqual(await fs.readdir(pack.instances), []);
});

test('CurseForge stops on HTTP 403 without retrying or publishing an instance', async (t) => {
  const download = t.mock.fn(async () => new Response('forbidden', { status: 403 }));
  const pack = await fixture(t, 'CurseForge', download);
  await assert.rejects(pack.install(), /403.*example\.jar/);
  assert.equal(download.mock.callCount(), 1);
  assert.deepEqual(await fs.readdir(pack.instances), []);
});

for (const provider of ['CurseForge', 'Modrinth']) {
  test(`${provider} replaces a partial transfer with verified contents on retry`, async (t) => {
    let attempts = 0;
    const pack = await fixture(t, provider, async () => {
      if (++attempts > 1) return new Response(bytes);
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(bytes.subarray(0, 3));
          },
          pull(stream) {
            stream.error(reset('terminated', 'UND_ERR_SOCKET'));
          },
        }),
      );
    });
    const { id } = await pack.install();
    assert.equal(attempts, 2);
    const mods = join(pack.instances, id, 'mods');
    assert.deepEqual(await fs.readdir(mods), ['example.jar']);
    assert.deepEqual(await fs.readFile(join(mods, 'example.jar')), bytes);
  });

  test(`${provider} identifies the stalled file after all attempts fail`, async (t) => {
    const download = t.mock.fn(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    const pack = await fixture(t, provider, download);
    await assert.rejects(pack.install(), (error) => {
      assert.match(error.message, /^Se agotó el tiempo de espera al /);
      assert.match(error.message, /example\.jar/);
      return true;
    });
    assert.equal(download.mock.callCount(), 3);
    assert.deepEqual(await fs.readdir(pack.instances), []);
  });

  test(`${provider} respects cancellation without retrying or publishing an instance`, async (t) => {
    const controller = new AbortController();
    const download = t.mock.fn(async (_url, { signal }) => {
      controller.abort();
      signal.throwIfAborted();
    });
    const pack = await fixture(t, provider, download);
    await assert.rejects(pack.install(controller.signal), { name: 'AbortError' });
    assert.equal(download.mock.callCount(), 1);
    assert.deepEqual(await fs.readdir(pack.instances), []);
  });
}
