'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ensureTouchAgent } = require('../../../desktop/plugins/harmony-usb/touch-agent.cjs');

const id = 'USB123';
const hdcPath = '/fake/hdc';
const studio = '/fake/Studio.app/Contents';
const agent = '/data/local/tmp/agent.so';
const payload = Buffer.from('tested official asset');
const checksum = createHash('sha256').update(payload).digest('hex');

function fixture(options = {}) {
  const calls = [];
  let present = options.present ?? false;
  let staged;
  let installedSpec;
  const run = async (tool, args) => {
    assert.equal(tool, hdcPath);
    assert.deepEqual(args.slice(0, 2), ['-t', id]);
    const command = args.slice(2);
    calls.push(command);
    if (command[0] === 'file') {
      assert.equal(command[1], 'send');
      assert.deepEqual(await fs.readFile(command[2]), payload);
      assert.match(command[3], /^\/data\/local\/tmp\/hmt-uitest-[a-f0-9-]+\.so$/);
      staged = command[3];
      return 'FileTransfer finish';
    }
    const [, op, ...argsForOp] = command;
    if (op === 'ls') {
      const requested = argsForOp[0];
      const exists = requested === agent ? present : requested === staged;
      return exists ? requested : `ls: ${requested}: No such file or directory`;
    }
    if (op === 'pidof') return options.busy ? '1257' : '';
    if (op === 'uname') return options.arch ?? 'aarch64';
    if (op === 'uitest') return options.version ?? '7.0.0.1';
    if (op === 'sha256sum') return `${options.badDigest ? '0'.repeat(64) : checksum}  ${argsForOp[0]}`;
    if (op === 'chmod') assert.deepEqual(argsForOp, ['644', staged]);
    if (op === 'mv') {
      assert.deepEqual(argsForOp, ['-n', '-T', staged, agent]);
      assert.equal(present, false);
      present = true;
      if (!options.beatenAtPublish) staged = undefined;
    }
    if (op === 'rm') assert.deepEqual(argsForOp, ['-f', calls.find(args => args[0] === 'file')[3]]);
    return '';
  };
  const deps = {
    loadAgent: async (root, spec) => {
      assert.equal(root, studio);
      installedSpec = spec.name;
      return payload;
    },
  };
  return { run, calls, deps, installedSpec: () => installedSpec };
}

test('installs the official UiTest 7 ARM64 asset once, with a verified atomic publish', async () => {
  const { run, calls, deps, installedSpec } = fixture();
  const result = await ensureTouchAgent({ hdcPath, deviceId: id, run, studio }, deps);
  assert.deepEqual(result, { installed: true });
  assert.equal(installedSpec(), 'uitest_agent_1.2.3.so');
  assert.ok(calls.findIndex(args => args.includes('sha256sum')) < calls.findIndex(args => args.includes('mv')));
  assert.ok(calls.at(-1).includes('rm'));
});

test('leaves a helper already present unchanged', async () => {
  const { run, calls, deps, installedSpec } = fixture({ present: true });
  assert.deepEqual(await ensureTouchAgent({ hdcPath, deviceId: id, run, studio }, deps), { installed: false });
  assert.deepEqual(calls, [['shell', 'ls', agent]]);
  assert.equal(installedSpec(), undefined);
});

test('does not publish a corrupt transfer and cleans only its own staged path', async () => {
  const { run, calls, deps } = fixture({ badDigest: true });
  await assert.rejects(ensureTouchAgent({ hdcPath, deviceId: id, run, studio }, deps), {
    code: 'TOUCH_AGENT_UNAVAILABLE', message: /校验/,
  });
  assert.ok(calls.every(args => !args.includes('mv')));
  assert.ok(calls.at(-1).includes('rm'));
  assert.ok(!calls.at(-1).includes(agent));
});

test('preserves a helper published by another client while uploading', async () => {
  const { run, calls, deps } = fixture({ beatenAtPublish: true });
  assert.deepEqual(await ensureTouchAgent({ hdcPath, deviceId: id, run, studio }, deps), { installed: false });
  assert.ok(calls.at(-1).includes('rm'));
  assert.ok(!calls.at(-1).includes(agent));
});

test('reports unavailable architecture, UiTest version and official archive before uploading', async () => {
  for (const condition of [{ arch: 'armv7' }, { version: '2.2.1.1' }]) {
    const { run, calls, deps } = fixture(condition);
    await assert.rejects(ensureTouchAgent({ hdcPath, deviceId: id, run, studio }, deps), {
      code: 'TOUCH_AGENT_UNAVAILABLE', message: /UiTest|架构/,
    });
    assert.ok(calls.every(args => !args.includes('file') && !args.includes('mv')));
  }
  const { run, calls } = fixture();
  await assert.rejects(ensureTouchAgent({ hdcPath, deviceId: id, run, studio }), {
    code: 'TOUCH_AGENT_UNAVAILABLE', message: /DevEco Studio.*官方 UiTest/,
  });
  assert.ok(calls.every(args => !args.includes('file')));
});

test('leaves provisioning recoverable when another UiTest process is running', async () => {
  const { run, calls, deps } = fixture({ busy: true });
  await assert.rejects(ensureTouchAgent({ hdcPath, deviceId: id, run, studio }, deps), error => {
    assert.match(error.message, /UiTest 正在运行/);
    assert.notEqual(error.code, 'TOUCH_AGENT_UNAVAILABLE');
    return true;
  });
  assert.ok(calls.every(args => !args.includes('file')));
});

test('selects DevEco Studio variants for supported ARM64 versions and x86', async () => {
  const variants = [
    ['aarch64', '4.1.4.0', 'uitest_agent_1.1.3.so'],
    ['aarch64', '5.1.1.3', 'uitest_agent_1.1.5.so'],
    ['aarch64', '6.0.2.1', 'uitest_agent_1.1.12.so'],
    ['aarch64', '6.0.2.2', 'uitest_agent_1.2.3.so'],
    ['x86_64', '7.0.0.1', 'uitest_agent_x86_1.1.12.so'],
  ];
  for (const [arch, version, name] of variants) {
    const { run, deps, installedSpec } = fixture({ arch, version });
    await ensureTouchAgent({ hdcPath, deviceId: id, run, studio }, deps);
    assert.equal(installedSpec(), name, `${arch} UiTest ${version}`);
  }
});

test('loads the packaged device agent before consulting DevEco Studio and rejects corrupted assets', async t => {
  const { loadOfficialAgent } = require('../../../desktop/plugins/harmony-usb/touch-agent.cjs');
  const resourcesPath = await fs.mkdtemp(path.join(os.tmpdir(), 'bundled-uitest-'));
  t.after(() => fs.rm(resourcesPath, { recursive: true, force: true }));
  const spec = { name: 'uitest_agent_test.so', digest: checksum };
  const target = path.join(resourcesPath, 'uitest', spec.name);
  await fs.mkdir(path.dirname(target));
  await fs.writeFile(target, payload);
  assert.deepEqual(await loadOfficialAgent(undefined, spec, resourcesPath), payload);
  await fs.writeFile(target, 'corrupted');
  await assert.rejects(loadOfficialAgent(undefined, spec, resourcesPath), { code: 'TOUCH_AGENT_UNAVAILABLE' });
});
