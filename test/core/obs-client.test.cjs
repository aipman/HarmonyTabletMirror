'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { getEventListeners, once } = require('node:events');
const http = require('node:http');
const { openObs } = require('../../desktop/core/video-output/obs-client.cjs');

const authentication = { salt: 'salt', challenge: 'challenge' };
const password = '密码-secret';

// Test-only loopback peer for small, unfragmented JSON frames. No OBS process
// or third-party WebSocket server is required.
async function peer(t, { hello = { rpcVersion: 1 }, receive, redirect } = {}) {
  const server = http.createServer();
  const sockets = new Set();
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    if (redirect) return socket.end('HTTP/1.1 302 Found\r\nLocation: ' + redirect + '\r\n\r\n');
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    function send(op, d) {
      const bytes = Buffer.from(JSON.stringify({ op, d }));
      const header = bytes.length < 126 ? [129, bytes.length] : [129, 126, bytes.length >> 8, bytes.length & 255];
      socket.write(Buffer.concat([Buffer.from(header), bytes]));
    }
    function close(code) {
      const reason = Buffer.from(password);
      socket.end(Buffer.concat([Buffer.from([136, reason.length + 2, code >> 8, code & 255]), reason]));
    }
    if (hello) send(0, hello);
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8) {
        if (buffer[0] === 136) return socket.end(Buffer.from([136, 0]));
        assert.equal(buffer[0], 129);
        const small = (buffer[1] & 127) < 126;
        const mask = small ? 2 : 4;
        const end = mask + 4 + (small ? buffer[1] & 127 : buffer.readUInt16BE(2));
        if (buffer.length < end) return;
        const payload = buffer.subarray(mask + 4, end);
        for (let i = 0; i < payload.length; i++) payload[i] ^= buffer[mask + i % 4];
        buffer = buffer.subarray(end);
        receive?.(JSON.parse(payload), send, close);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('OBS v5 identifies without event subscriptions and matches out-of-order replies by request ID', async t => {
  const calls = [];
  const obsPort = await peer(t, {
    hello: { rpcVersion: 1, authentication },
    receive({ op, d }, send) {
      if (op === 1) {
        assert.deepEqual(d, { rpcVersion: 1, eventSubscriptions: 0, authentication: 'TCiOPUk4X857Ylz4rH3mv+KcRDPnT/fsSuROfaCjkYw=' });
        return send(2, { negotiatedRpcVersion: 1 });
      }
      assert.equal(op, 6);
      calls.push(d);
      if (calls.length === 2) {
        assert.notEqual(calls[0].requestId, calls[1].requestId);
        for (const { requestId, requestType, requestData } of [...calls].reverse()) {
          send(7, { requestId, requestType, requestStatus: { result: true, code: 100 }, responseData: requestData });
        }
      }
    },
  });
  const obs = await openObs({ obsPort, password });
  t.after(obs.close);
  assert.deepEqual(await Promise.all([obs.request('GetVersion'), obs.request('GetInputSettings', { inputName: '镜像' })]),
    [{}, { inputName: '镜像' }]);
  obs.close();
  await assert.rejects(obs.request('GetVersion'), { state: 'unreachable' });
});

test('server errors never expose OBS comments or passwords and a failed request leaves the socket usable', async t => {
  const obsPort = await peer(t, {
    receive({ op, d }, send) {
      if (op === 1) {
        assert.deepEqual(d, { rpcVersion: 1, eventSubscriptions: 0 });
        return send(2, { negotiatedRpcVersion: 1 });
      }
      const { requestId, requestType } = d;
      const requestStatus = requestType === 'GetInputSettings'
        ? { result: false, code: 600, comment: password } : { result: true, code: 100 };
      send(7, { requestId, requestType, requestStatus });
    },
  });
  const obs = await openObs({ obsPort, password });
  t.after(obs.close);
  await assert.rejects(obs.request('GetInputSettings'), error => {
    assert.ok(!JSON.stringify(error).includes(password) && !error.message.includes(password));
    return error.requestCode === 600 && error.state === 'unsupported';
  });
  assert.deepEqual(await obs.request('CreateInput'), {});
});

test('OBS login distinguishes missing credentials, rejected credentials and unsupported handshakes', async t => {
  const hello = { rpcVersion: 1, authentication };
  const obsPort = await peer(t, { hello, receive: (_data, _send, close) => close(4009) });
  await assert.rejects(openObs({ obsPort }), { state: 'password_required' });
  await assert.rejects(openObs({ obsPort, password }), error => error.state === 'auth_failed' && !error.message.includes(password));
  const malformed = await peer(t, { hello: { rpcVersion: 1, authentication: { salt: password } } });
  await assert.rejects(openObs({ obsPort: malformed, password }), { state: 'unsupported' });
});

test('only numeric loopback ports are accepted and WebSocket upgrades cannot redirect credentials', async t => {
  await assert.rejects(openObs({ obsPort: '4455@example.invalid' }), { state: 'unsupported' });
  const target = await peer(t, { receive: () => assert.fail('redirect followed') });
  const obsPort = await peer(t, { redirect: 'http://127.0.0.1:' + target + '/' });
  await assert.rejects(openObs({ obsPort, password }), { state: 'unreachable' });
});

test('aborting rejects all pending requests, removes listeners and discards the abort reason', async t => {
  const controller = new AbortController();
  const { signal } = controller;
  const obsPort = await peer(t, {
    receive({ op }, send) {
      if (op === 1) send(2, { negotiatedRpcVersion: 1 });
      else controller.abort(password);
    },
  });
  const obs = await openObs({ obsPort, signal });
  const rejected = { state: 'unreachable', code: 'CANCELLED' };
  await Promise.all([assert.rejects(obs.request('GetVersion'), rejected), assert.rejects(obs.request('GetSceneList'), rejected)]);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  await assert.rejects(openObs({ obsPort, signal }), rejected);
});

test('silent OBS servers cannot keep the handshake or a request open indefinitely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const silent = await peer(t, { hello: null });
  const handshake = openObs({ obsPort: silent });
  t.mock.timers.tick(2600);
  await assert.rejects(handshake, { state: 'unreachable' });
  const obsPort = await peer(t, { receive({ op }, send) { if (op === 1) send(2, { negotiatedRpcVersion: 1 }); } });
  const obs = await openObs({ obsPort });
  const request = obs.request('GetVersion');
  t.mock.timers.tick(5100);
  await assert.rejects(request, { state: 'unreachable' });
});
