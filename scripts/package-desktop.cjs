'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const assets = path.join(dist, 'signing-assets');
const studio = process.env.DEVECO_HOME || '/Applications/DevEco-Studio.app/Contents';
const windows = process.argv.includes('--win-x64');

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

async function main() {
  prepareAssets();
  if (process.argv.includes('--assets-only')) return;
  const { packager } = await import('@electron/packager');
  const outputs = await packager({
    dir: root, out: dist, platform: windows ? 'win32' : 'darwin', arch: windows ? 'x64' : process.arch,
    executableName: 'HarmonyTabletMirror',
    ...(windows ? { name: 'HarmonyTabletMirror', win32metadata: { ProductName: '鸿蒙高性能投屏' } }
      : { appBundleId: 'com.harmonytabletmirror.mac' }),
    asar: true, overwrite: true, extraResource: assets,
    ignore: /^\/(?:device|test|scripts|dist|\.git)(?:\/|$)/,
  });
  for (const output of outputs) process.stdout.write(output + '\n');
  if (windows) {
    const { version } = require('../package.json');
    const archive = path.join(dist, `HarmonyTabletMirror-${version}-windows-x64.zip`);
    fs.copyFileSync(path.join(root, '使用说明.txt'), path.join(outputs[0], '使用说明.txt'));
    fs.rmSync(archive, { force: true });
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--norsrc', '--keepParent', outputs[0], archive]);
    process.stdout.write(archive + '\n');
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
