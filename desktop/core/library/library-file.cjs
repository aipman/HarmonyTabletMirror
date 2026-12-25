'use strict';

const fs = require('node:fs/promises');
const { constants, createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { visionError, signalCheck } = require('../../contracts/errors.cjs');
const {
  viewTables, sequenceTables, testCaseTables, insertViews, insertSequences, insertTestCases, readSequences, readTestCases,
} = require('./library-tables.cjs');

const applicationId = 0x46504c42; // FPLB
const maxBytes = 256 * 1024 * 1024;
const schema = viewTables + sequenceTables + `
  CREATE TABLE library_info (scope TEXT NOT NULL, createdAt INTEGER NOT NULL) STRICT;
`;
// Preserve v1 for the two original exports so they still open in older clients.
const formats = new Map([
  [1, { schema, scopes: ['all', 'sequences'] }],
  [2, { schema: schema + testCaseTables, scopes: ['project'] }],
]);
const invalid = () => visionError('LIBRARY_INVALID', '请选择氛围测试导出的有效数据库文件');
const tooLarge = () => visionError('LIBRARY_TOO_LARGE', '数据库文件超过导入导出大小限制');
const pathError = () => visionError('LIBRARY_PATH_INVALID', '请选择其他数据库文件位置');
const exists = () => visionError('LIBRARY_FILE_EXISTS', '目标数据库文件已经存在');

async function checksum(file, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

function writeDatabase(file, data, scope) {
  const db = new DatabaseSync(file);
  try {
    const version = scope === 'project' ? 2 : 1;
    db.exec(`PRAGMA foreign_keys = ON; PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${version};`);
    db.exec('BEGIN IMMEDIATE;' + formats.get(version).schema);
    db.prepare('INSERT INTO library_info VALUES (?, ?)').run(scope, Date.now());
    insertViews(db, data);
    insertSequences(db, data.sequences);
    if (version === 2) insertTestCases(db, data.testCases);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

// Verify the exact versioned schema before issuing any queries against a supplied table.
// Never execute schema text taken from the portable database.
function schemaRows(db) {
  return db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY type, name').all();
}
function verifyDatabase(db) {
  db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA cell_size_check = ON');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const format = formats.get(version);
  if (db.prepare('PRAGMA application_id').get().application_id !== applicationId || !format) throw invalid();
  if (!format.expected) {
    const model = new DatabaseSync(':memory:');
    try {
      model.exec(format.schema);
      format.expected = JSON.stringify(schemaRows(model));
    } finally { model.close(); }
  }
  if (JSON.stringify(schemaRows(db)) !== format.expected) throw invalid();
  let remaining = 100_000;
  const tables = ['views', 'view_groups', 'view_links', 'view_features', 'sequences'];
  if (version === 2) tables.push('test_cases');
  for (const table of tables) {
    remaining -= db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
    if (remaining < 0) throw tooLarge();
  }
  const info = db.prepare('SELECT scope FROM library_info LIMIT 2').all();
  if (info.length !== 1 || !format.scopes.includes(info[0].scope) ||
      db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) throw invalid();
  return version;
}

function readDatabase(file) {
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    const version = verifyDatabase(db);
    function parse(row, key) {
      const payload = JSON.parse(row.payload);
      if (typeof row.id !== 'string' || payload?.[key] !== row.id) throw invalid();
      return payload;
    }
    function all(table, key) {
      return db.prepare('SELECT id, payload FROM ' + table + ' ORDER BY rowid').all().map(row => parse(row, key));
    }
    const views = all('views', 'viewId');
    const features = new Map();
    for (const view of views) {
      if (Object.hasOwn(view, 'features')) throw invalid();
      view.features = [];
      features.set(view.viewId, view.features);
    }
    for (const row of db.prepare('SELECT * FROM view_features ORDER BY rowid').iterate()) {
      features.get(row.view_id).push(parse(row, 'featureId'));
    }
    return {
      groups: all('view_groups', 'groupId'), views, links: all('view_links', 'linkId'), sequences: readSequences(db),
      ...(version === 2 && { testCases: readTestCases(db) }),
    };
  } finally { db.close(); }
}

async function stat(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function checkTarget(file, overwrite, protectedFiles) {
  const target = await stat(file);
  if (target && (!target.isFile() || target.nlink !== 1)) throw pathError();
  if (target && !overwrite) throw exists();
  const realTarget = path.join(await fs.realpath(path.dirname(file)), path.basename(file));
  for (const local of protectedFiles) {
    if (!local || local === ':memory:') continue;
    const info = await stat(local);
    if (realTarget === path.resolve(local) || (info && target && info.dev === target.dev && info.ino === target.ino)) {
      throw pathError();
    }
  }
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (await stat(file + suffix)) throw pathError();
  }
  return target;
}

async function writeLibraryFile({ filePath, scope, overwrite }, data, protectedFiles, signal) {
  const target = await checkTarget(filePath, overwrite, protectedFiles);
  const dir = await fs.mkdtemp(path.join(path.dirname(filePath), '.vibe-testing-'));
  const staged = path.join(dir, 'library.sqlite');
  try {
    signalCheck(signal);
    await fs.writeFile(staged, '', { flag: 'wx', mode: 0o600 });
    writeDatabase(staged, data, scope);
    if ((await fs.stat(staged)).size > maxBytes) throw tooLarge();
    const digest = await checksum(staged, signal);
    const current = await checkTarget(filePath, overwrite, protectedFiles);
    signalCheck(signal);
    if (current) {
      if (!target || target.ino !== current.ino || target.mtimeMs !== current.mtimeMs) throw exists();
      await fs.rename(staged, filePath);
    } else {
      // Publish without replacing a file created between the dialog and this call.
      try { await fs.link(staged, filePath); }
      catch (error) {
        // Removable drives such as exFAT may not support hard links.
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) throw error;
        await fs.copyFile(staged, filePath, constants.COPYFILE_EXCL);
      }
    }
    return digest;
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function readLibraryFile(filePath, signal) {
  const source = await stat(filePath);
  if (!source?.isFile()) throw pathError();
  if (source.size > maxBytes) throw tooLarge();
  // Isolate the selected file from any adjacent SQLite journals or WAL files.
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'vibe-testing-import-'));
  try {
    const staged = path.join(dir, 'library.sqlite');
    await fs.copyFile(filePath, staged);
    if ((await fs.stat(staged)).size > maxBytes) throw tooLarge();
    const digest = await checksum(staged, signal);
    signalCheck(signal);
    try { return { digest, data: readDatabase(staged) }; }
    catch (error) {
      if (error.code === 'LIBRARY_TOO_LARGE') throw error;
      throw invalid();
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

module.exports = { readLibraryFile, writeLibraryFile };
