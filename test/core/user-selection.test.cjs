'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');
const { createUserSelection, selectionLimit } = require('../../desktop/core/user-selection.cjs');

function setup(t, options = {}) {
  const api = createMirrorApi({ file: ':memory:', sequenceFile: ':memory:', ...options });
  t.after(() => api.close());
  return api;
}

const wait = { type: 'wait', durationMs: 1 };
const region = { x: 0.1, y: 0.2, width: 0.4, height: 0.5 };

test('only explicit selection exposes a view, its links or the selected feature and target', async t => {
  const api = setup(t);
  const { viewId } = await api.view('createView', { appId: 'demo', name: 'Home' });
  const other = await api.view('createView', { appId: 'demo', name: 'Menu' });
  const { linkId } = await api.view('linkViews', { fromViewId: viewId, toViewId: other.viewId, action: 'Open' });
  const { featureId } = await api.view('createViewFeature', {
    viewId, frameRef: 'sample', feature: { kind: 'color', role: 'required', targetId: 'menu', region },
  }, { readFrame: async () => ({
    width: 80, height: 40, mime: 'image/rgba', data: Buffer.alloc(80 * 40 * 4, 255), frameId: 'sample',
  }) });
  assert.deepEqual(await api.getUserSelection(), { selection: null, selections: [] });
  api.setUserSelection({ kind: 'view', viewId });
  const { selection } = await api.getUserSelection();
  assert.equal(selection.view.name, 'Home');
  assert.equal(selection.links[0].linkId, linkId);
  assert.ok(selection.selectedAt > 0);
  api.setUserSelection({ kind: 'view', viewId, featureId });
  await api.view('updateView', { viewId, name: 'Dashboard' });
  const { selection: detail } = await api.getUserSelection();
  assert.equal(detail.view.name, 'Dashboard');
  assert.equal(detail.feature.featureId, featureId);
  assert.deepEqual(detail.feature.region, region);
  assert.equal(detail.target.targetId, 'menu');
  await api.view('removeViewFeature', { featureId });
  assert.equal((await api.getUserSelection()).selection, null);
  api.setUserSelection({ kind: 'view', viewId });
  await api.view('removeView', { viewId });
  assert.equal((await api.getUserSelection()).selection, null);
});

test('saved step and check context tracks its revision, neighbors and matching execution only', async t => {
  const session = { screen: {}, screenId: 'one', attempt: 1, viewSessionId: 'sample' };
  const api = setup(t, {
    currentSession: () => session, withInput: fn => fn({}),
    requestCapture: async () => ({
      attempt: 1, frameId: 'sample:1', capturedAt: Date.now(), width: 10, height: 10,
      mime: 'image/rgba', data: Buffer.alloc(400, 255),
    }),
  });
  const checks = ['#000000', '#FFFFFF'].map(expected => ({ kind: 'color', expected, region }));
  const steps = [wait, { type: 'assert_frame', checks }, { ...wait, label: 'Done' }];
  const { sequenceId, revision } = await api.sequence('saveSequence', { name: 'Colors', steps });
  const ref = { sequenceId, revision };
  api.setUserSelection({ kind: 'sequence', ...ref });
  const { selection: summary } = await api.getUserSelection();
  assert.equal(summary.sequenceName, 'Colors');
  assert.equal(summary.stepCount, 3);
  assert.equal(summary.steps, undefined);
  api.setUserSelection({ kind: 'step', ...ref, stepIndex: 1, checkIndex: 0 });
  const run = await api.sequence('runSequence', ref);
  const { selection } = await api.getUserSelection();
  assert.equal(selection.stepNumber, 2);
  assert.equal(selection.checkNumber, 1);
  assert.equal(selection.check.expected, '#000000');
  assert.deepEqual(selection.check, selection.step.checks[0]);
  assert.equal(selection.previousStep.stepIndex, 0);
  assert.equal(selection.nextStep.label, 'Done');
  assert.equal(selection.lastExecution.runId, run.runId);
  assert.deepEqual(selection.lastExecution.checks.map(check => [check.index, check.status]), [[0, 'failed']]);
  const updated = await api.sequence('saveSequence', { ...ref, name: 'New', steps });
  assert.equal((await api.getUserSelection()).selection, null);
  api.setUserSelection({ kind: 'step', sequenceId, revision: updated.revision, stepIndex: 1 });
  assert.equal((await api.getUserSelection()).selection.lastExecution, undefined);
  await api.sequence('removeSequence', { sequenceId, revision: updated.revision });
  assert.equal((await api.getUserSelection()).selection, null);
});

test('draft positions do not resolve to saved data, including newly inserted checks', async t => {
  const api = setup(t);
  const { sequenceId, revision } = await api.sequence('saveSequence', { name: 'Existing', steps: [wait] });
  const ref = { kind: 'step', sequenceId, revision, stepIndex: 0 };
  for (const target of [{ ...ref, dirty: true }, { kind: 'step', stepIndex: 0, checkIndex: 0, dirty: true }]) {
    api.setUserSelection(target);
    const { selection } = await api.getUserSelection();
    assert.equal(selection.dirty, true);
    assert.equal(selection.stepNumber, 1);
    assert.equal(selection.step, undefined);
    assert.equal(selection.sequenceName, undefined);
    assert.equal(selection.check, undefined);
  }
  for (const target of [{ ...ref, checkIndex: 0 }, { ...ref, stepIndex: 1 }]) {
    api.setUserSelection(target);
    assert.equal((await api.getUserSelection()).selection, null);
  }
});

test('invalid references cannot replace a selection or inject desktop content', async t => {
  const api = setup(t);
  api.setUserSelection({ kind: 'sequence', dirty: true });
  for (const target of [
    { kind: 'view', viewId: '' }, { kind: 'sequence', sequenceId: 'one' },
    { kind: 'step', stepIndex: 0 }, { kind: 'step', dirty: true, stepIndex: -1 },
    { kind: 'step', dirty: true, stepIndex: 128 }, { kind: 'step', dirty: true, stepIndex: 0, checkIndex: 16 },
    { kind: 'step', dirty: true, stepIndex: 0, step: wait },
  ]) assert.throws(() => api.setUserSelection(target), { code: 'INVALID_ARGUMENT' });
  assert.equal((await api.getUserSelection()).selection.kind, 'sequence');
  api.setUserSelection(null);
  assert.equal((await api.getUserSelection()).selection, null);
});

test('mixed selections keep the last occurrence and prune only expired references', async t => {
  const api = setup(t);
  const { viewId } = await api.view('createView', { appId: 'demo', name: 'Dashboard' });
  const { sequenceId, revision } = await api.sequence('saveSequence', { name: 'Existing', steps: [wait] });
  const box = { kind: 'region', number: 4, frameWidth: 1080, frameHeight: 1920, region: { ...region } };
  const view = { kind: 'view', viewId };
  const step = { kind: 'step', sequenceId, revision, stepIndex: 0 };
  api.setUserSelection([view, box, step, view, { ...box, number: 7 }]);
  box.region.x = 0;
  const first = await api.getUserSelection();
  assert.deepEqual(first.selections.map(item => item.kind), ['region', 'step', 'view', 'region']);
  assert.equal(first.selection.number, 7);
  assert.equal(first.selections[2].view.name, 'Dashboard');
  assert.deepEqual(first.selections[0].region, region);
  first.selections[0].region.x = 0;
  assert.deepEqual((await api.getUserSelection()).selections[0].region, region);
  await api.sequence('saveSequence', { name: 'Changed', sequenceId, revision, steps: [wait] });
  await api.view('removeView', { viewId });
  assert.deepEqual((await api.getUserSelection()).selections.map(item => item.number), [4, 7]);
  api.setUserSelection([box, view, step]);
  assert.equal((await api.getUserSelection()).selection.number, 4);
  api.setUserSelection([]);
  assert.deepEqual(await api.getUserSelection(), { selection: null, selections: [] });
});

test('numbered regions must be normalized full-frame rectangles with no image or free text', async t => {
  const api = setup(t);
  const box = { kind: 'region', number: 1, frameWidth: 100, frameHeight: 200, region };
  const references = api.setUserSelection(box);
  references[0].region.x = 0;
  for (const invalid of [
    { number: 0 }, { number: 1.5 }, { frameWidth: 0 }, { frameHeight: -1 },
    { image: 'image' }, { prompt: 'test' }, { region: { ...region, width: 0 } },
    { region: { ...region, x: 0.8 } }, { region: { ...region, y: -0.1 } },
  ]) assert.throws(() => api.setUserSelection([box, { ...box, ...invalid }]), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => api.setUserSelection(Array(selectionLimit + 1).fill(box)), { code: 'INVALID_ARGUMENT' });
  const { selection, selections } = await api.getUserSelection();
  assert.equal(selections.length, 1);
  assert.deepEqual(selection.region, region);
  assert.equal(selection.frameWidth, 100);
  assert.equal(selection.frameHeight, 200);
});

test('batch lookups share one saved sequence, view and execution snapshot per read', async () => {
  const calls = [];
  const api = createUserSelection({
    async view(method) {
      calls.push(method);
      return { view: { features: [{ featureId: 'button' }], targets: [] }, links: [] };
    },
    async sequence(method) {
      calls.push(method);
      if (method === 'sequenceStatus') return {};
      return { revision: 2, name: 'Private', steps: [wait, wait] };
    },
  });
  const step = { kind: 'step', sequenceId: 'one', revision: 2 };
  api.setUserSelection([
    { kind: 'view', viewId: 'id' }, { kind: 'view', viewId: 'id', featureId: 'button' },
    { ...step, stepIndex: 0 }, { ...step, stepIndex: 1 }, { ...step, stepIndex: 2, dirty: true },
  ]);
  const { selections, selection } = await api.getUserSelection();
  assert.equal(selections.length, 5);
  assert.deepEqual(calls, ['getViewDetails', 'getSequence', 'sequenceStatus']);
  assert.equal(selection.stepNumber, 3);
  assert.equal(selection.dirty, true);
  assert.equal(selection.sequenceName, undefined);
  assert.equal(selection.step, undefined);
});

test('a lookup superseded during an asynchronous read cannot return or clear the next selection', async t => {
  const api = setup(t);
  const { viewId } = await api.view('createView', { appId: 'demo', name: 'Home' });
  for (const id of [viewId, 'deleted']) {
    api.setUserSelection([{ kind: 'view', viewId: id }, { kind: 'step', stepIndex: 2, dirty: true }]);
    const pending = api.getUserSelection();
    api.setUserSelection({ kind: 'sequence', dirty: true });
    assert.deepEqual(await pending, { selection: null, selections: [] });
    assert.equal((await api.getUserSelection()).selection.kind, 'sequence');
  }
});
