'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { startMcpServer } = require('../../desktop/mcp/mcp-server.cjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');

const names = ['export_library', 'import_library'];
const counts = { groups: 2, views: 3, links: 1, sequences: 4 };
const digest = 'ac'.repeat(32);
const privatePath = '/private/example.sqlite';

test('HTTP MCP uses desktop file dialogs and rejects paths or unsupported scopes before opening one', async t => {
  const calls = [];
  async function libraryDialog(method, scope, signal) {
    calls.push({ method, scope, signal });
    return { scope, counts: { ...counts, path: privatePath }, skipped: counts, renamed: counts,
      digest, filePath: privatePath };
  }
  const server = await startMcpServer({ host: '127.0.0.1', port: 0,
    tools: artifacts => createMcpTools({}, artifacts, 'en', undefined, { libraryDialog }) });
  t.after(() => server.close());
  const client = new Client({ name: 'library-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + server.token } },
  }));
  const tools = (await client.listTools()).tools;
  for (const name of names) {
    const { inputSchema, description } = tools.find(tool => tool.name === name);
    assert.doesNotMatch(description, /[\u4e00-\u9fff]/);
    assert.equal(inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(inputSchema.properties), ['scope']);
    assert.equal(inputSchema.properties.scope.default, 'all');
    for (const args of [{ path: privatePath }, { scope: 'views' }, { scope: 'sequences', confirm: true }]) {
      const reply = await client.callTool({ name, arguments: args });
      assert.ok(reply.isError);
      assert.ok(!JSON.stringify(reply).includes(privatePath));
    }
  }
  assert.equal(calls.length, 0);
  for (const [name, method, args, scope] of [
    ['export_library', 'exportLibrary', {}, 'all'],
    ['import_library', 'importLibrary', { scope: 'sequences' }, 'sequences'],
  ]) {
    const reply = await client.callTool({ name, arguments: args });
    assert.ok(!JSON.stringify(reply).includes(privatePath));
    const { message, ...result } = reply.structuredContent;
    assert.doesNotMatch(message, /[\u4e00-\u9fff]/);
    assert.deepEqual(result, { ok: true, scope, counts, skipped: counts, renamed: counts, digest });
    const call = calls.shift();
    assert.equal(call.method, method);
    assert.equal(call.scope, scope);
    assert.ok(call.signal instanceof AbortSignal);
  }
});

test('library tools and bilingual help require a desktop dialog callback', async () => {
  for (const locale of ['zh-CN', 'en']) {
    for (const libraryDialog of [undefined, async () => null]) {
      const tools = createMcpTools({}, {}, locale, undefined, { libraryDialog });
      const { structuredContent: help } = await tools.find(tool => tool.name === 'help').handler();
      for (const name of names) {
        assert.equal(help.tools.includes(name), !!libraryDialog);
        if (libraryDialog) tools.find(tool => tool.name === name).inputSchema.parse(help.examples[name]);
        else assert.equal(help.examples[name], undefined);
      }
      if (!libraryDialog) assert.equal(help.libraryUsage, undefined);
      else {
        assert.match(help.libraryUsage, /SQLite/);
        assert.equal(/[\u4e00-\u9fff]/.test(help.libraryUsage), locale === 'zh-CN');
      }
    }
  }
});

test('an import preview with all rows skipped reports no changes', async () => {
  const empty = { groups: 0, views: 0, links: 0, sequences: 0 };
  const tools = createMcpTools({}, {}, 'en', undefined, {
    libraryDialog: (method, scope) => ({ scope, counts: empty, skipped: counts, renamed: empty, digest, dryRun: true }),
  });
  const { structuredContent: result } = await tools.find(tool => tool.name === 'import_library').handler();
  assert.match(result.message, /No new items/);
  assert.equal(result.scope, 'all');
  assert.deepEqual(result.skipped, counts);
  assert.equal(result.dryRun, undefined);
});

test('library errors preserve cancellation and known codes without exposing file paths', async () => {
  const service = new AbortController();
  let action;
  const tools = createMcpTools({}, {}, 'en', service.signal, {
    libraryDialog: (method, scope, signal) => action(signal),
  });
  const tool = tools.find(tool => tool.name === 'import_library');
  async function failure(fn, expected) {
    action = fn;
    const result = await tool.handler({}, { signal: new AbortController().signal });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, expected);
    assert.ok(!JSON.stringify(result).includes(privatePath));
    assert.doesNotMatch(result.structuredContent.message, /[\u4e00-\u9fff]/);
  }
  await failure(() => null, 'CANCELLED');
  for (const code of ['BUSY', 'INVALID_ARGUMENT', 'LIBRARY_INVALID', 'LIBRARY_REFERENCE_MISSING', 'LIBRARY_CHANGED',
    'LIBRARY_TOO_LARGE', 'LIBRARY_FILE_EXISTS', 'LIBRARY_PATH_INVALID', 'LIBRARY_IO_FAILED',
    'LINK_CONFLICT', 'LIMIT_REACHED', privatePath]) {
    await failure(() => { throw Object.assign(new Error(privatePath), { code }); },
      code === privatePath ? 'LIBRARY_IO_FAILED' : code);
  }
  await failure(() => ({ scope: 'all', counts, digest: privatePath }), 'LIBRARY_IO_FAILED');
  await failure(signal => {
    service.abort();
    signal.throwIfAborted();
  }, 'CANCELLED');
});
