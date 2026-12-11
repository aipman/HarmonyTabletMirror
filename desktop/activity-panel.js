'use strict';

(() => {
  const stream = document.querySelector('#activity-items');
  const empty = document.querySelector('#activity-empty');
  const rows = new Map();
  const statuses = { running: '执行中', completed: '已完成', failed: '调用失败', interrupted: '已中断' };
  const shortTime = new Intl.DateTimeFormat(locale, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const fullTime = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' });

  function field(list, label, value) {
    const name = document.createElement('dt');
    name.textContent = label;
    const text = document.createElement('dd');
    text.textContent = value;
    list.append(name, text);
  }

  function show(entry) {
    let row = rows.get(entry.id);
    if (!row) {
      row = document.createElement('details');
      row.dataset.start = entry.startedAt;
      row.append(document.createElement('summary'), document.createElement('dl'));
      const next = [...stream.querySelectorAll(':scope > details')].find(item => Number(item.dataset.start) <= entry.startedAt);
      stream.insertBefore(row, next ?? null);
      rows.set(entry.id, row);
    }
    row.dataset.status = entry.status;
    const summary = row.firstElementChild;
    const time = document.createElement('time');
    const instant = entry.finishedAt ?? entry.startedAt;
    time.dateTime = new Date(instant).toISOString();
    time.textContent = shortTime.format(instant);
    const source = entry.source === 'mcp' ? entry.actor || t('未命名 Agent') : t(entry.source === 'cli' ? 'CLI' : '桌面端');
    const label = document.createElement('span');
    const subject = entry.result?.targetId ?? entry.result?.viewName ?? entry.result?.name;
    label.textContent = [source, entry.command, subject, t(statuses[entry.status] ?? '已完成')].filter(Boolean).join(' · ');
    summary.replaceChildren(time, label);
    const detail = row.lastElementChild;
    detail.replaceChildren();
    field(detail, t('开始时间'), fullTime.format(entry.startedAt));
    if (entry.finishedAt !== undefined) field(detail, t('结束时间'), fullTime.format(entry.finishedAt));
    for (const [key, value] of Object.entries(entry.result ?? {})) {
      field(detail, key, value === 'queued' ? t('已入队') : String(value));
    }
    empty.hidden = true;
    if (rows.size > 300) {
      const oldest = stream.lastElementChild;
      for (const [id, item] of rows) {
        if (item !== oldest) continue;
        rows.delete(id);
        oldest.remove();
        break;
      }
    }
  }

  tablet.activityChanged(show);
  void tablet.activityList().then(entries => {
    for (const entry of entries) {
      if (!rows.has(entry.id)) show(entry);
    }
  }).catch(() => {});
})();
