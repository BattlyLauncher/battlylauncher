const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const Zip = require('adm-zip');
const { CurseForgeModpackInstaller } = require('../dist/main/mods/curseforge-modpack-installer');
const { configureConnectivity, connectivityFetch } = require('../dist/main/network/connectivity');

test('CurseForge saves the manifest image and falls back to the packaged icon when unavailable', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'battly-cf-image-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const url = 'https://media.forgecdn.net/avatars/2172/134/639293364488686774.png';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP9sAAAAASUVORK5CYII=', 'base64');
  const zip = new Zip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify({
    manifestType: 'minecraftModpack', manifestVersion: 1, name: 'Pack artwork',
    minecraft: { version: '1.21.1', modLoaders: [{ id: 'fabric-0.18.1', primary: true }] },
    files: [], overrides: 'overrides', image: url,
  })));
  zip.addFile('overrides/modpack-icon.png', png);
  const archive = path.join(root, 'artwork.zip');
  zip.writeZip(archive);
  const remoteIcon = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let available = true;
  const installer = new CurseForgeModpackInstaller(root, { imageFetchImplementation: async (target, options) => {
    assert.equal(target, url);
    assert.equal(options.redirect, 'error');
    return available ? new Response(remoteIcon) : new Response(null, { status: 404 });
  } });
  const fromManifest = await installer.install(archive);
  assert.equal(fromManifest.iconDataUrl, 'data:image/jpeg;base64,' + remoteIcon.toString('base64'));
  assert.deepEqual(await fs.readFile(path.join(root, fromManifest.id, 'icon.png')), remoteIcon);
  available = false;
  const fromZip = await installer.install(archive);
  assert.equal(fromZip.iconDataUrl, 'data:image/png;base64,' + png.toString('base64'));
});

test('a local CurseForge archive larger than the old 512 MiB limit imports without reading the whole ZIP', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'battly-cf-large-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const zip = new Zip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify({
    manifestType: 'minecraftModpack', manifestVersion: 1, name: 'Large CurseForge pack',
    minecraft: { version: '1.21.1', modLoaders: [{ id: 'fabric-0.18.1', primary: true }] },
    files: [], overrides: 'overrides',
  })));
  zip.addFile('overrides/config/example.txt', Buffer.from('large archive fixture'));
  const data = zip.toBuffer();
  const eocd = data.length - 22;
  assert.equal(data.readUInt32LE(eocd), 0x06054b50);
  const directoryOffset = data.readUInt32LE(eocd + 16);
  const largeOffset = 513 * 1024 ** 2;
  data.writeUInt32LE(largeOffset, eocd + 16);
  const archive = path.join(root, 'large.zip');
  const handle = await fs.open(archive, 'wx');
  try {
    await handle.write(data.subarray(0, directoryOffset));
    await handle.write(data.subarray(directoryOffset), 0, data.length - directoryOffset, largeOffset);
  } finally { await handle.close(); }
  const instance = await new CurseForgeModpackInstaller(root).install(archive);
  assert.equal(instance.loader, 'fabric');
  assert.equal(await fs.readFile(path.join(root, instance.id, 'config', 'example.txt'), 'utf8'), 'large archive fixture');
});

test('a catalog timeout keeps the caller deadline and does not mark the next request offline', async () => {
  const firstUrl = 'https://api.battlylauncher.com/mods/catalog/curseforge/mods/123';
  const nextUrl = 'https://api.battlylauncher.com/mods/catalog/modrinth/version/abc';
  const signal = AbortSignal.timeout(12_000);
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  let requests = 0;
  const fetcher = connectivityFetch(async (_url, init) => {
    if (++requests === 1) {
      assert.equal(init.signal, signal);
      throw timeout;
    }
    return Response.json({});
  });
  const options = { headers: { accept: 'application/json' }, signal };

  await assert.rejects(fetcher(firstUrl, options), (error) => error === timeout);
  assert.equal((await fetcher(nextUrl, options)).status, 200);
  assert.equal(requests, 2);

  configureConnectivity(() => false);
  try {
    await assert.rejects(fetcher(nextUrl, options), { message: 'BATTLY_OFFLINE' });
    assert.equal(requests, 2);
  } finally {
    configureConnectivity(() => true);
  }
});

test('CurseForge fallback paths use numeric file ID components without leading zeroes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'battly-cf-cdn-'));
  try {
    for (const [fileID, expected] of [
      [8287097, '8287/97'],
      [1234000, '1234/0'],
      [3456, '3/456'],
    ]) {
      const zip = new Zip();
      zip.addFile(
        'manifest.json',
        Buffer.from(
          JSON.stringify({
            manifestType: 'minecraftModpack',
            name: 'Pack',
            author: 'QA',
            version: '1',
            minecraft: { version: '1.21.1', modLoaders: [] },
            files: [{ projectID: 1, fileID }],
            overrides: 'overrides',
          }),
        ),
      );
      const archive = path.join(root, `${fileID}.zip`);
      zip.writeZip(archive);
      const bytes = Buffer.from('verified mod');
      const digest = crypto.createHash('sha1').update(bytes).digest('hex');
      let downloads = 0;
      const installer = new CurseForgeModpackInstaller(path.join(root, 'instances'), {
        createId: () => `id${fileID}`,
        fetchImplementation: async (url, options) => {
          assert.equal(options.redirect, 'error');
          if (new URL(url).hostname === 'api.battlylauncher.com')
            return Response.json({
              data: {
                id: fileID,
                modId: 1,
                fileName: 'test.jar',
                fileLength: bytes.length,
                hashes: [{ algo: 1, value: digest }],
                downloadUrl: null,
              },
            });
          assert.equal(String(url), `https://mediafilez.forgecdn.net/files/${expected}/test.jar`);
          downloads++;
          return new Response(bytes);
        },
      });
      await installer.install(archive);
      assert.equal(downloads, 1);
      assert.deepEqual(
        await fs.readFile(path.join(root, `instances/id${fileID}/mods/test.jar`)),
        bytes,
      );
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function loadUserErrorMessage() {
  const ts = require('typescript');
  const source = await fs.readFile(
    path.join(__dirname, '../src/renderer/ui/user-error.ts'),
    'utf8',
  );
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  const rendererRequire = require('node:module').createRequire(
    path.join(__dirname, '../dist/renderer/ui/user-error.js'),
  );
  new Function('exports', 'require', code)(exports, rendererRequire);
  return exports.userErrorMessage;
}

test('CurseForge CDN rejection does not blame the Battly account', async () => {
  const userErrorMessage = await loadUserErrorMessage();
  const message = userErrorMessage(
    new Error(
      "Error invoking remote method 'mods:import-mrpack': Error: CurseForge download failed (403): entityculling.jar",
    ),
  );
  assert.match(message, /CurseForge/);
  assert.doesNotMatch(message, /sesión|cuenta/);
});

test('the download dialog keeps actionable installation errors without exposing raw exceptions', async () => {
  const userErrorMessage = await loadUserErrorMessage();
  const describe = (message) =>
    userErrorMessage(new Error("Error invoking remote method 'mods:install': Error: " + message));
  for (const reason of [
    'Cierra Minecraft antes de modificar el contenido de esta instancia',
    'Espera a que termine la otra instalación de mods',
    'Vincula una cuenta de Battly en Ajustes → Cuentas para usar CurseForge con Microsoft.',
  ]) {
    assert.equal(describe(reason), reason);
  }
  for (const code of [400, 403, 404, 502, 503]) {
    assert.equal(describe(`Verified download failed (${code})`), `Descarga fallida (HTTP ${code})`);
  }
  assert.match(describe('Verified download hash mismatch'), /dañada/);
  assert.doesNotMatch(describe('EBUSY: rename C:\\Users\\private\\test.zip'), /private/);
  assert.doesNotMatch(describe('Verified download failed (502) https://example.com/secret'), /secret/);
});
