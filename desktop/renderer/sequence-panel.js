'use strict';

(() => {
  const el = name => document.getElementById('sequence-' + name);
  const call = (name, args = {}) => tablet.sequenceCall(name, args);
  const panel = el('panel');
  const types = {
    recognize_view: '识别视图', tap: '点击', swipe: '持续移动', long_press: '长按',
    wait: '等待', execute_step: '验证点击', system_key: '系统按键', hdc: 'HDC 操作',
  };
  const keys = { back: '返回', home: '主页', recent: '最近任务', volumeUp: '音量 +', volumeDown: '音量 −', power: '电源' };
  const commands = { device_model: '设备型号', list_apps: '应用列表', start_app: '启动应用', stop_app: '停止应用' };
  let catalog = [];
  let selected;
  let rows = [];
  let views = new Map();
  let links;
  let appIds = [];
  let libraryUnavailable = false;
  let dirty = false;
  let busy = false;
  let executing = false;
  let progress;
  let timer;
  let generation = 0;

  function node(tag, text = '') {
    const item = document.createElement(tag);
    item.textContent = text;
    return item;
  }

  function button(text, task) {
    const item = node('button', text);
    item.type = 'button';
    item.addEventListener('click', task);
    return item;
  }

  function options(select, choices) {
    for (const [value, text] of choices) {
      const option = node('option', text);
      option.value = value;
      select.append(option);
    }
  }

  const translated = entries => Object.entries(entries).map(([key, title]) => [key, t(title)]);
  options(el('type'), translated(types));

  function status(text, error = false) {
    el('status').textContent = text;
    el('status').dataset.error = String(error);
  }

  function controls() {
    const locked = busy || executing || !!progress;
    el('editor').disabled = el('sidebar').disabled = el('refresh').disabled = locked;
    el('save').disabled = locked || !dirty || !rows.length;
    el('run').disabled = locked || dirty || !selected;
    el('remove').disabled = locked || !selected;
    el('stop').disabled = !progress?.runId;
    el('close').disabled = busy;
    el('add').disabled = rows.length >= 128;
  }

  function change() {
    if (!dirty) {
      clearResults();
      dirty = true;
      controls();
    }
    status(t('有未保存的更改，请先保存再执行。'));
  }

  function discard() {
    return !dirty || window.confirm(t('放弃当前序列未保存的更改？'));
  }

  function action(task) {
    return async () => {
      if (busy || executing || progress) return;
      busy = true;
      controls();
      try {
        await task();
      } catch (error) {
        status(message(error), true);
      } finally {
        busy = false;
        controls();
      }
    };
  }

  // Keep the editor nodes while reordering so partially typed values survive.
  function order() {
    el('steps').replaceChildren(...rows.map((row, index) => {
      row.number.textContent = String(index + 1);
      row.up.disabled = !index;
      row.down.disabled = index === rows.length - 1;
      return row.item;
    }));
    el('empty').hidden = !!rows.length;
    el('count').textContent = t('{count} 步', { count: rows.length });
    controls();
  }

  function expand(row, open) {
    row.fields.hidden = !open;
    row.heading.setAttribute('aria-expanded', String(open));
    if (open) row.item.scrollIntoView({ block: 'nearest' });
  }

  function trajectory(value) {
    const lines = value.trim().split(/\r?\n/);
    const points = lines.map(line => line.trim().split(/[\s,，]+/));
    if (points.length < 2 || points.length > 64 || points.some(pair =>
      pair.length !== 2 || pair.some(n => !n || !Number.isFinite(+n) || +n < 0 || +n > 1))) {
      throw new Error(t('轨迹需要 2 至 64 行坐标，每行 x, y 均在 0 至 1 之间。'));
    }
    return points.map(([x, y]) => ({ x: Number(x), y: Number(y) }));
  }

  function makeRow(step) {
    const { type } = step;
    const item = node('li');
    const bar = node('div');
    bar.className = 'sequence-bar';
    const fields = node('div');
    fields.className = 'sequence-fields';
    const number = node('span');
    number.className = 'sequence-index';
    const heading = button(t(types[type]), () => expand(row, fields.hidden));
    heading.className = 'sequence-select';
    const summary = node('small');
    heading.append(summary);
    const outcome = node('small');
    outcome.className = 'sequence-result';
    const row = { item, number, heading, fields, outcome, read };
    const inputs = new Map();
    const move = direction => {
      const index = rows.indexOf(row);
      rows.splice(index, 1);
      rows.splice(index + direction, 0, row);
      change();
      order();
      item.scrollIntoView({ block: 'nearest' });
    };
    row.up = button('↑', () => move(-1));
    row.down = button('↓', () => move(1));
    row.up.title = t('上移');
    row.down.title = t('下移');
    const remove = button(t('删除'), () => {
      rows.splice(rows.indexOf(row), 1);
      change();
      order();
    });
    remove.className = 'view-remove';
    bar.append(number, heading, row.up, row.down, remove);
    item.append(bar, fields, outcome);

    function field(key, title, value, properties = {}, choices) {
      const label = node('label', t(title));
      const input = node(choices ? 'select' : properties.rows ? 'textarea' : 'input');
      if (choices) {
        options(input, choices);
        if (value && !choices.some(([id]) => id === value)) options(input, [[value, t('已失效 · {id}', { id: value })]]);
      }
      Object.assign(input, { name: key, required: true }, properties);
      input.value = String(value ?? '');
      if (choices || properties.rows) label.className = 'sequence-wide';
      label.append(input);
      fields.append(label);
      inputs.set(key, { input, label, choices });
      input.addEventListener('input', () => { describe(); change(); });
    }

    const duration = (min, max, fallback) => field('durationMs', '时长（毫秒）', step.durationMs ?? fallback,
      { type: 'number', min, max });
    if (type === 'tap' || type === 'long_press') {
      field('x', '横坐标 x（0–1）', step.x ?? 0.5, { type: 'number', min: 0, max: 1, step: 'any' });
      field('y', '纵坐标 y（0–1）', step.y ?? 0.5, { type: 'number', min: 0, max: 1, step: 'any' });
      if (type === 'long_press') duration(350, 6000, 600);
    } else if (type === 'swipe') {
      field('points', '轨迹（每行 x, y，范围 0–1）',
        step.points?.map(({ x, y }) => x + ', ' + y).join('\n') ?? '0.5, 0.8\n0.5, 0.2', { rows: 3 });
      duration(30, 10000, 300);
    } else if (type === 'wait') duration(1, 60000, 500);
    else if (type === 'recognize_view') {
      field('viewId', '预期视图', step.viewId, { required: false }, [['', t('任意唯一命中的视图')], ...views]);
      field('timeoutMs', '等待上限（毫秒，0 表示单次）', step.timeoutMs ?? 0, { type: 'number', min: 0, max: 30000 });
      field('plugins', '插件 ID（逗号分隔，[] 仅视觉）', step.plugins?.length ? step.plugins.join(', ') : (step.plugins ? '[]' : ''),
        { required: false, placeholder: t('默认使用已启用的插件') });
    } else if (type === 'execute_step') {
      field('linkId', '已登记的点击跳转', step.linkId, {}, [['', t('请选择跳转')], ...links]);
    } else if (type === 'system_key') field('key', '设备按键', step.key ?? 'back', {}, translated(keys));
    else if (type === 'hdc') {
      field('command', '命令', step.command ?? 'device_model', {}, translated(commands));
      const component = { maxLength: 200, pattern: '[A-Za-z_][A-Za-z0-9_.]{0,199}' };
      field('bundleName', '应用包名', step.bundleName, component);
      field('abilityName', 'Ability 名称', step.abilityName ?? 'EntryAbility', component);
    }
    field('label', '步骤备注（选填）', step.label, { maxLength: 80, required: false });

    function describe() {
      if (type === 'hdc') {
        const command = inputs.get('command').input.value;
        inputs.get('bundleName').label.hidden = !['start_app', 'stop_app'].includes(command);
        inputs.get('abilityName').label.hidden = command !== 'start_app';
      }
      const details = [];
      for (const [key, { input, label, choices }] of inputs) {
        if (label.hidden || !input.value) continue;
        if (key === 'label') details.unshift(input.value);
        else if (choices) details.push(choices.find(([id]) => id === input.value)?.[1] ?? input.value);
        else if (key === 'points') details.push(t('{count} 个轨迹点', { count: input.value.trim().split('\n').length }));
        else if (key.endsWith('Ms')) details.push(input.value + ' ms');
        else details.push(input.value);
      }
      summary.textContent = details.join(' · ');
    }

    function read() {
      const result = { type };
      for (const [key, { input, label }] of inputs) {
        if (label.hidden) continue;
        const value = input.value.trim();
        if (!value && !input.required) continue;
        if (!value || !input.checkValidity()) {
          throw new Error(t('请检查「{field}」', { field: label.firstChild.textContent }));
        }
        if (key === 'points') result.points = trajectory(value);
        else if (key === 'plugins') result.plugins = value === '[]' ? [] : value.split(/[,，]/).map(id => id.trim());
        else result[key] = input.type === 'number' ? Number(value) : value;
      }
      return result;
    }

    describe();
    expand(row, false);
    return row;
  }

  async function loadLinks() {
    if (links) return;
    const choices = new Map();
    for (const appId of appIds) {
      let data;
      try {
        data = await tablet.viewCall('listViews', { appId });
      } catch {
        libraryUnavailable = true;
        continue;
      }
      for (const link of data.links) {
        if (!link.targetId) continue;
        const name = id => views.get(id) ?? id;
        choices.set(link.linkId, [name(link.fromViewId), link.targetId, link.fromState, '→', name(link.toViewId)].filter(Boolean).join(' '));
      }
    }
    links = choices;
  }

  function showList() {
    const entries = catalog.map(entry => {
      const item = button(entry.name, action(async () => {
        if (discard()) await select(entry.sequenceId);
      }));
      item.append(node('small', t('{count} 步', { count: entry.stepCount })));
      item.setAttribute('aria-current', String(entry.sequenceId === selected?.sequenceId));
      return item;
    });
    el('list').replaceChildren(...(entries.length ? entries : [node('p', t('暂无序列'))]));
  }

  async function select(sequenceId) {
    const data = sequenceId ? await call('getSequence', { sequenceId }) : undefined;
    if (data?.steps.some(step => step.type === 'execute_step')) await loadLinks();
    rows = (data?.steps ?? []).map(makeRow);
    selected = data;
    dirty = false;
    el('name').value = data?.name ?? '';
    el('description').value = data?.description ?? '';
    el('editor').scrollTop = 0;
    showList();
    order();
    status(libraryUnavailable ? t('视图库读取失败，仍可编辑步骤。已有视图和跳转标识将保留。') : '', libraryUnavailable);
  }

  async function refresh(preferred = selected?.sequenceId) {
    ({ sequences: catalog } = await call('listSequences'));
    const entry = catalog.find(item => item.sequenceId === preferred);
    if (dirty) {
      showList();
      if (selected && entry?.revision !== selected.revision) {
        status(t('此序列已在别处更改。已保留本地编辑，刷新可重新载入。'), true);
      }
      return;
    }
    await select((entry ?? catalog[0])?.sequenceId);
  }

  async function load() {
    links = undefined;
    libraryUnavailable = false;
    let apps = [];
    try {
      ({ apps } = await tablet.viewCall('listViewLibrary', {}));
    } catch {
      // Sequences have independent storage. View names only enrich the selectors.
      libraryUnavailable = true;
    }
    appIds = apps.map(app => app.appId);
    views = new Map(apps.flatMap(app => app.views.map(view =>
      [view.viewId, view.name + ' · ' + (app.appId === '@device' ? t('设备视图') : app.appId)])));
    await refresh();
  }

  function revision() {
    return selected ? { sequenceId: selected.sequenceId, revision: selected.revision } : {};
  }

  function save() {
    if (busy || executing || progress || !dirty || !rows.length) return;
    const name = el('name').value.trim();
    if (!name) {
      status(t('请输入序列名称'), true);
      el('name').focus();
      return;
    }
    const steps = [];
    for (const row of rows) {
      try {
        steps.push(row.read());
      } catch (error) {
        expand(row, true);
        status(t('第 {index} 步', { index: steps.length + 1 }) + ' · ' + message(error), true);
        return;
      }
    }
    return action(async () => {
      selected = await call('saveSequence', { ...revision(), name, description: el('description').value.trim(), steps });
      dirty = false;
      await refresh();
      status(t('序列已保存'));
    })();
  }

  function clearResults() {
    for (const row of rows) {
      delete row.item.dataset.state;
      row.outcome.textContent = '';
    }
  }

  function report(result) {
    const titles = {
      passed: '已执行全部步骤', failed: '执行失败', cancelled: '已停止执行', not_executed: '未执行',
      sent_unconfirmed: '操作可能已发出，请先检查设备再重试',
    };
    const { failedIndex, reason } = result;
    const failure = Number.isInteger(failedIndex);
    const parts = [
      failure && t('第 {index} 步', { index: failedIndex + 1 }),
      t(titles[result.status] ?? '执行失败'), reason,
      result.elapsedMs != null && result.elapsedMs + ' ms',
    ];
    status(parts.filter(Boolean).join(' · '), !['passed', 'cancelled'].includes(result.status));
    rows.forEach((row, index) => {
      const step = result.steps?.[index];
      row.item.dataset.state = index === failedIndex ? 'failed' : step?.status ?? '';
      row.outcome.textContent = step ? [
        step.elapsedMs != null && step.elapsedMs + ' ms', step.viewName, step.reason, step.output,
        step.truncated && t('内容已截断'),
      ].filter(Boolean).join(' · ') : '';
    });
    if (failure) rows[failedIndex]?.item.scrollIntoView({ block: 'nearest' });
  }

  async function monitor() {
    clearTimeout(timer);
    const token = ++generation;
    try {
      const state = await call('sequenceStatus');
      if (!panel.open || token !== generation) return;
      const previous = progress;
      progress = state.running ? state : undefined;
      if (progress) {
        const name = catalog.find(item => item.sequenceId === state.sequenceId)?.name;
        status([name, t('执行中'), (state.index + 1) + ' / ' + state.stepCount].filter(Boolean).join(' · '));
        if (selected?.sequenceId === state.sequenceId && !dirty &&
            (state.index !== previous?.index || state.runId !== previous?.runId)) {
          if (state.runId !== previous?.runId) clearResults();
          rows.forEach((row, index) => {
            row.item.dataset.state = index === state.index ? 'running' : index < state.index ? 'passed' : '';
          });
          rows[state.index]?.item.scrollIntoView({ block: 'nearest' });
        }
      } else if (previous && !executing) {
        if (!dirty && state.lastRun?.sequenceId === selected?.sequenceId && state.lastRun?.runId === previous.runId) {
          report(state.lastRun);
        } else status('');
      }
    } catch (error) {
      if (panel.open && token === generation) status(message(error), true);
    } finally {
      if (panel.open && token === generation) {
        controls();
        timer = setTimeout(monitor, executing || progress ? 350 : 1500);
      }
    }
  }

  async function run() {
    if (dirty || !selected || busy || progress || executing) return;
    executing = true;
    controls();
    status(t('执行中'));
    clearResults();
    try {
      const result = call('runSequence', revision());
      void monitor();
      report(await result);
    } catch (error) {
      status(message(error), true);
    } finally {
      executing = false;
      progress = undefined;
      controls();
      if (panel.open) void monitor();
    }
  }

  el('open').addEventListener('click', async () => {
    panel.showModal();
    await action(load)();
    await monitor();
  });
  el('refresh').addEventListener('click', action(async () => {
    if (!discard()) return;
    dirty = false;
    await load();
  }));
  el('new').addEventListener('click', action(async () => {
    if (discard()) await select();
  }));
  el('name').addEventListener('input', change);
  el('description').addEventListener('input', change);
  el('add').addEventListener('click', action(async () => {
    if (rows.length >= 128) return;
    const type = el('type').value;
    if (type === 'execute_step') {
      await loadLinks();
      if (!links.size) return status(t('没有可执行的跳转，请先在视图库登记点击跳转。'), true);
    }
    const row = makeRow({ type });
    rows.push(row);
    change();
    order();
    expand(row, true);
  }));
  el('save').addEventListener('click', save);
  el('run').addEventListener('click', run);
  el('stop').addEventListener('click', async () => {
    if (!progress?.runId) return;
    try {
      await call('stopSequence', { runId: progress.runId });
      await monitor();
    } catch (error) { status(message(error), true); }
  });
  el('remove').addEventListener('click', action(async () => {
    if (!selected || !window.confirm(t('删除步骤序列「{name}」？', { name: selected.name }))) return;
    await call('removeSequence', revision());
    dirty = false;
    await refresh();
    status(t('序列已删除'));
  }));
  function close() {
    if (busy || !discard()) return;
    dirty = false;
    progress = undefined;
    clearTimeout(timer);
    generation++;
    panel.close();
  }
  el('close').addEventListener('click', close);
  panel.addEventListener('cancel', event => { event.preventDefault(); close(); });
  tablet.sequenceChanged(() => panel.open && action(() => refresh())());
})();
