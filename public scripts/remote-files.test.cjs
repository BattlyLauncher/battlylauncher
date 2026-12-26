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
        const stream = new StructuredLogger(path);
        for (let n = 0; n < 100; n++) await stream.log('info', 'renderer.console', { n, message: 'x'.repeat(1000) });
        let page = await stream.supportTail('current', 'fixture-secret');
        assert.ok(page.before);
        let text = page.logs;
        while (page.before) {
            page = await stream.supportTail('current', 'fixture-secret', page.before);
            text = page.logs + '\n' + text;
        }
        assert.doesNotMatch(text, /fixture-secret|key-example/);
        assert.deepEqual(text.split('\n').map(line => JSON.parse(line)).slice(1).map(entry => entry.context.n),
            Array.from({length: 100}, (_, n) => n));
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
        await fs.appendFile(join(root, path), '\nmaxFps=120');
        await assert.rejects(remote.write(path, preview.content, preview.revision), /remote_file_changed/);
        await assert.rejects(remote.write(path, 'onLaunch=cmd\nfullscreen=false'), /remote_settings_read_only/);
        await assert.rejects(remote.write('config/extra.js', 'script'));
        const larger = 'detail=1\n'.repeat(3000);
        await fs.writeFile(join(root, path), larger);
        const largePreview = await remote.preview(path);
        assert.equal(largePreview.editable, true);
        await remote.write(path, larger.replace('detail=1', 'detail=2'), largePreview.revision);
        await assert.rejects(remote.write(path, larger.repeat(3), largePreview.revision), /File size limit/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('approved config uploads, revision checks, trash and rollback stay within the session', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-upload-'));
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  await fs.mkdir(join(root,'config'));
  const r = new RemoteFiles(root), path='config/display.properties', text='renderDistance=8\nshadows=true';
  const signal=new AbortController().signal;
  assert.equal((await r.list('config',0)).canUpload,true);
  await assert.rejects(r.createConfig(path,text,signal,async()=>false),/remote_config_denied/);
  await assert.rejects(r.createConfig(path,text,AbortSignal.abort(),async()=>true),/abort/i);
  for (const [p,v] of [['config/bad.jar',text],['config/bad.properties','run=anything'],[path,'a'.repeat(17000)]]) {
    await assert.rejects(r.createConfig(p,v,signal,async()=>assert.fail()),/remote_config_invalid/);
  }
  await r.createConfig(path,text,signal,async(p,v)=>p===path && v===text);
  await assert.rejects(r.createConfig(path,text,signal,async()=>true),/remote_file_changed/);
  const old=await r.preview(path);
  await r.write(path,text.replace('8','10'),old.revision,signal);
  await assert.rejects(r.write(path,text,old.revision,signal),/remote_file_changed/);
  const backup=(await r.archived()).items[0];
  await assert.rejects(r.restore(backup.id),/remote_restore_conflict/);
  await r.archive(path);
  await r.restore(backup.id);
  assert.equal(await r.read(path),text);
});

test('large numeric configs require approval in the global and per-instance config folders', async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-large-config-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const remote = new RemoteFiles(root);
    const signal = new AbortController().signal;
    const settings = count => Array.from({ length: count }, (_, index) =>
        'fpsLimit' + String(index).padStart(4, '0') + '=10\n').join('');
    const text = settings(2048);
    assert.equal(Buffer.byteLength(text), 32 * 1024);
    for (const dir of ['config', 'instances/demo/config']) {
        await fs.mkdir(join(root, dir), { recursive: true });
        const path = dir + '/display.properties';
        await assert.rejects(remote.createConfig(path, text, signal, async () => false), /remote_config_denied/);
        const pending = new AbortController();
        await assert.rejects(remote.createConfig(path, text, pending.signal, async () => {
            pending.abort();
            return true;
        }), /abort/i);
        assert.deepEqual(await fs.readdir(join(root, dir)), []);
        let approvals = 0;
        await remote.createConfig(path, text, signal, async (target, content) => {
            approvals++;
            assert.equal(target, path);
            assert.equal(content, text);
            await assert.rejects(fs.stat(join(root, path)), { code: 'ENOENT' });
            return true;
        });
        assert.equal(approvals, 1);
        assert.equal(await fs.readFile(join(root, path), 'utf8'), text);
    }

    await fs.mkdir(join(root, 'mods'));
    const grouped = '[video]\nfps=60\n[menu]\nfps=30\n';
    await remote.createConfig('config/graphics.toml', grouped, signal, async () => true);
    assert.equal(await remote.read('config/graphics.toml'), grouped);
    assert.equal((await remote.list('config', 0)).configUploadBytes, 56 * 1024);
    const max = settings(3584);
    assert.equal(Buffer.byteLength(max), 56 * 1024);
    const blocked = [
        ['mods/display.properties', text],
        ['instances/demo/display.cfg', text],
        ['config/display.jar', text],
        ['config/display.exe', text],
        ['config/display.js', text],
        ['config/display.json', text],
        ['config/accounts.properties', text],
        ['instances/demo/config/credentials.cfg', text],
        ['config/large.ini', max + '\n'],
        ['config/ambiguous.ini', '[video]\nfps=60\nfps=30'],
        ['config/profile.ini', 'apiKey=123'],
        ['config/empty.toml', '[video]'],
        ['config/freeform.toml', 'title=hello world'],
    ];
    let prompts = 0;
    for (const [path, content] of blocked) {
        await assert.rejects(remote.createConfig(path, content, signal, async () => {
            prompts++;
            return true;
        }), /remote_config_invalid|Protected file/);
        await assert.rejects(fs.stat(join(root, path)), { code: 'ENOENT' });
    }
    assert.equal(prompts, 0);
    await remote.createConfig('config/limit.ini', max, signal, async () => true);
    assert.equal((await remote.preview('config/limit.ini')).editable, true);
});

test('editing and restoring a setting preserves the UTF-8 BOM, comments and mixed line endings', async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-utf8-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const remote = new RemoteFiles(root);
    const path = 'config/display.ini';
    const file = join(root, path);
    const original = '\uFEFF# Gráficos\r\n[video]\n  fps = 60  \r\nfullscreen=false\n';
    await fs.mkdir(join(root, 'config'));
    await fs.writeFile(file, original);
    const preview = await remote.preview(path);
    assert.equal(preview.editable, true);
    await remote.write(path, preview.content.replace('60', '90'), preview.revision);
    assert.deepEqual(await fs.readFile(file), Buffer.from(original.replace('60', '90')));
    const [backup] = (await remote.archived()).items;
    await remote.archive(path);
    await remote.restore(backup.id);
    assert.deepEqual(await fs.readFile(file), Buffer.from(original));

    const invalid = Buffer.concat([Buffer.from('# '), Buffer.from([0xff]), Buffer.from('\nfps=60\n')]);
    await fs.writeFile(file, invalid);
    const unsafe = await remote.preview(path);
    assert.equal(unsafe.editable, false);
    assert.equal(unsafe.revision, undefined);
    await assert.rejects(remote.write(path, unsafe.content.replace('60', '90')), /remote_settings_read_only/);
    assert.deepEqual(await fs.readFile(file), invalid);
});

test('remote instance contents skip artwork and support reversible mod toggles and world backups', async t => {
    const { InstanceContentService } = require('../dist/main/minecraft/instance-content-service');
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-remote-contents-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    let requested = false;
    const service = new InstanceContentService({ directoryPathInternal: async () => root }, undefined,
        { enrich: async () => { requested = true; } });
    const dir = await service.directory('demo', 'mods');
    for (let n = 0; n < 105; n++) await fs.writeFile(join(dir, n + '.jar'), 'fixture');
    const files = await service.list('demo', 'mods', true);
    assert.equal(files.length, 105);
    assert.equal(requested, false);
    const changed = await service.act('demo', 'mods', '0.jar', 'toggle', true);
    const disabled = changed.find(item => !item.enabled);
    assert.ok(disabled);
    await service.act('demo', 'mods', disabled.name, 'toggle', true);
    const world = join(await service.directory('demo', 'saves'), 'world');
    await fs.mkdir(world);
    await fs.writeFile(join(world, 'level.dat'), 'fixture');
    await service.act('demo', 'saves', 'world', 'backup', true);
    assert.equal((await fs.readdir(join(root, 'backups', 'saves', 'world'))).length, 1);
});
