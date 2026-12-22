'use strict';

const { ChildProcess } = require('node:child_process');

// Windows does not execute a shebang. Keep a real child process, including
// argv, stdio and cancellation, and supply Node only for this fixture path.
function launchWithNode(t, fixture, prefix = [fixture]) {
  if (process.platform !== 'win32') return;
  const { spawn } = ChildProcess.prototype;
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    if (options.file === fixture) {
      options.file = process.execPath;
      options.args = [process.execPath, ...prefix, ...options.args.slice(1)];
    }
    return spawn.call(this, options);
  });
}

module.exports = { launchWithNode };
