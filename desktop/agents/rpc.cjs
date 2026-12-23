'use strict';

const { execFile, spawn } = require('node:child_process');
const path = require('node:path');

// Codex App Server and ACP both use one JSON-RPC message per line on stdio.
// Keep protocol traffic (including config, credentials and private reasoning)
// in the main process. Only adapter-selected events ever reach the renderer.
function startRpc(cli, { args, env }, cwd) {
  const child = spawn(cli.path, [...cli.args, ...args], {
    cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, PATH: cli.dirs.join(path.delimiter), ...env },
    detached: process.platform !== 'win32',
  });
  const pending = new Map();
  const listeners = new Set();
  let serial = 0;
  let closed;
  let onRequest;
  let onNotification;
  let buffer = '';
  let exit;
  const exited = new Promise(resolve => { exit = resolve; });

  function kill(signal) {
    if (!child.pid) return;
    try {
      if (process.platform !== 'win32') {
        process.kill(-child.pid, signal); // include npm shims and their CLI subprocess
      } else if (child.exitCode === null && child.signalCode === null) {
        const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
        execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 1200 },
          error => { if (error) child.kill(); });
      }
    } catch { /* already gone */ }
  }

  function close(error = new Error('Agent disconnected')) {
    if (closed) return exited;
    closed = error;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
    kill('SIGTERM');
    child.stdin.destroy();
    const timer = setTimeout(() => { kill('SIGKILL'); exit(); }, 1500);
    exited.then(() => clearTimeout(timer));
    for (const notify of listeners) notify(error);
    return exited;
  }

  function write(data) {
    if (closed) return;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
  }

  function request(method, params, timeoutMs = 30000) {
    if (closed) return Promise.reject(closed);
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = timeoutMs ? setTimeout(() => {
        pending.delete(id);
        reject(new Error(method + ' timed out'));
      }, timeoutMs) : undefined;
      pending.set(id, { resolve, reject, timer });
      write({ id, method, params });
    });
  }

  async function receive(message) {
    if (!message || typeof message !== 'object') throw new Error('Invalid Agent response');
    const { id, method, params, result, error } = message;
    if (typeof method !== 'string') {
      const item = pending.get(id);
      if (!item) return;
      pending.delete(id);
      clearTimeout(item.timer);
      if (error) item.reject(Object.assign(new Error(error.message || 'Agent request failed'), { code: error.code }));
      else item.resolve(result);
    } else if (id === undefined) {
      await onNotification?.(method, params);
    } else {
      try {
        if (!onRequest) throw new Error();
        write({ id, result: await onRequest(method, params) });
      } catch {
        write({ id, error: { code: -32601, message: 'Unsupported Agent request' } });
      }
    }
  }

  child.stderr.resume();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (closed) return;
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    if (buffer.length > 16 * 1024 * 1024) return void close(new Error('Oversized Agent response'));
    for (const line of lines) {
      if (closed || !line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return void close(new Error('Invalid Agent protocol'));
      }
      receive(message).catch(close);
    }
  });
  for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', close);
  child.on('close', (code, signal) => {
    exit();
    close(new Error('Agent CLI exited (' + (signal || code) + ')'));
  });
  return {
    request, close,
    notify: (method, params) => write({ method, params }),
    onRequest: handler => { onRequest = handler; },
    onNotification: handler => { onNotification = handler; },
    onClose: handler => { if (closed) handler(closed); else listeners.add(handler); },
  };
}

module.exports = { startRpc };
