'use strict';

// One collapsed activity group per turn. Updates mutate existing steps so that
// opening a row while its tool is running never loses focus or expansion state.
function createAgentTrace(messages) {
  const steps = new Map();
  const running = new Set();
  const thinking = t('正在思考…');
  const actions = new Map([
    ['执行命令', '执行命令'], ['修改文件', '修改文件'], ['webSearch', '搜索网页'], ['imageView', '查看图片'],
  ]);
  const states = { running: '执行中', completed: '已完成', failed: '调用失败', interrupted: '已中断' };
  let group, list, count, warning;
  let finished = false;
  let phase = thinking;

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  function bounded(value, limit = 8192) {
    if (typeof value !== 'string') return '';
    return value.length <= limit ? value : value.slice(0, limit) + '… [' + t('内容已截断') + ']';
  }

  function step(title, before) {
    if (!group) {
      group = node('details', 'agent-trace');
      const heading = node('summary');
      count = node('span', 'agent-trace-count');
      warning = node('span', 'agent-trace-warning');
      heading.append(node('span', '', t('执行过程')), count, warning);
      list = node('div', 'agent-trace-list');
      group.append(heading, list);
      if (before) messages.insertBefore(group, before);
      else messages.append(group);
    }
    const row = node('details', 'agent-trace-step');
    const heading = node('summary');
    const label = node('span', 'agent-trace-title', title);
    const state = node('span', 'agent-trace-state');
    const body = node('div', 'agent-trace-body');
    heading.append(label, state);
    row.append(heading, body);
    list.append(row);
    count.textContent = list.childElementCount === 1 ? t('1 步') : t('{count} 步', { count: list.childElementCount });
    return { row, label, state, body };
  }

  function preview(item, text) {
    // Differentiate several progress updates without expanding every row.
    if (item.preview?.textContent.length >= 100) return;
    if (!item.preview) {
      item.preview = node('span', 'agent-trace-preview');
      item.label.append(item.preview);
    }
    item.preview.textContent = text.slice(0, 100).replace(/\s+/g, ' ').trim();
  }

  function setState(item, status) {
    item.row.dataset.status = status;
    item.state.textContent = t(states[status]);
    if (status === 'running') running.add(item);
    else running.delete(item);
    if (status === 'failed') warning.textContent = t('调用失败');
  }

  function updateTool(event) {
    const name = bounded(event.text, 512);
    const key = event.id && 'tool:' + event.id;
    let item = key ? steps.get(key) : event.status !== 'running' && [...running].find(row => row.name === name);
    if (!item) {
      const tool = /^vibe_testing[._](.+)$/.exec(name);
      const title = tool ? activityName(tool[1], name) : actions.has(name) ? t(actions.get(name)) : name;
      item = step(title);
      item.name = name;
      item.body.append(node('code', 'agent-trace-command', actions.get(name) === name ? title : name));
      if (key) steps.set(key, item);
    }
    for (const [field, title] of [['detail', '操作详情'], ['result', '结果摘要']]) {
      if (!event[field]) continue;
      if (!item[field]) {
        item[field] = node('pre');
        item.body.append(node('strong', '', t(title)), item[field]);
      }
      item[field].textContent = bounded(event[field]);
    }
    setState(item, event.status);
    phase = t(event.status === 'failed' ? '调用失败' : '查看结果') + ' · ' + item.label.textContent;
  }

  function push(event) {
    if (finished) return;
    if (event.type === 'tool' && Object.hasOwn(states, event.status)) return updateTool(event);
    phase = thinking;
    if (!['progress', 'summary'].includes(event.type) || typeof event.text !== 'string' || !event.text) return;
    const key = event.type + ':' + event.id;
    let item = steps.get(key);
    if (!item) {
      item = step(t(event.type === 'progress' ? '进度说明' : '思考摘要'));
      item.content = node('div', 'agent-trace-note');
      item.body.append(item.content);
      steps.set(key, item);
    }
    if (item.content.textContent.length <= 8192) {
      item.content.textContent = bounded(item.content.textContent + event.text);
      preview(item, item.content.textContent);
    }
  }

  // Some agents stream an ordinary Markdown response before asking for a tool.
  // Reuse that rendered node instead of re-parsing it or replaying the message.
  function foldReply(reply) {
    if (finished) return;
    const item = step(t('进度说明'), reply);
    reply.remove();
    const text = reply.lastElementChild?.textContent;
    if (text) preview(item, text);
    item.body.append(text?.length > 8192 ? node('div', 'agent-trace-note', bounded(text)) : reply);
  }

  function finish(status) {
    if (finished) return;
    finished = true;
    for (const item of running) setState(item, 'interrupted');
    if (warning && !warning.textContent && status !== 'done') {
      warning.textContent = t(status === 'stopped' ? '已中断' : '执行失败');
    }
    steps.clear();
  }

  function status() {
    if (finished) return '';
    const active = running.values().next().value;
    return active ? t('调用工具') + ' · ' + active.label.textContent : phase;
  }

  return { push, foldReply, finish, status };
}
