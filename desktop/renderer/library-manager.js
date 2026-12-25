'use strict';

(() => {
  const el = id => document.getElementById('library-' + id);
  const dialog = el('manager');
  const scopes = {
    testCases: { entry: 'test-case', ids: 'caseIds', label: '测试用例库' },
    views: { entry: 'view', ids: 'viewIds', label: '视图库' },
    sequences: { entry: 'sequence', ids: 'sequenceIds', label: '步骤序列' },
  };
  const labels = {
    testCases: '测试用例', caseRuns: '执行记录', sequences: '步骤序列', views: '视图',
    groups: '视图分组', features: '识别特征', links: '视图跳转',
  };
  const limit = 50;
  const selected = new Set();
  let scope, page, catalog, preview, drafts, searchTimer;
  let generation = 0;
  let busy = false;

  function node(tag, text) {
    const item = document.createElement(tag);
    item.textContent = text;
    return item;
  }

  function status(text = '', error = false) {
    el('status').textContent = text;
    el('status').dataset.error = String(error);
  }

  function show(next) {
    page = next;
    for (const id of ['catalog', 'create', 'preview']) el(id).hidden = id !== page;
    for (const key of Object.keys(scopes)) {
      el(key).setAttribute('aria-pressed', String(key === scope));
      el(key).disabled = page !== 'catalog';
    }
    preview = undefined;
    status();
  }

  function selection() {
    const items = catalog?.items ?? [];
    const count = items.filter(item => selected.has(item.id)).length;
    el('page').checked = count > 0 && count === items.length;
    el('page').indeterminate = count > 0 && count < items.length;
    el('page').disabled = !items.length;
    el('selected').textContent = t('已选 {count}', { count: selected.size });
    el('reset').hidden = !selected.size;
    el('remove').disabled = !catalog || !selected.size;
    el('clear').disabled = el('clear-all').disabled = !catalog;
    el('prev').disabled = !catalog || !catalog.offset;
    el('next').disabled = !catalog || catalog.offset + limit >= catalog.total;
    el('count').textContent = catalog?.total
      ? (catalog.offset + 1) + '–' + (catalog.offset + items.length) + ' / ' + catalog.total : '0 / 0';
  }

  function toggle(items, checked) {
    const fresh = items.filter(item => !selected.has(item.id));
    if (checked && fresh.length + selected.size > 1000) {
      status(t('一次最多选择 1000 项。'), true);
    } else {
      for (const item of items) checked ? selected.add(item.id) : selected.delete(item.id);
      status();
    }
    for (const box of el('items').querySelectorAll('input')) box.checked = selected.has(box.value);
    selection();
  }

  function row(item) {
    const label = node('label', '');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = item.id;
    checkbox.checked = selected.has(item.id);
    checkbox.onchange = () => toggle([item], checkbox.checked);
    const details = scope === 'views'
      ? [item.appId === '@device' ? t('设备视图') : item.appId, t('{count} 个特征', { count: item.featureCount })]
      : [t('{count} 步', { count: item.stepCount }), 'v' + item.revision];
    if (scope === 'testCases') details.push(t('已自动化 {count} 步', { count: item.automatedCount }));
    label.append(checkbox, node('span', item.name), node('small', details.join(' · ')));
    label.title = [item.name, ...details, item.id].join('\n');
    return label;
  }

  async function load(offset = 0) {
    clearTimeout(searchTimer);
    const current = ++generation;
    const query = el('search').value.trim();
    catalog = undefined;
    selection();
    el('items').replaceChildren(node('p', t('正在加载…')));
    try {
      const result = await tablet.manageLibrary('listLibraryItems', { scope, query, offset, limit });
      if (current !== generation) return;
      if (offset && offset >= result.total) return load(Math.max(0, Math.ceil(result.total / limit) - 1) * limit);
      catalog = result;
      el('items').replaceChildren(...result.items.map(row));
      if (!result.items.length) el('items').append(node('p', t(query ? '没有匹配的条目' : '此库暂无数据')));
      el('items').scrollTop = 0;
      selection();
    } catch (error) {
      if (current !== generation) return;
      el('items').replaceChildren();
      status(message(error), true);
    }
  }

  function browse(key) {
    scope = key;
    show('catalog');
    selected.clear();
    el('search').value = '';
    el('search').focus();
    return load();
  }

  for (const [key, { entry }] of Object.entries(scopes)) {
    document.getElementById(entry + '-manage').onclick = () => {
      dialog.showModal();
      return browse(key);
    };
    el(key).onclick = () => browse(key);
  }
  el('search').placeholder = t('搜索库中条目');
  el('search').oninput = () => {
    clearTimeout(searchTimer);
    generation++;
    selected.clear();
    catalog = undefined;
    el('items').replaceChildren();
    status();
    selection();
    searchTimer = setTimeout(() => load(), 180);
  };
  el('prev').onclick = () => load(Math.max(0, catalog.offset - limit));
  el('next').onclick = () => load(catalog.offset + limit);
  el('page').onchange = () => toggle(catalog.items, el('page').checked);
  el('reset').onclick = () => {
    selected.clear();
    toggle([], false);
  };

  function cancel(close = false) {
    if (busy) return;
    if (page === 'create' && Object.values(drafts).some(value => value.trim()) &&
        !window.confirm(t('放弃尚未保存的批量新建内容？'))) return;
    clearTimeout(searchTimer);
    generation++;
    if (close || page === 'catalog') return dialog.close();
    show('catalog');
    el('search').focus();
    return load(catalog?.offset);
  }

  dialog.oncancel = event => {
    event.preventDefault();
    cancel();
  };
  el('close').onclick = () => cancel(true);
  el('cancel').onclick = el('back').onclick = () => cancel();

  // The IPC request and its confirmation must describe the same selection.
  // The server rechecks the digest under its write lock before deleting.
  function run(task) {
    return async () => {
      if (busy) return;
      busy = true;
      dialog.inert = true;
      status(t('正在处理…'));
      try {
        await task();
      } catch (error) {
        status(message(error), true);
      } finally {
        busy = false;
        dialog.inert = false;
        if (page === 'preview') el('cancel').focus();
      }
    };
  }

  function impact(data) {
    const area = el('impact');
    area.replaceChildren();
    for (const [key, title] of Object.entries(labels)) {
      const count = data.counts[key];
      if (!count) continue;
      const line = node('div', '');
      line.append(node('span', t(title)), node('strong', count));
      const names = data.examples[key];
      if (names?.length) line.append(node('small', names.join(' · ') + (count > names.length ? ' …' : '')));
      area.append(line);
    }
    for (const key of ['sequences', 'testCases']) {
      if (!data.affected[key]) continue;
      const warning = node('p', t('保留的{type}中有 {count} 项将失去引用。', {
        type: t(labels[key]), count: data.affected[key],
      }));
      warning.className = 'library-danger';
      const names = data.affectedExamples?.[key];
      if (names?.length) warning.append(node('small', names.join(' · ')));
      area.append(warning);
    }
    if (preview.args.scope === 'project') area.append(node('p', t('保留私有样本、视图快照、设置和独立导出文件。')));
    area.scrollTop = 0;
  }

  function review(target) {
    return run(async () => {
      const method = target ? 'clearLibrary' : 'removeLibraryItems';
      const args = target ? { scope: target } : { [scopes[scope].ids]: [...selected] };
      const version = generation;
      const data = await tablet.manageLibrary(method, { ...args, dryRun: true });
      if (version !== generation || !data.dryRun || !data.digest) return status(t('数据已变化，请重新预览。'), true);
      if (!Object.values(data.counts).some(Boolean)) return status(t('没有可删除的数据。'));
      show('preview');
      preview = { method, args, digest: data.digest };
      el('question').textContent = target === 'project' ? t('清空三库的所有数据？')
        : target ? t('清空「{scope}」的所有数据？', { scope: t(scopes[scope].label) })
          : t('删除所选的 {count} 项？', { count: selected.size });
      if (target && catalog?.total && el('search').value.trim()) {
        el('question').textContent += ' ' + t('清空范围不受当前搜索条件限制。');
      }
      impact(data);
      el('confirm').disabled = false;
      el('confirm').textContent = t(target ? '确认清空' : '确认删除');
      status(t(data.counts.caseRuns ? '此操作无法撤销。导出备份不包含用例执行记录。'
        : '此操作无法撤销。建议先导出备份。'), true);
    });
  }

  el('remove').onclick = review();
  el('clear').onclick = () => review(scope)();
  el('clear-all').onclick = review('project');
  el('confirm').onclick = run(async () => {
    if (!preview) return status(t('数据已变化，请重新预览。'), true);
    const { method, args, digest } = preview;
    preview = undefined;
    el('confirm').disabled = true;
    const result = await tablet.manageLibrary(method, { ...args, dryRun: false, digest });
    if (result.dryRun !== false) return status(t('数据已变化，请重新预览。'), true);
    show('catalog');
    selected.clear();
    status(t('已删除预览中的数据。'));
    await load(catalog?.offset);
  });

  function changed() {
    if (!dialog.open || page === 'create') return;
    if (page === 'preview') {
      if (preview) {
        preview = undefined;
        selected.clear();
        el('confirm').disabled = true;
        status(t('数据已变化，请重新预览。'), true);
      }
      return;
    }
    selected.clear();
    return load(catalog?.offset);
  }
  tablet.testCaseChanged(changed);
  tablet.sequenceChanged(changed);
  tablet.viewLibraryChanged(changed);

  const instructions = {
    views: '每行输入视图名，可加 | 描述。同一应用下的同名视图将复用。',
    sequences: '每行输入序列名 | 视图 ID。省略 ID 时识别任意唯一命中的视图。',
    testCases: '每行输入用例标题 | 操作 | 预期结果。也可粘贴表格中的三列。',
  };

  function inputs() {
    const text = el('input').value;
    const appId = el('app').value.trim();
    if (el('format').value === 'json') {
      const entries = JSON.parse(text);
      if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
        throw new Error(t('请粘贴由对象组成的 JSON 数组。'));
      }
      return entries;
    }
    if (scope === 'views' && !appId) throw new Error(t('请填写应用标识。'));
    return text.split('\n').flatMap((line, index) => {
      if (!line.trim()) return [];
      const parts = line.split(line.includes('\t') ? '\t' : '|').map(value => value.trim());
      const [name, value, expectedResult] = parts;
      if (name && parts.length <= 2 && scope === 'views') return [{ name, appId, description: value }];
      if (name && parts.length <= 2 && scope === 'sequences') {
        return [{ name, steps: [{ type: 'recognize_view', viewId: value || undefined }] }];
      }
      if (name && value && expectedResult && parts.length === 3 && scope === 'testCases') {
        return [{ title: name, steps: [{ action: value, expectedResult }] }];
      }
      throw new Error(t('第 {line} 行格式有误，请对照示例检查。', { line: index + 1 }));
    });
  }

  function example() {
    const home = t('首页');
    const profile = t('个人中心');
    const cases = [
      [t('查看首页'), t('打开应用'), t('显示首页')],
      [t('查看个人中心'), t('点击头像'), t('显示个人信息')],
    ];
    if (el('format').value === 'lines') {
      return scope === 'testCases' ? cases.map(parts => parts.join(' | ')).join('\n') : [home, profile].join('\n');
    }
    const entries = scope === 'testCases'
      ? cases.map(([title, action, expectedResult]) => ({ title, steps: [{ action, expectedResult }] }))
      : scope === 'views' ? [home, profile].map(name => ({ appId: el('app').value.trim() || 'com.example.app', name }))
        : [{ name: t('识别当前视图'), steps: [{ type: 'wait', durationMs: 500 }, { type: 'recognize_view' }] }];
    return JSON.stringify(entries, null, 2);
  }

  function edit() {
    const format = el('format').value;
    const lines = format === 'lines';
    el('application').hidden = !lines || scope !== 'views';
    el('targets').hidden = !lines || scope !== 'sequences' || !el('target').children.length;
    el('guide').textContent = t(lines ? instructions[scope] : '粘贴新建参数的 JSON 数组，省略条目 ID 和版本。一次最多 200 项。');
    el('input').value = drafts[format];
    el('input').placeholder = example();
    el('input').oninput();
    el('input').focus();
  }

  el('new').onclick = async () => {
    clearTimeout(searchTimer);
    const current = ++generation;
    show('create');
    drafts = { lines: '', json: '' };
    el('target').replaceChildren();
    el('format').value = 'lines';
    el('app').value = document.getElementById('view-app').value;
    edit();
    if (scope !== 'sequences') return;
    try {
      const { apps } = await tablet.viewCall('listViewLibrary', {});
      if (current !== generation) return;
      for (const app of apps) {
        for (const view of app.views) {
          const option = node('option', view.name + ' · ' + app.appId);
          option.value = view.viewId;
          option.dataset.name = view.name;
          el('target').append(option);
        }
      }
      el('targets').hidden = el('format').value !== 'lines' || !el('target').children.length;
    } catch (error) {
      if (current === generation) status(message(error), true);
    }
  };

  el('format').onchange = edit;
  el('input').oninput = () => {
    status();
    const value = el('input').value;
    drafts[el('format').value] = value;
    el('save').disabled = !value.trim();
    el('example').disabled = !!value.trim();
  };
  el('example').onclick = () => {
    el('input').value = example();
    el('input').oninput();
    el('input').focus();
  };
  el('insert').onclick = () => {
    const target = el('target').selectedOptions[0];
    const name = target.dataset.name.replace(/[|\t\n\r]/g, ' ').slice(0, 80);
    const input = el('input');
    input.value = [input.value.trimEnd(), name + ' | ' + target.value].filter(Boolean).join('\n');
    input.oninput();
    input.focus();
    input.scrollTop = input.scrollHeight;
  };
  el('save').onclick = run(async () => {
    const items = inputs();
    if (!items.length || items.length > 200) throw new Error(t('每次可新建 1 至 200 项。'));
    const result = await tablet.manageLibrary('createLibraryItems', { [scope]: items });
    const count = result.counts[scope];
    const reused = result.reusedViews?.length;
    const loading = browse(scope);
    status(reused ? t('已新建 {count} 项，复用 {reused} 个同名视图。', { count, reused }) : t('已新建 {count} 项。', { count }));
    await loading;
  });
})();
