'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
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
