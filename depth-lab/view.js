import * as THREE from 'three'
import { buildSurface, separation, relief } from './surface.js'
import { layers } from './depth.js'

const $ = id => document.getElementById(id)
const clamp = (v, min, max) => Math.min(max, Math.max(min, v))
const initial = { pitch: -0.49, yaw: -0.64 }
const svg = 'http://www.w3.org/2000/svg'

export function createView(state, onPoint, signal) {
  const canvas = $('scene')
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  const scene = new THREE.Scene()
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 40000)
  camera.position.z = 20000
  const light = new THREE.DirectionalLight(0xffffff, 2.6)
  light.position.set(2, 5, 3)
  scene.add(light, new THREE.HemisphereLight(0xf4f8ff, 0xc2cee8, 1.8))
  let width, height, surface
  const pose = state.pose ??= { ...initial, zoom: 1, x: 0, y: 0 }
  const world = new THREE.Group()
  scene.add(world)
  const ray = new THREE.Raycaster()
  const listen = (element, name, fn) => element.addEventListener(name, fn, { signal })
  const labels = layers.map(({ name, color }) => {
    const label = document.createElement('div')
    label.className = 'callout'
    label.style.setProperty('--layer', color)
    label.innerHTML = '<span class="dot"></span>' + name
    const leader = document.createElementNS(svg, 'g')
    leader.innerHTML = '<path fill="none" stroke="' + color + '" stroke-width="1.3"/><circle r="4.2" fill="' + color + '" stroke="white" stroke-width="1.5"/>'
    return { label, leader }
  })
  $('labels').replaceChildren(...labels.map(d => d.label))
  $('leaders').replaceChildren(...labels.map(d => d.leader))

  function project(x, y, z) {
    const v = new THREE.Vector3(x - state.frame.width / 2, state.frame.height / 2 - y, z)
    v.applyMatrix4(surface.group.matrixWorld)
    return [width / 2 + v.x, height / 2 - v.y]
  }

  function annotations() {
    const { frame, regions, visibility, strength, depth, method, mode } = state
    const structured = mode === 'space' && method === 'structure'
    const unit = Math.min(frame.width, frame.height)
    const elevation = (v) => mode === 'space' ? v * strength * unit * (structured ? separation : relief) : 0
    const active = state.tags && structured && strength > 0 && width > 520
    const cards = regions.filter(r => r.layer === 1)
    const controls = regions.filter(r => r.layer === 2)
    const firstCard = cards.sort((a, b) => a.y - b.y)[0]
    const mirrored = pose.yaw > 0
    const control = controls.sort((a, b) => mirrored ? b.x - a.x : a.x - b.x)[0]
    const locations = [
      [frame.width * (mirrored ? 0.03 : 0.97), frame.height * 0.84],
      firstCard && [firstCard.x + firstCard.width * (mirrored ? 0.06 : 0.94), firstCard.y + firstCard.height * 0.53],
      control && [control.x + control.width * 0.5, control.y + control.height * 0.5],
    ]
    labels.forEach(({ label, leader }, i) => {
      const show = active && locations[i] && visibility[i]
      label.hidden = !show
      leader.style.display = show ? '' : 'none'
      if (!show) return
      const [x, y] = project(...locations[i], elevation(layers[i].height))
      const dir = (i === 2 ? -1 : 1) * (mirrored ? -1 : 1)
      const dy = i === 0 ? 42 : i === 1 ? -42 : 42
      const endY = clamp(y + dy, 100, height - 100)
      const endX = clamp(x + dir * clamp(width * 0.12, 88, 150), dir > 0 ? 18 : 106, width - (dir > 0 ? 106 : 18))
      if ((endX - x) * dir < 26 || y < 40 || y > height - 40 || x < 0 || x > width) {
        label.hidden = true
        leader.style.display = 'none'
        return
      }
      label.style.left = (endX - (dir > 0 ? 0 : label.offsetWidth)) + 'px'
      label.style.top = endY + 'px'
      leader.firstChild.setAttribute('d', 'M' + x + ' ' + y + ' L' + (x + dir * Math.min(42, Math.abs(endX - x) / 2)) + ' ' + endY + ' H' + endX)
      leader.lastChild.setAttribute('cx', x)
      leader.lastChild.setAttribute('cy', y)
    })
    state.points.forEach((p, index) => {
      const z = depth[p.y * frame.width + p.x]
      const [x, y] = project(p.x + 0.5, p.y + 0.5, elevation(z))
      const marker = $('markers').children[index]
      marker.hidden = structured && !visibility[Math.round(z * 2)]
      marker.style.left = x + 'px'
      marker.style.top = y + 'px'
    })
  }

  function axes() {
    const colors = ['#e06778', '#13af86', '#4779ee']
    $('axes').innerHTML = colors.map((color, i) => {
      const a = new THREE.Vector3().setComponent(i, 1).applyQuaternion(world.quaternion)
      const x = 42 + a.x * 29
      const y = 42 - a.y * 29
      return '<g fill="' + color + '"><path stroke="' + color + '" stroke-width="2" d="M42 42 L' + x + ' ' + y +
        '"/><circle cx="' + x + '" cy="' + y + '" r="3"/><text x="' + (42 + a.x * 41) + '" y="' +
        (46 - a.y * 41) + '" text-anchor="middle" font-size="11" font-weight="600">' + 'XYZ'[i] + '</text></g>'
    }).join('') + '<circle cx="42" cy="42" r="3.5" fill="#78869b"/>'
  }

  function draw() {
    if (!surface || !width || !height) return
    const { frame, mode, method, regions, strength, visibility } = state
    const space = mode === 'space'
    const layered = space && method === 'structure'
    world.rotation.set(space ? pose.pitch : 0, space ? pose.yaw : 0, space ? -0.045 : 0, 'ZXY')
    surface.setDepth(strength, visibility)
    const unit = Math.min(frame.width, frame.height)
    const raised = layered && regions.length ? unit * separation : space && !layered ? unit * relief : 0
    // Fit for the default separation, keeping the zoom stable as Z changes.
    const span = new THREE.Vector3(frame.width, frame.height, raised * Math.max(1, strength))
    const size = new THREE.Box3()
    for (let k = 0; k < 8; k++) {
      const corner = new THREE.Vector3(k & 1 ? 1 : -1, k & 2 ? 1 : -1, k & 4 ? 1 : -1)
      size.expandByPoint(corner.multiply(span).multiplyScalar(0.5).applyQuaternion(world.quaternion))
    }
    const extent = size.getSize(new THREE.Vector3())
    const scale = Math.min((width - 52) / extent.x, (height - (height > 660 ? 170 : 145)) / extent.y) * pose.zoom
    world.scale.setScalar(scale)
    world.position.set(pose.x, pose.y, 0)
    surface.group.position.z = -raised * strength / 2
    renderer.render(scene, camera)
    annotations()
    $('axes').style.display = space ? '' : 'none'
    if (space) axes()
    $('zoom').textContent = Math.round(pose.zoom * 100) + '%'
  }

  function rebuild() {
    if (!state.frame) return
    if (surface) {
      world.remove(surface.group)
      surface.dispose()
    }
    surface = buildSurface(renderer, state)
    world.add(surface.group)
    draw()
  }

  const observer = new ResizeObserver(() => {
    width = canvas.clientWidth
    height = canvas.clientHeight
    renderer.setSize(width, height, false)
    Object.assign(camera, { left: -width / 2, right: width / 2, top: height / 2, bottom: -height / 2 })
    camera.updateProjectionMatrix()
    draw()
  })
  observer.observe(canvas)
  function fit() {
    Object.assign(pose, { zoom: 1, x: 0, y: 0 })
    draw()
  }
  function reset() {
    Object.assign(pose, initial)
    fit()
  }
  function zoom(value, x = 0, y = 0) {
    const next = clamp(value, 0.3, 5)
    pose.x = x + (pose.x - x) * next / pose.zoom
    pose.y = y + (pose.y - y) * next / pose.zoom
    pose.zoom = next
    draw()
  }
  listen($('minus'), 'click', () => zoom(pose.zoom / 1.2))
  listen($('plus'), 'click', () => zoom(pose.zoom * 1.2))
  listen($('zoom'), 'click', () => zoom(1))
  listen($('fit'), 'click', fit)
  listen($('resetView'), 'click', reset)
  listen(canvas, 'wheel', e => {
    e.preventDefault()
    zoom(pose.zoom * Math.exp(-e.deltaY * 0.0025), e.offsetX - width / 2, height / 2 - e.offsetY)
  })
  let drag
  listen(canvas, 'contextmenu', e => e.preventDefault())
  listen(canvas, 'pointerdown', e => {
    if (!e.isPrimary || !surface) return
    canvas.setPointerCapture(e.pointerId)
    drag = { ...pose, startX: e.clientX, startY: e.clientY, pan: e.button !== 0 || e.shiftKey || state.mode !== 'space' }
  })
  listen(canvas, 'pointermove', e => {
    if (!drag || !e.isPrimary) return
    const x = e.clientX - drag.startX
    const y = e.clientY - drag.startY
    if (Math.hypot(x, y) < 4 && !drag.moved) return
    drag.moved = true
    if (drag.pan) {
      pose.x = drag.x + x
      pose.y = drag.y - y
    } else {
      pose.yaw = clamp(drag.yaw + x * 0.007, -1.48, 1.48)
      pose.pitch = clamp(drag.pitch + y * 0.007, -1.3, 1.3)
    }
    draw()
  })
  listen(canvas, 'pointercancel', () => { drag = null })
  listen(canvas, 'pointerup', e => {
    if (!drag || !e.isPrimary) return
    const click = !drag.moved && e.button === 0
    drag = null
    if (!click) return
    ray.setFromCamera({ x: e.offsetX * 2 / width - 1, y: 1 - e.offsetY * 2 / height }, camera)
    const targets = []
    surface.group.traverseVisible(obj => { if (obj.userData.pick) targets.push(obj) })
    const hit = ray.intersectObjects(targets, false)[0]
    if (!hit) return
    const { frame } = state
    const point = {
      x: clamp(Math.floor(hit.uv.x * frame.width), 0, frame.width - 1),
      y: clamp(Math.floor((1 - hit.uv.y) * frame.height), 0, frame.height - 1),
    }
    const layer = hit.object.parent.userData.layer
    if (layer !== undefined && state.depth[point.y * frame.width + point.x] !== layers[layer].height) return
    onPoint(point)
  })
  signal.addEventListener('abort', () => {
    observer.disconnect()
    surface?.dispose()
    renderer.resetState()
    renderer.dispose()
  })
  return { draw, rebuild, reset, fit }
}
