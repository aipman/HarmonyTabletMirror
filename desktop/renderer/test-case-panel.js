'use strict';

(() => {
  const el = name => document.getElementById('test-case-' + name);
  const call = (method, args = {}) => tablet.testCaseCall(method, args);
  const panel = el('panel');
  const content = el('content');
  const pageSize = 30;
  const historySize = 8;
  const headings = { catalog: '测试用例库', detail: '用例详情', edit: '编辑用例', manual: '手工测试', history: '执行记录' };
  const outcomes = { passed: '通过', failed: '失败', blocked: '阻塞', skipped: '跳过' };
  const states = { ...outcomes, sent_unconfirmed: '结果未确认', cancelled: '已取消', not_executed: '未执行' };
  let page = 'catalog';
  let selected;
  let sequences = new Map();
  let offset = 0;
  let runOffset = 0;
  let dirty = false;
  let busy = false;
  let ready = false;
  let removed = false;
  let localResult = false;
  let updateBindings;
  let invalid;
  let searchTimer;
  let pendingSearch = false;
  let pendingRemoval;

  function node(tag, text = '', className = '') {
    const item = document.createElement(tag);
    item.className = className;
    item.textContent = text;
    return item;
  }

  function status(text, error = false) {
    el('status').textContent = text;
    el('status').dataset.error = String(error);
  }

  function controls() {
    const catalog = page === 'catalog';
    const detail = page === 'detail';
    const editing = page === 'edit';
    const manual = page === 'manual';
    const actions = {
      back: !catalog, refresh: !editing && !manual, new: catalog, selected: !catalog && !editing,
      edit: detail, history: detail, manual: detail, run: detail, remove: editing && !!selected,
      cancel: editing || manual, save: editing, record: manual,
    };
    for (const [key, show] of Object.entries(actions)) {
      el(key).hidden = !show;
      el(key).disabled = busy;
    }
    el('body').disabled = busy;
    el('transfer').hidden = !catalog;
    el('import').disabled = el('export').disabled = el('manage').disabled = busy || !catalog;
    el('run').disabled = busy || !ready;
    el('record').disabled = el('selected').disabled = busy || removed;
    el('actions').hidden = !detail && !editing && !manual;
    el('list').hidden = el('search').hidden = !catalog;
    el('content').hidden = catalog;
    el('heading').textContent = t(editing && !selected ? '新建用例' : headings[page]);
    el('pages').hidden = !catalog && page !== 'history';
    for (const key of ['prev', 'next']) el(key).disabled = busy || el(key).dataset.end === 'true';
  }

  function task(work) {
    return async () => {
      if (busy) return;
      busy = true;
      invalid = null;
      status('');
      controls();
      try {
        await work();
      } catch (error) {
        status(message(error), true);
      } finally {
        busy = false;
        controls();
        invalid?.focus();
        if (pendingRemoval) {
          const change = pendingRemoval;
          pendingRemoval = undefined;
          void caseChanged(change);
        } else if (pendingSearch && page === 'catalog') void search();
      }
    };
  }

  function show(mode) {
    page = mode;
    dirty = false;
    updateBindings = undefined;
    removed = false;
    localResult = false;
    el('save').onclick = el('record').onclick = null;
    content.replaceChildren();
    el('body').scrollTop = 0;
    if (mode !== 'catalog' && selected) {
      const item = el('selected');
      item.textContent = selected.title;
      item.title = [selected.title, t('按住 Control 或 Ctrl 点击可引用到对话')].join('\n');
    }
    markSelection();
    controls();
  }

  function target({ caseId, revision }) {
    return { kind: 'testCase', caseId, revision };
  }

  function reference(record) {
    userSelection.toggle(target(record), t('用例 · {title}', { title: record.title }));
  }

  function markSelection() {
    const mark = (button, caseId) => {
      const active = userSelection.has({ kind: 'testCase', caseId });
      if (active) button.dataset.userSelected = 'true';
      else delete button.dataset.userSelected;
      button.setAttribute('aria-pressed', String(active));
    };
    for (const item of el('list').children) if (item.dataset.caseId) mark(item, item.dataset.caseId);
    if (selected && !removed) mark(el('selected'), selected.caseId);
  }

  function outcome(result) {
    const item = node('span', states[result] ? t(states[result]) : result, 'case-result');
    item.dataset.result = result;
    return item;
  }

  function pagination(start, limit, total) {
    el('prev').dataset.end = String(!start);
    el('next').dataset.end = String(start + limit >= total);
    el('count').textContent = total ? (start + 1) + '–' + Math.min(total, start + limit) + ' / ' + total : '0';
  }

  async function catalog(start = offset) {
    clearTimeout(searchTimer);
    pendingSearch = false;
    const query = el('search').value.trim();
    const { testCases, total } = await call('listTestCases', { offset: start, limit: pageSize, ...(query && { query }) });
    if (start && start >= total) return catalog(0);
    offset = start;
    selected = undefined;
    const items = testCases.map(record => {
      const item = node('button');
      item.type = 'button';
      item.dataset.caseId = record.caseId;
      item.dataset.referenceTarget = 'true';
      item.title = t('按住 Control 或 Ctrl 点击可引用到对话');
      const meta = node('small');
      meta.append(node('span', t('已绑定 {count}/{total} 步', { count: record.automatedCount, total: record.stepCount })));
      if (record.latestStatus) meta.append(outcome(record.latestStatus));
      item.append(node('strong', record.title), meta);
      item.addEventListener('click', event => {
        if (isReferenceClick(event)) return reference(record);
        return task(() => open(record.caseId))();
      });
      return item;
    });
    el('list').replaceChildren(...(items.length ? items : [node('p', t(query ? '没有匹配的用例' : '新建测试用例，为每一步填写操作和预期结果。'))]));
    pagination(offset, pageSize, total);
    show('catalog');
  }

  async function loadSequences() {
    try {
      const { sequences: list } = await tablet.sequenceCall('listSequences', {});
      sequences = new Map(list.map(entry => [entry.sequenceId, entry]));
    } catch {
      sequences = new Map();
      status(t('无法读取步骤序列，仍可进行手工测试。'), true);
    }
  }

  async function open(caseId) {
    const record = await call('getTestCase', { caseId });
    await loadSequences();
    selected = record;
    detail();
  }

  function bindingName(step) {
    const sequence = sequences.get(step.sequenceId);
    return (sequence?.name ?? step.sequenceId) + ' · v' + step.sequenceRevision;
  }

  const current = step => sequences.get(step.sequenceId)?.revision === step.sequenceRevision && !!step.sequenceId;

  function description(parent, label, value) {
    if (value) parent.append(node('div', t(label), 'case-label'), node('p', value));
  }

  function stepCard(parent, step, index) {
    const card = node('section', '', 'case-card');
    const bar = node('div', '', 'case-bar');
    bar.append(node('strong', t('第 {index} 步', { index: index + 1 })));
    card.append(bar, node('p', step.action));
    description(card, '预期结果', step.expectedResult);
    parent.append(card);
    return card;
  }

  function detail(manual = false) {
    ready = selected.steps.every(current);
    show(manual ? 'manual' : 'detail');
    const stale = selected.steps.some(step => step.sequenceId && !current(step));
    if (!manual && !ready) {
      content.append(node('p', t(stale ? '绑定已失效，请编辑用例并重新选择步骤序列。' :
        '每一步都绑定验证序列后可自动执行。'), 'case-note'));
    }
    description(content, '前置条件', selected.preconditions);
    const rows = selected.steps.map((step, index) => {
      const card = stepCard(content, step, index);
      if (step.sequenceId) {
        const binding = node('small', bindingName(step));
        if (!current(step)) binding.dataset.stale = 'true';
        card.append(binding);
      }
      if (!manual) return;
      const result = field(card, 'select', '测试结论', 'case-outcome');
      result.append(option('', t('请选择结论')));
      for (const [key, title] of Object.entries(outcomes)) result.append(option(key, t(title)));
      const actual = field(card, 'textarea', '实际结果', 'case-actual', '', 2000);
      return () => ({ status: required(result), actualResult: required(actual) });
    });
    description(content, '后置条件', selected.postconditions);
    if (manual) el('record').onclick = task(async () => {
      const run = await call('recordTestCaseResult', { ...identity(), results: rows.map(read => read()) });
      await history(0, run);
    });
  }

  function option(value, title) {
    const item = node('option', title);
    item.value = value;
    return item;
  }

  function field(parent, tag, title, className, value = '', limit) {
    const label = node('label', t(title));
    const item = node(tag, '', className);
    if (limit) item.maxLength = limit;
    if (tag === 'textarea') item.rows = 2;
    item.value = value;
    item.addEventListener('input', () => { dirty = true; });
    label.append(item);
    parent.append(label);
    return item;
  }

  function required(input) {
    if (input.value.trim()) return input.value.trim();
    invalid = input;
    throw new Error(t('请填写所有必填项。'));
  }

  function edit(record) {
    selected = record;
    show('edit');
    const title = field(content, 'input', '用例名称', '', record?.title, 160);
    title.id = 'test-case-title';
    const pre = field(content, 'textarea', '前置条件（选填）', '', record?.preconditions, 2000);
    const steps = node('ol');
    steps.id = 'test-case-steps';
    const add = node('button', t('添加步骤'));
    add.id = 'test-case-add';
    add.type = 'button';
    content.append(node('small', t('可绑定以画面断言、指定视图识别或跳转验证结束的步骤序列。')), steps, add);
    const post = field(content, 'textarea', '后置条件（选填）', '', record?.postconditions, 2000);
    const rows = [];
    function choices(binding, step) {
      binding.replaceChildren(option('', t('手工测试')));
      if (step.sequenceId && !current(step)) {
        const stale = option('stale', t('绑定已失效') + ' · ' + bindingName(step));
        stale.disabled = true;
        binding.append(stale);
      }
      for (const seq of sequences.values()) binding.append(option(seq.sequenceId, seq.name + ' · v' + seq.revision));
      binding.value = !step.sequenceId ? '' : current(step) ? step.sequenceId : 'stale';
    }
    // The sequence tab can be edited while this draft is hidden. Refresh
    // available choices without silently rebinding a step to a new revision.
    updateBindings = async () => {
      await loadSequences();
      for (const row of rows) row.refreshBinding();
    };
    function order() {
      steps.replaceChildren(...rows.map((row, i) => {
        row.number.textContent = t('第 {index} 步', { index: i + 1 });
        row.up.disabled = i === 0;
        row.down.disabled = i === rows.length - 1;
        row.remove.disabled = rows.length === 1;
        return row.item;
      }));
      add.disabled = rows.length === 128;
    }
    function append(step) {
      const item = node('li', '', 'case-card');
      const number = node('strong');
      const bar = node('div', '', 'case-bar');
      const move = delta => {
        const index = rows.indexOf(row);
        rows.splice(index, 1);
        if (delta) rows.splice(index + delta, 0, row);
        dirty = true;
        order();
        if (delta) item.scrollIntoView({ block: 'nearest' });
      };
      const command = (label, icon, delta) => {
        const button = node('button', icon);
        button.type = 'button';
        button.title = t(label);
        button.setAttribute('aria-label', button.title);
        button.addEventListener('click', () => move(delta));
        return button;
      };
      const up = command('上移', '↑', -1);
      const down = command('下移', '↓', 1);
      const remove = command('删除', '×', 0);
      bar.append(number, up, down, remove);
      item.append(bar);
      const action = field(item, 'textarea', '操作步骤', 'case-action', step.action, 1000);
      const expected = field(item, 'textarea', '预期结果', 'case-expected', step.expectedResult, 1000);
      const binding = field(item, 'select', '步骤序列（选填）', 'case-binding');
      let linked = step;
      const refreshBinding = () => choices(binding, linked);
      refreshBinding();
      binding.addEventListener('change', () => {
        const seq = sequences.get(binding.value);
        linked = seq ? { sequenceId: seq.sequenceId, sequenceRevision: seq.revision } : {};
      });
      const row = { item, number, up, down, remove, action, refreshBinding, read() {
        const result = { action: required(action), expectedResult: required(expected) };
        if (binding.value) {
          const seq = sequences.get(binding.value);
          if (!seq) {
            invalid = binding;
            throw new Error(t('绑定已失效，请编辑用例并重新选择步骤序列。'));
          }
          result.sequenceId = seq.sequenceId;
          result.sequenceRevision = seq.revision;
        }
        return result;
      } };
      rows.push(row);
      return row;
    }
    for (const step of record?.steps ?? [{}]) append(step);
    order();
    add.addEventListener('click', () => {
      if (rows.length === 128) return;
      dirty = true;
      const row = append({});
      order();
      row.action.focus();
    });
    el('save').onclick = task(async () => {
      const next = await call('saveTestCase', { ...identity(), title: required(title),
        preconditions: pre.value.trim(), postconditions: post.value.trim(), steps: rows.map(row => row.read()) });
      selected = next;
      detail();
      status(t('用例已保存'));
    });
  }

  function identity() {
    return selected ? { caseId: selected.caseId, revision: selected.revision } : {};
  }

  function observations(result) {
    if (!result.instruction) return result.reason || t(states[result.status] ?? '结果未确认');
    const percent = value => Number.isFinite(value) ? Number((value * 100).toFixed(2)) + '%' : '—';
    const instructions = { assert_frame: '画面断言', recognize_view: '识别视图', execute_step: '验证点击' };
    const lines = (result.checks ?? []).map((check, index) => {
      const text = check.kind === 'color'
        ? t('{color} 占比 {actual}，最低 {minimum}', {
          color: check.color, actual: percent(check.ratio), minimum: percent(check.minRatio),
        })
        : t('文字置信度 {actual}，最低 {minimum}', {
          actual: percent(check.confidence), minimum: percent(check.minConfidence),
        });
      return [t('检查项 {index}', { index: index + 1 }), text, t(states[check.status] ?? '结果未确认'), check.reason]
        .filter(Boolean).join(' · ');
    });
    return lines.length ? lines.join('\n') : [
      t(instructions[result.instruction] ?? result.instruction), result.viewId, t(states[result.status]), result.reason,
    ].filter(Boolean).join(' · ');
  }

  function runEntry(run, expanded) {
    const entry = node('details', '', 'case-card');
    entry.open = expanded;
    const summary = node('summary');
    summary.append(outcome(run.status), node('span', t(run.source === 'manual' ? '手工测试' : '自动执行') + ' · v' + run.revision),
      node('small', new Date(run.startedAt).toLocaleString(locale)));
    entry.append(summary, node('strong', run.title));
    description(entry, '前置条件', run.preconditions);
    run.results.forEach((result, i) => {
      const card = stepCard(entry, result, i);
      card.firstElementChild.append(outcome(result.status));
      description(card, '实际结果', run.source === 'automatic' ? observations(result) : result.actualResult);
      if (result.sequenceId) card.append(node('small', bindingName(result)));
    });
    description(entry, '后置条件', run.postconditions);
    return entry;
  }

  async function history(start, recent) {
    let pageData;
    try {
      if (recent?.historySaved !== false) {
        pageData = await call('listTestCaseRuns', { caseId: selected.caseId, limit: historySize, offset: start });
      }
    } catch (error) {
      if (!recent) throw error;
    }
    // Once actions may have reached the device, surface the returned result
    // even if a later database read fails. Never invite an unsafe retry.
    if (!pageData) {
      pageData = { runs: [recent], total: 1 };
      status(t(recent.historySaved === false ? '已执行，请勿重复操作。结果未写入历史。' : '已保存结果，暂时无法加载历史。'), true);
    } else if (recent) {
      status(t(states[recent.status] ?? '结果未确认'), recent.status !== 'passed');
    }
    const { runs, total } = pageData;
    runOffset = start;
    show('history');
    localResult = recent?.historySaved === false;
    if (!runs.length) content.append(node('p', t('暂无执行记录')));
    for (const run of runs) content.append(runEntry(run, recent?.runId === run.runId));
    pagination(start, historySize, total);
  }

  function discard() {
    return !dirty || window.confirm(t('放弃当前用例未保存的内容？'));
  }

  function search() {
    return task(() => catalog(0))();
  }

  function transferStatus({ staleBindings }, text) {
    if (staleBindings) text += '\n' + t('有 {count} 处步骤绑定已失效，导入后仍需重新绑定。', { count: staleBindings });
    status(text);
  }

  for (const id of ['import', 'export']) {
    const button = el(id);
    button.title = t('包含测试用例、视图库、已保存的步骤序列和用例绑定。执行记录不随文件迁移。');
    button.setAttribute('aria-description', button.title);
  }
  el('export').onclick = task(async () => {
    if (page !== 'catalog') return;
    const result = await tablet.exportLibrary('project');
    if (result) transferStatus(result, t('已导出到同一数据库。用例 {testCases} · 视图 {views} · 序列 {sequences}', result.counts));
  });
  el('import').onclick = task(async () => {
    if (page !== 'catalog') return;
    const result = await tablet.importLibrary('project');
    if (!result) return;
    if (!Object.values(result.counts).some(Boolean)) return transferStatus(result, t('没有需要新增的内容。'));
    el('search').value = '';
    await catalog(0);
    transferStatus(result, t('已合并导入。用例 {testCases} · 视图 {views} · 序列 {sequences} · 分组 {groups} · 跳转 {links}', result.counts));
  });

  el('search').placeholder = t('搜索测试用例');
  el('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (busy) pendingSearch = true;
      else if (page === 'catalog') void search();
    }, 180);
  });
  el('new').onclick = task(async () => {
    await loadSequences();
    edit();
  });
  el('edit').onclick = task(async () => {
    await loadSequences();
    edit(selected);
  });
  el('selected').onclick = event => {
    if (selected && isReferenceClick(event)) reference(selected);
  };
  const back = task(async () => {
    if (!discard()) return;
    if (page === 'detail' || !selected || removed) await catalog();
    else await open(selected.caseId);
  });
  el('back').onclick = el('cancel').onclick = back;
  el('remove').onclick = task(async () => {
    if (!window.confirm(t('删除用例「{name}」及其全部执行记录？', { name: selected.title }))) return;
    await call('removeTestCase', identity());
    await catalog();
  });
  el('history').onclick = task(() => history(0));
  el('manual').onclick = task(() => detail(true));
  el('run').onclick = task(async () => {
    if (!ready || !window.confirm(t('自动执行「{name}」将操作设备。请先核对绑定序列和前置条件，后置条件需手动处理。', { name: selected.title }))) return;
    status(t('执行中'));
    const run = await call('runTestCase', identity());
    await history(0, run);
  });
  for (const [id, direction] of [['prev', -1], ['next', 1]]) {
    el(id).onclick = task(() => page === 'catalog' ? catalog(offset + direction * pageSize)
      : history(runOffset + direction * historySize));
  }
  function refresh() {
    if (page === 'catalog') return catalog();
    if (page === 'detail') return open(selected.caseId);
    if (page === 'history') return history(runOffset);
  }
  el('refresh').onclick = task(refresh);
  panel.addEventListener('sidebar-show', () => {
    if (localResult) return;
    if (updateBindings) return task(updateBindings)();
    if (page !== 'edit' && page !== 'manual') return task(refresh)();
  });
  userSelection.watch(markSelection);
  function caseChanged(change) {
    const deleted = new Set(change.removedCaseIds);
    if (change.removed) deleted.add(change.caseId);
    userSelection.prune(entry => entry.kind === 'testCase' && (deleted.has(entry.caseId) ||
      (entry.caseId === change.caseId && entry.revision !== change.revision)));
    // A project clear may arrive while the sequence notification reloads bindings.
    if (busy && change.removedCaseIds && (!pendingRemoval || deleted.has(selected?.caseId))) pendingRemoval = change;
    if (busy || localResult) return;
    if (selected && deleted.has(selected.caseId)) {
      if (page === 'edit') {
        selected = undefined;
        controls();
        status(t('用例已删除，当前输入可另存为新用例。'), true);
        return;
      }
      if (page !== 'manual') return task(() => catalog())();
      removed = true;
      controls();
      status(t('用例已在别处修改，当前输入已保留。'), true);
      return;
    }
    if (panel.hidden) return;
    if (page === 'catalog') return task(refresh)();
    if (!selected || selected.caseId !== change.caseId) return;
    if (page === 'detail' || page === 'history') return task(change.removed ? () => catalog() : refresh)();
    if (change.removed || change.revision !== selected.revision) status(t('用例已在别处修改，当前输入已保留。'), true);
  }
  tablet.testCaseChanged(caseChanged);
  tablet.sequenceChanged(() => {
    if (!busy && !panel.hidden && (page === 'detail' || updateBindings)) return task(updateBindings ?? refresh)();
  });
  controls();
})();
