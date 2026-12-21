'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const { createSampleStore } = require('../../../desktop/core/views/view-samples.cjs');
const { decode } = require('../../../desktop/core/vision/view-pixels.cjs');
const { extract, match } = require('../../../desktop/core/vision/view-matching.cjs');

function picture() {
  return { frameId: 'sample-frame', capturedAt: 100, mime: 'image/rgba', width: 8, height: 8,
    data: Buffer.alloc(8 * 8 * 4, 255) };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmt-samples-'));
  const file = path.join(root, 'private', 'samples.sqlite');
  const stores = [];
  t.after(async () => {
    await Promise.all(stores.map(store => store.close()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { file, open() {
    const store = createSampleStore(file);
    stores.push(store);
    return store;
  } };
}

test('saves only on request and reopens private samples without device/session details or shared pixel buffers', async t => {
  const { file, open } = fixture(t);
  const first = open();
  assert.deepEqual(await first.list(), []);
  await assert.rejects(first.get('missing'), { code: 'SAMPLE_NOT_FOUND' });
  assert.equal(fs.existsSync(file), false);
  const frame = { ...picture(), frameId: 'secret-session:123', sessionId: 'secret-session',
    deviceId: 'secret-device', screenId: 'secret-screen', properties: { token: 'secret-token' } };
  const saved = await first.save(frame, { expectedViewId: 'menu', label: ' 深色首页 ' });
  assert.equal(saved.label, '深色首页');
  assert.equal(saved.frameId, saved.sampleId);
  assert.equal(saved.data, undefined);
  assert.equal(saved.bytes, frame.data.length);
  frame.data.fill(0);
  await first.close();
  await assert.rejects(first.list(), { code: 'CANCELLED' });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(fs.readFileSync(file).includes('secret-'), false);
  const second = open();
  assert.deepEqual(await second.list(), [saved]);
  const { sample, frame: restored } = await second.get(saved.sampleId);
  assert.deepEqual(sample, saved);
  assert.equal(restored.data[0], 255);
  assert.equal(restored.capturedAt, frame.capturedAt);
  assert.equal(restored.deviceId, undefined);
  assert.equal(restored.sessionId, undefined);
  restored.data.fill(0);
  assert.equal((await second.get(saved.sampleId)).frame.data[0], 255);
});

test('lossless byte storage preserves encoded frames and relabeling only changes the annotation', async t => {
  const store = createSampleStore();
  t.after(() => store.close());
  const raw = picture();
  const feature = extract(raw, [], { kind: 'color', region: { x: 0, y: 0, width: 1, height: 1 } });
  for (const [mime, data] of [['image/png', PNG.sync.write(raw)], ['image/jpeg', jpeg.encode(raw).data]]) {
    const saved = await store.save({ ...raw, mime, data }, { expectedViewId: null, label: 'unknown' });
    const corrected = await store.label(saved.sampleId, { expectedViewId: 'home' });
    assert.deepEqual(corrected, { ...saved, expectedViewId: 'home' });
    const relabeled = await store.label(saved.sampleId, { expectedViewId: null, label: '' });
    assert.equal(relabeled.label, undefined);
    const { sample, frame } = await store.get(saved.sampleId);
    assert.deepEqual(sample, relabeled);
    assert.equal(frame.frameId, raw.frameId);
    assert.equal(frame.mime, mime);
    assert.deepEqual(Buffer.from(frame.data), data);
    assert.equal((await match(decode(frame), feature)).status, 'matched');
    assert.deepEqual(await store.remove(saved.sampleId), { sampleId: saved.sampleId });
    await assert.rejects(store.get(saved.sampleId), { code: 'SAMPLE_NOT_FOUND' });
    await assert.rejects(store.remove(saved.sampleId), { code: 'SAMPLE_NOT_FOUND' });
    await assert.rejects(store.label(saved.sampleId, { expectedViewId: 'new' }), { code: 'SAMPLE_NOT_FOUND' });
  }
});

test('invalid and oversized inputs fail before creating a database', async t => {
  const { file, open } = fixture(t);
  const store = open();
  const annotation = { expectedViewId: null };
  for (const input of [{}, { expectedViewId: 1 }, { expectedViewId: '' }, { ...annotation, label: 'x'.repeat(121) }]) {
    await assert.rejects(store.save(picture(), input), { code: 'INVALID_ARGUMENT' });
  }
  for (const fields of [{ width: 9 }, { data: null }, { mime: 'image/png' }, { mime: 'invalid' }]) {
    await assert.rejects(store.save({ ...picture(), ...fields }, annotation), { code: 'INVALID_FRAME' });
  }
  await assert.rejects(store.save({ ...picture(), data: new Uint8Array(40 * 1024 * 1024 + 1) }, annotation),
    { code: 'LIMIT_REACHED' });
  await assert.rejects(store.get(undefined), { code: 'INVALID_ARGUMENT' });
  assert.equal(fs.existsSync(file), false);
});

test('independent clients share one quota and recover after a rejected insertion', async t => {
  const { open } = fixture(t);
  const a = open(), b = open(), frame = picture();
  const attempts = await Promise.allSettled(Array.from({ length: 129 }, (_, i) =>
    (i % 2 ? a : b).save(frame, { expectedViewId: null })));
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 128);
  assert.equal(attempts.find(item => item.status === 'rejected').reason.code, 'LIMIT_REACHED');
  const samples = await a.list();
  assert.equal(new Set(samples.map(sample => sample.sampleId)).size, 128);
  await b.remove(samples[0].sampleId);
  const saved = await a.save(frame, { expectedViewId: null });
  assert.deepEqual((await b.get(saved.sampleId)).sample, saved);
});

test('refuses to mix samples into an existing unrelated SQLite database', async t => {
  const { file, open } = fixture(t);
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(file, '', { mode: 0o600 });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE views (id TEXT); PRAGMA user_version = 1');
    await assert.rejects(open().save(picture(), { expectedViewId: null }), { code: 'STORE_VERSION' });
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'samples'").get().n, 0);
  } finally {
    db.close();
  }
});

test('never follows links to a different private store or writes to a shared directory',
  { skip: process.platform === 'win32' }, async t => {
    const { file, open } = fixture(t);
    const dir = path.dirname(file);
    const other = path.join(path.dirname(dir), 'other');
    fs.mkdirSync(other, { mode: 0o700 });
    fs.symlinkSync(other, dir);
    const save = () => open().save(picture(), { expectedViewId: null });
    await assert.rejects(save(), { code: 'SAMPLE_STORE_UNSAFE' });
    assert.deepEqual(fs.readdirSync(other), []);
    fs.unlinkSync(dir);
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o770);
    await assert.rejects(save(), { code: 'SAMPLE_STORE_UNSAFE' });
    fs.chmodSync(dir, 0o700);
    const target = path.join(other, 'file');
    fs.writeFileSync(target, '', { mode: 0o600 });
    fs.symlinkSync(target, file);
    await assert.rejects(save(), { code: 'SAMPLE_STORE_UNSAFE' });
    assert.equal(fs.statSync(target).size, 0);
  });
