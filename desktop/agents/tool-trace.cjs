'use strict';

const { safeText, summarizeActivity } = require('../core/activity-log.cjs');

// ACP titles can contain entire shell commands, including env assignments.
// Only show the executable and known verbs, never arbitrary command operands.
function commandName(command, token) {
  if (typeof command !== 'string') return;
  const [program, verb] = command.trim().replace(/^(?:\S*\/)?(?:ba|z)?sh\s+-[lc]+\s+['"]?/, '').split(/\s+/, 2);
  const name = program.split(/[\\/]/).at(-1);
  if (!/^[\w.-]{1,64}$/.test(name) || program.includes('=')) return;
  const showVerb = /^(git|npm|pnpm|yarn|node|cargo|python3?)$/.test(name) &&
    /^(status|log|show|diff|test|build|check|run|install|--version|--test)$/.test(verb);
  return safeText(showVerb ? name + ' ' + verb : name, token);
}

function fields(record, token) {
  return Object.entries(record).flatMap(([key, value]) => {
    if (typeof value === 'string') {
      if (!value || /[\r\n\x00=$]/.test(value)) return [];
      value = safeText(value, token, 128);
    } else if (!Number.isFinite(value) && typeof value !== 'boolean') return [];
    return [key + '=' + value];
  }).join(' · ').slice(0, 512);
}

// Share the activity log's allowlist. Never serialize raw parameters, output,
// OCR/input text, diffs, MCP resource blocks, model prompts or images.
function toolTrace({ id, text, status, input, output, command, paths, exitCode, durationMs }, token) {
  const event = { type: 'tool', id, text, status };
  const names = paths?.slice(0, 6).map(path => typeof path === 'string' && path.split(/[\\/]/).at(-1)).filter(Boolean);
  const sensitive = /(?:input_text|keyboard)$/i.test(text);
  const args = sensitive ? null : input;
  const detail = fields({
    command: commandName(command, token), files: names?.join(', '),
    appId: args?.appId, viewId: args?.viewId, featureId: args?.featureId, targetId: args?.targetId,
    caseId: args?.caseId, sequenceId: args?.sequenceId, linkId: args?.linkId,
    x: args?.x, y: args?.y, durationMs: args?.durationMs, scale: args?.scale,
  }, token);
  if (detail) event.detail = detail;
  // OpenCode v1 wraps the MCP structured result in a JSON string. Never
  // parse a large attachment, or interpret normal stdout as a tool response.
  if (sensitive) output = undefined;
  if (/^vibe_testing[._]/.test(text) && typeof output?.output === 'string' && output.output.length <= 32768) {
    try { output = JSON.parse(output.output); } catch { /* unstructured text */ }
  }
  const summary = summarizeActivity(output, token);
  if (Number.isInteger(exitCode)) summary.exitCode = exitCode;
  if (Number.isFinite(durationMs)) summary.durationMs = durationMs;
  const result = fields(summary, token);
  if (result) event.result = result;
  return event;
}

module.exports = { toolTrace };
