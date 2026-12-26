const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SocialService } = require('../dist/main/social/social-service');
const { defaultProfileCustomization } = require('../dist/shared/social/social-contract');

const imageUrl = '/profile-backgrounds/123/photo.png';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test('profile upload uses the image format for the actual multipart body, accepting WebP too', async () => {
  for (const [mime, ext, bytes] of [
    ['image/png', 'png', png],
    ['image/jpeg', 'jpg', Buffer.from('ffd8ffe000104a4649460001', 'hex')],
    ['image/gif', 'gif', Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00')],
    ['image/webp', 'webp', Buffer.from('RIFF0000WEBPVP8L0000')],
  ]) {
    let attempts = 0;
    const service = new SocialService(undefined, async (url, init) => {
      attempts++;
      const request = new Request(url, init);
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.get('authorization'), 'Bearer mock');
      const form = await request.formData();
      const file = form.get('background');
      assert.equal(file.type, mime);
      assert.equal(file.name, 'background.' + ext);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
      return Response.json({ status: 200, imageUrl });
    });
    const selection = await service.uploadProfileBackground('mock', bytes);
    assert.equal(selection.value, imageUrl);
    assert.equal(selection.previewUrl, 'https://api.battlylauncher.com' + imageUrl);
    assert.equal(attempts, 1);
  }
});

test('unsupported and over-limit backgrounds never reach the network', async () => {
  const service = new SocialService(undefined, () => assert.fail('unexpected upload'));
  await assert.rejects(service.uploadProfileBackground('mock', Buffer.from('bad')), /PNG/);
  await assert.rejects(service.uploadProfileBackground('mock', Buffer.alloc(5242881)), /5 MB/);
});

test('distinguish application errors, HTTP refusals and unsafe image responses without replaying uploads', async () => {
  for (const [response, reason] of [
    [Response.json({ status: 403 }), /Battly\+/],
    [new Response('', { status: 413 }), /5 MB/],
    [new Response('', { status: 401 }), /sesión/],
    [Response.json({ status: 200, imageUrl: 'file:///local' }), /Invalid profile/],
  ]) {
    let calls = 0;
    const service = new SocialService(undefined, async () => { calls++; return response; });
    await assert.rejects(service.uploadProfileBackground('mock', png), reason);
    assert.equal(calls, 1);
  }
});

test('save returns the confirmed server values and requests a readback for legacy responses only', async () => {
  const profile = { ...defaultProfileCustomization, backgroundImage: imageUrl };
  const service = new SocialService(undefined, async () => Response.json({ status: 200, profile }));
  assert.deepEqual(await service.updateProfile('mock', profile), profile);
  const legacy = new SocialService(undefined, async () => Response.json({ status: 200 }));
  assert.equal(await legacy.updateProfile('mock', profile), null);
});
