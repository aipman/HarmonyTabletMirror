'use strict';

const { execFile } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const windowsHdcFiles = ['hdc.exe', 'libusb_shared.dll'];

function devEcoPaths({ platform = process.platform, env = process.env, exists = existsSync, resourcesPath } = {}) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path;
  let studio = env.DEVECO_HOME;
  if (!studio && windows) {
    const programFiles = env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files';
    const locations = [
      paths.join(programFiles, 'Huawei', 'DevEco Studio'),
      paths.join(programFiles, 'DevEco Studio'),
    ];
    studio = locations.find(directory => exists(paths.join(directory, 'sdk', 'default'))) || locations[0];
  }
  studio ||= '/Applications/DevEco-Studio.app/Contents';
  const binary = windows ? windowsHdcFiles[0] : 'hdc';
  const sdk = paths.join(studio, 'sdk', 'default');
  const candidates = ['openharmony', 'hms', 'HarmonyOS']
    .map(name => paths.join(sdk, name, 'toolchains', binary));
  const sdkHdc = candidates.find(exists);
  const bundledDirectory = windows && resourcesPath && paths.join(resourcesPath, 'hdc');
  const bundledHdc = bundledDirectory && windowsHdcFiles.every(file => exists(paths.join(bundledDirectory, file)))
    ? paths.join(bundledDirectory, binary) : undefined;
  return {
    studio,
    devEcoHdc: sdkHdc || bundledHdc || candidates[0],
    hdc: env.HDC_PATH || sdkHdc || bundledHdc || binary,
  };
}

function windowsSystemTool(file) {
  return path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', file);
}

function readZipEntry(archive, entry, { run = exec, ...options } = {}) {
  const windows = process.platform === 'win32';
  const command = windows ? windowsSystemTool('tar.exe') : '/usr/bin/unzip';
  const args = windows ? ['-xOf', archive, entry] : ['-p', archive, entry];
  return run(command, args, { ...options, windowsHide: true });
}

module.exports = { devEcoPaths, readZipEntry, windowsHdcFiles, windowsSystemTool };
