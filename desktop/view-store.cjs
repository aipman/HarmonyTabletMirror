'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs/promises');
const path = require('node:path');
const { visionError } = require('./view-contract.cjs');

const version = 1;
const empty = () => ({ groups: [], views: [], links: [] });

async function readLegacy(file) {
  if (!file) return empty();
  const raw = await fs.readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (raw === undefined) return empty();
  const data = JSON.parse(raw);
  if (data?.version !== version || !Array.isArray(data.views) || !Array.isArray(data.links) ||
      (data.groups !== undefined && !Array.isArray(data.groups))) {
    throw visionError('STORE_VERSION', '视图库版本不受支持');
  }
  return { ...data, groups: data.groups ?? [] };
}

async function openViewStore(file, legacyFile) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 500');
    function transaction(save) {
      db.exec('BEGIN IMMEDIATE');
      try {
        save();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }

    const schema = db.prepare('PRAGMA user_version');
    const schemaVersion = schema.get().user_version;
    if (schemaVersion === 0) {
      const legacy = await readLegacy(legacyFile);
      transaction(() => {
        if (schema.get().user_version === version) return;
        db.exec(`
          CREATE TABLE view_groups (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
          CREATE TABLE views (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
          CREATE TABLE view_features (
            id TEXT PRIMARY KEY, view_id TEXT NOT NULL REFERENCES views(id) ON DELETE CASCADE, payload TEXT NOT NULL
          );
          CREATE INDEX view_features_by_view ON view_features(view_id);
          CREATE TABLE view_links (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        `);
        write(legacy);
        db.exec('PRAGMA user_version = ' + version);
      });
    } else if (schemaVersion !== version) {
      throw visionError('STORE_VERSION', '视图库版本不受支持');
    }

    function syncRows(table, rows) {
      const existing = new Map(db.prepare('SELECT id, payload FROM ' + table).all().map(row => [row.id, row.payload]));
      const put = db.prepare('INSERT INTO ' + table + ' (id, payload) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload');
      const remove = db.prepare('DELETE FROM ' + table + ' WHERE id = ?');
      for (const [id, payload] of rows) {
        const serialized = JSON.stringify(payload);
        if (existing.get(id) !== serialized) put.run(id, serialized);
        existing.delete(id);
      }
      for (const id of existing.keys()) remove.run(id);
    }

    function write(data) {
      syncRows('view_groups', data.groups.map(group => [group.groupId, group]));
      syncRows('views', data.views.map(({ features, ...view }) => [view.viewId, view]));
      const existing = new Map(db.prepare('SELECT id, payload FROM view_features').all().map(row => [row.id, row.payload]));
      const put = db.prepare(`
        INSERT INTO view_features (id, view_id, payload) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET view_id = excluded.view_id, payload = excluded.payload
      `);
      const remove = db.prepare('DELETE FROM view_features WHERE id = ?');
      for (const view of data.views) {
        for (const feature of view.features) {
          const payload = JSON.stringify(feature);
          if (existing.get(feature.featureId) !== payload) put.run(feature.featureId, view.viewId, payload);
          existing.delete(feature.featureId);
        }
      }
      for (const id of existing.keys()) remove.run(id);
      syncRows('view_links', data.links.map(link => [JSON.stringify([link.fromViewId, link.toViewId, link.action]), link]));
    }

    const all = table => db.prepare('SELECT payload FROM ' + table + ' ORDER BY rowid').all().map(row => JSON.parse(row.payload));
    function read() {
      const features = new Map();
      for (const row of db.prepare('SELECT view_id, payload FROM view_features ORDER BY rowid').all()) {
        if (!features.has(row.view_id)) features.set(row.view_id, []);
        features.get(row.view_id).push(JSON.parse(row.payload));
      }
      return {
        groups: all('view_groups'), links: all('view_links'),
        views: all('views').map(view => ({ ...view, features: features.get(view.viewId) ?? [] })),
      };
    }

    return { read, save: data => transaction(() => write(data)), close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

module.exports = { openViewStore };
