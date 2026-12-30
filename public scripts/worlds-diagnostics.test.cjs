'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: tick } = require('node:timers/promises');
const sockets = require('socket.io-client');
const { BattlyWorldsService } = require('../dist/main/social/battly-worlds-service');
const { WorldsReporter, WorldsTrace } = require('../dist/main/social/worlds-diagnostics');
const { DiagnosticReports } = require('../dist/main/diagnostics/diagnostic-reports');

const identity = { username: 'test-guest', token: 'test-only-fake-token' };
const join = { type: 'join', code: 'ZZYYXX' };
const room = { fullCode: 'test-only-full-code', version: 'fabric-loader-0.16.10-1.21.1' };
function setup(t, respond, consent = true) {
  const consentController = new AbortController();
  const reports = [],
    requests = [],
    updates = [],
    connections = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(sockets, 'io', () => {
    const socket = Object.assign(new EventEmitter(), { connect() {}, disconnect() {} });
    connections.push(socket);
    return socket;
  });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/nodes'))
      return Response.json([{ url: 'tcp://node-us-1.battlylauncher.com:11010' }]);
    if (url.pathname.endsWith('/diagnostics')) {
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer ' + identity.token);
      reports.push(JSON.parse(init.body));
      return Response.json({}, { status: 202 });
    }
    if (url.pathname.includes('/rooms/') || url.pathname.includes('/discord/join/')) {
      requests.push(init);
      return respond(requests.length);
    }
    return Response.json({ invites: [] });
  });
  const runtime = {
    connect: t.mock.fn(async () => {}),
    stop: async () => {},
    request: async () => ({ state: 'guest-ok', url: '127.0.0.1:55372' }),
    diagnostics: async () => 'Terracotta QA',
  };
  const service = new BattlyWorldsService(runtime, undefined, undefined, {
    downloads: 'unused',
    diagnostics: {
      clientVersion: '3.1.3',
      allowed: (token) =>
        consent && token === identity.token ? consentController.signal : undefined,
    },
  });
  service.subscribe((event) => {
    if (event.type === 'snapshot') updates.push(event.snapshot);
  });
  t.after(() => service.stop());
  return { service, reports, requests, updates, connections, consentController, runtime };
}
const missing = (code) =>
  Response.json({ code, status: 404, message: 'Sala no encontrada' }, { status: 404 });
const start = (env) => env.service.act(identity, join);

for (const code of ['ROOM_CLOSED', 'ROOM_NOT_FOUND', 'ROOM_EXPIRED']) {
  test(code + ' stops immediately and copies only a scrubbed report', async (t) => {
    const f = setup(t, () => missing(code));
    const result = await start(f);
    assert.equal(result.state, 'error');
    assert.equal(f.requests.length, 1);
    assert.equal(f.reports.length, 1);
    const report = f.reports[0];
    assert.equal(report.reason, code);
    assert.equal(report.outcome, 'failed');
    assert.match(report.reference, /^BW-[0-9A-F]{12}$/);
    assert.equal(result.diagnosticReference, report.reference);
    await tick();
    assert.equal(f.service.current().diagnosticDelivery, 'sent');
    assert.equal(f.requests[0].headers['X-Battly-Diagnostic'], report.reference);
    assert.equal(report.timeline.at(-1).status, 404);
    assert.equal(report.timeline.at(-1).reason, code);
    assert.equal(f.runtime.connect.mock.callCount(), 0);
    const text = await f.service.diagnostics();
    assert.ok(text.includes(report.reference));
    for (const secret of [identity.username, identity.token, join.code, room.fullCode])
      assert.ok(!text.includes(secret));
  });
}
for (const code of ['HOST_OFFLINE', 'HEARTBEAT_STALE', undefined]) {
  test(
    'recovers after the ten second host grace period, including legacy 404s: ' + code,
    async (t) => {
      const f = setup(t, (n) => (n <= 6 ? missing(code) : Response.json(room)));
      const result = start(f);
      await tick();
      let elapsed = 0;
      for (let i = 0; i < 6; i++) {
        const current = f.updates.at(-1);
        assert.equal(current.retry.attempt, i + 1);
        elapsed += current.retry.delayMs;
        t.mock.timers.tick(current.retry.delayMs);
        await tick();
      }
      assert.ok(elapsed > 10000 && elapsed <= 15000);
      assert.equal((await result).state, 'connecting');
      assert.equal(f.requests.length, 7);
      assert.equal(f.reports.length, 1);
      const report = f.reports[0];
      assert.equal(report.outcome, 'recovered');
      assert.equal(report.timeline.at(-1).status, 200);
      assert.equal(report.timeline.filter((step) => step.status === 404).length, 6);
      assert.equal(f.runtime.connect.mock.callCount(), 1);
      assert.ok(f.requests.every((req) => req.headers['X-Battly-Diagnostic'] === report.reference));
      assert.equal(f.service.current().retry, undefined);
      assert.doesNotMatch(JSON.stringify(report), /test-only|test-guest/);
    },
  );
}
test('cancel interrupts a pending retry without a false failure, even when the API is offline', async (t) => {
  const f = setup(t, () => missing('HOST_OFFLINE'));
  const pending = start(f);
  await tick();
  assert.ok(f.updates.at(-1).retry);
  const leaving = f.service.act(identity, { type: 'leave' });
  assert.equal((await pending).state, 'idle');
  assert.equal((await leaving).state, 'idle');
  t.mock.timers.tick(25000);
  await tick();
  assert.equal(f.requests.length, 1);
  assert.equal(f.reports.length, 0);
});
test('failed socket or network cannot loop indefinitely or create a report per retry', async (t) => {
  const f = setup(t, () => {
    throw new Error('test-only-native-error');
  });
  const pending = start(f);
  await tick();
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(3000);
    await tick();
  }
  assert.equal((await pending).state, 'error');
  assert.equal(f.requests.length, 7);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].reason, 'API_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(f.reports), /test-only/);
});
test('no retries for 401, 403, 409 or 429 and never sends untrusted response messages', async (t) => {
  const statuses = [401, 403, 409, 429];
  const f = setup(t, (n) =>
    Response.json(
      { message: n === 3 ? 'Update Battly to join this modded world' : 'test-only-error' },
      { status: statuses[n - 1] },
    ),
  );
  for (const reason of ['SESSION_EXPIRED', 'ACCESS_DENIED', 'UPDATE_REQUIRED', 'RATE_LIMIT']) {
    await start(f);
    assert.equal(f.reports.at(-1).reason, reason);
  }
  assert.equal(f.requests.length, 4);
  assert.doesNotMatch(JSON.stringify(f.reports), /test-only/);
});
test('Discord invitation gone is distinct and never includes the invitation secret', async (t) => {
  const f = setup(t, () => missing());
  await f.service.act(identity, { type: 'discord-join', secret: 'f'.repeat(64) });
  assert.equal(f.reports[0].reason, 'INVITE_FAILED');
  assert.doesNotMatch(JSON.stringify(f.reports), /f{64}/);
});
test('privacy disabled keeps only local diagnostics', async (t) => {
  const f = setup(t, () => missing('ROOM_EXPIRED'), false);
  const result = await start(f);
  assert.equal(f.reports.length, 0);
  assert.equal(f.requests[0].headers['X-Battly-Diagnostic'], undefined);
  assert.equal(result.diagnosticDelivery, 'local');
  assert.ok((await f.service.diagnostics()).includes(result.diagnosticReference));
});

test('a late close is terminal even during a host retry', async (t) => {
  const f = setup(t, (n) => missing(n === 1 ? 'HOST_OFFLINE' : 'ROOM_CLOSED'));
  const pending = start(f);
  await tick();
  assert.equal(f.updates.at(-1).serviceReady, true);
  t.mock.timers.tick(1000);
  await tick();
  const result = await pending;
  assert.equal(result.state, 'error');
  assert.equal(result.retry, undefined);
  assert.equal(f.requests.length, 2);
  assert.equal(f.reports[0].reason, 'ROOM_CLOSED');
});

test('an aborted consent epoch suppresses further headers and report upload', async (t) => {
  const f = setup(t, (n) => missing(n === 1 ? 'HOST_OFFLINE' : 'ROOM_CLOSED'));
  const pending = start(f);
  await tick();
  f.consentController.abort();
  t.mock.timers.tick(1000);
  await tick();
  assert.equal((await pending).diagnosticDelivery, 'local');
  assert.equal(f.requests[1].headers['X-Battly-Diagnostic'], undefined);
  assert.equal(f.reports.length, 0);
});

test('worlds never reports a cancelled file transfer or an uneventful leave', async (t) => {
  const f = setup(t, () => Response.json(room));
  await start(f);
  t.mock.timers.tick(1200);
  await f.service.snapshot(identity);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    f.service.localGuestPort(identity, join.code, room.version, 'unused', controller.signal),
    { name: 'AbortError' },
  );
  await f.service.leaveRoom();
  assert.equal(f.reports.length, 0);
});

for (const [type, expected] of [
  [0, 'HOST_UNREACHABLE'],
  [2, 'TUNNEL_FAILED'],
  [4, 'LAN_CLOSED'],
  [5, 'PROTOCOL_ERROR'],
]) {
  test('native failure ' + expected + ' is attributed without exporting raw logs', async (t) => {
    const f = setup(t, () => Response.json(room));
    f.runtime.request = async () => ({ state: 'exception', type });
    f.runtime.connectionFailure = async () => 'test-only native error: ' + room.fullCode;
    await start(f);
    t.mock.timers.tick(1200);
    const result = await f.service.snapshot(identity);
    assert.equal(result.state, 'error');
    assert.equal(result.serviceReady, true);
    assert.equal(f.reports[0].reason, expected);
    assert.equal(f.reports[0].stage, type === 4 ? 'lan' : 'tunnel');
    assert.doesNotMatch(JSON.stringify(f.reports), /test-only/);
    assert.doesNotMatch(await f.service.diagnostics(), /test-only/);
  });
}
test('privacy changes abort the original permission, even on re-enable', async () => {
  const reports = new DiagnosticReports(async () => {});
  const privacy = {
    telemetryEnabled: true,
    analyticsLogsEnabled: true,
    diagnosticReportsEnabled: true,
  };
  const options = { identity: { ...identity, userId: 'qa' }, privacy, diagnosticSubject: 'qa' };
  reports.configure(options);
  const signal = reports.sharingSignal(identity.token);
  assert.equal(signal.aborted, false);
  assert.equal(reports.sharingSignal('other'), undefined);
  reports.configure({ ...options, privacy: { ...privacy, diagnosticReportsEnabled: false } });
  assert.equal(signal.aborted, true);
  assert.equal(reports.sharingSignal(identity.token), undefined);
  reports.configure(options);
  assert.notEqual(reports.sharingSignal(identity.token), signal);
});
test('successful join produces no report, voice duplicates collapse and only this tunnel tracks Minecraft', async (t) => {
  const f = setup(t, () => Response.json(room));
  await start(f);
  t.mock.timers.tick(1200);
  assert.equal((await f.service.snapshot(identity)).state, 'joined');
  assert.equal(f.reports.length, 0);
  f.service.voiceHealth(true, false);
  f.service.voiceHealth(true, false);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].reason, 'VOICE_FAILED');
  assert.equal(f.service.observeLaunch({ host: '127.0.0.1', port: 1234 }), undefined);
  const launch = f.service.observeLaunch({ host: '127.0.0.1', port: 55372 });
  launch({ type: 'state', state: 'failed' });
  launch({ type: 'exit', code: 1 });
  assert.equal(f.reports.length, 2);
  assert.equal(f.reports[1].reason, 'MINECRAFT_FAILED');
  assert.equal(f.reports[1].version, 'Fabric 1.21.1 (0.16.10)');
  assert.notEqual(f.reports[0].reference, f.reports[1].reference);
});
test('duplicate failures are sampled and timelines bounded', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({});
  });
  const controller = new AbortController();
  const reporter = new WorldsReporter('http://127.0.0.1/unused');
  const trace = new WorldsTrace(reporter, 'fake', 'host', {
    clientVersion: '3.1.3',
    allowed: () => controller.signal,
  });
  for (let i = 0; i < 100; i++) trace.step('tunnel', 'RETRY');
  trace.report('tunnel', 'TIMEOUT');
  trace.report('tunnel', 'TIMEOUT');
  controller.abort();
  trace.report('socket', 'SOCKET_LOST');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].timeline.length, 32);
  assert.equal(calls[0].timeline[0].reason, 'STARTED');
});
