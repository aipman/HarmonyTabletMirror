'use strict';

(() => {
  const el = id => document.getElementById('agent-' + id);
  const panel = el('panel');
  const input = el('input');
  const history = el('history');
  const include = el('include');
  const picker = el('provider');
  const modelPicker = el('model');
  let displayedModels;
  const names = { codex: 'Codex', opencode: 'OpenCode' };
  const states = {
    disconnected: '未接入', connecting: '正在接入…', ready: '已接入', running: '正在处理…', stopping: '正在停止…',
  };
  const sessions = new Map();
  const disconnecting = new Set();
  let active;
  let sequence = 0;
  let providers = [];
  let deviceOwner = null;
  let checking = false;
  let settings = true;
  let setupError = '';
  let currentRequest;

  const connected = id => providers.some(tool => tool.id === id && tool.connected);
  const busy = chat => chat.state !== 'ready' || chat.pending || chat.closing;
  const visible = chat => chat === active && !settings && !panel.hidden;
  const requestFor = chat => chat.state === 'running' && chat.approvals.values().next().value;
  const title = chat => chat.title || t('新对话 {number}', { number: chat.number });
  const stateOf = chat => chat.state === 'ready' && !connected(chat.provider) ? 'disconnected' : chat.state;
  const status = chat => requestFor(chat) ? t('等待批准') : t(states[stateOf(chat)]);
  const atBottom = () => history.scrollHeight - history.scrollTop - history.clientHeight < 36;

  function createSession(provider) {
    const chat = {
      id: crypto.randomUUID(), number: ++sequence, provider, state: 'ready', pending: false, closing: false,
      title: '', draft: '', include: true, scroll: null, unread: false, error: '',
      approvals: new Map(), models: new Map(), messages: document.createElement('div'),
    };
    sessions.set(chat.id, chat);
    const row = document.createElement('div');
    row.className = 'agent-session';
    row.dataset.id = chat.id;
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'agent-session-open';
    open.onclick = () => select(chat);
    const label = document.createElement('span');
    const detail = document.createElement('small');
    open.append(label, detail);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'agent-session-close';
    close.textContent = '×';
    close.onclick = () => closeSession(chat);
    row.append(open, close);
    el('list').prepend(row);
    chat.row = { row, open, label, detail, close };
    return chat;
  }

  function newChat() {
    const provider = connected(active?.provider) ? active.provider : providers.find(tool => tool.connected)?.id;
    select(createSession(provider));
  }

  function remember() {
    if (!active) return;
    active.draft = input.value;
    active.include = include.checked;
    if (visible(active)) active.scroll = atBottom() ? null : history.scrollTop;
  }

  function restore() {
    if (!visible(active)) return;
    history.scrollTop = active.scroll ?? history.scrollHeight;
    if (currentRequest) el('approval').scrollIntoView({ block: 'nearest' });
    else input.focus();
  }

  function select(chat) {
    if (chat.closing) return;
    remember();
    active = chat;
    settings = false;
    el('list').hidden = true;
    el('messages').replaceChildren(chat.messages);
    input.value = chat.draft;
    include.checked = chat.include;
    reference();
    void loadModels(chat);
    render();
    restore();
  }

  async function closeSession(chat) {
    if (chat.closing) return;
    const draft = chat === active ? input.value : chat.draft;
    if ((draft || chat.messages.childElementCount || busy(chat) || deviceOwner === chat.id) &&
        !window.confirm(t('关闭对话「{title}」？将删除此对话的消息和草稿，并停止相关任务。', { title: title(chat) }))) return;
    chat.closing = true;
    render();
    try {
      await tablet.agentClose(chat.id);
      sessions.delete(chat.id);
      chat.row.row.remove();
      if (active === chat) {
        if (sessions.size) select([...sessions.values()].at(-1));
        else {
          newChat();
          settings = !active.provider;
        }
      }
    } catch (failure) {
      chat.closing = false;
      fail(chat, failure);
    }
    render();
  }

  function renderSessions() {
    el('count').textContent = t('会话 ({count})', { count: sessions.size });
    el('sessions').setAttribute('aria-expanded', String(!el('list').hidden));
    let alert;
    let priority = 0;
    for (const chat of sessions.values()) {
      const { open, label, detail, close } = chat.row;
      const failed = chat.error || chat.toolFailed;
      const attention = requestFor(chat) || failed;
      label.textContent = open.title = title(chat);
      open.disabled = close.disabled = !!chat.closing;
      open.setAttribute('aria-current', String(chat === active));
      open.dataset.state = attention ? 'attention' : chat.state;
      close.title = t('关闭对话「{title}」', { title: title(chat) });
      close.setAttribute('aria-label', close.title);
      const labels = [names[chat.provider], status(chat)];
      if (failed) labels.push(t('出错'));
      if (chat.unread) labels.push(t('未读'));
      if (chat.draft) labels.push(t('草稿'));
      if (deviceOwner === chat.id) labels.push(t('占用设备'));
      detail.textContent = labels.filter(Boolean).join(' · ');

      if (visible(chat)) continue;
      const level = requestFor(chat) ? 4 : chat.unread && failed ? 3 : chat.unread ? 2 : busy(chat) ? 1 : 0;
      if (level > priority) {
        priority = level;
        alert = chat;
      }
    }
    const notice = el('alert');
    notice.hidden = !alert;
    const text = !alert ? '' : priority === 3 ? t('出错') : priority === 2 ? t('未读') : status(alert);
    el('badge').textContent = panel.hidden ? text : '';
    if (alert) {
      notice.dataset.state = priority >= 3 ? 'attention' : alert.state;
      notice.title = notice.textContent = [text, names[alert.provider], title(alert)].filter(Boolean).join(' · ');
      notice.onclick = () => select(alert);
    }
    const owner = sessions.get(deviceOwner);
    el('device').hidden = !owner;
    if (owner) el('device').title = el('device').textContent = owner === active
      ? t('本对话正在使用设备') : t('仍可提问，设备正由「{title}」使用', { title: title(owner) });
  }

  async function loadModels(chat, refresh = false) {
    const { provider } = chat;
    if (chat.state !== 'ready' || chat.closing || !connected(provider)) return;
    const previous = chat.models.get(provider);
    if (previous && !refresh) return;
    const pending = { ...previous, loading: true, error: '' };
    chat.models.set(provider, pending);
    if (chat === active) renderModels();
    try {
      const { current, models } = await tablet.agentModels({ sessionId: chat.id, provider });
      if (chat.models.get(provider) !== pending) return;
      const choice = pending.choice;
      const missing = !!choice && !models.some(item => item.id === choice);
      chat.models.set(provider, { current, models, choice, missing });
    } catch (failure) {
      if (chat.models.get(provider) !== pending) return;
      chat.models.set(provider, { ...previous, loading: false, error: message(failure) });
    }
    if (chat === active && chat.provider === provider) render();
  }

  function renderModels() {
    const list = active.models.get(active.provider);
    const { current, choice, models = [], loading, error, missing } = list || {};
    if (displayedModels !== list || !modelPicker.childElementCount) {
      displayedModels = list;
      const titles = new Set();
      const duplicates = new Set();
      for (const { name } of models) {
        if (titles.has(name)) duplicates.add(name);
        titles.add(name);
      }
      const options = models.map(({ id, name }) => {
        const option = document.createElement('option');
        option.value = id;
        option.textContent = duplicates.has(name) && id !== name ? name + ' · ' + id : name;
        return option;
      });
      if (!models.some(item => item.id === current)) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = current || t(loading && !models.length ? '加载模型中…' : '默认模型');
        options.unshift(option);
      }
      if (missing) {
        const unavailable = document.createElement('option');
        unavailable.value = choice;
        unavailable.disabled = true;
        unavailable.textContent = t('模型不可用，请重新选择');
        options.unshift(unavailable);
      }
      modelPicker.replaceChildren(...options);
    }
    const selected = models.find(item => item.id === (choice || current));
    modelPicker.value = choice || selected?.id || '';
    modelPicker.title = selected && selected.name !== selected.id ? selected.name + ' · ' + selected.id
      : choice || current || t('默认模型');
    modelPicker.disabled = busy(active) || !!loading || (!missing && !models.length);
    const retry = el('model-retry');
    retry.hidden = !list || !!loading || busy(active) || (!error && !!models.length);
    retry.title = error || t('未获取到模型列表，可使用默认模型发送');
    el('shortcut').hidden = !retry.hidden;
  }

  function renderProviders() {
    const available = providers.filter(tool => tool.connected);
    for (const id of Object.keys(names)) {
      const tool = providers.find(item => item.id === id);
      const connecting = [...sessions.values()].some(chat => chat.provider === id && chat.state === 'connecting');
      el(id).disabled = checking || connected(id) || connecting || !tool?.installed || disconnecting.has(id);
      el(id).title = tool?.path || '';
      el(id + '-label').textContent = connected(id) ? names[id] : t('一键接入 ' + names[id]);
      el(id + '-status').textContent = checking ? t('正在检测…') : connected(id) ? t('已接入')
        : connecting ? t('正在接入…') : tool?.installed ? t('已检测到') : t('未检测到');
      el(id + '-disconnect').hidden = !connected(id);
      el(id + '-disconnect').disabled = disconnecting.has(id);
    }
    const selected = connected(active.provider) ? active.provider : '';
    const choices = available.map(tool => tool.id);
    if (!selected) choices.unshift('');
    const key = choices.join(',') + (selected ? '' : ':' + (active.provider || '') + ':' + stateOf(active));
    if (picker.dataset.choices !== key) {
      picker.dataset.choices = key;
      picker.replaceChildren(...choices.map(id => {
        const option = document.createElement('option');
        option.value = id;
        option.disabled = !id;
        option.textContent = names[id] || (active.provider ? names[active.provider] + ' · ' + status(active) : t('选择 Agent'));
        return option;
      }));
    }
    picker.value = selected;
    picker.disabled = busy(active) || !available.length;
    renderModels();
    el('context').hidden = busy(active) || !selected || !active.hasHistory || active.lastProvider === selected;
  }

  function render() {
    if (visible(active)) {
      active.unread = false;
      active.toolFailed = false;
    }
    const request = requestFor(active);
    const hasChats = sessions.size > 1 || active.messages.childElementCount || active.draft || busy(active) ||
      providers.some(tool => tool.connected);
    el('title').textContent = el('title').title = settings ? t('Agent 设置') : title(active);
    el('state').dataset.state = stateOf(active);
    el('state').title = el('state').textContent = checking && settings ? t('正在检测…') : status(active);
    el('setup').hidden = !settings;
    el('chat').hidden = settings;
    el('settings').hidden = el('sessions').hidden = !hasChats && settings;
    el('new').hidden = !providers.some(tool => tool.connected);
    el('settings').setAttribute('aria-expanded', String(settings));
    el('refresh').disabled = checking;
    el('return').hidden = !hasChats;
    el('error').textContent = settings ? setupError : active.error;
    el('error').hidden = !el('error').textContent;
    el('welcome').hidden = !!active.messages.childElementCount;
    renderSessions();
    renderProviders();
    el('approval').hidden = !request;
    if (request) {
      if (request !== currentRequest) {
        el('request').textContent = t(request.title);
        el('detail').textContent = request.detail;
        el('detail').scrollTop = 0;
        if (visible(active)) el('approval').scrollIntoView({ block: 'nearest' });
      }
      el('allow').disabled = el('deny').disabled = request.pending || !!active.closing;
    }
    currentRequest = request;
    input.disabled = !!active.closing;
    el('cancel').hidden = !busy(active);
    el('send').hidden = busy(active);
    el('cancel').disabled = active.closing || !['connecting', 'running'].includes(active.state);
    el('send').disabled = !canSend();
  }

  function fail(chat, failure) {
    chat.error = message(failure);
    chat.unread = !visible(chat);
    render();
  }

  function append(chat, type, text) {
    chat.reply?.finish();
    const item = document.createElement('div');
    item.className = 'agent-' + type;
    item.textContent = text;
    chat.messages.append(item);
    chat.reply = null;
    return item;
  }

  function setState(chat, state) {
    if (state === 'ready') {
      chat.reply?.finish();
      chat.reply = null;
      chat.approvals.clear();
      if (chat.state === 'running' && !chat.error) {
        chat.hasHistory = true;
        chat.lastProvider = chat.provider;
      }
      if (chat.state === 'stopping' && !chat.pending && !chat.error) {
        append(chat, 'tool', t('已停止本轮对话，已发出的设备操作无法撤回。'));
        if (visible(chat)) history.scrollTop = history.scrollHeight;
      }
    }
    chat.state = state;
    if (state === 'ready') void loadModels(chat, true);
    render();
  }

  async function detect() {
    if (checking) return;
    checking = true;
    setupError = '';
    render();
    const previous = providers;
    const owner = deviceOwner;
    try {
      const status = await tablet.agentStatus();
      if (previous === providers) providers = status.providers;
      if (owner === deviceOwner) deviceOwner = status.deviceOwner;
    } catch (failure) {
      setupError = message(failure);
    } finally {
      checking = false;
      render();
    }
  }

  function toggle() {
    remember();
    panel.hidden = !panel.hidden;
    el('open').setAttribute('aria-expanded', String(!panel.hidden));
    el('splitter').hidden = panel.hidden;
    render();
    if (panel.hidden) {
      el('open').focus();
      return;
    }
    panel.scrollIntoView({ block: 'nearest' });
    reference();
    if (settings && !providers.length && !setupError) void detect();
    restore();
  }

  async function connect(provider) {
    if (el(provider).disabled) return;
    const chat = busy(active) ? createSession(provider) : active;
    const previous = chat.provider;
    chat.provider = provider;
    chat.pending = true;
    chat.cancelled = false;
    chat.state = 'connecting';
    chat.error = setupError = '';
    select(chat);
    try {
      await tablet.agentConnect({ sessionId: chat.id, provider });
    } catch (failure) {
      chat.provider = previous;
      chat.state = 'ready';
      if (active === chat && !providers.some(tool => tool.connected)) {
        settings = true;
        if (!chat.cancelled) setupError = message(failure);
      } else if (!chat.cancelled) fail(chat, failure);
    } finally {
      chat.pending = false;
      render();
    }
  }

  async function disconnect(provider) {
    if (disconnecting.has(provider)) return;
    disconnecting.add(provider);
    setupError = '';
    render();
    try {
      await tablet.agentDisconnect(provider);
    } catch (failure) {
      setupError = message(failure);
    } finally {
      disconnecting.delete(provider);
      render();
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

  function canSend() {
    return !busy(active) && connected(active.provider) && !active.models.get(active.provider)?.missing &&
      !disconnecting.has(active.provider) && !!input.value.trim();
  }

  async function send() {
    if (!canSend()) return;
    const chat = active;
    const { provider, lastProvider, hasHistory } = chat;
    const modelId = chat.models.get(provider)?.choice;
    const draft = input.value;
    const text = draft.trim();
    const selection = include.checked ? userSelection.current() : null;
    const item = append(chat, 'user', text);
    const label = document.createElement('small');
    label.textContent = t('发送给 {agent}', { agent: names[provider] });
    if (modelId) label.textContent += ' · ' + modelId;
    if (selection) {
      reference();
      const referenceLabel = el('reference-label').textContent;
      if (referenceLabel) label.textContent += ' · ' + referenceLabel;
    }
    item.prepend(label);
    chat.title ||= text.split(/\r?\n/, 1)[0].slice(0, 80);
    chat.draft = input.value = '';
    chat.error = '';
    chat.toolFailed = false;
    chat.cancelled = false;
    chat.pending = true;
    setState(chat, 'running');
    chat.scroll = null;
    history.scrollTop = history.scrollHeight;
    input.focus();
    try {
      await tablet.agentSend({ sessionId: chat.id, provider, text, selection, ...(modelId && { modelId }) });
    } catch (failure) {
      item.remove();
      if (!chat.messages.childElementCount) chat.title = '';
      chat.lastProvider = lastProvider;
      chat.hasHistory = hasHistory;
      chat.state = 'ready';
      if (!chat.draft) chat.draft = draft;
      if (chat === active && !input.value) input.value = chat.draft;
      if (!chat.cancelled) fail(chat, failure);
    } finally {
      chat.pending = false;
      render();
    }
  }

  async function cancel() {
    const chat = active;
    if (el('cancel').disabled) return;
    const previous = chat.state;
    chat.cancelled = true;
    setState(chat, 'stopping');
    try {
      await tablet.agentCancel(chat.id);
    } catch (failure) {
      if (chat.state === 'stopping') chat.state = previous;
      chat.cancelled = false;
      fail(chat, failure);
    }
  }

  async function approve(event, allow) {
    const chat = active;
    const request = currentRequest;
    // A double-click must not also answer the next queued request.
    if (event.detail > 1 || !request || request.pending || chat.closing || chat.state !== 'running') return;
    request.pending = true;
    chat.error = '';
    render();
    try {
      await tablet.agentApprove({ sessionId: chat.id, id: request.id, allow });
    } catch (failure) {
      request.pending = false;
      fail(chat, failure);
    }
  }

  tablet.onAgentEvent(event => {
    if (event.type === 'providers') {
      providers = event.providers;
      for (const chat of sessions.values()) {
        for (const provider of chat.models.keys()) if (!connected(provider)) chat.models.delete(provider);
        if (!connected(chat.lastProvider)) chat.lastProvider = null;
      }
      void loadModels(active);
      return render();
    }
    if (event.type === 'device') {
      deviceOwner = event.owner;
      return render();
    }
    const chat = sessions.get(event.sessionId);
    if (!chat || event.provider !== chat.provider) return;
    if (event.type === 'state') return setState(chat, event.state);
    if (event.type === 'error') return fail(chat, event.text);
    if (event.type === 'approvalEnd') {
      chat.approvals.delete(event.id);
      return render();
    }
    if (chat.state !== 'running') return;
    if (event.type === 'approval') {
      chat.approvals.set(event.id, { ...event, pending: false });
      return render();
    }
    const scroll = visible(chat) && atBottom();
    if (event.type === 'text') {
      if (!chat.reply) {
        const item = append(chat, 'reply', '');
        const label = document.createElement('small');
        label.textContent = names[chat.provider];
        item.append(label);
        chat.reply = agentMarkdown(item, history, () => visible(chat) && atBottom());
      }
      chat.reply.appendData(event.text);
    } else if (event.type === 'tool') {
      const label = { running: '执行中', completed: '已完成', failed: '执行失败' }[event.status];
      const tool = /^vibe_testing[._](.+)$/.exec(event.text);
      const text = tool ? activityName(tool[1], event.text)
        : ['执行命令', '修改文件'].includes(event.text) ? t(event.text) : event.text;
      const last = chat.messages.lastElementChild;
      const item = event.status !== 'running' && last?.dataset.status === 'running' && last.title === event.text
        ? last : append(chat, 'tool', '');
      item.textContent = t(label) + ' · ' + text;
      item.title = event.text;
      item.dataset.status = event.status;
      if (event.status === 'failed' && !visible(chat)) chat.toolFailed = true;
    }
    if (!visible(chat) && (!chat.unread || event.status === 'failed')) {
      chat.unread = true;
      renderSessions();
    }
    if (scroll) history.scrollTop = history.scrollHeight;
  });

  el('open').onclick = el('back').onclick = toggle;
  el('refresh').onclick = detect;
  for (const id of Object.keys(names)) {
    el(id).onclick = () => connect(id);
    el(id + '-disconnect').onclick = () => disconnect(id);
  }
  el('new').onclick = newChat;
  el('sessions').onclick = () => {
    el('list').hidden = !el('list').hidden;
    renderSessions();
  };
  el('settings').title = t('Agent 设置');
  el('settings').onclick = el('return').onclick = () => {
    remember();
    settings = !settings;
    el('list').hidden = true;
    render();
    restore();
  };
  picker.onchange = () => {
    if (!busy(active) && connected(picker.value)) active.provider = picker.value;
    void loadModels(active);
    render();
  };
  modelPicker.onchange = () => {
    const list = active.models.get(active.provider);
    if (modelPicker.disabled || !list) return;
    active.models.set(active.provider, { ...list, choice: modelPicker.value || undefined, missing: false });
    render();
  };
  el('model-retry').onclick = () => loadModels(active, true);
  el('allow').onclick = event => approve(event, true);
  el('deny').onclick = event => approve(event, false);
  el('cancel').onclick = cancel;
  el('cancel').title = t('停止本轮对话和本轮发起的步骤。其他后台任务请在步骤面板停止。');
  el('send').onclick = send;
  el('example').onclick = () => {
    active.draft = input.value = el('example').textContent;
    render();
    input.focus();
  };
  include.onchange = () => {
    active.include = include.checked;
    reference();
  };
  userSelection.watch(() => {
    include.checked = active.include = true;
    reference();
  });
  input.placeholder = t('给 Agent 发消息…');
  input.addEventListener('input', () => {
    active.draft = input.value;
    el('send').disabled = !canSend();
  });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey) return;
    event.preventDefault();
    if (!event.repeat) void send();
  });

  active = createSession();
  el('messages').append(active.messages);
  render();
  // Keep the latest reply visible when a notice or a narrower panel reduces the viewport.
  history.addEventListener('scroll', () => {
    if (visible(active)) active.scroll = atBottom() ? null : history.scrollTop;
  });
  new ResizeObserver(() => {
    if (visible(active) && active.scroll === null) history.scrollTop = history.scrollHeight;
  }).observe(history);
})();
