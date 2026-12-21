'use strict';

const { parentPort, workerData } = require('node:worker_threads');

let controller;
parentPort.on('message', async request => {
  if (request.cancel) return controller?.abort();
  controller = new AbortController();
  try {
    const plugin = require(workerData.entry);
    const run = workerData.kind === 'view' ? plugin.recognize : plugin.collect;
    const value = await run({ ...request, signal: controller.signal });
    const json = JSON.stringify(value);
    if (!json || Buffer.byteLength(json) > 2 * 1024 * 1024) throw Error();
    parentPort.postMessage({ json, observedAt: Date.now() });
  } catch {
    // Don't return raw process errors, local paths, device output or secrets.
    parentPort.postMessage({ code: 'PLUGIN_FAILED' });
  } finally {
    controller = undefined;
  }
});
