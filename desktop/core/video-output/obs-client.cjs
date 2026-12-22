'use strict';

const { createHash, randomUUID } = require('node:crypto');

function failure(state, extra) {
  // Never surface arbitrary WebSocket errors, close reasons or OBS comments.
  return Object.assign(new Error('OBS WebSocket: ' + state), { state }, extra);
}

const hash = text => createHash('sha256').update(text).digest('base64');
const cancelled = () => failure('unreachable', { code: 'CANCELLED' });

// obs-websocket v5 JSON protocol. The standard WebSocket API rejects redirects.
async function openObs({ obsPort = 4455, password, signal } = {}) {
  if (signal?.aborted) throw cancelled();
  if (!Number.isInteger(obsPort) || obsPort < 1 || obsPort > 65535) throw failure('unsupported');
  let socket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${obsPort}`);
  } catch {
    throw failure('unreachable');
  }

  let phase = 'hello';
  const ready = Promise.withResolvers();
  const pending = new Map();
  const handshake = setTimeout(() => close(failure('unreachable')), 2500);
  const abort = () => close(cancelled());

  function close(error = failure('unreachable')) {
    if (phase === 'closed') return;
    phase = 'closed';
    password = undefined;
    clearTimeout(handshake);
    signal?.removeEventListener('abort', abort);
    ready.reject(error);
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
    socket.close();
  }

  function send(op, d) {
    try {
      socket.send(JSON.stringify({ op, d }));
    } catch {
      close(failure('unsupported'));
    }
  }

  async function request(requestType, requestData = {}) {
    if (signal?.aborted) throw cancelled();
    if (phase !== 'ready' || socket.readyState !== WebSocket.OPEN) throw failure('unreachable');
    const requestId = randomUUID();
    const item = Promise.withResolvers();
    item.timer = setTimeout(() => close(failure('unreachable')), 5000);
    pending.set(requestId, { ...item, requestType });
    send(6, { requestType, requestId, requestData });
    return item.promise;
  }

  function receive({ op, d }) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return close(failure('unsupported'));
    if (phase === 'hello' && op === 0 && Number.isInteger(d.rpcVersion) && d.rpcVersion >= 1) {
      const identify = { rpcVersion: 1, eventSubscriptions: 0 };
      if (d.authentication !== undefined) {
        const { challenge, salt } = d.authentication;
        if (typeof challenge !== 'string' || !challenge || typeof salt !== 'string' || !salt) {
          return close(failure('unsupported'));
        }
        if (typeof password !== 'string' || !password) return close(failure('password_required'));
        identify.authentication = hash(hash(password + salt) + challenge);
      }
      password = undefined;
      phase = 'identifying';
      return send(1, identify);
    }
    if (phase === 'identifying' && op === 2 && d.negotiatedRpcVersion === 1) {
      phase = 'ready';
      clearTimeout(handshake);
      return ready.resolve({ request, close: () => close() });
    }
    if (phase === 'ready' && op === 5) return;
    const item = pending.get(d.requestId);
    const status = d.requestStatus;
    if (phase !== 'ready' || op !== 7 || !item || d.requestType !== item.requestType ||
        typeof status?.result !== 'boolean' || !Number.isInteger(status.code)) {
      return close(failure('unsupported'));
    }
    pending.delete(d.requestId);
    clearTimeout(item.timer);
    if (status.result) item.resolve(d.responseData ?? {});
    else item.reject(failure('unsupported', { requestCode: status.code }));
  }

  signal?.addEventListener('abort', abort, { once: true });
  socket.addEventListener('message', ({ data }) => {
    if (phase === 'closed') return;
    try {
      receive(JSON.parse(data));
    } catch {
      close(failure('unsupported'));
    }
  });
  socket.addEventListener('error', () => close(failure('unreachable')));
  socket.addEventListener('close', ({ code }) => {
    close(failure(code === 4009 ? 'auth_failed' : code >= 4000 ? 'unsupported' : 'unreachable'));
  });
  return ready.promise;
}

module.exports = { openObs };
