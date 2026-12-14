import {
  createIcons, ImagePlus, Image, Box, Layers, Minus, Plus, Maximize, RotateCcw, Mouse,
  RefreshCw, Scan, ChevronDown, ScanSearch, Eye, EyeOff,
} from 'lucide'
import { estimate, layers } from './depth.js'
import { detectViewport } from './crop.js'
import { comparePatches } from './compare.js'
import { createView } from './view.js'

const $ = id => document.getElementById(id)
const defaults = { method: 'structure', strength: 1, sensitivity: 60, visibility: [true, true, true], tags: true }
const state = { ...defaults, visibility: [...defaults.visibility], mode: 'space', points: [], crop: true, ...import.meta.hot?.data.state }
const controller = new AbortController()
const { signal } = controller
const listen = (el, name, fn) => el.addEventListener(name, fn, { signal })
let timer, pending, sequence = 0
const explanations = {
  structure: '根据闭合边界和区域尺寸推测界面层级。',
  gray: '亮度越高，表面越高。用于对照明暗变化。',
  contrast: '亮度与周围均值相差越大，表面越高。',
}

function toast(message) {
  clearTimeout(timer)
  $('toast').textContent = message
  $('toast').hidden = false
  timer = setTimeout(() => { $('toast').hidden = true }, 3200)
}
const view = createView(state, point => {
  if (state.points.length === 2) state.points = []
  state.points.push(point)
  showComparison()
  view.draw()
  if (innerWidth > 760) $('points').parentElement.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}, signal)

function showComparison() {
  const { frame, points, depth } = state
  $('clear').hidden = !points.length
  $('tip').hidden = points.length > 0
  $('scores').hidden = points.length !== 2
  $('points').replaceChildren()
  $('markers').replaceChildren()
  for (const [i, p] of points.entries()) {
    const row = document.createElement('div')
    const z = depth[p.y * frame.width + p.x].toFixed(2)
    row.className = 'sample'
    row.innerHTML = '<span class="badge ' + (i ? 'b' : '') + '">' + 'AB'[i] + '</span><canvas width="42" height="42"></canvas>' +
      '<span>(' + p.x + ', ' + p.y + ')</span><span>Z ' + z + '</span>'
    row.querySelector('canvas').getContext('2d').putImageData(frame, 21 - p.x, 21 - p.y)
    $('points').append(row)
    const marker = document.createElement('div')
    marker.className = 'marker'
    marker.textContent = 'AB'[i]
    $('markers').append(marker)
  }
  if (points.length === 1) {
    $('points').insertAdjacentHTML('beforeend', '<p>再点一处选择 B 点</p>')
  } else if (points.length === 2) {
    const scores = comparePatches(frame, depth, ...points)
    $('scores').innerHTML = '<span>窗口</span><span>灰度 ZNCC</span><span>深度相似度</span>' +
      scores.map(({ width, height, gray, structure }) =>
        '<span>' + width + ' × ' + height + '</span><strong>' +
        (gray == null ? '纹理不足' : gray.toFixed(3)) + '</strong><strong>' + structure.toFixed(3) + '</strong>'
      ).join('') + '<p>深度相似度 = 1 − 深度平均绝对差</p>'
  }
}

function updatePanel() {
  const { mode, frame, method, visibility, regions = [] } = state
  const layered = mode === 'space' && method === 'structure'
  for (const button of document.querySelectorAll('[data-mode]')) {
    const selected = button.dataset.mode === mode
    button.classList.toggle('selected', selected)
    button.setAttribute('aria-pressed', selected)
  }
  $('gesture').querySelector('span').textContent = mode === 'space'
    ? '拖动旋转 · 滚轮缩放 · 点击取点' : '拖动平移 · 滚轮缩放 · 点击取点'
  $('tags').checked = state.tags
  $('crop').checked = state.crop
  $('method').value = method
  $('explain').textContent = explanations[method]
  $('sensitivityRow').hidden = method === 'gray'
  $('sensitivityRow').querySelector('label').textContent = method === 'contrast' ? '邻域大小' : '边界灵敏度'
  $('strength').parentElement.hidden = mode !== 'space'
  $('tagLabel').hidden = !layered
  $('layerList').hidden = !layered
  $('scale').hidden = layered
  $('layerSection').hidden = mode === 'flat'
  $('layerSection').querySelector('h2').textContent = layered ? '深度图层' : '相对深度'
  $('notice').hidden = !layered || !frame || regions.length > 0
  $('layerList').innerHTML = layers.map(({ name, color, height }, i) => {
    const n = i ? regions.filter(r => r.layer === i).length : Number(Boolean(frame))
    return '<div class="layer' + (visibility[i] ? '' : ' off') + '"><span class="dot" style="--layer:' + color + '"></span>' +
      name + '<small>' + n + '</small><code>Z ' + height.toFixed(2) + '</code><button data-toggle="' + i +
      '" aria-label="' + (visibility[i] ? '隐藏' : '显示') + name + '" aria-pressed="' + visibility[i] +
      '"><i data-lucide="' + (visibility[i] ? 'eye' : 'eye-off') + '"></i></button></div>'
  }).reverse().join('')
  createIcons({ icons: { ImagePlus, Image, Box, Layers, Minus, Plus, Maximize, RotateCcw, Mouse, RefreshCw,
    Scan, ChevronDown, ScanSearch, Eye, EyeOff }, nameAttr: 'data-lucide' })
  sliders()
}
function sliders() {
  $('strength').value = Math.round(state.strength * 100)
  $('sensitivity').value = state.sensitivity
  $('amount').value = state.sensitivity
  $('multiplier').value = state.strength.toFixed(2) + '×'
  for (const range of [$('strength'), $('sensitivity')]) {
    range.style.setProperty('--value', (range.value - range.min) / (range.max - range.min) * 100 + '%')
  }
}

function analyze() {
  if (state.frame) Object.assign(state, estimate(state.frame, state.method, state.sensitivity))
  updatePanel()
  showComparison()
  view.rebuild()
}

// Reproduce a comparison against the local snapshot without embedding image
// data or example coordinates in the app.
function comparisonFromURL(width, height) {
  const params = new URLSearchParams(location.search)
  const points = ['a', 'b'].map(key => {
    const pair = params.get(key)
    if (!pair || !/^\d+,\d+$/.test(pair)) return null
    const [x, y] = pair.split(',').map(Number)
    return x < width && y < height ? { x, y } : null
  })
  return points.every(Boolean) ? points : []
}

function useSource() {
  const { source, bounds, crop } = state
  if (!source) return
  const initialSnapshot = state.local && !state.frame
  const rect = crop ? bounds : { x: 0, y: 0, width: source.width, height: source.height }
  const { x, y, width, height } = rect
  state.frame = source.getContext('2d').getImageData(x, y, width, height)
  $('empty').hidden = true
  $('fileName').textContent = state.name
  $('fileName').title = state.name
  $('size').textContent = width + ' × ' + height + ' px'
  $('cropLabel').hidden = bounds.width === source.width && bounds.height === source.height
  const thumb = $('thumb')
  thumb.width = 96
  thumb.height = Math.round(96 * height / width)
  thumb.getContext('2d').drawImage(source, x, y, width, height, 0, 0, thumb.width, thumb.height)
  state.points = initialSnapshot ? comparisonFromURL(width, height) : []
  if (state.points.length === 2) state.mode = 'flat'
  state.visibility = [...defaults.visibility]
  analyze()
  view.reset()
  if (state.points.length && innerWidth > 760) $('scores').scrollIntoView({ block: 'nearest' })
}

async function load(blob, name, local, id = ++sequence) {
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/avif'].includes(blob.type)) {
    toast('请选择 PNG、JPEG、WebP 或 AVIF 格式的图片')
    return
  }
  try {
    const image = await createImageBitmap(blob)
    if (id !== sequence || signal.aborted) { image.close(); return }
    const { width, height } = image
    if (width * height > 16000000 || Math.max(width, height) > 8192 || Math.min(width, height) < 8) {
      image.close()
      toast('请使用 1600 万像素以内、单边 8 至 8192 像素的截图')
      return
    }
    const source = document.createElement('canvas')
    Object.assign(source, { width, height })
    const ctx = source.getContext('2d', { willReadFrequently: true })
    ctx.drawImage(image, 0, 0)
    image.close()
    const bounds = detectViewport(ctx.getImageData(0, 0, width, height))
    Object.assign(state, { name, source, local, bounds, crop: true })
    useSource()
  } catch (error) {
    console.error(error)
    toast('无法处理这张图片，请尝试其他截图')
  }
}

async function snapshot() {
  const id = ++sequence
  if (import.meta.env.DEV) {
    try {
      const res = await fetch('/__frame', { headers: { 'X-Depth-Lab': 'snapshot' }, signal })
      if (res.ok) {
        await load(await res.blob(), '投屏截图', true, id)
        return
      }
    } catch (error) {
      if (signal.aborted) return
    }
  }
  $('empty').hidden = Boolean(state.frame)
  $('restore').hidden = true
}

listen($('file'), 'change', e => {
  const file = e.target.files[0]
  if (file) load(file, file.name, false)
  e.target.value = ''
})
listen($('import'), 'click', () => $('file').click())
listen($('restore'), 'click', snapshot)
listen(window, 'paste', e => {
  const file = e.clipboardData.files[0]
  if (file) load(file, '粘贴的截图', false)
})
listen(window, 'dragover', e => {
  e.preventDefault()
  $('dragInfo').hidden = false
})
listen(window, 'dragleave', e => {
  if (!e.relatedTarget) $('dragInfo').hidden = true
})
listen(window, 'drop', e => {
  e.preventDefault()
  $('dragInfo').hidden = true
  const file = e.dataTransfer.files[0]
  if (file) load(file, file.name, false)
})
listen($('crop'), 'change', e => { state.crop = e.target.checked; useSource() })
listen($('tags'), 'change', e => { state.tags = e.target.checked; view.draw() })
listen($('clear'), 'click', () => { state.points = []; showComparison(); view.draw() })
listen($('method'), 'change', e => { state.method = e.target.value; analyze() })
listen($('strength'), 'input', e => { state.strength = Number(e.target.value) / 100; sliders(); view.draw() })
listen($('sensitivity'), 'input', e => {
  state.sensitivity = Number(e.target.value)
  sliders()
  clearTimeout(pending)
  pending = setTimeout(analyze, 80)
})
listen($('defaults'), 'click', () => {
  Object.assign(state, defaults, { visibility: [...defaults.visibility] })
  analyze()
})
listen($('layerList'), 'click', e => {
  const button = e.target.closest('[data-toggle]')
  if (!button) return
  const i = Number(button.dataset.toggle)
  state.visibility[i] = !state.visibility[i]
  updatePanel()
  view.draw()
})
for (const button of document.querySelectorAll('[data-mode]')) {
  listen(button, 'click', () => {
    if (state.mode === button.dataset.mode) return
    state.mode = button.dataset.mode
    updatePanel()
    view.rebuild()
    view.fit()
  })
}

if (state.source) analyze()
else { updatePanel(); snapshot() }
if (import.meta.hot) {
  import.meta.hot.accept()
  import.meta.hot.on('snapshot:update', () => {
    $('restore').hidden = false
    if (state.local || !state.frame) snapshot()
  })
  import.meta.hot.on('vite:ws:disconnect', () => $('connection').classList.add('offline'))
  import.meta.hot.dispose(data => {
    clearTimeout(timer)
    clearTimeout(pending)
    controller.abort()
    data.state = state
  })
}
