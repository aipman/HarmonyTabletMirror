'use strict';

const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const http = require('node:http');
const { isIPv4 } = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { McpServer, ResourceTemplate } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { isInitializeRequest } = require('@modelcontextprotocol/sdk/types.js');
const { mcpActivity, safeText } = require('../core/activity-log.cjs');
const { name, version } = require('../../package.json');

const mcpBodyLimit = 1024 * 1024;
const uploadLimit = 256 * 1024 * 1024;
const artifactLimit = 128 * 1024 * 1024;
const inlineLimit = 8 * 1024 * 1024;
const storageLimit = 512 * 1024 * 1024;
const fileLimit = 64;
const agentLimit = 128;
const lifetime = 30 * 60 * 1000;
const identifier = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const resourceRoot = name + '://artifacts';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function fileName(name) {
  if (typeof name !== 'string' || !name || Buffer.byteLength(name) > 180 ||
      /[\\/\x00-\x1f\x7f]/.test(name) || name === '.' || name === '..') {
    throw new HttpError(400, '文件名无效');
  }
  return name;
}

function uploadName(header) {
  let name;
  try {
    name = decodeURIComponent(header || 'upload.hap');
  } catch {
    throw new HttpError(400, '上传文件名编码无效');
  }
  if (path.extname(fileName(name)).toLowerCase() !== '.hap') {
    throw new HttpError(400, '请选择 .hap 安装包');
  }
  return name;
}

function verifyLength(req, limit) {
  const size = Number(req.headers['content-length']);
  if (Number.isFinite(size) && size > limit) throw new HttpError(413, '请求体超过大小上限');
}

async function readJson(req) {
  verifyLength(req, mcpBodyLimit);
  const chunks = [];
  let length = 0;
  for await (const data of req.iterator({ destroyOnReturn: false })) {
    length += data.length;
    if (length > mcpBodyLimit) throw new HttpError(413, 'MCP 请求体超过大小上限');
    chunks.push(data);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'MCP 请求体不是有效 JSON');
  }
}

function json(res, status, value) {
  if (res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function checkRequest(req, hosts, origins, expected) {
  if (!hosts.has(req.headers.host) || (req.headers.origin !== undefined && !origins.has(req.headers.origin))) {
    throw new HttpError(403, '请求的 Host 或 Origin 不受信任');
  }
  const presented = Buffer.from(req.headers.authorization || '');
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    throw new HttpError(401, '需要 MCP Bearer 令牌');
  }
}

async function startMcpServer({ host, port, tools, onActivity, onToolsListed }) {
  if (!isIPv4(host) || host === '0.0.0.0') throw new Error('请选择一个具体 IPv4 网卡地址');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('MCP 端口号无效');
  if (typeof tools !== 'function') throw new Error('MCP 工具定义无效');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hmt-mcp-'));
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from('Bearer ' + token);
  const artifacts = new Map();
  const uploads = new Map();
  const agents = new Map();
  let storage = 0;
  let pendingFiles = 0;
  let pendingUploads = 0;
  let activeMcp = 0;
  let stopping;
  let expiryTimer;
  let api;
  let definitions;
  const hosts = new Set();
  const origins = new Set();

  function reserveFile() {
    if (stopping) throw new Error('MCP 服务已停止');
    if (artifacts.size + uploads.size + pendingFiles >= fileLimit) {
      throw new HttpError(507, '临时文件数量已达上限，请稍后重试');
    }
    pendingFiles++;
  }

  function reserveBytes(size) {
    if (storage + size > storageLimit) throw new HttpError(507, '临时文件容量已满，请稍后重试');
    storage += size;
  }

  async function removeFile(files, id, item) {
    // Claim the entry synchronously. Expiry and simultaneous releases must only free a slot once.
    files.delete(id);
    pendingFiles++;
    try {
      if (item.readers?.size) await Promise.allSettled(item.readers);
      await fs.rm(item.path, { force: true });
      storage -= item.bytes;
    } catch {
      files.set(id, item);
      throw Object.assign(new Error('无法释放临时文件，请重试'), { code: 'ARTIFACT_RELEASE_FAILED' });
    } finally {
      pendingFiles--;
    }
  }

  async function clearExpired() {
    const now = Date.now();
    for (const [id, agent] of agents) {
      if (agent.expiresAt <= now) agents.delete(id);
    }
    for (const files of [artifacts, uploads]) {
      for (const [id, item] of [...files]) {
        if (!files.has(id) || item.expiresAt > Date.now()) continue;
        await removeFile(files, id, item).catch(() => {});
      }
    }
  }

  function reportActivity(entry) {
    try {
      onActivity?.({ id: entry.id, agent: safeText(entry.agent, token), command: safeText(entry.command, token),
        status: entry.status, at: Date.now(), ...mcpActivity(entry, token) });
    }
    catch (error) { console.error('Unable to report MCP activity:', error.message); }
  }

  function getAgent(req, res, value) {
    const sessionId = req.headers['mcp-session-id'];
    const session = agents.get(sessionId);
    if (session && session.expiresAt > Date.now()) {
      session.expiresAt = Date.now() + lifetime;
      return session.name;
    }
    if (isInitializeRequest(value)) {
      const name = value.params.clientInfo.name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '').slice(0, 80).trim();
      if (agents.size >= agentLimit) agents.delete(agents.keys().next().value);
      const id = randomUUID();
      agents.set(id, { name, expiresAt: Date.now() + lifetime });
      res.setHeader('Mcp-Session-Id', id);
      return name;
    }
    return '';
  }

  function findFile(files, id, message) {
    const item = !stopping && typeof id === 'string' && identifier.test(id) && files.get(id);
    if (!item || item.expiresAt <= Date.now()) throw new HttpError(404, message);
    item.expiresAt = Date.now() + lifetime;
    return item;
  }

  async function addArtifact({ name, mime, data, frame }) {
    fileName(name);
    if (typeof mime !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime)) {
      throw new Error('MCP 文件的 MIME 类型无效');
    }
    const buffer = Buffer.from(data);
    if (buffer.length > artifactLimit) throw new Error('单个 MCP 文件不能超过 128 MiB');
    await clearExpired();
    reserveFile();
    const id = randomUUID();
    const item = {
      uri: resourceRoot + '/' + id, url: new URL('/artifacts/' + id, api.url).href,
      name, mime, bytes: buffer.length, path: path.join(dir, id), expiresAt: Date.now() + lifetime,
      frame,
    };
    let reserved = false;
    try {
      reserveBytes(item.bytes);
      reserved = true;
      await fs.writeFile(item.path, buffer, { mode: 0o600, flag: 'wx' });
      if (stopping) throw new Error('MCP 服务已停止');
      artifacts.set(id, item);
      const { uri, url, bytes } = item;
      return { uri, url, name, mime, bytes };
    } catch (error) {
      if (reserved) storage -= item.bytes;
      await fs.rm(item.path, { force: true }).catch(() => {});
      throw error;
    } finally {
      pendingFiles--;
    }
  }

  async function readUpload(id) {
    const item = findFile(uploads, id, 'HAP 上传已过期或不存在，请重新上传');
    return { name: item.name, path: item.path };
  }

  async function releaseArtifacts(uris) {
    if (!Array.isArray(uris) || !uris.length || uris.length > fileLimit || ![...uris].every(uri =>
      typeof uri === 'string' && uri.startsWith(resourceRoot + '/') && identifier.test(uri.slice(resourceRoot.length + 1)))) {
      throw Object.assign(new Error('请提供 1 至 64 个有效的 artifact.uri'), { code: 'INVALID_ARGUMENT' });
    }
    const unique = new Set(uris);
    let released = 0;
    let releasedBytes = 0;
    await Promise.all([...unique].map(async uri => {
      const id = uri.slice(resourceRoot.length + 1);
      const item = artifacts.get(id);
      if (!item) return;
      await removeFile(artifacts, id, item);
      released++;
      releasedBytes += item.bytes;
    }));
    return { released, releasedBytes, missing: unique.size - released };
  }

  async function readArtifact(id, read) {
    const item = findFile(artifacts, id, 'MCP 文件已过期或不存在');
    const request = read(item);
    item.readers ??= new Set();
    item.readers.add(request);
    try {
      return await request;
    } finally {
      item.readers.delete(request);
    }
  }

  async function readFrame(uri) {
    if (typeof uri !== 'string' || !uri.startsWith(resourceRoot + '/')) return null;
    const id = uri.slice(resourceRoot.length + 1);
    try {
      return await readArtifact(id, async item => {
        if (!item.frame || !['image/png', 'image/jpeg'].includes(item.mime)) return null;
        return { ...item.frame, mime: item.mime, data: await fs.readFile(item.path) };
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      if (error.code === 'ENOENT') return null;
      throw Object.assign(new Error('无法读取画面引用'), { code: 'FRAME_READ_FAILED' });
    }
  }

  async function saveUpload(req, res) {
    verifyLength(req, uploadLimit);
    const name = uploadName(req.headers['x-filename']);
    if (pendingUploads >= 2) throw new HttpError(429, '正在上传其他安装包，请稍后重试');
    pendingUploads++;
    let reserved = false;
    const uploadId = randomUUID();
    const file = path.join(dir, uploadId + '.hap');
    let bytes = 0;
    let header = Buffer.alloc(0);
    try {
      await clearExpired();
      reserveFile();
      reserved = true;
      const target = await fs.open(file, 'wx', 0o600);
      try {
        for await (const data of req.iterator({ destroyOnReturn: false })) {
          if (stopping) throw new HttpError(503, 'MCP 服务已停止');
          if (bytes + data.length > uploadLimit) throw new HttpError(413, 'HAP 上传不能超过 256 MiB');
          if (header.length < 4) {
            header = Buffer.concat([header, data.subarray(0, 4 - header.length)]);
            if (header.length === 4 && header.readUInt32BE() !== 0x504b0304) {
              throw new HttpError(400, '上传文件不像有效的 HAP');
            }
          }
          reserveBytes(data.length);
          bytes += data.length;
          await target.writeFile(data);
        }
      } finally {
        await target.close();
      }
      if (header.length < 4) throw new HttpError(400, '上传文件为空或已截断');
      if (stopping) throw new HttpError(503, 'MCP 服务已停止');
      uploads.set(uploadId, { name, path: file, bytes, expiresAt: Date.now() + lifetime });
      json(res, 201, { uploadId, name, bytes });
    } catch (error) {
      storage -= bytes;
      await fs.rm(file, { force: true }).catch(() => {});
      throw error;
    } finally {
      if (reserved) pendingFiles--;
      pendingUploads--;
    }
  }

  async function streamArtifact(item, res) {
    const encodedName = encodeURIComponent(item.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
    res.writeHead(200, {
      'content-type': item.mime,
      'content-length': item.bytes,
      'content-disposition': "attachment; filename*=UTF-8''" + encodedName,
    });
    await pipeline(createReadStream(item.path), res);
  }

  async function mcpRequest(req, res) {
    if (req.method === 'DELETE') {
      agents.delete(req.headers['mcp-session-id']);
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST, DELETE');
      return json(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed' } });
    }
    if (activeMcp >= 8) throw new HttpError(429, 'MCP 请求过多，请稍后重试');
    activeMcp++;
    const server = new McpServer({ name, title: 'Vibe Testing', version });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const pendingTools = new Map();
    let finish;
    const connectionEnded = new Promise(resolve => { finish = resolve; });
    const disconnect = () => { finish(); };
    try {
      const value = await readJson(req);
      const agent = getAgent(req, res, value);
      if (onToolsListed && value?.method === 'tools/list') {
        res.once('finish', () => { if (res.statusCode === 200) onToolsListed(); });
      }
      for (const message of Array.isArray(value) ? value : [value]) {
        if (message?.method !== 'tools/call' || !['string', 'number'].includes(typeof message.id) ||
            pendingTools.has(message.id)) continue;
        const command = typeof message.params?.name === 'string' && /^[\w.-]{1,100}$/.test(message.params.name)
          ? message.params.name : 'tools/call';
        const entry = { id: randomUUID(), agent, command, args: message.params?.arguments };
        pendingTools.set(message.id, entry);
        reportActivity({ ...entry, status: 'running' });
      }
      for (const { name, description, inputSchema, handler } of definitions) {
        server.registerTool(name, { description, inputSchema }, async (args, extra) => {
          const received = pendingTools.get(extra?.requestId);
          pendingTools.delete(extra?.requestId);
          const entry = received ?? { id: randomUUID(), agent, command: name, args };
          if (!received) reportActivity({ ...entry, status: 'running' });
          let status = 'failed';
          let outcome;
          try {
            const result = await handler(args, extra);
            status = result?.isError ? 'failed' : 'completed';
            outcome = result;
            return result;
          } catch (error) {
            outcome = error;
            throw error;
          } finally {
            reportActivity({ ...entry, status, result: outcome });
          }
        });
      }
      server.registerResource('artifact', new ResourceTemplate(resourceRoot + '/{id}', {
        list: async () => ({ resources: [...artifacts.values()]
          .filter(item => item.expiresAt > Date.now())
          .map(({ uri, name, mime: mimeType }) => ({ uri, name, mimeType })) }),
      }), { description: '投屏窗口生成的临时文件' }, (uri, { id }) => readArtifact(id, async item => {
        if (item.bytes > inlineLimit) {
          throw new Error('文件超过 MCP 内联上限，请使用带 Bearer 令牌的 HTTP 下载：' + item.url);
        }
        const data = await fs.readFile(item.path);
        return { contents: [{
          uri: uri.href, mimeType: item.mime,
          ...(item.mime.startsWith('text/') ? { text: data.toString('utf8') } : { blob: data.toString('base64') }),
        }] };
      }));
      res.once('close', disconnect);
      await server.connect(transport);
      if (res.destroyed) return;
      await Promise.race([transport.handleRequest(req, res, value), connectionEnded]);
    } finally {
      for (const entry of pendingTools.values()) {
        const status = res.writableFinished ? 'failed' : 'interrupted';
        reportActivity({ ...entry, status, result: { reason: res.writableFinished ? 'invalid_tool_call' : 'connection_closed' } });
      }
      res.off('close', disconnect);
      await server.close().catch(() => {});
      activeMcp--;
    }
  }

  const requests = new Set();
  const httpServer = http.createServer({ headersTimeout: 10_000, requestTimeout: 90_000, maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    const work = (async () => {
      try {
        if (!definitions || stopping) throw new HttpError(503, 'MCP 服务未就绪');
        checkRequest(req, hosts, origins, expected);
        if (req.url === '/mcp') return await mcpRequest(req, res);
        if (req.url === '/upload' && ['POST', 'PUT'].includes(req.method)) return await saveUpload(req, res);
        const match = /^\/artifacts\/([a-f0-9-]{36})$/.exec(req.url);
        if (match && req.method === 'GET') return await readArtifact(match[1], item => streamArtifact(item, res));
        throw new HttpError(404, 'MCP 路径不存在');
      } catch (error) {
        if (!req.complete) req.resume();
        if (error.status === 401 && !res.headersSent) res.setHeader('www-authenticate', 'Bearer');
        json(res, error.status || 500, { error: error.status ? error.message : 'MCP 服务内部错误' });
      }
    })();
    requests.add(work);
    void work.finally(() => requests.delete(work)).catch(() => {});
  });
  httpServer.maxConnections = 32;

  function close() {
    if (stopping) return stopping;
    stopping = (async () => {
      clearInterval(expiryTimer);
      const closed = new Promise(resolve => httpServer.close(() => resolve()));
      httpServer.closeAllConnections();
      await closed;
      await Promise.allSettled(requests);
      await fs.rm(dir, { recursive: true, force: true });
    })();
    return stopping;
  }

  try {
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(port, host, () => {
        httpServer.off('error', reject);
        resolve();
      });
    });
    const actualPort = httpServer.address().port;
    const origin = `http://${host}:${actualPort}`;
    hosts.add(`${host}:${actualPort}`);
    if (host === '127.0.0.1') hosts.add(`localhost:${actualPort}`);
    for (const value of hosts) origins.add('http://' + value);
    api = {
      host, port: actualPort, token, url: origin + '/mcp', uploadUrl: origin + '/upload',
      close, addArtifact, releaseArtifacts, readUpload, readFrame,
    };
    definitions = await tools(api);
    if (!Array.isArray(definitions)) throw new Error('MCP 工具定义无效');
    expiryTimer = setInterval(() => { void clearExpired(); }, 60_000);
    expiryTimer.unref();
    return api;
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

module.exports = { startMcpServer };
