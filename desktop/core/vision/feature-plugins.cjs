'use strict';

const { z } = require('zod');
const { region } = require('../../contracts/view-contract.cjs');
const { visionError } = require('../../contracts/errors.cjs');

const signature = z.json();
const similarity = z.number().min(0).max(1);

// Plugins must treat their shared snapshot as read-only. An accidental pixel
// write cannot change the original used for built-in matches or previews.
const snapshots = new WeakMap();
function pluginFrame({ width, height, data, grayscale }) {
  if (!snapshots.has(data)) snapshots.set(data, new Uint8Array(data));
  return { width, height, data: snapshots.get(data), grayscale: !!grayscale };
}

function synchronous(value) {
  if (typeof value?.then === 'function') {
    // An accidental async implementation must not crash this worker on rejection.
    Promise.resolve(value).catch(() => {});
    throw new TypeError('特征算法必须同步执行');
  }
  return value;
}

function createAlgorithm({ id, entry, algorithm }) {
  // Load on demand and remember failures too, so an unused or broken plugin
  // cannot interfere with initialization of the other algorithms.
  let methods;
  function load() {
    if (methods === undefined) {
      methods = null;
      try {
        const { extract, match } = synchronous(require(entry));
        if (typeof extract === 'function' && typeof match === 'function') methods = { extract, match };
      } catch {
        // Report the unavailable plugin without leaking the module path.
      }
    }
    if (!methods) throw visionError('PLUGIN_UNAVAILABLE', '特征算法插件不可用：' + id);
    return methods;
  }

  return {
    algorithmId: id, version: algorithm.version, defaults: { searchMode: 'local', ...algorithm.defaults },
    extract(frame, samples, feature, params) {
      const { extract } = load();
      try {
        const metadata = structuredClone({ region: feature.region, searchRegion: feature.searchRegion, params });
        return signature.parse(synchronous(extract({ ...metadata, frame: pluginFrame(frame),
          samples: samples.map(pluginFrame) })));
      } catch {
        throw visionError('PLUGIN_FAILED', '特征算法插件提取失败：' + id);
      }
    },
    match(frame, feature, restrict, searchMode) {
      try {
        const { match } = load();
        const threshold = similarity.parse(feature.params.threshold ?? algorithm.defaults.threshold);
        const metadata = structuredClone({ feature, restrict, searchMode });
        const result = synchronous(match({ ...metadata, frame: pluginFrame(frame) }));
        const score = similarity.parse(result.score);
        if (score < threshold) return { status: 'miss', reason: 'below_threshold', score };
        return { status: 'matched', score, bounds: region.parse(result.bounds) };
      } catch {
        return { status: 'unavailable', reason: 'plugin_failed' };
      }
    },
  };
}

function createFeaturePlugins(features = []) {
  return new Map(features.map(plugin => [plugin.id, createAlgorithm(plugin)]));
}

module.exports = { createFeaturePlugins };
