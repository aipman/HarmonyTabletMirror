import * as THREE from 'three'
import { layers } from './depth.js'

// World-space distances are display parameters, separate from measurement Z.
export const separation = 0.47
export const relief = 0.038

const palette = [[57, 49, 123], [64, 124, 242], [57, 218, 188]]

function depthMap(frame, depth) {
  const pixels = new ImageData(frame.width, frame.height)
  for (let i = 0; i < depth.length; i++) {
    const v = depth[i] * 2
    const idx = v > 1 ? 1 : 0
    for (let ch = 0; ch < 3; ch++) {
      pixels.data[i * 4 + ch] = palette[idx][ch] * (1 + idx - v) + palette[idx + 1][ch] * (v - idx)
    }
    pixels.data[4 * i + 3] = 255
  }
  return pixels
}

function texture(frame, renderer) {
  const canvas = document.createElement('canvas')
  canvas.width = frame.width
  canvas.height = frame.height
  canvas.getContext('2d').putImageData(frame, 0, 0)
  const map = new THREE.CanvasTexture(canvas)
  map.colorSpace = THREE.SRGBColorSpace
  map.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy())
  return map
}

function roundedShape(w, h, r) {
  const shape = new THREE.Shape()
  shape.moveTo(r, 0)
  shape.lineTo(w - r, 0)
  shape.quadraticCurveTo(w, 0, w, r)
  shape.lineTo(w, h - r)
  shape.quadraticCurveTo(w, h, w - r, h)
  shape.lineTo(r, h)
  shape.quadraticCurveTo(0, h, 0, h - r)
  shape.lineTo(0, r)
  shape.quadraticCurveTo(0, 0, r, 0)
  return shape
}

// Make a backing with shaded recesses for the pieces that lift away.
// Only the display texture changes. Measurement always reads the source.
function backing(frame, regions, renderer) {
  const map = texture(frame, renderer)
  const ctx = map.image.getContext('2d')
  for (const r of regions) {
    ctx.beginPath()
    ctx.roundRect(r.x - 1, r.y - 1, r.width + 2, r.height + 2, r.radius)
    // Approximate the exposed surface with the nearby background tone.
    const x = Math.max(0, r.x - 4), y = Math.floor(r.y + r.height / 2)
    const i = 4 * (y * frame.width + x)
    const tone = frame.data.slice(i, i + 3).map((v, index) => v * 0.8 + [10, 14, 22][index])
    ctx.fillStyle = 'rgb(' + tone.join(',') + ')'
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = '#65718c55'
    ctx.stroke()
  }
  return map
}

function plate(frame, rect, map) {
  const { width, height } = frame
  const { x, y, width: w, height: h, radius, layer } = rect
  const shape = roundedShape(w, h, radius)
  const group = new THREE.Group()
  const face = new THREE.ShapeGeometry(shape)
  const { position, uv } = face.attributes
  for (let i = 0; i < position.count; i++) {
    uv.setXY(i, (position.getX(i) + x) / width, (position.getY(i) + height - y - h) / height)
  }
  const front = new THREE.Mesh(face, new THREE.MeshBasicMaterial({ map }))
  front.userData.pick = true
  const side = new THREE.ExtrudeGeometry(shape, { bevelEnabled: false, depth: 1, curveSegments: 8 })
  side.translate(0, 0, -1)
  const wall = new THREE.Mesh(side, new THREE.MeshStandardMaterial({
    color: ['#515e77', '#6595f9', '#48d7c0'][layer], roughness: 0.53,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  }))
  const edge = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(shape.getPoints(12)),
    new THREE.LineBasicMaterial({ color: ['#8796ae', '#93bcff', '#7bfbe1'][layer] }))
  edge.position.z = 0.08
  group.add(front, wall, edge)
  group.position.set(x - width / 2, height / 2 - y - h, 0)
  group.userData = { layer, wall }
  return group
}

function heightSurface(frame, depth, map) {
  const { width, height } = frame
  const step = Math.max(1, Math.max(width, height) / 640)
  const plane = new THREE.PlaneGeometry(width, height, Math.ceil(width / step), Math.ceil(height / step))
  const { position, uv } = plane.attributes
  for (let i = 0; i < position.count; i++) {
    const x = Math.round(uv.getX(i) * (width - 1))
    const y = Math.round((1 - uv.getY(i)) * (height - 1))
    // Average the footprint of a vertex instead of stretching isolated
    // text pixels over a face of the coarse display mesh.
    let total = 0, count = 0
    const radius = Math.ceil(step / 2)
    for (let j = Math.max(0, y - radius); j <= Math.min(height - 1, y + radius); j++) {
      for (let k = Math.max(0, x - radius); k <= Math.min(width - 1, x + radius); k++) {
        total += depth[j * width + k]
        count++
      }
    }
    position.setZ(i, total / count)
  }
  const mesh = new THREE.Mesh(plane, new THREE.MeshBasicMaterial({ map, side: THREE.DoubleSide }))
  mesh.userData.pick = true
  return mesh
}

export function buildSurface(renderer, { frame, method, mode, depth, regions }) {
  const { width, height } = frame
  const unit = Math.min(width, height)
  const group = new THREE.Group()
  const original = texture(mode === 'map' ? depthMap(frame, depth) : frame, renderer)
  const is3D = mode === 'space'
  const layered = is3D && method === 'structure'
  const maps = [original]
  if (layered) {
    const base = backing(frame, regions, renderer)
    maps.push(base)
    group.add(plate(frame, { x: 0, y: 0, width, height, radius: unit * 0.027, layer: 0 }, base))
    const nested = regions.filter(r => r.layer === 2 && regions.some(p => p.layer === 1 &&
      r.x >= p.x && r.y >= p.y && r.x + r.width <= p.x + p.width && r.y + r.height <= p.y + p.height))
    const content = nested.length ? backing(frame, nested, renderer) : original
    if (nested.length) maps.push(content)
    for (const r of regions) group.add(plate(frame, r, r.layer === 1 ? content : original))
  } else if (is3D) {
    group.add(heightSurface(frame, depth, original))
  } else {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial({ map: original }))
    mesh.userData.pick = true
    group.add(mesh)
  }

  function setDepth(strength, visibility) {
    if (!is3D) return
    if (!layered) {
      group.children[0].scale.z = Math.max(0.001, unit * relief * strength)
      return
    }
    for (const piece of group.children) {
      const { layer, wall } = piece.userData
      piece.visible = visibility[layer]
      piece.position.z = layers[layer].height * unit * separation * strength + layer * 0.1
      wall.scale.z = unit * (layer ? Math.min(0.019, strength * 0.1) : 0.039)
      wall.visible = !layer || strength > 0
    }
  }

  function dispose() {
    for (const map of maps) map.dispose()
    group.traverse(obj => {
      obj.geometry?.dispose()
      obj.material?.dispose()
    })
  }
  return { group, setDepth, dispose }
}
