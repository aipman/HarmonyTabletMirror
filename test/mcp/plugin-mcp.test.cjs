'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { createPluginHost } = require('../../desktop/core/plugin-host.cjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');
const { startMcpServer } = require('../../desktop/mcp/mcp-server.cjs');

const directory = path.resolve(__dirname, '../../examples/plugins/static-device');
const id = 'example.static-device';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vibe-testing-mcp-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const start = () => createPluginHost({ root, bundled: path.join(root, 'empty') });
  const plugins = await start();
  const api = createMirrorApi({ plugins, device: plugins.createDevice({}) });
  t.after(() => api.close());
  return { api, start, root };
}

test('MCP manages trusted plugins over HTTP and shares pending and running state with the local API', async t => {
  const { api, start, root } = await setup(t);
  const requests = [];
  let approve = false;
  const confirmPluginChange = async request => { requests.push(request); return approve; };
  const server = await startMcpServer({ host: '127.0.0.1', port: 0,
    tools: artifacts => createMcpTools(api, artifacts, 'en', undefined, { confirmPluginChange }) });
  t.after(() => server.close());
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + server.token } },
  }));
  async function call(name, args = {}, error) {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(!!response.isError, !!error, name);
    if (error) assert.equal(response.structuredContent.code, error);
    assert.ok(!JSON.stringify(response).includes(root));
    assert.ok(!JSON.stringify(response).includes(directory));
    return response.structuredContent;
  }
  const help = await call('help');
  assert.match(help.pluginUsage, /install_plugin/);
  assert.match(help.pluginUsage, /set_plugin_enabled/);
  const catalog = await call('list_plugins');
  assert.equal(catalog.plugins.length, 4);
  assert.equal(catalog.activeDevice, null);
  for (const invalid of ['../plugins', '/tmp/abc\nspoof', 'https://example.invalid/plugin']) {
    await call('install_plugin', { directory: invalid }, 'INVALID_ARGUMENT');
  }
  assert.equal(requests.length, 0);
  await call('install_plugin', { directory }, 'CANCELLED');
  assert.equal(requests[0].directory, directory);
  assert.deepEqual(await fs.readdir(root), []);
  approve = true;
  const added = await call('install_plugin', { directory });
  assert.equal(added.pluginId, id);
  assert.equal(added.activeDevice, null);
  assert.equal(added.nextDevice, id);
  assert.equal(added.restartRequired, true);
  assert.equal((await api.view('listPlugins', {})).nextDevice, id);
  assert.equal((await start()).list().activeDevice, id);
  const disabled = await call('set_plugin_enabled', { id, enabled: false });
  assert.equal(disabled.nextDevice, null);
  assert.equal(disabled.restartRequired, false);
  assert.equal((await call('set_plugin_enabled', { id, enabled: true })).nextDevice, id);
  assert.equal(requests.length, 2);
  await call('remove_plugin', { id: 'template.zncc' }, 'INVALID_PLUGIN');
  assert.equal(requests.length, 2);
  approve = false;
  await call('remove_plugin', { id }, 'CANCELLED');
  assert.equal((await call('list_plugins')).plugins.length, 5);
  approve = true;
  const removed = await call('remove_plugin', { id });
  assert.equal(removed.pluginId, id);
  assert.equal(removed.plugins.length, 4);
  assert.equal((await start()).list().activeDevice, null);
  assert.ok((await fs.stat(directory)).isDirectory());
});

test('canceling an MCP install during approval or copying leaves no staged folder or settings', async t => {
  const { api, root } = await setup(t);
  const cancel = new AbortController();
  const install = (signal, confirmPluginChange) => createMcpTools(api, {}, 'zh-CN', signal, { confirmPluginChange })
    .find(tool => tool.name === 'install_plugin').handler({ directory });
  const first = await install(cancel.signal, async () => { cancel.abort(); return true; });
  assert.equal(first.structuredContent.code, 'CANCELLED');
  const duringCopy = new AbortController();
  const copy = fs.cp;
  t.mock.method(fs, 'cp', async (...args) => { await copy(...args); duringCopy.abort(); });
  const second = await install(duringCopy.signal, async () => true);
  assert.equal(second.structuredContent.code, 'CANCELLED');
  assert.deepEqual(await fs.readdir(root), []);
  assert.equal(api.listPlugins().restartRequired, false);
});

test('MCP errors cannot disclose host paths and the server serializes local confirmation', async t => {
  const { api, root } = await setup(t);
  let resolve;
  const confirmation = new Promise(done => { resolve = done; });
  const tools = createMcpTools(api, {}, 'zh-CN', undefined, { confirmPluginChange: () => confirmation });
  const install = tools.find(tool => tool.name === 'install_plugin');
  const pending = install.handler({ directory });
  const second = await install.handler({ directory });
  assert.equal(second.structuredContent.code, 'PLUGIN_BUSY');
  resolve(false);
  assert.equal((await pending).structuredContent.code, 'CANCELLED');
  const failed = createMcpTools({ ...api, view() { throw new Error('EACCES ' + root); } }, {});
  const result = await failed.find(tool => tool.name === 'set_plugin_enabled').handler({ id, enabled: true });
  assert.equal(result.structuredContent.code, 'PLUGIN_OPERATION_FAILED');
  assert.ok(!JSON.stringify(result).includes(root));
});
