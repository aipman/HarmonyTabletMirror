import assert from 'node:assert/strict'
import test from 'node:test'
import { detectViewport } from '../crop.js'

function screenshot(left, right, rows = 128) {
  const width = 192
  const height = 128
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const background = 32 + Math.round((x + y) / 8)
      const value = x >= left && x < right && y < rows ? 230 : background
      data.set([value, value, value, 255], (y * width + x) * 4)
    }
  }
  return { width, height, data }
}

test('returns the centered app in pixels over a soft background', () => {
  assert.deepEqual(detectViewport(screenshot(64, 128)), { x: 64, y: 0, width: 64, height: 128 })
  assert.deepEqual(detectViewport(screenshot(59, 132, 120)), { x: 59, y: 0, width: 73, height: 128 })
})

test('keeps full-screen content, asymmetric splits and partial-height cards', () => {
  for (const frame of [screenshot(0, 192), screenshot(40, 118), screenshot(64, 128, 82)]) {
    assert.deepEqual(detectViewport(frame), { x: 0, y: 0, width: 192, height: 128 })
  }
})
