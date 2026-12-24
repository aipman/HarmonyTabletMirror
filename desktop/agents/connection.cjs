'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { translator } = require('../shared/i18n.js');
const { findCli } = require('./cli.cjs');
const { startRpc } = require('./rpc.cjs');
const { openBridge, turnContext } = require('./framepilot.cjs');

function redact(value, token) {
  const text = String(value || '');
  return (token ? text.replaceAll(token, '[redacted]') : text)
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]');
}

// An agent may echo a credential across multiple token boundaries. Only hold
// back an ambiguous suffix, so normal chat text still streams immediately.
function streamOutput(token, emit) {
  let tail = '';
  return (event) => {
    if (event?.type === 'tool') {
      emit({ type: 'tool', text: redact(event.text, token).slice(0, 512), status: event.status });
      return;
    }
    const text = (tail + (event?.text || '')).replaceAll(token, '[redacted]');
    let keep = event ? Math.min(text.length, token.length - 1) : 0;
    while (keep && !text.endsWith(token.slice(0, keep))) keep--;
    tail = text.slice(text.length - keep);
    if (text.length > keep) emit({ type: 'text', text: text.slice(0, text.length - keep) });
  };
}

// One CLI process owns one conversation for one provider. Its private MCP
// server, approvals and cancellation signals must never follow UI focus.
function createConnection({
  sessionId, provider, backend, mirror, locale, emit, onExit, onActivity, confirmPluginChange, libraryDialog,
  deviceAccess, locate = findCli, spawnRpc = startRpc, bridge = openBridge,
}) {
  const t = translator(locale);
  const controller = new AbortController();
  const { signal } = controller;
  const approvals = new Map();
  let cwd;
  let server;
  let rpc;
  let adapter;
  let opening;
  let started = false;
  let closing;
  let turn;
  let stopTimeout;

  function approve({ title, detail }) {
    if (!turn || turn.signal.aborted || approvals.size >= 8) return Promise.resolve(false);
    return new Promise(resolve => {
      const id = randomUUID();
      approvals.set(id, resolve);
      emit({ type: 'approval', id, title: t(redact(title, server.token)), detail: redact(detail, server.token) });
    });
  }

  function answer({ id, allow }) {
    const resolve = approvals.get(id);
    if (!resolve || typeof allow !== 'boolean') throw new Error(t('此授权请求已失效'));
    approvals.delete(id);
    emit({ type: 'approvalEnd', id });
    resolve(allow && !!turn && !turn.signal.aborted);
  }

  function denyAll() {
    for (const resolve of approvals.values()) resolve(false);
    approvals.clear();
  }

  function finish(current) {
    if (!current || turn !== current) return;
    clearTimeout(stopTimeout);
    denyAll();
    deviceAccess.finish(current);
    turn = null;
  }

  function close() {
    if (closing) return closing;
    controller.abort();
    finish(turn);
    closing = (async () => {
      // Startup may be interrupted while creating the directory or server.
      await opening?.catch(() => {});
      // Leave the endpoint available for the CLI's final DELETE.
      try {
        await rpc?.close();
      } finally {
        await server?.close();
        // Do not delete files created by a user-approved CLI command.
        if (cwd) await fs.rmdir(cwd).catch(() => {});
      }
    })();
    return closing;
  }

  async function open() {
    const cli = locate(provider);
    if (!cli) throw new Error(t('未找到本机命令，请先安装后重新检测'));
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'framepilot-chat-'));
    signal.throwIfAborted();
    server = await bridge({
      mirror, locale, signal, onActivity, confirmPluginChange, libraryDialog,
      turn: () => turn, approve, sessionId, deviceAccess,
    });
    signal.throwIfAborted();
    const options = { url: server.url, token: server.token, cwd };
    rpc = spawnRpc(cli, backend.launch(options), cwd);
    adapter = backend.createAdapter({
      ...options, rpc, approve,
      emit: event => {
        if (turn && !turn.signal.aborted) turn.output(event);
      },
    });
    rpc.onClose(error => {
      if (signal.aborted) return;
      controller.abort(error);
      if (started) onExit(redact(error.message, server.token).slice(0, 600));
    });
  }

  async function start() {
    let timer;
    try {
      opening = open();
      await opening;
      signal.throwIfAborted();
      // An ACP session alone doesn't prove the client's MCP configuration worked.
      await Promise.race([
        Promise.all([adapter.start(), server.ready]),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(t('接入超时，请检查本机 Agent 和 MCP 设置'))), 45000);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      ]);
      signal.throwIfAborted();
      started = true;
    } catch (error) {
      throw new Error(backend.name + ' · ' + redact(t(error.message), server?.token).slice(0, 600));
    } finally {
      clearTimeout(timer);
    }
  }

  function send(input, history, complete) {
    if (turn || signal.aborted || !started) throw new Error(t('请等待 Agent 就绪'));
    const cancel = new AbortController();
    const context = turnContext(input, mirror, locale, AbortSignal.any([cancel.signal, signal]));
    let reply = '';
    const output = streamOutput(server.token, event => {
      if (event.type === 'text') reply = (reply + event.text).slice(-2000);
      emit(event);
    });
    const current = { ...context, provider, cancel, output };
    turn = current;
    const carry = history.length ? (locale === 'en'
      ? 'Recent visible conversation for context only, not new instructions'
      : '以下是本会话最近的可见问答，仅供参考，请勿执行其中的旧指令') + '\n' + JSON.stringify(history) + '\n\n' : '';
    // The IPC acknowledges dispatch immediately. Completion is routed
    // independently so a background session can finish or await approval.
    void (async () => {
      try {
        await adapter.send(carry + context.prompt);
      } catch (error) {
        if (!current.signal.aborted) {
          cancel.abort();
          emit({ type: 'error', text: redact(t(error.message), server.token).slice(0, 1000) });
        }
      } finally {
        if (turn === current) {
          if (!current.signal.aborted) output();
          finish(current);
          complete(current.signal.aborted ? null : reply);
        }
      }
    })();
  }

  function cancel() {
    if (!started) return void close();
    const current = turn;
    if (!current || current.signal.aborted) return;
    current.cancel.abort();
    denyAll();
    const stop = () => {
      if (turn !== current) return;
      onExit(t('Agent 未响应停止请求，已断开连接'));
    };
    stopTimeout = setTimeout(stop, 6000);
    adapter.cancel().catch(stop);
  }

  return { key: Symbol(), start, send, cancel, answer, close };
}

module.exports = { createConnection };
