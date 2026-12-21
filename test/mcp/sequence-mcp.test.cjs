'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { startMcpServer } = require('../../desktop/mcp/mcp-server.cjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');

async function fixture(t, requestCapture) {
  const sent = [];
  const session = { screen: {}, id: 'mock', screenId: '1', attempt: 1, viewSessionId: 'test' };
  const api = createMirrorApi({
    currentSession: () => session,
    withInput: run => run({ tap: point => sent.push(point) }),
    requestCapture,
  });
  t.after(() => api.close());
  const server = await startMcpServer({ host: '127.0.0.1', port: 0,
    tools: artifacts => createMcpTools(api, artifacts, 'en') });
  t.after(() => server.close());
  const client = new Client({ name: 'sequence-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + server.token } },
  }));
  async function call(name, args = {}, error = false) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(!!result.isError, error, name + ' ' + result.structuredContent?.message);
    return result.structuredContent;
  }
  return { client, call, sent, api };
}

test('HTTP MCP shares sequences with the local API, reports failures and can stop background runs', async t => {
  const { client, call, sent, api } = await fixture(t);
  const tools = (await client.listTools()).tools;
  const names = ['assert_frame', 'run_steps', 'list_sequences', 'get_sequence', 'save_sequence', 'remove_sequence', 'run_sequence',
    'sequence_status', 'stop_sequence'];
  for (const name of names) {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool, name);
    assert.equal(tool.inputSchema.additionalProperties, false, name);
    assert.doesNotMatch(tool.description, /[\u4e00-\u9fff]/);
  }
  const help = await call('help');
  assert.match(help.sequences, /run_sequence/);
  assert.match(help.sequences, /run_steps/);
  assert.match(help.assertions, /assert_frame/);
  const schema = name => tools.find(tool => tool.name === name).inputSchema.properties;
  assert.equal(schema('assert_frame').checks.maxItems, 16);
  assert.match(JSON.stringify(schema('assert_frame').checks), /not_contains/);
  for (const tool of ['run_steps', 'save_sequence']) assert.match(JSON.stringify(schema(tool).steps), /assert_frame/);
  const tap = { type: 'tap', x: 0.25, y: 0.5 };
  const { sequenceId, revision } = await call('save_sequence', { name: 'Smoke', steps: [tap] });
  assert.equal(sent.length, 0);
  assert.equal((await call('list_sequences')).sequences[0].sequenceId, sequenceId);
  assert.deepEqual((await api.sequence('getSequence', { sequenceId })).steps, [tap]);
  assert.equal((await call('run_sequence', { sequenceId, revision })).status, 'passed');
  assert.equal(sent.length, 1);
  const edit = steps => call('save_sequence', { sequenceId, name: 'Smoke', steps });
  await edit([tap, { type: 'hdc', command: 'device_model' }]);
  const failed = await call('run_sequence', { sequenceId }, true);
  assert.equal(failed.failedIndex, 1);
  assert.equal(failed.reason, 'UNSUPPORTED_DEVICE');
  assert.equal(sent.length, 1);
  await edit([{ type: 'wait', durationMs: 8000 }, tap]);
  const { runId } = await call('run_sequence', { sequenceId, background: true });
  const progress = await call('sequence_status', { runId });
  assert.ok(progress.running);
  assert.equal(progress.index, 0);
  assert.ok((await call('stop_sequence', { runId })).stopped);
  assert.equal((await call('sequence_status', { runId })).lastRun.status, 'cancelled');
  assert.equal(sent.length, 1);
  const saved = await call('get_sequence', { sequenceId });
  await call('remove_sequence', { sequenceId, revision: saved.revision });
  assert.deepEqual((await call('list_sequences')).sequences, []);
});

test('HTTP MCP rejects unknown sequence options before saving, observing or sending input', async t => {
  let captures = 0;
  const { call, sent } = await fixture(t, () => { captures++; });
  const steps = [{ type: 'tap', x: 0.25, y: 0.5 }];
  const checks = [{ kind: 'text', expected: 'Ready' }];
  await call('run_steps', { steps, dryRun: true }, true);
  await call('save_sequence', { name: 'Preview', steps, dryRun: true }, true);
  assert.deepEqual((await call('list_sequences')).sequences, []);
  const { sequenceId } = await call('save_sequence', { name: 'Smoke', steps });
  await call('run_sequence', { sequenceId, deviceId: 'other' }, true);
  await call('assert_frame', { checks, deviceId: 'other' }, true);
  assert.equal(captures, 0);
  assert.deepEqual(sent, []);
});

test('HTTP MCP checks a single frame, exposes evidence and stops subsequent inputs on assertion failure', async t => {
  let frames = 0;
  const { client, call, sent } = await fixture(t, async ({ kind }) => {
    assert.equal(kind, 'pixels');
    return { frameId: '1:' + ++frames, attempt: 1, capturedAt: Date.now(), mime: 'image/rgba',
      width: 32, height: 32, data: Buffer.alloc(32 * 32 * 4, 255) };
  });
  const white = { kind: 'color', expected: '#ffffff', caseId: 'C1',
    region: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 } };
  const black = { ...white, expected: '#000000', caseId: 'C2' };
  const checks = [white, black];
  const step = { type: 'assert_frame', checks };
  const tap = { type: 'tap', x: 0.5, y: 0.5 };
  await call('assert_frame', { checks: [] }, true);
  await call('run_steps', { steps: [tap, { ...step, checks: [{ ...black, minRatio: 0 }] }] }, true);
  assert.equal(frames, 0);
  assert.deepEqual(sent, []);

  const reply = await client.callTool({ name: 'assert_frame', arguments: { checks } });
  assert.equal(reply.isError, true);
  const result = reply.structuredContent;
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(frames, 1);
  assert.deepEqual(result.checks.map(check => [check.caseId, check.status]), [['C1', 'passed'], ['C2', 'failed']]);
  assert.equal(result.checks[1].expected, black.expected);
  assert.deepEqual(result.checks.map(check => check.actual), [1, 0]);
  assert.ok(result.checks[1].reason);
  assert.doesNotMatch(result.message, /[\u4e00-\u9fff]/);
  const evidence = reply.content.find(part => part.type === 'resource_link');
  assert.equal(evidence.uri, result.evidenceRef);
  const { contents } = await client.readResource({ uri: evidence.uri });
  assert.ok(contents[0].mimeType.startsWith('image/'));

  const failed = await call('run_steps', { steps: [step, tap, step] }, true);
  assert.equal(failed.ok, false);
  assert.equal(failed.failedIndex, 0);
  assert.deepEqual(failed.assertionSummary, { total: 4, passed: 1, failed: 1, skipped: 2 });
  assert.deepEqual(sent, []);
  assert.deepEqual((await call('list_sequences')).sequences, []);

  const passing = { checks: [white] };
  const direct = await call('assert_frame', passing);
  assert.equal(direct.status, 'passed');
  assert.equal(direct.evidenceRef, undefined);
  assert.doesNotMatch(direct.message, /[\u4e00-\u9fff]/);
  const steps = [tap, { type: 'assert_frame', ...passing }];
  const trial = await call('run_steps', { steps });
  assert.equal(trial.status, 'passed');
  assert.equal(trial.steps[0].verified, false);
  const { sequenceId, revision } = await call('save_sequence', { name: 'Regression', steps });
  const replay = await call('run_sequence', { sequenceId, revision });
  assert.equal(replay.status, 'passed');
  assert.deepEqual(replay.assertionSummary, { total: 1, passed: 1, failed: 0, skipped: 0 });
  assert.deepEqual(replay.assertionSummary, trial.assertionSummary);
  assert.equal(sent.length, 2);

  const background = await call('run_steps', { steps: [{ type: 'wait', durationMs: 8000 }, step], background: true });
  assert.equal(background.status, 'running');
  const { runId } = background;
  assert.ok((await call('sequence_status', { runId })).running);
  assert.ok((await call('stop_sequence', { runId })).stopped);
  assert.equal((await call('sequence_status', { runId })).lastRun.status, 'cancelled');
});

test('MCP passes request and service cancellation separately to temporary runs', async () => {
  const service = new AbortController();
  const request = new AbortController();
  let seen;
  const actions = {
    async sequence(method, args, context) {
      seen = { method, args, context };
      return { status: 'running', runId: 'example' };
    },
  };
  const tools = createMcpTools(actions, {}, 'en', service.signal);
  const run = tools.find(tool => tool.name === 'run_steps');
  const args = { steps: [{ type: 'wait', durationMs: 500 }], background: true };
  const result = await run.handler(args, { signal: request.signal });
  assert.equal(result.structuredContent.status, 'running');
  assert.equal(seen.method, 'runSteps');
  assert.equal(seen.args.background, true);
  request.abort();
  assert.equal(seen.context.signal.aborted, true);
  assert.equal(seen.context.serviceSignal.aborted, false);
  service.abort();
  assert.equal(seen.context.serviceSignal.aborted, true);
  seen = null;
  assert.equal((await run.handler(args)).isError, true);
  assert.equal(seen, null);
});

test('assertion examples match the registered schemas and respect the active locale', async () => {
  for (const locale of ['zh-CN', 'en']) {
    const declarations = createMcpTools({ sequence() {} }, {}, locale);
    const tools = new Map(declarations.map(tool => [tool.name, tool]));
    const { structuredContent: help } = await tools.get('help').handler();
    for (const name of ['assert_frame', 'run_steps', 'save_sequence', 'run_sequence', 'sequence_status']) {
      tools.get(name).inputSchema.parse(help.examples[name]);
    }
    for (const term of ['recognize_view', 'viewId', 'execute_step', 'linkId', 'assert_frame']) {
      assert.ok(help.sequenceGuide.includes(term), term);
    }
    assert.equal(/[\u4e00-\u9fff]/.test(help.sequenceGuide), locale === 'zh-CN');
    assert.equal(help.examples.run_sequence.revision, 1);
    assert.equal(help.examples.assert_frame.checks[0].language, locale === 'en' ? 'eng' : 'chi_sim');
    assert.equal(/[\u4e00-\u9fff]/.test(help.assertions), locale === 'zh-CN');
  }
  const bare = createMcpTools({}, {}).find(tool => tool.name === 'help');
  const { structuredContent: help } = await bare.handler();
  assert.equal(help.assertions, undefined);
  assert.equal(help.sequenceGuide, undefined);
  assert.equal(help.examples.run_steps, undefined);
  assert.equal(help.examples.assert_frame, undefined);
});
