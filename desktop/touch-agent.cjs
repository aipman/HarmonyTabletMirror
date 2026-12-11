'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readZipEntry } = require('./host-tools.cjs');
const agent = '/data/local/tmp/agent.so';
const missing = /no such file or directory/i;

// The selected variants and hashes come from DevEco Studio's screen-mirroring hosScrcpy 1.0.20-beta archive.
const touchAgentAssets = {
  x86: {
    name: 'uitest_agent_x86_1.1.12.so',
    digest: 'b7aee90fa38ea2ee79b2b91a2add750e27a3e0bb7c3e0dcea0e837a99c9d7563',
  },
  arm51: {
    name: 'uitest_agent_1.1.3.so',
    digest: 'aa9b11f0bf7d2118f3fa323f1bf3961c19ebe12bdf544a90dc0f6ccdd72b482b',
  },
  arm513: {
    name: 'uitest_agent_1.1.5.so',
    digest: 'bae4d731f0ffdb6fe9079083a387f142a55cb7c7faaf5550185fc055f31e1d6a',
  },
  arm60: {
    name: 'uitest_agent_1.1.12.so',
    digest: 'ae00607958c2e73624319b3066dc427111b2b8224fb292909c8563f686a6ab2c',
  },
  armCurrent: {
    name: 'uitest_agent_1.2.3.so',
    digest: '5dfbaca7e274a85bece8f225148ceb759b94d7319b956b9a7ea40d37944e4a9b',
  },
};

function digest(content) {
  return createHash('sha256').update(content).digest('hex');
}

function unavailable(message) {
  return Object.assign(new Error(message), { code: 'TOUCH_AGENT_UNAVAILABLE' });
}

function compareVersion(version, reference) {
  const index = version.findIndex((number, position) => number !== reference[position]);
  return index === -1 ? 0 : version[index] - reference[index];
}

function selectAgent(architecture, output) {
  const value = output.match(/(?:^|\s)(\d+\.\d+\.\d+\.\d+)(?:\s|$)/)?.[1];
  const version = value?.split('.').map(Number);
  if (!version || compareVersion(version, [4, 1, 4, 0]) < 0) {
    throw unavailable('设备的 UiTest 版本暂不支持自动配置连续触控');
  }
  if (architecture === 'x86_64') return touchAgentAssets.x86;
  if (architecture !== 'aarch64' && architecture !== 'arm64') throw unavailable(`暂不支持设备架构 ${architecture}`);
  if (compareVersion(version, [5, 1, 1, 2]) <= 0) return touchAgentAssets.arm51;
  if (compareVersion(version, [5, 1, 1, 3]) === 0) return touchAgentAssets.arm513;
  if (compareVersion(version, [6, 0, 2, 1]) <= 0) return touchAgentAssets.arm60;
  return touchAgentAssets.armCurrent;
}

async function loadOfficialAgent(studio, spec, resourcesPath) {
  if (resourcesPath) {
    const bundled = await fs.readFile(path.join(resourcesPath, 'uitest', spec.name)).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (bundled) {
      if (digest(bundled) === spec.digest) return bundled;
      throw unavailable(`包内 UiTest 连续触控组件 ${spec.name} 校验失败`);
    }
  }
  const directory = typeof studio === 'string' && path.isAbsolute(studio)
    ? path.join(studio, 'plugins/screen-mirroring/lib')
    : null;
  if (directory) {
    const entries = await fs.readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of entries.filter(name => /^hosScrcpy-.*\.jar$/i.test(name)).sort()) {
      const archive = path.join(directory, name);
      const { stdout } = await readZipEntry(archive, spec.name, {
        encoding: 'buffer', timeout: 5000, maxBuffer: 4 * 1024 * 1024,
      }).catch(() => ({}));
      if (stdout && digest(stdout) === spec.digest) return stdout;
    }
  }
  throw unavailable(`本机 DevEco Studio 中没有可校验的官方 UiTest 连续触控组件 ${spec.name}`);
}

async function fileExists(shell, name) {
  try {
    const output = await shell('ls', name);
    if (output === name) return true;
    if (missing.test(output)) return false;
  } catch (error) {
    if (missing.test(error.message)) return false;
    throw error;
  }
  throw new Error('无法确认设备上的 UiTest 连续触控组件是否存在');
}

async function checkIdle(shell) {
  if (await shell('pidof', 'uitest')) throw new Error('设备上的 UiTest 正在运行，暂时无法自动配置连续触控');
}

async function ensureTouchAgent({ hdcPath, deviceId, run, studio, resourcesPath }, { loadAgent = loadOfficialAgent } = {}) {
  if (!/^[a-zA-Z0-9][\w.-]{0,159}$/.test(deviceId)) throw new Error('USB 设备标识无效');
  const target = (...args) => run(hdcPath, ['-t', deviceId, ...args]);
  const shell = (...args) => target('shell', ...args);
  if (await fileExists(shell, agent)) return { installed: false };
  await checkIdle(shell);
  const architecture = await shell('uname', '-m');
  const version = await shell('uitest', '--version');
  const payload = await loadAgent(studio, selectAgent(architecture, version), resourcesPath);
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'hmt-uitest-'));
  const local = path.join(temporary, 'agent.so');
  const staged = `/data/local/tmp/hmt-uitest-${randomUUID()}.so`;
  let attemptedTransfer = false;
  try {
    await fs.writeFile(local, payload, { mode: 0o600 });
    attemptedTransfer = true;
    await target('file', 'send', local, staged);
    const checksum = (await shell('sha256sum', staged)).split(/\s+/, 1)[0];
    if (checksum !== digest(payload)) throw unavailable('设备上的 UiTest 连续触控组件校验失败');
    await shell('chmod', '644', staged);
    if (await fileExists(shell, agent)) return { installed: false };
    await checkIdle(shell);
    const output = await shell('mv', '-n', '-T', staged, agent);
    if (output) throw new Error(output);
    if (!await fileExists(shell, agent)) throw new Error('设备上的 UiTest 连续触控组件未成功安装');
    // A concurrent installer may win; mv -n leaves our staged file in place when it skips the move.
    return { installed: !await fileExists(shell, staged) };
  } finally {
    if (attemptedTransfer) await shell('rm', '-f', staged).catch(() => {});
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

module.exports = { ensureTouchAgent, loadOfficialAgent, touchAgentAssets };
