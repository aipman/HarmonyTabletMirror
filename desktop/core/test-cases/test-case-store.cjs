'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { visionError } = require('../../contracts/errors.cjs');
const { testCaseSchemas } = require('../../contracts/test-case-contract.cjs');
const { testCaseTables, readTestCases, insertTestCases } = require('../library/library-tables.cjs');

const applicationId = 0x56545443; // VTTC
const fields = 'caseId, title, revision, stepCount, automatedCount, createdAt, updatedAt';

function access(run) {
  try {
    return run();
  } catch (error) {
    if (error.errno !== undefined || error.code?.startsWith('ERR_SQLITE')) {
      throw visionError('TEST_CASE_STORE_FAILED', '无法读写测试用例库，请检查文件是否损坏及目录权限');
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
        throw visionError('STORE_VERSION', '测试用例库格式或版本不受支持');
      }
      db.exec(`
        ${testCaseTables}
        CREATE TABLE case_runs (
          runId TEXT PRIMARY KEY, caseId TEXT NOT NULL REFERENCES test_cases(caseId) ON DELETE CASCADE,
          revision INTEGER NOT NULL, status TEXT NOT NULL, snapshot TEXT NOT NULL
        ) STRICT;
        CREATE INDEX runs_by_case ON case_runs(caseId);
        CREATE INDEX runs_by_revision ON case_runs(caseId, revision);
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

const corrupt = () => visionError('TEST_CASE_CORRUPT', '测试用例数据已损坏');

function parse(text) {
  try { return JSON.parse(text); }
  catch { throw corrupt(); }
}

function openTestCaseStore(file = ':memory:') {
  const db = access(() => openDatabase(file));
  const write = run => access(() => transaction(db, run));

  function check(record, revision) {
    if (!record) throw visionError('TEST_CASE_NOT_FOUND', '测试用例不存在');
    if (revision !== undefined && record.revision !== revision) {
      throw visionError('TEST_CASE_CONFLICT', '测试用例已被修改，请刷新后重试');
    }
  }

  function existing(caseId, revision) {
    check(db.prepare('SELECT revision FROM test_cases WHERE caseId = ?').get(caseId), revision);
  }

  function read({ caseId, revision }) {
    const row = db.prepare(`SELECT ${fields}, preconditions, postconditions, steps FROM test_cases WHERE caseId = ?`).get(caseId);
    check(row, revision);
    const { stepCount, automatedCount, createdAt, updatedAt, ...input } = row;
    const data = testCaseSchemas.saveTestCase.safeParse({ ...input, steps: parse(row.steps) });
    if (!data.success || data.data.steps.length !== stepCount ||
        data.data.steps.filter(step => step.sequenceId).length !== automatedCount) throw corrupt();
    return { ...data.data, stepCount, automatedCount, createdAt, updatedAt };
  }

  function list({ query, limit, offset }) {
    // Search literal values rather than LIKE patterns or the encoded JSON.
    const where = query ? `WHERE instr(lower(caseId), lower($q)) OR instr(lower(title), lower($q))
      OR instr(lower(preconditions), lower($q))
      OR instr(lower(postconditions), lower($q)) OR EXISTS (
        SELECT 1 FROM json_each(c.steps) AS step
        WHERE instr(lower(step.value ->> 'action'), lower($q)) OR instr(lower(step.value ->> 'expectedResult'), lower($q))
      )` : '';
    const params = query ? { $q: query } : {};
    const total = db.prepare(`SELECT count(*) AS n FROM test_cases c ${where}`).get(params).n;
    const rows = db.prepare(`SELECT ${fields}, (SELECT status FROM case_runs r
        WHERE r.caseId = c.caseId AND r.revision = c.revision ORDER BY rowid DESC LIMIT 1) AS latestStatus
      FROM test_cases c ${where} ORDER BY updatedAt DESC LIMIT ? OFFSET ?`).all(params, limit, offset);
    return { testCases: rows.map(({ latestStatus, ...row }) => ({ ...row, ...(latestStatus && { latestStatus }) })), total };
  }

  function save({ caseId, revision, title, preconditions, postconditions, steps }) {
    if (caseId) existing(caseId, revision);
    const latest = db.prepare('SELECT max(updatedAt) AS stamp FROM test_cases').get().stamp;
    const now = Math.max(Date.now(), (latest ?? 0) + 1);
    const count = steps.filter(step => step.sequenceId).length;
    const json = JSON.stringify(steps);
    if (!caseId) {
      caseId = randomUUID();
      db.prepare(`INSERT INTO test_cases (${fields}, preconditions, postconditions, steps)
        VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`)
        .run(caseId, title, steps.length, count, now, now, preconditions, postconditions, json);
    } else {
      db.prepare(`UPDATE test_cases SET title = ?, revision = revision + 1, stepCount = ?, automatedCount = ?,
        updatedAt = ?, preconditions = ?, postconditions = ?, steps = ? WHERE caseId = ?`)
        .run(title, steps.length, count, now, preconditions, postconditions, json, caseId);
    }
    return read({ caseId });
  }

  function history({ caseId, limit, offset }) {
    existing(caseId);
    const total = db.prepare('SELECT count(*) AS n FROM case_runs WHERE caseId = ?').get(caseId).n;
    const rows = db.prepare(`SELECT runId, revision, snapshot FROM case_runs
      WHERE caseId = ? ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(caseId, limit, offset);
    const runs = rows.map(row => {
      const run = parse(row.snapshot);
      if (run?.caseId !== caseId || run.runId !== row.runId || run.revision !== row.revision || !Array.isArray(run.results)) {
        throw corrupt();
      }
      return run;
    });
    return { runs, total };
  }

  function remove({ caseId, revision }) {
    existing(caseId, revision);
    db.prepare('DELETE FROM test_cases WHERE caseId = ?').run(caseId);
    return { caseId, revision, removed: true };
  }

  function changeLibrary(rows, commit, deleting) {
    if (file !== ':memory:') return commit(file);
    // Private in-memory databases cannot be attached by path. Hold the case
    // transaction open until the sequence and view changes have succeeded.
    write(() => {
      if (deleting) rows.forEach(remove);
      else insertTestCases(db, rows);
      commit();
    });
  }

  return {
    readLibrary: () => access(() => readTestCases(db, parse)),
    readRunIndex: () => access(() => db.prepare('SELECT caseId, runId, revision FROM case_runs ORDER BY rowid').all()
      .map(row => ({ ...row }))),
    appendLibrary: (rows, commit) => changeLibrary(rows, commit, false),
    removeLibrary: (rows, commit) => changeLibrary(rows, commit, true),
    list: args => access(() => list(args)),
    get: args => access(() => read(args)),
    save: args => write(() => save(args)),
    remove: row => write(() => remove(row)),
    record: run => write(() => {
      // An automated run may finish after another process edited the case.
      // Its snapshot still belongs to the version that actually ran.
      existing(run.caseId, run.source === 'manual' ? run.revision : undefined);
      db.prepare('INSERT INTO case_runs (runId, caseId, revision, status, snapshot) VALUES (?, ?, ?, ?, ?)')
        .run(run.runId, run.caseId, run.revision, run.status, JSON.stringify(run));
    }),
    history: args => access(() => history(args)),
    close: () => db.close(),
  };
}

module.exports = { openTestCaseStore };
