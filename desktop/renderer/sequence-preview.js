'use strict';

// The outline is a sibling of the video canvas. Only the local preview sees it.
function createSequencePreview(el, readRegion, expand, selectCheck) {
  const screen = document.getElementById('screen');
  const stage = document.getElementById('stage');
  const overlay = el('overlay');
  const outline = el('outline');
  const inspector = el('inspector');
  let current;
  let check;
  let region;
  let original = false;

  function place(target) {
    const { x, y, width, height } = region;
    Object.assign(target.style, {
      left: x * 100 + '%', top: y * 100 + '%', width: width * 100 + '%', height: height * 100 + '%',
    });
  }

  function revealRegion() {
    if (overlay.hidden || stage.dataset.display !== 'original') return;
    // Scroll only the preview, never the window or the step editor.
    const left = screen.offsetLeft + region.x * screen.offsetWidth;
    const top = screen.offsetTop + region.y * screen.offsetHeight;
    const width = region.width * screen.offsetWidth;
    const height = region.height * screen.offsetHeight;
    if (left < stage.scrollLeft || left + width > stage.scrollLeft + stage.clientWidth) {
      stage.scrollLeft = left + (width - stage.clientWidth) / 2;
    }
    if (top < stage.scrollTop + 26 || top + height > stage.scrollTop + stage.clientHeight) {
      stage.scrollTop = top + (height - stage.clientHeight) / 2;
    }
  }

  function layout() {
    const visible = !el('panel').hidden && !screen.hidden && screen.offsetWidth && screen.offsetHeight;
    const enteredOriginal = !original && visible && stage.dataset.display === 'original';
    original = !!visible && stage.dataset.display === 'original';
    overlay.hidden = !region || !visible;
    if (!region) return;
    const full = region.width === 1 && region.height === 1;
    const percent = n => Math.round(n * 1000) / 10 + '%';
    const size = full ? t('整幅画面') : percent(region.width) + ' × ' + percent(region.height);
    el('region-info').textContent = [visible ? t('当前画面定位') : t('区域示意'), size].join(' · ');
    if (!visible) return;
    // Both elements share the same scrolling origin in 1:1 mode, including letterboxing in fit mode.
    Object.assign(overlay.style, {
      left: screen.offsetLeft + 'px', top: screen.offsetTop + 'px',
      width: screen.offsetWidth + 'px', height: screen.offsetHeight + 'px',
    });
    const nearTop = region.y * screen.offsetHeight < 26;
    outline.dataset.end = String(region.x + region.width / 2 > 0.5);
    outline.dataset.below = String(nearTop);
    outline.dataset.inside = String(nearTop && (1 - region.y - region.height) * screen.offsetHeight < 26);
    if (enteredOriginal) revealRegion();
  }

  function clear() {
    if (current) delete current.item.dataset.preview;
    if (check) delete check.item.dataset.preview;
    current = check = region = undefined;
    inspector.hidden = overlay.hidden = true;
  }

  function markSelection() {
    el('locate').setAttribute('aria-pressed', String(!!check?.item.dataset.userSelected));
  }

  function show(row, index = 0, reveal = false) {
    clear();
    if (!row?.checks?.[index]) return;
    current = row;
    check = row.checks[index];
    markSelection();
    current.item.dataset.preview = check.item.dataset.preview = 'true';
    inspector.hidden = false;
    const label = t('第 {index} 步', { index: row.number.textContent }) + ' · ' +
      t('检查项 {index}', { index: index + 1 }) + ' / ' + row.checks.length;
    el('check-title').textContent = label;
    el('marker').textContent = row.number.textContent + ' · ' + (index + 1);
    el('prev').hidden = el('next').hidden = row.checks.length === 1;
    const expected = check.describe();
    el('expectation').textContent = expected;
    const color = check.kind.value === 'color' && check.expected.value.trim();
    el('swatch').hidden = !/^#[a-f\d]{6}$/i.test(color);
    el('swatch').style.backgroundColor = el('swatch').hidden ? '' : color;
    el('locate').title = t('定位到检查项') + ' · ' + expected;
    const input = check.region.value.trim();
    try {
      region = !input && check.kind.value === 'text' ? { x: 0, y: 0, width: 1, height: 1 } : readRegion(input);
    } catch {
      el('map-region').hidden = true;
      el('region-info').textContent = t('请填写有效的检查区域');
      return;
    }
    el('map-region').hidden = false;
    place(el('map-region'));
    place(outline);
    layout();
    if (reveal) revealRegion();
  }

  function refresh() {
    if (current) show(current, Math.max(0, current.checks.indexOf(check)));
  }
  function cycle(direction) {
    const checks = current.checks;
    show(current, (checks.indexOf(check) + direction + checks.length) % checks.length, true);
    if (!current.fields.hidden) check.item.scrollIntoView({ block: 'nearest' });
  }
  el('prev').addEventListener('click', () => cycle(-1));
  el('next').addEventListener('click', () => cycle(1));
  el('clear').addEventListener('click', clear);
  el('locate').dataset.referenceTarget = 'true';
  el('locate').addEventListener('click', event => {
    if (isReferenceClick(event)) return selectCheck(current, check);
    const index = current.checks.indexOf(check);
    expand(current, true, index);
    check.item.scrollIntoView({ block: 'nearest' });
  });
  const observer = new ResizeObserver(layout);
  observer.observe(screen);
  observer.observe(stage);
  window.addEventListener('preview-changed', layout);
  return { show, clear, refresh, layout, markSelection, active: row => current === row };
}
