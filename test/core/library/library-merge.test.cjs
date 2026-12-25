'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateLibrary, selectLibrary, mergeLibrary, countStaleBindings } =
  require('../../../desktop/core/library/library-merge.cjs');

const empty = () => ({ groups: [], views: [], links: [], sequences: [] });
const region = { x: 0.4, y: 0.2, width: 0.1, height: 0.1 };
const feature = (featureId, extra) => ({
  featureId, role: 'required', kind: 'color', region, aspect: 0.5,
  algorithmId: 'color.connected-rgb', algorithmVersion: 1,
  signature: [32, 180, 255], params: { threshold: 0.4, colorTolerance: 30 }, ...extra,
});
const sequence = (steps, extra) => ({
  sequenceId: 'test', name: 'Check', steps, stepCount: steps.length, description: 'A smoke test',
  revision: 4, createdAt: 10, updatedAt: 11, ...extra,
});

function source() {
  return {
    groups: [{ groupId: 'menu', appId: 'game', name: 'Menu' }],
    views: [
      { viewId: 'home', appId: 'game', name: 'Home', groupId: 'menu', features: [
        feature('base'), feature('button', { targetId: 'settings' }),
        feature('alternative', { targetId: 'settings', variantOf: 'button', signature: [90, 150, 0] }),
      ] },
      { viewId: 'settings', appId: '@device', name: 'Settings', groupId: null, features: [feature('anchor')] },
    ],
    links: [{ linkId: 'open', fromViewId: 'home', toViewId: 'settings', targetId: 'settings', timeoutMs: 3000 }],
    sequences: [sequence([{ type: 'recognize_view', viewId: 'home', timeoutMs: 0 }, { type: 'execute_step', linkId: 'open' }])],
  };
}

function project() {
  return { ...source(), testCases: [{
    caseId: 'case', title: 'Check menu', revision: 2, stepCount: 2, automatedCount: 1,
    createdAt: 21, updatedAt: 38, preconditions: 'Sign in', postconditions: 'Stay signed in',
    steps: [
      { action: 'Open settings', expectedResult: 'Settings', sequenceId: 'test', sequenceRevision: 4 },
      { action: 'Review the label', expectedResult: 'English' },
    ],
  }] };
}

test('project scope includes manual and linked case steps without changing the two legacy scopes', () => {
  const data = project();
  assert.deepEqual(validateLibrary(selectLibrary(data, 'project')), data);
  assert.deepEqual(selectLibrary(source(), 'project'), { ...source(), testCases: [] });
  for (const scope of ['all', 'sequences']) {
    const incoming = selectLibrary(data, scope);
    assert.deepEqual(incoming, source());
    const merged = mergeLibrary(data, incoming);
    assert.equal(Object.hasOwn(merged.counts, 'testCases'), false);
    assert.deepEqual(merged.data, source());
  }
  assert.equal(countStaleBindings(data), 0);
  assert.equal(countStaleBindings(source()), 0);
});

test('project merge rewrites IDs all the way from a changed view to its linked case and is idempotent', () => {
  const local = project(), incoming = project();
  incoming.views[0].description = 'Updated';
  const snapshot = structuredClone(incoming);
  const preview = mergeLibrary(local, incoming);
  assert.deepEqual(mergeLibrary(local, incoming), preview);
  assert.deepEqual(incoming, snapshot);
  assert.deepEqual(local, project());
  assert.equal(preview.counts.testCases, 1);
  assert.equal(preview.renamed.testCases, 1);
  const { data } = preview;
  const copy = data.testCases[1];
  assert.notEqual(copy.caseId, 'case');
  assert.equal(copy.title, 'Check menu (2)');
  assert.equal(copy.steps[0].sequenceId, data.sequences[1].sequenceId);
  assert.notEqual(copy.steps[0].sequenceId, 'test');
  assert.equal(data.sequences[1].steps[0].viewId, data.views[2].viewId);
  assert.deepEqual(copy.steps[1], incoming.testCases[0].steps[1]);
  assert.deepEqual(validateLibrary(data), data);
  const again = mergeLibrary(data, incoming);
  assert.deepEqual(again.data, data);
  assert.equal(again.skipped.testCases, 1);
});

test('equivalent local sequences keep their actual revision when a case is linked or deduplicated', () => {
  const local = project(), incoming = project();
  Object.assign(local.sequences[0], { sequenceId: 'existing', revision: 17 });
  Object.assign(local.testCases[0].steps[0], { sequenceId: 'existing', sequenceRevision: 17 });
  Object.assign(local.testCases[0], { caseId: 'local', revision: 6, updatedAt: 50 });
  const reused = mergeLibrary(local, incoming);
  assert.deepEqual(reused.data, local);
  assert.equal(reused.skipped.testCases, 1);
  local.testCases.length = 0;
  const inserted = mergeLibrary(local, incoming).data;
  assert.equal(inserted.testCases[0].steps[0].sequenceId, 'existing');
  assert.equal(inserted.testCases[0].steps[0].sequenceRevision, 17);
  assert.equal(countStaleBindings(inserted), 0);
});

test('a deleted sequence cannot be revived by importing its old ID in any scope', () => {
  const local = project();
  local.sequences.length = 0;
  assert.equal(countStaleBindings(validateLibrary(local)), 1);
  for (const scope of ['all', 'sequences', 'project']) {
    const { data } = mergeLibrary(local, selectLibrary(project(), scope));
    assert.notEqual(data.sequences[0].sequenceId, 'test');
    if (scope === 'project') {
      assert.equal(data.testCases[0].steps[0].sequenceId, 'test');
      assert.equal(data.testCases[1].steps[0].sequenceId, data.sequences[0].sequenceId);
      assert.equal(countStaleBindings(data), 1);
    }
  }
});

test('deleted and outdated source bindings stay non-executable even if a local revision matches', () => {
  for (const deleted of [true, false]) {
    const local = source(), data = project();
    if (deleted) data.sequences.length = 0;
    else data.sequences[0].revision++;
    const imported = validateLibrary(data);
    assert.equal(countStaleBindings(imported), 1);
    const unchanged = mergeLibrary(empty(), imported);
    assert.deepEqual(unchanged.data, data);
    const first = mergeLibrary(local, imported);
    assert.equal(countStaleBindings(first.data), 1);
    const step = first.data.testCases[0].steps[0];
    assert.notEqual(step.sequenceId, 'test');
    assert.equal(step.sequenceRevision, 4);
    assert.deepEqual(mergeLibrary(first.data, imported).data, first.data);
  }
});

test('old pins follow a remapped sequence only when its revision has already advanced past them', () => {
  const local = source(), incoming = project();
  incoming.sequences[0].revision = 7;
  Object.assign(local.sequences[0], { sequenceId: 'same', revision: 5 });
  const newer = mergeLibrary(local, incoming).data;
  assert.equal(newer.testCases[0].steps[0].sequenceId, 'same');
  assert.equal(newer.testCases[0].steps[0].sequenceRevision, 4);
  assert.equal(countStaleBindings(newer), 1);
  local.sequences[0].revision = 3;
  const older = mergeLibrary(local, incoming).data;
  assert.equal(older.testCases[0].steps[0].sequenceId, 'test');
  assert.equal(older.testCases[0].steps[0].sequenceRevision, 4);
  assert.equal(countStaleBindings(older), 1);
});

test('manual cases remain independent and collision suffixes respect the title length limit', () => {
  const incoming = project();
  const entry = incoming.testCases[0];
  entry.title = 'x'.repeat(150) + '🎨'.repeat(5);
  entry.steps.shift();
  entry.stepCount = 1;
  entry.automatedCount = 0;
  const local = structuredClone(incoming);
  entry.preconditions = 'Sign out';
  const merged = mergeLibrary(local, incoming);
  const copy = merged.data.testCases[1];
  assert.equal(copy.title, 'x'.repeat(150) + ' (2)');
  assert.equal(copy.preconditions, 'Sign out');
  assert.equal(copy.automatedCount, 0);
  assert.deepEqual(copy.steps, entry.steps);
  assert.deepEqual(validateLibrary(merged.data), merged.data);
  assert.deepEqual(mergeLibrary(merged.data, incoming).data, merged.data);
});

test('invalid definitions and bindings that bypass normal case save rules are refused', () => {
  for (const change of [
    (c, d) => d.testCases.push(c),
    c => { c.stepCount = 3; },
    c => { c.automatedCount = 2; },
    c => { c.steps[0].expectedResult = ''; },
    c => { delete c.steps[0].sequenceRevision; },
    c => { c.steps[0].unexpected = {}; },
    (c, d) => { d.sequences[0].steps[1] = { type: 'wait', durationMs: 1 }; },
    (c, d) => { d.sequences[0].steps[1] = { type: 'recognize_view', timeoutMs: 0 }; },
    c => { c.steps = Array(65).fill(c.steps[0]); c.stepCount = c.automatedCount = 65; },
  ]) {
    const sample = project();
    change(sample.testCases[0], sample);
    assert.throws(() => validateLibrary(sample), { code: 'LIBRARY_INVALID' }, change.toString());
  }
});

test('selects only steps and the closure of their references across applications', () => {
  const data = source();
  data.groups.push({ groupId: 'other', name: 'Other', appId: 'game' });
  data.views.push({ viewId: 'other', name: 'Other', appId: 'game', features: [], groupId: 'other' });
  data.links.push({ linkId: 'label', fromViewId: 'settings', toViewId: 'other', action: 'Back' });
  assert.deepEqual(selectLibrary(data, 'all'), data);
  assert.deepEqual(selectLibrary(data, 'sequences'), source());
  data.sequences = [sequence([{ type: 'recognize_view', timeoutMs: 0 }])];
  assert.deepEqual(selectLibrary(data, 'sequences'), { ...data, links: [] });
  data.sequences = [sequence([{ type: 'wait', durationMs: 100 }])];
  assert.deepEqual(selectLibrary(data, 'sequences'), { ...empty(), sequences: data.sequences });
});

test('reuses existing equivalents by content, preserving local IDs, revisions and timestamps', () => {
  const local = source();
  const incoming = source();
  incoming.groups[0].groupId = incoming.views[0].groupId = 'new-group';
  incoming.views[0].viewId = incoming.links[0].fromViewId = incoming.sequences[0].steps[0].viewId = 'new-home';
  incoming.views[0].features[1].featureId = incoming.views[0].features[2].variantOf = 'new-button';
  incoming.links[0].linkId = incoming.sequences[0].steps[1].linkId = 'new-open';
  Object.assign(incoming.sequences[0], { sequenceId: 'other', revision: 100, updatedAt: 500 });
  const merged = mergeLibrary(local, incoming);
  assert.deepEqual(merged.data, source());
  assert.deepEqual(merged.counts, { groups: 0, views: 0, links: 0, sequences: 0 });
  assert.deepEqual(merged.skipped, { groups: 1, views: 2, links: 1, sequences: 1 });
});

test('remaps collisions down to feature variants and sequence steps without mutating either input', () => {
  const local = source();
  const incoming = source();
  incoming.groups[0].name = 'Another menu';
  incoming.views[0].description = 'Changed page';
  const clone = structuredClone(incoming);
  const result = mergeLibrary(local, incoming);
  assert.deepEqual(local, source());
  assert.deepEqual(incoming, clone);
  assert.deepEqual(result, mergeLibrary(local, incoming), 'preview must be deterministic');
  const { data, counts, skipped, renamed } = result;
  assert.deepEqual(counts, { groups: 1, views: 1, links: 1, sequences: 1 });
  assert.equal(skipped.views, 1);
  assert.equal(renamed.views, 1);
  assert.equal(renamed.sequences, 1);
  const copy = data.views[2], link = data.links[1], seq = data.sequences[1];
  assert.notEqual(copy.name, 'Home');
  assert.notEqual(copy.viewId, 'home');
  assert.equal(copy.groupId, data.groups[1].groupId);
  assert.notEqual(copy.groupId, 'menu');
  assert.equal(copy.description, 'Changed page');
  assert.equal(copy.features[2].variantOf, copy.features[1].featureId);
  assert.notEqual(copy.features[2].variantOf, 'button');
  assert.equal(link.fromViewId, copy.viewId);
  assert.equal(link.toViewId, 'settings');
  assert.notEqual(seq.sequenceId, 'test');
  assert.equal(seq.steps[0].viewId, copy.viewId);
  assert.equal(seq.steps[1].linkId, link.linkId);
  assert.deepEqual(validateLibrary(data), data);
  const again = mergeLibrary(data, incoming);
  assert.deepEqual(again.data, data);
  assert.deepEqual(again.skipped, { groups: 1, views: 2, links: 1, sequences: 1 });
});

test('does not silently bind a local dangling step to a new view or transition', () => {
  const local = { ...empty(), sequences: source().sequences };
  const { data } = mergeLibrary(local, source());
  assert.notEqual(data.views[0].viewId, 'home');
  assert.notEqual(data.links[0].linkId, 'open');
  assert.equal(data.sequences[0].steps[1].linkId, 'open');
  assert.equal(data.sequences[1].steps[1].linkId, data.links[0].linkId);
});

test('rejects malformed rows and dangling or invalid references before merging', () => {
  for (const change of [
    d => { d.groups[0].appId = 'other'; },
    d => { d.views[1].features[0].featureId = 'base'; },
    d => { d.views[0].features[2].variantOf = 'anchor'; },
    d => { d.views[0].features[1].region = { ...region, width: 2 }; },
    d => { d.views[1].features[0].signature = [20, 256, 55]; },
    d => { d.views[1].features[0].kind = 'template'; },
    d => { d.links[0].toViewId = 'missing'; },
    d => { d.links[0].targetId = 'unknown'; },
    d => { d.links.push({ ...d.links[0], linkId: 'duplicate' }); },
    d => { d.sequences[0].stepCount = 50; },
    d => { d.sequences[0].steps[0].viewId = 'missing'; },
    d => { d.sequences[0].steps[1].linkId = 'missing'; },
    d => { d.sequences[0].steps[1] = { type: 'hdc', command: 'shell' }; },
    d => { d.sequences[0].steps[0] = { type: 'assert_frame', checks: [] }; },
    d => { d.sequences[0].extra = 'unknown'; },
  ]) {
    const incoming = source();
    change(incoming);
    assert.throws(() => validateLibrary(incoming), error => !!error.code, change.toString());
  }
});

test('rejects conflicting executable transitions without changing existing data', () => {
  const local = source(), incoming = source();
  incoming.views.push({ viewId: 'third', appId: 'game', name: 'Third', features: [feature('third-feature')] });
  incoming.links[0].toViewId = 'third';
  assert.throws(() => mergeLibrary(local, incoming), { code: 'LINK_CONFLICT' });
  assert.deepEqual(local, source());
});

test('checks combined per-application limits after deduplication', () => {
  const local = source();
  for (let i = 1; i < 64; i++) local.views.push({ viewId: 'v' + i, name: 'v' + i, appId: 'game', features: [] });
  assert.deepEqual(mergeLibrary(local, source()).data, local);
  const incoming = source();
  incoming.views[0].description = 'New';
  assert.throws(() => mergeLibrary(local, incoming), { code: 'LIMIT_REACHED' });
});

test('preserves real feature signatures, viewports, plugin values and assertion attribution', () => {
  const { extract } = require('../../../desktop/core/vision/view-matching.cjs');
  const pixels = Buffer.alloc(64 * 64 * 4);
  for (let i = 0; i < 4096; i++) {
    pixels.set([(i * 23) % 256, (i * 7) % 256, i % 256, 255], i * 4);
  }
  const raw = { width: 64, height: 64, data: pixels, mime: 'image/rgba' };
  const sample = source();
  const features = sample.views[0].features;
  for (const [kind, params] of [['text', { expectedText: 'Home' }], ['color', {}],
    ['template', { colorWeight: 0.4 }], ['contour', {}]]) {
    const reference = extract(raw, [], { kind, region: { x: 0, y: 0, width: 1, height: 1 }, role: 'required', params });
    features.push({ ...reference, featureId: kind });
  }
  features.push(feature('external', {
    kind: 'test.plugin', algorithmId: 'test.plugin', params: { options: { filter: ['abc'] }, threshold: 0.5 },
    viewport: { x: 0.1, y: 0, width: 0.8, height: 1 }, signature: { thresholds: [1.45, null] },
  }));
  sample.sequences.push(sequence([{ type: 'assert_frame', timeoutMs: 500,
    checks: [{ kind: 'color', caseId: 'C123', region, expected: '#12ABCD', minRatio: 0.2, tolerance: 3 }] }],
  { name: 'Color', sequenceId: 'color' }));
  const parsed = validateLibrary(JSON.parse(JSON.stringify(sample)));
  assert.deepEqual(parsed, sample);
  assert.deepEqual(mergeLibrary(empty(), parsed).data, sample);
  // Same-process view features can still have optional fields set to undefined.
  features[0].searchRegion = undefined;
  assert.deepEqual(mergeLibrary(sample, parsed).counts, { groups: 0, views: 0, links: 0, sequences: 0 });
});

test('reserves original names before allocating copy suffixes, including many same-name sequences', () => {
  const local = source(), incoming = source();
  incoming.views[0].description = 'Edited';
  incoming.views.push({ viewId: 'another', name: 'Home (2)', appId: 'game', features: [] });
  const name = 'x'.repeat(70) + '🎨'.repeat(5);
  for (let i = 1; i <= 100; i++) {
    incoming.sequences.push(sequence([{ type: 'wait', durationMs: i }], { name, sequenceId: 's' + i }));
  }
  const result = mergeLibrary(local, incoming);
  assert.equal(result.data.views.at(-1).name, 'Home (2)');
  assert.equal(result.data.views.at(-2).name, 'Home (3)');
  assert.equal(new Set(result.data.sequences.map(item => item.name)).size, 102);
  assert.ok(result.data.sequences.every(item => item.name.length <= 80 && item.name.isWellFormed()));
  assert.deepEqual(mergeLibrary(result.data, incoming).counts, { groups: 0, views: 0, links: 0, sequences: 0 });
});
