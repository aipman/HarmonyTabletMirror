'use strict';

const { execFile } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const windowsHdcFiles = ['hdc.exe', 'libusb_shared.dll'];
const macHdcFiles = ['hdc', 'libusb_shared.dylib'];

function devEcoPaths({ platform = process.platform, env = process.env, exists = existsSync, resourcesPath } = {}) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const runtimeDir = resourcesPath && paths.join(resourcesPath, 'deveco-runtime');
  const portableClt = runtimeDir && exists(paths.join(runtimeDir, 'version.txt')) ? runtimeDir : undefined;
  const clt = env.DEVECO_CLI_CLT_PATH || (!env.DEVECO_HOME && portableClt) || undefined;
  const portableStudio = platform === 'darwin' && runtimeDir ? paths.join(runtimeDir, 'Contents') : runtimeDir;
  const studioMarker = windows ? 'product-info.json' : 'Info.plist';
  let studio = env.DEVECO_HOME || (portableStudio && exists(paths.join(portableStudio, studioMarker)) ? portableStudio : undefined);
  if (!studio && windows) {
    const programFiles = env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files';
    const locations = [
      paths.join(programFiles, 'Huawei', 'DevEco Studio'),
      paths.join(programFiles, 'DevEco Studio'),
    ];
    studio = locations.find(directory => exists(paths.join(directory, 'sdk', 'default'))) || locations[0];
  }
  studio ||= '/Applications/DevEco-Studio.app/Contents';
  const bundledFiles = windows ? windowsHdcFiles : (platform === 'darwin' ? macHdcFiles : null);
  const binary = bundledFiles?.[0] || 'hdc';
  const sdk = paths.join(clt || studio, 'sdk', 'default');
  const candidates = ['openharmony', 'hms', 'HarmonyOS']
    .map(name => paths.join(sdk, name, 'toolchains', binary));
  const sdkHdc = candidates.find(exists);
  const bundledDirectory = bundledFiles && resourcesPath && paths.join(resourcesPath, 'hdc');
  const bundledHdc = bundledDirectory && bundledFiles.every(file => exists(paths.join(bundledDirectory, file)))
    ? paths.join(bundledDirectory, binary) : undefined;
  return {
    studio,
    ...(clt ? { clt } : {}),
    devEcoHdc: bundledHdc || sdkHdc || candidates[0],
    hdc: env.HDC_PATH || bundledHdc || sdkHdc || binary,
  };
}

function signingLayout(studio, windows, clt, env = process.env, exists = existsSync) {
  const root = clt || studio;
  const nodeHome = path.join(root, clt ? 'tool/node' : 'tools/node');
  const bundledJava = path.join(root, windows ? 'jbr' : 'jbr/Contents/Home');
  const javaBinary = windows ? 'bin/java.exe' : 'bin/java';
  const javaHome = clt && !exists(path.join(bundledJava, javaBinary)) && env.JAVA_HOME
    ? env.JAVA_HOME : bundledJava;
  const hvigor = path.join(root, clt ? 'hvigor' : 'tools/hvigor');
  return {
    javaHome, hvigor,
    node: path.join(nodeHome, windows ? 'node.exe' : 'bin/node'),
    java: path.join(javaHome, javaBinary),
    jar: path.join(root, 'sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar'),
  };
}

function missingSigningJavaModules(release, windows) {
  const modules = (/^MODULES="([^"]*)"\r?$/m.exec(release)?.[1] ?? '').split(/\s+/);
  // The signing JAR loads these modules beyond the Java base runtime.
  const required = ['java.compiler', 'java.desktop', 'java.management', 'java.naming', 'java.rmi',
    'java.scripting', 'java.sql', 'jdk.crypto.ec', 'jdk.unsupported'];
  if (windows) required.push('jdk.compiler');
  return required.filter(name => !modules.includes(name));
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

module.exports = { devEcoPaths, signingLayout, missingSigningJavaModules, readZipEntry, macHdcFiles, windowsHdcFiles, windowsSystemTool };
