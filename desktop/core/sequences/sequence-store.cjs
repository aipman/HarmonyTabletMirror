'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { visionError } = require('../../contracts/errors.cjs');

const { sequenceTables, readSequences, insertViews, insertSequences, insertTestCases } = require('../library/library-tables.cjs');

const applicationId = 0x46505345; // FPSE
const fields = 'sequenceId, name, description, stepCount, revision, createdAt, updatedAt';

function access(run) {
  try {
    return run();
  } catch (error) {
    if (error.errno !== undefined || error.code?.startsWith('ERR_SQLITE')) {
      throw visionError('SEQUENCE_STORE_FAILED', '无法读写步骤库，请检查文件是否损坏及目录权限');
    }
    throw error;
  }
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
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 500; PRAGMA secure_delete = ON; PRAGMA foreign_keys = ON');
    transaction(db, () => {
      const id = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (id === applicationId && version === 1) return;
      if (id || version || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        throw visionError('STORE_VERSION', '步骤库格式或版本不受支持');
      }
      db.exec(`
        ${sequenceTables}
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

// Recheck the previewed rows while holding the write lock on all attached
// databases. Never delete a newer revision or cascade to unreviewed children.
function removeLibraryRows(db, rows, visual, cases) {
  const changed = () => { throw visionError('LIBRARY_CHANGED', '库中数据已变化，请重新预览后再确认'); };
  function remove(sql) {
    const statement = db.prepare(sql);
    return (...args) => {
      if (statement.run(...args).changes !== 1) changed();
    };
  }

  if (visual) {
    const link = remove('DELETE FROM visual.view_links WHERE id = ? AND payload = ?');
    const feature = remove('DELETE FROM visual.view_features WHERE id = ? AND view_id = ? AND payload = ?');
    const view = remove(`DELETE FROM visual.views WHERE id = ? AND payload = ?
      AND NOT EXISTS (SELECT 1 FROM visual.view_features WHERE view_id = ?)`);
    const group = remove('DELETE FROM visual.view_groups WHERE id = ? AND payload = ?');
    for (const row of rows.links) link(row.linkId, JSON.stringify(row));
    for (const { features, ...row } of rows.views) {
      for (const item of features) feature(item.featureId, row.viewId, JSON.stringify(item));
      view(row.viewId, JSON.stringify(row), row.viewId);
    }
    for (const row of rows.groups) group(row.groupId, JSON.stringify(row));

    // Link endpoints and group IDs live inside JSON and have no SQL foreign keys.
    if (rows.views.length) {
      const ids = new Set(rows.views.map(row => row.viewId));
      for (const { payload } of db.prepare('SELECT payload FROM visual.view_links').iterate()) {
        const { fromViewId, toViewId } = JSON.parse(payload);
        if (ids.has(fromViewId) || ids.has(toViewId)) changed();
      }
    }
    if (rows.groups.length) {
      const ids = new Set(rows.groups.map(row => row.groupId));
      for (const { payload } of db.prepare('SELECT payload FROM visual.views').iterate()) {
        if (ids.has(JSON.parse(payload).groupId)) changed();
      }
    }
  }
  if (rows.sequences.length) {
    const sequence = remove('DELETE FROM sequences WHERE sequenceId = ? AND revision = ?');
    for (const row of rows.sequences) sequence(row.sequenceId, row.revision);
  }
  if (cases) {
    const expected = new Map((rows.runs ?? []).map(run => [run.runId, run]));
    const runs = db.prepare('SELECT runId, revision FROM cases.case_runs WHERE caseId = ?');
    const test = remove('DELETE FROM cases.test_cases WHERE caseId = ? AND revision = ?');
    for (const row of rows.testCases) {
      for (const { runId, revision } of runs.iterate(row.caseId)) {
        const run = expected.get(runId);
        if (!run || run.caseId !== row.caseId || run.revision !== revision) changed();
        expected.delete(runId);
      }
      test(row.caseId, row.revision); // Foreign key cascade removes only this case's runs.
    }
    if (expected.size) changed();
  }
}

function openSequenceStore(file = ':memory:') {
  const db = access(() => openDatabase(file));

  function query(run) {
    if (!db.isOpen) throw visionError('CANCELLED', '步骤库已关闭');
    return access(run);
  }

  const change = run => query(() => transaction(db, run));

  // Only attach trusted working databases. The portable file is validated and
  // closed before this transaction so its schema is never executed here.
  function writeLibrary(rows, viewFile, caseFile, remove) {
    const visual = viewFile && viewFile !== ':memory:' &&
      (rows.groups.length || rows.views.length || rows.links.length);
    return query(() => {
      if (visual) db.prepare('ATTACH DATABASE ? AS visual').run(viewFile);
      try {
        if (caseFile) db.prepare('ATTACH DATABASE ? AS cases').run(caseFile);
        try {
          transaction(db, () => {
            if (remove) return removeLibraryRows(db, rows, visual, caseFile);
            if (visual) insertViews(db, rows, true);
            if (rows.sequences.length) insertSequences(db, rows.sequences);
            if (caseFile) insertTestCases(db, rows.testCases, true);
          });
        } finally {
          if (caseFile) db.exec('DETACH DATABASE cases');
        }
      } finally {
        if (visual) db.exec('DETACH DATABASE visual');
      }
    });
  }

  function existing(sequenceId, revision) {
    const row = db.prepare('SELECT revision FROM sequences WHERE sequenceId = ?').get(sequenceId);
    if (!row) throw visionError('SEQUENCE_NOT_FOUND', '找不到指定的步骤序列');
    if (revision !== undefined && row.revision !== revision) {
      throw visionError('SEQUENCE_CONFLICT', '步骤序列已被修改，请刷新后重试');
    }
  }

  function read(sequenceId) {
    const row = db.prepare(`SELECT ${fields}, steps FROM sequences WHERE sequenceId = ?`).get(sequenceId);
    if (!row) throw visionError('SEQUENCE_NOT_FOUND', '找不到指定的步骤序列');
    let steps;
    try {
      steps = JSON.parse(row.steps);
    } catch {}
    if (!Array.isArray(steps) || steps.length !== row.stepCount) {
      throw visionError('SEQUENCE_CORRUPT', '步骤序列数据已损坏');
    }
    return { ...row, steps };
  }

  return {
    readLibrary: () => query(() => readSequences(db)),
    appendLibrary: (rows, viewFile, caseFile) => writeLibrary(rows, viewFile, caseFile, false),
    removeLibrary: (rows, viewFile, caseFile) => writeLibrary(rows, viewFile, caseFile, true),
    list: () => query(() => ({
      sequences: db.prepare(`SELECT ${fields} FROM sequences ORDER BY updatedAt DESC`).all().map(row => ({ ...row })),
    })),
    get: ({ sequenceId }) => query(() => read(sequenceId)),
    save: ({ sequenceId, revision, name, description = '', steps }) => change(() => {
      // Serialize the revision check and timestamp assignment across all database handles.
      const last = db.prepare('SELECT MAX(updatedAt) AS stamp FROM sequences').get().stamp;
      const now = Math.max(Date.now(), (last ?? 0) + 1);
      const json = JSON.stringify(steps);
      if (sequenceId === undefined) {
        sequenceId = randomUUID();
        db.prepare(`INSERT INTO sequences (${fields}, steps) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`)
          .run(sequenceId, name, description, steps.length, now, now, json);
      } else {
        existing(sequenceId, revision);
        db.prepare(`UPDATE sequences SET name = ?, description = ?, steps = ?, stepCount = ?,
                    revision = revision + 1, updatedAt = ? WHERE sequenceId = ?`)
          .run(name, description, json, steps.length, now, sequenceId);
      }
      return read(sequenceId);
    }),
    remove: ({ sequenceId, revision }) => change(() => {
      existing(sequenceId, revision);
      db.prepare('DELETE FROM sequences WHERE sequenceId = ?').run(sequenceId);
      return { sequenceId, removed: true };
    }),
    close() { if (db.isOpen) db.close(); },
  };
}

module.exports = { openSequenceStore };
