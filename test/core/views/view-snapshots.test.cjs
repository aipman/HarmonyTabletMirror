'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { copyFile, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createViewService } = require('../../../desktop/core/views/view-service.cjs');
const { callViewCli } = require('../../../desktop/cli/view-cli-client.cjs');
const { startViewCli } = require('../../../desktop/cli/view-cli-server.cjs');
const { createMcpTools } = require('../../../desktop/mcp/mcp-tools.cjs');

async function localLibrary(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hmt-snapshots-'));
  const file = path.join(directory, 'views.sqlite');
  const service = createViewService({ file });
  const server = await startViewCli({ directory, call: service.call });
  t.after(async () => {
    await server.close();
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory, file, snapshots: path.join(directory, 'view-snapshots'), call: service.call,
    cli: (name, args) => callViewCli(directory, name, args),
    add: name => service.call('createView', { appId: 'test', name }),
    names: async () => (await service.call('listViews', { appId: 'test' })).views.map(view => view.name),
  };
}

test('local CLI snapshots are portable private view-only databases and are never MCP tools', async t => {
  const { directory, file, snapshots, add, call, cli } = await localLibrary(t);
  const first = await add('First');
  const second = await add('Second');
  const frame = { frameId: 'private-frame-id', width: 40, height: 30, data: Buffer.alloc(4800, 255), mime: 'image/rgba' };
  const feature = { kind: 'color', role: 'required', region: { x: 0.2, y: 0.2, width: 0.1, height: 0.1 } };
  await call('createViewFeature', { viewId: first.viewId, frameRef: 'private-frame-ref', feature }, {
    readFrame: async () => frame,
  });
  const link = await call('linkViews', { fromViewId: first.viewId, toViewId: second.viewId, action: 'Next' });
  const source = new DatabaseSync(file);
  source.exec("CREATE TABLE activity (secret TEXT); INSERT INTO activity VALUES ('private-log-content')");
  source.close();
  const snapshot = await cli('create_library_snapshot', { label: 'Team baseline' });
  assert.deepEqual((await cli('list_library_snapshots')).snapshots, [snapshot]);
  assert.equal(snapshot.filename, snapshot.snapshotId + '.sqlite');
  assert.equal(snapshot.label, 'Team baseline');
  assert.equal(snapshot.featureCount, 1);
  assert.equal(snapshot.linkCount, 1);
  assert.equal(snapshot.viewCount, 2);
  assert.equal(JSON.stringify(snapshot).includes(directory), false);
  const exported = path.join(snapshots, snapshot.filename);
  assert.equal(await call('snapshotFile', { snapshotId: snapshot.snapshotId }), exported);
  await assert.rejects(cli('snapshot_file', { snapshotId: snapshot.snapshotId }));
  if (process.platform !== 'win32') {
    assert.equal((await stat(snapshots)).mode & 0o077, 0);
    assert.equal((await stat(exported)).mode & 0o077, 0);
  }
  assert.equal((await readFile(exported)).includes('private-'), false);
  const copy = path.join(directory, 'shared.sqlite');
  await copyFile(exported, copy);
  const portable = new DatabaseSync(copy);
  assert.deepEqual(portable.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(row => row.name), ['view_features', 'view_groups', 'view_links', 'views']);
  portable.close();
  const other = createViewService({ file: copy });
  try {
    const details = await other.call('getViewDetails', { viewId: first.viewId });
    assert.deepEqual(details.links, [link]);
    assert.equal(details.view.features[0].params.color, '#ffffff');
    assert.deepEqual(await other.call('listLibrarySnapshots', {}), { snapshots: [] });
    await assert.rejects(other.call('restoreLibrarySnapshot', { snapshotId: snapshot.snapshotId }), { code: 'SNAPSHOT_NOT_FOUND' });
  } finally {
    await other.close();
  }
  assert.equal(createMcpTools({}, {}).some(tool => tool.name.includes('library_snapshot')), false);
});

test('snapshot, edit, restore and rollback are serialized and each restore backs up the current view library', async t => {
  const { add, names, call, cli } = await localLibrary(t);
  const [, snapshot] = await Promise.all([add('First'), call('createLibrarySnapshot', {}), add('Second')]);
  assert.equal(snapshot.viewCount, 1);
  const result = await cli('restore_library_snapshot', { snapshotId: snapshot.snapshotId });
  assert.deepEqual(await names(), ['First']);
  const { snapshots } = await cli('list_library_snapshots');
  assert.equal(snapshots[0].automatic, true);
  assert.equal(snapshots[0].snapshotId, result.backupSnapshotId);
  assert.equal(snapshots[0].viewCount, 2);
  await call('restoreLibrarySnapshot', { snapshotId: result.backupSnapshotId });
  assert.deepEqual(await names(), ['First', 'Second']);
});

test('snapshot IDs cannot import paths, unknown files, substituted copies or symlinks', async t => {
  const { add, snapshots, names, call } = await localLibrary(t);
  await add('Baseline');
  const { snapshotId, filename } = await call('createLibrarySnapshot', {});
  await add('Current');
  const source = path.join(snapshots, filename);
  const restore = args => call('restoreLibrarySnapshot', args);
  await assert.rejects(restore({ snapshotId: '../views.sqlite' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(restore({ snapshotId, path: source }), { code: 'INVALID_ARGUMENT' });
  const unknown = randomUUID();
  const imported = path.join(snapshots, unknown + '.sqlite');
  await copyFile(source, imported);
  await assert.rejects(restore({ snapshotId: unknown }), { code: 'SNAPSHOT_NOT_FOUND' });
  await assert.rejects(call('snapshotFile', { snapshotId: unknown }), { code: 'SNAPSHOT_NOT_FOUND' });
  const bytes = await readFile(source);
  bytes[0] ^= 1;
  await writeFile(source, bytes);
  await assert.rejects(restore({ snapshotId }), { code: 'SNAPSHOT_CHANGED' });
  await assert.rejects(call('snapshotFile', { snapshotId }), { code: 'SNAPSHOT_CHANGED' });
  if (process.platform !== 'win32') {
    await rename(source, source + '.old');
    await symlink(imported, source);
    await assert.rejects(restore({ snapshotId }), { code: 'SNAPSHOT_CHANGED' });
  }
  assert.deepEqual(await names(), ['Baseline', 'Current']);
  assert.equal((await call('listLibrarySnapshots', {})).snapshots.length, 1);
});

test('if automatic backup fails, restore preserves current data and removes the partial backup', async t => {
  const { file, add, snapshots, names, call } = await localLibrary(t);
  const { snapshotId, filename } = await call('createLibrarySnapshot', {});
  await add('Current');
  const db = new DatabaseSync(file);
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON library_snapshots BEGIN SELECT RAISE(ABORT,'no space'); END");
  db.close();
  await assert.rejects(call('restoreLibrarySnapshot', { snapshotId }), { code: 'SNAPSHOT_FAILED' });
  assert.deepEqual(await names(), ['Current']);
  assert.deepEqual(await readdir(snapshots), [filename]);
});
