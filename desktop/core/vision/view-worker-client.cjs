'use strict';

const { Worker } = require('node:worker_threads');
const { visionError, signalCheck } = require('../../contracts/errors.cjs');

// Own the worker lifecycle here so view operations only depend on run and close.
function createMatcher(features) {
  let worker;
  let finish;
  function run(operation, args, signal) {
    signalCheck(signal);
    if (finish) throw visionError('BUSY', '正在进行其他视图识别，请稍后重试');
    if (!worker) {
      const spawned = new Worker(require.resolve('./view-worker.cjs'), { workerData: { features } });
      const discard = () => { if (worker === spawned) worker = undefined; };
      spawned.on('error', discard);
      spawned.once('exit', discard);
      worker = spawned;
    }
    const current = worker;
    current.ref();
    return new Promise((resolve, reject) => {
      function stop(error) {
        worker = undefined;
        void current.terminate();
        finish(error);
      }
      function onAbort() {
        stop(visionError('CANCELLED', '视图操作已取消'));
      }
      function onMessage({ error, value }) {
        if (error) finish(visionError(error.code, error.message));
        else finish(null, value);
      }
      function onError() {
        stop(visionError('MATCH_FAILED', '视图识别工作线程退出'));
      }
      const timeout = setTimeout(
        () => stop(visionError('BUDGET_EXCEEDED', '视图识别超时，请缩小搜索范围或减少样本')),
        operation === 'probe' ? 60_000 : 18_000,
      );
      finish = (error, value) => {
        clearTimeout(timeout);
        current.removeListener('message', onMessage);
        current.removeListener('error', onError);
        current.removeListener('exit', onError);
        signal?.removeEventListener('abort', onAbort);
        current.unref();
        finish = undefined;
        if (error) reject(error);
        else resolve(value);
      };
      current.once('message', onMessage);
      current.once('error', onError);
      current.once('exit', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        current.postMessage({ operation, args });
      } catch (error) {
        finish(error);
      }
    });
  }

  async function close() {
    if (!worker) return;
    const current = worker;
    worker = undefined;
    finish?.(visionError('CANCELLED', '视图操作已取消'));
    await current.terminate();
  }
  return { run, close };
}

module.exports = { createMatcher };
