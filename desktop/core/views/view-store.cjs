'use strict';

const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { visionError } = require('../../contracts/errors.cjs');

const { viewTables } = require('../library/library-tables.cjs');

const version = 1;
const empty = () => ({ groups: [], views: [], links: [] });

async function checksum(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function snapshotStore(db, file) {
  const directory = path.join(path.dirname(file), 'view-snapshots');
  async function prepare() {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(directory)).isDirectory()) {
      throw visionError('SNAPSHOT_UNAVAILABLE', '视图库快照目录不可用');
    }
    if (process.platform !== 'win32') await fs.chmod(directory, 0o700);
    // The registry belongs to this installation. Portable copies contain only the four view tables.
    db.exec(`CREATE TABLE IF NOT EXISTS library_snapshots (
      id TEXT PRIMARY KEY, metadata TEXT NOT NULL, bytes INTEGER NOT NULL, digest TEXT NOT NULL
    )`);
  }

  async function createSnapshot(data, label, automatic = false) {
    await prepare();
    const snapshotId = randomUUID();
    const filename = snapshotId + '.sqlite';
    const target = path.join(directory, filename);
    const placeholder = await fs.open(target, 'wx', 0o600);
    await placeholder.close();
    try {
      const copy = await openViewStore(target);
      try {
        copy.save(data);
      } finally {
        copy.close();
      }
      const metadata = {
        snapshotId, filename, createdAt: Date.now(), ...(label ? { label } : {}), automatic,
        viewCount: data.views.length, featureCount: data.views.reduce((n, view) => n + view.features.length, 0),
        linkCount: data.links.length,
      };
      const { size } = await fs.stat(target);
      const digest = await checksum(target);
      db.prepare('INSERT INTO library_snapshots (id, metadata, bytes, digest) VALUES (?, ?, ?, ?)')
        .run(snapshotId, JSON.stringify(metadata), size, digest);
      return metadata;
    } catch (error) {
      await fs.rm(target, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function listSnapshots() {
    await prepare();
    return db.prepare('SELECT metadata FROM library_snapshots ORDER BY rowid DESC').all()
      .map(row => JSON.parse(row.metadata));
  }

  async function snapshotSource(snapshotId) {
    await prepare();
    const row = db.prepare('SELECT bytes, digest FROM library_snapshots WHERE id = ?').get(snapshotId);
    if (!row) throw visionError('SNAPSHOT_NOT_FOUND', '找不到本机创建的视图库快照');
    const source = path.join(directory, snapshotId + '.sqlite');
    const info = await fs.lstat(source).catch(() => null);
    const invalid = () => visionError('SNAPSHOT_CHANGED', '快照文件已丢失或被修改，无法恢复');
    if (!info?.isFile() || info.nlink !== 1 || info.size !== row.bytes) throw invalid();
    return { source, digest: row.digest, invalid };
  }

  async function snapshotFile(snapshotId) {
    const { source, digest, invalid } = await snapshotSource(snapshotId);
    if (await checksum(source) !== digest) throw invalid();
    return source;
  }

  async function loadSnapshot(snapshotId) {
    const { source, digest, invalid } = await snapshotSource(snapshotId);
    // Open only the verified bytes in a private directory. A replaced original or adjacent
    // SQLite journal must not influence the database between verification and reading.
    const staging = await fs.mkdtemp(path.join(directory, '.restore-'));
    try {
      const target = path.join(staging, 'verified.sqlite');
      await fs.copyFile(source, target);
      if (await checksum(target) !== digest) throw invalid();
      const copy = await openViewStore(target);
      try {
        return copy.read();
      } finally {
        copy.close();
      }
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }

  return { createSnapshot, listSnapshots, snapshotFile, loadSnapshot };
}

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
        db.exec(viewTables);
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

    function writeLinks(links) {
      syncRows('view_links', links.map(link => {
        link.linkId ??= randomUUID();
        return [link.linkId, link];
      }));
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
      writeLinks(data.links);
    }

    const all = table => db.prepare('SELECT payload FROM ' + table + ' ORDER BY rowid').all().map(row => JSON.parse(row.payload));
    const dataVersion = db.prepare('PRAGMA data_version');
    let loadedVersion;
    function read() {
      const before = dataVersion.get().data_version;
      const features = new Map();
      for (const row of db.prepare('SELECT view_id, payload FROM view_features ORDER BY rowid').all()) {
        if (!features.has(row.view_id)) features.set(row.view_id, []);
        features.get(row.view_id).push(JSON.parse(row.payload));
      }
      const links = all('view_links');
      // Older libraries keyed links by their endpoints and label, which can now have multiple buttons.
      if (links.some(link => !link.linkId)) transaction(() => writeLinks(links));
      const result = {
        groups: all('view_groups'), links,
        views: all('views').map(view => ({ ...view, features: features.get(view.viewId) ?? [] })),
      };
      loadedVersion = before;
      return result;
    }

    // Only writes from other SQLite connections advance this connection's data_version.
    function readExternalChanges() {
      if (dataVersion.get().data_version !== loadedVersion) return read();
    }

    return {
      read, readExternalChanges, save: data => transaction(() => write(data)),
      close: () => db.close(), ...snapshotStore(db, file),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

module.exports = { openViewStore };
