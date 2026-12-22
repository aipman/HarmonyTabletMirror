'use strict';

// The tree, step editor and assertion preview share one explicit desktop selection.
// Send only references over IPC. Labels are local UI text and may change on refresh.
const userSelection = (() => {
  const badge = document.getElementById('user-selection');
  const label = document.getElementById('user-selection-label');
  const clearButton = document.getElementById('user-selection-clear');
  const listeners = new Set();
  let active = null;

  function select(target, name) {
    badge.hidden = !target;
    label.textContent = target ? t('已选 · {name}', { name }) : '';
    label.title = target ? name + ' · ' + t('Agent 可通过 MCP 读取此选择') : '';
    if (JSON.stringify(target) === JSON.stringify(active)) return;
    active = target;
    tablet.setUserSelection(target).catch(() => {
      if (active !== target) return;
      active = null;
      badge.hidden = false;
      label.textContent = t('选择同步失败，请重选');
      label.title = '';
      for (const listener of listeners) listener(null);
    });
    for (const listener of listeners) listener(target);
  }

  function clear(kind) {
    if (!kind || active?.kind === kind) select(null);
  }

  clearButton.title = t('清除当前选择');
  clearButton.addEventListener('click', () => clear());
  return { select, clear, current: () => active, watch: listener => listeners.add(listener) };
})();
