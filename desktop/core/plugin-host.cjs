'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { z } = require('zod');
const { pluginId, pluginManifest } = require('../contracts/plugin-contract.cjs');
const { visionError } = require('../contracts/errors.cjs');
const { algorithms } = require('./vision/view-matching.cjs');

const stateSchema = z.strictObject({
  installed: z.record(pluginId, z.uuid()),
  enabled: z.array(pluginId),
  retired: z.array(z.uuid()),
});
const builtins = algorithms.map(({ algorithmId: id, kind, version }) =>
  ({ id, name: kind, kind: 'feature', version: String(version), source: 'builtin', enabled: true, active: true }));
const invalid = message => visionError('INVALID_PLUGIN', message);

async function readPlugin(dir, source) {
  const stat = await fs.lstat(path.join(dir, 'plugin.json'));
  if (!stat.isFile() || stat.size > 65536) throw invalid('插件清单无效');
  const parsed = pluginManifest.safeParse(JSON.parse(await fs.readFile(path.join(dir, 'plugin.json'), 'utf8')));
  if (!parsed.success && parsed.error.issues[0].code !== 'custom') throw parsed.error;
  if (!parsed.success || builtins.some(item => item.id === parsed.data.id)) {
    throw invalid('插件类型、依赖或算法声明无效');
  }
  const p = parsed.data;
  const entry = path.join(dir, p.entry);
  if (!(await fs.lstat(entry)).isFile()) throw invalid('插件入口必须是独立文件');
  return { ...p, source, entry };
}

function checkCancelled(signal) {
  if (signal?.aborted) throw visionError('CANCELLED', '插件操作已取消');
}

// MCP installs require desktop confirmation before accessing the chosen directory.
async function copyPlugin(from, to, signal) {
  const source = await fs.realpath(from);
  const root = await fs.realpath(path.dirname(to));
  if (!path.isAbsolute(from) || source === root || root.startsWith(source + path.sep) ||
      source.startsWith(root + path.sep) || source === path.parse(source).root) throw invalid('请选择独立的插件目录');
  await fs.cp(source, to, {
    recursive: true, force: false, errorOnExist: true,
    async filter(file) {
      checkCancelled(signal);
      const info = await fs.lstat(file);
      if (!info.isFile() && !info.isDirectory()) throw invalid('插件目录不能包含链接或特殊文件');
      return !['.git', '.env'].includes(path.basename(file));
    },
  });
  checkCancelled(signal);
  const plugin = await readPlugin(to, 'installed');
  if (!plugin.entry.endsWith('.cjs')) {
    // Only erasable TypeScript syntax. Emit a normal CommonJS module once at
    // install time, so recognition and worker startup need no TS compiler.
    const { stripTypeScriptTypes } = require('node:module');
    const js = stripTypeScriptTypes(await fs.readFile(plugin.entry, 'utf8'));
    const compiled = 'hmt-entry.cjs';
    await fs.writeFile(path.join(to, compiled), js, { flag: 'wx' });
    const data = JSON.parse(await fs.readFile(path.join(to, 'plugin.json'), 'utf8'));
    await fs.writeFile(path.join(to, 'plugin.json'), JSON.stringify({ ...data, entry: compiled }));
    plugin.entry = path.join(to, compiled);
  }
  return plugin;
}

const unsupported = () => { throw visionError('UNSUPPORTED_DEVICE', '请安装或启用支持该操作的设备插件并重启客户端'); };
function adaptDevice(provider = {}) {
  const bind = (target, key, fallback) => typeof target[key] === 'function' ? target[key].bind(target) : fallback;
  const actions = { disconnect: async () => ({ disconnected: true }), focusKeyboard() {}, touch: () => false,
    keyboardInput: () => false, releaseInput: async () => {} };
  for (const key of [...Object.keys(actions), 'connect', 'control', 'retryTouch', 'tap', 'longPress', 'swipe', 'keyboard',
    'inputText', 'systemKey', 'installHap', 'installSignedCapture', 'signInstallCapture', 'authorizeHuawei']) {
    actions[key] = bind(provider.actions ?? {}, key, actions[key] ?? unsupported);
  }
  return {
    actions, maxInputTextLength: provider.maxInputTextLength,
    supportedActions: new Set(Object.keys(actions).filter(key => typeof provider.actions?.[key] === 'function')),
    listDevices: bind(provider, 'listDevices', async () => []),
    currentSession: bind(provider, 'currentSession', () => undefined),
    withInput: bind(provider, 'withInput', unsupported),
    requestCapture: bind(provider, 'requestCapture'),
    validateKeyCode: bind(provider, 'validateKeyCode'),
    close: bind(provider, 'close', async () => {}),
  };
}

async function createPluginHost({ root, bundled = path.join(__dirname, '../plugins') }) {
  const catalog = new Map();
  const failures = [];
  const config = path.join(root, 'plugins.json');
  async function register(dir, source, expectedId) {
    try {
      const plugin = await readPlugin(dir, source);
      const previous = catalog.get(plugin.id);
      // A profile can move from the core distribution to the full package.
      // Keep its explicitly installed copy until it is removed and restarted.
      if ((previous && !(source === 'installed' && previous.source === 'bundled' && previous.kind === plugin.kind)) ||
          (expectedId && plugin.id !== expectedId)) throw invalid('插件标识冲突');
      catalog.set(plugin.id, plugin);
    } catch {
      failures.push({ id: expectedId ?? path.basename(dir), name: expectedId ?? path.basename(dir),
        source, kind: 'unknown', active: false, enabled: false, error: '无法读取插件清单或入口' });
    }
  }
  const folders = await fs.readdir(bundled, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const folder of folders) {
    if (folder.isDirectory()) await register(path.join(bundled, folder.name), 'bundled');
  }
  let state, configurationError;
  try {
    state = stateSchema.parse(JSON.parse(await fs.readFile(config, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') configurationError = '无法读取插件配置。已停用所有可选插件，下次保存时将先备份 plugins.json。';
    const device = !configurationError && [...catalog.values()].find(p => p.kind === 'device');
    state = { installed: {}, enabled: device ? [device.id] : [], retired: [] };
  }
  for (const [id, folder] of Object.entries(state.installed)) {
    await register(path.join(root, folder), 'installed', id);
  }
  state.enabled = state.enabled.filter(id => catalog.has(id));

  async function commit(next, signal) {
    checkCancelled(signal);
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    if (configurationError) await fs.copyFile(config, config + '.bak-' + randomUUID(), fs.constants.COPYFILE_EXCL);
    const temp = config + '.' + randomUUID();
    await fs.writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    try {
      checkCancelled(signal);
      await fs.rename(temp, config);
    } catch (error) {
      await fs.rm(temp, { force: true });
      throw error;
    }
    configurationError = undefined;
    state = next;
  }
  // An active worker may still need package files. Reclaim only retired IDs
  // after a fresh start, never directories chosen by the caller.
  if (state.retired.length) {
    const used = new Set(Object.values(state.installed));
    const retired = [];
    for (const folder of state.retired) {
      if (!used.has(folder)) {
        try { await fs.rm(path.join(root, folder), { recursive: true, force: true }); }
        catch { retired.push(folder); }
      }
    }
    if (retired.length < state.retired.length) await commit({ ...state, retired });
  }

  // Freeze the runtime selection until restart, including during a test run.
  const boot = new Set(state.enabled);
  const runtime = [...catalog.values()].filter(p => boot.has(p.id));
  let device = runtime.find(p => p.kind === 'device');
  const errors = new Map();
  function eligible(p) {
    return !errors.has(p.id) && (!p.device || p.device === device?.id) &&
      p.requires.every(id => runtime.some(dep => dep.kind === 'context' && dep.id === id && eligible(dep)));
  }
  function list() {
    const enabled = new Set(state.enabled);
    const plugins = [...catalog.values()].map(p => {
      const { id, name, version, kind, source, requires, device } = p;
      const active = boot.has(id) && eligible(p);
      const error = errors.get(id) ?? (enabled.has(id) && boot.has(id) && !active ? '需要启用匹配的设备或依赖插件' : undefined);
      return { id, name, version, kind, source, active, enabled: enabled.has(id), requires,
        ...(device && { device }), ...(error && { error }) };
    });
    return { plugins: [...builtins, ...plugins, ...failures], activeDevice: device?.id ?? null,
      nextDevice: state.enabled.find(id => catalog.get(id)?.kind === 'device') ?? null,
      ...(configurationError && { configurationError }),
      restartRequired: enabled.size !== boot.size || [...enabled].some(id => !boot.has(id)) };
  }
  function select(id, enabled, kind) {
    const ids = state.enabled.filter(key => key !== id && !(enabled && kind === 'device' && catalog.get(key)?.kind === 'device'));
    if (enabled) ids.push(id);
    return ids;
  }
  let pending = Promise.resolve();
  function change(signal, operation) {
    const next = pending.then(async () => {
      checkCancelled(signal);
      const pluginId = await operation();
      return { ...list(), pluginId };
    });
    pending = next.catch(() => {});
    return next;
  }
  return {
    list,
    get features() { return runtime.filter(p => p.kind === 'feature' && eligible(p)); },
    get enrichers() { return runtime.filter(p => ['view', 'context'].includes(p.kind) && eligible(p)); },
    deviceResources(fallback) {
      return device?.source === 'installed' ? path.join(path.dirname(device.entry), 'resources') : fallback;
    },
    createDevice(options) {
      if (!device) return adaptDevice();
      try {
        const listeners = new Set();
        let previewPaused = false;
        const provider = require(device.entry).createDevice({
          ...options,
          onEvent(name, payload) {
            // Gate both tracks before Electron IPC. Session events and the
            // output service continue even when no local decoder is running.
            if (!previewPaused || (name !== 'video' && name !== 'audio')) options?.onEvent?.(name, payload);
            for (const listener of listeners) listener(name, payload);
          },
        });
        if (!provider || ['listDevices', 'currentSession', 'close'].some(k => typeof provider[k] !== 'function') ||
            !provider.actions) throw invalid('无效的设备接口');
        return {
          ...adaptDevice(provider),
          pausePreview(paused) { previewPaused = paused; },
          replayPreview(payload) {
            if (!previewPaused) options?.onEvent?.('video', payload);
          },
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        };
      } catch {
        errors.set(device.id, '设备插件启动失败');
        device = undefined;
        return adaptDevice();
      }
    },
    install({ directory }, signal) {
      return change(signal, async () => {
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        const folder = randomUUID();
        const dir = path.join(root, folder);
        try {
          const info = await readPlugin(directory, 'installed');
          if (catalog.has(info.id) || state.installed[info.id] || boot.has(info.id)) throw invalid('插件已存在，请先卸载并重启客户端');
          const p = await copyPlugin(directory, dir, signal);
          if (p.id !== info.id) throw invalid('插件清单已变化');
          await commit({ ...state, installed: { ...state.installed, [p.id]: folder }, enabled: select(p.id, true, p.kind) }, signal);
          catalog.set(p.id, p);
          return p.id;
        } catch (error) {
          await fs.rm(dir, { recursive: true, force: true });
          checkCancelled(signal);
          if (error.code === 'INVALID_PLUGIN') throw error;
          throw invalid('安装失败，请检查插件清单、入口文件和目录权限');
        }
      });
    },
    enable({ id, enabled }, signal) {
      return change(signal, async () => {
        const p = catalog.get(id);
        if (!p) throw invalid('未找到可切换的插件');
        await commit({ ...state, enabled: select(id, enabled, p.kind) }, signal);
        return id;
      });
    },
    remove({ id }, signal) {
      return change(signal, async () => {
        const folder = state.installed[id];
        if (!folder) throw invalid('仅允许卸载本地安装的插件');
        const installed = { ...state.installed };
        delete installed[id];
        await commit({ installed, enabled: state.enabled.filter(key => key !== id), retired: [...state.retired, folder] }, signal);
        catalog.delete(id);
        const index = failures.findIndex(p => p.id === id);
        if (index !== -1) failures.splice(index, 1);
        return id;
      });
    },
  };
}

module.exports = { createPluginHost };
