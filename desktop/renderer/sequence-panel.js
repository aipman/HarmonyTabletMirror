'use strict';

(() => {
  const el = name => document.getElementById('sequence-' + name);
  const call = (name, args = {}) => tablet.sequenceCall(name, args);
  const panel = el('panel');
  const preview = createSequencePreview(el, readRegion, expand, selectItem);
  const types = {
    recognize_view: '识别视图', assert_frame: '画面断言', tap: '点击', swipe: '持续移动', long_press: '长按',
    wait: '等待', execute_step: '验证点击', system_key: '系统按键', hdc: 'HDC 操作',
  };
  const keys = { back: '返回', home: '主页', recent: '最近任务', volumeUp: '音量 +', volumeDown: '音量 −', power: '电源' };
  const commands = { device_model: '设备型号', list_apps: '应用列表', start_app: '启动应用', stop_app: '停止应用' };
  const textOps = { contains: '包含', equals: '完全匹配', not_contains: '不包含' };
  let catalog = [];
  let selected;
  let rows = [];
  let views = new Map();
  let links;
  let appIds = [];
  let libraryUnavailable = false;
  let resume = false;
  let dirty = false;
  let busy = false;
  let reloadPending = false;
  let executing = false;
  let progress;
  let timer;
  let generation = 0;

  function inEditor(target) {
    return (target.kind === 'sequence' || target.kind === 'step') &&
      target.sequenceId === selected?.sequenceId && target.revision === selected?.revision;
  }

  function mark(item, active, button) {
    if (active) item.dataset.userSelected = 'true';
    else delete item.dataset.userSelected;
    button?.setAttribute('aria-pressed', String(active));
  }

  function markCatalog() {
    for (const item of el('list').children) {
      const { sequenceId } = item.dataset;
      if (sequenceId) mark(item, userSelection.has({ kind: 'sequence', sequenceId }), item);
    }
  }

  function markSelection() {
    markCatalog();
    const sequenceId = selected?.sequenceId;
    mark(el('picker'), userSelection.has({ kind: 'sequence', sequenceId }), el('picker'));
    rows.forEach((row, stepIndex) => {
      const step = { kind: 'step', sequenceId, stepIndex };
      mark(row.item, userSelection.has(step), row.heading);
      row.checks?.forEach((check, checkIndex) => {
        mark(check.item, userSelection.has({ ...step, checkIndex }), check.number);
      });
    });
    preview.markSelection();
  }
  userSelection.watch(markSelection);

  function reference(row, check) {
    const stepIndex = row && rows.indexOf(row);
    const checkIndex = check && row.checks.indexOf(check);
    if (stepIndex === -1 || checkIndex === -1) return null;
    const target = { kind: row ? 'step' : 'sequence', ...revision(), dirty: dirty || !selected };
    const labels = [];
    if (row) {
      target.stepIndex = stepIndex;
      labels.push(t('第 {index} 步', { index: stepIndex + 1 }));
    }
    if (check) {
      target.checkIndex = checkIndex;
      labels.push(t('检查项 {index}', { index: checkIndex + 1 }));
    }
    if (target.dirty) labels.push(t('未保存'));
    labels.push(selected?.name ?? t('新建序列'));
    return { target, name: labels.join(' / ') };
  }

  function selectItem(row, check) {
    const item = reference(row, check);
    if (item) userSelection.toggle(item.target, item.name);
  }

  // Bind to editor nodes before a mutation. Recompute positions in one pass,
  // including swapped steps, without restoring references removed in chat.
  function captureSelection() {
    const bindings = new Map();
    for (const target of userSelection.items()) {
      if (!inEditor(target)) continue;
      const row = rows[target.stepIndex];
      bindings.set(target, { row, check: row?.checks?.[target.checkIndex] });
    }
    return () => userSelection.map(target => {
      const binding = bindings.get(target);
      if (!binding) return;
      if ((target.kind === 'step' && !binding.row) || (target.checkIndex != null && !binding.check)) return null;
      return reference(binding.row, binding.check);
    });
  }

  function node(tag, text = '') {
    const item = document.createElement(tag);
    item.textContent = text;
    return item;
  }

  function bindReference(item, task, toggle) {
    item.dataset.referenceTarget = 'true';
    item.title = t('按住 Control 或 Ctrl 点击可引用到对话');
    item.addEventListener('click', event => isReferenceClick(event) ? toggle() : task());
  }

  function button(text, task, toggle) {
    const item = node('button', text);
    item.type = 'button';
    if (toggle) bindReference(item, task, toggle);
    else item.addEventListener('click', task);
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
    el('import').disabled = el('export').disabled = el('manage').disabled = locked || dirty;
    el('save').disabled = locked || !dirty || !rows.length;
    el('run').disabled = locked || dirty || !selected;
    el('remove').disabled = locked || !selected;
    el('stop').disabled = !progress?.runId;
    el('close').disabled = busy;
    el('add').disabled = rows.length >= 128;
  }

  function change(rebind) {
    if (!dirty) {
      rebind ??= captureSelection();
      clearResults();
      dirty = true;
      controls();
    }
    rebind?.();
    status(t('请先保存更改，再执行、导入或导出。'));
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
        if (reloadPending) {
          reloadPending = false;
          if (!panel.hidden) await action(() => load())();
        }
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
    preview.refresh();
    markSelection();
    controls();
  }

  function expand(row, open, checkIndex = 0) {
    row.fields.hidden = !open;
    row.heading.setAttribute('aria-expanded', String(open));
    if (open) {
      preview.show(row, checkIndex, true);
      row.item.scrollIntoView({ block: 'nearest' });
    } else if (preview.active(row)) preview.clear();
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

  function formFields(fields, onInput) {
    const inputs = new Map();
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
      inputs.set(key, { input, label, title, choices });
      input.addEventListener('input', onInput);
      return input;
    }
    function read() {
      const result = {};
      for (const [key, { input, label, title }] of inputs) {
        if (label.hidden) continue;
        const value = input.value.trim();
        if (!input.checkValidity() || (!value && input.required)) {
          throw new Error(t('请检查「{field}」', { field: t(title) }));
        }
        if (!value) continue;
        if (key === 'points') result.points = trajectory(value);
        else if (key === 'plugins') result.plugins = value === '[]' ? [] : value.split(/[,，]/).map(id => id.trim());
        else result[key] = input.type === 'number' ? Number(value) : value;
      }
      return result;
    }
    return { inputs, field, read };
  }

  function readRegion(value) {
    const parts = value.split(/[\s,，]+/);
    const [x, y, width, height] = parts.map(Number);
    if (parts.length !== 4 || !parts.every(n => n && +n >= 0 && +n <= 1) ||
        width <= 0 || height <= 0 || x + width > 1 + 1e-9 || y + height > 1 + 1e-9) {
      throw new Error(t('区域必须为画面内的 x, y, 宽, 高，宽高均大于 0。'));
    }
    return { x, y, width, height };
  }

  function makeCheck(check, edit, remove) {
    const item = node('div');
    item.className = 'sequence-check';
    const bar = node('div');
    bar.className = 'sequence-bar';
    const number = node('strong');
    const drop = button(t('删除检查项'), remove);
    drop.className = 'view-remove';
    bar.append(number, drop);
    item.append(bar);
    const { inputs, field, read } = formFields(item, () => { display(); edit(); });
    const kind = field('kind', '检查类型', check.kind ?? 'text', {}, translated({ text: '文字识别', color: '颜色' }));
    const op = field('op', '文字匹配方式', check.op ?? 'contains', {}, translated(textOps));
    const expected = field('expected', '预期值', check.expected, { rows: 1, maxLength: 160 });
    const r = check.region;
    const region = field('region', '区域 x, y, 宽, 高（0–1）', r && [r.x, r.y, r.width, r.height].join(', '));
    inputs.get('region').label.className = 'sequence-wide';
    field('caseId', '用例 ID（选填）', check.caseId, { required: false, maxLength: 120 });
    const more = node('details');
    more.className = 'sequence-wide';
    more.append(node('summary', t('识别参数与备注')));
    const params = node('div');
    params.className = 'sequence-check-options';
    more.append(params);
    item.append(more);
    const extra = formFields(params, edit);
    extra.field('language', '识别语言', check.language ?? 'chi_sim', {}, translated({ chi_sim: '简体中文', eng: '英文' }));
    extra.field('textMode', '文字布局', check.textMode ?? 'sparse', {}, translated({ sparse: '分散文字', line: '单行文字' }));
    const ratio = { type: 'number', min: 0, max: 1, step: 'any', required: false };
    extra.field('minConfidence', '最低置信度（0–1）', check.minConfidence, { ...ratio, placeholder: '0.55' });
    extra.field('tolerance', '颜色容差（0–255）', check.tolerance,
      { type: 'number', min: 0, max: 255, required: false, placeholder: '30' });
    extra.field('minRatio', '最低颜色占比（0–1）', check.minRatio, { ...ratio, placeholder: '0.05' });
    extra.field('label', '检查项备注（选填）', check.label, { required: false, maxLength: 80 });
    function display() {
      const color = kind.value === 'color';
      inputs.get('op').label.hidden = color;
      expected.placeholder = color ? '#RRGGBB' : t('要检查的文字');
      region.required = color;
      region.placeholder = color ? '0, 0, 1, 1' : t('留空检查整幅画面');
      for (const key of ['language', 'textMode', 'minConfidence']) extra.inputs.get(key).label.hidden = color;
      for (const key of ['tolerance', 'minRatio']) extra.inputs.get(key).label.hidden = !color;
    }
    display();
    return { item, number, drop, expected, region, kind, describe() {
      const option = (name, fallback) => extra.inputs.get(name).input.value || fallback;
      if (kind.value === 'color') {
        return t('{color} · 占比 ≥ {ratio}% · 容差 ±{tolerance}', {
          color: expected.value.trim(), ratio: Number((option('minRatio', 0.05) * 100).toFixed(6)),
          tolerance: option('tolerance', 30),
        });
      }
      return t(textOps[op.value]) + ' “' + expected.value + '” · ' +
        t('置信度 ≥ {value}', { value: option('minConfidence', 0.55) });
    }, read() {
      const result = read();
      if (result.region) result.region = readRegion(result.region);
      if (result.kind === 'color' && !/^#[0-9a-f]{6}$/i.test(result.expected)) {
        throw new Error(t('预期颜色必须为 #RRGGBB。'));
      }
      try {
        const options = extra.read();
        if (options.minRatio === 0) throw new Error(t('最低颜色占比必须大于 0。'));
        return { ...result, ...options };
      } catch (error) {
        more.open = true;
        throw error;
      }
    } };
  }

  function frameChecks(step, initial, edit) {
    const checks = [];
    step.checks = checks;
    const list = node('div');
    list.className = 'sequence-checks sequence-wide';
    const add = button(t('添加检查项'), () => {
      if (checks.length < 16) {
        append({});
        update();
        edit();
        preview.show(step, checks.length - 1);
        checks.at(-1).expected.focus();
      }
    });
    function append(check) {
      const locate = () => preview.show(step, checks.indexOf(row), true);
      const row = makeCheck(check, () => {
        edit();
        preview.show(step, checks.indexOf(row));
      }, () => {
        if (checks.length < 2) return;
        const rebind = captureSelection();
        const index = checks.indexOf(row);
        checks.splice(index, 1);
        update();
        edit(rebind);
        preview.show(step, Math.min(index, checks.length - 1));
      });
      row.item.addEventListener('focusin', locate);
      bindReference(row.number, locate, () => selectItem(step, row));
      row.number.setAttribute('role', 'button');
      row.number.tabIndex = 0;
      row.number.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        locate();
      });
      checks.push(row);
    }
    function update() {
      add.disabled = checks.length >= 16;
      list.replaceChildren(...checks.map((row, i) => {
        row.number.textContent = t('检查项 {index}', { index: i + 1 });
        row.drop.disabled = checks.length === 1;
        return row.item;
      }));
    }
    (initial ?? [{}]).forEach(append);
    update();
    step.fields.append(list, add);
    return {
      describe: () => [t('{count} 项断言', { count: checks.length }), checks[0].expected.value].filter(Boolean).join(' · '),
      read: () => checks.map(row => {
        try { return row.read(); } catch (error) {
          throw new Error(row.number.textContent + ' · ' + message(error));
        }
      }),
    };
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
    const toggleFields = () => expand(row, fields.hidden);
    const toggleReference = () => selectItem(row);
    const heading = button(t(types[type]), toggleFields, toggleReference);
    bindReference(number, toggleFields, toggleReference);
    heading.className = 'sequence-select';
    const summary = node('small');
    heading.append(summary);
    const outcome = node('small');
    outcome.className = 'sequence-result';
    const row = { item, number, heading, fields, outcome, read };
    const edit = rebind => { describe(); change(rebind); };
    const { inputs, field, read: readFields } = formFields(fields, () => edit());
    let checks;
    const move = direction => {
      const rebind = captureSelection();
      const index = rows.indexOf(row);
      rows.splice(index, 1);
      rows.splice(index + direction, 0, row);
      change(rebind);
      order();
      item.scrollIntoView({ block: 'nearest' });
    };
    row.up = button('↑', () => move(-1));
    row.down = button('↓', () => move(1));
    row.up.title = t('上移');
    row.down.title = t('下移');
    const remove = button(t('删除'), () => {
      if (preview.active(row)) preview.clear();
      const rebind = captureSelection();
      rows.splice(rows.indexOf(row), 1);
      change(rebind);
      order();
    });
    remove.className = 'view-remove';
    bar.append(number, heading, row.up, row.down, remove);
    item.append(bar, fields, outcome);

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
    else if (type === 'recognize_view' || type === 'assert_frame') {
      if (type === 'recognize_view') {
        field('viewId', '预期视图', step.viewId, { required: false }, [['', t('任意唯一命中的视图')], ...views]);
      }
      field('timeoutMs', '等待上限（毫秒，0 表示单次）', step.timeoutMs ?? 0, { type: 'number', min: 0, max: 30000 });
      if (type === 'assert_frame') checks = frameChecks(row, step.checks, edit);
      else field('plugins', '插件 ID（逗号分隔，[] 仅视觉）', step.plugins?.length ? step.plugins.join(', ') : (step.plugins ? '[]' : ''),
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
      const details = checks ? [checks.describe()] : [];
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
      return { type, ...readFields(), ...(checks && { checks: checks.read() }) };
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

  function picker(open) {
    el('catalog').hidden = !open;
    el('picker').setAttribute('aria-expanded', String(open));
    el('editor').inert = el('inspector').inert = open;
    if (open) {
      el('search').value = '';
      showList();
      el('search').focus();
    }
  }

  function showList() {
    const query = el('search').value.trim().toLowerCase();
    el('picker').textContent = selected?.name || t('选择序列');
    el('picker').title = el('picker').textContent + '\n' + t('按住 Control 或 Ctrl 点击可引用到对话');
    const entries = catalog.filter(entry => entry.name.toLowerCase().includes(query)).map(entry => {
      const item = button(entry.name, action(async () => {
        if (!discard()) return;
        await select(entry.sequenceId);
      }), () => {
        // Referencing another sequence must not replace the active editor or discard a draft.
        if (entry.sequenceId === selected?.sequenceId) return selectItem();
        const { sequenceId, revision } = entry;
        userSelection.toggle({ kind: 'sequence', sequenceId, revision, dirty: false }, entry.name);
      });
      item.dataset.sequenceId = entry.sequenceId;
      item.append(node('small', t('{count} 步', { count: entry.stepCount })));
      item.setAttribute('aria-current', String(entry.sequenceId === selected?.sequenceId));
      return item;
    });
    el('list').replaceChildren(...(entries.length ? entries : [node('p', query ? t('没有匹配的序列') : t('暂无序列'))]));
    markCatalog();
  }

  async function select(sequenceId) {
    const data = sequenceId ? await call('getSequence', { sequenceId }) : undefined;
    if (data?.steps.some(step => step.type === 'execute_step')) await loadLinks();
    userSelection.prune(target => (inEditor(target) && target.dirty) ||
      (data && target.sequenceId === data.sequenceId && target.revision !== data.revision));
    preview.clear();
    picker(false);
    rows = (data?.steps ?? []).map(makeRow);
    selected = data;
    dirty = false;
    el('name').value = data?.name ?? '';
    el('description').value = data?.description ?? '';
    el('editor').scrollTop = 0;
    showList();
    order();
    const target = userSelection.items().findLast(item => item.kind === 'step' && inEditor(item));
    const row = target && rows[target.stepIndex];
    preview.show(row ?? rows.find(entry => entry.checks), target?.checkIndex ?? 0, true);
    row?.item.scrollIntoView({ block: 'nearest' });
    status(libraryUnavailable ? t('视图库读取失败，仍可编辑步骤。已有视图和跳转标识将保留。') : '', libraryUnavailable);
  }

  function detachDraft() {
    const rebind = captureSelection();
    selected = undefined;
    rebind();
    status(t('此序列已删除，当前内容可另存为新序列。'), true);
  }

  async function refresh(preferred = selected?.sequenceId, reuse = false) {
    ({ sequences: catalog } = await call('listSequences'));
    const revisions = new Map(catalog.map(item => [item.sequenceId, item.revision]));
    userSelection.prune(target => (target.kind === 'sequence' || target.kind === 'step') &&
      !target.dirty && revisions.get(target.sequenceId) !== target.revision);
    const entry = catalog.find(item => item.sequenceId === preferred);
    if (dirty || (reuse && selected && entry?.revision === selected.revision)) {
      if (dirty && selected && !entry) detachDraft();
      showList();
      if (selected && entry?.revision !== selected.revision) {
        status(t('此序列已在别处更改。已保留本地编辑，刷新可重新载入。'), true);
      }
      return;
    }
    await select((entry ?? catalog[0])?.sequenceId);
  }

  async function load(reuse = false) {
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
    await refresh(selected?.sequenceId, reuse);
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
      const rebind = captureSelection();
      selected = await call('saveSequence', { ...revision(), name, description: el('description').value.trim(), steps });
      dirty = false;
      rebind();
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

  function checkResult(check) {
    const color = check.kind === 'color';
    const expected = color ? check.expected + ' ≥ ' + check.minRatio
      : t(textOps[check.op ?? 'contains']) + ' “' + check.expected + '”';
    const actual = color ? check.actual : '“' + (check.actual ?? '') + '”';
    return [t('检查项 {index}', { index: check.index + 1 }), check.caseId, check.label,
      t(check.status === 'passed' ? '断言通过' : '断言失败'),
      t('预期 {value}', { value: expected }), t('实测 {value}', { value: actual }),
      check.confidence != null && t('置信度 {value}', { value: check.confidence }), check.reason,
    ].filter(Boolean).join(' · ');
  }

  function report(result) {
    const titles = {
      passed: '已执行全部步骤', failed: '执行失败', cancelled: '已停止执行', not_executed: '未执行',
      sent_unconfirmed: '操作可能已发出，请先检查设备再重试',
    };
    const { failedIndex, reason, assertionSummary } = result;
    const failure = Number.isInteger(failedIndex);
    const parts = [
      failure && t('第 {index} 步', { index: failedIndex + 1 }),
      t(titles[result.status] ?? '执行失败'), reason,
      assertionSummary && t('断言通过 {passed}，失败 {failed}，未检查 {skipped}', assertionSummary),
      result.elapsedMs != null && result.elapsedMs + ' ms',
    ];
    status(parts.filter(Boolean).join(' · '), !['passed', 'cancelled'].includes(result.status));
    rows.forEach((row, index) => {
      const step = result.steps?.[index];
      row.item.dataset.state = index === failedIndex ? 'failed' : step?.status ?? '';
      const summary = step ? [
        step.elapsedMs != null && step.elapsedMs + ' ms', step.viewName, step.reason, step.output,
        step.truncated && t('内容已截断'),
      ].filter(Boolean).join(' · ') : '';
      // Show failed checks first even when a long batch overflows the result area.
      const checks = [...(step?.checks ?? [])].sort((a, b) => Number(a.status === 'passed') - Number(b.status === 'passed'));
      row.outcome.textContent = [summary, ...checks.map(checkResult)].filter(Boolean).join('\n');
    });
    if (failure) {
      const failed = result.steps?.[failedIndex]?.checks?.find(check => check.status === 'failed');
      preview.show(rows[failedIndex], failed?.index ?? 0, true);
      if (!panel.hidden) rows[failedIndex]?.item.scrollIntoView({ block: 'nearest' });
    } else {
      preview.show(rows[result.steps?.length - 1]);
    }
  }

  async function monitor() {
    clearTimeout(timer);
    const token = ++generation;
    try {
      const state = await call('sequenceStatus');
      if (panel.hidden || token !== generation) return;
      const previous = progress;
      progress = state.running ? state : undefined;
      if (progress) {
        if (!el('catalog').hidden) picker(false);
        const name = state.sequenceId ? catalog.find(item => item.sequenceId === state.sequenceId)?.name : t('临时步骤');
        status([name, t('执行中'), (state.index + 1) + ' / ' + state.stepCount].filter(Boolean).join(' · '));
        if (selected && selected.sequenceId === state.sequenceId && !dirty &&
            (state.index !== previous?.index || state.runId !== previous?.runId)) {
          if (state.runId !== previous?.runId) clearResults();
          rows.forEach((row, index) => {
            row.item.dataset.state = index === state.index ? 'running' : index < state.index ? 'passed' : '';
          });
          preview.show(rows[state.index], 0, true);
          rows[state.index]?.item.scrollIntoView({ block: 'nearest' });
        } else if (state.sequenceId !== selected?.sequenceId || dirty) {
          preview.clear();
        }
      } else if (previous && !executing) {
        if (!dirty && selected && state.lastRun?.sequenceId === selected.sequenceId && state.lastRun.runId === previous.runId) {
          report(state.lastRun);
        } else status('');
      }
    } catch (error) {
      if (!panel.hidden && token === generation) status(message(error), true);
    } finally {
      if (!panel.hidden && token === generation) {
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
    picker(false);
    preview.clear();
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
      if (!panel.hidden) void monitor();
    }
  }

  el('search').placeholder = t('搜索序列');
  for (const name of ['manage', 'import', 'export', 'refresh', 'close']) el(name).title = el(name).textContent.trim();
  el('search').addEventListener('input', showList);
  bindReference(el('picker'), () => picker(el('catalog').hidden), () => {
    if (selected || dirty) selectItem();
  });
  panel.addEventListener('sidebar-show', async () => {
    preview.layout();
    // A tab switch keeps the active check, editor nodes and run results.
    // Still refresh the catalog so another client's revision is detected.
    await action(() => load(resume))();
    resume = true;
    if (!panel.hidden) await monitor();
  });
  panel.addEventListener('sidebar-hide', () => {
    clearTimeout(timer);
    generation++;
    picker(false);
    preview.layout();
  });
  el('refresh').addEventListener('click', action(async () => {
    if (!discard()) return;
    dirty = false;
    await load();
  }));
  el('export').addEventListener('click', action(async () => {
    const result = await tablet.exportLibrary('sequences');
    if (result) status(t('已将 {views} 个视图和 {sequences} 条步骤序列导出到同一个数据库文件。', result.counts));
  }));
  el('import').addEventListener('click', action(async () => {
    const result = await tablet.importLibrary('sequences');
    if (!result) return;
    if (!Object.values(result.counts).some(Boolean)) return status(t('没有需要新增的内容。'));
    await load();
    status(t('已合并导入。分组 {groups} · 视图 {views} · 跳转 {links} · 序列 {sequences}', result.counts));
  }));
  el('new').addEventListener('click', action(async () => {
    if (!discard()) return;
    await select();
  }));
  for (const key of ['name', 'description']) el(key).addEventListener('input', () => {
    change();
  });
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
    resume = false;
    userSelection.prune(target => inEditor(target) && target.dirty);
    dirty = false;
    progress = undefined;
    preview.clear();
    sidebar.close();
  }
  el('close').addEventListener('click', close);
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (!el('catalog').hidden) {
      picker(false);
      el('picker').focus();
    } else close();
  });
  // A bulk edit can affect the open sequence and its view selectors in
  // separate notifications. Reload both once the current refresh completes.
  tablet.viewLibraryChanged(change => {
    resume = false;
    if (panel.hidden || change?.viewId) return;
    if (busy) reloadPending = true;
    else return action(() => load())();
  });
  tablet.sequenceChanged(change => {
    if (change?.removedSequenceIds) {
      const deleted = new Set(change.removedSequenceIds);
      if (dirty && selected && deleted.has(selected.sequenceId)) detachDraft();
      userSelection.prune(target => !target.dirty && deleted.has(target.sequenceId));
    }
    if (!panel.hidden) return action(() => refresh())();
    if (change?.sequenceId) userSelection.prune(target => !target.dirty && target.sequenceId === change.sequenceId &&
      (change.removed || target.revision !== change.revision));
  });
})();
