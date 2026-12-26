const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const {serverDiagnostics} = require('../dist/main/social/remote-server-logs');

test('server history pages the console, filters secrets and excludes arbitrary files', async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'battly-console-'));
    t.after(() => fs.rm(root, {force:true,recursive:true,maxRetries:3}));
    assert.deepEqual((await serverDiagnostics(root,{list:true},'')).files,[]);
    const id = 'battly-2026-12-24T11-00-05-999Z.log';
    await fs.mkdir(join(root,'logs'));
    await fs.writeFile(join(root,'logs','other.log'),'private');
    await fs.writeFile(join(root,'logs',id),'first\n'+'event\n'.repeat(8500)+'[ERROR] exception\n<player> private\n/login private\nfixture-secret\n');
    const list = await serverDiagnostics(root,{list:true},'');
    assert.equal(list.files.length,1);
    assert.equal(list.files[0].name,'2026-12-24 · 11:00:05 UTC');
    const tail = await serverDiagnostics(root,{id},'fixture-secret');
    assert.match(tail.logs,/exception/);
    assert.doesNotMatch(tail.logs,/private|fixture-secret/);
    assert.ok(tail.before);
    assert.match((await serverDiagnostics(root,{id,before:tail.before},'')).logs,/^first/);
    await assert.rejects(serverDiagnostics(root,{id:'../other.log'},''),/remote_log_invalid/);
    await assert.rejects(serverDiagnostics(root,{id,before:-1},''));
});
