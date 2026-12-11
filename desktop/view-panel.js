'use strict';

(() => {
  const element = id => document.getElementById('view-' + id);
  const panel = element('panel');
  const canvas = element('sample');
  const context = canvas.getContext('2d');
  const preset = new Map();
  const labels = hmtI18n.viewFeatureLabels;
  let image;
  let reference;
  let apps = [];
  let details;
  let recognizedView;
  let updatedView;
  let dragging;
  let pending = false;
  let refreshRequested = false;

  const value = id => element(id).value.trim();
  const call = (method, args = {}) => tablet.viewCall(method, args);
  const selected = () => details?.view;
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
    element('kind').replaceChildren(...available.map(item => option(t(labels[item.kind]), item.kind)));
    updateKind();
  }

  function updateKind() {
    element('threshold').value = preset.get(value('kind'))?.threshold ?? '';
    element('text-options').hidden = value('kind') !== 'text';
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
    element('recognize').disabled = !value('app');
    syncQuickRecognition();
  }

  function syncQuickRecognition() {
    element('quick-recognize').disabled = pending || !activeApp()?.views.length;
  }

  function markSelectedView() {
    for (const button of element('tree').querySelectorAll('[data-view-id]')) {
      const chosen = button.dataset.viewId === selected()?.viewId;
      if (chosen) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
      const targets = button.nextElementSibling;
      if (targets) targets.hidden = !chosen && button.dataset.viewId !== updatedView;
      const recognized = button.dataset.viewId === recognizedView;
      button.querySelector('.view-current-tag').hidden = !recognized;
      if (recognized || button.dataset.viewId === updatedView) {
        for (let parent = button.closest('details'); parent; parent = parent.parentElement.closest('details')) {
          parent.open = true;
        }
      }
    }
  }

  function useContext(appId, groupId) {
    element('app').value = appId;
    if (selected()?.appId !== appId) details = undefined;
    refreshGroups(groupId ?? '');
    renderDetails();
    markSelectedView();
  }

  function branch(key, name, container, open, choose) {
    const node = document.createElement('details');
    node.dataset.branch = key;
    node.open = open.get(key) ?? true;
    const summary = document.createElement('summary');
    summary.textContent = name;
    summary.addEventListener('click', choose);
    node.append(summary, container);
    return node;
  }

  function renderTree() {
    const tree = element('tree');
    const scrollTop = tree.scrollTop;
    const open = new Map([...tree.querySelectorAll('details')].map(item => [item.dataset.branch, item.open]));
    const focusedView = document.activeElement?.dataset.viewId;
    const nodes = apps.map(app => {
      const container = document.createElement('div');
      const groups = [{ groupId: null, name: t('未分组') }, ...app.groups];
      for (const group of groups) {
        const leaves = document.createElement('div');
        for (const view of app.views.filter(item => item.groupId === group.groupId)) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = view.name;
          if (view.viewType === 'loading' || view.viewType === 'logo') {
            const type = document.createElement('span');
            type.className = 'view-type-tag';
            type.textContent = t(view.viewType === 'loading' ? '加载页' : 'Logo 页');
            button.append(type);
          }
          if (view.description) button.title = view.description;
          button.dataset.viewId = view.viewId;
          button.addEventListener('click', run(() => showView(view.viewId)));
          const latest = document.createElement('span');
          latest.className = 'view-current-tag';
          latest.textContent = t('最近识别的视图');
          latest.hidden = true;
          button.append(latest);
          const leaf = document.createElement('div');
          leaf.className = 'view-leaf';
          leaf.append(button);
          if (view.targets?.length) {
            const targets = document.createElement('ul');
            targets.className = 'view-leaf-targets';
            targets.hidden = true;
            for (const target of view.targets) {
              const item = document.createElement('li');
              item.textContent = [target.targetId, ...(target.states ?? []), target.draft && t('待验证')].filter(Boolean).join(' · ');
              targets.append(item);
            }
            leaf.append(targets);
          }
          leaves.append(leaf);
        }
        if (!leaves.childElementCount && group.groupId === null) continue;
        if (!leaves.childElementCount) {
          const empty = document.createElement('p');
          empty.textContent = t('此分组暂无视图');
          leaves.append(empty);
        }
        container.append(branch(JSON.stringify([app.appId, group.groupId]), group.name, leaves, open,
          () => useContext(app.appId, group.groupId)));
      }
      return branch(JSON.stringify([app.appId]), app.appId, container, open, () => useContext(app.appId, null));
    });
    if (nodes.length) tree.replaceChildren(...nodes);
    else {
      const empty = document.createElement('p');
      empty.textContent = t('暂无视图。输入应用标识和名称后即可登记。');
      tree.replaceChildren(empty);
    }
    markSelectedView();
    tree.scrollTop = scrollTop;
    if (focusedView) {
      [...tree.querySelectorAll('[data-view-id]')].find(item => item.dataset.viewId === focusedView)?.focus({ preventScroll: true });
    }
  }

  function renderDetails(preserveFeature = true) {
    const view = selected();
    element('editor').disabled = !view;
    element('selection').textContent = view?.name ?? t('请选择视图');
    if (!preserveFeature || document.activeElement !== element('type')) element('type').value = view?.viewType ?? 'page';
    if (!preserveFeature || document.activeElement !== element('description')) element('description').value = view?.description ?? '';
    element('move-group').replaceChildren(...groupOptions());
    element('move-group').value = view?.groupId ?? '';
    element('move').disabled = true;
    refreshFeatures(preserveFeature ? value('feature') : '');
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
    for (const link of details?.links ?? []) {
      const outgoing = link.fromViewId === view.viewId;
      const otherId = outgoing ? link.toViewId : link.fromViewId;
      const otherName = activeApp()?.views.find(item => item.viewId === otherId)?.name ?? otherId;
      const item = document.createElement('li');
      item.textContent = [outgoing ? t('前往 {name}', { name: otherName }) : t('来自 {name}', { name: otherName }),
        link.action].filter(Boolean).join(' · ');
      linkList.append(item);
    }
    element('links').hidden = !linkList.childElementCount;
  }

  function revealSelected() {
    const leaf = element('tree').querySelector('[aria-current="true"]');
    for (let parent = leaf?.closest('details'); parent; parent = parent.parentElement.closest('details')) parent.open = true;
  }

  async function showView(viewId, groupId = undefined) {
    const sameView = selected()?.viewId === viewId;
    const result = await call('getViewDetails', { viewId });
    if (selected() && !sameView) {
      for (const id of ['target', 'state', 'text']) element(id).value = '';
    }
    details = result;
    element('app').value = result.view.appId;
    refreshGroups(groupId ?? result.view.groupId ?? '');
    renderDetails(sameView);
    markSelectedView();
    if (!sameView) revealSelected();
  }

  async function refresh(preferred = selected()?.viewId, groupId = value('group')) {
    ({ apps } = await call('listViewLibrary'));
    element('apps').replaceChildren(...apps.map(app => option(app.appId, app.appId)));
    if (!value('app') && apps.length) element('app').value = apps[0].appId;
    renderTree();
    if (preferred && apps.some(app => app.views.some(view => view.viewId === preferred))) {
      await showView(preferred, groupId);
    } else {
      details = undefined;
      refreshGroups(groupId);
      renderDetails();
    }
  }

  function refreshFeatures(preferred = value('feature')) {
    const items = selected()?.features ?? [];
    element('feature').replaceChildren(...items.map(item => option([
      t(labels[item.kind]), item.targetId, item.state, item.params.expectedText,
    ].filter(Boolean).join(' · '), item.featureId)));
    if (items.some(item => item.featureId === preferred)) element('feature').value = preferred;
    if (feature()) element('role').value = feature().role;
    else element('role').value = 'draft';
    element('test').disabled = !feature();
    element('update-role').disabled = !feature();
  }

  function resultText(result) {
    const statuses = {
      matched: '已匹配', unrecognized: '未识别', miss: '未匹配', ambiguous: '匹配有歧义', unavailable: '无法判断',
    };
    const match = result.matchFeature ?? result;
    const info = [
      t(statuses[result.status] ?? '视图操作完成。'),
      result.viewName ?? activeApp()?.views.find(view => view.viewId === result.viewId)?.name,
      result.state, result.point && [number(result.point.x), number(result.point.y)].join(', '),
      recognitionFeatureText(match),
      Number.isFinite(match.threshold) && t('阈值 {score}%', { score: Math.round(match.threshold * 100) }),
    ];
    return info.filter(Boolean).join(' · ');
  }

  function requestRefresh() {
    if (pending) refreshRequested = true;
    else void run(() => refresh(), true)();
  }

  function run(task, quiet = false) {
    return async () => {
      if (pending) return;
      pending = true;
      syncQuickRecognition();
      const status = element(panel.open ? 'status' : 'sidebar-status');
      if (!quiet) {
        delete status.dataset.error;
        status.textContent = t('正在处理…');
      }
      try {
        const message = await task();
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

  element('open').addEventListener('click', run(async () => {
    panel.showModal();
    if (!preset.size) algorithms((await call('listFeatureAlgorithms')).algorithms);
    await refresh();
  }));
  tablet.viewLibraryChanged(change => {
    if (change?.viewId) updatedView = change.viewId;
    requestRefresh();
  });
  tablet.viewRecognized(result => {
    recognizedView = result.status === 'matched' ? result.viewId : undefined;
    markSelectedView();
  });
  element('app').addEventListener('change', () => useContext(value('app'), null));
  element('group').addEventListener('change', updateGroupActions);
  element('move-group').addEventListener('change', () => {
    element('move').disabled = value('move-group') === (selected()?.groupId ?? '');
  });
  element('kind').addEventListener('change', updateKind);
  element('feature').addEventListener('change', () => {
    if (feature()) element('role').value = feature().role;
  });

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
    revealSelected();
    return t('视图已移动');
  }));
  element('save-metadata').addEventListener('click', run(async () => {
    await call('updateView', { viewId: selected()?.viewId, viewType: value('type'), description: value('description') });
    await refresh();
    return t('视图信息已保存');
  }));
  element('save').addEventListener('click', run(async () => {
    const region = parseRegion('region');
    if (!reference || !region) throw new Error(t('请先抓取一帧并框选特征区域'));
    const kind = value('kind');
    const params = value('threshold') ? { threshold: Number(value('threshold')) } : {};
    if (kind === 'text') Object.assign(params, { expectedText: value('text'), language: value('language') });
    const saved = await call('createViewFeature', { viewId: selected()?.viewId, frameRef: reference, feature: {
      kind, region, searchRegion: parseRegion('searchRegion'), params,
      role: value('role'), targetId: value('target') || undefined, state: value('state') || undefined,
    } });
    await refresh();
    refreshFeatures(saved.featureId);
    return t('特征已保存');
  }));
  element('test').addEventListener('click', run(async () => {
    if (!reference) throw new Error(t('请先抓取一帧并框选特征区域'));
    const result = await call('testViewFeature', { featureId: value('feature'), frameRef: reference });
    draw(result.bounds);
    return resultText(result);
  }));
  element('update-role').addEventListener('click', run(async () => {
    await call('setViewFeatureRole', { featureId: value('feature'), role: value('role') });
    await refresh();
    return t('特征已保存');
  }));
  const recognize = run(async () => {
    const result = await call('recognizeView', { appId: value('app'), previousViewId: selected()?.viewId });
    if (result.viewId) await showView(result.viewId);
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
