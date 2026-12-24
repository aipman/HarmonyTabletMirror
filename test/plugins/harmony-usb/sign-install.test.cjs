const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { signAndInstall, connectedTargets } = require('../../../desktop/plugins/harmony-usb/sign-install.cjs');
const { captureBundle } = require('../../../desktop/plugins/harmony-usb/install.cjs');

const target = '4ZC00000';
const usb = target + '\tUSB\tConnected\tlocalhost\thdc';
const network = '10.0.0.5:8710\tTCP\tConnected\tlocalhost\thdc';
const emulator = '127.0.0.1:5555\tTCP\tConnected\tlocalhost\thdc';

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'hmt-sign-flow-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const input = path.join(base, 'capture-unsigned.hap');
  const template = path.join(base, 'template');
  await fs.mkdir(path.join(template, 'AppScope'), { recursive: true });
  await fs.writeFile(path.join(template, 'AppScope', 'app.json5'), JSON.stringify({ app: { bundleName: captureBundle } }));
  await fs.writeFile(path.join(template, 'build-profile.json5'), '{}');
  await fs.writeFile(input, 'carried unsigned HAP');
  const calls = [];
  let connected = usb;
  return {
    calls, base, input,
    select(value) { connected = value; },
    options: { input, template, state: path.join(base, 'state'), studio: '/fake/studio', cli: 'devecocli', hdc: 'hdc', id: target, authorizeGeneration: async () => true },
    deps: {
      checkSigningTools: async () => {},
      run: async (command, args) => {
        calls.push([command, ...args]);
        if (command === 'hdc') return args.includes('get') ? 'device udid: ' + '9'.repeat(64) : connected;
        if (args[0] === 'auth' && args[1] === 'status') return 'Current user: test';
        return '';
      },
      sign: async ({ input: source, output, udid }) => {
        calls.push(['sign', source, udid]);
        assert.equal(await fs.readFile(source, 'utf8'), 'carried unsigned HAP');
        await fs.copyFile(source, output);
        return { expiresAt: Date.now() + 60_000 };
      },
      install: async (command, id, file) => calls.push(['install', command, id, path.basename(file)]),
    },
  };
}

test('rejects a second physical target for CLI signing even with a local emulator online', async t => {
  const f = await fixture(t);
  for (const physical of [network, 'ANOTHER\tUSB\tConnected\tlocalhost\thdc']) {
    f.select([usb, emulator, physical].join('\n'));
    await assert.rejects(signAndInstall(f.options, f.deps), /只连接/);
  }
  assert.ok(!f.calls.some(call => call.includes('devecocli')));
});

test('signs and installs for the selected USB target with a local emulator online', async t => {
  const f = await fixture(t);
  const targets = [emulator, usb, 'ANOTHER\tUSB\tOffline\tlocalhost\thdc'].join('\n');
  assert.deepEqual(connectedTargets(targets), ['127.0.0.1:5555', target]);
  f.select(targets);
  assert.equal(await signAndInstall(f.options, f.deps), true);
  assert.ok(f.calls.some(call => call[0] === 'devecocli' && call[1] === 'signature'));
  const hdcCommands = f.calls.filter(call => call[0] === 'hdc' && call[1] !== 'list');
  assert.ok(hdcCommands.length > 0);
  for (const call of hdcCommands) assert.deepEqual(call, ['hdc', '-t', target, 'shell', 'bm', 'get', '-u']);
  assert.deepEqual(f.calls.filter(call => call[0] === 'sign'), [['sign', f.input, '9'.repeat(64)]]);
  assert.deepEqual(f.calls.filter(call => call[0] === 'install').map(call => call.slice(0, 3)),
    [['install', 'hdc', target]]);
});

test('never installs a profile missing the USB target while the emulator is online', async t => {
  const f = await fixture(t);
  f.select([emulator, usb].join('\n'));
  f.deps.sign = async ({ udid }) => {
    assert.equal(udid, '9'.repeat(64));
    throw Object.assign(new Error('Profile missing selected UDID'), { code: 'HAP_PROFILE_DEVICE' });
  };
  await assert.rejects(signAndInstall(f.options, f.deps), { code: 'HAP_PROFILE_DEVICE' });
  assert.ok(!f.calls.some(call => call[0] === 'install'));
});

test('signs the original HAP and installs only to the selected device, reusing the signed result', async t => {
  const f = await fixture(t);
  await signAndInstall(f.options, f.deps);
  await signAndInstall(f.options, f.deps);
  assert.equal(f.calls.filter(call => call[0] === 'sign').length, 1);
  assert.deepEqual(f.calls.filter(call => call[0] === 'install').map(call => call.slice(0, 3)),
    [['install', 'hdc', target], ['install', 'hdc', target]]);
  assert.equal(f.calls.filter(call => call[1] === 'signature').length, 1);
});

test('an existing legacy signing project is preserved and never used for the new capture bundle', async t => {
  const f = await fixture(t);
  const { state } = f.options;
  const legacy = path.join(state, 'project', 'build-profile.json5');
  await fs.mkdir(path.dirname(legacy), { recursive: true });
  await fs.writeFile(legacy, 'legacy profile');
  await fs.writeFile(path.join(state, 'material-ready'), '');

  const sign = f.deps.sign;
  f.deps.sign = async options => {
    assert.equal(options.project, path.join(state, captureBundle, 'project'));
    assert.equal(await fs.readFile(path.join(options.project, 'build-profile.json5'), 'utf8'), '{}');
    return sign(options);
  };
  assert.equal(await signAndInstall({ ...f.options, authorizeGeneration: async () => false }, f.deps), false);
  assert.ok(!f.calls.some(call => call[1] === 'signature' || call[0] === 'sign' || call[0] === 'install'));
  assert.equal(await signAndInstall(f.options, f.deps), true);
  assert.equal(f.calls.filter(call => call[1] === 'signature').length, 1);
  assert.equal(await fs.readFile(legacy, 'utf8'), 'legacy profile');
  assert.equal(await fs.readFile(path.join(state, 'material-ready'), 'utf8'), '');
});

test('a stale development template cannot create a certificate or a signing cache for the new bundle', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.options.template, 'AppScope', 'app.json5'),
    JSON.stringify({ app: { bundleName: 'com.harmonytabletmirror.capture' } }));
  await assert.rejects(signAndInstall(f.options, f.deps), /包名不匹配.*npm run prepare:signing/);
  assert.deepEqual(f.calls, []);
  await assert.rejects(fs.access(f.options.state), { code: 'ENOENT' });
});

test('never installs if the selected USB device disappears during signing', async t => {
  const f = await fixture(t);
  const sign = f.deps.sign;
  f.deps.sign = async args => {
    await sign(args);
    f.select('ANOTHER\tUSB\tConnected\tlocalhost\thdc');
  };
  await assert.rejects(signAndInstall(f.options, f.deps), /选中的/);
  assert.ok(!f.calls.some(call => call[0] === 'install'));
});

test('asks before generating cloud signing materials and does not install after cancellation', async t => {
  const f = await fixture(t);
  const installed = await signAndInstall({
    ...f.options,
    authorizeGeneration: async bundle => {
      assert.equal(bundle, captureBundle);
      return false;
    },
  }, f.deps);
  assert.equal(installed, false);
  assert.ok(!f.calls.some(call => call[1] === 'signature' || call[0] === 'sign' || call[0] === 'install'));
});

test('reports missing Java signing classes without exposing the CLI output', async t => {
  const f = await fixture(t);
  const run = f.deps.run;
  f.deps.run = async (command, args) => {
    if (args[0] !== 'signature') return run(command, args);
    throw Object.assign(new Error('CLI failed'), {
      stderr: 'NoClassDefFoundError: java/beans/PropertyChangeEvent\nSensitive path: private.p12',
    });
  };
  await assert.rejects(signAndInstall(f.options, f.deps), error => {
    assert.equal(error.code, 'HAP_JAVA_MODULES');
    assert.match(error.message, /Java/);
    assert.doesNotMatch(error.message, /private\.p12/);
    return true;
  });
  assert.ok(!f.calls.some(call => call[0] === 'sign' || call[0] === 'install'));
});

test('triggers the browser at the stable CLI prompt and checks authorization after login', async t => {
  const f = await fixture(t);
  const cli = path.join(f.base, 'fake-devecocli.js');
  const receipt = JSON.stringify(path.join(f.base, 'authorized'));
  await fs.writeFile(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const rl = require('node:readline');
if (process.argv[3] === 'status') {
  console.log(fs.existsSync(${receipt}) ? 'Current user: test' : 'Not logged in');
} else {
  const reader = rl.createInterface({ input: process.stdin, output: process.stdout });
  reader.question('Press Enter to open browser for login...', () => {
    fs.writeFileSync(${receipt}, 'authorized');
    reader.close();
  });
}
`, { mode: 0o700 });
  const { loginHuawei } = require('../../../desktop/plugins/harmony-usb/sign-install.cjs');
  await loginHuawei({ cli, studio: path.join(f.base, 'missing studio'), platform: 'win32' });
  assert.equal(await fs.readFile(JSON.parse(receipt), 'utf8'), 'authorized');
});

test('runs the Windows npm CLI entry with DevEco Node and preserves each argument', async t => {
  const f = await fixture(t);
  const { accountStatus } = require('../../../desktop/plugins/harmony-usb/sign-install.cjs');
  const cli = path.join(f.base, 'npm path', 'devecocli.cmd');
  const studio = path.join(f.base, 'DevEco Studio');
  const node = path.join(studio, 'tools', 'node', 'node.exe');
  await fs.mkdir(path.dirname(node), { recursive: true });
  await fs.writeFile(node, '');
  const entry = path.join(path.dirname(cli), 'node_modules', '@deveco', 'deveco-cli', 'dist', 'cli.js');
  assert.equal(await accountStatus({ cli, studio, platform: 'win32' }, {
    async run(executable, args, options) {
      assert.equal(executable, node);
      assert.deepEqual(args, [entry, 'auth', 'status']);
      assert.equal(options.env.DEVECO_CLI_STUDIO_PATH, studio);
      return 'Current user: test';
    },
  }), true);
});

test('finds the bundled Windows CLI and can run it before DevEco Studio is installed', async t => {
  const { base } = await fixture(t);
  const { accountStatus } = require('../../../desktop/plugins/harmony-usb/sign-install.cjs');
  const resourcesPath = path.join(base, 'portable resources');
  const entry = path.join(resourcesPath, 'deveco-cli/node_modules/@deveco/deveco-cli/dist/cli.js');
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, 'console.log(process.argv.slice(2).join(" ") === "auth status" ? "Current user: test" : "");');
  assert.equal(await accountStatus({ studio: path.join(base, 'missing studio'), platform: 'win32', resourcesPath }), true);
});

test('runs the Windows signing CLI with the bundled Command Line Tools and Java', async t => {
  const f = await fixture(t);
  const clt = path.join(f.base, 'command-line-tools');
  const resourcesPath = f.base;
  const node = path.join(clt, 'tool', 'node', 'node.exe');
  const javaHome = path.join(clt, 'jbr');
  const java = path.join(javaHome, 'bin', 'java.exe');
  const jar = path.join(clt, 'sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar');
  const plugin = path.join(clt, 'hvigor/hvigor-ohos-plugin/src/utils/decipher-util.js');
  for (const file of [node, java, jar, plugin]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '', { mode: 0o700 });
  }
  const { signingTools } = require('../../../desktop/plugins/harmony-usb/hap-signing.cjs');
  const toolset = await signingTools(f.options.studio, true, clt);
  assert.equal(toolset.java, java);
  assert.equal(toolset.node, node);
  assert.equal(toolset.jar, jar);
  const entry = path.join(resourcesPath, 'deveco-cli/node_modules/@deveco/deveco-cli/dist/cli.js');
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, '');
  const { accountStatus } = require('../../../desktop/plugins/harmony-usb/sign-install.cjs');
  assert.equal(await accountStatus({ studio: f.options.studio, clt, resourcesPath, platform: 'win32' }, {
    async run(executable, args, { env }) {
      assert.equal(executable, process.execPath);
      assert.deepEqual(args, [entry, 'auth', 'status']);
      assert.equal(env.DEVECO_CLI_CLT_PATH, clt);
      assert.equal(env.DEVECO_CLI_STUDIO_PATH, undefined);
      assert.equal(env.JAVA_HOME, javaHome);
      return 'Current user: test';
    },
  }), true);
});

test('runs the macOS bundled DevEco CLI through the app runtime without a script interpreter on PATH', async t => {
  const { base } = await fixture(t);
  const { accountStatus } = require('../../../desktop/plugins/harmony-usb/sign-install.cjs');
  const resourcesPath = path.join(base, 'Portable Mirror.app', 'Contents', 'Resources');
  const entry = path.join(resourcesPath, 'deveco-cli/node_modules/@deveco/deveco-cli/dist/cli.js');
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, 'console.log(process.argv.slice(2).join(" ") === "auth status" ? "Current user: test" : "");');
  assert.equal(await accountStatus({ studio: path.join(base, 'missing studio'), platform: 'darwin', resourcesPath }), true);
});

test('reuses a matching local IDE profile without rotating the team certificate', async t => {
  const f = await fixture(t);
  const localProject = f.options.template;
  const sign = f.deps.sign;
  f.deps.sign = options => {
    assert.equal(options.project, localProject);
    return sign(options);
  };
  assert.equal(await signAndInstall({ ...f.options, localProject }, f.deps), true);
  assert.ok(!f.calls.some(call => call[1] === 'signature'));
  assert.ok(f.calls.some(call => call[0] === 'install'));
});
