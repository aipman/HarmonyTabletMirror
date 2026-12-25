'use strict';

(() => {
  const el = id => document.getElementById('agent-' + id);
  const panel = el('panel');
  const input = el('input');
  const history = el('history');
  const include = el('include');
  const picker = el('provider');
  const accessPicker = el('access');
  const modelPicker = el('model');
  const effortPicker = el('effort');
  const levels = new Map([
    ['default', '默认'], ['none', '无'], ['minimal', '极低'], ['low', '低'], ['medium', '中'],
    ['high', '高'], ['xhigh', '极高'], ['max', '最高'],
  ]);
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
  const editor = createAgentInput(input, {
    send, enqueue,
    stop() {
      if (el('cancel').hidden || el('cancel').disabled) return false;
      void cancel();
      return true;
    },
    changed(draft) {
      active.draft = draft;
      updateButtons();
    },
  });

  const connected = id => providers.some(tool => tool.id === id && tool.connected);
  const busy = chat => chat.state !== 'ready' || chat.pending || chat.steering || !!chat.accessRequest || chat.closing;
  const accessMode = chat => chat.fullAccess.has(chat.provider) ? 'full' : 'default';
  const sameAccess = (chat, entry) => accessMode(chat) === (entry.payload.accessMode || 'default');
  const visible = chat => chat === active && !settings && !panel.hidden;
  const requestFor = chat => chat.state === 'running' && chat.approvals.values().next().value;
  const title = chat => chat.title || t('新对话 {number}', { number: chat.number });
  const stateOf = chat => chat.state === 'ready' && !connected(chat.provider) ? 'disconnected' : chat.state;
  const status = chat => requestFor(chat) ? t('等待批准') : t(states[stateOf(chat)]);
  const atBottom = () => history.scrollHeight - history.scrollTop - history.clientHeight < 36;

  function createSession(provider) {
    const chat = {
      id: crypto.randomUUID(), number: ++sequence, provider, state: 'ready', pending: false, closing: false,
      title: '', draft: '', include: true, scroll: null, unread: false, error: '', queue: [],
      fullAccess: new Set(), approvals: new Map(), models: new Map(), messages: document.createElement('div'),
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
    active.draft = editor.snapshot();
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
    chat.draft = editor.restore(chat.draft);
    include.checked = chat.include;
    reference();
    void loadModels(chat);
    render();
    restore();
  }

  async function closeSession(chat) {
    if (chat.closing) return;
    const draft = chat === active ? input.value : chat.draft;
    if ((draft || chat.messages.childElementCount || chat.queue.length || busy(chat) || deviceOwner === chat.id) &&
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
      open.dataset.access = accessMode(chat);
      close.title = t('关闭对话「{title}」', { title: title(chat) });
      close.setAttribute('aria-label', close.title);
      const labels = [names[chat.provider], status(chat)];
      if (accessMode(chat) === 'full') labels.push(t('完全访问'));
      if (failed) labels.push(t('出错'));
      if (chat.unread) labels.push(t('未读'));
      if (chat.draft) labels.push(t('草稿'));
      if (chat.queue.length) labels.push(t('排队 {count}', { count: chat.queue.length }));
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

  async function loadModels(chat, refresh = false, modelId) {
    const { provider } = chat;
    if (chat.state !== 'ready' || chat.closing || !connected(provider)) return;
    const previous = chat.models.get(provider);
    if (previous?.preparing || (previous && !refresh)) return;
    const choice = modelId || previous?.choice;
    const effortChoices = previous?.effortChoices || new Map();
    const pending = { ...previous, choice, loading: true, preparing: !!modelId, error: '' };
    chat.models.set(provider, pending);
    if (chat === active) render();
    try {
      const result = await tablet.agentModels({ sessionId: chat.id, provider, ...(modelId && { modelId }) });
      if (chat.models.get(provider) !== pending) return;
      if (modelId && result.current !== modelId) throw new Error(t('模型不可用，请重新选择'));
      const missing = !!choice && !result.models.some(item => item.id === choice);
      chat.models.set(provider, { ...result, choice, missing, effortChoices });
    } catch (failure) {
      if (chat.models.get(provider) !== pending) return;
      chat.models.set(provider, {
        ...previous, choice, effortChoices, loading: false, error: message(failure), prepareFailed: !!modelId,
      });
    }
    if (chat === active && chat.provider === provider) render();
  }

  function reasoning(list) {
    const id = list?.choice || list?.current;
    const model = list?.models?.find(item => item.id === id);
    const efforts = model?.efforts || [];
    const choice = list?.effortChoices?.get(id);
    const selected = efforts.find(item => item.id === choice);
    return { model, efforts, choice, selected, missing: !!choice && !selected };
  }

  function effortName(item) {
    if (item.id === 'ultra' && item.description?.includes('automatic task delegation')) return t('Ultra · 自动委派');
    if (item.id === 'ultra') return 'Ultra';
    if (item.id === 'persistent') return 'Persistent';
    return levels.has(item.id) ? t(levels.get(item.id)) : item.name;
  }

  function renderEfforts(list) {
    const { model, efforts, choice, missing } = reasoning(list);
    const options = [];
    function add(id, text, disabled = false, description = '') {
      const option = document.createElement('option');
      option.value = id;
      option.textContent = text;
      option.title = description;
      option.disabled = disabled;
      options.push(option);
    }
    let value = choice || '';
    if (list?.preparing || list?.prepareFailed || (!missing && !efforts.length)) {
      const empty = !model && list?.models?.length ? '先选模型' : '未提供';
      add('', t(list?.loading ? '读取中…' : list?.prepareFailed ? '请重新选择' : empty));
      value = '';
    } else {
      if (missing) add(choice, t('请重新选择'), true);
      if (list.dynamicEfforts && efforts.length) {
        // ACP offers "default" as a real option alongside provider-specific variants.
        if (!choice) value = efforts.find(item => item.id === list.currentEffort)?.id || '';
        if (!value) add('', t('默认'), true);
      } else {
        const initial = efforts.find(item => item.id === list.initialEffort) ||
          (list.current && efforts.find(item => item.id === model?.defaultEffort));
        add('', initial ? t('默认') + ' · ' + effortName(initial) : t('默认'));
      }
      for (const item of efforts) add(item.id, effortName(item), false, item.description);
    }
    effortPicker.replaceChildren(...options);
    effortPicker.value = value;
    const selected = options.find(option => option.value === value);
    if (missing) effortPicker.title = t('当前模型不支持该推理强度，请重新选择');
    else if (!efforts.length && model && !list?.loading) effortPicker.title = t('此模型未提供可调节的推理强度');
    else effortPicker.title = [t('推理强度 · {level}', { level: selected.textContent }), selected.title].filter(Boolean).join('\n');
  }

  // Keep the native picker and measure the selected option at the actual panel width.
  const modelBox = el('model-box');
  const modelText = el('model-text');
  const modelWindow = el('model-window');
  const marquee = new ResizeObserver(() => {
    const overflow = modelText.offsetWidth - modelWindow.clientWidth;
    if (overflow <= 0 || !modelWindow.clientWidth) {
      delete modelBox.dataset.overflow;
      return;
    }
    modelBox.style.setProperty('--model-shift', -overflow + 'px');
    modelBox.style.setProperty('--model-duration', Math.max(3, overflow / 22) + 's');
    modelBox.dataset.overflow = 'true';
  });
  marquee.observe(modelText);
  marquee.observe(modelWindow);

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
      renderEfforts(list);
    }
    const selected = models.find(item => item.id === (choice || current));
    modelPicker.value = choice || selected?.id || '';
    const name = modelPicker.selectedOptions?.[0]?.textContent || '';
    if (modelText.textContent !== name) modelText.textContent = name;
    modelPicker.title = selected && selected.name !== selected.id ? selected.name + ' · ' + selected.id
      : choice || current || t('默认模型');
    modelPicker.disabled = busy(active) || !!loading || (!missing && !models.length);
    const effort = reasoning(list);
    effortPicker.disabled = busy(active) || !!loading || !!list?.prepareFailed ||
      (!effort.missing && !effort.efforts.length);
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
    picker.disabled = busy(active) || !!active.models.get(active.provider)?.preparing || !available.length;
    accessPicker.value = el('composer').dataset.access = accessMode(active);
    accessPicker.disabled = picker.disabled || !selected || disconnecting.has(selected) || !!active.queue.length;
    accessPicker.title = selected ? t('仅对本对话中的 {agent} 生效。切换授权模式前请先结束任务并清空队列。',
      { agent: names[selected] }) : t('授权模式');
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
    const list = active.models.get(active.provider);
    el('error').textContent = settings ? setupError : active.error || (list?.prepareFailed ? list.error : '');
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
    input.inert = !!active.closing;
    const running = active.state === 'running';
    input.dataset.placeholder = t(running ? '给当前任务补充指令…' : '给 Agent 发消息…');
    el('cancel').hidden = !busy(active) || !!active.accessRequest;
    el('send').hidden = busy(active) && !running && !active.accessRequest;
    el('send').textContent = t(running ? '引导' : '发送');
    el('send').title = t(running ? '向正在执行的任务补充指令' : '发送');
    el('enqueue').hidden = !running;
    el('enqueue').title = t('当前任务完成后自动发送');
    el('shortcut').textContent = t(running ? 'Enter 引导 · Tab 排队 · Esc 停止' : 'Enter 发送 · Shift+Enter 换行');
    el('cancel').disabled = active.closing || !['connecting', 'running'].includes(active.state);
    updateButtons();
    renderLive();
    renderQueue();
  }

  function renderLive() {
    const live = el('live');
    let text = '';
    if (active.state === 'running') {
      if (requestFor(active)) text = t('等待批准');
      else if (active.steering) text = t('正在引导…');
      else if (active.responding) text = t('正在回复…');
      else text = active.trace?.status() || t('正在思考…');
    } else if (active.state !== 'ready') text = status(active);
    if (text && accessMode(active) === 'full') text = t('完全访问') + ' · ' + text;
    live.hidden = !text;
    if (live.textContent !== text) live.title = live.textContent = text;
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
    chat.responding = false;
    return item;
  }

  function setState(chat, state, turnId) {
    chat.turnId = turnId;
    if (state === 'ready') {
      chat.trace?.finish(chat.cancelled ? 'stopped' : chat.turnFailed ? 'failed' : 'done');
      chat.trace = null;
      chat.reply?.finish();
      chat.reply = null;
      chat.replyNode = null;
      chat.responding = false;
      chat.approvals.clear();
      if (chat.cancelled || chat.turnFailed) chat.paused = true;
      if (chat.state === 'running' && !chat.turnFailed && !chat.cancelled) {
        chat.hasHistory = true;
        chat.lastProvider = chat.provider;
      }
      if (chat.state === 'stopping' && !chat.pending && !chat.error) {
        append(chat, 'tool', t('已停止本轮对话，已发出的设备操作无法撤回。'));
        if (visible(chat)) history.scrollTop = history.scrollHeight;
      }
    }
    chat.state = state;
    if (state === 'ready' && drainQueue(chat)) return;
    if (state === 'ready') void loadModels(chat, true);
    render();
  }

  function updateProviders(next) {
    providers = next;
    for (const chat of sessions.values()) {
      for (const provider of chat.models.keys()) if (!connected(provider)) chat.models.delete(provider);
      for (const provider of chat.fullAccess) if (!connected(provider)) chat.fullAccess.delete(provider);
      if (chat.accessRequest && !connected(chat.accessRequest.provider)) chat.accessRequest = null;
      if (!connected(chat.lastProvider)) chat.lastProvider = null;
    }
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
      if (previous === providers) updateProviders(status.providers);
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

  function reference(added) {
    const entries = userSelection.entries();
    editor.sync(entries, visible(active) && include.checked ? added : undefined);
    for (const chat of sessions.values()) if (chat !== active) chat.draft = editor.prune(chat.draft);
    el('reference').hidden = !entries.length;
    el('reference-label').textContent = t('引用 {count} 项', { count: entries.length });
    el('unsaved').hidden = !include.checked || !entries.some(item => item.target.dirty);
    const list = el('reference-items');
    const appended = entries.length > list.childElementCount;
    const scrollTop = list.scrollTop;
    list.replaceChildren(...entries.map(entry => {
      const { target, name } = entry;
      const item = document.createElement('span');
      item.className = 'agent-reference-item';
      const label = document.createElement('button');
      label.type = 'button';
      label.className = 'agent-reference-insert';
      label.disabled = !include.checked;
      label.textContent = name;
      editor.bind(label, entry);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'agent-reference-remove';
      remove.textContent = '×';
      remove.title = t('取消引用 {name}', { name });
      remove.setAttribute('aria-label', remove.title);
      remove.onclick = () => userSelection.remove(target);
      item.append(label, remove);
      return item;
    }));
    list.scrollTop = appended ? list.scrollHeight : scrollTop;
  }

  function updateButtons() {
    const text = editor.text(editor.snapshot(), include.checked).trim();
    el('limit').hidden = text.length <= 16000;
    const list = active.models.get(active.provider);
    const valid = connected(active.provider) && !active.closing && !disconnecting.has(active.provider) &&
      !!text && el('limit').hidden;
    const running = active.state === 'running';
    el('enqueue').disabled = !valid || !running;
    el('send').disabled = !valid || (running
      ? !active.turnId || active.pending || active.steering
      : busy(active) || list?.missing || list?.preparing || list?.prepareFailed || reasoning(list).missing);
  }

  function captureMessage() {
    const { id: sessionId, provider } = active;
    const draft = editor.snapshot();
    const text = editor.text(draft, include.checked).trim();
    const references = include.checked ? userSelection.entries() : [];
    const selection = references.length > 1 ? references.map(item => item.target) : references[0]?.target ?? null;
    const payload = { sessionId, provider, text, selection };
    if (selection) payload.selectionLabels = references.map(item => item.name);
    active.draft = input.value = '';
    input.focus();
    return { draft, payload, fullAccess: accessMode(active) === 'full' };
  }

  function captureTurn() {
    const entry = captureMessage();
    const list = active.models.get(active.provider);
    const { model, choice: effort, selected } = reasoning(list);
    const modelId = list?.choice || (effort ? model?.id : undefined);
    if (entry.fullAccess) entry.payload.accessMode = 'full';
    if (modelId) entry.payload.modelId = modelId;
    if (effort) entry.payload.effort = effort;
    if (selected) entry.effortLabel = effortName(selected);
    return entry;
  }

  function describe(entry, action) {
    const { provider, modelId, selectionLabels: labels } = entry.payload;
    const parts = [action || t('发送给 {agent}', { agent: names[provider] })];
    if (entry.fullAccess) parts.push(t('完全访问'));
    if (modelId) parts.push(modelId);
    if (entry.effortLabel) parts.push(t('推理强度 · {level}', { level: entry.effortLabel }));
    if (labels) parts.push(labels.length <= 3 ? labels.join(' · ') : t('引用 {count} 项', { count: labels.length }));
    return parts.join(' · ');
  }

  function showMessage(chat, entry, action) {
    const item = append(chat, 'user', entry.payload.text);
    const label = document.createElement('small');
    label.textContent = describe(entry, action);
    label.title = (entry.payload.selectionLabels || []).join('\n');
    item.prepend(label);
    chat.error = '';
    chat.scroll = null;
    if (visible(chat)) history.scrollTop = history.scrollHeight;
    return { item, label };
  }

  function restoreDraft(chat, draft) {
    if (chat.draft || (chat === active && input.value)) return false;
    chat.draft = editor.prune(draft);
    if (chat === active) chat.draft = editor.restore(chat.draft);
    return true;
  }

  function enqueue() {
    updateButtons();
    if (el('enqueue').disabled) return false;
    active.queue.push(structuredClone(captureTurn()));
    render();
    el('queue').scrollTop = el('queue').scrollHeight;
    return true;
  }

  function renderQueue() {
    const chat = active;
    const list = el('queue');
    list.hidden = !chat.queue.length;
    list.replaceChildren(...chat.queue.map((entry, index) => {
      const row = document.createElement('div');
      const text = document.createElement('span');
      text.textContent = t('排队 {count}', { count: index + 1 }) + ' · ' + entry.payload.text;
      const changed = chat.provider === entry.payload.provider && !sameAccess(chat, entry);
      if (changed) text.textContent = t('授权模式已变化，请移除排队消息后重新发送。');
      text.title = (changed ? text.textContent + '\n' : '') + describe(entry) + '\n' + entry.payload.text;
      row.append(text);
      if (!index && !busy(chat)) {
        const resume = document.createElement('button');
        resume.type = 'button';
        resume.textContent = t('继续队列');
        resume.disabled = changed || !connected(chat.provider) || chat.provider !== entry.payload.provider ||
          disconnecting.has(chat.provider) || !!chat.models.get(chat.provider)?.preparing;
        resume.onclick = () => {
          chat.paused = false;
          drainQueue(chat);
        };
        row.append(resume);
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = t('移出队列');
      remove.setAttribute('aria-label', remove.title);
      remove.onclick = () => {
        chat.queue.splice(index, 1);
        if (!chat.queue.length) chat.paused = false;
        render();
      };
      row.append(remove);
      return row;
    }));
  }

  // Only advance a successfully completed turn. Never use another tab's draft or current selection.
  function drainQueue(chat) {
    if (!chat.queue.length || busy(chat) || chat.paused || !connected(chat.provider) ||
        disconnecting.has(chat.provider) || chat.provider !== chat.queue[0].payload.provider ||
        !sameAccess(chat, chat.queue[0])) return false;
    void startMessage(chat, chat.queue.shift(), true);
    return true;
  }

  function send() {
    updateButtons();
    if (el('send').disabled) return;
    if (active.state === 'running') return steer(active, captureMessage());
    return startMessage(active, captureTurn());
  }

  async function steer(chat, entry) {
    const { item, label } = showMessage(chat, entry, t('正在引导…'));
    chat.steering = true;
    render();
    try {
      const receipt = await tablet.agentSteer({ ...entry.payload, turnId: chat.turnId });
      label.textContent = describe(entry, t(receipt.delivery === 'steered' ? '已引导' : '已提交引导'));
    } catch (failure) {
      if (restoreDraft(chat, entry.draft)) item.remove();
      else label.textContent = t('引导未送达');
      chat.paused = !!chat.queue.length;
      if (!chat.cancelled) fail(chat, failure);
    } finally {
      chat.steering = false;
      if (!drainQueue(chat)) render();
    }
  }

  async function startMessage(chat, entry, queued = false) {
    const { lastProvider, hasHistory } = chat;
    const { item } = showMessage(chat, entry);
    chat.title ||= entry.payload.text.split(/\r?\n/, 1)[0].slice(0, 80);
    if (!chat.queue.length) chat.paused = false;
    chat.toolFailed = chat.turnFailed = chat.cancelled = false;
    chat.pending = true;
    chat.trace = createAgentTrace(chat.messages);
    setState(chat, 'running');
    try {
      await tablet.agentSend(entry.payload);
    } catch (failure) {
      item.remove();
      if (!chat.messages.childElementCount) chat.title = '';
      chat.lastProvider = lastProvider;
      chat.hasHistory = hasHistory;
      chat.trace?.finish('failed');
      chat.trace = null;
      chat.state = 'ready';
      chat.paused = true;
      if (queued) chat.queue.unshift(entry);
      else restoreDraft(chat, entry.draft);
      if (!chat.cancelled) fail(chat, failure);
    } finally {
      chat.pending = false;
      if (!drainQueue(chat)) render();
    }
  }

  async function cancel() {
    const chat = active;
    if (el('cancel').disabled) return;
    const previous = chat.state;
    const turnId = chat.turnId;
    chat.cancelled = true;
    setState(chat, 'stopping');
    try {
      await tablet.agentCancel(chat.id);
    } catch (failure) {
      if (chat.state === 'stopping') setState(chat, previous, turnId);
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
      updateProviders(event.providers);
      void loadModels(active);
      return render();
    }
    if (event.type === 'device') {
      deviceOwner = event.owner;
      return render();
    }
    const chat = sessions.get(event.sessionId);
    if (event.type === 'access' && event.mode === 'default' && chat) {
      chat.fullAccess.delete(event.provider);
      if (chat.accessRequest?.provider === event.provider) chat.accessRequest = null;
      return render();
    }
    if (!chat || event.provider !== chat.provider) return;
    if (event.type === 'state') return setState(chat, event.state, event.turnId);
    if (event.type === 'error') {
      chat.turnFailed = true;
      return fail(chat, event.text);
    }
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
        chat.replyNode = item;
        chat.reply = agentMarkdown(item, history, () => visible(chat) && atBottom());
      }
      chat.responding = true;
      chat.reply.appendData(event.text);
    } else if (chat.trace && ['tool', 'summary', 'progress', 'phase'].includes(event.type)) {
      chat.responding = false;
      if (chat.replyNode && event.type === 'tool') {
        chat.reply?.finish();
        chat.trace.foldReply(chat.replyNode);
        chat.reply = null;
        chat.replyNode = null;
      }
      chat.trace.push(event);
      if (event.status === 'failed' && !visible(chat)) chat.toolFailed = true;
    }
    if (chat === active) renderLive();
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
  accessPicker.onchange = async () => {
    const chat = active;
    const { provider } = chat;
    const mode = accessPicker.value;
    if (accessPicker.disabled || !['default', 'full'].includes(mode) || mode === accessMode(chat)) return render();
    // Keep displaying the last confirmed mode while the desktop asks the user.
    const request = { sessionId: chat.id, provider, mode };
    chat.accessRequest = request;
    render();
    try {
      const result = await tablet.agentSetAccess(request);
      if (chat.accessRequest !== request || sessions.get(chat.id) !== chat || chat.closing) return;
      if (result.mode === 'full') chat.fullAccess.add(provider);
      else chat.fullAccess.delete(provider);
    } catch (failure) {
      if (chat.accessRequest === request && !chat.closing) fail(chat, failure);
    } finally {
      if (chat.accessRequest === request) chat.accessRequest = null;
      render();
    }
  };
  modelPicker.onchange = () => {
    const list = active.models.get(active.provider);
    if (modelPicker.disabled || !list) return;
    const choice = modelPicker.value || undefined;
    if (choice && list.dynamicEfforts) return loadModels(active, true, choice);
    active.models.set(active.provider, { ...list, choice, missing: false, prepareFailed: false });
    render();
  };
  effortPicker.onchange = () => {
    const list = active.models.get(active.provider);
    if (effortPicker.disabled || !list) return;
    const { model } = reasoning(list);
    if (!model) return;
    if (effortPicker.value) list.effortChoices.set(model.id, effortPicker.value);
    else list.effortChoices.delete(model.id);
    active.models.set(active.provider, { ...list });
    render();
  };
  el('model-retry').onclick = () => {
    const list = active.models.get(active.provider);
    return loadModels(active, true, list?.prepareFailed ? list.choice : undefined);
  };
  el('allow').onclick = event => approve(event, true);
  el('deny').onclick = event => approve(event, false);
  el('cancel').onclick = cancel;
  el('cancel').title = t('停止本轮对话和本轮发起的步骤。其他后台任务请在步骤面板停止。');
  el('send').onclick = send;
  el('enqueue').onclick = enqueue;
  el('example').onclick = () => {
    active.draft = input.value = el('example').textContent;
    render();
    input.focus();
  };
  include.onchange = () => {
    active.include = include.checked;
    reference();
  };
  userSelection.watch((_, added) => reference(added));

  active = createSession();
  el('messages').append(active.messages);
  reference();
  render();
  // Keep the latest reply visible when a notice or a narrower panel reduces the viewport.
  history.addEventListener('scroll', () => {
    if (visible(active)) active.scroll = atBottom() ? null : history.scrollTop;
  });
  new ResizeObserver(() => {
    if (visible(active) && active.scroll === null) history.scrollTop = history.scrollHeight;
  }).observe(history);
})();
