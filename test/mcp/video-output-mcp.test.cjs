'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { startMcpServer } = require('../../desktop/mcp/mcp-server.cjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { videoOutputTools } = require('../../desktop/contracts/video-output-contract.cjs');

test('HTTP MCP validates video output options before calling the API and reports connection data without media', async t => {
  const calls = [];
  const actions = {
    videoOutput(method, args, { signal }) {
      calls.push({ method, args });
      assert.ok(signal instanceof AbortSignal);
      return { url: 'tcp://127.0.0.1:38766', clients: 1, ready: true };
    },
  };
  const server = await startMcpServer({ host: '127.0.0.1', port: 0,
    tools: artifacts => createMcpTools(actions, artifacts, 'en') });
  t.after(() => server.close());
  const client = new Client({ name: 'video-output-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + server.token } },
  }));
  const tools = (await client.listTools()).tools;
  const call = (name, args) => client.callTool({ name, arguments: args });
  for (const args of [{ host: '0.0.0.0' }, { port: 1023 }, { port: 65536 }, { port: 1024.5 },
    { port: '38766' }, { deviceId: '' }, { dryRun: true }]) {
    assert.ok((await call('video_output_start', args)).isError);
  }
  assert.ok((await call('video_output_stop', { port: 38766 })).isError);
  assert.equal(calls.length, 0);
  for (const [name, method] of videoOutputTools) {
    const { description, inputSchema } = tools.find(tool => tool.name === name);
    assert.doesNotMatch(description, /[\u4e00-\u9fff]/);
    assert.equal(inputSchema.additionalProperties, false);
    const args = name === 'video_output_start' ? { deviceId: 'USB-12', port: 38766 } : {};
    const reply = await call(name, args);
    assert.deepEqual(calls.shift(), { method, args });
    assert.deepEqual(reply.content.map(item => item.type), ['text']);
    assert.equal(reply.structuredContent.url, 'tcp://127.0.0.1:38766');
    assert.equal(reply.structuredContent.clients, 1);
    assert.doesNotMatch(reply.structuredContent.message, /[\u4e00-\u9fff]/);
  }
});

test('MCP only exposes video output for hosts with an output API', async () => {
  const tools = createMcpTools({}, {});
  const { structuredContent: help } = await tools.find(tool => tool.name === 'help').handler();
  assert.ok(!help.tools.some(name => name.startsWith('video_output_')));
  assert.equal(help.videoOutput, undefined);
  assert.equal(help.examples.video_output_start, undefined);
});

test('MCP preserves device and session errors without exposing a stream', async t => {
  let session;
  const api = createMirrorApi({ currentSession: () => session });
  t.after(() => api.close());
  const start = createMcpTools(api, {}, 'en').find(tool => tool.name === 'video_output_start');
  async function rejected(args, code) {
    const reply = await start.handler(args);
    assert.equal(reply.isError, true);
    assert.equal(reply.structuredContent.code, code);
    assert.doesNotMatch(reply.structuredContent.message, /[\u4e00-\u9fff]/);
    assert.equal((await api.videoOutput('videoOutputStatus')).enabled, false);
  }
  await rejected({}, 'NO_ACTIVE_SESSION');
  session = { id: 'USB-12', screen: {}, attempt: 1 };
  await rejected({ deviceId: 'USB-13' }, 'SESSION_CHANGED');
  await rejected({ deviceId: 'USB-12' }, 'UNSUPPORTED_DEVICE');
});
