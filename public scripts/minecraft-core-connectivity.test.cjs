'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const AdmZip = require('adm-zip');
const { MinecraftCoreInstaller } = require('../dist/main/minecraft/minecraft-core-installer');
const { configureConnectivity } = require('../dist/main/network/connectivity');

test('a missing core gets real download retries even when the probe says offline', async t => {
    const root = await mkdtemp(join(tmpdir(), 'battly-core-network-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    configureConnectivity(() => false);
    t.after(() => configureConnectivity(() => true));

    const zip = new AdmZip();
    zip.addFile('package.json', Buffer.from(JSON.stringify({ main: 'index.js' })));
    zip.addFile('index.js', Buffer.from('module.exports = {};'));
    const archive = zip.toBuffer();
    let requests = 0;
    const server = createServer((req, res) => {
        requests++;
        if (requests === 1) {
            res.writeHead(503).end();
            return;
        }
        assert.equal(req.headers.cookie, undefined);
        res.writeHead(200).end(archive);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const libraryPath = join(root, 'core');
    const installer = new MinecraftCoreInstaller({ libraryPath, retryDelayMs: 0 });
    const descriptor = {
        version: 'test-core',
        sha256: createHash('sha256').update(archive).digest('hex'),
        url: `http://127.0.0.1:${server.address().port}/core.zip`,
    };

    await installer.ensureInstalled(descriptor, { offlineFallback: true });
    assert.equal(requests, 2);
    assert.equal(await readFile(join(libraryPath, 'index.js'), 'utf8'), 'module.exports = {};');

    await installer.ensureInstalled({ ...descriptor, version: 'test-core-next' }, { offlineFallback: true });
    assert.equal(requests, 2);
});
