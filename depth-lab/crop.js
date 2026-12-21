import * as viewport from '../desktop/shared/view-viewport.js'

// The desktop detector exposes a browser global and a CommonJS export for Node.
const detector = globalThis.hmtViewport ?? viewport

export function detectViewport(frame) {
  const { width, height } = frame
  const region = detector.detectViewport(frame)
  if (!region) return { x: 0, y: 0, width, height }
  return {
    x: Math.round(region.x * width),
    y: Math.round(region.y * height),
    width: Math.round(region.width * width),
    height: Math.round(region.height * height),
  }
}
