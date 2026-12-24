'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');
const { listUsbDevices } = require('./transport.cjs');
const { readZipEntry } = require('./host-tools.cjs');

const exec = promisify(execFile);
const captureBundle = 'com.vibetesting.capture';

async function installHap(hdc, id, file, {
  run = exec, list = listUsbDevices, captureOnly = false,
} = {}) {
  if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.hap') {
    throw new Error('请选择有效的 HAP 安装包');
  }
  if (/(?:^|[-_.])unsigned(?:[-_.]|$)/i.test(path.basename(file))) {
    throw new Error('该 HAP 尚未签名。请在 DevEco Studio 配置调试签名，并重新构建');
  }
  let descriptor;
  try {
    const { stdout } = await readZipEntry(file, 'module.json', {
      run, timeout: 8000, maxBuffer: 256 * 1024,
    });
    descriptor = JSON.parse(stdout);
  } catch (error) {
    throw new Error('无法读取 HAP 模块信息，请选择有效的投屏采集应用安装包', { cause: error });
  }
  if (typeof descriptor?.app?.bundleName !== 'string' || !descriptor.module?.name) {
    throw new Error('HAP 缺少应用包名或模块信息');
  }
  if (captureOnly && (descriptor.app.bundleName !== captureBundle || descriptor.module.name !== 'entry')) {
    throw new Error('请选择氛围测试采集端的已签名 HAP（com.vibetesting.capture）');
  }
  if (!(await list(hdc)).some(device => device.id === id)) {
    throw new Error('设备已断开 USB 或尚未授权');
  }

  let output;
  let completed = false;
  try {
    const { stdout, stderr } = await run(hdc, ['-t', id, 'install', '-r', file], {
      timeout: 90_000, maxBuffer: 256 * 1024, windowsHide: true,
    });
    output = [stdout, stderr].filter(Boolean).join('\n');
    completed = true;
  } catch (error) {
    output = error.stderr?.trim() || error.stdout?.trim() || error.message;
  }
  const success = /(?:^|\bmsg:)\s*install bundle successfully\.\s*$/im.test(output);
  const failure = /\[(?:fail(?:ure)?|error)\]|\b(?:failed|failure|error:)\b/i.test(output);
  if (completed && success && !failure) return;

  const receipt = output.split(/\r?\n/)
    .filter(line => /app install path:/i.test(line))
    .map(line => /\bmsg:\s*(.*)/i.exec(line)?.[1])
    .filter(Boolean)
    .join(' · ');
  const detail = (receipt || output.trim()).slice(-600);
  let prefix = 'HDC 未确认安装成功';
  if (/\b9568413\b|device type is not supported/i.test(detail)) {
    prefix = 'HAP 不支持所选设备类型或缺少该设备所需的系统能力';
  } else if (/\b(?:sign|signature|signing|certificate|provision(?:ing)?)\b|签名/i.test(detail)) {
    prefix = '安装签名校验失败，请确认 HAP 的调试签名适用于这台设备';
  }
  throw new Error(detail ? prefix + ' · ' + detail : prefix);
}

function installCapture(hdc, id, file, options = {}) {
  return installHap(hdc, id, file, { ...options, captureOnly: true });
}

async function installAndLaunchCapture(hdc, id, file, {
  run = exec, list = listUsbDevices, onProgress = () => {},
} = {}) {
  await installCapture(hdc, id, file, { run, list });
  onProgress('应用已安装，正在设备上打开…');

  try {
    if (!(await list(hdc)).some(device => device.id === id)) {
      throw new Error('设备已断开 USB 或尚未授权');
    }
    const { stdout, stderr } = await run(hdc, [
      '-t', id, 'shell', 'aa', 'start', '-b', captureBundle, '-a', 'EntryAbility',
    ], { timeout: 8000, maxBuffer: 64 * 1024, windowsHide: true });
    const output = [stdout, stderr].filter(Boolean).join('\n').trim();
    if (!/^\s*start ability successfully\.?\s*$/im.test(output) ||
        /\[(?:fail(?:ure)?|error)\]|\b(?:failed|failure)\b|\berror\s*:/i.test(output)) {
      throw new Error(output || 'HDC 未确认应用已打开');
    }
  } catch (cause) {
    const response = cause.stderr?.trim() || cause.stdout?.trim() || cause.message || '';
    const locked = /\b10106102\b|screen is locked/i.test(response);
    const message = locked
      ? '应用已安装。请解锁设备，然后打开「氛围测试采集端」'
      : '应用已安装，但未能自动打开，请在设备上手动打开「氛围测试采集端」';
    const detail = response.slice(-400);
    const error = new Error(!locked && detail ? message + ' · ' + detail : message, { cause });
    error.code = 'CAPTURE_LAUNCH_FAILED';
    throw error;
  }
}

module.exports = { installCapture, installHap, installAndLaunchCapture, captureBundle };
