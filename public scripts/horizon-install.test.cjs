const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { buildSync } = require('esbuild');
const AdmZip = require('adm-zip');

const source = buildSync({
  stdin: {
    contents: `
      export * from './src/main/minecraft/horizon-service';
      export * from './src/main/minecraft/play-version-service';
      export * from './src/shared/minecraft/play-version-contract';
    `,
    resolveDir: join(__dirname, '..'),
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false,
}).outputFiles[0].text;

const version = '26.4.1';
const tag = 'nightly-2026-12-28-abcdef0';
const archive = 'horizon-windows-x64.zip';
const sum = (body, algorithm = 'sha1') => crypto.createHash(algorithm).update(body).digest('hex');
const api = {
  launch_api: '0.1.2',
  minecraft: version,
  java_major: 25,
  options: (
    '--check --output --prepare --complete --progress --server-jar --version-json ' +
    '--client-jar --libraries-dir --assets-dir --java-home --resources --game-dir --home ' +
    '--session-stdin --width --height --fullscreen --quickPlayMultiplayer'
  )
    .split(' ')
    .map((name) => ({ name })),
};

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-horizon-'));
  t.after(() => fs.rm(root, { force: true, recursive: true, maxRetries: 5 }));
  const active = join(root, 'horizon', 'installed', 'win32-x64');
  const files = new Map();
  function file(name, body, host = 'piston-data.mojang.com') {
    const url = 'https://' + host + '/' + name;
    files.set(url, body);
    return { url, sha1: sum(body), size: Buffer.byteLength(body) };
  }
  const manifest = JSON.stringify({
    id: version,
    downloads: { client: file('client', 'client'), server: file('server', 'server') },
    assetIndex: { id: '36', ...file('index', '{"objects":{}}') },
    libraries: [
      {
        downloads: {
          artifact: { path: 'a/b.jar', ...file('lib', 'lib', 'libraries.minecraft.net') },
        },
      },
    ],
  });
  const pinned =
    'https://piston-meta.mojang.com/v1/packages/' + sum(manifest) + '/' + version + '.json';
  files.set(pinned, options.republished ? manifest + '\n' : manifest);
  const lock = { minecraft: { version, java_major: 25, manifest_sha1: sum(manifest) } };
  const zip = new AdmZip();
  const base = archive.slice(0, -4) + '/';
  zip.addFile(base + 'research-lock.json', Buffer.from(JSON.stringify(lock)));
  zip.addFile(base + 'horizon-client.exe', Buffer.from('inert test file'));
  const data = zip.toBuffer();
  const sums = sum(data, 'sha256') + '  ' + archive + '\n';
  const keys = crypto.generateKeyPairSync('ed25519');
  const signature = crypto.sign(
    null,
    Buffer.from('horizon release ' + tag + '\n' + sums),
    keys.privateKey,
  );
  const requests = [],
    events = [],
    cleanups = [],
    prepares = [];
  const controller = new AbortController();
  let timer;
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    AbortController,
    AbortSignal,
    URL,
    Buffer,
    process: { platform: 'win32', arch: 'x64', env: { PROCESSOR_ARCHITECTURE: 'AMD64' } },
    setTimeout(callback, ms) {
      timer = {
        callback,
        ms,
        resets: 0,
        refresh() {
          this.resets++;
        },
      };
      return timer;
    },
    clearTimeout(id) {
      id.cleared = true;
    },
    async fetch(url, { signal }) {
      requests.push(url);
      if (files.has(url)) return new Response(files.get(url));
      if (url.startsWith('https://api.github.com/'))
        return Response.json({
          name: 'Nightly 2026-12-28 · abcdef0',
          assets: [{ name: archive, size: data.length }],
        });
      if (url.endsWith('releases.json')) return Response.json([{ tag_name: 'launcher' }]);
      if (url.endsWith('/SHA256SUMS')) return new Response(sums);
      if (url.endsWith('/SHA256SUMS.v2.sig'))
        return new Response(options.badSignature ? '' : signature.toString('base64'));
      if (url.endsWith('/' + archive)) {
        if (options.transfer) return options.transfer({ data, timer, controller, signal });
        return new Response(data);
      }
      assert.fail('Unexpected network request');
    },
    require(id) {
      if (id === 'node:crypto') return { ...crypto, createPublicKey: () => keys.publicKey };
      if (id === 'node:fs/promises' && options.locked)
        return {
          ...fs,
          async rm(path, config) {
            if (!config.recursive) return fs.rm(path, config);
            cleanups.push(config.maxRetries);
            throw Object.assign(new Error('locked'), { code: 'EBUSY' });
          },
        };
      if (id === 'node:child_process')
        return {
          execFile(_file, args, opts, callback) {
            assert.equal(opts.windowsHide, true);
            if (args[0] === '--check')
              return callback(options.current ? null : new Error('not prepared'));
            assert.equal(args[0], '--launch-api');
            callback(null, { stdout: JSON.stringify({ ...api, ...options.api }) });
          },
          spawn(_file, args) {
            prepares.push(args);
            const child = Object.assign(new EventEmitter(), {
              stdout: new PassThrough(),
              stderr: new PassThrough(),
            });
            setImmediate(() => child.emit('close', 0, null));
            return child;
          },
        };
      return require(id);
    },
  });
  const service = module.exports;
  const run = (requested = version) =>
    service.prepareHorizon(
      root,
      async () => root,
      (event) => events.push(event),
      controller.signal,
      requested,
    );
  return { root, active, service, requests, events, cleanups, prepares, pinned, run };
}

test('fresh install uses the signed 26.4.1 manifest and activates the matching version', async (t) => {
  const f = await fixture(t);
  const folder = await f.run();
  assert.equal(folder, join(f.active, tag));
  assert.equal(await f.service.installedHorizon(f.root), folder);
  assert.equal(await f.service.installedHorizon(f.root, '26.3'), null);
  assert(f.requests.includes(f.pinned));
  assert(f.prepares[0].includes(join(f.root, 'horizon', 'minecraft', '26.4.1.json')));
  assert(f.events.some((event) => event.item === 'Minecraft 26.4.1'));
});

test('a slow archive renews its idle timer on each chunk', async (t) => {
  let archiveTimer;
  const f = await fixture(t, {
    transfer({ data, timer }) {
      archiveTimer = timer;
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(data.subarray(0, 100));
            stream.enqueue(data.subarray(100));
            stream.close();
          },
        }),
      );
    },
  });
  await f.run();
  assert.equal(archiveTimer.ms, 120_000);
  assert.equal(archiveTimer.resets, 2);
  assert.equal(archiveTimer.cleared, true);
});

test('a different manifest for the same game is rejected before preparation', async (t) => {
  const f = await fixture(t, { republished: true });
  await assert.rejects(f.run(), /suma de verificación/);
  assert.equal(f.prepares.length, 0);
  assert.equal(await f.service.installedHorizon(f.root), null);
});

test('a stalled download keeps its error if the mirror lacks a nightly', async (t) => {
  const f = await fixture(t, {
    transfer({ timer }) {
      setImmediate(timer.callback);
      return new Response(new ReadableStream());
    },
  });
  await assert.rejects(f.run(), /sin recibir datos/);
  assert(f.requests.some((url) => url.endsWith('releases.json')));
  assert.deepEqual(await fs.readdir(f.active), []);
});

test('user cancellation never contacts the mirror', async (t) => {
  const f = await fixture(t, {
    transfer({ controller }) {
      controller.abort(new Error('cancelled'));
      return new Response(new ReadableStream());
    },
  });
  await assert.rejects(f.run(), /cancelled/);
  assert(!f.requests.some((url) => url.endsWith('releases.json')));
});

test('a Windows cleanup lock cannot hide an incompatible Java requirement', async (t) => {
  const f = await fixture(t, { api: { java_major: 26 }, locked: true });
  await assert.rejects(f.run(), /otra versión de Minecraft o Java/);
  assert(f.cleanups[0] > 0);
  assert.equal(await f.service.installedHorizon(f.root), null);
});

test('an invalid signature still blocks extraction', async (t) => {
  const f = await fixture(t, { badSignature: true });
  await assert.rejects(f.run(), /firma/);
  assert(!f.events.some((event) => event.phase === 'extract'));
});

test('26.3 installations and history remain available without substituting the latest release', async (t) => {
  const f = await fixture(t, { current: true });
  const request = (version) =>
    f.service.normalizePlayVersionLaunchRequest({ version, loader: 'horizon' });
  assert.equal(request('26.3').version, '26.3');
  assert.equal(request(version).version, version);
  assert.throws(() => request('26.4'), /Invalid play version/);
  await assert.rejects(f.run('26.3'), /instalación anterior/);
  const previous = 'nightly-2026-12-10-abcdef1';
  const folder = join(f.active, previous);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(join(folder, 'horizon-client.exe'), 'inert test file');
  await fs.writeFile(join(f.active, '26.3'), previous);
  assert.equal(await f.run('26.3'), folder);
  assert.deepEqual(f.requests, []);
  await f.run();
  assert.equal(await f.service.installedHorizon(f.root, '26.3'), folder);
  const profile = join(f.root, 'profile.json');
  await fs.writeFile(
    profile,
    JSON.stringify({
      latest3Versions: [
        {
          version: '26.3',
          loader: 'horizon',
          dateOpened: '2026-12-11T00:00:00Z',
          isExtra: 'false',
          customVersion: '',
        },
      ],
    }),
  );
  const versions = new f.service.PlayVersionService(join(f.root, 'versions'), profile);
  const snapshot = await versions.snapshot([]);
  assert.deepEqual(
    Array.from(snapshot.installed, (v) => v.id),
    ['horizon-26.3', 'horizon-26.4.1'],
  );
  assert.equal(snapshot.recent[0].version, '26.3');
});
