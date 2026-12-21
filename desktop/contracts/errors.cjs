'use strict';

function visionError(code, message) {
  return Object.assign(new Error(message), { code });
}

function signalCheck(signal) {
  if (signal?.aborted) throw visionError('CANCELLED', '视图操作已取消');
}

module.exports = { visionError, signalCheck };
