const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const { SocialService } = require('../dist/main/social/social-service');

const source = fs.readFileSync(path.resolve('src/renderer/social/profile-requests.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const { SocialProfileRequests } = new Function('exports', outputText + '\nreturn exports;')({});
const valid = { userId: '123', username: 'Alex', bio: 'Hello', createdAt: '2021-08-03' };
const response = (profile = valid) => Response.json({ status: 200, profile });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('one v2 request is enough for a current profile, even with an empty bio', async () => {
  for (const bio of ['Hello', '', null]) {
    const calls = [];
    const social = new SocialService(undefined, async (url) => {
      calls.push(String(url));
      return response({ ...valid, bio });
    });
    const profile = await social.profile('123');
    assert.equal(profile.bio, bio || '');
    assert.equal(profile.createdAt, valid.createdAt);
    assert.deepEqual(calls, ['https://api.battlylauncher.com/api/v2/users/profile/123']);
  }
});

test('a legacy public profile lookup cannot discard the base identity or leak a token', async () => {
  const calls = [];
  const social = new SocialService(undefined, async (url, options) => {
    calls.push({ url: String(url), headers: options.headers });
    if (calls.length > 1) {
      throw new Error('Public endpoint unavailable');
    }
    return response({ username: 'Alex', roles: [null, 3, 'staff'], badges: {} });
  });
  const profile = await social.profile('Alex', 'demo');
  assert.equal(profile.userId, 'Alex');
  assert.deepEqual(profile.roles, ['staff']);
  assert.deepEqual(profile.badges, []);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers.authorization, undefined);
});

test('retries one temporary failure, never a blocked, missing or rate-limited profile', async () => {
  for (const status of [503, 504, 403, 404, 429]) {
    let attempts = 0;
    const social = new SocialService(undefined, async () =>
      ++attempts === 1 ? new Response(null, { status }) : response(),
    );
    if (status >= 500) {
      assert.equal((await social.profile('Alex')).username, 'Alex');
      assert.equal(attempts, 2);
    } else {
      await assert.rejects(social.profile('Alex'), /Social request failed/);
      assert.equal(attempts, 1);
    }
  }
});

test('a profile click skips queued cosmetics, and concurrent opens reuse the same request', async () => {
  const starts = [];
  let release;
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  const profiles = new SocialProfileRequests(async (id) => {
    starts.push(id);
    if (id !== 'open') await hold;
    return { userId: id };
  });
  let rendered;
  for (const id of ['a', 'b', 'c', 'd', 'open']) {
    profiles.queueCard(id, (profile) => {
      rendered = profile.userId;
    });
  }
  assert.deepEqual(starts, ['a', 'b', 'c']);
  const first = profiles.request('open');
  assert.equal(profiles.request('open'), first);
  assert.equal((await first).userId, 'open');
  assert.deepEqual(starts, ['a', 'b', 'c', 'open']);
  release();
  await tick();
  assert.equal(starts.filter((id) => id === 'open').length, 1);
  assert.ok(rendered);
});

test('failed and stale requests never poison retries or a different account', async () => {
  let release;
  let count = 0;
  const profiles = new SocialProfileRequests(async () => {
    count++;
    if (count === 1) throw new Error('temporary error');
    if (count === 2)
      return new Promise((resolve) => {
        release = resolve;
      });
    return { username: 'Current' };
  });
  await assert.rejects(profiles.request('123'));
  const outdated = profiles.request('123');
  profiles.clear();
  assert.equal((await profiles.request('123')).username, 'Current');
  release({ username: 'Outdated' });
  await outdated;
  assert.equal((await profiles.request('123')).username, 'Current');
  assert.equal(count, 3);
});
