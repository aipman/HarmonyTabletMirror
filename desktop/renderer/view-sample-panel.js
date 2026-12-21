'use strict';

function createViewSamplePanel({ call, run, apps, selected, currentFrame }) {
  const element = id => document.getElementById('view-samples-' + id);
  const dialog = document.getElementById('view-samples');
  const expected = element('expected');
  const preview = element('preview');
  const list = element('list');
  const limit = 12;
  const verdicts = { wrong: '错认', missed: '漏认', ambiguous: '匹配有歧义', correct: '正确' };
  const names = new Map();
  let samples = [];
  let frame;
  let editing;

  function viewName(id) {
    return id ? names.get(id) ?? t('视图已删除') : t('未知页');
  }

  function showEditor(sample, source = frame) {
    editing = sample;
    if (source) preview.src = source.url;
    else preview.removeAttribute('src');
    preview.hidden = !source;
    element('empty-frame').hidden = !!source;
    element('capture').hidden = !!sample;
    element('cancel').hidden = !sample;
    element('privacy').hidden = !!sample;
    element('save').textContent = t(sample ? '保存标注' : '保存当前截图');
    element('save').disabled = !source;
    element('label').value = sample?.label ?? '';
    expected.value = sample ? (sample.expectedViewId ?? '@unknown') : selected()?.viewId ?? '';
    if (sample?.expectedMissing || expected.selectedIndex < 0) expected.value = '';
  }

  function updateSelection() {
    const boxes = list.querySelectorAll('input');
    const count = list.querySelectorAll('input:checked').length;
    for (const box of boxes) box.disabled = samples[box.value].expectedMissing || (!box.checked && count >= limit);
    element('count').textContent = boxes.length
      ? t('共 {total} 张，已选 {count} / {limit}。回放不会操作设备。', { total: boxes.length, count, limit })
      : t('还没有保存的样本');
    element('select').textContent = t(count ? '清空选择' : '选取前 12 张');
    element('select').disabled = !samples.some(sample => !sample.expectedMissing);
    element('replay').disabled = !count;
  }

  function selectBatch(enabled) {
    let count = 0;
    for (const box of list.querySelectorAll('input')) {
      box.checked = enabled && !samples[box.value].expectedMissing && count < limit;
      if (box.checked) count++;
    }
    updateSelection();
  }

  function row(sample, index) {
    const { sampleId, label, width, height, expectedViewId, expectedMissing } = sample;
    const item = document.createElement('li');
    const title = label || t('样本 {id}', { id: sampleId.slice(0, 8) });
    const heading = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = index;
    heading.append(box, title + ' · ' + width + ' × ' + height);
    const annotation = document.createElement('span');
    annotation.textContent = expectedMissing ? t('预期视图已删除，请修正标注') : t('预期为「{name}」', { name: viewName(expectedViewId) });
    const actions = document.createElement('div');
    actions.className = 'view-row';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.textContent = t('查看与标注');
    edit.addEventListener('click', run(async () => {
      const source = await call('previewViewSample', { sampleId });
      if (!dialog.open) return;
      showEditor(sample, source);
      expected.focus();
    }));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'view-remove';
    remove.textContent = t('删除样本');
    remove.addEventListener('click', run(async () => {
      if (!window.confirm(t('删除「{name}」及对应的本地截图？', { name: title }))) return;
      await call('removeViewSample', { sampleId });
      await reload();
      return t('样本已删除');
    }));
    actions.append(edit, remove);
    item.append(heading, annotation, document.createElement('output'), actions);
    return item;
  }

  async function reload() {
    const result = await call('listViewSamples');
    if (!dialog.open) return;
    samples = result.samples;
    names.clear();
    expected.replaceChildren(new Option(t('请选择视图'), ''), new Option(t('未知页'), '@unknown'));
    for (const app of apps()) {
      const scope = app.appId === '@device' ? t('设备视图') : app.appId;
      for (const view of app.views) {
        names.set(view.viewId, scope + ' / ' + view.name);
        expected.append(new Option(viewName(view.viewId), view.viewId));
      }
    }
    showEditor();
    list.replaceChildren(...samples.map(row));
    selectBatch(true);
  }

  function showResult(item, result) {
    const actual = (result.matches ?? []).map(({ viewId, similarity }) => {
      const score = Number.isFinite(similarity) ? ' ' + Math.round(similarity * 100) + '%' : '';
      return viewName(viewId) + score;
    });
    const output = item.querySelector('output');
    output.dataset.verdict = result.verdict;
    output.textContent = [
      t(verdicts[result.verdict]),
      t('实际为「{name}」', { name: actual.join(' / ') || viewName(result.viewId) }),
      result.needsReview && t('请复核候选视图'),
    ].filter(Boolean).join(' · ');
  }

  element('open').addEventListener('click', () => {
    frame = currentFrame();
    dialog.showModal();
    void run(reload)();
  });
  dialog.addEventListener('close', () => {
    frame = editing = undefined;
    samples = [];
    names.clear();
    preview.removeAttribute('src');
    list.replaceChildren();
    element('label').value = '';
  });
  element('refresh').addEventListener('click', run(reload));
  element('capture').addEventListener('click', run(async () => {
    const source = await tablet.viewCapture();
    if (!dialog.open) return;
    frame = source;
    preview.src = frame.url;
    preview.hidden = false;
    element('empty-frame').hidden = true;
    element('save').disabled = false;
  }));
  element('cancel').addEventListener('click', () => showEditor());
  element('save').addEventListener('click', run(async () => {
    if (!expected.reportValidity()) return;
    const annotation = { expectedViewId: expected.value === '@unknown' ? null : expected.value, label: element('label').value.trim() };
    const modifying = !!editing;
    if (editing) await call('labelViewSample', { sampleId: editing.sampleId, ...annotation });
    else await call('saveViewSample', { frameRef: frame.frameRef, ...annotation });
    await reload();
    return t(modifying ? '标注已更新' : '样本已保存');
  }));
  list.addEventListener('change', updateSelection);
  element('select').addEventListener('click', () => selectBatch(!list.querySelector('input:checked')));
  element('replay').addEventListener('click', run(async () => {
    const boxes = [...list.querySelectorAll('input:checked')];
    for (const output of list.querySelectorAll('output')) output.textContent = '';
    const { counts, results } = await call('replayViewSamples', {
      samples: boxes.map(box => ({ sampleId: samples[box.value].sampleId })),
    });
    if (!dialog.open) return;
    for (const result of results) showResult(boxes[result.index].closest('li'), result);
    element('status').dataset.error = String(counts.wrong + counts.missed + counts.ambiguous > 0);
    return t('正确 {correct} · 错认 {wrong} · 漏认 {missed} · 歧义 {ambiguous}', counts);
  }));
}
