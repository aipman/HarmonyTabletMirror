function luminance(data, index) {
  const i = 4 * index
  return (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >> 8
}

// Use both channels at both scales. Otherwise a better score from seeing
// more surrounding pixels might be attributed to the new depth channel.
function windowScores({ width, height, data }, depth, a, b, radius) {
  const left = Math.max(-radius, -a.x, -b.x)
  const right = Math.min(radius, width - 1 - a.x, width - 1 - b.x)
  const top = Math.max(-radius, -a.y, -b.y)
  const bottom = Math.min(radius, height - 1 - a.y, height - 1 - b.y)
  let sumA = 0, sumB = 0, squareA = 0, squareB = 0, dot = 0, difference = 0
  for (let dy = top; dy <= bottom; dy++) {
    for (let dx = left; dx <= right; dx++) {
      const i = (a.y + dy) * width + a.x + dx
      const j = (b.y + dy) * width + b.x + dx
      difference += Math.abs(depth[i] - depth[j])
      const x = luminance(data, i)
      const y = luminance(data, j)
      sumA += x
      sumB += y
      squareA += x * x
      squareB += y * y
      dot += x * y
    }
  }
  const w = right - left + 1, h = bottom - top + 1
  const count = w * h
  const varianceA = squareA - sumA * sumA / count
  const varianceB = squareB - sumB * sumB / count
  const gray = count < 8 || Math.min(varianceA, varianceB) < 12 * count ? null :
    Math.max(-1, Math.min(1, (dot - sumA * sumB / count) / Math.sqrt(varianceA * varianceB)))
  return { gray, structure: 1 - difference / count, width: w, height: h }
}

export function comparePatches(frame, depth, a, b) {
  const radius = Math.max(4, Math.min(21, Math.round(Math.min(frame.width, frame.height) / 32)))
  return [radius, 3 * radius].map(size => windowScores(frame, depth, a, b, size))
}
