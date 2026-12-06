'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { gzipSync } = require('node:zlib');
const { RemoteFiles } = require('../dist/main/social/remote-files');
const { StructuredLogger } = require('../dist/main/diagnostics/structured-logger');
const { configureProtectedData, encodePrivateData } = require('../dist/main/storage/protected-data');

test('moving an installed pack refuses to overwrite a file and respects the session', async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-move-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(join(root, 'mods'));
    await fs.mkdir(join(root, 'instances/demo/mods'), { recursive: true });
    await fs.mkdir(join(root, 'resourcepacks'));
    await fs.writeFile(join(root, 'mods/example.jar'), 'fixture');
    await fs.writeFile(join(root, 'mods/taken.jar'), 'keep');
    const remote = new RemoteFiles(root);
    const signal = new AbortController().signal;
    await assert.rejects(remote.move('mods/example.jar', 'mods/taken.jar', signal), /remote_restore_conflict/);
    await assert.rejects(remote.move('mods/example.jar', 'resourcepacks/example.zip', signal), /remote_move_unsupported/);
    await assert.rejects(remote.move('mods/example.jar', 'mods/new.jar', AbortSignal.abort()));
    await remote.move('mods/example.jar', 'instances/demo/mods/renamed.jar', signal);
    assert.equal(await fs.readFile(join(root, 'instances/demo/mods/renamed.jar'), 'utf8'), 'fixture');
    assert.equal(await fs.readFile(join(root, 'mods/taken.jar'), 'utf8'), 'keep');
    await assert.rejects(fs.stat(join(root, 'mods/example.jar')), { code: 'ENOENT' });
});

test('remote explorer browses extra content but hides credentials and keeps writes within existing content roots', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-files-'));
    try {
        await fs.mkdir(join(root, 'servers'));
        await fs.mkdir(join(root, 'config'));
        await fs.writeFile(join(root, 'accounts.json'), '{"token":"fixture"}');
        await fs.writeFile(join(root, 'servers', 'README.txt'), 'Server notes');
        await fs.writeFile(join(root, 'servers', 'secret.json'), 'Hidden');
        await fs.writeFile(join(root, 'config', 'launcher.properties'), 'renderDistance=12');
        const remote = new RemoteFiles(root);
        const page = await remote.list('', 0);
        assert.deepEqual(page.items.map(row => row.name), ['config', 'servers']);
        assert.equal(page.next, null);
        assert.deepEqual((await remote.list('servers')).map(row => row.name), ['README.txt']);
        assert.equal((await remote.preview('servers/README.txt')).editable, false);
        assert.equal((await remote.preview('config/launcher.properties')).editable, true);
        await assert.rejects(remote.preview('accounts.json'), /Protected file/);
        await assert.rejects(remote.preview('servers/../accounts.json'));
        await assert.rejects(remote.preview('servers/README.txt:other'));
        await assert.rejects(remote.write('servers/README.txt', 'new'));
        await remote.write('config/launcher.properties', 'renderDistance=10');
        assert.equal(await remote.read('config/launcher.properties'), 'renderDistance=10');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('launcher log previews decrypt records locally and redact credentials, including compressed Java logs', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-logs-'));
    try {
        await fs.mkdir(join(root, 'logs'));
        const log = join(root, 'logs', 'launch.jsonl');
        const privateConfig = join(root, 'private-example.json');
        configureProtectedData(Buffer.alloc(32, 2), file => [log, privateConfig].includes(file));
        await fs.writeFile(log, encodePrivateData(log, '[INFO] Runtime ready with fixture-secret\n'));
        await fs.writeFile(privateConfig, encodePrivateData(privateConfig, 'hidden'));
        await fs.writeFile(join(root, 'logs', 'latest.log.gz'), gzipSync('[WARN] Bearer example-credential'));
        const remote = new RemoteFiles(root, 'fixture-secret');
        const preview = await remote.preview('logs/launch.jsonl', true);
        assert.equal(preview.kind, 'log');
        assert.match(preview.content, /Runtime ready/);
        assert.doesNotMatch(preview.content, /fixture-secret|BATTLY-PRIVATE/);
        assert.equal(preview.editable, false);
        assert.doesNotMatch((await remote.preview('logs/latest.log.gz')).content, /example-credential/);
        await assert.rejects(remote.preview('private-example.json'), /Protected file/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('support follows the launcher logger and its previous rotation independently from Minecraft', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-diagnostics-'));
    try {
        const path = join(root, 'battly.jsonl');
        configureProtectedData(Buffer.alloc(32, 7), value => value === path || value === path + '.previous');
        const logger = new StructuredLogger(path, 1);
        assert.deepEqual(await logger.supportFiles(), []);
        await logger.log('info', 'launcher.started', { build: 12 });
        await logger.log('warn', 'renderer.failure', { problem: 'fixture-secret', password: 'private', apiKey: 'key-example', nested: { chat: '[CHAT] <player> a-private-message' } });
        assert.deepEqual((await logger.supportFiles()).map(file => file.id), ['current', 'previous']);
        const previous = await logger.supportTail('previous', '');
        assert.match(previous.logs, /launcher.started/);
        assert.doesNotMatch(previous.logs, /renderer.failure/);
        const current = await logger.supportTail('current', 'fixture-secret');
        assert.match(current.logs, /renderer.failure/);
        assert.doesNotMatch(current.logs, /fixture-secret|private|key-example|BATTLY-PRIVATE/);
        await assert.rejects(logger.supportTail('../anything', ''), /remote_log_invalid/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('directory search spans pages and archived mods restore without overwriting existing files', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-archive-'));
    try {
        const remote = new RemoteFiles(root);
        const mods = join(root, 'mods');
        await fs.mkdir(mods);
        await Promise.all(Array.from({ length: 112 }, (_, i) => fs.writeFile(join(mods, 'mod-' + i + '.jar'), 'original')));
        assert.equal((await remote.list('mods', 0)).next, 100);
        const filtered = await remote.list('mods', 0, '111');
        assert.deepEqual(filtered.items.map(item => item.name), ['mod-111.jar']);
        assert.equal(filtered.items[0].writable, true);
        await remote.archive('mods/mod-111.jar');
        const item = (await remote.archived()).items[0];
        assert.equal(item.path, 'mods/mod-111.jar');
        await fs.writeFile(join(mods, 'mod-111.jar'), 'replacement');
        await assert.rejects(remote.restore(item.id), /remote_restore_conflict/);
        assert.equal(await fs.readFile(join(mods, 'mod-111.jar'), 'utf8'), 'replacement');
        await fs.unlink(join(mods, 'mod-111.jar'));
        const attempts = await Promise.allSettled([remote.restore(item.id), remote.restore(item.id)]);
        assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
        assert.equal(await fs.readFile(join(mods, 'mod-111.jar'), 'utf8'), 'original');
        assert.equal((await remote.archived()).items.length, 0);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('JVM and Minecraft crash summaries expose stack traces and exclude the environment and raw memory', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-crashes-'));
    try {
        const remote = new RemoteFiles(root);
        const crash = 'instances/demo/crash-reports/crash-2026-client.txt';
        await fs.mkdir(join(root, 'instances/demo/crash-reports'), { recursive: true });
        await fs.writeFile(join(root, crash), 'Description: Render failure\njava.lang.RuntimeException: render failed\n    at game.Example.draw(Example.java:8)\nEnvironment variables: private-environment\n');
        await fs.writeFile(join(root, 'hs_err_pid42.log'), '# Problematic frame:\n# C  [driver.dll+0x34]\nTOP_OF_STACK=private-memory\n');
        assert.equal((await remote.crashReports(['demo'])).length, 2);
        const legacy = await remote.read('hs_err_pid42.log');
        assert.match(legacy, /driver.dll/);
        assert.doesNotMatch(legacy, /private-memory/);
        const document = await remote.crashPreview(crash);
        assert.match(document.logs, /game.Example.draw/);
        assert.doesNotMatch(document.logs, /private-environment/);
        await assert.rejects(remote.crashPreview('config/settings.json'), /remote_log_invalid/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('remote settings edits require a compatible existing setting and reject a stale revision', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-settings-'));
    try {
        const remote = new RemoteFiles(root);
        const path = 'config/launcher.properties';
        await fs.mkdir(join(root, 'config'));
        await fs.writeFile(join(root, path), 'renderDistance=16\nfullscreen=false');
        const preview = await remote.preview(path);
        await remote.write(path, 'renderDistance=20\nfullscreen=true', preview.revision);
        await assert.rejects(remote.write(path, preview.content, preview.revision), /remote_file_changed/);
        await assert.rejects(remote.write(path, 'onLaunch=cmd\nfullscreen=false'), /remote_settings_read_only/);
        await assert.rejects(remote.write('config/extra.js', 'script'));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});
