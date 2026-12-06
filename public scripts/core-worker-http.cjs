const { Agent, interceptors, setGlobalDispatcher } = require('undici');

function createCoreWorkerDispatcher(agent = new Agent()) {
  return agent.compose((dispatch) => {
    const resume = interceptors.retry({
      methods: ['GET'],
      maxRetries: 32,
      minTimeout: 200,
      maxTimeout: 1_000,
      errorCodes: ['UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'ECONNRESET', 'EPIPE'],
    })(dispatch);

    return (options, handler) => {
      // The core verifies Mojang's SHA-1 after writing this file. Keep the stream
      // alive across interruptions so the core can verify it without losing progress.
      if (
        options.method === 'GET' &&
        options.origin.toString() === 'https://piston-data.mojang.com' &&
        /^\/v1\/objects\/[a-f0-9]{40}\/modules$/.test(options.path)
      ) {
        return resume({ ...options, bodyTimeout: 4_000 }, handler);
      }
      return dispatch(options, handler);
    };
  });
}

function configureCoreWorkerHttp() {
  // Keep native fetch and its Web API types, but use the fixed HTTP parser in this worker.
  // https://github.com/nodejs/undici/issues/5360
  setGlobalDispatcher(createCoreWorkerDispatcher());
}

module.exports = { configureCoreWorkerHttp, createCoreWorkerDispatcher };
