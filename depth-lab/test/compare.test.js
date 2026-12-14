import assert from 'node:assert/strict'
import test from 'node:test'
import { comparePatches } from '../compare.js'

function screenshot(width = 120, height = 48) {
  const data = new Uint8ClampedArray(width * height * 4)
  const depth = new Float32Array(width * height)
  function pixel(x, y, gray, z = 0) {
    const i = y * width + x
    data.set([gray, gray, gray, 255], 4 * i)
    depth[i] = z
  }
  return { frame: { width, height, data }, depth, pixel }
}

test('identical icons retain full ZNCC even with different surrounding heights', () => {
  const { frame, depth, pixel } = screenshot()
  const a = { x: 20, y: 24 }
  const b = { x: 80, y: 24 }
  for (let y = -12; y <= 12; y++) {
    for (let x = -12; x <= 12; x++) {
      const gray = x === 0 || y === 0 ? 200 : 10
      pixel(a.x + x, a.y + y, gray)
      pixel(b.x + x, b.y + y, gray, Math.max(Math.abs(x), Math.abs(y)) > 4 ? 1 : 0)
    }
  }
  const [local, context] = comparePatches(frame, depth, a, b)
  assert.equal(local.width, 9)
  assert.equal(context.width, 25)
  assert.equal(local.gray, 1)
  assert.equal(context.gray, 1)
  assert.equal(local.structure, 1)
  assert.ok(Math.abs(context.structure - 81 / 625) < 1e-9)
  depth.fill(0)
  assert.equal(comparePatches(frame, depth, a, b)[1].structure, 1)
})

test('only shared offsets are sampled at corners and inverse contrast stays negative', () => {
  const { frame, depth, pixel } = screenshot()
  for (let y = 0; y <= 12; y++) {
    for (let x = 0; x <= 12; x++) {
      pixel(x, y, 15 * x, 0)
      pixel(x + 40, y + 20, 200 - 15 * x, 1)
    }
  }
  const [local, context] = comparePatches(frame, depth, { x: 0, y: 0 }, { x: 40, y: 20 })
  assert.equal(local.gray, -1)
  assert.equal(context.structure, 0)
})

test('flat or tiny samples have no gray score but still yield a height score', () => {
  const { frame, depth, pixel } = screenshot(2, 2)
  const a = { x: 0, y: 0 }
  pixel(1, 1, 255, 0.25)
  assert.equal(comparePatches(frame, depth, a, a)[0].gray, null)
  assert.equal(comparePatches(frame, depth, a, { x: 1, y: 1 })[1].structure, 0.75)
  const flat = screenshot()
  assert.equal(comparePatches(flat.frame, flat.depth, a, a)[0].gray, null)
})
