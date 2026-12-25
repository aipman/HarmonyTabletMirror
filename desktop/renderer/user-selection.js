'use strict';

// References are shared across panels. Editing a selected item updates its
// metadata in place without changing the order in which the user picked it.
const userSelection = (() => {
  const badge = document.getElementById('user-selection');
  const label = document.getElementById('user-selection-label');
  const clearButton = document.getElementById('user-selection-clear');
  const listeners = new Set();
  const limit = 128;
  let active = new Map();
  let syncRevision = 0;
  let nextId = 1;

  function key(target) {
    if (target.kind === 'region') return 'region/' + target.number;
    if (target.kind === 'testCase') return 'case/' + target.caseId;
    return JSON.stringify(target.kind === 'view'
      ? ['view', target.viewId, target.featureId]
      : [target.kind, target.sequenceId, target.stepIndex, target.checkIndex]);
  }

  const entries = () => [...active.values()];
  const items = () => entries().map(item => item.target);
  const current = () => entries().at(-1)?.target ?? null;
  const has = target => active.has(key(target));

  function notify(added) {
    const last = current();
    for (const listener of listeners) listener(last, added);
  }

  function commit(next, added) {
    if (next.size > limit) {
      badge.hidden = false;
      label.textContent = t('最多选择 {count} 项，请先取消部分选择', { count: limit });
      return false;
    }
    if (JSON.stringify([...next.values()]) === JSON.stringify(entries())) return true;
    const previous = active;
    active = next;
    const list = entries();
    const name = list.at(-1)?.name;
    badge.hidden = !list.length;
    label.textContent = !list.length ? '' : list.length === 1 ? t('已选 · {name}', { name })
      : t('已选 {count} 项 · {name}', { count: list.length, name });
    label.title = list.length ? [...list.map(item => item.name), t('Agent 可通过 MCP 读取此选择')].join('\n') : '';
    const selection = items();
    const oldTargets = [...previous.values()].map(item => item.target);
    if (JSON.stringify(selection) !== JSON.stringify(oldTargets)) {
      const revision = ++syncRevision;
      // Keep the original single-target IPC shape for legacy clients.
      tablet.setUserSelection(selection.length > 1 ? selection : selection[0] ?? null).catch(() => {
        if (revision !== syncRevision) return;
        active = new Map();
        badge.hidden = false;
        label.textContent = t('选择同步失败，请重选');
        label.title = '';
        void tablet.setUserSelection(null).catch(() => {});
        notify();
      });
    }
    notify(added);
    return true;
  }

  function select(target, name) {
    if (!target) return clear();
    const identity = key(target);
    const existing = active.get(identity);
    // An editor can reorder steps and rename items while their references
    // are embedded in multiple drafts. IDs stay local to the renderer.
    const entry = { id: existing?.id ?? nextId++, target, name };
    return commit(new Map(active).set(identity, entry), existing ? undefined : target);
  }

  function remove(target) {
    const next = new Map(active);
    next.delete(key(target));
    return commit(next);
  }

  function toggle(target, name) {
    return has(target) ? remove(target) : select(target, name);
  }

  function map(update) {
    const next = new Map();
    for (const item of active.values()) {
      const changed = update(item.target, item.name);
      if (changed === null) continue;
      const entry = changed ? { id: item.id, target: changed.target, name: changed.name } : item;
      next.set(key(entry.target), entry);
    }
    return commit(next);
  }

  const prune = predicate => map((target, name) => predicate(target, name) ? null : undefined);
  function clear(kind) {
    if (!active.size) badge.hidden = true;
    return prune(target => !kind || target.kind === kind);
  }

  clearButton.title = t('清除当前选择');
  clearButton.addEventListener('click', () => clear());
  return { select, remove, toggle, has, map, prune, clear, current, items, entries, watch: listener => listeners.add(listener) };
})();
