'use strict';

const { execFile, spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify, stripVTControlCharacters } = require('node:util');
const { captureBundle, installAndLaunchCapture } = require('./install.cjs');
const { signingLayout } = require('./host-tools.cjs');

const exec = promisify(execFile);

function npmCliEntry(directory) {
  return path.join(directory, 'node_modules', '@deveco', 'deveco-cli', 'dist', 'cli.js');
}

function bundledCliEntry(resourcesPath) {
  return resourcesPath && npmCliEntry(path.join(resourcesPath, 'deveco-cli'));
}

function cliPath(platform, resourcesPath) {
  const custom = process.env.DEVECO_CLI_PATH;
  if (custom) return custom;
  const bundled = bundledCliEntry(resourcesPath);
  if (bundled && existsSync(bundled)) return bundled;
  if (platform === 'win32') {
    const prefixes = [
      process.env.npm_config_prefix,
      process.env.APPDATA && path.join(process.env.APPDATA, 'npm'),
      ...(process.env.PATH || '').split(path.delimiter),
    ];
    return prefixes.filter(Boolean).map(npmCliEntry).find(existsSync) || 'devecocli.exe';
  }
  const installed = [
    path.join(os.homedir(), '.local/share/vibe-testing/deveco-cli/node_modules/.bin/devecocli'),
    path.join(os.homedir(), '.local/share/harmony-tablet-mirror/deveco-cli/node_modules/.bin/devecocli'),
    path.join(os.homedir(), '.local/bin/devecocli'),
    '/opt/homebrew/bin/devecocli',
    '/usr/local/bin/devecocli',
  ];
  return installed.find(file => existsSync(file)) || 'devecocli';
}

function cliInvocation(file, args, studio, platform, resourcesPath, clt) {
  const { node, java, javaHome } = signingLayout(studio, platform === 'win32', clt);
  const toolPaths = [path.dirname(node)];
  if (platform !== 'win32') toolPaths.push('/opt/homebrew/bin', '/usr/local/bin');
  const env = {
    ...process.env,
    DEVECO_CLI_STUDIO_PATH: studio,
    DEVECO_CLI_DISABLE_TELEMETRY: '1',
    DEVECO_CLI_DISABLE_UPDATE: 'all',
    PATH: [...toolPaths, process.env.PATH].filter(Boolean).join(path.delimiter),
  };
  if (clt) {
    delete env.DEVECO_CLI_STUDIO_PATH;
    env.DEVECO_CLI_CLT_PATH = clt;
    if (existsSync(java)) env.JAVA_HOME = javaHome;
  }
  if (platform === 'win32' && path.basename(file).toLowerCase() === 'devecocli.cmd') {
    file = npmCliEntry(path.dirname(file));
  }
  if (/\.js$/i.test(file)) {
    if (file !== bundledCliEntry(resourcesPath) && existsSync(node)) return [node, [file, ...args], env];
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    return [process.execPath, [file, ...args], env];
  }
  return [file, args, env];
}

async function runTool(file, args, { cwd, env, timeout = 10_000 } = {}) {
  const { stdout, stderr } = await exec(file, args, { cwd, env, timeout, maxBuffer: 512 * 1024, windowsHide: true });
  return stripVTControlCharacters([stdout, stderr].join('\n')).trim();
}

function browserLogin(file, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      signal: AbortSignal.any([AbortSignal.timeout(600_000), ...(options.signal ? [options.signal] : [])]),
    });
    let prompted = false;
    let seen = '';
    function read(chunk) {
      if (prompted) return;
      seen = (seen + stripVTControlCharacters(chunk.toString())).slice(-2000);
      if (/Press Enter to open browser for login|按.*回车.*浏览器/i.test(seen)) {
        prompted = true;
        child.stdin.end('\n');
      }
    }
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve();
      else reject(new Error('华为账号未完成授权，请完成浏览器中的登录后重试。'));
    });
  });
}

function cliError(error) {
  if (error.code === 'ENOENT') {
    return new Error('找不到华为 DevEco CLI。请使用包含 DevEco CLI 的完整客户端，或安装官方 CLI 1.3.0 及以上版本。');
  }
  return error;
}

function generationError(error) {
  if (error.code === 'ENOENT') return cliError(error);
  const output = stripVTControlCharacters([error.stdout, error.stderr].filter(Boolean).join('\n'));
  if (/(?:NoClassDefFoundError|ClassNotFoundException):\s+java[./]beans[./]/i.test(output)) {
    return Object.assign(new Error('HAP 签名所用的 Java 缺少 java.desktop 模块，无法生成调试密钥。请更新客户端。'),
      { code: 'HAP_JAVA_MODULES' });
  }
  if (/missing devices|no devices available/i.test(output)) {
    return new Error('华为账号下没有可用于调试的设备。请在 HarmonyOS 开发者中心注册当前 USB 设备后重试。');
  }
  if (/AppGallery Connect permissions? for the current team|do not have the AppGallery Connect permission/i.test(output)) {
    return new Error('当前华为团队账号没有生成调试签名的权限。请切换账号或联系团队管理员。');
  }
  if (/failed to add the profile|failed to download the profile/i.test(output)) {
    return new Error('调试证书流程已进入 Profile 阶段，但华为未能生成或下载调试 Profile。');
  }
  return new Error('华为未能生成调试签名。请检查账号权限、设备连接和签名服务。');
}

async function accountStatus({ studio, clt, platform = process.platform, resourcesPath, cli = cliPath(platform, resourcesPath) }, { run = runTool } = {}) {
  try {
    const [file, args, env] = cliInvocation(cli, ['auth', 'status'], studio, platform, resourcesPath, clt);
    const result = await run(file, args, { env });
    return /(?:Current user|当前用户)\s*[:：]/i.test(result);
  } catch (error) {
    if (error.code === 'ENOENT') throw cliError(error);
    throw new Error('无法查询华为账号状态，请检查 DevEco CLI 版本和网络。');
  }
}

async function loginHuawei(options, { run = runTool, login = browserLogin } = {}) {
  const { studio, clt, platform = process.platform } = options;
  const cli = options.cli || cliPath(platform, options.resourcesPath);
  if (await accountStatus({ ...options, cli }, { run })) return;
  try {
    const [file, args, env] = cliInvocation(cli, ['auth', 'login'], studio, platform, options.resourcesPath, clt);
    await login(file, args, { env, cwd: options.cwd, signal: options.signal });
    if (!await accountStatus({ ...options, cli }, { run })) {
      throw new Error('登录未完成');
    }
  } catch (error) {
    if (error.code === 'ENOENT') throw cliError(error);
    throw new Error('未确认华为账号登录。请在浏览器完成授权，检查网络后重试。');
  }
}

function parseConnectedTargets(output) {
  return output.split(/\r?\n/).flatMap(line => {
    const match = /^\s*(\S+)\s+(\S+)\s+Connected(?:\s|$)/i.exec(line);
    return match ? [{ serial: match[1], transport: match[2].toLowerCase() }] : [];
  });
}

function connectedTargets(output) {
  return [...new Set(parseConnectedTargets(output).map(({ serial }) => serial))];
}

function isLocalEmulator({ serial, transport }) {
  return transport === 'tcp' && /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(serial);
}

async function identifyTarget(hdc, id, run, requireOnlyPhysicalDevice) {
  if (typeof id !== 'string' || !/^[a-z0-9][\w.-]{0,159}$/i.test(id)) {
    throw new Error('请选择 USB 设备。');
  }
  const targets = parseConnectedTargets(await run(hdc, ['list', 'targets', '-v']));
  if (!targets.some(({ serial, transport }) => serial === id && transport === 'usb')) {
    throw new Error('选中的 USB 设备已断开或尚未授权。');
  }
  if (requireOnlyPhysicalDevice && targets.some(entry => entry.serial !== id && !isLocalEmulator(entry))) {
    throw new Error('生成调试签名时请只连接选中的 USB 真机。本地模拟器可以保持连接。');
  }
  const response = await run(hdc, ['-t', id, 'shell', 'bm', 'get', '-u']);
  const udid = /\b[a-f0-9]{64}\b/i.exec(response);
  if (!udid) throw new Error('无法读取选中设备的 UDID，请确认已开启 USB 调试。');
  return udid[0].toLowerCase();
}

async function signAndInstall({
  input, template, state, studio, clt, platform = process.platform, resourcesPath, cli = cliPath(platform, resourcesPath),
  hdc, id, localProject, signal, onProgress = () => {},
  authorizeGeneration = async () => false,
}, {
  run = runTool,
  login = browserLogin,
  checkSigningTools = () => require('./hap-signing.cjs').signingTools(studio, platform === 'win32', clt),
  sign = options => require('./hap-signing.cjs').signHap(options),
  install = installAndLaunchCapture,
} = {}) {
  // In development, signing assets may still be from the previous release.
  const manifest = await fs.readFile(path.join(template, 'AppScope', 'app.json5'), 'utf8')
    .then(JSON.parse).catch(() => null);
  if (manifest?.app?.bundleName !== captureBundle) {
    throw new Error('采集端签名工程与当前包名不匹配，请更新鸿蒙 USB 插件。开发模式请执行 npm run prepare:signing。');
  }
  const udid = await identifyTarget(hdc, id, run, false);
  // DevEco profiles and their project templates are bound to one app bundle.
  // Leave the legacy project's materials in place for older desktop releases.
  const bundleState = path.join(state, captureBundle);
  const deviceFolder = path.join(bundleState, createHash('sha256').update(udid).digest('hex'));
  const project = path.join(bundleState, 'project');
  const hash = createHash('sha256').update(await fs.readFile(input)).digest('hex');
  const cache = path.join(deviceFolder, hash + '.hap');
  const cacheExpiry = cache + '.expiry';
  const ready = path.join(bundleState, 'material-ready');
  await fs.mkdir(deviceFolder, { recursive: true, mode: 0o700 });

  async function provision() {
    if (await identifyTarget(hdc, id, run, true) !== udid) throw new Error('选中的设备已变化。');
    await checkSigningTools();
    onProgress('请在浏览器完成华为账号授权…');
    await loginHuawei({ cli, studio, clt, platform, resourcesPath, signal }, { run, login });
    if (!await authorizeGeneration(captureBundle)) return false;
    if (await identifyTarget(hdc, id, run, true) !== udid) throw new Error('选中的设备已变化。');

    onProgress('正在为选中的设备生成调试签名材料…');
    if (!existsSync(project)) await fs.cp(template, project, { recursive: true, errorOnExist: true, force: false });
    try {
      const [file, args, env] = cliInvocation(cli, ['signature', 'generate', '--product', 'default'], studio, platform, resourcesPath, clt);
      await run(file, args, {
        cwd: project, env, timeout: 180_000,
      });
    } catch (error) {
      throw generationError(error);
    }
    if (await identifyTarget(hdc, id, run, true) !== udid) throw new Error('选中的设备已变化。');
    return true;
  }

  const expiry = Number(await fs.readFile(cacheExpiry, 'utf8').catch(() => 0));
  if (!existsSync(cache) || !(expiry > Date.now())) {
    const existing = existsSync(ready);
    const temporary = path.join(deviceFolder, randomUUID() + '.hap');
    const signOriginal = signingProject => {
      onProgress('正在签署随软件提供的 HAP…');
      return sign({ studio, clt, project: signingProject, input, output: temporary, udid });
    };
    try {
      let result;
      let usedLocal = false;
      if (!existing && localProject && existsSync(path.join(localProject, 'build-profile.json5'))) {
        try {
          result = await signOriginal(localProject);
          usedLocal = true;
        } catch {
          // The local IDE material may belong to another device, bundle, or expired profile.
          await fs.rm(temporary, { force: true });
        }
      }
      if (!usedLocal) {
        if (!existing && !await provision()) return false;
        try {
          result = await signOriginal(project);
        } catch (error) {
          if (!existing || !['HAP_PROFILE_DEVICE', 'HAP_PROFILE_EXPIRED'].includes(error.code)) throw error;
          if (!await provision()) return false;
          result = await signOriginal(project);
        }
        await fs.writeFile(ready, '', { mode: 0o600 });
      }
      await fs.rename(temporary, cache);
      await fs.writeFile(cacheExpiry, String(result?.expiresAt || 0), { mode: 0o600 });
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  if (await identifyTarget(hdc, id, run, false) !== udid) throw new Error('选中的设备已变化，已停止安装。');
  onProgress('正在通过 USB 安装到选中的设备…');
  await install(hdc, id, cache, { onProgress });
  return true;
}

module.exports = { accountStatus, loginHuawei, signAndInstall, connectedTargets };
