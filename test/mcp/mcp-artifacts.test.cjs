'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { startMcpServer } = require('../../desktop/mcp/mcp-server.cjs');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');

const image = { name: 'frame.png', mime: 'image/png', frame: { frameId: 'fixture' }, data: Buffer.from('test frame') };

async function fixture(t) {
  const server = await startMcpServer({
    host: '127.0.0.1', port: 0, tools: api => createMcpTools({}, api),
  });
  const client = new Client({ name: 'artifact-test', version: '1.0.0' });
  t.after(async () => { await client.close(); await server.close(); });
  const headers = { authorization: 'Bearer ' + server.token };
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
  const release = uris => client.callTool({ name: 'release_artifacts', arguments: { uris } });
  return { server, client, headers, release };
}

test('releasing temporary files restores capacity once, even with overlapping concurrent requests', async t => {
  const { server, release, client, headers } = await fixture(t);
  const files = await Promise.all(Array.from({ length: 64 }, () => server.addArtifact(image)));
  await assert.rejects(server.addArtifact(image), { status: 507 });
  const [a, b, c] = files;
  const results = await Promise.all([release([a.uri, a.uri, b.uri]), release([b.uri, c.uri])]);
  const sum = key => results.reduce((total, result) => total + result.structuredContent[key], 0);
  assert.equal(sum('released'), 3);
  assert.equal(sum('releasedBytes'), image.data.length * 3);
  assert.equal(sum('missing'), 1);
  assert.equal((await release([b.uri])).structuredContent.released, 0);
  assert.equal(await server.readFrame(b.uri), null);
  assert.equal((await fetch(b.url, { headers })).status, 404);
  assert.equal((await client.listResources()).resources.length, 61);
  await Promise.all([1, 2, 3].map(() => server.addArtifact(image)));
  await assert.rejects(server.addArtifact(image), { status: 507 });
});

test('rejecting an invalid URI preserves the whole batch and uploads cannot be released', async t => {
  const { server, release, headers } = await fixture(t);
  const file = await server.addArtifact(image);
  const data = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2]);
  const uploaded = await fetch(server.uploadUrl, {
    method: 'POST', headers: { ...headers, 'x-filename': 'demo.hap' }, body: data,
  });
  const { uploadId } = await uploaded.json();
  const upload = await server.readUpload(uploadId);
  for (const value of [uploadId, file.url, '../other', file.uri + '?query', file.uri + '/../other', 'file:///file']) {
    const rejected = await release([file.uri, value]);
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.code, 'INVALID_ARGUMENT');
  }
  assert.equal((await release([])).isError, true);
  assert.equal((await release(Array(65).fill(file.uri))).isError, true);
  const forged = 'harmony-mirror://artifacts/' + uploadId;
  assert.equal((await release([forged])).structuredContent.missing, 1);
  assert.deepEqual(await readFile(upload.path), data);
  assert.deepEqual((await server.readFrame(file.uri)).data, image.data);
});

test('in-flight reads finish but new reads cannot acquire a released artifact', async t => {
  const { server } = await fixture(t);
  const file = await server.addArtifact(image);
  const reading = server.readFrame(file.uri);
  const releasing = server.releaseArtifacts([file.uri]);
  assert.equal(await server.readFrame(file.uri), null);
  assert.deepEqual((await reading).data, image.data);
  assert.deepEqual(await releasing, { released: 1, releasedBytes: image.data.length, missing: 0 });
});
