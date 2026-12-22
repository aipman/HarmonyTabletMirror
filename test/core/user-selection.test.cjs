'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMirrorApi } = require('../../desktop/core/mirror-api.cjs');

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
  assert.deepEqual(await api.getUserSelection(), { selection: null });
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

test('a lookup superseded during an asynchronous read cannot return or clear the next selection', async t => {
  const api = setup(t);
  const { viewId } = await api.view('createView', { appId: 'demo', name: 'Home' });
  for (const id of [viewId, 'deleted']) {
    api.setUserSelection({ kind: 'view', viewId: id });
    const pending = api.getUserSelection();
    api.setUserSelection({ kind: 'sequence', dirty: true });
    assert.equal((await pending).selection, null);
    assert.equal((await api.getUserSelection()).selection.kind, 'sequence');
  }
});
