'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const assets = path.join(dist, 'signing-assets');
const studio = process.env.DEVECO_HOME || '/Applications/DevEco-Studio.app/Contents';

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
    dir: root, out: dist, platform: 'darwin', arch: process.arch,
    appBundleId: 'com.harmonytabletmirror.mac', executableName: 'HarmonyTabletMirror',
    asar: true, overwrite: true, extraResource: assets,
    ignore: /^\/(?:device|test|scripts|dist|\.git)(?:\/|$)/,
  });
  for (const output of outputs) process.stdout.write(output + '\n');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
