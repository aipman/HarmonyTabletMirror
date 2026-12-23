'use strict';

(() => {
  const el = id => document.getElementById('agent-' + id);
  const panel = el('panel');
  const input = el('input');
  const history = el('history');
  const messages = el('messages');
  const include = el('include');
  const names = { codex: 'Codex', opencode: 'OpenCode' };
  const states = {
    disconnected: '未接入', connecting: '正在接入…', ready: '已接入', running: '正在处理…', stopping: '正在停止…',
  };
  let providers = [];
  let provider = null;
  let state = 'disconnected';
  let checking = false;
  let disconnecting = false;
  let settings = false;
  let sending = false;
  let reply;
  let currentRequest;
  let sessionId = 0;
  const approvals = new Map();

  function render() {
    const setup = settings || state === 'disconnected' || state === 'connecting';
    const busy = state === 'running' || state === 'stopping';
    const locked = checking || busy || sending || disconnecting || state === 'connecting';
    const request = state === 'running' && approvals.values().next().value;
    el('title').textContent = setup ? t('Agent 设置') : names[provider];
    el('state').dataset.state = state;
    el('state').textContent = checking ? t('正在检测…') : request ? t('等待批准') : t(states[state]);
    el('badge').textContent = !panel.hidden ? '' : request ? t('等待批准') : !el('error').hidden
      ? t('出错') : busy ? t(states[state]) : '';
    el('setup').hidden = !setup;
    el('chat').hidden = setup;
    el('settings').hidden = el('new').hidden = state !== 'ready' && !busy;
    el('settings').disabled = el('new').disabled = locked;
    el('settings').setAttribute('aria-expanded', String(setup));
    el('refresh').disabled = locked;
    el('return').hidden = state !== 'ready';
    el('disconnect').hidden = state === 'disconnected';
    el('disconnect').disabled = disconnecting || checking;
    for (const id of Object.keys(names)) {
      const tool = providers.find(item => item.id === id);
      el(id).disabled = locked || provider === id || !tool?.installed;
      el(id).title = tool?.path || '';
      el(id + '-status').textContent = checking ? t('正在检测…') : provider === id ? t(states[state])
        : tool?.installed ? t('已检测到') : t('未检测到');
    }
    el('approval').hidden = !request;
    if (request) {
      if (request !== currentRequest) {
        el('request').textContent = t(request.title);
        el('detail').textContent = request.detail;
        el('detail').scrollTop = 0;
        if (!panel.hidden) el('approval').scrollIntoView({ block: 'nearest' });
      }
      el('allow').disabled = el('deny').disabled = request.pending;
    }
    currentRequest = request;
    el('cancel').hidden = !busy;
    el('send').hidden = busy;
    el('cancel').disabled = state !== 'running';
    el('send').disabled = state !== 'ready' || locked || !input.value.trim();
  }

  function error(text = '') {
    el('error').textContent = text;
    el('error').hidden = !text;
    render();
  }

  function clearConversation() {
    messages.replaceChildren();
    el('welcome').hidden = false;
    input.value = '';
    reply = null;
    approvals.clear();
  }

  function setState(next) {
    if (next.state !== 'running' && next.state !== 'stopping') {
      reply = null;
      approvals.clear();
    }
    if (state === 'stopping' && next.state === 'ready' && el('error').hidden) {
      append('tool', t('已停止本轮对话，已发出的设备操作无法撤回。'));
      history.scrollTop = history.scrollHeight;
    }
    if (next.state === 'disconnected' && state !== 'disconnected') clearConversation();
    if (next.state !== state) settings = false;
    state = next.state;
    provider = next.provider;
    render();
  }

  async function detect() {
    if (checking) return;
    checking = true;
    error();
    try {
      const status = await tablet.agentStatus();
      providers = status.providers;
      setState(status);
    } catch (failure) {
      error(message(failure));
    } finally {
      checking = false;
      render();
    }
  }

  function focusInput() {
    if (!panel.hidden && !el('chat').hidden) input.focus();
  }

  function toggle() {
    panel.hidden = !panel.hidden;
    el('open').setAttribute('aria-expanded', String(!panel.hidden));
    document.getElementById('view-library').setAttribute('aria-labelledby', panel.hidden ? 'view-library-heading' : 'agent-title');
    document.getElementById('view-splitter').setAttribute('aria-label', t(panel.hidden ? '调整视图库宽度' : '调整 Agent 面板宽度'));
    render();
    if (panel.hidden) {
      el('open').focus();
      return;
    }
    panel.scrollIntoView({ block: 'nearest' });
    reference();
    if (currentRequest) {
      el('approval').scrollIntoView({ block: 'nearest' });
      return;
    }
    if (state === 'disconnected' && el('error').hidden) void detect();
    focusInput();
  }

  async function connect(id) {
    if ((messages.childElementCount || input.value.trim()) && !window.confirm(t('此操作将清空当前对话，继续吗？'))) return;
    // Disconnect can interrupt a handshake. Ignore its late rejection if a newer action owns the panel.
    const attempt = ++sessionId;
    disconnecting = !id;
    if (id) setState({ state: 'connecting', provider: id });
    error();
    try {
      if (id) await tablet.agentConnect(id);
      else await tablet.agentDisconnect();
      if (attempt !== sessionId) return;
      clearConversation();
      setState({ state: id ? 'ready' : 'disconnected', provider: id });
      focusInput();
    } catch (failure) {
      if (attempt !== sessionId) return;
      if (id) setState({ state: 'disconnected', provider: null });
      error(message(failure));
    } finally {
      if (attempt === sessionId) {
        disconnecting = false;
        render();
      }
    }
  }

  function reference() {
    const target = userSelection.current();
    const label = document.getElementById('user-selection-label').textContent;
    el('reference').hidden = !target;
    el('reference-label').textContent = label;
    el('reference-label').title = label;
    el('unsaved').hidden = !target?.dirty || !include.checked;
  }

  function append(type, text) {
    const item = document.createElement('div');
    item.className = 'agent-' + type;
    item.textContent = text;
    messages.append(item);
    reply = null;
    el('welcome').hidden = true;
    return item;
  }

  async function send() {
    const text = input.value.trim();
    if (state !== 'ready' || sending || !text) return;
    const selection = include.checked ? userSelection.current() : null;
    const item = append('user', text);
    if (selection) {
      reference();
      const label = document.createElement('small');
      label.textContent = el('reference-label').textContent;
      item.prepend(label);
    }
    history.scrollTop = history.scrollHeight;
    input.value = '';
    sending = true;
    error();
    focusInput();
    try {
      await tablet.agentSend({ text, selection });
    } catch (failure) {
      item.remove();
      el('welcome').hidden = !!messages.childElementCount;
      if (!input.value) input.value = text;
      error(message(failure));
    } finally {
      sending = false;
      render();
    }
  }

  async function cancel() {
    setState({ state: 'stopping', provider });
    try {
      await tablet.agentCancel();
    } catch (failure) {
      if (state === 'stopping') setState({ state: 'running', provider });
      error(message(failure));
    }
  }

  async function approve(event, allow) {
    const request = currentRequest;
    // A double-click must not also answer the next queued request.
    if (event.detail > 1 || !request || request.pending || state !== 'running') return;
    request.pending = true;
    error();
    try {
      await tablet.agentApprove({ id: request.id, allow });
    } catch (failure) {
      request.pending = false;
      error(message(failure));
    }
  }

  tablet.onAgentEvent(event => {
    if (event.type === 'state') return setState(event);
    if (event.type === 'error') return error(message(event.text));
    if (event.type === 'approvalEnd') {
      approvals.delete(event.id);
      return render();
    }
    if (state !== 'running') return;
    if (event.type === 'approval') {
      approvals.set(event.id, { ...event, pending: false });
      return render();
    }
    const atBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 36;
    if (event.type === 'text') {
      if (!reply) reply = append('reply', '').appendChild(document.createTextNode(''));
      reply.appendData(event.text);
    } else if (event.type === 'tool') {
      const label = { running: '执行中', completed: '已完成', failed: '执行失败' }[event.status];
      const tool = /^framepilot[._](.+)$/.exec(event.text);
      const text = tool ? activityName(tool[1], event.text)
        : ['执行命令', '修改文件'].includes(event.text) ? t(event.text) : event.text;
      const last = messages.lastElementChild;
      const item = event.status !== 'running' && last?.dataset.status === 'running' && last.title === event.text
        ? last : append('tool', '');
      item.textContent = t(label) + ' · ' + text;
      item.title = event.text;
      item.dataset.status = event.status;
    }
    if (atBottom) history.scrollTop = history.scrollHeight;
  });

  el('open').onclick = el('back').onclick = toggle;
  el('refresh').onclick = detect;
  for (const id of Object.keys(names)) el(id).onclick = () => connect(id);
  el('disconnect').onclick = () => connect(null);
  el('new').onclick = () => connect(provider);
  el('settings').title = t('Agent 设置');
  el('settings').onclick = el('return').onclick = () => {
    settings = !settings;
    render();
    focusInput();
  };
  el('allow').onclick = event => approve(event, true);
  el('deny').onclick = event => approve(event, false);
  el('cancel').onclick = cancel;
  el('cancel').title = t('停止本轮对话和本轮发起的步骤。其他后台任务请在步骤面板停止。');
  el('send').onclick = send;
  el('example').onclick = () => {
    input.value = el('example').textContent;
    render();
    focusInput();
  };
  include.onchange = reference;
  userSelection.watch(() => {
    include.checked = true;
    reference();
  });
  input.placeholder = t('给 Agent 发消息…');
  input.addEventListener('input', () => {
    el('send').disabled = state !== 'ready' || sending || !input.value.trim();
  });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey) return;
    event.preventDefault();
    if (!event.repeat) void send();
  });
  reference();
  render();
})();
