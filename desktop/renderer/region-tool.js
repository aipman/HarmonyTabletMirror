'use strict';

// The overlay is a sibling of #screen. It never changes the canvas pixels
// used for screenshots, recognition, recording or remote input coordinates.
(() => {
  const tool = document.getElementById('region-tool');
  const layer = document.getElementById('region-layer');
  const boxes = new Map();
  let frame;
  let nextNumber = 1;
  let drag;

  function ready() {
    return session?.firstFrame && !session.stopping && !session.previewPaused &&
      !canvas.hidden && canvas.width && canvas.height;
  }

  function position(node, region) {
    const { x, y, width, height } = region;
    Object.assign(node.style, {
      left: x * 100 + '%', top: y * 100 + '%', width: width * 100 + '%', height: height * 100 + '%',
    });
  }

  function layout() {
    if (!ready()) return;
    // The canvas and overlay share the same scrolling parent in 1:1 mode.
    const width = canvas.offsetWidth;
    const height = canvas.offsetHeight;
    const labels = Array.from(boxes.values(), ({ target, tag }) => ({
      tag, region: target.region, w: tag.offsetWidth, h: tag.offsetHeight,
    }));
    Object.assign(layer.style, {
      left: canvas.offsetLeft + 'px', top: canvas.offsetTop + 'px', width: width + 'px', height: height + 'px',
    });
    const placed = [];
    for (const { region, tag, w, h } of labels) {
      const x = region.x * width;
      const y = region.y * height;
      // Try both ends of each horizontal edge so overlapping boxes can
      // still be selected and removed independently.
      const xs = [x, x + region.width * width - w].map(left => Math.max(0, Math.min(width - w, left)));
      const bottom = y + region.height * height;
      const choices = [y - h, bottom, y, bottom - h].filter(top => top >= 0 && top + h <= height)
        .flatMap(top => xs.map(left => ({ left, top, right: left + w, bottom: top + h })));
      const label = choices.find(a => placed.every(b =>
        a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top)) ??
        choices[0] ?? { left: xs[0], top: 0, right: xs[0] + w, bottom: h };
      placed.push(label);
      tag.style.left = (label.left - x) + 'px';
      tag.style.top = (label.top - y) + 'px';
    }
  }

  function cancelDrag() {
    if (!drag) return;
    const { id, draft } = drag;
    drag = null;
    delete layer.dataset.drawing;
    draft.remove();
    if (layer.hasPointerCapture(id)) layer.releasePointerCapture(id);
  }

  function setMode(enabled) {
    cancelDrag();
    if (enabled) {
      releaseTouch();
      canvas.blur();
      stage.dataset.marking = 'true';
    } else {
      delete stage.dataset.marking;
    }
    canvas.tabIndex = enabled ? -1 : 0;
    tool.setAttribute('aria-pressed', String(enabled));
    tool.title = t(enabled ? '退出框选，恢复设备操作（Esc）' : '框选画面区域并引用给 Agent，也可按住 Ctrl 拖动');
    if (ready()) updateKeyboardFocus();
  }

  function syncFrame() {
    const available = !!ready();
    tool.disabled = !available;
    if (!available || frame?.id !== session.id || frame.width !== canvas.width || frame.height !== canvas.height) {
      if (frame?.id !== session?.id) nextNumber = 1;
      setMode(false);
      boxes.clear();
      layer.replaceChildren();
      userSelection.clear('region');
      frame = available ? { id: session.id, width: canvas.width, height: canvas.height } : null;
    }
    layer.hidden = !available;
    layout();
  }

  function markSelected() {
    for (const { target, node, button } of boxes.values()) {
      const selected = userSelection.has(target);
      node.dataset.selected = String(selected);
      button.setAttribute('aria-pressed', String(selected));
      button.title = t(selected ? 'Ctrl + 点击取消引用标记框 #{number}' : 'Ctrl + 点击引用标记框 #{number}', target);
    }
  }

  function addBox(region) {
    const number = nextNumber;
    const target = { kind: 'region', number, region, frameWidth: frame.width, frameHeight: frame.height };
    const name = t('标记框 #{number}', target);
    if (!userSelection.select(target, name)) return;
    nextNumber++;
    const node = document.createElement('div');
    node.className = 'region-box';
    node.dataset.number = number;
    position(node, region);
    const tag = document.createElement('div');
    tag.className = 'region-tag';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'region-number';
    button.dataset.referenceTarget = 'true';
    button.textContent = '#' + number;
    button.setAttribute('aria-label', name);
    const toggle = () => userSelection.toggle(target, name);
    button.onclick = event => {
      if (isReferenceClick(event)) toggle();
    };
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'region-remove';
    remove.textContent = '×';
    remove.title = t('删除标记框 #{number}', target);
    remove.setAttribute('aria-label', remove.title);
    remove.onclick = () => {
      boxes.delete(number);
      node.remove();
      userSelection.remove(target);
      layout();
    };
    tag.append(button, remove);
    node.append(tag);
    layer.append(node);
    boxes.set(number, { node, tag, target, button, toggle });
    markSelected();
    layout();
  }

  function rectangle(event) {
    const end = point(event);
    const { start } = drag;
    const width = Math.abs(end.x - start.x);
    const height = Math.abs(end.y - start.y);
    if (width * canvas.clientWidth < 4 || height * canvas.clientHeight < 4) return null;
    return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width, height };
  }

  function beginDrag(event) {
    const selecting = isReferenceClick(event);
    if ((!stage.dataset.marking && !selecting) || drag || !ready() || event.button !== 0 || event.target.closest('button')) return;
    event.preventDefault();
    canvas.blur();
    // Latch the gesture to its pointer, never to the keyboard state. The
    // overlay keeps capture even if Control is released before the mouse.
    layer.dataset.drawing = 'true';
    layer.setPointerCapture(event.pointerId);
    const draft = document.createElement('div');
    draft.className = 'region-draft';
    draft.hidden = true;
    const box = boxes.get(Number(event.target.closest('.region-box')?.dataset.number));
    drag = { id: event.pointerId, start: point(event), draft, box: selecting ? box : null };
    layer.append(draft);
  }
  layer.addEventListener('pointerdown', beginDrag);
  // Control may already be held when the pointer enters this window.
  canvas.addEventListener('pointerdown', beginDrag, true);
  layer.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    if (!(event.buttons & 1) || !ready()) return cancelDrag();
    const region = rectangle(event);
    drag.draft.hidden = !region;
    if (region) position(drag.draft, region);
  });
  layer.addEventListener('pointerup', event => {
    if (drag?.id !== event.pointerId) return;
    const { start, box } = drag;
    const region = rectangle(event);
    cancelDrag();
    if (!ready()) return;
    if (region) addBox(region);
    else if (box && pointerDistance(start, point(event)) < 5) box.toggle();
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    layer.addEventListener(type, event => { if (drag?.id === event.pointerId) cancelDrag(); });
  }
  window.addEventListener('blur', cancelDrag);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (drag || stage.dataset.marking) && !event.isComposing) setMode(false);
  });
  tool.onclick = () => { if (ready()) setMode(!stage.dataset.marking); };
  userSelection.watch(markSelected);
  const observer = new ResizeObserver(layout);
  observer.observe(stage);
  observer.observe(canvas);
  window.addEventListener('preview-changed', syncFrame);
  syncFrame();
})();
