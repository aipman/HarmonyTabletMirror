import assert from 'node:assert/strict'
import test from 'node:test'
import { estimate } from '../depth.js'
import { comparePatches } from '../compare.js'

function screenshot() {
  const width = 400, height = 640
  const data = new Uint8ClampedArray(4 * width * height)
  function rect(x, y, w, h, value) {
    for (let j = y; j < y + h; j++) data.fill(value, 4 * (j * width + x), 4 * (j * width + x + w))
  }
  rect(0, 0, width, height, 20)
  return { frame: { width, height, data }, rect }
}

test('a flat screenshot has no elevated regions or local contrast', () => {
  const { frame } = screenshot()
  for (const method of ['structure', 'contrast', 'gray']) {
    const { regions, depth } = estimate(frame, method, 60)
    assert.equal(regions.length, 0)
    const expected = method === 'gray' ? 20 / 255 : 0
    assert.ok(depth.every(x => Math.abs(x - expected) < 1e-6))
  }
})

test('closed cards and nested small controls are lifted independently of brightness', () => {
  const { frame, rect } = screenshot()
  rect(25, 70, 350, 190, 60)
  rect(65, 100, 46, 46, 10)
  const { depth, regions } = estimate(frame, 'structure', 60)
  assert.deepEqual(regions.map(r => r.layer), [1, 2])
  assert.equal(depth[0], 0)
  assert.equal(depth[85 * frame.width + 55], 0.5)
  assert.equal(depth[125 * frame.width + 85], 1)
})

test('identical local patches can be separated by estimated container depth', () => {
  const { frame, rect } = screenshot()
  rect(30, 70, 340, 190, 55)
  // The card border lies beyond both comparison windows.
  rect(34, 74, 332, 182, 20)
  for (const y of [170, 470]) rect(194, y - 6, 12, 12, 210)
  const { depth } = estimate(frame, 'structure', 60)
  const [local, context] = comparePatches(frame, depth, { x: 200, y: 170 }, { x: 200, y: 470 })
  assert.equal(local.gray, 1)
  assert.equal(local.structure, 0.5)
  assert.equal(context.structure, 0.5)
  assert.equal(context.gray, 1)
})

test('identical patches in identical surroundings remain ambiguous', () => {
  const { frame, rect } = screenshot()
  for (const y of [170, 470]) {
    rect(30, y - 100, 340, 190, 55)
    rect(194, y - 6, 12, 12, 210)
  }
  for (const method of ['structure', 'contrast', 'gray']) {
    const { depth } = estimate(frame, method, 60)
    assert.ok(depth.every(x => x >= 0 && x <= 1))
    const [local, context] = comparePatches(frame, depth, { x: 200, y: 170 }, { x: 200, y: 470 })
    assert.equal(local.gray, 1)
    assert.equal(context.structure, 1)
  }
})
