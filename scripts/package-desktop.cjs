'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { windowsHdcFiles, windowsSystemTool } = require('../desktop/host-tools.cjs');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const assets = path.join(dist, 'signing-assets');
const studio = process.env.DEVECO_HOME || '/Applications/DevEco-Studio.app/Contents';
const windows = process.argv.includes('--win-x64');
const windowsHost = process.platform === 'win32';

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
    const pcVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    const stringsFile = path.join(device, 'AppScope/resources/base/element/string.json');
    const strings = JSON.parse(fs.readFileSync(stringsFile, 'utf8'));
    const versionLabel = strings.string.find(item => item.name === 'pc_client_version');
    if (!versionLabel) throw new Error('鸿蒙工程缺少对应 PC 端版本资源。');
    versionLabel.value = '对应 PC 端版本 ' + pcVersion;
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
  const { version } = require('../package.json');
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
    dir: root, out: dist, platform: windows ? 'win32' : 'darwin', arch: windows ? 'x64' : process.arch,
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
  if (!windows) {
    prepareAssets();
    for (const output of await packageDesktop(assets)) process.stdout.write(output + '\n');
    return;
  }

  fs.mkdirSync(dist, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(dist, 'windows-package-'));
  try {
    const hdc = stageWindowsHdc(scratch);
    if (windowsHost) {
      if (!fs.existsSync(path.join(assets, 'capture-unsigned.hap')) ||
          !fs.existsSync(path.join(assets, 'signing-project', 'build-profile.json5'))) {
        throw new Error('缺少 dist/signing-assets。请先在配有 DevEco Studio 的 Mac 上运行 npm run prepare:signing，并复制生成的目录。');
      }
    } else {
      prepareAssets();
    }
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
