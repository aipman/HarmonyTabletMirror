'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PNG } = require('pngjs');
const { assertFrame } = require('../../../desktop/core/vision/frame-assertions.cjs');
const { createMatcher } = require('../../../desktop/core/vision/view-worker-client.cjs');

const frame = { width: 8, height: 4, mime: 'image/rgba', data: Buffer.alloc(8 * 4 * 4, 255) };
const region = { x: 0.5, y: 0, width: 0.5, height: 1 };
const text = { kind: 'text', op: 'contains', expected: '近1年', minConfidence: 0.55,
  textMode: 'sparse', language: 'chi_sim' };
const color = { kind: 'color', region, expected: '#0080aa', tolerance: 10, minRatio: 0.25 };

test('worker checks an encoded frame in screen coordinates, comparing each RGB channel inclusively', async t => {
  const matcher = createMatcher();
  t.after(() => matcher.close());
  const data = Buffer.from(frame.data);
  for (let i = 0; i < 8; i++) data.set([10, 118, 180, 255], i * 4);
  data.set([0, 128, 181, 255], 12 * 4);
  const png = { ...frame, mime: 'image/png', data: PNG.sync.write({ ...frame, data }) };
  const result = await matcher.run('assertFrame', { frame: png, checks: [
    { ...color, caseId: 'C1', label: 'selected tab' }, { ...color, minRatio: 0.26 }, { ...color, tolerance: 9 },
  ] });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'ASSERTION_FAILED');
  const [first, second, third] = result.checks;
  assert.equal(first.status, 'passed');
  assert.equal(first.caseId, 'C1');
  assert.equal(first.label, 'selected tab');
  assert.equal(first.expected, color.expected);
  assert.equal(first.actual, 0.25);
  assert.equal(second.index, 1);
  assert.equal(second.reason, 'COLOR_RATIO_LOW');
  assert.equal(second.actual, 0.25);
  assert.equal(third.actual, 0);
});

test('OCR cache is per frame and pixel region, language and mode, independent of expectation', async () => {
  const calls = [];
  const readText = async (png, options) => {
    calls.push([PNG.sync.read(png).width, options.language, options.textMode]);
    return [{ text: '近 １ 年', confidence: 91 }, { text: 'ＦＰ  １.２', confidence: 89 }];
  };
  const checks = [text, { ...text, op: 'equals' }, { ...text, expected: 'fp1.2' },
    { ...text, op: 'not_contains', expected: '今年内' },
    { ...text, region }, { ...text, region: { ...region, x: 0.51, width: 0.49 } },
    { ...text, language: 'eng' }, { ...text, textMode: 'line' }];
  const result = await assertFrame(frame, checks, readText);
  assert.equal(result.status, 'passed');
  assert.equal(result.checks.length, checks.length);
  assert.equal(result.checks[0].actual, '近 １ 年');
  assert.equal(result.checks[0].confidence, 0.91);
  assert.equal(calls.length, 4);
  assert.equal(calls[0][0], calls[1][0] * 2);
  assert.equal(calls[2][1], 'eng');
  assert.equal(calls[3][2], 'line');
  await assertFrame(frame, [text], readText);
  assert.equal(calls.length, 5);
});

test('a native-size OCR crop keeps the correct pixel offset and row stride', async () => {
  const data = Uint8Array.from({ length: 32 * 128 * 4 }, (_, i) => i % 251);
  const live = { ...frame, data, width: 32, height: 128 };
  const area = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
  let crop;
  await assertFrame(live, [{ ...text, region: area }], async png => {
    crop = PNG.sync.read(png);
    return [];
  });
  assert.deepEqual([crop.width, crop.height], [16, 64]);
  const expected = Buffer.concat(Array.from({ length: 64 }, (_, y) => {
    const offset = ((y + 32) * 32 + 8) * 4;
    return data.subarray(offset, offset + 16 * 4);
  }));
  assert.deepEqual(crop.data, expected);
});

test('visible text uses one OCR line at a time and chooses the most confident occurrence', async () => {
  const result = await assertFrame(frame, [text, { ...text, op: 'equals' },
    { ...text, expected: '年作业' }, { ...text, op: 'not_contains' }], async () => [
    { text: '统计近1年', confidence: 36 }, { text: '作业统计近 1 年', confidence: 84 },
    { text: '作业', confidence: 90 },
  ]);
  assert.equal(result.checks[0].status, 'passed');
  assert.equal(result.checks[0].confidence, 0.84);
  assert.equal(result.checks[1].reason, 'TEXT_NOT_FOUND');
  assert.equal(result.checks[2].reason, 'TEXT_NOT_FOUND');
  assert.equal(result.checks[3].reason, 'TEXT_FOUND');
});

test('negative assertions require readable content; low confidence text cannot establish absence', async () => {
  for (const [lines, reason] of [
    [[], 'OCR_EMPTY'],
    [[{ text: '  \n ', confidence: 99 }], 'OCR_EMPTY'],
    [[{ text: '近1年', confidence: 30 }], 'OCR_LOW_CONFIDENCE'],
    [[{ text: '标题', confidence: 99 }, { text: '??', confidence: 15 }], 'OCR_LOW_CONFIDENCE'],
    [[{ text: '不可读' }], 'OCR_LOW_CONFIDENCE'],
  ]) {
    const result = await assertFrame(frame, [{ ...text, op: 'not_contains' }], async () => lines);
    assert.equal(result.status, 'failed');
    assert.equal(result.checks[0].reason, reason);
  }
});

test('a low-confidence match fails, an OCR error is distinct from absence, results stay bounded', async () => {
  const checks = [text, { ...text, op: 'not_contains', language: 'eng' }, color];
  const result = await assertFrame(frame, checks, async (_, { language }) => {
    if (language === 'eng') throw new Error('OCR failure');
    return [{ text: '近1年'.repeat(300), confidence: 54 }];
  });
  assert.equal(result.checks[0].reason, 'OCR_LOW_CONFIDENCE');
  assert.ok(result.checks[0].actual.length <= 160);
  assert.equal(result.checks[1].reason, 'OCR_FAILED');
  assert.equal(result.checks[2].reason, 'COLOR_RATIO_LOW');
});
