'use strict';

(() => {
  const element = id => document.getElementById('view-' + id);
  const panel = element('panel');
  const canvas = element('sample');
  const context = canvas.getContext('2d');
  const preset = new Map();
  let image;
  let reference;
  let apps = [];
  let recognizedViews = new Map();
  let partial = false;
  let trail = [];
  let dragging;
  let pending = false;
  let refreshRequested = false;

  const value = id => element(id).value.trim();
  const call = (method, args = {}) => tablet.viewCall(method, args);
  const selected = () => trail.at(-1)?.view;
  const activeApp = () => apps.find(app => app.appId === value('app'));
  const feature = () => selected()?.features.find(item => item.featureId === value('feature'));
  const option = (text, value) => new Option(text, value);

  function number(value) {
    return Math.round(value * 10000) / 10000;
  }

  function parseRegion(id) {
    const text = value(id);
    if (!text) return undefined;
    const parts = text.split(/[,，\s]+/).map(Number);
    const [x, y, width, height] = parts;
    if (parts.length !== 4 || parts.some(item => !Number.isFinite(item)) ||
        x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1.000000001 || y + height > 1.000000001) {
      throw new Error(t('请填写画面范围内的四个归一化坐标'));
    }
    return { x, y, width, height };
  }

  function draw(outline) {
    if (!image) return;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    function box(region, color) {
      if (!region) return;
      context.strokeStyle = color;
      context.lineWidth = Math.max(2, canvas.width / 260);
      context.strokeRect(region.x * canvas.width, region.y * canvas.height, region.width * canvas.width, region.height * canvas.height);
    }
    try {
      box(parseRegion('searchRegion'), '#ffc86d');
      box(parseRegion('region'), '#a1efd7');
    } catch { /* The user may still be entering a coordinate. */ }
    box(outline, '#a9bbff');
  }

  function point(event) {
    const bounds = canvas.getBoundingClientRect();
    const ratio = (value, origin, size) => Math.min(1, Math.max(0, (value - origin) / size));
    return { x: ratio(event.clientX, bounds.left, bounds.width), y: ratio(event.clientY, bounds.top, bounds.height) };
  }

  function rectangle(a, b) {
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
  }

  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || dragging || pending) return;
    canvas.setPointerCapture(event.pointerId);
    dragging = { id: event.pointerId, point: point(event) };
  });
  canvas.addEventListener('pointermove', event => {
    if (dragging?.id === event.pointerId) draw(rectangle(dragging.point, point(event)));
  });
  canvas.addEventListener('pointerup', event => {
    if (dragging?.id !== event.pointerId) return;
    const rect = rectangle(dragging.point, point(event));
    dragging = null;
    if (rect.width * canvas.width >= 3 && rect.height * canvas.height >= 3) {
      const x = number(rect.x);
      const y = number(rect.y);
      element(value('region-mode')).value = [x, y, Math.min(number(rect.width), number(1 - x)),
        Math.min(number(rect.height), number(1 - y))].join(', ');
    }
    draw();
  });
  canvas.addEventListener('lostpointercapture', () => {
    if (!dragging) return;
    dragging = null;
    draw();
  });

  for (const id of ['region', 'searchRegion']) element(id).addEventListener('input', () => draw());

  function algorithms(available) {
    for (const item of available) preset.set(item.kind, item.defaults);
    element('kind').replaceChildren(...available.map(item => option(viewFeatureLabel(item.kind), item.kind)));
    updateKind();
  }

  function updateKind() {
    const kind = value('kind');
    element('threshold').value = preset.get(kind)?.threshold ?? '';
    element('template-options').hidden = kind !== 'template';
    element('text-options').hidden = kind !== 'text';
  }

  function groupOptions() {
    return [option(t('未分组'), ''), ...(activeApp()?.groups ?? []).map(group => option(group.name, group.groupId))];
  }

  function updateGroupActions() {
    const hasGroup = !!value('group');
    element('rename-group').disabled = !hasGroup;
    element('remove-group').disabled = !hasGroup;
  }

  function refreshGroups(groupId = value('group')) {
    element('group').replaceChildren(...groupOptions());
    if ([...element('group').options].some(item => item.value === groupId)) element('group').value = groupId;
    updateGroupActions();
    syncQuickRecognition();
  }

  function syncQuickRecognition() {
    const paused = !previewPaused.hidden;
    element('capture').disabled = paused;
    element('recognize').disabled = paused || !value('app');
    element('quick-recognize').disabled = paused || pending || !apps.some(app => app.views.length);
  }
  window.addEventListener('preview-changed', syncQuickRecognition);

  function renderTree(focusLast = false) {
    browser.render({ apps, appId: trail[0]?.view.appId ?? value('app'), trail, matches: recognizedViews, partial, focusLast });
    inspector.sync(selected());
    browser.markSelection(userSelection.has);
  }

  function chooseApp(appId) {
    element('app').value = appId;
    trail = [];
    refreshGroups('');
    renderDetails();
    renderTree(true);
  }

  async function openPanel() {
    panel.showModal();
    if (!preset.size) {
      algorithms((await call('listFeatureAlgorithms')).algorithms);
      loadFeature();
    }
  }

  function viewReference(view, item) {
    const app = view.appId === '@device' ? t('设备视图') : view.appId;
    const target = { kind: 'view', viewId: view.viewId };
    const label = [app, view.name];
    if (item) {
      target.featureId = item.featureId;
      label.push(item.targetId, '#' + (view.features.indexOf(item) + 1) + ' ' + viewFeatureLabel(item.kind));
    }
    return { target, name: label.filter(Boolean).join(' / ') };
  }

  function selectView(view, item) {
    if (!view) return;
    const entry = viewReference(view, item);
    userSelection.toggle(entry.target, entry.name);
  }

  function markEditor() {
    const viewId = selected()?.viewId;
    const featureId = value('feature');
    if (viewId) element('selection').dataset.referenceTarget = 'true';
    else delete element('selection').dataset.referenceTarget;
    if (viewId && featureId) element('feature').dataset.referenceTarget = 'true';
    else delete element('feature').dataset.referenceTarget;
    if (viewId && userSelection.has({ kind: 'view', viewId })) element('selection').dataset.userSelected = 'true';
    else delete element('selection').dataset.userSelected;
    if (viewId && featureId && userSelection.has({ kind: 'view', viewId, featureId })) element('feature').dataset.userSelected = 'true';
    else delete element('feature').dataset.userSelected;
  }

  const edit = run(async (viewId, featureId) => {
    if (viewId !== selected()?.viewId) {
      const index = trail.findIndex(item => item.view.viewId === viewId);
      await showView(viewId, { parents: trail.slice(0, index) });
    }
    await openPanel();
    if (featureId) {
      refreshFeatures(featureId);
      element('feature').focus();
    }
  });
  const inspector = createFeatureInspector({ call, edit });
  const browser = createViewBrowser({
    selectView,
    chooseApp: run(chooseApp),
    chooseView: run(viewId => showView(viewId, { parents: [] })),
    register: run(async (appId, name) => {
      chooseApp(appId);
      element('name').value = name;
      await openPanel();
      element(appId ? 'name' : 'app').focus();
    }),
    edit, inspect: inspector.show,
    followLink: run(async (index, viewId) => {
      const ancestors = trail.slice(0, index + 1);
      const existing = ancestors.findIndex(item => item.view.viewId === viewId);
      await showView(viewId, { parents: existing < 0 ? ancestors : ancestors.slice(0, existing) });
    }),
  });
  userSelection.watch(() => {
    browser.markSelection(userSelection.has);
    markEditor();
  });

  function choices(id, label, values, preferred = value(id)) {
    const select = element(id);
    select.replaceChildren(option(t(label), ''), ...values.map(item => option(item, item)));
    if (values.includes(preferred)) select.value = preferred;
  }

  function linkChecks(resetDestination = false) {
    const targetId = value('link-target');
    const destination = apps.flatMap(app => app.views).find(view => view.viewId === value('link-destination'));
    const sameView = destination && destination.viewId === selected()?.viewId;
    const source = selected()?.targets.find(item => item.targetId === targetId);
    const targets = destination?.targets ?? [];
    element('link-checks').hidden = !targetId;
    choices('link-state', '不限状态', source?.states ?? []);
    choices('link-expect', '仅验证视图', targets.filter(item => !item.draft).map(item => item.targetId),
      sameView ? targetId : resetDestination ? '' : value('link-expect'));
    element('link-expect').disabled = sameView;
    const expected = targets.find(item => item.targetId === value('link-expect'));
    choices('link-expect-state', '不限状态', expected?.states ?? [], resetDestination ? '' : value('link-expect-state'));
    element('link-expect-state').disabled = !expected?.states.length;
    element('link-state').disabled = !source?.states.length;
    element('link').disabled = !!sameView && !targetId;
    element('link').textContent = t(targetId ? '保存点击跳转' : '关联视图');
  }

  function linkOptions(view, preserve) {
    const destination = element('link-destination');
    const previous = preserve ? destination.value : '';
    destination.replaceChildren();
    for (const app of apps) {
      const group = document.createElement('optgroup');
      group.label = app.appId === '@device' ? t('设备视图') : app.appId;
      for (const item of app.views) {
        if (item.viewId !== view?.viewId) group.append(option(item.name, item.viewId));
      }
      if (group.childElementCount) destination.append(group);
    }
    if (view?.targets.some(item => item.states.length > 1)) {
      destination.append(option(t('当前视图（切换状态）'), view.viewId));
    }
    if ([...destination.options].some(item => item.value === previous)) destination.value = previous;
    element('link-editor').disabled = !view || !destination.options.length;
    const buttons = new Set(view?.features.filter(item => item.targetId && item.role === 'required').map(item => item.targetId));
    choices('link-target', '仅记录关系，不点击', [...buttons], preserve ? value('link-target') : '');
    if (!preserve) element('link-timeout').value = '3000';
    linkChecks(!preserve || previous !== destination.value);
  }

  function stepSummary(result) {
    const statuses = {
      passed: '已验证跳转', not_executed: '未执行点击', sent_unconfirmed: '点击已发送，未确认结果',
    };
    const reasons = {
      STALE_FRAME: '参考画面已过期', NO_NEW_FRAME: '未收到新画面', TIMEOUT: '验证超时',
      VIEW_NOT_CONFIRMED: '无法确认视图', TARGET_NOT_FOUND: '未找到按钮', AMBIGUOUS: '匹配有歧义',
      STATE_MISMATCH: '按钮状态不符', SESSION_CHANGED: '投屏会话已变化', CANCELLED: '操作已取消',
      LIBRARY_CHANGED: '试跑期间视图库已变化', EXPECTATION_NOT_MET: '未达到预期结果',
      LINK_NOT_EXECUTABLE: '该跳转不可执行', INPUT_UNAVAILABLE: '设备输入不可用', CAPTURE_FAILED: '抓取画面失败',
      BUSY: '设备忙', INPUT_FAILED: '输入失败', NO_ACTIVE_SESSION: '请先连接投屏', INVALID_ARGUMENT: '无效视图参数',
    };
    return [
      t(statuses[result.status] ?? '无法确认视图'),
      result.reason && (Object.hasOwn(reasons, result.reason) ? t(reasons[result.reason]) : result.reason),
      result.observed?.viewName && t('识别到「{name}」', { name: result.observed.viewName }),
      result.observed?.state,
      Number.isFinite(result.checkedFrames) && t('已检查 {count} 个新帧', { count: result.checkedFrames }),
      Number.isFinite(result.elapsedMs) && t('耗时 {ms} 毫秒', { ms: Math.round(result.elapsedMs) }),
      result.status === 'sent_unconfirmed' && t('请先核对设备画面，避免重复点击'),
    ].filter(Boolean).join(' · ');
  }

  function linkRow(link, title, outgoing) {
    const item = document.createElement('li');
    const heading = document.createElement('strong');
    heading.textContent = title;
    item.append(heading);
    const summary = document.createElement('span');
    summary.textContent = [
      link.action, link.targetId && t('点击「{name}」', { name: link.targetId }), link.fromState,
      link.expectTargetId && t('检查「{name}」', { name: link.expectTargetId }), link.expectState,
      link.timeoutMs && t('超时 {ms} 毫秒', { ms: link.timeoutMs }),
    ].filter(Boolean).join(' · ');
    if (summary.textContent) item.append(summary);
    const actions = document.createElement('div');
    actions.className = 'view-row view-actions';
    const button = (label, task) => {
      const control = document.createElement('button');
      control.type = 'button';
      control.textContent = t(label);
      control.addEventListener('click', run(task));
      actions.append(control);
    };
    if (outgoing && link.targetId) button('试跑跳转', async () => {
      if (!window.confirm(t('将在设备上点击「{name}」并验证跳转。继续？', { name: link.targetId }))) return;
      const result = await call('executeStep', { linkId: link.linkId });
      element('status').dataset.error = String(result.status !== 'passed');
      return [title, stepSummary(result)].join(' · ');
    });
    button('解除关联', async () => {
      if (!window.confirm(t('解除「{name}」的关联并保留两侧视图？', { name: title }))) return;
      await call('unlinkViews', { linkId: link.linkId });
      await refresh();
      return t('已解除关联');
    });
    item.append(actions);
    return item;
  }

  function renderDetails(preserveFeature = true) {
    const view = selected();
    element('editor').disabled = !view;
    element('metadata').disabled = !view;
    linkOptions(view, preserveFeature);
    element('selection').textContent = view?.name ?? t('请选择视图');
    if (!preserveFeature || document.activeElement !== element('selected-name')) element('selected-name').value = view?.name ?? '';
    if (!preserveFeature || document.activeElement !== element('type')) element('type').value = view?.viewType ?? 'page';
    if (!preserveFeature || document.activeElement !== element('description')) element('description').value = view?.description ?? '';
    element('move-group').replaceChildren(...groupOptions());
    element('move-group').value = view?.groupId ?? '';
    element('move').disabled = true;
    refreshFeatures(preserveFeature ? value('feature') : view?.features[0]?.featureId);
    const targetList = element('target-list');
    targetList.replaceChildren();
    for (const { targetId, states, point } of view?.targets ?? []) {
      const item = document.createElement('li');
      item.textContent = [targetId, ...states,
        point && [number(point.x), number(point.y)].join(', ')].filter(Boolean).join(' · ');
      targetList.append(item);
    }
    element('targets').hidden = !targetList.childElementCount;
    const linkList = element('link-list');
    linkList.replaceChildren();
    for (const link of trail.at(-1)?.links ?? []) {
      const outgoing = link.fromViewId === view.viewId;
      const otherId = outgoing ? link.toViewId : link.fromViewId;
      const app = apps.find(item => item.views.some(entry => entry.viewId === otherId));
      const name = app?.views.find(entry => entry.viewId === otherId)?.name ?? otherId;
      const context = app?.appId === '@device' ? t('设备视图') : app?.appId;
      const otherName = app && app.appId !== view.appId ? context + ' / ' + name : name;
      const title = t(outgoing ? '前往 {name}' : '来自 {name}', { name: otherName });
      linkList.append(linkRow(link, title, outgoing));
    }
    element('links').hidden = !linkList.childElementCount;
  }

  async function showView(viewId, { groupId, parents, reloadPath = false } = {}) {
    const sameView = selected()?.viewId === viewId;
    const ancestors = parents ?? (sameView ? trail.slice(0, -1) : []);
    const loadView = id => call('getViewDetails', { viewId: id });
    // A new link changes both the source and destination columns.
    trail = await Promise.all([...ancestors.map(item => reloadPath ? loadView(item.view.viewId) : item), loadView(viewId)]);
    const view = selected();
    if (!sameView) {
      for (const id of ['target', 'state', 'text', 'link-action']) element(id).value = '';
    }
    element('app').value = view.appId;
    refreshGroups(groupId ?? view.groupId ?? '');
    renderDetails(sameView);
    renderTree(!sameView || parents !== undefined);
  }

  async function refresh(preferred = selected()?.viewId, groupId = value('group')) {
    ({ apps } = await call('listViewLibrary'));
    const appIds = new Set(['@device', ...apps.map(app => app.appId)]);
    element('apps').replaceChildren(...[...appIds].map(id => option(id === '@device' ? t('设备视图') : id, id)));
    if (!value('app') && apps.length && !panel.open) element('app').value = apps[0].appId;
    const views = new Map(apps.flatMap(app => app.views.map(view => [view.viewId, { ...view, appId: app.appId }])));
    if (preferred && views.has(preferred)) {
      if (trail.some(item => !views.has(item.view.viewId))) trail = [];
      await showView(preferred, { groupId, reloadPath: true });
    } else {
      trail = [];
      refreshGroups(groupId);
      renderDetails();
      renderTree();
    }

    // Library summaries suffice for view labels. Load each off-screen parent
    // once when its selected features need validation.
    for (const { view } of trail) views.set(view.viewId, view);
    const references = userSelection.items().filter(target => target.kind === 'view');
    const parents = new Set(references.filter(target => target.featureId && views.has(target.viewId) &&
      !views.get(target.viewId).features).map(target => target.viewId));
    await Promise.all([...parents].map(async viewId => {
      const { view } = await call('getViewDetails', { viewId });
      views.set(viewId, view);
    }));
    userSelection.map(target => {
      if (!references.includes(target)) return;
      const view = views.get(target.viewId);
      if (!view) return null;
      const item = target.featureId && view.features.find(entry => entry.featureId === target.featureId);
      return target.featureId && !item ? null : viewReference(view, item);
    });
  }

  function refreshFeatures(preferred) {
    const items = selected()?.features ?? [];
    element('feature').replaceChildren(option(t('新建特征'), ''), ...items.map(item => option([
      viewFeatureLabel(item.kind), item.targetId, item.state, item.params.expectedText || item.params.color,
      item.variantOf && t('替代外观'),
      templateColorWeightText(item),
      t(hmtI18n.viewSearchModes[item.params.searchMode ?? 'auto']),
    ].filter(Boolean).join(' · '), item.featureId)));
    if (items.some(item => item.featureId === preferred)) element('feature').value = preferred;
    loadFeature();
    markEditor();
  }

  function loadFeature() {
    const item = feature();
    const params = item?.params;
    for (const id of ['test', 'variant', 'remove-feature', 'update-feature']) element(id).disabled = !item;
    element('save').textContent = t(item ? '另存为新特征' : '保存特征');
    element('role').value = item?.role ?? 'draft';
    element('target').value = item?.targetId ?? '';
    element('state').value = item?.state ?? '';
    element('search-mode').options[0].disabled = !!item;
    element('search-mode').value = params?.searchMode ?? '';
    element('text').value = params?.expectedText ?? '';
    element('language').value = params?.language ?? 'chi_sim';
    element('color-weight').value = params?.colorWeight ?? 0;
    if (item) element('kind').value = item.kind;
    updateKind();
    if (params?.threshold != null) element('threshold').value = params.threshold;
    for (const id of ['region', 'searchRegion']) {
      const box = item?.[id];
      element(id).value = box ? [box.x, box.y, box.width, box.height].join(', ') : '';
    }
    draw();
  }

  function resultText(result) {
    const statuses = {
      matched: '已匹配', unrecognized: '未识别', miss: '未匹配', ambiguous: '匹配有歧义', unavailable: '无法判断',
    };
    const match = result.matchFeature ?? result;
    const info = [
      result.scope?.complete === false && t('局部结果，未覆盖完整搜索范围'),
      t(statuses[result.status] ?? '视图操作完成。'),
      result.viewName ?? activeApp()?.views.find(view => view.viewId === result.viewId)?.name,
      result.state, result.point && [number(result.point.x), number(result.point.y)].join(', '),
      recognitionFeatureText(match),
      Number.isFinite(match.threshold) && t('阈值 {score}%', { score: Math.round(match.threshold * 100) }),
      result.needsReview && t('请复核候选视图'),
    ];
    return info.filter(Boolean).join(' · ');
  }

  function requestRefresh() {
    if (pending) refreshRequested = true;
    else void run(() => refresh(), true)();
  }

  function run(task, quiet = false) {
    return async (...args) => {
      if (pending) return;
      pending = true;
      syncQuickRecognition();
      const status = element('snapshots').open ? element('snapshots-status')
        : element('samples').open ? element('samples-status') : element(panel.open ? 'status' : 'sidebar-status');
      if (!quiet) {
        delete status.dataset.error;
        status.textContent = t('正在处理…');
      }
      try {
        const message = await task(...args);
        if (!quiet) status.textContent = message || '';
      } catch (error) {
        status.dataset.error = 'true';
        const text = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '');
        status.textContent = hmtI18n.localizeDiagnostic(locale, text);
      } finally {
        pending = false;
        syncQuickRecognition();
        if (refreshRequested) {
          refreshRequested = false;
          requestRefresh();
        }
      }
    };
  }

  createViewSamplePanel({
    call, run, apps: () => apps, selected,
    currentFrame: () => image && { url: image.src, frameRef: reference },
  });
  const snapshots = element('snapshot-list');
  async function loadSnapshots(preferred) {
    const result = await call('listLibrarySnapshots');
    snapshots.replaceChildren(...result.snapshots.map(item => {
      const title = [new Date(item.createdAt).toLocaleString(locale), item.automatic ? t('恢复前自动备份') : item.label || t('手动快照')];
      const choice = option(title.join(' · '), item.snapshotId);
      choice.dataset.counts = t('视图 {viewCount} · 特征 {featureCount} · 跳转 {linkCount}', item);
      choice.title = item.filename;
      return choice;
    }));
    if (preferred && result.snapshots.some(item => item.snapshotId === preferred)) snapshots.value = preferred;
    snapshots.disabled = !result.snapshots.length;
    element('snapshot-reveal').disabled = snapshots.disabled;
    element('snapshot-restore').disabled = snapshots.disabled;
    showSnapshotCounts();
  }
  function showSnapshotCounts() {
    element('snapshot-counts').textContent = snapshots.selectedOptions[0]?.dataset.counts ?? t('暂无快照');
  }
  snapshots.addEventListener('change', showSnapshotCounts);
  element('snapshots-open').addEventListener('click', () => {
    element('snapshots').showModal();
    void run(() => loadSnapshots())();
  });
  element('snapshot-create').addEventListener('click', run(async () => {
    const saved = await call('createLibrarySnapshot', { label: value('snapshot-label') || undefined });
    element('snapshot-label').value = '';
    await loadSnapshots(saved.snapshotId);
    return t('快照已创建');
  }));
  element('snapshot-reveal').addEventListener('click', run(async () => {
    await tablet.revealViewSnapshot(snapshots.value);
  }));
  element('snapshot-restore').addEventListener('click', run(async () => {
    const name = snapshots.selectedOptions[0].text;
    if (!window.confirm(t('恢复「{name}」？将先自动备份，再覆盖当前视图库的所有分组、视图、特征和跳转关系。识别样本和日志保持不变。', { name }))) return;
    await call('restoreLibrarySnapshot', { snapshotId: snapshots.value });
    clearRecognition();
    trail = [];
    element('app').value = '';
    await refresh(null, '');
    if (apps.length) chooseApp(apps[0].appId);
    await loadSnapshots();
    return t('已恢复视图库，原有内容已自动备份');
  }));
  element('open').addEventListener('click', run(async () => {
    await openPanel();
    await refresh();
  }));
  element('export').addEventListener('click', run(async () => {
    const result = await tablet.exportLibrary('all');
    if (result) return t('已将 {views} 个视图和 {sequences} 条步骤序列导出到同一个数据库文件。', result.counts);
  }));
  element('import').addEventListener('click', run(async () => {
    const result = await tablet.importLibrary('all');
    if (!result) return;
    if (!Object.values(result.counts).some(Boolean)) return t('没有需要新增的内容。');
    clearRecognition();
    // Coalesce the library change notification sent during this operation.
    refreshRequested = false;
    await refresh();
    if (!value('app') && apps.length) chooseApp(apps[0].appId);
    return t('已合并导入。分组 {groups} · 视图 {views} · 跳转 {links} · 序列 {sequences}', result.counts);
  }));
  tablet.viewLibraryChanged(requestRefresh);
  tablet.viewRecognized(result => {
    if (!previewPaused.hidden) return;
    const matches = result.matches ?? (result.status === 'matched' ? [result] : []);
    const previous = [...recognizedViews.values()];
    const incomplete = result.scope?.complete === false;
    if (partial === incomplete && matches.length === previous.length && matches.every((item, index) =>
      item.viewId === previous[index].viewId && item.similarity === previous[index].similarity &&
      item.matchFeature?.searchStage === previous[index].matchFeature?.searchStage)) return;
    partial = incomplete;
    recognizedViews = new Map(matches.map(candidate => [candidate.viewId, candidate]));
    renderTree();
  });
  window.addEventListener('recognition-cleared', () => {
    if (!recognizedViews.size && !partial) return;
    partial = false;
    recognizedViews.clear();
    renderTree();
  });
  element('app').addEventListener('change', () => chooseApp(value('app')));
  element('group').addEventListener('change', updateGroupActions);
  element('move-group').addEventListener('change', () => {
    element('move').disabled = value('move-group') === (selected()?.groupId ?? '');
  });
  element('kind').addEventListener('change', updateKind);
  element('feature').addEventListener('change', () => {
    loadFeature();
    markEditor();
  });
  for (const id of ['selection', 'feature']) {
    const node = element(id);
    node.addEventListener('click', event => {
      if (!node.dataset.referenceTarget || !isReferenceClick(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      selectView(selected(), id === 'feature' ? feature() : undefined);
    });
  }
  element('link-destination').addEventListener('change', () => linkChecks(true));
  element('link-target').addEventListener('change', () => { element('link-state').value = ''; linkChecks(); });
  element('link-expect').addEventListener('change', () => { element('link-expect-state').value = ''; linkChecks(); });
  element('mode').replaceChildren(...[...element('quick-mode').options].map(item => item.cloneNode(true)));
  element('mode').addEventListener('change', () => { element('quick-mode').value = value('mode'); });
  element('quick-mode').addEventListener('change', () => { element('mode').value = value('quick-mode'); });

  element('capture').addEventListener('click', run(async () => {
    const frame = await tablet.viewCapture();
    const next = new Image();
    next.src = frame.url;
    await next.decode();
    image = next;
    reference = frame.frameRef;
    const scale = Math.min(1, 960 / Math.max(frame.width, frame.height));
    canvas.width = Math.round(frame.width * scale);
    canvas.height = Math.round(frame.height * scale);
    element('empty').hidden = true;
    canvas.hidden = false;
    draw();
  }));
  element('create').addEventListener('click', run(async () => {
    const view = await call('createView', { appId: value('app'), name: value('name'), groupId: value('group') || null });
    element('name').value = '';
    await refresh(view.viewId, view.groupId ?? '');
    return t('视图已登记');
  }));
  element('create-group').addEventListener('click', run(async () => {
    const group = await call('createViewGroup', { appId: value('app'), name: value('name') });
    element('name').value = '';
    await refresh(selected()?.viewId, group.groupId);
    return t('视图组已创建');
  }));
  element('rename-group').addEventListener('click', run(async () => {
    const group = activeApp()?.groups.find(item => item.groupId === value('group'));
    if (!group) return;
    const name = value('name');
    if (!name) {
      element('name').value = group.name;
      element('name').focus();
      element('name').select();
      return t('输入新名称后再次点击重命名');
    }
    await call('renameViewGroup', { groupId: group.groupId, name });
    element('name').value = '';
    await refresh(selected()?.viewId, group.groupId);
    return t('视图组已重命名');
  }));
  element('remove-group').addEventListener('click', run(async () => {
    const groupId = value('group');
    if (!groupId || !window.confirm(t('移除该视图组并将其中的视图移到未分组？'))) return;
    await call('removeViewGroup', { groupId });
    await refresh(selected()?.viewId, '');
    return t('视图组已移除');
  }));
  element('move').addEventListener('click', run(async () => {
    const moved = await call('moveView', { viewId: selected()?.viewId, groupId: value('move-group') || null });
    await refresh(moved.viewId, moved.groupId ?? '');
    return t('视图已移动');
  }));
  element('link').addEventListener('click', run(async () => {
    const targetId = value('link-target');
    if (targetId && !element('link-timeout').reportValidity()) return;
    await call('linkViews', {
      fromViewId: selected().viewId, toViewId: value('link-destination'), action: value('link-action') || undefined,
      ...(targetId && {
        targetId, fromState: value('link-state') || undefined, timeoutMs: element('link-timeout').valueAsNumber,
        expectTargetId: value('link-expect') || undefined, expectState: value('link-expect-state') || undefined,
      }),
    });
    element('link-action').value = '';
    element('links').open = true;
    await refresh();
    return t('视图已关联');
  }));
  element('save-metadata').addEventListener('click', run(async () => {
    if (!element('selected-name').reportValidity()) return;
    await call('updateView', { viewId: selected().viewId, name: value('selected-name'),
      viewType: value('type'), description: value('description') });
    await refresh();
    return t('视图信息已保存');
  }));
  element('remove').addEventListener('click', run(async () => {
    const { viewId, name } = selected();
    if (!window.confirm(t('删除「{name}」及其全部特征和跳转关系？', { name }))) return;
    await call('removeView', { viewId });
    recognizedViews.delete(viewId);
    await refresh(null);
    return t('视图已删除');
  }));

  function featureParams() {
    const kind = value('kind');
    const params = {};
    if (value('search-mode')) params.searchMode = value('search-mode');
    if (value('threshold')) params.threshold = Number(value('threshold'));
    if (kind === 'template') {
      const weight = element('color-weight');
      if (!weight.reportValidity()) return;
      params.colorWeight = weight.valueAsNumber;
    }
    if (kind === 'text') Object.assign(params, { expectedText: value('text'), language: value('language') });
    return params;
  }

  element('save').addEventListener('click', run(async () => {
    const region = parseRegion('region');
    if (!reference || !region) throw new Error(t('请先抓取一帧并框选特征区域'));
    const params = featureParams();
    if (!params) return;
    const saved = await call('createViewFeature', { viewId: selected()?.viewId, frameRef: reference, feature: {
      kind: value('kind'), region, searchRegion: parseRegion('searchRegion'), params,
      role: value('role'), targetId: value('target') || undefined, state: value('state') || undefined,
    } });
    await refresh();
    refreshFeatures(saved.featureId);
    return t('特征已保存');
  }));
  element('variant').addEventListener('click', run(async () => {
    if (!reference) throw new Error(t('请先抓取新外观的画面'));
    const saved = await call('addViewFeatureVariant', { featureId: value('feature'), frameRef: reference });
    await refresh();
    refreshFeatures(saved.featureId);
    return t('已追加外观，任一外观命中只计一次');
  }));
  element('test').addEventListener('click', run(async () => {
    if (!reference) throw new Error(t('请先抓取一帧并框选特征区域'));
    const result = await call('testViewFeature', { featureId: value('feature'), frameRef: reference });
    draw(result.bounds);
    return resultText(result);
  }));
  element('update-feature').addEventListener('click', run(async () => {
    const item = feature();
    const region = parseRegion('region');
    if (item.kind !== value('kind') || Object.keys(item.region).some(key => region?.[key] !== item.region[key])) {
      throw new Error(t('已更改算法或特征区域，请用截图另存为新特征'));
    }
    const params = featureParams();
    if (!params) return;
    const targetId = value('target') || null;
    const state = value('state') || null;
    const changed = targetId !== (item.targetId ?? null) || state !== (item.state ?? null);
    const variants = item.variantOf || selected().features.some(other => other.variantOf === item.featureId);
    if (changed && variants && !window.confirm(t('按钮标识或状态将同步到其他外观。继续？'))) return;
    await call('updateViewFeature', { featureId: item.featureId, role: value('role'),
      targetId, state, params, searchRegion: parseRegion('searchRegion') ?? null });
    await refresh();
    return t('特征已保存');
  }));
  element('remove-feature').addEventListener('click', run(async () => {
    if (!window.confirm(t('删除所选特征？其他外观将保留。'))) return;
    await call('removeViewFeature', { featureId: value('feature') });
    await refresh();
    return t('特征已删除');
  }));
  const recognize = run(async () => {
    const result = await call('recognizeView', {
      appId: panel.open ? value('app') || undefined : undefined, previousViewId: selected()?.viewId,
      mode: value(panel.open ? 'mode' : 'quick-mode'),
    });
    if (result.viewId && !result.needsReview) await showView(result.viewId);
    else if (!panel.open && result.matches?.length) browser.revealMatches();
    return resultText(result);
  });
  element('recognize').addEventListener('click', recognize);
  element('quick-recognize').addEventListener('click', recognize);
  element('locate').addEventListener('click', run(async () => {
    const targetId = value('target') || feature()?.targetId;
    const result = await call('locateViewTarget', { viewId: selected()?.viewId, targetId });
    return resultText(result);
  }));
  requestRefresh();
})();
