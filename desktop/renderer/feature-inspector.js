'use strict';

// This is a one-frame inspection. All graphics live outside the capture canvas.
function createFeatureInspector({ call, edit }) {
  const el = name => document.getElementById('feature-' + name);
  const library = document.getElementById('view-library');
  const stage = document.getElementById('stage');
  const screen = document.getElementById('screen');
  const panel = el('inspector');
  const overlay = el('overlay');
  const zoom = el('zoom');
  let current;
  let busy = false;
  let original = false;

  function sync(view, reveal = false) {
    if (current && current.view !== view) return close();
    for (const id of ['view-condition-list', 'view-content-list']) {
      for (const row of document.getElementById(id).children) {
        if (current && row.dataset.item === current.feature.featureId) {
          row.dataset.inspecting = 'true';
          if (reveal) row.scrollIntoView({ block: 'nearest', container: 'nearest' });
        } else delete row.dataset.inspecting;
      }
    }
  }

  function close() {
    if (!current) return;
    current = undefined;
    if (zoom.open) zoom.close();
    panel.hidden = overlay.hidden = true;
    el('images').replaceChildren();
    el('comparison').replaceChildren();
    el('legend').textContent = el('explanation').textContent = '';
    sync();
  }

  function layout(reveal = false) {
    if (!current) return;
    const { region, bounds, search } = current;
    const focus = current.only ? current[current.only] : bounds ?? region ?? search;
    overlay.hidden = !focus || screen.hidden || library.hidden || !screen.offsetWidth || !screen.offsetHeight;
    if (overlay.hidden) return;
    alignPreviewOverlay(overlay, screen);
    const marker = el('marker');
    const fromRight = focus.x + focus.width / 2 > 0.5;
    const above = focus.y * screen.offsetHeight > 26;
    const y = above ? focus.y : Math.min(1 - 23 / screen.offsetHeight, focus.y + focus.height);
    marker.style.left = (fromRight ? focus.x + focus.width : focus.x) * 100 + '%';
    marker.style.top = Math.max(0, y) * 100 + '%';
    marker.style.translate = [fromRight ? '-100%' : '0', above ? '-100%' : '0'].join(' ');
    const atOriginal = stage.dataset.display === 'original';
    if (reveal || (atOriginal && !original)) revealPreviewRegion(stage, screen, overlay, focus);
    original = atOriginal;
  }

  function boxes(label) {
    const key = el('key');
    key.replaceChildren();
    overlay.dataset.status = key.dataset.status = current.status;
    const names = { search: '搜索区域', region: '特征区域', bounds: current.status === 'matched' ? '命中位置' : '候选位置' };
    // The registered area, search window and result can have identical bounds.
    function isolate(only) {
      current.only = only;
      for (const item of key.children) {
        const id = item.dataset.box;
        el(id).hidden = !!only && id !== only;
        item.setAttribute('aria-pressed', String(id === only));
      }
      overlay.dataset.only = only ?? '';
      el('marker').textContent = only ? t(names[only]) : label;
      layout(true);
    }
    for (const [id, name] of Object.entries(names)) {
      const rect = current[id];
      const box = el(id);
      box.hidden = !rect;
      if (!rect) continue;
      placePreviewBox(box, rect);
      const item = document.createElement('button');
      item.type = 'button';
      item.dataset.box = id;
      item.textContent = t(name);
      item.title = t('单独查看此范围，再次点击显示全部');
      item.addEventListener('click', () => isolate(current.only === id ? undefined : id));
      key.append(item);
    }
    isolate();
    key.hidden = overlay.hidden;
  }

  function explanation(info, params) {
    switch (info.legend) {
      case 'contour':
        return t('{edgeCount} 个边缘点 / {sampleCount} 个采样点 · 梯度阈值 {threshold}', {
          ...info, threshold: params.edgeThreshold,
        }) + ' · ' + t('青色表示左右亮度差，橙色表示上下亮度差。');
      case 'grayscale': return t('按 {sampleCount} 个稳定采样点的灰度进行匹配。', info);
      case 'chroma': return t('{sampleCount} 个稳定采样点 · 颜色权重 {weight}% · 颜色为近似还原。', {
        ...info, weight: Math.round(params.colorWeight * 100),
      });
      case 'color': return t('参考色 {color} · 各通道容差 ±{tolerance}', { color: info.color, tolerance: params.colorTolerance }) +
        (info.candidate ? ' · ' + t('白色像素在容差内，黑色像素超出容差。') : '');
      case 'text': {
        const text = info.recognizedText?.trim();
        return [t('期望文字「{text}」', { text: params.expectedText }),
          text !== undefined && (text ? t('识别文字「{text}」', { text }) : t('未读到文字'))].filter(Boolean).join(' · ');
      }
      default: return t('此算法没有提供特征示意图。');
    }
  }

  function images(info, bounds) {
    const color = info.legend === 'color';
    const items = [
      ['crop', bounds ? '候选原图' : '区域原图'],
      ['reference', color ? '参考色' : '参考特征'],
      ['candidate', color ? '颜色掩码' : '候选特征'],
    ].filter(([id]) => info[id]);
    const container = el('images');
    container.replaceChildren();
    function picture(parent, [id, label], expanded) {
      const frame = document.createElement(expanded ? 'figure' : 'button');
      const image = document.createElement('img');
      image.src = info[id];
      image.alt = '';
      if (id !== 'crop') image.className = 'feature-samples';
      const caption = document.createElement(expanded ? 'figcaption' : 'span');
      caption.textContent = t(label);
      frame.append(image, caption);
      if (!expanded) {
        frame.type = 'button';
        frame.title = t('放大对比');
        frame.addEventListener('click', () => {
          el('zoom-title').textContent = el('title').textContent + ' · ' + el('result').textContent;
          el('explanation').textContent = el('legend').textContent;
          el('comparison').replaceChildren();
          for (const item of items) picture(el('comparison'), item, true);
          zoom.showModal();
        });
      }
      parent.append(frame);
    }
    for (const item of items) picture(container, item, false);
  }

  function display(data) {
    const { inspection, score, threshold, searchStage, bounds, status } = data;
    const label = t(({ matched: '已匹配', ambiguous: '匹配有歧义', miss: '未匹配',
      reference: '仅查看登记特征' })[status] ?? '无法判断');
    const percent = n => Math.round(n * 1000) / 10;
    const stageName = hmtI18n.viewSearchStages[searchStage];
    const result = el('result');
    result.dataset.status = status;
    result.textContent = [label, Number.isFinite(score) && t('匹配度 {score}%', { score: percent(score) }),
      Number.isFinite(threshold) && t('阈值 {score}%', { score: percent(threshold) }),
      stageName && t(stageName), data.capturedAt && t('取帧 {time}', { time: new Date(data.capturedAt).toLocaleTimeString() }),
    ].filter(Boolean).join(' · ');
    current.region = inspection.region;
    current.search = data.searchedRegion;
    current.bounds = bounds;
    current.status = status;
    boxes([label, Number.isFinite(score) && percent(score) + '%'].filter(Boolean).join(' · '));
    images(inspection, bounds);
    el('legend').textContent = explanation(inspection, current.feature.params);
    sync(current.view, true);
  }

  // Coalesce clicks while the worker is busy. Never paint an earlier response
  // over a newer selection, including a second inspection of the same feature.
  async function read(request) {
    busy = true;
    try {
      const data = await call('inspectViewFeature', {
        featureId: request.feature.featureId, referenceOnly: screen.hidden || !previewPaused.hidden,
      });
      if (request === current) display(data);
    } catch (error) {
      if (request !== current) return;
      const detail = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '');
      el('result').dataset.status = 'miss';
      el('result').textContent = hmtI18n.localizeDiagnostic(locale, detail);
    } finally {
      busy = false;
      if (request === current) el('refresh').disabled = false;
      else if (current) await read(current);
    }
  }

  function show(view, feature, link) {
    if (zoom.open) zoom.close();
    current = { view, feature, link, status: 'pending', region: feature.region, search: feature.searchRegion };
    panel.hidden = false;
    el('title').textContent = el('title').title = [feature.targetId, feature.state, viewFeatureLabel(feature.kind)]
      .filter(Boolean).join(' · ');
    el('result').textContent = t('正在处理…');
    el('result').dataset.status = 'pending';
    el('refresh').disabled = true;
    el('legend').textContent = '';
    el('images').replaceChildren();
    el('follow').hidden = !link;
    el('follow').textContent = el('follow').title = link?.title ?? '';
    sync(view);
    boxes(t('特征区域'));
    if (library.scrollHeight > library.clientHeight) library.scrollTop = library.scrollHeight;
    if (!busy) return read(current);
  }

  el('close').addEventListener('click', close);
  el('edit').addEventListener('click', () => edit(current.view.viewId, current.feature.featureId));
  el('refresh').addEventListener('click', () => show(current.view, current.feature, current.link));
  el('follow').addEventListener('click', () => current.link?.follow());
  library.addEventListener('sidebar-hide', close);
  window.addEventListener('preview-changed', close);
  const observer = new ResizeObserver(() => layout());
  observer.observe(screen);
  observer.observe(stage);
  return { show, sync };
}
