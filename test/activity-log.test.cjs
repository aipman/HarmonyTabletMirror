'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('streams timestamped activity with safe results and restores it after restart', async t => {
  const { createActivityLog } = require('../desktop/activity-log.cjs');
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
  const { createActivityLog } = require('../desktop/activity-log.cjs');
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

test('restores older counts and interrupted operations without replaying unsafe fields', async t => {
  const { createActivityLog } = require('../desktop/activity-log.cjs');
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
