'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { windowsHdcFiles, windowsSystemTool } = require('../desktop/host-tools.cjs');

const root = path.resolve(__dirname, '..');
const dist = path.resolve(root, process.env.HMT_RELEASE_DIR || 'dist');
const assets = path.join(dist, 'signing-assets');
const studio = process.env.DEVECO_HOME || '/Applications/DevEco-Studio.app/Contents';
const windows = process.argv.includes('--win-x64');
const windowsHost = process.platform === 'win32';
const prebuiltAssets = process.argv.includes('--prebuilt-assets') || (windows && windowsHost);
const { version } = require('../package.json');

function validateAssets() {
  const hap = path.join(assets, 'capture-unsigned.hap');
  const profile = path.join(assets, 'signing-project', 'build-profile.json5');
  if (!fs.existsSync(hap) || !fs.existsSync(profile)) {
    throw new Error('缺少 signing-assets。请用配有 DevEco Studio 的 Mac 执行 npm run prepare:signing，或复制当次发布生成的签名素材。');
  }
  if (!/['"]?signingConfigs['"]?\s*:\s*\[\s*\]/.test(fs.readFileSync(profile, 'utf8'))) {
    throw new Error('签名素材包含本地签名配置，请使用无凭据的发布模板。');
  }
  const readEntry = name => windowsHost
    ? execFileSync(windowsSystemTool('tar.exe'), ['-xOf', hap, name])
    : execFileSync('/usr/bin/unzip', ['-p', hap, name]);
  const expected = JSON.parse(fs.readFileSync(path.join(root, 'device/AppScope/app.json5'), 'utf8')).app;
  const actual = JSON.parse(readEntry('module.json')).app;
  if (actual.bundleName !== expected.bundleName || actual.versionName !== expected.versionName ||
      actual.versionCode !== expected.versionCode) {
    throw new Error(`HAP 与当前采集端 ${expected.versionName} (${expected.versionCode}) 不一致，请重新生成签名素材。`);
  }
  const label = Buffer.from('对应 PC 端版本 ' + version);
  if (!readEntry('resources.index').includes(label)) {
    throw new Error(`HAP 中显示的 PC 端版本与 ${version} 不一致，请重新生成签名素材。`);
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
    const stringsFile = path.join(device, 'AppScope/resources/base/element/string.json');
    const strings = JSON.parse(fs.readFileSync(stringsFile, 'utf8'));
    const versionLabel = strings.string.find(item => item.name === 'pc_client_version');
    if (!versionLabel) throw new Error('鸿蒙工程缺少对应 PC 端版本资源。');
    versionLabel.value = '对应 PC 端版本 ' + version;
    fs.writeFileSync(stringsFile, JSON.stringify(strings, null, 2) + '\n');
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

function stageWindowsHdc(scratch) {
  const source = process.env.HDC_WINDOWS_DIR || path.join(dist, 'hdc');
  for (const file of windowsHdcFiles) {
    if (!fs.statSync(path.join(source, file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`缺少 Windows HDC 文件 ${file}。请将 Windows SDK 中的 HDC 和 DLL 放入 dist/hdc，或设置 HDC_WINDOWS_DIR。`);
    }
  }
  const destination = path.join(scratch, 'hdc');
  fs.mkdirSync(destination);
  for (const file of [...windowsHdcFiles, 'NOTICE.txt']) {
    const input = path.join(source, file);
    if (fs.existsSync(input)) fs.copyFileSync(input, path.join(destination, file));
  }
  return destination;
}

function zipWindowsPackage(output, scratch) {
  const archive = path.join(dist, `HarmonyTabletMirror-${version}-windows-x64.zip`);
  const temporary = path.join(scratch, path.basename(archive));
  fs.copyFileSync(path.join(root, '使用说明.txt'), path.join(output, '使用说明.txt'));
  if (windowsHost) {
    execFileSync(windowsSystemTool('tar.exe'), ['-a', '-cf', temporary, '-C', path.dirname(output), path.basename(output)]);
  } else {
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--norsrc', '--keepParent', output, temporary]);
  }
  fs.renameSync(temporary, archive);
  process.stdout.write(archive + '\n');
}

function stageWindowsCli(scratch) {
  const destination = path.join(scratch, 'deveco-cli');
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('请通过 npm run package:win 构建 Windows 便携包。');
  execFileSync(process.execPath, [npmCli, 'install', '--prefix', destination, '--omit=dev',
    '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund', '--no-save',
    '@deveco/deveco-cli@1.3.1-stable'], { stdio: 'inherit' });
  return destination;
}

async function packageDesktop(extraResource) {
  const { packager } = await import('@electron/packager');
  return packager({
    dir: root, out: dist, platform: windows ? 'win32' : 'darwin',
    arch: windows ? 'x64' : process.env.HMT_MAC_ARCH || process.arch,
    electronZipDir: process.env.ELECTRON_ZIP_DIR,
    executableName: 'HarmonyTabletMirror',
    ...(windows ? { name: 'HarmonyTabletMirror', win32metadata: { ProductName: '鸿蒙高性能投屏' } }
      : { appBundleId: 'com.harmonytabletmirror.mac' }),
    asar: true, overwrite: true, extraResource,
    ignore: /^\/(?:device|test|scripts|dist|\.git)(?:\/|$)/,
  });
}

async function main() {
  if (process.argv.includes('--assets-only')) return prepareAssets();
  if (!prebuiltAssets) prepareAssets();
  validateAssets();
  if (!windows) {
    for (const output of await packageDesktop(assets)) process.stdout.write(output + '\n');
    return;
  }

  fs.mkdirSync(dist, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(dist, 'windows-package-'));
  try {
    const hdc = stageWindowsHdc(scratch);
    const [output] = await packageDesktop([assets, hdc, stageWindowsCli(scratch)]);
    process.stdout.write(output + '\n');
    zipWindowsPackage(output, scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
