'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pluginId } = require('../contracts/plugin-contract.cjs');
const { sequenceTools, steps } = require('../contracts/sequence-contract.cjs');
const { managementTools } = require('../contracts/library-management-contract.cjs');

const historyLimit = 300;
const resultFields = [
  'status', 'code', 'reason', 'viewName', 'viewType', 'name', 'targetId', 'role', 'state',
  'viewId', 'featureId', 'featureKind', 'groupId', 'width', 'height', 'retryAfterMs', 'elapsedMs', 'score', 'threshold', 'ok', 'count',
  'enabled', 'available', 'ready', 'pureMode', 'port', 'clients', 'fps', 'bitrateBps', 'frames', 'droppedFrames',
  'audio', 'audioAvailable', 'audioReceived', 'monitorVolume', 'monitorMuted',
];

// Only expose fields used by the mirror tools. Never walk raw MCP content,
// headers, uploads, OCR text, input buffers or arbitrary vendor metadata.
const detailFields = new Set([...resultFields, ...`
  appId previousViewId diagnostics mode scope coverage complete assessedViews totalViews searchMode view views matches matchFeature similarity needsReview
  linkId linkIds fromState expectTargetId expectState expectedViewId expect type steps failedIndex checkedFrames
  beforeFrameId stableFrames evidenceUnavailable destination maxSteps dryRun sampleId expectedMissing verdict
  counts correct wrong missed ambiguous index released releasedBytes missing
  matchedFeatureCount featureCount featureGroupId variantOf variants evidence support bounds searchedRegion searchStage observed point x y
  description groups apps targets states links fromViewId toViewId action sameRowAs draft
  feature features kind region searchRegion params samples expected results hit positive negative falseHit
  uncertain algorithms algorithmId algorithmVersion version defaults parameters prepareMs matchMs aspect
  scaleFactors color colorTolerance colorWeight edgeThreshold language textMode textMatch
  frameId frameRef sampleFrameRefs capturedAt viewport previewRef previewUnavailable
  devices deviceId activeDeviceId screen id label quality grayscale durationSeconds durationMs points repeat
  artifact mime bytes tools message key truncated timeoutMs stats connectedAt bytesSent
`.trim().split(/\s+/)]);

function safeText(value, token, limit = 140) {
  if (typeof value !== 'string') return '';
  if (value.length > 1024 || (token && value.includes(token)) ||
      /authorization|\bbearer\s|\bbasic\s|password|passphrase|secret|token|api[_ -]?key|private[_ -]?key|密码|密钥|令牌|data:|base64|[\w+/]{44,}|[\w+/]{8,}={1,2}$/i.test(value)) {
    return '[redacted]';
  }
  return value.slice(0, limit);
}

function summarizeActivity(value, token) {
  const data = value?.structuredContent ?? value;
  const result = {};
  if (Array.isArray(data)) return { count: data.length };
  if (!data || typeof data !== 'object') return result;
  for (const key of resultFields) {
    const field = data[key];
    if (typeof field === 'string') result[key] = safeText(field, token);
    else if (typeof field === 'boolean' || Number.isFinite(field)) result[key] = field;
  }
  if (data.matchFeature) {
    const { featureId, kind, score, threshold } = data.matchFeature;
    if (typeof featureId === 'string') result.featureId = safeText(featureId, token);
    if (typeof kind === 'string') result.featureKind = safeText(kind, token);
    if (Number.isFinite(score)) result.score = score;
    if (Number.isFinite(threshold)) result.threshold = threshold;
  }
  for (const key of ['apps', 'views', 'targets', 'devices', 'links', 'results']) {
    if (Array.isArray(data[key])) result[key] = data[key].length;
    else if (Number.isFinite(data[key])) result[key] = data[key];
  }
  return result;
}

function boundedDetails(value, token) {
  let remaining = 8192;
  let truncated = false;
  function copy(item, depth) {
    if (depth > 8 || remaining <= 0) {
      truncated = true;
      return;
    }
    if (typeof item === 'string' || typeof item === 'boolean' || item === null || Number.isFinite(item)) {
      const scalar = typeof item === 'string' ? safeText(item, token, 500) : item;
      remaining -= Buffer.byteLength(JSON.stringify(scalar));
      if (remaining < 0) {
        truncated = true;
        return;
      }
      return scalar;
    }
    if (typeof item !== 'object' || ArrayBuffer.isView(item) || item instanceof ArrayBuffer) return;
    const array = Array.isArray(item);
    const output = array ? [] : {};
    remaining -= 2;
    const keys = array ? item.keys() : Object.keys(item);
    for (const key of keys) {
      if (remaining <= 0 || (array && key >= 64)) {
        truncated = true;
        break;
      }
      if (!array && !detailFields.has(key)) continue;
      if (key === 'bytes' && !Number.isFinite(item[key])) continue;
      if (key === 'key' && !['back', 'home', 'recent', 'volumeUp', 'volumeDown', 'power'].includes(item[key])) continue;
      remaining -= array ? 1 : key.length + 4;
      const field = copy(item[key], depth + 1);
      if (field !== undefined) output[key] = field;
    }
    return output;
  }
  const details = value && typeof value === 'object' && !Array.isArray(value) ? copy(value, 0) : {};
  if (truncated) details.truncated = true;
  return details ?? {};
}

const pluginCommands = new Set(['list_plugins', 'install_plugin', 'set_plugin_enabled', 'remove_plugin']);
const sequenceCommands = new Set(sequenceTools.flatMap(([command, method]) => [command, method]));
const managementCommands = new Set(managementTools.flatMap(([command, method]) => [command, method]));
const stepTypes = new Set(steps.element.options.map(step => step.shape.type.value));

// The MCP server filters once before emitting an event and the desktop filters
// again before saving it. Preserve the summary, never individual step payloads.
function sequenceSummary(data, token) {
  const summary = {};
  if (typeof data?.running === 'boolean') summary.running = data.running;
  if (data?.running === false && data.lastRun) data = data.lastRun;
  for (const key of ['sequenceId', 'runId', 'status', 'reason', 'code']) {
    if (typeof data?.[key] === 'string' && /^[a-z0-9_-]{1,120}$/i.test(data[key])) summary[key] = safeText(data[key], token);
  }
  for (const key of ['revision', 'stepCount', 'failedIndex', 'index', 'count', 'elapsedMs']) {
    if (Number.isFinite(data?.[key]) && data[key] >= 0) summary[key] = data[key];
  }
  for (const key of ['ok', 'background', 'stopped', 'removed']) {
    if (typeof data?.[key] === 'boolean') summary[key] = data[key];
  }
  if (Array.isArray(data?.sequences)) summary.count = data.sequences.length;
  if (Array.isArray(data?.steps)) {
    summary.stepCount ??= data.steps.length;
    summary.stepTypes = data.steps.slice(0, 128).map(step => step?.type).filter(type => stepTypes.has(type));
  } else if (Array.isArray(data?.stepTypes)) {
    summary.stepTypes = data.stepTypes.slice(0, 128).filter(type => stepTypes.has(type));
  }
  return summary;
}

// A batch can contain complete case text, input steps, search terms or a
// confirmation digest. Keep only public scope names and aggregate counts.
function managementSummary(data, token) {
  const summary = {};
  if (['views', 'sequences', 'testCases', 'project'].includes(data?.scope)) summary.scope = data.scope;
  if (typeof data?.dryRun === 'boolean') summary.dryRun = data.dryRun;
  if (typeof data?.ok === 'boolean') summary.ok = data.ok;
  if (typeof data?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(data.code)) summary.code = safeText(data.code, token);
  for (const key of ['total', 'offset', 'limit', 'reusedViews']) {
    if (Number.isSafeInteger(data?.[key]) && data[key] >= 0) summary[key] = data[key];
  }
  if (Array.isArray(data?.reusedViews)) summary.reusedViews = data.reusedViews.length;
  for (const group of ['counts', 'affected']) {
    for (const key of ['groups', 'views', 'links', 'features', 'sequences', 'testCases', 'caseRuns']) {
      const value = data?.[group]?.[key];
      if (Number.isSafeInteger(value) && value >= 0) (summary[group] ??= {})[key] = value;
    }
  }
  for (const [key, ids] of [['views', 'viewIds'], ['sequences', 'sequenceIds'], ['testCases', 'caseIds']]) {
    const list = data?.[key] ?? data?.[ids];
    if (Array.isArray(list)) (summary.counts ??= {})[key] = list.length;
  }
  return summary;
}

function resultSummary(command, data, token) {
  if (managementCommands.has(command)) return managementSummary(data, token);
  if (sequenceCommands.has(command)) return sequenceSummary(data, token);
  if (pluginCommands.has(command)) return pluginSummary(data, token);
  return summarizeActivity(data);
}

// Plugin manifests, extension results and exception messages can contain local
// paths. Keep only identifiers and state, including when reloading history.
function pluginSummary(data, token) {
  const summary = {};
  for (const key of ['pluginId', 'activeDevice', 'nextDevice']) {
    if (pluginId.safeParse(data?.[key]).success) summary[key] = safeText(data[key], token);
    else if (key !== 'pluginId' && data?.[key] === null) summary[key] = null;
  }
  for (const key of ['ok', 'enabled', 'restartRequired']) {
    if (typeof data?.[key] === 'boolean') summary[key] = data[key];
  }
  for (const key of ['code', 'reason']) {
    if (typeof data?.[key] === 'string' && /^[a-z0-9_]{1,80}$/i.test(data[key])) summary[key] = safeText(data[key], token);
  }
  if (Array.isArray(data?.plugins)) summary.count = data.plugins.length;
  else if (Number.isSafeInteger(data?.count) && data.count >= 0) summary.count = data.count;
  return summary;
}

function pluginArguments(command, args, token) {
  const input = command === 'install_plugin' ? { redacted: true } : {};
  if (command === 'set_plugin_enabled' || command === 'remove_plugin') {
    if (pluginId.safeParse(args?.id).success) input.id = safeText(args.id, token);
    if (command === 'set_plugin_enabled' && typeof args?.enabled === 'boolean') input.enabled = args.enabled;
  }
  return input;
}

function mcpActivity({ command, status, args, result, response }, token) {
  if (managementCommands.has(command) || sequenceCommands.has(command) || pluginCommands.has(command)) {
    const input = pluginCommands.has(command) ? pluginArguments(command, args, token) : resultSummary(command, args, token);
    if (status === 'running') return { args: input };
    const summary = resultSummary(command, result?.structuredContent ?? response ?? result, token);
    summary.ok = status === 'completed';
    if (!summary.ok && !summary.code && !summary.reason) summary.reason = 'tool_error';
    return { args: input, result: summary, response: { ...summary } };
  }
  const sensitive = command === 'input_text' || command === 'keyboard';
  const fields = { args: sensitive ? { redacted: true } : boundedDetails(args, token) };
  if (status === 'running') return fields;
  const ok = status === 'completed';
  fields.result = sensitive ? { ok } : summarizeActivity(result ?? response, token);
  const structured = response ?? result?.structuredContent;
  // Error messages can echo arbitrary input or local paths. Only keep the
  // machine-readable failure summary, even for an unstructured MCP error.
  const testOutcome = ['execute_step', 'run_test', 'navigate_to_view'].includes(command) &&
    ['not_executed', 'sent_unconfirmed', 'failed'].includes(structured?.status);
  fields.response = !sensitive && (ok || testOutcome) && structured
    ? boundedDetails(structured, token) : { ...fields.result, ok };
  if (!ok && !fields.response.code && !fields.response.reason) fields.response.reason = 'tool_error';
  return fields;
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
      const summary = {
        id: row.id, source: safeText(row.source), actor: safeText(row.actor), command: safeText(row.command),
        startedAt: row.startedAt, status: row.status === 'running' ? 'interrupted' : safeText(row.status),
      };
      if (Number.isFinite(row.finishedAt)) summary.finishedAt = row.finishedAt;
      if (row.result) summary.result = resultSummary(summary.command, row.result);
      entries.set(summary.id, summary);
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
        const summaries = ordered().map(({ args, response, ...row }) => row);
        await fs.writeFile(temporary, JSON.stringify(summaries), { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, file);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    }).catch(error => console.error('Unable to save operation history:', error.message));
    return writes;
  }

  function record({ id, source, actor, command, status, at = Date.now(), result, args, response }) {
    if (closed) return;
    const previous = entries.get(id);
    const entry = { id, source, actor: safeText(actor), command: safeText(command),
      startedAt: previous?.startedAt ?? at, status };
    if (status !== 'running') entry.finishedAt = at;
    if (source === 'mcp') Object.assign(entry, mcpActivity({ command, status, args: args ?? previous?.args, result, response }));
    else if (status !== 'running') entry.result = resultSummary(command, result);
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
      const failed = result?.isError || (!result?.stopped &&
        ['not_executed', 'sent_unconfirmed', 'failed', 'cancelled'].includes(result?.status));
      record({ ...entry, status: failed ? 'failed' : 'completed', result });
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

module.exports = { createActivityLog, summarizeActivity, mcpActivity, safeText };
