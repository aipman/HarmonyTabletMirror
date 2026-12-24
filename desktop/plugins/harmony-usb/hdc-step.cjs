'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { validateDeviceId } = require('./control.cjs');

const exec = promisify(execFile);
const identifier = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_.]{0,199}$/.test(value);
const error = (code, message) => Object.assign(new Error(message), { code });

// An exported plugin can be used without Vibe Testing's schemas. Build the exact
// device command here; neither a shell string nor a target comes from the step.
function commandArguments(args) {
  const count = args && typeof args === 'object' ? Object.keys(args).length : 0;
  switch (args?.command) {
    case 'start_app':
      if (count === 3 && identifier(args.bundleName) && identifier(args.abilityName)) {
        return ['aa', 'start', '-b', args.bundleName, '-a', args.abilityName];
      }
      break;
    case 'stop_app':
      if (count === 2 && identifier(args.bundleName)) return ['aa', 'force-stop', args.bundleName];
      break;
    case 'list_apps':
      if (count === 1) return ['bm', 'dump', '-a'];
      break;
    case 'device_model':
      if (count === 1) return ['param', 'get', 'const.product.model'];
      break;
  }
  throw error('INVALID_ARGUMENT', 'HDC 步骤命令或参数无效');
}

async function runHdcStep(hdcPath, deviceId, args, signal, run = exec) {
  validateDeviceId(deviceId);
  const command = commandArguments(args);
  if (signal?.aborted) throw error('CANCELLED', 'HDC 步骤已取消');
  let result;
  try {
    result = await run(hdcPath, ['-t', deviceId, 'shell', ...command], {
      timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024, signal,
    });
  } catch (cause) {
    if (signal?.aborted) throw error('CANCELLED', 'HDC 步骤已取消');
    if (cause.killed || cause.code === 'ETIMEDOUT') throw error('HDC_TIMEOUT', 'HDC 步骤执行超时');
    throw error('HDC_FAILED', 'HDC 步骤执行失败，请检查设备连接');
  }
  if (signal?.aborted) throw error('CANCELLED', 'HDC 步骤已取消');
  // HDC can exit with code zero even when the command failed on the device.
  const output = (result.stdout ?? '').trim();
  const message = [output, result.stderr].join('\n');
  if (/\[(?:fail(?:ed|ure)?|error)\]|\berror\s*:|^\s*(?:usage\s*:|permission denied|unknown command|failed\b)|\sfailed\b/im.test(message) ||
      (args.command === 'start_app' && !/^\s*start ability successfully\.?\s*$/im.test(message)) ||
      (args.command === 'stop_app' && !/^\s*force stop process successfully\.?\s*$/im.test(message)) ||
      (args.command === 'device_model' && !output)) {
    throw error('HDC_FAILED', '设备未能执行 HDC 步骤，请检查应用名称和权限');
  }
  return { output: output.slice(0, 4096), truncated: output.length > 4096 };
}

module.exports = { runHdcStep };
