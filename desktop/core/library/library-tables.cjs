'use strict';

// The portable file uses the same record layout as the two working databases.
// Only these data tables travel. Local samples, history and credentials stay put.
const viewTables = `
  CREATE TABLE view_groups (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
  CREATE TABLE views (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
  CREATE TABLE view_features (
    id TEXT PRIMARY KEY, view_id TEXT NOT NULL REFERENCES views(id) ON DELETE CASCADE, payload TEXT NOT NULL
  );
  CREATE INDEX view_features_by_view ON view_features(view_id);
  CREATE TABLE view_links (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
`;
const sequenceTables = `
  CREATE TABLE sequences (
    sequenceId TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
    steps TEXT NOT NULL, stepCount INTEGER NOT NULL, revision INTEGER NOT NULL,
    createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX sequences_by_time ON sequences(updatedAt DESC);
`;

// Only the current definitions travel with a library. Execution history
// (case_runs) and its snapshots exist solely in the working case database.
const testCaseTables = `
  CREATE TABLE test_cases (
    caseId TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL,
    stepCount INTEGER NOT NULL, automatedCount INTEGER NOT NULL,
    createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    preconditions TEXT NOT NULL, postconditions TEXT NOT NULL, steps TEXT NOT NULL
  ) STRICT;
  CREATE INDEX cases_updated ON test_cases(updatedAt DESC);
`;

function insertTestCases(db, rows, attached = false) {
  const insert = db.prepare(`INSERT INTO ${attached ? 'cases.' : ''}test_cases
    (caseId, title, revision, stepCount, automatedCount, createdAt, updatedAt, preconditions, postconditions, steps)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run(row.caseId, row.title, row.revision, row.stepCount, row.automatedCount, row.createdAt,
      row.updatedAt, row.preconditions, row.postconditions, JSON.stringify(row.steps));
  }
}

function insertSequences(db, sequences) {
  const insert = db.prepare(`INSERT INTO sequences
    (sequenceId, name, description, steps, stepCount, revision, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of sequences) {
    insert.run(row.sequenceId, row.name, row.description, JSON.stringify(row.steps),
      row.steps.length, row.revision, row.createdAt, row.updatedAt);
  }
}

function insertViews(db, { groups, views, links }, attached = false) {
  const prefix = attached ? 'visual.' : '';
  const add = table => db.prepare('INSERT INTO ' + prefix + table + ' (id, payload) VALUES (?, ?)');
  const group = add('view_groups'), view = add('views'), link = add('view_links');
  const feature = db.prepare('INSERT INTO ' + prefix + 'view_features (id, view_id, payload) VALUES (?, ?, ?)');
  for (const row of groups) group.run(row.groupId, JSON.stringify(row));
  for (const { features, ...row } of views) {
    view.run(row.viewId, JSON.stringify(row));
    for (const item of features) feature.run(item.featureId, row.viewId, JSON.stringify(item));
  }
  for (const row of links) link.run(row.linkId, JSON.stringify(row));
}

function readSequences(db) {
  return db.prepare('SELECT * FROM sequences ORDER BY rowid').all()
    .map(row => ({ ...row, steps: JSON.parse(row.steps) }));
}

function readTestCases(db, parse = JSON.parse) {
  return db.prepare('SELECT * FROM test_cases ORDER BY rowid').all()
    .map(row => ({ ...row, steps: parse(row.steps) }));
}

module.exports = {
  viewTables, sequenceTables, testCaseTables, insertViews, insertSequences, insertTestCases, readSequences, readTestCases,
};
