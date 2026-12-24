'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const root = path.resolve(__dirname, '..');
const dist = path.resolve(root, process.env.HMT_RELEASE_DIR || 'dist');
const assets = path.join(dist, 'signing-assets');
const studio = process.env.DEVECO_HOME || '/Applications/DevEco-Studio.app/Contents';
const windows = process.argv.includes('--win-x64');
const windowsHost = process.platform === 'win32';
const platform = windows ? 'win32' : 'darwin';
const arch = windows ? 'x64' : process.env.HMT_MAC_ARCH || process.arch;
const hostTools = path.join(root, 'dist', 'host-tools');
const platformTools = path.join(hostTools, `${platform}-${arch}`);
const prebuiltAssets = process.argv.includes('--prebuilt-assets') || (windows && windowsHost);
const { name, version, productName, executableName } = require('../package.json');
const coreOnly = process.argv.includes('--core-only');
const withoutTree = process.argv.includes('--without-tree');
const pluginsOnly = process.argv.includes('--plugins-only');

function harmonyHostTools() {
  return require('../desktop/plugins/harmony-usb/host-tools.cjs');
}

function captureVersionLabels(device) {
  return ['base', 'zh'].map(locale => {
    const file = path.join(device, 'AppScope', 'resources', locale, 'element', 'string.json');
    const { string } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const label = string.find(item => item.name === 'pc_client_version')?.value;
    if (!label?.endsWith(' ' + version)) {
      throw new Error(`鸿蒙工程 ${locale} 语言的 PC 端版本资源必须对应 ${version}。`);
    }
    return label;
  });
}

function validateAssets() {
  const hap = path.join(assets, 'capture-unsigned.hap');
  const profile = path.join(assets, 'signing-project', 'build-profile.json5');
  if (!fs.existsSync(hap) || !fs.existsSync(profile)) {
    throw new Error('缺少 signing-assets。请用配有 DevEco Studio 的 Mac 执行 npm run prepare:signing，或复制当次发布生成的签名素材。');
  }
  if (!/['"]?signingConfigs['"]?\s*:\s*\[\s*\]/.test(fs.readFileSync(profile, 'utf8'))) {
    throw new Error('签名素材包含本地签名配置，请使用无凭据的发布模板。');
  }
  const readEntry = name => readArchiveEntry(hap, name);
  const expected = JSON.parse(fs.readFileSync(path.join(root, 'device/AppScope/app.json5'), 'utf8')).app;
  const template = JSON.parse(fs.readFileSync(path.join(assets, 'signing-project/AppScope/app.json5'), 'utf8')).app;
  if (template.bundleName !== expected.bundleName) {
    throw new Error(`签名工程的包名应为 ${expected.bundleName}，请重新生成签名素材。`);
  }
  const actual = JSON.parse(readEntry('module.json')).app;
  if (actual.bundleName !== expected.bundleName || actual.versionName !== expected.versionName ||
      actual.versionCode !== expected.versionCode) {
    throw new Error(`HAP 与当前采集端 ${expected.versionName} (${expected.versionCode}) 不一致，请重新生成签名素材。`);
  }
  const labels = captureVersionLabels(path.join(root, 'device'));
  const resources = readEntry('resources.index');
  if (!labels.every(label => resources.includes(Buffer.from(label)))) {
    throw new Error(`HAP 中的中英文 PC 端版本与 ${version} 不一致，请重新生成签名素材。`);
  }
}

function prepareAssets() {
  fs.mkdirSync(dist, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hmt-package-'));
  const staging = fs.mkdtempSync(path.join(dist, 'signing-assets-'));
  try {
    // Export the versioned tablet project so local IDE passwords and certificates never enter the app.
    const tar = path.join(scratch, 'device.tar');
    execFileSync('/usr/bin/git', ['archive', '--output', tar, 'HEAD', 'device'], { cwd: root });
    execFileSync('/usr/bin/tar', ['-xf', tar, '-C', scratch]);
    const device = path.join(scratch, 'device');
    const profile = fs.readFileSync(path.join(device, 'build-profile.json5'), 'utf8');
    if (!/['"]?signingConfigs['"]?\s*:\s*\[\s*\]/.test(profile)) {
      throw new Error('Git 中的平板工程包含签名配置，无法作为无凭据的发布模板。');
    }
    captureVersionLabels(device);
    fs.cpSync(device, path.join(staging, 'signing-project'), { recursive: true });
    execFileSync(path.join(device, 'build.sh'), [], {
      env: { ...process.env, DEVECO_HOME: studio }, stdio: 'inherit',
    });
    fs.copyFileSync(path.join(device, 'entry/build/default/outputs/default/entry-default-unsigned.hap'),
      path.join(staging, 'capture-unsigned.hap'));
    fs.rmSync(assets, { recursive: true, force: true });
    fs.renameSync(staging, assets);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function readArchiveEntry(archive, entry) {
  const { windowsSystemTool } = harmonyHostTools();
  const options = { maxBuffer: 8 * 1024 * 1024 };
  return windowsHost
    ? execFileSync(windowsSystemTool('tar.exe'), ['-xOf', archive, entry], options)
    : execFileSync('/usr/bin/unzip', ['-p', archive, entry], options);
}

function assertTargetBinary(file) {
  const data = fs.readFileSync(file);
  const expectedCpu = arch === 'arm64' ? 0x0100000c : 0x01000007;
  let matches = false;
  if (windows && data.length >= 64 && data.toString('ascii', 0, 2) === 'MZ') {
    const header = data.readUInt32LE(60);
    matches = header + 6 <= data.length && data.readUInt32LE(header) === 0x4550 &&
      data.readUInt16LE(header + 4) === 0x8664;
  } else if (!windows && data.length >= 8) {
    const magic = data.readUInt32BE(0);
    if (magic === 0xcffaedfe) matches = data.readUInt32LE(4) === expectedCpu;
    if (magic === 0xfeedfacf) matches = data.readUInt32BE(4) === expectedCpu;
    if (magic === 0xcafebabe || magic === 0xcafebabf) {
      const entrySize = magic === 0xcafebabf ? 32 : 20;
      const count = data.readUInt32BE(4);
      for (let index = 0; index < count && 8 + entrySize * (index + 1) <= data.length; index++) {
        if (data.readUInt32BE(8 + index * entrySize) === expectedCpu) matches = true;
      }
    }
  }
  if (!matches) throw new Error(`${path.basename(file)} 与发布目标 ${platform}-${arch} 的平台或架构不匹配。`);
}

function stageHdc(scratch) {
  const { macHdcFiles, windowsHdcFiles } = harmonyHostTools();
  const files = windows ? windowsHdcFiles : macHdcFiles;
  const defaultDir = path.join(platformTools, 'hdc');
  const candidates = windows ? [process.env.HDC_WINDOWS_DIR, defaultDir, path.join(root, 'dist', 'hdc')]
    : [process.env.HDC_MAC_DIR, defaultDir];
  const source = candidates.filter(Boolean).find(dir => files.every(file => fs.statSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile()));
  if (!source) {
    throw new Error(`缺少 ${platform}-${arch} 的 HDC。请将 ${files.join(' 和 ')} 放入 ${path.relative(root, defaultDir)}。`);
  }
  for (const file of files) assertTargetBinary(path.join(source, file));
  const destination = path.join(scratch, 'hdc');
  fs.mkdirSync(destination);
  for (const file of [...files, 'NOTICE.txt']) {
    const input = path.join(source, file);
    if (fs.existsSync(input)) fs.copyFileSync(input, path.join(destination, file));
  }
  if (!windows) fs.chmodSync(path.join(destination, files[0]), 0o755);
  return destination;
}

function stageTouchAgents(scratch) {
  const { touchAgentAssets } = require('../desktop/plugins/harmony-usb/touch-agent.cjs');
  const archive = process.env.HMT_UITEST_SDK || path.join(hostTools, 'hosScrcpy-1.0.18-beta.jar');
  if (!fs.existsSync(archive)) throw new Error(`缺少官方 HOScrcpy SDK：${archive}`);
  const destination = path.join(scratch, 'uitest');
  fs.mkdirSync(destination);
  for (const { name, digest } of Object.values(touchAgentAssets)) {
    const payload = readArchiveEntry(archive, name);
    if (createHash('sha256').update(payload).digest('hex') !== digest) {
      throw new Error(`UiTest 组件 ${name} 的 SHA-256 与支持版本不匹配。`);
    }
    fs.writeFileSync(path.join(destination, name), payload);
  }
  const license = readArchiveEntry(archive, 'META-INF/LICENSE.txt');
  fs.writeFileSync(path.join(destination, 'NOTICE.txt'), Buffer.concat([
    Buffer.from('HOScrcpy SDK: https://gitcode.com/OpenHarmonyToolkitsPlaza/HOScrcpy\n\n'), license,
  ]));
  return destination;
}

function zipWindowsPackage(output, scratch) {
  const archive = path.join(dist, `${executableName}-${version}-windows-x64.zip`);
  const temporary = path.join(scratch, path.basename(archive));
  if (windowsHost) {
    const { windowsSystemTool } = harmonyHostTools();
    execFileSync(windowsSystemTool('tar.exe'), [
      '-a', '-cf', temporary, '--options', 'zip:hdrcharset=UTF-8', '-C', path.dirname(output), path.basename(output),
    ]);
  } else {
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--norsrc', '--keepParent', output, temporary]);
  }
  fs.renameSync(temporary, archive);
  process.stdout.write(archive + '\n');
}

function stageDevEcoCli(scratch) {
  const destination = path.join(scratch, 'deveco-cli');
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('请通过 npm run package:win 或 npm run package:mac 构建。');
  execFileSync(process.execPath, [npmCli, 'install', '--prefix', destination, '--omit=dev',
    '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund', '--no-save',
    `--os=${platform}`, `--cpu=${arch}`,
    '@deveco/deveco-cli@1.3.1-stable'], { stdio: 'inherit' });
  return destination;
}

function stageSigningRuntime(scratch, hdc) {
  if (process.env.HMT_DEVECO_CLT_DIR) return stageCommandLineSigningRuntime(scratch, hdc);
  const source = path.join(platformTools, 'deveco-runtime');
  if (!fs.existsSync(source)) return undefined;
  const contents = windows ? source : path.join(source, 'Contents');
  const node = path.join(contents, windows ? 'tools/node/node.exe' : 'tools/node/bin/node');
  const java = path.join(contents, windows ? 'jbr/bin/java.exe' : 'jbr/Contents/Home/bin/java');
  for (const file of [node, java]) assertTargetBinary(file);
  for (const file of [windows ? 'product-info.json' : 'Info.plist',
    'sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar', 'tools/hvigor/hvigor-ohos-plugin/src/utils/decipher-util.js',
    'tools/hvigor/bin/hvigorw.js', 'tools/ohpm/bin/pm-cli.js']) {
    if (!fs.existsSync(path.join(contents, file))) throw new Error(`包内签名运行时缺少 ${file}`);
  }
  const destination = path.join(scratch, 'deveco-runtime');
  const target = windows ? destination : path.join(destination, 'Contents');
  const toolchains = 'sdk/default/openharmony/toolchains';
  const components = [windows ? 'product-info.json' : 'Info.plist', 'tools/node', 'tools/ohpm', 'tools/hvigor',
    'jbr', `${toolchains}/lib/hap-sign-tool.jar`];
  for (const entry of components) {
    fs.cpSync(path.join(contents, entry), path.join(target, entry), {
      recursive: true,
      verbatimSymlinks: true,
      filter: item => !/\.(?:p12|p7b|cer|csr)$/i.test(item),
    });
  }
  const sdkTools = path.join(target, toolchains);
  fs.cpSync(hdc, sdkTools, { recursive: true });
  return destination;
}

function stageCommandLineSigningRuntime(scratch, hdc) {
  const { missingSigningJavaModules } = harmonyHostTools();
  const source = path.resolve(process.env.HMT_DEVECO_CLT_DIR);
  if (!process.env.HMT_DEVECO_JAVA_HOME) {
    throw new Error('请用 HMT_DEVECO_JAVA_HOME 指定目标平台的 Java 运行时。');
  }
  const java = path.resolve(process.env.HMT_DEVECO_JAVA_HOME);
  const javaRoot = windows ? 'jbr' : 'jbr/Contents/Home';
  const toolchains = 'sdk/default/openharmony/toolchains';
  const signer = `${toolchains}/lib/hap-sign-tool.jar`;
  const metadata = 'sdk/default/sdk-pkg.json';
  const permissions = `${toolchains}/lib/PermissionDefinitions.json`;
  assertTargetBinary(path.join(source, windows ? 'tool/node/node.exe' : 'tool/node/bin/node'));
  assertTargetBinary(path.join(java, windows ? 'bin/java.exe' : 'bin/java'));
  const missingModules = missingSigningJavaModules(fs.readFileSync(path.join(java, 'release'), 'utf8'), windows);
  if (missingModules.length) throw new Error('签名所用的 Java 运行时缺少模块：' + missingModules.join(', '));
  for (const file of ['version.txt', 'ohpm/bin/pm-cli.js', 'hvigor/bin/hvigorw.js',
    'hvigor/hvigor-ohos-plugin/src/utils/decipher-util.js', signer, metadata, permissions]) {
    if (!fs.existsSync(path.join(source, file))) throw new Error(`Command Line Tools 缺少 ${file}`);
  }
  const target = path.join(scratch, 'deveco-runtime');
  const copyOptions = {
    recursive: true, verbatimSymlinks: true,
    filter: item => !/\.(?:p12|p7b|cer|csr)$/i.test(item),
  };
  for (const entry of ['version.txt', 'LICENSE.txt', 'NOTICE.txt', 'tool/node', 'ohpm', 'hvigor', signer, metadata, permissions]) {
    const input = path.join(source, entry);
    if (fs.existsSync(input)) fs.cpSync(input, path.join(target, entry), copyOptions);
  }
  fs.cpSync(java, path.join(target, javaRoot), copyOptions);
  fs.cpSync(hdc, path.join(target, toolchains), copyOptions);
  return target;
}

function desktopIgnores({ coreOnly, withoutTree }) {
  // Only ship the desktop runtime. Other local projects may contain private device data.
  const patterns = [/^\/(?!(?:desktop|node_modules|package\.json)(?:\/|$)).+/];
  if (coreOnly) patterns.push(/^\/desktop\/plugins(?:\/|$)/);
  else if (withoutTree) patterns.push(/^\/desktop\/plugins\/harmony-tree(?:\/|$)/);
  return patterns;
}

function copyResource(resource, destination) {
  const root = fs.realpathSync(resource);
  fs.cpSync(resource, destination, {
    recursive: true, dereference: true,
    filter(file) {
      const entry = fs.lstatSync(file);
      if (entry.isSymbolicLink()) {
        const target = fs.realpathSync(file);
        if (path.isAbsolute(fs.readlinkSync(file)) || !target.startsWith(root + path.sep) ||
            (fs.statSync(target).isDirectory() && path.resolve(file).startsWith(target + path.sep))) {
          throw new Error(`插件资源链接无效或超出目录：${file}`);
        }
      }
      const stat = entry.isSymbolicLink() ? fs.statSync(file) : entry;
      if (!stat.isFile() && !stat.isDirectory()) throw new Error(`不支持的插件资源类型：${file}`);
      return true;
    },
  });
}

function exportPlugins(output, resources, { withoutTree }) {
  function copyPlugin(name) {
    const source = path.join(root, 'desktop', 'plugins', name);
    const destination = path.join(output, name);
    fs.mkdirSync(destination, { recursive: true });
    for (const file of fs.readdirSync(source, { withFileTypes: true })) {
      if (file.name !== 'plugin.json' && !/^[\w-]+\.cjs$/.test(file.name)) continue;
      if (!file.isFile()) throw new Error('插件源码必须是普通文件：' + file.name);
      fs.copyFileSync(path.join(source, file.name), path.join(destination, file.name));
    }
    return destination;
  }
  const usb = copyPlugin('harmony-usb');
  if (!withoutTree) {
    const tree = copyPlugin('harmony-tree');
    // Installed plugins live in independent directories. Replace the development link.
    fs.copyFileSync(path.join(usb, 'host-tools.cjs'), path.join(tree, 'host-tools.cjs'));
  }
  for (const resource of resources) copyResource(resource, path.join(usb, 'resources', path.basename(resource)));
}

async function packageDesktop(extraResource) {
  const { packager } = await import('@electron/packager');
  return packager({
    dir: root, out: dist, platform, arch,
    electronZipDir: process.env.ELECTRON_ZIP_DIR,
    executableName,
    ...(windows ? { name: executableName, win32metadata: { ProductName: productName } }
      : { appBundleId: 'com.vibetesting.mac' }),
    asar: true, overwrite: true, extraResource,
    ignore: desktopIgnores({ coreOnly, withoutTree }),
  });
}

async function main() {
  const assetsOnly = process.argv.includes('--assets-only');
  if ([coreOnly, pluginsOnly, assetsOnly].filter(Boolean).length > 1) {
    throw new Error('--core-only、--plugins-only 和 --assets-only 不能同时使用。');
  }
  if (assetsOnly) return prepareAssets();
  if (!['x64', 'arm64'].includes(arch)) throw new Error(`不支持的桌面架构 ${arch}`);
  if (!coreOnly) {
    if (!prebuiltAssets) prepareAssets();
    validateAssets();
  }
  fs.mkdirSync(dist, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(dist, `${platform}-${arch}-package-`));
  try {
    const resources = [];
    if (!coreOnly) {
      const hdc = stageHdc(scratch);
      resources.push(assets, hdc, stageTouchAgents(scratch), stageDevEcoCli(scratch));
      const runtime = stageSigningRuntime(scratch, hdc);
      if (runtime) resources.push(runtime);
    }
    if (pluginsOnly) {
      const staged = path.join(scratch, 'plugins');
      exportPlugins(staged, resources, { withoutTree });
      const output = path.join(dist, `plugins-${platform}-${arch}`);
      fs.rmSync(output, { recursive: true, force: true });
      fs.renameSync(staged, output);
      process.stdout.write(output + '\n');
      return;
    }
    const [output] = await packageDesktop(resources);
    if (!windows && process.platform === 'darwin') {
      // Packager uses the CLI executable name for CFBundleDisplayName as well.
      const plist = path.join(output, productName + '.app', 'Contents', 'Info.plist');
      execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleDisplayName', '-string', productName, plist]);
    }
    for (const guide of ['使用说明.md', 'USAGE.en.md']) {
      fs.copyFileSync(path.join(root, guide), path.join(output, guide));
    }
    const launcher = windows ? 'hmt-view.cmd' : 'hmt-view';
    // Keep hmt-view alongside the new CLI for existing automation.
    for (const target of [windows ? name + '.cmd' : name, launcher]) {
      fs.copyFileSync(path.join(root, 'scripts', launcher), path.join(output, target));
      if (!windows) fs.chmodSync(path.join(output, target), 0o755);
    }
    process.stdout.write(output + '\n');
    if (windows) zipWindowsPackage(output, scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { desktopIgnores, exportPlugins };
