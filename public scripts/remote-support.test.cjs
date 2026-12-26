'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { SocialRealtimeService } = require('../dist/main/social/social-realtime-service');

function fixture(approve, execute) {
    const listeners = new Map();
    const replies = new Map();
    const events = [];
    const socket = {
        on(event, handler) { listeners.set(event, handler); return this; },
        emit(event, payload) {
            events.push({ event, payload });
            if (event === 'remote:response') replies.set(payload.requestId, payload);
        },
        connect() {},
        disconnect() {},
    };
    const service = new SocialRealtimeService(() => socket, undefined, approve);
    service.start('http://127.0.0.1', 'token', () => {}, () => {}, true, execute);
    const send = async (id, command, optional = {}) => {
        listeners.get('remote:command')({ requestId: id, replyTo: 'operator', command, ...optional });
        await tick();
        return replies.get(id);
    };
    return { service, send, replies, events, disconnect: () => listeners.get('disconnect')() };
}

test('screen operations need an active consent lease and closing it drops unfinished frames', async () => {
    let approvals = 0;
    let deliver;
    const { send, replies } = fixture(
        async () => { approvals++; return true; },
        async () => new Promise(resolve => { deliver = resolve; }),
    );
    const frame = { args: { operation: 'game-frame', params: [] } };
    assert.equal((await send('before', 'operation', frame)).error, 'support_not_authorized');
    assert.equal(approvals, 0);
    assert.ok((await send('allow', 'ping')).data.remainingMs > 0);
    assert.equal(approvals, 1);
    assert.equal(await send('in-flight', 'operation', frame), undefined);
    assert.equal((await send('end', 'operation', { args: { operation: 'end-support' } })).data.ended, true);
    deliver({ image: 'data:image/jpeg;base64,fixture' });
    await tick();
    assert.equal(replies.get('in-flight').error, 'support_not_authorized');
    assert.equal(replies.get('in-flight').data, null);
    assert.equal((await send('after', 'operation', frame)).error, 'support_not_authorized');
});

test('user can terminate pending support from the launcher before approval arrives', async () => {
    let approve;
    const { service, send } = fixture(
        () => new Promise(resolve => { approve = resolve; }),
        async () => assert.fail('Revoked operation must not execute'),
    );
    await send('waiting', 'ping');
    service.endSupportSessions();
    approve(true);
    await tick();
    assert.equal((await send('after', 'operation', { args: { operation: 'game-frame' } })).error, 'support_not_authorized');
});

test('live sources push to their approving operator and discard stale inputs, frames and stop requests', async () => {
    const streams = [];
    const fixtureData = fixture(async () => true, async (command, args, signal, publish) => {
        if (command === 'subscribe') streams.push({ source: args.source, signal, publish });
        return { done: true };
    });
    const { send, events } = fixtureData;
    const game = { enabled: true, source: 'game', streamId: '00000000-0000-4000-8000-000000000001' };
    const launcher = { ...game, source: 'launcher', streamId: '00000000-0000-4000-8000-000000000002' };
    assert.equal((await send('before', 'subscribe', { args: game })).error, 'support_not_authorized');
    assert.deepEqual((await send('allow', 'ping')).data.liveSources, ['launcher','game']);
    await send('game', 'subscribe', { args: game });
    streams[0].publish({ image: 'safe frame' });
    assert.equal(events.at(-1).payload.replyTo, 'operator');
    assert.equal(events.at(-1).payload.data.streamId, game.streamId);
    await send('launcher', 'subscribe', { args: launcher });
    assert.ok(streams[0].signal.aborted);
    const count = events.length;
    streams[0].publish({ image: 'late frame' });
    assert.equal(events.length, count);
    await send('late-stop', 'subscribe', { args: { ...game, enabled: false } });
    assert.equal(streams[1].signal.aborted, false);
    assert.equal((await send('stale-tap', 'operation', { args: {
        operation: 'game-tap', streamId: game.streamId, params: ['escape'],
    } })).error, 'remote_stream_inactive');
    assert.equal((await send('unscoped-tap', 'operation', { args: {
        operation: 'game-tap', params: ['escape'],
    } })).error, 'remote_stream_inactive');
    await send('end', 'operation', { args: { operation: 'end-support' } });
    assert.ok(streams[1].signal.aborted);
    assert.equal(events.filter(item => item.event === 'remote:ended').length, 1);
    assert.equal((await send('refresh', 'get_config')).error, 'support_not_authorized');
});

test('a late read from a previous lease never reaches a renewed session', async () => {
    let finish;
    const { send, replies } = fixture(async () => true, () => new Promise(resolve => { finish = resolve; }));
    await send('allow','ping');
    await send('read','get_config');
    await send('end','operation',{ args: { operation: 'end-support' } });
    await send('allow-again','ping');
    finish({ oldestRead: true });
    await tick();
    assert.equal(replies.get('read').error, 'support_not_authorized');
});

test('ending a pending approval from the web dismisses its local consent request', async () => {
    let signal, approve;
    const { send, replies } = fixture(incoming => {
        signal = incoming;
        return new Promise(resolve => { approve = resolve; });
    }, () => assert.fail());
    await send('waiting', 'ping');
    assert.equal(signal.aborted, false);
    await send('cancel', 'operation', { args: { operation: 'end-support' } });
    assert.equal(signal.aborted, true);
    approve(true);
    await tick();
    assert.equal(replies.has('waiting'), false);
    assert.equal((await send('subsequent', 'ls')).error, 'support_not_authorized');
});

test('the 30 minute session has a fixed deadline and expires without a silent renewal', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const { send } = fixture(async () => true, async () => ({ ok: true }));
  assert.equal((await send('first', 'ping')).data.remainingMs, 1800000);
  t.mock.timers.tick(1799999);
  assert.equal((await send('again', 'ping')).data.remainingMs, 1);
  assert.equal((await send('allowed', 'get_config')).data.ok, true);
  t.mock.timers.tick(1);
  assert.equal((await send('expired', 'get_config')).error, 'support_not_authorized');
});

for (const reason of ['disconnect', 'expiry']) {
  test('pending support operations receive cancellation on ' + reason, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
    let active;
    const { send, disconnect, replies } = fixture(async () => true, async (_command, _args, signal) => {
      active = signal;
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { stale: true };
    });
    await send('authorize', 'ping');
    await send('pending', 'operation', { args: { operation: 'instance-content', params: [] } });
    assert.equal(active.aborted, false);
    if (reason === 'expiry') t.mock.timers.tick(1800000);
    else disconnect();
    assert.equal(active.aborted, true);
    await tick();
    assert.notEqual(replies.get('pending')?.data?.stale, true);
  });
}
