'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { extract } = require('../../../desktop/core/vision/view-matching.cjs');

const kind = 'example.pixel';
const region = { x: 0.25, y: 0.25, width: 0.125, height: 0.125 };
const screen = { x: 0, y: 0, width: 1, height: 1 };
const frame = { width: 32, height: 32, mime: 'image/rgba', data: Buffer.alloc(32 * 32 * 4, 255) };
const builtIn = extract(frame, [], { featureId: 'builtin', kind: 'color', role: 'required', region });
const saved = { featureId: 'custom', kind, region, aspect: 1, role: 'required', signature: 255,
  algorithmId: kind, algorithmVersion: 2, params: { threshold: 0.75 } };

async function matcher(t, source) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hmt-feature-'));
  const entry = path.join(dir, 'index.cjs');
  await writeFile(entry, source);
  const features = [{ kind: 'feature', id: kind, name: 'Pixel', version: '1.0.0', entry,
    algorithm: { version: 2, defaults: { threshold: 0.75, options: { channel: 0, delta: 4 } }, parameters: {} } }];
  const worker = new Worker(require.resolve('../../../desktop/core/vision/view-worker.cjs'), { workerData: { features } });
  t.after(async () => {
    await worker.terminate();
    await rm(dir, { recursive: true, force: true });
  });
  return async (operation, args) => {
    const reply = once(worker, 'message');
    worker.postMessage({ operation, args: { frame, ...args } });
    const [{ value, error }] = await reply;
    if (error) throw Object.assign(new Error(error.message), error);
    return value;
  };
}

test('worker extracts a versioned JSON signature and tests the current decoded frame', async t => {
  const run = await matcher(t, `
    exports.extract = ({ frame, samples, params }) =>
      [frame.data[params.options.channel], samples[0].data[0], samples.length, params.options.delta];
    exports.match = ({ frame, feature, restrict, searchMode }) =>
      frame.data[0] === feature.signature[0] && searchMode === 'local'
        ? { score: 0.75, bounds: restrict, ignore() {} } : { score: 0.5 };
  `);
  const black = { ...frame, data: Buffer.alloc(frame.data.length) };
  const { feature } = await run('extract', { samples: [black], feature: {
    kind, region, params: { options: { delta: 1 } },
  } });
  assert.equal(feature.algorithmId, kind);
  assert.equal(feature.algorithmVersion, 2);
  assert.deepEqual(feature.signature, [255, 0, 1, 1]);
  assert.equal(feature.params.threshold, 0.75);
  assert.equal(feature.params.searchMode, 'local');
  const hit = await run('test', { feature });
  assert.equal(hit.status, 'matched');
  assert.deepEqual(hit.bounds, region);
  for (const invalid of [{ algorithmVersion: 1 }, { algorithmId: 'example.other' }]) {
    assert.equal((await run('test', { feature: { ...feature, ...invalid } })).status, 'unavailable');
  }
  const miss = await run('test', { feature, frame: black, searchMode: 'auto' });
  assert.equal(miss.status, 'miss');
  assert.equal(miss.reason, 'below_threshold');
  assert.equal(miss.searchStage, 'full');
});

test('the host enforces local, full and same-row restrictions on plugin matches', async t => {
  const run = await matcher(t, `
    exports.extract = () => 0;
    exports.match = ({ feature }) => ({ score: 1, bounds: feature.signature });
  `);
  const other = { ...region, y: 0.75 };
  const target = { ...saved, signature: other, targetId: 'button', params: { ...saved.params, searchMode: 'full' } };
  assert.equal((await run('test', { feature: target, searchMode: 'local' })).status, 'miss');
  const retry = await run('test', { feature: target, searchMode: 'auto' });
  assert.equal(retry.status, 'matched');
  assert.equal(retry.searchStage, 'full');
  assert.deepEqual(retry.searchedRegion, screen);
  const anchor = { ...saved, signature: region, featureId: 'anchor', targetId: 'row' };
  const options = { views: [{ viewId: 'home', features: [builtIn, anchor, target] }],
    viewId: 'home', targetId: 'button' };
  assert.equal((await run('locate', options)).status, 'matched');
  assert.equal((await run('locate', { ...options, sameRowAs: 'row' })).status, 'unrecognized');
});

test('bad plugin results and mutations cannot turn into hits or corrupt built-in recognition', async t => {
  const run = await matcher(t, `
    exports.extract = ({ params }) => params.options.bad ? { bad: NaN } : 0;
    exports.match = ({ frame, feature }) => {
      frame.data.fill(0);
      if (feature.signature === 'throw') throw new Error('oops');
      if (feature.signature === 'async') return Promise.reject(new Error('async'));
      return feature.signature;
    };
  `);
  const { feature } = await run('extract', { samples: [], feature: { kind, region } });
  assert.equal(feature.signature, 0);
  const probe = await run('probe', { references: [], samples: [],
    features: [{ kind, region, params: { options: { bad: true } } }, { kind: 'color', region }] });
  assert.deepEqual(probe.results.map(item => item.status), ['unavailable', 'tested']);
  for (const signature of ['throw', 'async', null, { score: NaN }, { score: 1.1, bounds: region },
    { score: 1 }, { score: 1, bounds: { ...region, width: 0 } }, { score: 1, bounds: { ...region, y: -1 } }]) {
    const result = await run('test', { feature: { ...saved, signature } });
    assert.equal(result.status, 'unavailable');
  }
  const views = [{ viewId: 'home', features: [{ ...saved, signature: 'throw' }, builtIn] }];
  const result = await run('recognize', { views, diagnostics: true });
  assert.deepEqual(result.diagnostics[0].evidence.map(item => item.status), ['unavailable', 'matched']);
});

test('plugin calls reuse pixels within a frame and cannot loosen the host threshold or search window', async t => {
  const run = await matcher(t, `
    let pixels;
    exports.extract = () => 1;
    exports.match = ({ frame, feature, restrict }) => {
      if (feature.featureId === 'first') pixels = frame.data;
      if (feature.featureId === 'second' && pixels !== frame.data) throw new Error('duplicate snapshot');
      feature.params.threshold = 0;
      restrict.width = 0.75;
      return { score: 0.5, bounds: feature.signature };
    };
  `);
  const base = { ...saved, signature: region, params: { threshold: 0.5, searchMode: 'local' } };
  const views = [{ viewId: 'home', features: [
    { ...base, featureId: 'first', params: {} },
    { ...base, featureId: 'second' },
    { ...base, featureId: 'third', signature: { ...region, x: 0.5 } },
  ] }];
  const { diagnostics } = await run('recognize', { views, diagnostics: true });
  const [first, second, third] = diagnostics[0].evidence;
  assert.equal(first.reason, 'below_threshold');
  assert.equal(second.status, 'matched');
  assert.equal(third.reason, 'outside_search');
});

test('a missing plugin, a failed load or an incompatible version leaves legacy features usable', async t => {
  const run = await matcher(t, 'throw new Error("unavailable");');
  for (const feature of [saved, { ...saved, kind: 'example.missing', algorithmId: 'example.missing' },
    { ...saved, algorithmVersion: 1 }, { ...saved, algorithmId: builtIn.algorithmId, algorithmVersion: 1 }]) {
    assert.equal((await run('test', { feature })).status, 'unavailable');
  }
  await assert.rejects(run('extract', { samples: [], feature: { kind, region } }), { code: 'PLUGIN_UNAVAILABLE' });
  assert.equal((await run('test', { feature: builtIn })).status, 'matched');
});
