'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const historyLimit = 300;
const resultFields = [
  'status', 'code', 'reason', 'viewName', 'viewType', 'name', 'targetId', 'role', 'state',
  'viewId', 'featureId', 'featureKind', 'groupId', 'width', 'height', 'retryAfterMs', 'elapsedMs', 'score', 'threshold', 'ok',
];

function safeText(value) {
  return typeof value === 'string' ? value.replace(/\bBearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]').slice(0, 140) : '';
}

function summarizeActivity(value) {
  const data = value?.structuredContent ?? value;
  const result = {};
  if (Array.isArray(data)) return { count: data.length };
  if (!data || typeof data !== 'object') return result;
  for (const key of resultFields) {
    const field = data[key];
    if (typeof field === 'string') result[key] = safeText(field);
    else if (typeof field === 'boolean' || Number.isFinite(field)) result[key] = field;
  }
  if (data.matchFeature) {
    const { featureId, kind, score, threshold } = data.matchFeature;
    if (typeof featureId === 'string') result.featureId = safeText(featureId);
    if (typeof kind === 'string') result.featureKind = safeText(kind);
    if (Number.isFinite(score)) result.score = score;
    if (Number.isFinite(threshold)) result.threshold = threshold;
  }
  for (const key of ['apps', 'views', 'targets', 'devices', 'links', 'results']) {
    if (Array.isArray(data[key])) result[key] = data[key].length;
    else if (Number.isFinite(data[key])) result[key] = data[key];
  }
  return result;
}

function createActivityLog({ file, onChange }) {
  const entries = new Map();
  let timer;
  let writes = Promise.resolve();
  let closed = false;

  const ordered = () => [...entries.values()].sort((a, b) => a.startedAt - b.startedAt);
  function trim() {
    for (const entry of ordered().slice(0, Math.max(0, entries.size - historyLimit))) entries.delete(entry.id);
  }

  const ready = (file ? fs.readFile(file, 'utf8').then(JSON.parse) : Promise.resolve([])).then(rows => {
    if (!Array.isArray(rows)) return;
    for (const row of rows.slice(-historyLimit)) {
      if (!row?.id || !Number.isFinite(row.startedAt) || entries.has(row.id)) continue;
      if (row.status === 'running') {
        row.status = 'interrupted';
      }
      entries.set(row.id, row);
    }
    trim();
  }).catch(error => {
    if (error.code !== 'ENOENT') console.error('Unable to read operation history:', error.message);
  });

  function save() {
    if (!file) return writes;
    writes = writes.then(async () => {
      await ready;
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, JSON.stringify(ordered()), { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, file);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    }).catch(error => console.error('Unable to save operation history:', error.message));
    return writes;
  }

  function record({ id, source, actor, command, status, at = Date.now(), result }) {
    if (closed) return;
    const previous = entries.get(id);
    const entry = { id, source, actor: safeText(actor), command: safeText(command),
      startedAt: previous?.startedAt ?? at, status };
    if (status !== 'running') {
      entry.finishedAt = at;
      entry.result = summarizeActivity(result);
    }
    entries.set(id, entry);
    if (entries.size > historyLimit) trim();
    try { onChange?.(entry); }
    catch (error) { console.error('Unable to show operation history:', error.message); }
    if (file && !timer) {
      timer = setTimeout(() => {
        timer = undefined;
        void save();
      }, 250);
      timer.unref();
    }
  }

  async function run(source, actor, command, operation) {
    const entry = { id: randomUUID(), source, actor, command };
    record({ ...entry, status: 'running' });
    try {
      const result = await operation();
      record({ ...entry, status: result?.isError ? 'failed' : 'completed', result });
      return result;
    } catch (error) {
      record({ ...entry, status: 'failed', result: error });
      throw error;
    }
  }

  return {
    record, run,
    async list() { await ready; return ordered(); },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      await save();
    },
  };
}

module.exports = { createActivityLog, summarizeActivity };
