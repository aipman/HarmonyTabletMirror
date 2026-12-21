'use strict';

const { visionError } = require('../../contracts/errors.cjs');

// Both verified links and stored sequences can authorize input based on a frame.
function assertFresh(frame) {
  const age = Date.now() - frame.capturedAt;
  if (!frame.frameId || !Number.isFinite(age) || age < -100 || age > 1500) {
    throw visionError('STALE_FRAME', '识别画面已过期，请重新采集');
  }
}

module.exports = { assertFresh };
