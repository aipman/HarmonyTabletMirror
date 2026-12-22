'use strict';

const { createServer } = require('node:http');
const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { localViewTools: viewTools } = require('../contracts/view-contract.cjs');
const { sequenceTools } = require('../contracts/sequence-contract.cjs');
const { videoOutputTools } = require('../contracts/video-output-contract.cjs');
const { visionError } = require('../contracts/errors.cjs');

const portFile = 'view-cli.json';
const maxRequest = 1024 * 1024;
const methods = new Map(viewTools.map(([name, method]) => [name, method]));
const sequences = new Map(sequenceTools.map(([name, method]) => [name, method]));
const outputs = new Map(videoOutputTools.map(([name, method]) => [name, method]));

async function readRequest(request) {
  if (Number(request.headers['content-length']) > maxRequest) throw visionError('INVALID_ARGUMENT', 'CLI 请求超出大小限制');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxRequest) throw visionError('INVALID_ARGUMENT', 'CLI 请求超出大小限制');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw visionError('INVALID_ARGUMENT', 'CLI 请求需要有效的 JSON');
  }
}

function reply(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function startViewCli({ directory, call, capture, sequence, videoOutput }) {
  const token = randomBytes(32).toString('base64url');
  const authorized = Buffer.from('Bearer ' + token);
  let inFlight = 0;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 8000 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/view' || request.headers.origin) {
      return reply(response, 404, { code: 'NOT_FOUND' });
    }
    const authorization = Buffer.from(request.headers.authorization ?? '');
    if (authorization.length !== authorized.length || !timingSafeEqual(authorization, authorized)) {
      return reply(response, 401, { code: 'UNAUTHORIZED' });
    }
    if (inFlight >= 8) return reply(response, 429, { code: 'BUSY', message: 'CLI 请求过多，请稍后重试' });
    inFlight++;
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    try {
      const { command, args } = await readRequest(request) ?? {};
      const method = methods.get(command);
      let result;
      if (method) result = await call(method, args, { signal: controller.signal });
      else if (sequence && sequences.has(command)) result = await sequence(sequences.get(command), args, { signal: controller.signal });
      else if (videoOutput && outputs.has(command)) result = await videoOutput(outputs.get(command), args, { signal: controller.signal });
      else if (command === 'capture_view_reference' && args && typeof args === 'object' &&
          !Array.isArray(args) && Object.keys(args).length === 0) {
        result = await capture(controller.signal);
      } else throw visionError('INVALID_ARGUMENT', '未知的视图 CLI 命令或参数');
      const { preview, ...data } = result;
      reply(response, 200, data);
    } catch (error) {
      reply(response, 400, { code: error.code ?? 'CLI_FAILED', message: error.message });
    } finally {
      inFlight--;
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', async () => {
      server.off('error', reject);
      const port = server.address().port;
      const descriptor = path.join(directory, portFile);
      const temporary = descriptor + '.' + randomUUID() + '.tmp';
      try {
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(temporary, JSON.stringify({ port, token }), { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, descriptor);
      } catch (error) {
        server.close();
        await fs.rm(temporary, { force: true }).catch(() => {});
        reject(error);
        return;
      }
      const url = 'http://127.0.0.1:' + port + '/view';
      let closing;
      function close() {
        closing ??= (async () => {
          await new Promise(done => {
            server.close(done);
            server.closeAllConnections();
          });
          try {
            const active = JSON.parse(await fs.readFile(descriptor, 'utf8'));
            if (active.token === token) await fs.rm(descriptor, { force: true });
          } catch { /* A missing descriptor cannot point to the closed server. */ }
        })();
        return closing;
      }
      resolve({ url, close });
    });
  });
}

module.exports = { startViewCli, portFile, maxRequest };
