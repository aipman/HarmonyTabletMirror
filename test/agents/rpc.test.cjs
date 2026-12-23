'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { startRpc } = require('../../desktop/agents/rpc.cjs');
const { cliPaths, findCli } = require('../../desktop/agents/cli.cjs');

test('CLI detection accepts only known names and absolute paths, including Finder fallbacks', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-test-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, '.opencode', 'bin');
  await fs.mkdir(location, { recursive: true });
  const file = path.join(location, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  await fs.writeFile(file, '', { mode: 0o700 });
  const dirs = cliPaths({ PATH: ['.', 'relative', location].join(path.delimiter) }, dir);
  assert.equal(dirs[0], location);
  assert.ok(dirs.every(folder => path.isAbsolute(folder)));
  assert.equal(dirs.filter(folder => folder === location).length, 1);
  assert.equal(findCli('opencode', dirs).path, file);
  assert.equal(findCli('../opencode', dirs), null);
});

function start(t, source) {
  const cli = { path: process.execPath, args: ['-e', source], dirs: [path.dirname(process.execPath)] };
  const rpc = startRpc(cli, { args: [], env: {} }, process.cwd());
  t.after(() => rpc.close());
  return rpc;
}

test('stdio handles split JSON, bidirectional request IDs and a timeout without stalling the session', async t => {
  const rpc = start(t, `
    const send = data => process.stdout.write(JSON.stringify(data)+'\\n');
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const req = JSON.parse(line);
      if (req.method === 'echo') {
        process.stdout.write('{"method":"eve');
        setImmediate(() => {
          process.stdout.write('nt","params":"✓"}\\n');
          send({ method: 'approval', id: req.id, params: req.params });
        });
      } else if ('result' in req) send({ id: req.id, result: { value: req.result } });
    });
  `);
  const received = [];
  rpc.onNotification((method, params) => received.push([method, params]));
  rpc.onRequest(async (method, params) => method === 'approval' && params.ok);
  await assert.rejects(rpc.request('timeout', {}, 20), /timed out/);
  assert.deepEqual(await rpc.request('echo', { ok: true }, 4000), { value: true });
  assert.deepEqual(received, [['event', '✓']]);
});

test('malformed CLI output fails closed without forwarding raw output or hanging pending requests', async t => {
  const rpc = start(t, "process.stdin.once('data', () => console.log('private output'))");
  await assert.rejects(rpc.request('init', {}, 4000), { message: 'Invalid Agent protocol' });
  await assert.rejects(rpc.request('late', {}), { message: 'Invalid Agent protocol' });
});
