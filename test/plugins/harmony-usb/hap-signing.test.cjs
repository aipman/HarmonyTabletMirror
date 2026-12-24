'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { signHap } = require('../../../desktop/plugins/harmony-usb/hap-signing.cjs');
const { launchWithNode } = require('./node-fixture.cjs');

const exec = promisify(execFile);
const bundleName = 'com.vibetesting.capture';
const nextDay = Math.floor(Date.now() / 1000) + 86_400;
const win32 = process.platform === 'win32';
const gitOpenSSL = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'openssl.exe');
const openssl = win32 ? (existsSync(gitOpenSSL) ? gitOpenSSL : 'openssl.exe') : '/usr/bin/openssl';

async function fixture(t, { type = 'debug', profileBundle = bundleName, devices = ['USB-UDID'], end = nextDay, windows = win32 } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hap-signing-check-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const studio = path.join(root, 'DevEco Home');
  const project = path.join(root, 'project');
  const input = path.join(root, win32 ? "carried 'capture'.hap" : 'carried "capture".hap');
  const output = path.join(root, 'signed capture.hap');
  const profile = path.join(project, 'debug.p7b');
  const plugin = path.join(studio, 'tools/hvigor/hvigor-ohos-plugin');
  const vm = path.join(studio, windows ? 'jbr/bin/java.exe' : 'jbr/Contents/Home/bin/java');
  const node = path.join(studio, windows ? 'tools/node/node.exe' : 'tools/node/bin/node');
  const jar = path.join(studio, 'sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar');
  for (const dir of [project, path.dirname(vm), path.dirname(jar), path.dirname(node),
    path.join(studio, 'tools/hvigor/hvigor'), path.join(plugin, 'node_modules/json5'), path.join(plugin, 'src/utils')]) {
    await fs.mkdir(dir, { recursive: true });
  }
  if (win32) {
    // The signer invokes our Java stand-in from a separate Node process.
    const preload = path.join(root, 'launch-java.cjs');
    await fs.writeFile(preload, `
      const child = require('node:child_process');
      const { spawnSync } = child;
      child.spawnSync = (file, args, options) => file === ${JSON.stringify(vm)}
        ? spawnSync(process.execPath, [file, ...args], options)
        : spawnSync(file, args, options);
    `);
    await fs.writeFile(node, 'fixture launcher');
    launchWithNode(t, node, ['--require', preload]);
  } else {
    await fs.symlink(process.execPath, node);
  }
  await fs.writeFile(jar, 'fake official jar');
  await fs.writeFile(path.join(plugin, 'node_modules/json5/index.js'), 'exports.parse = JSON.parse;');
  await fs.writeFile(path.join(plugin, 'src/utils/decipher-util.js'), `
    exports.DecipherUtil = {
      decryptPwd(dir, value) {
        return value === 'encryptedKey' ? 'key pass' : 'store pass';
      },
    };
  `);
  const launcher = windows ? String.raw`const fs = require('node:fs');
if (process.argv[2] !== '--class-path' || !fs.readFileSync(process.argv[4], 'utf8').includes('HmtSigner')) process.exit(8);
if (process.argv[5] === 'verify-profile') {
  const { execFileSync } = require('node:child_process');
  process.stdout.write(execFileSync(${JSON.stringify(openssl)}, ['cms', '-verify', '-noverify', '-inform', 'DER', '-in', process.argv[6]], { stdio: ['ignore', 'pipe', 'ignore'] }));
  process.exit(0);
}
if (process.argv[5] !== 'sign-app' || process.argv.length !== 6) process.exit(8);
const blocks = fs.readFileSync(0, 'utf8').trim().split('\n').map(line => Buffer.from(line, 'base64').toString('utf8'));
` : String.raw`const fs = require('node:fs');
const blocks = fs.readFileSync(0, 'utf8').trim().split('\n').map(JSON.parse).slice(2);
if (process.argv[2] !== '@/dev/stdin') process.exit(8);
`;
  const signing = String.raw`if (blocks[0] !== 'sign-app') process.exit(8);
const get = key => blocks[blocks.indexOf(key)+1];
if (get('-mode') !== 'localSign' || get('-keyPwd') !== 'key pass' || get('-keystorePwd') !== 'store pass') process.exit(9);
fs.writeFileSync(get('-outFile'), 'signed content: ' + fs.readFileSync(get('-inFile'), 'utf8'));
`;
  await fs.writeFile(vm, '#!' + process.execPath + '\n' + launcher + signing, { mode: 0o700 });
  await fs.writeFile(input, 'exact carried bytes');
  const cert = path.join(project, 'debug.cer');
  const key = path.join(project, 'temporary.key');
  const content = path.join(project, 'contents.json');
  await fs.writeFile(content, JSON.stringify({
    type,
    validity: { 'not-after': end },
    'bundle-info': { 'bundle-name': profileBundle },
    'debug-info': { 'device-id-type': 'udid', 'device-ids': devices },
  }));
  await exec(openssl, [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', key, '-out', cert, '-subj', '/CN=Test AGC Debug Profile',
  ]);
  await exec(openssl, [
    'cms', '-sign', '-binary', '-nodetach', '-signer', cert, '-inkey', key,
    '-in', content, '-outform', 'DER', '-out', profile,
  ]);
  const config = { app: {
    products: [{ name: 'default', signingConfig: 'debug' }],
    signingConfigs: [{ name: 'debug', type: 'HarmonyOS', material: {
      keyAlias: 'debug-key', signAlg: 'SHA256withECDSA', storeFile: './key.p12', certpath: './debug.cer',
      profile: './debug.p7b', storePassword: 'encryptedStore', keyPassword: 'encryptedKey',
    } }],
  } };
  await fs.writeFile(path.join(project, 'build-profile.json5'), JSON.stringify(config));
  return { studio, project, input, output, udid: 'usb-udid' };
}

test('signs the carried HAP with a debug profile for the selected USB device', async t => {
  const options = await fixture(t);
  assert.deepEqual(await signHap(options), { expiresAt: nextDay * 1000 });
  assert.equal(await fs.readFile(options.output, 'utf8'), 'signed content: exact carried bytes');
  assert.equal(await fs.readFile(options.input, 'utf8'), 'exact carried bytes');
});

test('uses the Windows tool layout and pipes signing arguments without exposing passwords in the Java command line', async t => {
  const options = await fixture(t, { windows: true });
  assert.deepEqual(await signHap(options, { windows: true }), { expiresAt: nextDay * 1000 });
  assert.equal(await fs.readFile(options.output, 'utf8'), 'signed content: exact carried bytes');
});

test('requires the selected device to be registered in the debug profile', async t => {
  const options = await fixture(t, { devices: ['different-device'] });
  await assert.rejects(signHap(options), { code: 'HAP_PROFILE_DEVICE', message: /UDID/ });
  await assert.rejects(fs.stat(options.output), { code: 'ENOENT' });
});

test('checks debug type and application identity before running the signer', async t => {
  const otherBundle = await fixture(t, { profileBundle: 'com.harmonytabletmirror.capture' });
  await assert.rejects(signHap(otherBundle), /包名/);
  const release = await fixture(t, { type: 'release' });
  await assert.rejects(signHap(release), /调试 Profile/);
});

test('reports expired debug profiles before creating signing output', async t => {
  const options = await fixture(t, { end: nextDay - 172_800 });
  await assert.rejects(signHap(options), { code: 'HAP_PROFILE_EXPIRED', message: /过期/ });
  await assert.rejects(fs.stat(options.output), { code: 'ENOENT' });
});
