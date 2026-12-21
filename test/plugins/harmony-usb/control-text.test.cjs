'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const test = require('node:test');

test('passes the text as one quoted device shell argument and observes cancellation', async t => {
  const originalExec = childProcess.execFile;
  const exec = t.mock.fn((_file, _args, _options, callback) => {
    callback(null, { stdout: 'No Error', stderr: '' });
  });
  childProcess.execFile = exec;
  t.after(() => { childProcess.execFile = originalExec; });
  const { sendText } = require('../../../desktop/plugins/harmony-usb/control.cjs');
  const controller = new AbortController();
  const input = '  绝对演绎 O\'Neil & "$HOME"\n第二行  ';
  await sendText('hdc', 'TEST-USB', input, controller.signal);
  const [file, args, options] = exec.mock.calls[0].arguments;
  assert.equal(file, 'hdc');
  assert.deepEqual(args, ['-t', 'TEST-USB', 'shell',
    'uitest uiInput text \'  绝对演绎 O\'\\\'\'Neil & "$HOME"\n第二行  \'']);
  assert.equal(options.signal, controller.signal);

  controller.abort();
  await assert.rejects(sendText('hdc', 'TEST-USB', input, controller.signal), { name: 'AbortError' });
  await assert.rejects(sendText('hdc', 'TEST-USB', '中文\0'), /文字/);
  await assert.rejects(sendText('hdc', 'TEST-USB; echo', input), /设备/);
  assert.equal(exec.mock.callCount(), 1);
});
