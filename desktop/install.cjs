'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');
const { listUsbDevices } = require('./transport.cjs');

const exec = promisify(execFile);
const captureBundle = 'com.harmonytabletmirror.capture';

async function installCapture(hdc, id, file, { run = exec, list = listUsbDevices } = {}) {
  if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.hap') {
    throw new Error('请选择投屏采集应用的 HAP 安装包');
  }
  if (/(?:^|[-_.])unsigned(?:[-_.]|$)/i.test(path.basename(file))) {
    throw new Error('该 HAP 尚未签名。请在 DevEco Studio 配置调试签名，并重新构建');
  }
  let descriptor;
  try {
    const { stdout } = await run('/usr/bin/unzip', ['-p', file, 'module.json'], {
      timeout: 8000, maxBuffer: 256 * 1024,
    });
    descriptor = JSON.parse(stdout);
  } catch (error) {
    throw new Error('无法读取 HAP 模块信息，请选择有效的投屏采集应用安装包', { cause: error });
  }
  if (descriptor?.app?.bundleName !== captureBundle || descriptor.module?.name !== 'entry') {
    throw new Error('请选择本工具箱对应的投屏采集应用 HAP');
  }
  if (!(await list(hdc)).some(device => device.id === id)) {
    throw new Error('平板已断开 USB 或尚未授权');
  }

  let output;
  let completed = false;
  try {
    const { stdout, stderr } = await run(hdc, ['-t', id, 'install', '-r', file], {
      timeout: 90_000, maxBuffer: 256 * 1024,
    });
    output = [stdout, stderr].filter(Boolean).join('\n');
    completed = true;
  } catch (error) {
    output = error.stderr?.trim() || error.stdout?.trim() || error.message;
  }
  const success = /(?:^|\bmsg:)\s*install bundle successfully\.\s*$/im.test(output);
  const failure = /\[(?:fail(?:ure)?|error)\]|\b(?:failed|failure|error:)\b/i.test(output);
  if (completed && success && !failure) return;

  const detail = output.trim().slice(-600);
  const prefix = /sign|certificate|provision|签名/i.test(detail)
    ? '安装签名校验失败，请确认 HAP 的调试签名适用于这台平板'
    : 'HDC 未确认安装成功';
  throw new Error(detail ? prefix + ' · ' + detail : prefix);
}

module.exports = { installCapture, captureBundle };
