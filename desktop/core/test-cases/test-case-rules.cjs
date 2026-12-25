'use strict';

const { visionError } = require('../../contracts/errors.cjs');

// Saving, importing and running a case must agree on what verifies one step.
function checkBoundSequence(steps, previousCount) {
  const last = steps.at(-1);
  if (!(last?.type === 'assert_frame' || (last?.type === 'recognize_view' && last.viewId) ||
      (last?.type === 'execute_step' && last.linkId))) {
    throw visionError('TEST_CASE_UNVERIFIED', '绑定的序列必须以画面断言、指定视图识别或跳转校验结束');
  }
  const count = previousCount + steps.length;
  if (count > 128) throw visionError('INVALID_ARGUMENT', '测试用例的自动化指令总数不能超过 128 条');
  return count;
}

module.exports = { checkBoundSequence };
