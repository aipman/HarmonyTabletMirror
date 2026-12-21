'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { viewSchemas } = require('../../contracts/view-contract.cjs');
const { visionError } = require('../../contracts/errors.cjs');
const { decode } = require('../vision/view-pixels.cjs');

const maxSamples = 128;
const maxBytes = 256 * 1024 * 1024;
const maxFrameBytes = 40 * 1024 * 1024;
const applicationId = 0x484d5350;
const fields = 'sampleId, expectedViewId, label, frameId, width, height, mime, length(data) AS bytes, createdAt';
const annotation = viewSchemas.saveViewSample.omit({ frameRef: true });

function parseAnnotation(input) {
  const result = annotation.safeParse(input);
  if (!result.success) throw visionError('INVALID_ARGUMENT', '请指定预期视图或 null，标签最多 120 个字符');
  return result.data;
}

function transaction(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function openDatabase(file) {
  if (file) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const parent = fs.lstatSync(dir);
    if (!parent.isDirectory() || (process.platform !== 'win32' && (parent.mode & 0o022))) {
      throw visionError('SAMPLE_STORE_UNSAFE', '请使用独立的私有样本目录');
    }
    // SQLite normally creates a database using the process umask. Reserve a
    // private file first, including when another client opens it concurrently.
    try {
      fs.closeSync(fs.openSync(file, 'wx', 0o600));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o077))) {
      throw visionError('SAMPLE_STORE_UNSAFE', '请使用独立的私有样本文件');
    }
  }
  const db = new DatabaseSync(file || ':memory:');
  try {
    db.exec('PRAGMA busy_timeout = 500; PRAGMA secure_delete = ON');
    transaction(db, () => {
      const id = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (id === applicationId && version === 1) return;
      if (id || version || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        throw visionError('STORE_VERSION', '样本库格式或版本不受支持');
      }
      db.exec(`
        CREATE TABLE samples (
          sampleId TEXT PRIMARY KEY, expectedViewId TEXT, label TEXT, frameId TEXT NOT NULL,
          width INTEGER NOT NULL, height INTEGER NOT NULL, mime TEXT NOT NULL, grayscale INTEGER NOT NULL,
          capturedAt REAL, createdAt INTEGER NOT NULL, data BLOB NOT NULL
        ) STRICT;
        PRAGMA application_id = ${applicationId};
        PRAGMA user_version = 1;
      `);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function metadata(row) {
  const { label, ...sample } = row;
  return label ? { ...sample, label } : sample;
}

function createSampleStore(file) {
  if (file === ':memory:') file = undefined;
  let db;
  let closed = false;

  function access(create, run) {
    if (closed) throw visionError('CANCELLED', '样本库已关闭');
    try {
      if (!db && (create || !file || fs.existsSync(file))) db = openDatabase(file);
      return run(db);
    } catch (error) {
      if (error.errno !== undefined || error.code?.startsWith('ERR_SQLITE')) {
        throw visionError('SAMPLE_STORE_FAILED', '无法读写本地复测样本库');
      }
      throw error;
    }
  }

  function existing(sampleId, run) {
    if (!viewSchemas.removeViewSample.shape.sampleId.safeParse(sampleId).success) {
      throw visionError('INVALID_ARGUMENT', '请指定样本标识');
    }
    return access(false, db => {
      const row = db && run(db);
      if (!row) throw visionError('SAMPLE_NOT_FOUND', '找不到已保存的复测样本');
      return row;
    });
  }

  return {
    async save(frame, input) {
      const { expectedViewId, label } = parseAnnotation(input);
      if (!(frame?.data instanceof Uint8Array) || !frame.data.byteLength) {
        throw visionError('INVALID_FRAME', '请提供有效的样本画面');
      }
      if (frame.data.byteLength > maxFrameBytes) throw visionError('LIMIT_REACHED', '单张样本不能超过 40 MiB');
      try {
        decode(frame);
      } catch {
        throw visionError('INVALID_FRAME', '无法解码样本画面，请重新截图');
      }
      const sampleId = randomUUID();
      const { frameId, width, height, mime, capturedAt, grayscale, data } = frame;
      const privateIds = [frame.deviceId, frame.sessionId, frame.screenId];
      const keepId = typeof frameId === 'string' && frameId.length > 0 && frameId.length <= 200 &&
        !privateIds.some(id => id && frameId.includes(id));
      // Keep quota accounting and insertion in the same write transaction
      // even across independent processes. Never evict human-labeled samples.
      return access(true, db => transaction(db, () => {
        const usage = db.prepare('SELECT count(*) AS count, total(length(data)) AS bytes FROM samples').get();
        if (usage.count >= maxSamples || usage.bytes + data.byteLength > maxBytes) {
          throw visionError('LIMIT_REACHED', '样本库上限为 128 张或 256 MiB，请先移除不需要的样本');
        }
        return metadata(db.prepare(`INSERT INTO samples (
          sampleId, expectedViewId, label, frameId, width, height, mime, grayscale, capturedAt, createdAt, data
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${fields}`).get(
          sampleId, expectedViewId, label || null, keepId ? frameId : sampleId, width, height, mime,
          grayscale === true ? 1 : 0, Number.isFinite(capturedAt) ? capturedAt : null, Date.now(), data,
        ));
      }));
    },
    async list() {
      return access(false, db => db?.prepare(`SELECT ${fields} FROM samples ORDER BY rowid`).all().map(metadata) ?? []);
    },
    async get(sampleId) {
      const { capturedAt, grayscale, data, ...record } = existing(sampleId, db =>
        db.prepare(`SELECT ${fields}, capturedAt, grayscale, data FROM samples WHERE sampleId = ?`).get(sampleId));
      const { frameId, width, height, mime } = record;
      return { sample: metadata(record), frame: { frameId, width, height, mime, grayscale: !!grayscale, data,
        ...(capturedAt !== null ? { capturedAt } : {}) } };
    },
    async label(sampleId, input) {
      const { expectedViewId, label } = parseAnnotation(input);
      return metadata(existing(sampleId, db => db.prepare(`UPDATE samples SET expectedViewId = ?,
        label = CASE WHEN ? THEN label ELSE ? END WHERE sampleId = ? RETURNING ${fields}`)
        .get(expectedViewId, label === undefined ? 1 : 0, label || null, sampleId)));
    },
    async remove(sampleId) {
      existing(sampleId, db => db.prepare('DELETE FROM samples WHERE sampleId = ? RETURNING sampleId').get(sampleId));
      return { sampleId };
    },
    async close() {
      if (!closed) db?.close();
      closed = true;
    },
  };
}

module.exports = { createSampleStore };
