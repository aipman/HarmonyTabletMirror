'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { startMcpServer } = require('../../desktop/mcp/mcp-server.cjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');

const names = ['export_library', 'import_library'];
const counts = { groups: 2, views: 3, links: 1, sequences: 4 };
const projectCounts = { ...counts, testCases: 60 };
const digest = 'ac'.repeat(32);
const privatePath = '/private/example.sqlite';

test('MCP manages all three libraries offline and binds deletion to a matching preview', async t => {
  const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
  const api = createMirrorApi({});
  t.after(() => api.close());
  const server = await startMcpServer({ host: '127.0.0.1', port: 0,
    tools: artifacts => createMcpTools(api, artifacts, 'en') });
  t.after(() => server.close());
  const client = new Client({ name: 'library-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + server.token } },
  }));
  const tools = (await client.listTools()).tools;
  for (const name of ['list_library_items', 'create_library_items', 'remove_library_items', 'clear_library']) {
    const { inputSchema, description } = tools.find(tool => tool.name === name);
    assert.equal(inputSchema.additionalProperties, false);
    assert.doesNotMatch(description, /\p{Script=Han}/u);
    if (inputSchema.properties.dryRun) assert.equal(inputSchema.properties.dryRun.default, true);
  }
  assert.ok(!tools.some(tool => names.includes(tool.name)));
  const call = (name, args) => client.callTool({ name, arguments: args });
  const run = async (name, args) => {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  };
  const { examples } = await run('help', {});
  const views = examples.create_library_items.views;
  const batch = await run('create_library_items', {
    views, sequences: [{ name: 'Pause', steps: [{ type: 'wait', durationMs: 1 }] }],
    testCases: [{ title: 'Check', steps: [{ action: 'Read screen', expectedResult: 'Visible' }] }],
  });
  assert.equal(batch.created.views.length, 2);
  assert.equal(batch.created.sequences.length, 1);
  assert.equal(batch.created.testCases.length, 1);
  const repeated = await run('create_library_items', { views });
  assert.equal(repeated.reusedViews.length, 2);
  const { items } = await run('list_library_items', examples.list_library_items);
  assert.equal(items[0].id, batch.created.testCases[0].id);

  const target = { caseIds: [items[0].id], viewIds: [batch.created.views[0].id] };
  const preview = await run('remove_library_items', target);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.counts.testCases, 1);
  assert.equal(preview.counts.views, 1);
  assert.equal((await run('list_library_items', { scope: 'views' })).total, 2);
  for (const args of [{ ...target, dryRun: false }, { ...target, digest: preview.digest },
    { ...target, path: privatePath }, { ...target, caseIds: [], dryRun: false, digest: preview.digest }]) {
    assert.ok((await call('remove_library_items', args)).isError);
  }
  const project = { scope: 'project' };
  const before = await run('clear_library', project);
  await run('remove_library_items', { ...target, dryRun: false, digest: preview.digest });
  assert.equal((await run('list_library_items', { scope: 'testCases' })).total, 0);
  const stale = await call('clear_library', { ...project, dryRun: false, digest: before.digest });
  assert.equal(stale.structuredContent.code, 'LIBRARY_CHANGED');
  const after = await run('clear_library', project);
  assert.equal(after.counts.views, 1);
  assert.equal(after.counts.sequences, 1);
  const committed = await run('clear_library', { ...project, dryRun: false, digest: after.digest });
  assert.equal(committed.dryRun, false);
  assert.equal((await run('list_library_items', { scope: 'sequences' })).total, 0);
});

test('HTTP MCP uses desktop file dialogs and rejects paths or unsupported scopes before opening one', async t => {
  const calls = [];
  async function libraryDialog(method, scope, signal) {
    calls.push({ method, scope, signal });
    const values = scope === 'project' ? projectCounts : counts;
    return { scope, counts: { ...values, path: privatePath }, skipped: values, renamed: values,
      staleBindings: 2, digest, filePath: privatePath };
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
    assert.ok(inputSchema.properties.scope.enum.includes('project'));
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
    ['export_library', 'exportLibrary', { scope: 'project' }, 'project'],
    ['import_library', 'importLibrary', { scope: 'project' }, 'project'],
  ]) {
    const reply = await client.callTool({ name, arguments: args });
    assert.ok(!JSON.stringify(reply).includes(privatePath));
    const { message, ...result } = reply.structuredContent;
    assert.doesNotMatch(message, /[\u4e00-\u9fff]/);
    const values = scope === 'project' ? projectCounts : counts;
    assert.deepEqual(result, { ok: true, scope, counts: values, skipped: values, renamed: values, digest,
      ...(scope === 'project' && { staleBindings: 2 }) });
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
        assert.match(help.libraryUsage, /scope=project/);
        assert.match(help.libraryUsage, /staleBindings/);
        assert.equal(help.examples.export_library.scope, 'project');
        assert.equal(help.examples.import_library.scope, 'project');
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

test('project imports reject missing case metadata and withhold private details', async () => {
  const args = { scope: 'project' };
  let result = { ...args, counts: projectCounts, digest, staleBindings: 0 };
  const tools = createMcpTools({}, {}, 'en', undefined, {
    libraryDialog: () => ({ ...result, path: privatePath }),
  });
  const tool = tools.find(tool => tool.name === 'import_library');
  const reply = await tool.handler(args);
  assert.equal(reply.structuredContent.staleBindings, 0);
  for (const bad of [{ scope: 'all' }, { counts }, { renamed: counts }, { staleBindings: privatePath }]) {
    result = { ...args, counts: projectCounts, digest, staleBindings: 0, ...bad };
    const failure = await tool.handler(args);
    assert.equal(failure.structuredContent.code, 'LIBRARY_IO_FAILED');
    assert.ok(!JSON.stringify(failure).includes(privatePath));
  }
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
    'TEST_CASE_CORRUPT', 'TEST_CASE_STORE_FAILED', 'LINK_CONFLICT', 'LIMIT_REACHED', privatePath]) {
    await failure(() => { throw Object.assign(new Error(privatePath), { code }); },
      code === privatePath ? 'LIBRARY_IO_FAILED' : code);
  }
  await failure(() => ({ scope: 'all', counts, digest: privatePath }), 'LIBRARY_IO_FAILED');
  await failure(signal => {
    service.abort();
    signal.throwIfAborted();
  }, 'CANCELLED');
});
