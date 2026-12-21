'use strict';

const { Worker } = require('node:worker_threads');
const { z } = require('zod');
const { visionError } = require('../../contracts/errors.cjs');

const viewResult = z.strictObject({
  matches: z.array(z.strictObject({
    viewId: z.string().min(1).max(120),
    similarity: z.number().finite().min(0).max(1),
  })).max(128),
  data: z.json().optional(),
});

// A trusted extension can use Node APIs. Workers isolate latency and failures,
// not permissions. Send metadata by default and share a separate snapshot only
// among extensions that explicitly requested RGBA.
function runner(plugin) {
  let worker, cancel;
  const retiring = new Set();
  let closed = false;
  function run(input, signal) {
    signal?.throwIfAborted();
    if (closed) throw visionError('CANCELLED', '视图操作已取消');
    if (cancel) return { status: 'error', code: 'PLUGIN_BUSY' };
    if (!worker) {
      const spawned = new Worker(require.resolve('./frame-plugin-worker.cjs'), {
        workerData: { entry: plugin.entry, kind: plugin.kind },
      });
      // A timer or unhandled rejection can still fail after collect returned.
      const discard = () => { if (worker === spawned) worker = undefined; };
      spawned.on('error', discard);
      spawned.once('exit', discard);
      worker = spawned;
    }
    const current = worker;
    current.ref();
    return new Promise(resolve => {
      function complete(result) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        current.off('message', receive);
        current.off('error', crashed);
        current.off('exit', crashed);
        current.unref();
        cancel = undefined;
        resolve(result);
      }
      function stop(code) {
        worker = undefined;
        if (current.threadId !== -1) {
          // Give cooperative plugins a chance to abort a subprocess and clean up.
          // The caller returns immediately, but shutdown waits for outstanding cleanup.
          const cleanup = new Promise(resolve => {
            const end = () => void current.terminate();
            const deadline = setTimeout(end, 1700);
            current.once('exit', () => { clearTimeout(deadline); resolve(); });
            current.once('message', end);
            current.postMessage({ cancel: true });
          });
          retiring.add(cleanup);
          cleanup.then(() => retiring.delete(cleanup));
        }
        complete({ status: 'error', code });
      }
      function receive({ json, code, observedAt }) {
        if (code) return complete({ status: 'error', code });
        try { complete({ status: 'ok', value: JSON.parse(json), observedAt }); }
        catch { complete({ status: 'error', code: 'INVALID_RESULT' }); }
      }
      const crashed = () => stop('PLUGIN_FAILED');
      const abort = () => stop('CANCELLED');
      const timer = setTimeout(() => stop('PLUGIN_TIMEOUT'), plugin.timeoutMs);
      cancel = abort;
      current.once('message', receive);
      current.once('error', crashed);
      current.once('exit', crashed);
      signal?.addEventListener('abort', abort, { once: true });
      try { current.postMessage(input); } catch { crashed(); }
    });
  }
  async function close() {
    closed = true;
    cancel?.();
    await Promise.all([...retiring, worker?.terminate()]);
  }
  return { run, close };
}

function addCandidates(result, candidates) {
  if (!candidates.length) return;
  const byId = new Map(result.matches.map(item => [item.viewId, item]));
  for (const { pluginId, viewId, similarity } of candidates) {
    const previous = byId.get(viewId);
    byId.set(viewId, { ...previous, viewId, similarity: Math.max(previous?.similarity ?? 0, similarity),
      needsReview: true, plugins: [...new Set([...(previous?.plugins ?? []), pluginId])] });
  }
  result.matches = [...byId.values()].sort((a, b) => b.similarity - a.similarity);
  const ids = [...new Set([...(result.candidates ?? []), ...byId.keys()])];
  // Extra evidence can add candidates but never resolve ambiguity or supply
  // an executable tap. Automated actions still perform their own strict checks.
  if (ids.length > 1 || result.status === 'ambiguous') {
    result.status = 'ambiguous';
    result.candidates = ids;
    delete result.viewId;
    delete result.bounds;
    delete result.matchFeature;
  } else {
    result.status = 'matched';
    result.viewId = ids[0];
  }
  delete result.reason;
  result.needsReview = true;
}

function createFrameContext({ providers = [], currentSession, resourcesPath, isCurrent }) {
  const runners = new Map(providers.map(p => [p.id, runner(p)]));

  function select(ids, options = {}) {
    const selected = new Set(ids ?? runners.keys());
    for (const p of providers) if (selected.has(p.id)) for (const dep of p.requires) selected.add(dep);
    if ([...selected].some(id => !runners.has(id)) || Object.keys(options).some(id => !selected.has(id))) {
      throw visionError('PLUGIN_UNAVAILABLE', '请求的上下文或视图插件未启用、与设备不匹配或未选中');
    }
    return providers.filter(p => selected.has(p.id)).sort((a, b) => Number(a.kind === 'view') - Number(b.kind === 'view'));
  }

  async function enrich({ selected, options = {}, frame, result, views, signal }) {
    const { frameId, capturedAt, width, height } = frame;
    const meta = { frameId, capturedAt, width, height };
    const deviceId = currentSession?.()?.id;
    const extensions = {};
    const candidates = [];
    const pages = views.map(({ viewId, appId, name, description, viewType }) =>
      ({ viewId, appId, name, description: description ?? '', viewType: viewType ?? 'page' }));
    const known = new Set(pages.map(view => view.viewId));
    let pixels;
    function check() {
      signal?.throwIfAborted();
      if (!isCurrent(frame)) throw visionError('SESSION_CHANGED', '采集上下文时设备或画面方向已发生变化');
    }
    for (const plugin of selected) {
      check();
      const { id, kind, requires } = plugin;
      if (requires.some(key => extensions[key]?.status !== 'ok')) {
        extensions[id] = { status: 'error', code: 'DEPENDENCY_FAILED' };
        continue;
      }
      if (plugin.pixels && !pixels) {
        const { data } = require('./view-pixels.cjs').decode(frame);
        pixels = new Uint8Array(new SharedArrayBuffer(data.byteLength));
        pixels.set(data);
      }
      const input = { frame: plugin.pixels ? { ...meta, data: pixels } : meta,
        deviceId, resourcesPath, recognition: result, options: options[id] ?? {} };
      if (kind === 'view') {
        input.views = pages;
        input.extensions = Object.fromEntries(requires.map(key => [key, extensions[key]]));
      }
      // Device queries can observe a later instant than the original image.
      const startedAt = Date.now();
      const output = await runners.get(id).run(input, signal);
      check();
      extensions[id] = { ...output, startedAt };
      if (kind !== 'view' || output.status !== 'ok') continue;
      const parsed = viewResult.safeParse(output.value);
      if (!parsed.success || parsed.data.matches.some(item => !known.has(item.viewId))) {
        extensions[id] = { status: 'error', code: 'INVALID_RESULT' };
        continue;
      }
      for (const match of parsed.data.matches) candidates.push({ ...match, pluginId: id });
    }
    const visual = { status: result.status, matches: result.matches, ...(result.viewId && { viewId: result.viewId }) };
    addCandidates(result, candidates);
    result.context = { ...meta, visual, extensions };
  }
  return { select, enrich, close: () => Promise.all([...runners.values()].map(r => r.close())) };
}

module.exports = { createFrameContext };
