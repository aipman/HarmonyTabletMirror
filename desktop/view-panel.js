'use strict';

(() => {
  const element = id => document.getElementById('view-' + id);
  const panel = element('panel');
  const canvas = element('sample');
  const context = canvas.getContext('2d');
  const preset = new Map();
  const labels = { color: '颜色', template: '图像模板匹配', contour: '边缘／轮廓匹配', text: '文字识别' };
  let image;
  let reference;
  let views = [];
  let dragging;
  let pending = false;

  const value = id => element(id).value.trim();
  const call = (method, args = {}) => tablet.viewCall(method, args);
  const selected = () => views.find(view => view.viewId === value('select'));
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

  async function refresh(preferred = value('select')) {
    const appId = value('app');
    views = appId ? (await call('listViews', { appId })).views : [];
    element('select').replaceChildren(...views.map(view => option(view.name, view.viewId)));
    if (views.some(view => view.viewId === preferred)) element('select').value = preferred;
    refreshFeatures();
  }

  function refreshFeatures(preferred = value('feature')) {
    const items = selected()?.features ?? [];
    element('feature').replaceChildren(...items.map(item => option([
      t(labels[item.kind]), item.targetId, item.state, item.params.expectedText,
    ].filter(Boolean).join(' · '), item.featureId)));
    if (items.some(item => item.featureId === preferred)) element('feature').value = preferred;
    if (feature()) element('role').value = feature().role;
  }

  function resultText(result) {
    const statuses = {
      matched: '已匹配', unrecognized: '未识别', miss: '未匹配', ambiguous: '匹配有歧义', unavailable: '无法判断',
    };
    const info = [
      t(statuses[result.status] ?? '视图操作完成。'),
      result.viewId && views.find(view => view.viewId === result.viewId)?.name,
      result.state, result.point && [number(result.point.x), number(result.point.y)].join(', '),
      Number.isFinite(result.score) && Math.round(result.score * 100) + '%',
    ];
    return info.filter(Boolean).join(' · ');
  }

  function run(task) {
    return async () => {
      if (pending) return;
      pending = true;
      element('status').textContent = t('正在处理…');
      try {
        element('status').textContent = await task() || '';
      } catch (error) {
        const text = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '');
        element('status').textContent = hmtI18n.localizeDiagnostic(locale, text);
      } finally {
        pending = false;
      }
    };
  }

  element('open').addEventListener('click', run(async () => {
    panel.showModal();
    if (!preset.size) algorithms((await call('listFeatureAlgorithms')).algorithms);
    await refresh();
  }));
  element('app').addEventListener('change', run(() => refresh()));
  element('kind').addEventListener('change', updateKind);
  element('select').addEventListener('change', () => refreshFeatures());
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
    const view = await call('createView', { appId: value('app'), name: value('name') });
    element('name').value = '';
    await refresh(view.viewId);
    return t('视图已登记');
  }));
  element('save').addEventListener('click', run(async () => {
    const region = parseRegion('region');
    if (!reference || !region) throw new Error(t('请先抓取一帧并框选特征区域'));
    const kind = value('kind');
    const params = value('threshold') ? { threshold: Number(value('threshold')) } : {};
    if (kind === 'text') Object.assign(params, { expectedText: value('text'), language: value('language') });
    const saved = await call('createViewFeature', { viewId: value('select'), frameRef: reference, feature: {
      kind, region, searchRegion: parseRegion('searchRegion'), params,
      role: value('role'), targetId: value('target') || undefined, state: value('state') || undefined,
    } });
    await refresh(value('select'));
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
    await refresh(value('select'));
    return t('特征已保存');
  }));
  element('recognize').addEventListener('click', run(async () => {
    const result = await call('recognizeView', { appId: value('app'), previousViewId: value('select') || undefined });
    if (result.viewId && views.some(view => view.viewId === result.viewId)) {
      element('select').value = result.viewId;
      refreshFeatures();
    }
    return resultText(result);
  }));
  element('locate').addEventListener('click', run(async () => {
    const targetId = value('target') || feature()?.targetId;
    const result = await call('locateViewTarget', { viewId: value('select'), targetId });
    return resultText(result);
  }));
})();
