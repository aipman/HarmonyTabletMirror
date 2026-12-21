'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { startMcpServer } = require('../../desktop/mcp/mcp-server.cjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');

test('HTTP MCP shares sequences with the local API, reports failures and can stop background runs', async t => {
  const sent = [];
  const session = { screen: {}, id: 'mock', screenId: '1' };
  const api = createMirrorApi({
    currentSession: () => session,
    withInput: run => run({ tap: point => sent.push(point) }),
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
  const tools = (await client.listTools()).tools;
  const names = ['list_sequences', 'get_sequence', 'save_sequence', 'remove_sequence', 'run_sequence',
    'sequence_status', 'stop_sequence'];
  for (const name of names) {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool, name);
    assert.doesNotMatch(tool.description, /[\u4e00-\u9fff]/);
  }
  async function call(name, args = {}, error = false) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(!!result.isError, error, name + ' ' + result.structuredContent?.message);
    return result.structuredContent;
  }
  const help = await call('help');
  assert.match(help.sequences, /run_sequence/);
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
