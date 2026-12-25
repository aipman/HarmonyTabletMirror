'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { sequenceTools } = require('../../desktop/contracts/sequence-contract.cjs');
const { startViewCli } = require('../../desktop/cli/view-cli-server.cjs');
const { callViewCli } = require('../../desktop/cli/view-cli-client.cjs');

const client = require.resolve('../../desktop/cli/view-cli-client.cjs');
const exec = promisify(execFile);

async function start(t, sequence, testCase, library) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vibe-testing-cli-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const server = await startViewCli({ directory, sequence, testCase, library, call: () => assert.fail('unexpected view call') });
  t.after(() => server.close());
  return directory;
}

test('CLI exposes batch management with preview but no file transfer or path arguments', async t => {
  const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
  const api = createMirrorApi({});
  t.after(() => api.close());
  const directory = await start(t, api.sequence, api.testCase, (method, args, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    return api.library(method, args, options);
  });
  const call = (name, args) => callViewCli(directory, name, args);
  const { stdout } = await exec(process.execPath, [client, '--help']);
  for (const name of ['list_library_items', 'create_library_items', 'remove_library_items', 'clear_library']) {
    assert.ok(stdout.includes(name));
  }
  for (const name of ['import_library', 'export_library', 'clear_library']) {
    await assert.rejects(call(name, { scope: 'project', filePath: '/private/invalid' }), { code: 'INVALID_ARGUMENT' });
  }
  const { created } = await call('create_library_items', { views: [{ appId: 'example.app', name: 'Home' }] });
  const target = { viewIds: [created.views[0].id] };
  const preview = await call('remove_library_items', target);
  assert.equal(preview.dryRun, true);
  assert.equal((await call('list_library_items', { scope: 'views' })).total, 1);
  await call('remove_library_items', { ...target, dryRun: false, digest: preview.digest });
  assert.equal((await call('clear_library', { scope: 'project' })).counts.views, 0);
});

test('CLI routes test cases to the shared store and reports recorded failures as successful writes', async t => {
  const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
  const api = createMirrorApi({});
  t.after(() => api.close());
  const directory = await start(t, api.sequence, api.testCase);
  const call = (name, args = {}) => callViewCli(directory, name, args);
  const { caseId, revision } = await call('save_test_case', {
    title: 'CLI', steps: [{ action: 'Read screen', expectedResult: 'Visible' }],
  });
  assert.equal((await call('list_test_cases')).total, 1);
  assert.equal((await call('get_test_case', { caseId })).title, 'CLI');
  await assert.rejects(call('run_test_case', { caseId, revision }), { code: 'TEST_CASE_MANUAL' });
  await exec(process.execPath, [client, '--profile', directory, 'record_test_case_result', JSON.stringify({
    caseId, revision, results: [{ status: 'failed', actualResult: 'Empty' }],
  })]);
  assert.equal((await call('list_test_case_runs', { caseId })).runs[0].status, 'failed');
  assert.equal((await call('remove_test_case', { caseId, revision })).removed, true);
});

test('CLI routes all sequence tools to the dedicated service and enforces the request body limit', async t => {
  const directory = await start(t, (name, args, { signal }) => {
    assert.ok(signal instanceof AbortSignal);
    return { name, size: args.description?.length ?? 0 };
  });
  const help = await exec(process.execPath, [client, '--help']);
  for (const [command, method] of sequenceTools) {
    assert.ok(help.stdout.includes(command), command);
    assert.deepEqual(await callViewCli(directory, command), { name: method, size: 0 });
  }
  const save = description => callViewCli(directory, 'save_sequence', { description });
  assert.equal((await save('x'.repeat(75_000))).size, 75_000);
  await assert.rejects(save('序'.repeat(350_000)), { code: 'INVALID_ARGUMENT' });
});

test('CLI returns a nonzero exit code for failed or cancelled runs but not for background startup', async t => {
  const directory = await start(t, (name, args) => {
    if (name === 'sequenceStatus') return { running: false, lastRun: { status: 'failed' } };
    if (name === 'stopSequence') return { stopped: true, status: 'cancelled' };
    return { status: args.sequenceId };
  });
  const run = sequenceId => exec(process.execPath, [client, '--profile', directory, 'run_sequence',
    JSON.stringify({ sequenceId, background: sequenceId === 'running' })]);
  for (const state of ['failed', 'cancelled', 'sent_unconfirmed', 'not_executed']) {
    await assert.rejects(run(state), error => error.code === 1 && JSON.parse(error.stdout).status === state);
  }
  assert.equal(JSON.parse((await run('running')).stdout).status, 'running');
  await assert.rejects(exec(process.execPath, [client, '--profile', directory, 'sequence_status']), { code: 1 });
  const stop = await exec(process.execPath, [client, '--profile', directory, 'stop_sequence']);
  assert.equal(JSON.parse(stop.stdout).stopped, true);
});

test('disconnecting a foreground run interrupts the local handler', { timeout: 5000 }, async t => {
  let entered, cancelled;
  const started = new Promise(resolve => { entered = resolve; });
  const stopped = new Promise(resolve => { cancelled = resolve; });
  const directory = await start(t, async (name, args, { signal }) => {
    if (args.background) return { status: 'running' };
    entered();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    cancelled();
    return { status: 'cancelled' };
  });
  const child = execFile(process.execPath, [client, '--profile', directory, 'run_sequence', '{"sequenceId":"test"}']);
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  await Promise.race([started, new Promise((resolve, reject) => child.once('exit', () => reject(new Error('early exit'))))]);
  child.kill();
  await stopped;
  assert.equal((await callViewCli(directory, 'run_sequence', { background: true })).status, 'running');
});

test('a saved background sequence can be monitored and stopped through separate CLI requests', async t => {
  const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
  const api = createMirrorApi({});
  t.after(() => api.close());
  const directory = await start(t, api.sequence);
  const call = (command, args) => callViewCli(directory, command, args);
  const { sequenceId, revision } = await call('save_sequence', {
    name: 'Pause', steps: [{ type: 'wait', durationMs: 60_000 }],
  });
  const { runId } = await call('run_sequence', { sequenceId, revision, background: true });
  assert.equal((await call('sequence_status', { runId })).running, true);
  assert.equal((await call('stop_sequence', { runId })).stopped, true);
  const result = await call('sequence_status', { runId });
  assert.equal(result.lastRun.status, 'cancelled');
  assert.equal((await api.sequence('getSequence', { sequenceId })).revision, revision);
  await call('remove_sequence', { sequenceId, revision });
  assert.deepEqual(await call('list_sequences'), { sequences: [] });
});
