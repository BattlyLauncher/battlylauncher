const assert = require('node:assert/strict');
const { test } = require('node:test');
const { uploadMinecraftLog } = require('../dist/main/diagnostics/mclogs');

test('sharing removes private chat, credentials and addresses, retaining crash evidence', async () => {
  const text = [
    '[12:34:12] [CHAT] private-chat',
    'error => contact user@example.test',
    'accessToken=secret012345678',
    'java.exe --password confidential',
    '192.168.10.2',
    'java.lang.OutOfMemoryError: Java heap space',
  ].join('\n');
  let sent;
  const url = await uploadMinecraftLog(text, async (endpoint, options) => {
    assert.equal(endpoint, 'https://api.mclo.gs/1/log');
    sent = JSON.parse(options.body).content;
    return Response.json({ success: true, id: 'abc123' });
  });
  assert.equal(url, 'https://mclo.gs/abc123');
  assert.match(sent, /OutOfMemoryError: Java heap space/);
  assert.doesNotMatch(sent, /private-chat|user@example|secret012|confidential|192\.168/);
});

test('share rejects missing logs and malformed public link identifiers', async () => {
  let called = false;
  await assert.rejects(
    uploadMinecraftLog('   ', async () => {
      called = true;
    }),
  );
  assert.equal(called, false);
  await assert.rejects(
    uploadMinecraftLog('error', async () => Response.json({ success: true, id: '../other' })),
  );
});
