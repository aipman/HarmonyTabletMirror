'use strict';

const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { devEcoPaths } = require('./host-tools.cjs');

const exec = promisify(execFile);
const maxTreeBytes = 2 * 1024 * 1024;

async function collect({ deviceId, resourcesPath, signal }, run = exec) {
  signal?.throwIfAborted();
  if (typeof deviceId !== 'string' || !/^[A-Za-z0-9][\w.-]{0,159}$/.test(deviceId)) {
    throw new Error('请先连接鸿蒙 USB 设备');
  }
  const { hdc } = devEcoPaths({ resourcesPath });
  const target = ['-t', deviceId, 'shell'];
  const file = '/data/local/tmp/hmt-' + randomUUID() + '.json';

  async function shell(args, timeout, maxBuffer = 64 * 1024) {
    signal?.throwIfAborted();
    try {
      const { stdout } = await run(hdc, [...target, ...args], { signal, timeout, maxBuffer, windowsHide: true });
      signal?.throwIfAborted();
      return stdout;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === 'ENOENT') throw new Error('找不到 HDC，请检查鸿蒙设备插件或 HDC_PATH。');
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('鸿蒙组件树输出过大');
      if (error.killed) throw new Error('获取鸿蒙组件树超时');
      // HDC stderr and JSON parser errors may contain text from the device.
      throw new Error('无法获取鸿蒙组件树，请检查设备连接及 UiTest 支持情况');
    }
  }

  try {
    // The common UiTest syntax works without the optional newer API-level flags.
    const status = await shell(['uitest', 'dumpLayout', '-p', file], 5000);
    if (/\[fail\]|not found|unknown command|permission denied|usage:|failed|error/i.test(status)) {
      throw new Error('设备无法导出组件树，请检查 UiTest 支持情况');
    }
    const output = await shell(['cat', file], 3000, maxTreeBytes);
    let tree;
    try {
      tree = JSON.parse(output);
    } catch {
      throw new Error('无法解析鸿蒙组件树，请检查设备是否支持 UiTest');
    }
    if (!tree || typeof tree !== 'object') throw new Error('鸿蒙组件树格式异常');
    return tree;
  } finally {
    // Even a cancelled request may have created the dump. Never use a caller-supplied path.
    await run(hdc, [...target, 'rm', '-f', file], { timeout: 1500, maxBuffer: 4096, windowsHide: true })
      .catch(() => {});
  }
}

module.exports = { collect };
