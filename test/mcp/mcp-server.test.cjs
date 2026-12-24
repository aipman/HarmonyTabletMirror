const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { request } = require('node:http');
const { test } = require('node:test');
const { startMcpServer } = require('../../desktop/mcp/mcp-server.cjs');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { z } = require('zod');

async function fixture(t, onActivity) {
  const server = await startMcpServer({
    host: '127.0.0.1', port: 0, onActivity,
    tools: api => [{
      name: 'artifact_test',
      description: 'Example download',
      inputSchema: { body: z.string() },
      handler: async ({ body }) => {
        const artifact = await api.addArtifact({ name: 'guide.md', mime: 'text/markdown', data: body });
        return { content: [{ type: 'text', text: JSON.stringify(artifact) }] };
      },
    }],
  });
  t.after(() => server.close());
  return server;
}

test('attributes live tool activity to the initializing MCP client', async t => {
  const activity = [];
  const server = await fixture(t, entry => activity.push(entry));
  const clients = await Promise.all(['navigation-agent', 'setup-agent'].map(async name => {
    const client = new Client({ name, version: '1.0.0' });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: authenticated(server) },
    }));
    return client;
  }));
  await Promise.all(clients.map(client => client.callTool({ name: 'artifact_test', arguments: { body: 'private' } })));
  for (const agent of ['navigation-agent', 'setup-agent']) {
    const events = activity.filter(entry => entry.agent === agent);
    assert.deepEqual(events.map(entry => [entry.command, entry.status]), [
      ['artifact_test', 'running'], ['artifact_test', 'completed'],
    ]);
    assert.equal(events[0].id, events[1].id);
  }
  await clients[0].callTool({ name: 'artifact_test', arguments: { body: 9 } });
  assert.equal(activity.at(-1).agent, 'navigation-agent');
  assert.equal(activity.at(-1).status, 'failed');
  assert.equal(activity.at(-1).response.reason, 'invalid_tool_call');
  assert.ok(activity.every(entry => !JSON.stringify(entry).includes('private')));
});

test('MCP activity includes safe structured details without credentials, input, or pixels', async t => {
  const events = [];
  const server = await startMcpServer({
    host: '127.0.0.1', port: 0, onActivity: entry => events.push(entry),
    tools: () => [
      { name: 'capture_frame', description: 'Test frame', inputSchema: { quality: z.string() },
        handler: async () => ({
          structuredContent: { ok: true, width: 120, height: 80, token: 'private', name: server.token,
            message: 'Authorization: Bearer private', artifact: { name: 'frame.png', bytes: 20,
              url: 'https://example.invalid/?password=private', base64: 'private' } },
          content: [{ type: 'image', mimeType: 'image/png', data: 'cHJpdmF0ZQ==' }],
        }) },
      { name: 'input_text', description: 'Test input', inputSchema: { text: z.string() },
        handler: async ({ text }) => ({ isError: true, structuredContent: { ok: false, name: text, message: text },
          content: [{ type: 'text', text }] }) },
      { name: 'tap', description: 'Test error', inputSchema: { x: z.number() },
        handler: async () => { throw Object.assign(new Error('private'), { code: 'NOT_CONNECTED' }); } },
    ],
  });
  t.after(() => server.close());
  const client = new Client({ name: 'mirror-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: authenticated(server) },
  }));
  const result = await client.callTool({ name: 'capture_frame', arguments: { quality: 'original', password: 'private' } });
  assert.equal(result.structuredContent.name, server.token);
  assert.deepEqual(events[0].args, { quality: 'original' });
  assert.deepEqual(events[1].args, events[0].args);
  assert.equal(events[1].response.width, 120);
  assert.equal(events[1].response.artifact.bytes, 20);
  await client.callTool({ name: 'input_text', arguments: { text: 'private' } });
  assert.equal(events.at(-1).response.ok, false);
  await client.callTool({ name: 'tap', arguments: { x: 0.2 } });
  assert.deepEqual(events.at(-1).args, { x: 0.2 });
  assert.equal(events.at(-1).response.code, 'NOT_CONNECTED');
  assert.equal(events.at(-1).status, 'failed');
  assert.doesNotMatch(JSON.stringify(events), /private|cHJpdmF0ZQ==|Authorization/);
  assert.ok(!JSON.stringify(events).includes(server.token));
});

function authenticated(server, headers = {}) {
  return { authorization: 'Bearer ' + server.token, ...headers };
}

test('authenticates tools and file resources with a standard MCP client', async t => {
  const server = await fixture(t);
  const client = new Client({ name: 'test', version: '0.1.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: authenticated(server) },
  }));
  assert.equal(client.getServerVersion().name, 'vibe-testing');
  assert.equal(client.getServerVersion().title, 'Vibe Testing');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(item => item.name), ['artifact_test']);
  const invalid = await client.callTool({ name: 'artifact_test', arguments: { body: 9 } });
  assert.equal(invalid.isError, true);
  const result = await client.callTool({ name: 'artifact_test', arguments: { body: 'hello 技能' } });
  const file = JSON.parse(result.content[0].text);
  assert.equal((await fetch(file.url)).status, 401);
  const download = await fetch(file.url, { headers: authenticated(server) });
  assert.equal(await download.text(), 'hello 技能');
  const resource = await client.readResource({ uri: file.uri });
  assert.equal(resource.contents[0].mimeType, 'text/markdown');
  assert.equal(resource.contents[0].text, 'hello 技能');
});

test('registers a screenshot feature over MCP and reads it from the desktop view service', async t => {
  const { PNG } = require('pngjs');
  const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');
  const { createViewService } = require('../../desktop/core/views/view-service.cjs');
  const png = new PNG({ width: 20, height: 20 });
  png.data.fill(255);
  const frame = { data: PNG.sync.write(png), width: 20, height: 20, mime: 'image/png',
    frameId: 'live', sessionId: 'device-session', grayscale: false };
  const service = createViewService({ capture: async () => frame });
  t.after(() => service.close());
  const activity = [];
  const server = await startMcpServer({
    host: '127.0.0.1', port: 0, onActivity: entry => activity.push(entry), tools: api => createMcpTools({
      capture: async () => frame,
      view: (name, args, context) => service.call(name, args, context),
    }, api),
  });
  t.after(() => server.close());
  const client = new Client({ name: 'vision-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: authenticated(server) },
  }));
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return result.structuredContent;
  }
  const { artifact } = await call('capture_frame', { quality: 'original' });
  const { groupId } = await call('create_view_group', { appId: 'game', name: 'Daily' });
  const { viewId } = await call('create_view', { appId: 'game', groupId, name: 'Tasks' });
  const library = await call('list_view_library');
  assert.equal(library.apps[0].views[0].groupId, groupId);
  const { featureId, previewRef } = await call('create_view_feature', {
    viewId, frameRef: artifact.uri, feature: { kind: 'color', role: 'required',
      region: { x: 0, y: 0, width: 0.5, height: 0.5 } },
  });
  assert.match(previewRef, /^vibe-testing:/);
  assert.equal(activity.at(-1).args.feature.region.width, 0.5);
  assert.equal(activity.at(-1).response.featureId, featureId);
  const variant = await call('add_view_feature_variant', { featureId, frameRef: artifact.uri });
  assert.equal(variant.variantOf, featureId);
  assert.equal(variant.role, 'required');
  const result = await call('recognize_view', { appId: 'game' });
  assert.equal(result.viewId, viewId);
  assert.equal(result.matches[0].featureCount, 1);
  await call('update_view', { viewId, viewType: 'logo', description: 'Startup logo' });
  const startup = await client.callTool({ name: 'recognize_view', arguments: { appId: 'game' } });
  assert.deepEqual(startup.content.map(item => item.type), ['text']);
  assert.equal(startup.structuredContent.viewType, 'logo');
  assert.ok(startup.structuredContent.retryAfterMs > 0);
  assert.ok(startup.structuredContent.bounds);
  const local = await service.call('listViews', { appId: 'game' });
  assert.equal(local.views[0].features[0].featureId, featureId);
  await call('move_view', { viewId, groupId: null });
  const details = await service.call('getViewDetails', { viewId });
  assert.equal(details.view.groupId, null);
  assert.equal(details.view.features[0].featureId, featureId);
  const system = await call('create_view', { appId: '@device', name: 'Home screen' });
  await call('link_views', { fromViewId: viewId, toViewId: system.viewId, action: 'Home' });
  await call('create_view_feature', {
    viewId: system.viewId, frameRef: artifact.uri, feature: { kind: 'color', role: 'required',
      region: { x: 0.5, y: 0.5, width: 0.5, height: 0.5 } },
  });
  const all = await call('recognize_view', { previousViewId: viewId });
  assert.deepEqual(activity.at(-1).response.matches, all.matches);
  assert.equal(all.status, 'ambiguous');
  assert.deepEqual(all.matches.map(match => match.appId), ['game', '@device']);
  assert.equal(all.matches[0].description, 'Startup logo');
  assert.equal((await call('recognize_view', { appId: '@device' })).viewId, system.viewId);
  assert.equal((await call('get_view_details', { viewId: system.viewId })).links[0].fromViewId, viewId);
  const rejected = await client.callTool({ name: 'test_view_feature',
    arguments: { featureId, frameRef: previewRef } });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.code, 'FRAME_EXPIRED');
  assert.equal(activity.at(-1).response.code, 'FRAME_EXPIRED');
});

test('rejects missing/incorrect tokens, external Origins and unrelated Host headers', async t => {
  const server = await fixture(t);
  assert.equal((await fetch(server.url)).status, 401);
  assert.equal((await fetch(server.url, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(server.url, { headers: authenticated(server, { origin: 'https://unrelated.test' }) })).status, 403);
  const status = await new Promise((resolve, reject) => {
    const req = request(server.url, { headers: authenticated(server, { host: 'unrelated.test:' + server.port }) },
      res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
});

test('accepts authenticated HAP uploads and removes files upon shutdown', async t => {
  const server = await fixture(t);
  const data = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 5, 6]);
  const content = { method: 'PUT', body: data };
  assert.equal((await fetch(server.uploadUrl, content)).status, 401);
  const badName = await fetch(server.uploadUrl, {
    ...content, headers: authenticated(server, { 'x-filename': '../test.hap' }),
  });
  assert.equal(badName.status, 400);
  const response = await fetch(server.uploadUrl, {
    ...content, headers: authenticated(server, { 'x-filename': 'test.hap' }),
  });
  assert.equal(response.status, 201);
  const { uploadId, name, bytes } = await response.json();
  assert.equal(name, 'test.hap');
  assert.equal(bytes, data.length);
  assert.match(uploadId, /^[0-9a-f-]{36}$/);
  const upload = await server.readUpload(uploadId);
  assert.deepEqual(await readFile(upload.path), data);
  await assert.rejects(server.readUpload('../test'), /上传/);
  await server.close();
  await assert.rejects(readFile(upload.path), { code: 'ENOENT' });
});

test('shuts down a pending tool call and aborts its handler', async t => {
  let enter;
  let canceled;
  const entered = new Promise(resolve => { enter = resolve; });
  const abort = new Promise(resolve => { canceled = resolve; });
  const server = await startMcpServer({
    host: '127.0.0.1', port: 0,
    tools: () => [{
      name: 'wait_for_cancel',
      description: 'Wait for shutdown',
      inputSchema: {},
      handler: async (_args, { signal }) => {
        enter();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        canceled();
        return { content: [] };
      },
    }],
  });
  t.after(() => server.close());
  const client = new Client({ name: 'test', version: '0.1.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: authenticated(server) },
  }));
  const pending = client.callTool({ name: 'wait_for_cancel' }).catch(() => {});
  await entered;
  await server.close();
  await abort;
  await pending;
});
