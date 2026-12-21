const assert = require('node:assert/strict');
const { test } = require('node:test');
const { TouchInput } = require('../../../desktop/plugins/harmony-usb/touch-input.cjs');

test('starts touch on down and delivers curved moves before up', async () => {
  const calls = [];
  const input = new TouchInput(async (...event) => calls.push(event));
  input.push('down', 10, 20);
  await input.flush();
  assert.deepEqual(calls, [['down', 10, 20]]);
  input.push('move', 30, 20);
  await input.flush();
  input.push('move', 30, 50);
  await input.flush();
  input.push('up', 40, 60);
  await input.flush();
  assert.deepEqual(calls.slice(1), [['move', 30, 20], ['move', 30, 50], ['up', 40, 60]]);
});

test('slow device keeps newest unsent move and releases exactly once on blur', async () => {
  const calls = [];
  let acknowledge;
  const delayed = new Promise(resolve => { acknowledge = resolve; });
  const input = new TouchInput(async (...event) => {
    calls.push(event);
    if (event[0] === 'down') await delayed;
  });
  input.push('down', 0, 0);
  input.push('move', 1, 1);
  input.push('move', 2, 2);
  input.release();
  input.release();
  acknowledge();
  await input.flush();
  assert.deepEqual(calls, [['down', 0, 0], ['move', 2, 2], ['up', 2, 2]]);
});

test('ignores orphan events and reports a broken connection once', async () => {
  const errors = [];
  const calls = [];
  const input = new TouchInput(async (...event) => {
    calls.push(event);
    throw new Error('gone');
  }, error => errors.push(error.message));
  input.push('move', 2, 2);
  input.push('up', 2, 2);
  input.push('down', 3, 3);
  input.push('up', 3, 3);
  await input.flush();
  input.push('down', 4, 4);
  assert.deepEqual(calls, [['down', 3, 3]]);
  assert.deepEqual(errors, ['gone']);
});
