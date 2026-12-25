'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('streams timestamped activity with safe results and restores it after restart', async t => {
  const { createActivityLog } = require('../../desktop/core/activity-log.cjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hmt-activity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'activity.json');
  const changes = [];
  const log = createActivityLog({ file, onChange: row => changes.push(row) });
  await log.run('CLI', '', 'recognizeView', async () => ({
    status: 'matched', viewName: 'Loading', viewType: 'loading', retryAfterMs: 800, token: 'private-token',
  }));
  assert.equal(changes.length, 2);
  assert.equal(changes[0].status, 'running');
  assert.equal(changes[1].status, 'completed');
  assert.ok(changes[0].startedAt <= changes[1].finishedAt);
  assert.equal(changes[1].result.viewName, 'Loading');
  assert.ok(!JSON.stringify(changes).includes('private-token'));
  assert.deepEqual(await log.list(), [changes[1]]);
  await log.close();
  const reopened = createActivityLog({ file });
  assert.deepEqual(await reopened.list(), [changes[1]]);
  await reopened.close();
});

test('MCP details follow the running entry, stay bounded and leave only summaries on disk', async t => {
  const { createActivityLog } = require('../../desktop/core/activity-log.cjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hmt-activity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'activity.json');
  const changes = [];
  const log = createActivityLog({ file, onChange: row => changes.push(row) });
  const base = { id: 'call', source: 'mcp', command: 'recognize_view' };
  log.record({ ...base, status: 'running', args: { appId: 'example', diagnostics: true, apikey: 'private' } });
  const match = { viewId: 'home', similarity: 0.91, description: 'home screen',
    bounds: { x: 0.2, y: 0.3 }, password: 'private', data: Buffer.from('private') };
  log.record({ ...base, status: 'completed', result: { status: 'matched' },
    response: { ok: true, matches: Array(5000).fill(match), token: 'private' } });
  assert.deepEqual(changes[0].args, { appId: 'example', diagnostics: true });
  assert.deepEqual(changes[1].args, changes[0].args);
  assert.equal(changes[1].response.matches[0].similarity, 0.91);
  assert.equal(changes[1].response.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(changes)) < 20000);
  assert.doesNotMatch(JSON.stringify(changes), /private/);
  assert.deepEqual(await log.list(), [changes[1]]);
  await log.close();
  assert.doesNotMatch(await readFile(file, 'utf8'), /response|args|example|home screen|private/);
  const reopened = createActivityLog({ file });
  const [history] = await reopened.list();
  assert.deepEqual(history.result, { status: 'matched' });
  assert.equal(history.args, undefined);
  assert.equal(history.response, undefined);
  await reopened.close();
});

test('MCP plugin operations redact install requests and persist only validated summaries', async t => {
  const { createActivityLog, mcpActivity } = require('../../desktop/core/activity-log.cjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hmt-activity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'activity.json');
  const log = createActivityLog({ file });
  const pathValue = '/Users/private/extension';
  const payload = { directory: pathValue, entry: pathValue, name: pathValue, message: pathValue,
    extensions: { 'demo.tree': { value: { description: pathValue } } } };
  const catalog = { ok: true, activeDevice: 'demo.usb', nextDevice: null, restartRequired: true,
    plugins: [{ id: 'demo.tree', ...payload }], ...payload };
  const summary = { ok: true, activeDevice: 'demo.usb', nextDevice: null, restartRequired: true, count: 1 };
  const entry = { command: 'install_plugin', args: payload };
  for (const status of ['running', 'completed']) {
    // The transport reports to the activity log before and after input validation.
    const fields = mcpActivity({ ...entry, status, result: { structuredContent: { ...catalog, pluginId: 'demo.tree' } } });
    assert.deepEqual(fields.args, { redacted: true });
    assert.doesNotMatch(JSON.stringify(fields), /private/);
    log.record({ ...fields, id: 'install', source: 'mcp', command: entry.command, status });
    const [row] = await log.list();
    assert.deepEqual(row.args, { redacted: true });
    if (status === 'completed') assert.deepEqual(row.response, { ...summary, pluginId: 'demo.tree' });
  }
  for (const [command, args] of [['list_plugins', {}], ['remove_plugin', { id: 'demo.tree' }],
    ['set_plugin_enabled', { id: 'demo.tree', enabled: false }]]) {
    const fields = mcpActivity({ command, status: 'completed', args: { ...args, ...payload },
      result: { structuredContent: { ...catalog, ...(args.id && { pluginId: args.id }), enabled: args.enabled } } });
    assert.deepEqual(fields.args, args);
    assert.deepEqual(fields.response, { ...summary, ...(args.id && { pluginId: args.id }),
      ...(args.enabled !== undefined && { enabled: false }) });
    assert.doesNotMatch(JSON.stringify(fields), /private/);
  }
  const failure = mcpActivity({ command: 'set_plugin_enabled', status: 'failed', args: { id: pathValue },
    result: { structuredContent: { ...payload, code: 'INVALID_PLUGIN', pluginId: pathValue, reason: pathValue } } });
  assert.equal(failure.response.code, 'INVALID_PLUGIN');
  assert.doesNotMatch(JSON.stringify(failure), /private/);
  await log.close();
  assert.doesNotMatch(await readFile(file, 'utf8'), /private|args|response|extensions/);
  const reopened = createActivityLog({ file });
  const [history] = await reopened.list();
  assert.deepEqual(history.result, { ...summary, pluginId: 'demo.tree' });
  await reopened.close();
});

test('library management logs retain counts but omit user content, search terms, IDs and confirmation digests', async t => {
  const { createActivityLog, mcpActivity } = require('../../desktop/core/activity-log.cjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vibe-testing-activity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'activity.json');
  const log = createActivityLog({ file });
  const secret = 'sensitive-data';
  const batch = { views: [{ name: secret }], sequences: [{ steps: [{ text: secret }] }], testCases: [{ title: secret }] };
  const counts = { views: 1, sequences: 1, testCases: 1 };
  const running = mcpActivity({ command: 'create_library_items', status: 'running', args: batch });
  assert.deepEqual(running.args, { counts });
  const result = { counts: { ...counts, extra: secret }, created: batch, reusedViews: batch.views };
  const created = mcpActivity({ command: 'create_library_items', status: 'completed', args: running.args, result });
  assert.deepEqual(created.response, { counts, reusedViews: 1, ok: true });
  log.record({ id: '1', source: 'mcp', command: 'create_library_items', status: 'completed', ...created });
  const removed = mcpActivity({ command: 'remove_library_items', status: 'completed',
    args: { caseIds: [secret], dryRun: false, digest: secret },
    result: { structuredContent: { ...result, digest: secret, examples: batch, affected: { sequences: 1 } } } });
  assert.deepEqual(removed.args, { counts: { testCases: 1 }, dryRun: false });
  assert.deepEqual(removed.response.affected, { sequences: 1 });
  assert.doesNotMatch(JSON.stringify(removed), /sensitive-data|digest/);
  const list = mcpActivity({ command: 'list_library_items', status: 'completed',
    args: { scope: 'views', query: secret }, result: { items: batch.views, total: 1 } });
  assert.deepEqual(list.args, { scope: 'views' });
  assert.deepEqual(list.response, { total: 1, ok: true });
  await log.run('cli', '', 'clearLibrary', async () => ({ ...result, digest: secret, dryRun: true }));
  await log.run('desktop', '', 'createLibraryItems', async () => result);
  const entries = await log.list();
  assert.deepEqual(entries[0].args, { counts });
  assert.equal(entries[1].result.dryRun, true);
  assert.doesNotMatch(JSON.stringify(entries), /sensitive-data|digest/);
  await log.close();
  assert.doesNotMatch(await readFile(file, 'utf8'), /sensitive-data|digest/);
});

test('sequence logs preserve failure position and step types without copying step payloads or HDC output', async t => {
  const { createActivityLog, mcpActivity } = require('../../desktop/core/activity-log.cjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vibe-testing-activity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'activity.json');
  const log = createActivityLog({ file });
  const privateValue = '/private/app';
  const steps = [{ type: 'tap', x: 0.1, y: 0.2, label: privateValue },
    { type: 'hdc', output: privateValue, bundleName: privateValue, command: 'list_apps' }];
  const sequence = { sequenceId: 's-123', revision: 3, name: privateValue, description: privateValue, steps };
  const saved = mcpActivity({ command: 'save_sequence', status: 'running', args: sequence });
  assert.deepEqual(saved.args, { sequenceId: 's-123', revision: 3, stepCount: 2, stepTypes: ['tap', 'hdc'] });
  const listed = mcpActivity({ command: 'list_sequences', status: 'completed',
    result: { structuredContent: { sequences: [sequence] } } });
  assert.deepEqual(listed.response, { count: 1, ok: true });
  const data = { ...sequence, runId: 'run-1', stepCount: 5, status: 'failed', failedIndex: 1, reason: 'HDC_FAILED' };
  const recent = mcpActivity({ command: 'sequence_status', status: 'completed',
    result: { structuredContent: { running: false, lastRun: data } } });
  assert.equal(recent.response.running, false);
  assert.equal(recent.response.failedIndex, 1);
  assert.equal(recent.response.runId, 'run-1');
  assert.doesNotMatch(JSON.stringify(recent), /private|bundleName|output|label/);
  const fields = mcpActivity({ command: 'run_sequence', status: 'failed', args: { sequenceId: 's-123' },
    result: { structuredContent: data } });
  log.record({ id: '1', source: 'mcp', status: 'failed', command: 'run_sequence', ...fields });
  await log.run('cli', '', 'runSequence', async () => ({ ...data, status: 'cancelled' }));
  await log.run('desktop', '', 'getSequence', async () => sequence);
  const entries = await log.list();
  assert.equal(entries[1].status, 'failed');
  assert.equal(entries[0].response.failedIndex, 1);
  assert.deepEqual(entries[0].result.stepTypes, ['tap', 'hdc']);
  assert.equal(entries[0].result.stepCount, 5);
  assert.equal(entries[0].result.runId, 'run-1');
  assert.equal(entries[0].result.revision, 3);
  assert.doesNotMatch(JSON.stringify(entries), /private|bundleName|output|label/);
  await log.close();
  assert.doesNotMatch(await readFile(file, 'utf8'), /private|bundleName|output|label/);
  const reopened = createActivityLog({ file });
  const history = await reopened.list();
  assert.deepEqual(history[0].result, entries[0].result);
  assert.deepEqual(history[1].result, entries[1].result);
  await reopened.close();
});

test('restores older counts and interrupted operations without replaying unsafe fields', async t => {
  const { createActivityLog } = require('../../desktop/core/activity-log.cjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hmt-activity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'activity.json');
  await writeFile(file, JSON.stringify([
    { id: 'one', source: 'mcp', actor: 'Bearer private', command: 'recognize_view',
      startedAt: 1, status: 'completed', finishedAt: 3, args: { appId: 'private' },
      result: { count: 4, featureKind: 'color', name: 'password=private', token: 'private' } },
    { id: 'two', source: 'desktop', startedAt: 2, status: 'running', command: 'touch', authorization: 'private' },
  ]));
  const log = createActivityLog({ file });
  const history = await log.list();
  assert.equal(history[0].result.count, 4);
  assert.equal(history[0].result.featureKind, 'color');
  assert.equal(history[1].status, 'interrupted');
  assert.doesNotMatch(JSON.stringify(history), /private/);
  await log.close();
  assert.doesNotMatch(await readFile(file, 'utf8'), /private/);
});
