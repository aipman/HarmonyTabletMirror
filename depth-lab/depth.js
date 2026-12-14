// Detection is performed on a bounded sample grid. Coordinates and the
// resulting relative height field always refer to the original image.
export const layers = [
  { name: '背景层', color: '#7963e7', height: 0 },
  { name: '内容层', color: '#3e82f5', height: 0.5 },
  { name: '控件层', color: '#09b89d', height: 1 },
]

export function luminance({ width, height, data }) {
  const gray = new Uint8Array(width * height)
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    gray[i] = (77 * data[j] + 150 * data[j + 1] + 29 * data[j + 2]) >> 8
  }
  return gray
}

function findRegions(frame, sensitivity) {
  const scale = Math.max(1, Math.max(frame.width, frame.height) / 1280)
  const width = Math.round(frame.width / scale)
  const height = Math.round(frame.height / scale)
  const unit = Math.min(width, height)
  const edges = new Uint8Array(width * height)
  const threshold = 2 + 30 * (1 - sensitivity / 100) ** 2
  const { data } = frame

  // Opposing pixels emphasize the outside of a card, even for dark themes.
  function difference(a, b) {
    return (Math.abs(data[a] - data[b]) + Math.abs(data[a + 1] - data[b + 1]) +
      Math.abs(data[a + 2] - data[b + 2])) / 3
  }
  for (let y = 1; y < height - 1; y++) {
    const row = Math.floor(y * scale) * frame.width
    const dy = Math.round(scale) * frame.width * 4
    for (let x = 1; x < width - 1; x++) {
      const i = (row + Math.floor(x * scale)) * 4
      const dx = Math.round(scale) * 4
      if (difference(i - dx, i + dx) >= threshold || difference(i - dy, i + dy) >= threshold) {
        edges[y * width + x] = 1
      }
    }
  }

  const queue = new Int32Array(edges.length)
  const regions = []
  const offsets = [-1, 1, -width, width, -width - 1, -width + 1, width - 1, width + 1]
  for (let i = 0; i < edges.length; i++) {
    if (!edges[i]) continue
    let left = width, top = height, right = 0, bottom = 0
    let count = 1
    queue[0] = i
    edges[i] = 0
    for (let j = 0; j < count; j++) {
      const at = queue[j]
      const x = at % width
      const y = Math.floor(at / width)
      left = Math.min(x, left)
      right = Math.max(x, right)
      top = Math.min(y, top)
      bottom = Math.max(y, bottom)
      for (const offset of offsets) {
        const next = at + offset
        if (edges[next]) {
          edges[next] = 0
          queue[count++] = next
        }
      }
    }

    const w = right - left
    const h = bottom - top
    const size = Math.min(w, h)
    if (size < Math.max(6, unit * 0.058) || count < (w + h) * 1.4 || w * h > width * height * 0.8) continue
    // Require support on all four sides. This excludes most strokes, thin
    // separators and irregular connected textures in a photograph.
    const band = Math.max(2, Math.round(size * 0.09))
    const columns = new Uint8Array(w + 1)
    const rows = new Uint8Array(h + 1)
    for (let j = 0; j < count; j++) {
      const x = queue[j] % width - left
      const y = Math.floor(queue[j] / width) - top
      if (x < band) rows[y] |= 1
      if (w - x < band) rows[y] |= 2
      if (y < band) columns[x] |= 1
      if (h - y < band) columns[x] |= 2
    }
    const coverage = axis => axis.reduce((n, bits) => n + (bits === 3), 0) / axis.length
    if (Math.min(coverage(rows), coverage(columns)) < 0.34) continue
    const layer = Math.max(w, h) > unit * 0.38 || size > unit * 0.2 ? 1 : 2
    const radius = Math.min(size / 2, layer === 1 ? unit * 0.024 : size * 0.46)
    regions.push({
      x: Math.round((left + 1) * scale), y: Math.round((top + 1) * scale),
      width: Math.round((w - 1) * scale), height: Math.round((h - 1) * scale),
      radius: Math.round(radius * scale), layer,
    })
  }

  const result = []
  regions.sort((a, b) => b.width * b.height - a.width * a.height)
  for (const r of regions) {
    const overlap = result.find(p => p.x < r.x + r.width && r.x < p.x + p.width &&
      p.y < r.y + r.height && r.y < p.y + p.height)
    if (overlap && (overlap.layer === 2 || r.layer === 1 ||
        r.x < overlap.x || r.y < overlap.y || r.x + r.width > overlap.x + overlap.width ||
        r.y + r.height > overlap.y + overlap.height)) continue
    result.push(r)
    if (result.length === 80) break
  }
  return result.sort((a, b) => a.layer - b.layer)
}

export function estimate(frame, method, sensitivity) {
  const { width, height } = frame
  const depth = new Float32Array(width * height)
  if (method === 'structure') {
    const regions = findRegions(frame, sensitivity)
    for (const rect of regions) {
      const { x, y, width: w, height: h, radius: r } = rect
      for (let row = 0; row < h; row++) {
        const dy = Math.max(0, r - Math.min(row + 0.5, h - row - 0.5))
        const inset = Math.round(r - Math.sqrt(r * r - dy * dy))
        const start = (row + y) * width + x
        depth.fill(layers[rect.layer].height, start + inset, start + w - inset)
      }
    }
    return { depth, regions }
  }

  const gray = luminance(frame)
  if (method === 'gray') {
    for (let i = 0; i < gray.length; i++) depth[i] = gray[i] / 255
  } else {
    // Local luminance contrast with the mean of a square neighborhood.
    const stride = width + 1
    const sums = new Float64Array(stride * (height + 1))
    const r = Math.max(2, Math.round(Math.min(width, height) * sensitivity / 2500))
    for (let y = 0; y < height; y++) {
      let sum = 0
      for (let x = 0; x < width; x++) {
        sum += gray[y * width + x]
        sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + sum
      }
    }
    for (let y = 0; y < height; y++) {
      const top = Math.max(0, y - r), bottom = Math.min(height, y + r + 1)
      for (let x = 0; x < width; x++) {
        const left = Math.max(0, x - r), right = Math.min(width, x + r + 1)
        const area = (bottom - top) * (right - left)
        const sum = sums[bottom * stride + right] - sums[bottom * stride + left] -
          sums[top * stride + right] + sums[top * stride + left]
        depth[y * width + x] = Math.abs(gray[y * width + x] - sum / area) / 255
      }
    }
  }
  return { depth, regions: [] }
}
