'use strict';

function templateColorWeightText(feature) {
  if (feature.kind !== 'template' || !(feature.params.colorWeight > 0)) return '';
  return t('颜色权重 {weight}', { weight: feature.params.colorWeight });
}

// Each level has a fixed scroll step. Its visible width can change without moving the scroll bar.
function createViewBrowser({ chooseApp, chooseView, register, edit, inspect, followLink, selectView }) {
  const tree = document.getElementById('view-tree');
  const track = document.getElementById('view-track');
  const columns = document.getElementById('view-columns');
  const scope = document.getElementById('view-scope');
  const level = document.getElementById('view-level');
  const matchButton = document.getElementById('view-matches');
  const previous = document.getElementById('view-previous');
  const next = document.getElementById('view-next');
  const detailsHeading = document.getElementById('view-details-heading');
  const detailsBody = document.getElementById('view-details-body');
  const conditions = document.getElementById('view-condition-list');
  const contents = document.getElementById('view-content-list');
  const devicePicker = document.getElementById('device');
  const english = hmtI18n.translator('en');
  const step = 180;
  let frameRequest;
  let deviceTitle;

  function layout() {
    frameRequest = undefined;
    const count = columns.childElementCount;
    const width = tree.clientWidth;
    if (!count || !width) return;
    columns.style.setProperty('--browser-width', width + 'px');
    const position = Math.min(count - 1, Math.max(0, tree.scrollLeft / step));
    const focus = Math.round(position);
    const widths = [];
    const expanded = Math.min(280, width * 0.62);
    const collapsed = Math.min(66, width * 0.16);
    for (let i = 0; i < count; i++) {
      const distance = i - position;
      widths.push(collapsed + (expanded - collapsed) / (1 + 3 * distance * distance));
    }

    // Fit the nearest three levels, including both ancestors at the end of a path.
    const first = Math.max(0, Math.min(count - 3, focus - 1));
    const visible = widths.slice(first, first + 3).reduce((sum, size) => sum + size, 0);
    const total = widths.reduce((sum, size) => sum + size, 0);
    const stretch = width / visible;
    const center = widths.slice(0, focus).reduce((sum, size) => sum + size, 0) + widths[focus] / 2;
    const nearby = focus + Math.sign(position - focus);
    const shift = (position - focus) * (widths[focus] + widths[nearby]) / 2;
    let left = Math.max(width - total * stretch, Math.min(0, width / 2 - (center + shift) * stretch));
    for (const [i, column] of [...columns.children].entries()) {
      const right = left + widths[i] * stretch;
      column.style.left = Math.round(left) + 'px';
      column.style.width = (Math.round(right) - Math.round(left)) + 'px';
      column.classList.toggle('centered', focus === i);
      left = right;
    }
    const { title, context } = columns.children[focus].dataset;
    if (scope.textContent !== context) scope.textContent = context;
    scope.hidden = title === context;
    if (level.textContent !== title) level.textContent = title;
    previous.disabled = position <= 0.005;
    next.disabled = position >= count - 1 - 0.005;
  }

  function schedule() {
    frameRequest ??= requestAnimationFrame(layout);
  }

  function centerColumn(index) {
    const motion = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    tree.scrollTo({ left: index * step, behavior: motion });
  }

  function revealMatches() {
    columns.firstElementChild.lastElementChild.scrollTop = 0;
    centerColumn(0);
  }

  matchButton.addEventListener('click', revealMatches);
  previous.addEventListener('click', () => centerColumn(Math.ceil(tree.scrollLeft / step - 0.01) - 1));
  next.addEventListener('click', () => centerColumn(Math.floor(tree.scrollLeft / step + 0.01) + 1));
  tree.addEventListener('scroll', schedule, { passive: true });
  new ResizeObserver(schedule).observe(tree);
  tree.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const index = Math.round(tree.scrollLeft / step) + (event.key === 'ArrowLeft' ? -1 : 1);
    centerColumn(index);
    columns.children[index]?.firstElementChild.focus({ preventScroll: true });
  });
  tree.addEventListener('focusin', event => {
    const column = event.target.closest('[data-column]');
    if (column && event.target.matches(':focus-visible')) centerColumn(Number(column.dataset.column));
  });

  function textNode(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function updateDevice() {
    if (!deviceTitle) return;
    const label = devicePicker.value ? devicePicker.selectedOptions[0].textContent : t('设备');
    deviceTitle.textContent = label;
    deviceTitle.title = label;
    deviceTitle.parentElement.dataset.title = label;
    schedule();
  }

  devicePicker.addEventListener('change', updateDevice);
  new MutationObserver(updateDevice).observe(devicePicker, { childList: true });
  tablet.mcpSession(updateDevice);

  const selectable = [];

  function markSelection(has) {
    for (const { button, target } of selectable) {
      const active = has(target);
      button.setAttribute('aria-pressed', String(active));
      if (active) button.dataset.userSelected = 'true';
      else delete button.dataset.userSelected;
    }
  }

  function render({ apps, appId, trail, matches, partial, focusLast }) {
    const oldScroll = new Map([...columns.children].map(column => [column.dataset.key, column.lastElementChild.scrollTop]));
    const oldPosition = tree.scrollLeft;
    const previousFocus = document.activeElement.closest('[data-column]')?.dataset.key;
    const previousButton = document.activeElement.dataset.item;
    const fragment = document.createDocumentFragment();
    const current = trail.at(-1)?.view;
    const views = new Map();
    for (const app of apps) {
      for (const view of app.views) views.set(view.viewId, { ...view, appId: app.appId });
    }

    // Capture intent before any async navigation. Rendering a match or restoring focus must not select it.
    selectable.length = 0;
    function selectableView(button, view, feature) {
      const { viewId } = view;
      selectable.push({ button, target: { kind: 'view', viewId, featureId: feature?.featureId } });
      const source = view.appId ? view : views.get(viewId);
      button.dataset.referenceTarget = 'true';
      button.title = [button.title, t('按住 Control 或 Ctrl 点击可引用到对话')].filter(Boolean).join('\n');
      button.addEventListener('click', event => {
        if (!isReferenceClick(event)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        selectView(source, feature);
      }, { capture: true });
    }

    function column(key, title, context) {
      const node = document.createElement('div');
      const index = fragment.childElementCount;
      node.dataset.column = index;
      node.dataset.key = key;
      node.dataset.title = title;
      node.dataset.context = context;
      const header = textNode('button', title, 'view-column-header');
      header.title = title;
      header.type = 'button';
      header.addEventListener('click', () => centerColumn(index));
      const list = document.createElement('div');
      list.className = 'view-column-items';
      node.append(header, list);
      fragment.append(node);
      return list;
    }

    function section(list, name) {
      list.append(textNode('h3', name));
    }

    function row(list, name, subtitle, action, key) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'view-entry';
      button.dataset.item = key;
      button.title = [name, subtitle].filter(Boolean).join(' · ');
      button.append(textNode('span', name, 'view-entry-name'));
      if (subtitle) button.append(textNode('small', subtitle));
      button.addEventListener('click', action);
      list.append(button);
      return button;
    }

    function highlight(button, view) {
      const candidate = matches.get(view.viewId);
      if (!candidate) return;
      button.classList.add('view-recognition-match');
      const percent = Number.isFinite(candidate.similarity) ? Math.round(candidate.similarity * 100) : undefined;
      const score = percent === undefined ? t('最近识别的视图') : t('视图相似度 {score}%', { score: percent });
      const stage = hmtI18n.viewSearchStages[candidate.matchFeature?.searchStage];
      const tag = textNode('span', stage ? score + ' · ' + t(stage) : score, 'view-current-tag');
      tag.title = tag.textContent;
      if (percent !== undefined) tag.dataset.percent = percent + '%';
      button.append(tag);
    }

    function viewEntry(list, view, subtitle) {
      const button = row(list, view.name, subtitle, () => chooseView(view.viewId), view.viewId);
      button.dataset.viewId = view.viewId;
      if (current?.viewId === view.viewId) button.setAttribute('aria-current', 'true');
      if (view.description) button.title = view.description;
      selectableView(button, view);
      highlight(button, view);
    }

    const root = column('device', t('设备'), t('设备'));
    deviceTitle = root.previousElementSibling;
    updateDevice();
    const matched = [...matches.keys()].map(id => views.get(id)).filter(Boolean);
    matchButton.hidden = !matched.length;
    matchButton.textContent = t(partial ? '局部命中 {count}' : '命中 {count}', { count: matched.length });
    matchButton.title = t(partial ? '局部结果，未覆盖完整搜索范围' : '本次命中');
    if (matched.length) {
      section(root, matchButton.title);
      for (const view of matched) viewEntry(root, view, view.appId === '@device' ? t('设备视图') : view.appId);
    }
    section(root, t('设备视图'));
    const system = apps.find(item => item.appId === '@device');
    const remaining = new Set(system?.views);
    const defaults = ['桌面', '最近任务', '系统设置'];
    for (const name of defaults) {
      const saved = system?.views.find(item => item.name === name || item.name === english(name));
      if (saved) {
        viewEntry(root, saved);
        remaining.delete(saved);
      } else {
        const button = row(root, t(name), '', () => register('@device', t(name)), name);
        button.dataset.systemView = name;
        button.title = t('登记视图') + ' · ' + t(name);
        button.classList.add('view-register');
      }
    }
    for (const view of remaining) viewEntry(root, view);
    row(root, t('登记设备视图'), '', () => register('@device', ''), 'add-system').classList.add('view-add');
    section(root, t('应用'));
    for (const app of apps) {
      if (app.appId === '@device') continue;
      const button = row(root, app.appId, t('{count} 个视图', { count: app.views.length }),
        () => chooseApp(app.appId), app.appId);
      button.dataset.appId = app.appId;
      if (app.appId === appId) button.setAttribute('aria-current', 'true');
      if (app.views.some(view => matches.has(view.viewId))) button.classList.add('view-recognition-match');
    }
    row(root, t('登记应用视图'), '', () => register('', ''), 'add-app').classList.add('view-add');

    const app = apps.find(item => item.appId === appId);
    if (app && appId !== '@device') {
      const list = column('app/' + app.appId, app.appId, t('{count} 个视图', { count: app.views.length }));
      for (const group of [{ groupId: null, name: t('未分组') }, ...app.groups]) {
        const items = app.views.filter(item => item.groupId === group.groupId);
        if (!items.length && !group.groupId) continue;
        if (app.groups.length) section(list, group.name);
        if (!items.length) list.append(textNode('p', t('此分组暂无视图')));
        for (const view of items) {
          const type = view.viewType === 'loading' ? t('加载页') : view.viewType === 'logo' ? t('Logo 页') : '';
          viewEntry(list, view, type);
        }
      }
      row(list, t('登记视图'), '', () => register(app.appId, ''), 'add').classList.add('view-add');
    }

    function linkedView(list, index, other, title, subtitle, target) {
      const follow = () => followLink(index, other.viewId);
      const button = row(list, title, subtitle, target
        ? () => inspect(trail[index].view, target, { title, follow }) : follow, other.viewId);
      button.dataset.linkedView = other.viewId;
      selectableView(button, other);
      highlight(button, other);
      if (other.viewId === trail[index + 1]?.view.viewId) button.setAttribute('aria-current', 'true');
    }

    // The upper pane represents relationships, not individual actions. Multiple
    // buttons leading to the same destination share one entry in that direction.
    for (const [index, { view, links }] of trail.entries()) {
      const outgoing = new Map();
      const incoming = new Map();
      for (const link of links) {
        const forward = link.fromViewId === view.viewId;
        const other = views.get(forward ? link.toViewId : link.fromViewId);
        if (other && other.viewId !== view.viewId) (forward ? outgoing : incoming).set(other.viewId, other);
      }
      if (!outgoing.size && !incoming.size) continue;
      const list = column('view/' + view.viewId, view.name, view.appId === '@device' ? t('设备视图') : view.appId);
      selectableView(list.previousElementSibling, view);
      highlight(list.previousElementSibling, view);
      for (const [label, neighbors] of [[t('前往'), outgoing], [t('来自'), incoming]]) {
        if (!neighbors.size) continue;
        section(list, label);
        for (const other of neighbors.values()) {
          const source = other.appId === '@device' ? t('设备视图') : other.appId;
          linkedView(list, index, other, other.name, view.appId === other.appId ? '' : source);
        }
      }
    }

    function renderDetails(view) {
      const oldTop = detailsBody.dataset.viewId === view?.viewId ? detailsBody.scrollTop : 0;
      detailsBody.hidden = detailsHeading.hidden = !view;
      document.getElementById('view-details-empty').hidden = !!view;
      detailsHeading.replaceChildren();
      conditions.replaceChildren();
      contents.replaceChildren();
      detailsBody.dataset.viewId = view?.viewId ?? '';
      if (!view) return;

      const title = textNode('button', view.name);
      title.type = 'button';
      title.id = 'view-details-title';
      title.title = [view.appId === '@device' ? t('设备视图') : view.appId, view.name].join(' / ');
      title.addEventListener('click', () => edit(view.viewId));
      selectableView(title, view);
      highlight(title, view);
      const manage = textNode('button', t('管理视图'));
      manage.type = 'button';
      manage.addEventListener('click', () => edit(view.viewId));
      detailsHeading.append(title, manage);
      document.getElementById('view-details-description').textContent = view.description ?? '';

      // Variant appearances belong to one condition. Features bound to a
      // target locate that target and never participate in view recognition.
      const groups = new Map();
      const drafts = [];
      const targets = new Map();
      for (const item of view.features) {
        if (!item.targetId && item.role === 'draft') {
          drafts.push(item);
          continue;
        }
        const map = item.targetId ? targets : groups;
        const key = item.targetId ?? item.variantOf ?? item.featureId;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(item);
      }
      const roles = { required: '必要', support: '辅助', draft: '待验证' };
      function showCondition(item) {
        const params = item.params;
        const summary = [item.variantOf && t('替代外观'), params.expectedText || params.color,
          templateColorWeightText(item), t(hmtI18n.viewSearchModes[params.searchMode ?? 'auto']),
          Number.isFinite(params.threshold) && t('阈值 {score}%', { score: Math.round(params.threshold * 100) })]
          .filter(Boolean).join(' · ');
        const button = row(conditions, viewFeatureLabel(item.kind), summary,
          () => inspect(view, item), item.featureId);
        button.dataset.role = item.role;
        button.dataset.roleLabel = t(roles[item.role]);
        if (item.variantOf) button.dataset.variantOf = item.variantOf;
        selectableView(button, view, item);
      }
      document.getElementById('view-condition-count').textContent = groups.size;
      for (const group of groups.values()) group.forEach(showCondition);
      if (!groups.size && !drafts.length) conditions.append(textNode('p', t('暂无特征')));
      if (drafts.length) {
        section(conditions, t('待验证，暂不参与识别'));
        drafts.forEach(showCondition);
      }

      const links = trail.at(-1).links;
      document.getElementById('view-content-count').textContent = targets.size + links.length;
      if (targets.size) section(contents, t('按钮目标'));
      for (const [targetId, variants] of targets) {
        for (const item of variants) {
          const label = [targetId, item.state].filter(Boolean).join(' · ');
          const summary = [viewFeatureLabel(item.kind), item.variantOf && t('替代外观'), templateColorWeightText(item),
            item.role === 'draft' && t('待验证')].filter(Boolean).join(' · ');
          const button = row(contents, label, summary, () => inspect(view, item), item.featureId);
          button.dataset.targetId = targetId;
          selectableView(button, view, item);
        }
      }
      if (links.length) section(contents, t('跳转关系'));
      for (const link of links) {
        const outgoing = link.fromViewId === view.viewId;
        const other = views.get(outgoing ? link.toViewId : link.fromViewId);
        if (!other) continue;
        const title = t(outgoing ? '前往 {name}' : '来自 {name}', { name: other.name });
        const scope = other.appId === '@device' ? t('设备视图') : other.appId;
        const action = [other.appId !== view.appId && scope, link.action, link.targetId, link.fromState].filter(Boolean).join(' · ');
        // Only preview links with an unambiguous source feature. Incoming links
        // refer to a different screen, and tree links always navigate directly.
        const sources = outgoing && link.targetId ? targets.get(link.targetId)?.filter(item =>
          item.role !== 'draft' && (!link.fromState || item.state === link.fromState)) : undefined;
        linkedView(contents, trail.length - 1, other, title, action, sources?.length === 1 ? sources[0] : undefined);
      }
      if (!links.length && !targets.size) contents.append(textNode('p', [t('暂无按钮'), t('暂无跳转')].join(' · ')));
      detailsBody.scrollTop = oldTop;
    }

    renderDetails(current);
    track.style.width = 'calc(100% + ' + (fragment.childElementCount - 1) * step + 'px)';
    columns.replaceChildren(fragment);
    tree.scrollLeft = oldPosition;
    layout();
    for (const column of columns.children) {
      column.lastElementChild.scrollTop = oldScroll.get(column.dataset.key) ?? 0;
      if (column.dataset.key === previousFocus && previousButton && !focusLast) {
        const button = [...column.querySelectorAll('[data-item]')].find(item => item.dataset.item === previousButton);
        button?.focus({ preventScroll: true });
      }
    }
    if (focusLast) centerColumn(columns.childElementCount - 1);
  }

  return { render, revealMatches, markSelection };
}
