const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { connect } = require('node:net');
const { once } = require('node:events');
const { test } = require('node:test');
const { Agent, getGlobalDispatcher, setGlobalDispatcher } = require('./core-worker-http/node_modules/undici');
const { createCoreWorkerDispatcher } = require('../dist/main/minecraft/core-worker-http.js');

test('continues downloading Mojang Java modules from the last received byte after a disconnect', async (t) => {
  const modules = Buffer.alloc(512 * 1024);
  for (let index = 0; index < modules.length; index++) {
    modules[index] = (index >> 11) % 251;
  }
  const sha1 = createHash('sha1').update(modules).digest('hex');
  const stops = [64 * 1024, 192 * 1024, modules.length];
  const ranges = [];
  const server = createServer((request, response) => {
    const range = request.headers.range;
    ranges.push(range);
    const start = Number(/^bytes=(\d+)-/.exec(range ?? '')?.[1] ?? 0);
    const stop = stops[ranges.length - 1] ?? modules.length;
    response.writeHead(range ? 206 : 200, {
      'content-length': modules.length - start,
      etag: '"java-runtime-fixture"',
      ...(range ? { 'content-range': `bytes ${start}-${modules.length - 1}/${modules.length}` } : {}),
    });
    if (stop === modules.length) {
      response.end(modules.subarray(start));
    } else {
      response.write(modules.subarray(start, stop), () => {
        setTimeout(() => response.destroy(), 25);
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const agent = new Agent({
    connect(_options, callback) {
      // Route Mojang's test URL to the local fixture. No external traffic or TLS changes.
      const socket = connect(server.address().port, '127.0.0.1');
      socket.once('connect', () => callback(null, socket));
    },
  });
  const originalDispatcher = getGlobalDispatcher();
  setGlobalDispatcher(createCoreWorkerDispatcher(agent));
  t.after(async () => {
    setGlobalDispatcher(originalDispatcher);
    await agent.destroy();
    server.close();
    await once(server, 'close');
  });

  const response = await fetch(`https://piston-data.mojang.com/v1/objects/${sha1}/modules`, {
    signal: AbortSignal.timeout(8_000),
  });
  assert.equal(response.status, 200);
  assert.equal(Number(response.headers.get('content-length')), modules.length);
  const downloaded = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash('sha1').update(downloaded).digest('hex'), sha1);
  assert.deepEqual(ranges, [
    undefined,
    `bytes=${stops[0]}-${modules.length - 1}`,
    `bytes=${stops[1]}-${modules.length - 1}`,
  ]);
});
