'use strict';

const locale = tablet.locale || hmtI18n.chooseLocale(navigator.languages);
const t = hmtI18n.translator(locale);
document.documentElement.lang = locale;
document.title = t(document.title);
for (const element of document.querySelectorAll('[data-i18n]')) element.textContent = t(element.textContent);
for (const element of document.querySelectorAll('[data-i18n-aria]')) {
  element.setAttribute('aria-label', t(element.getAttribute('aria-label')));
}

const device = document.querySelector('#device');
const version = document.querySelector('#version');
const refresh = document.querySelector('#refresh');
const account = document.querySelector('#account');
const install = document.querySelector('#install');
const installSigned = document.querySelector('#install-signed');
const connection = document.querySelector('#connection');
const canvas = document.querySelector('#screen');
const stage = document.querySelector('#stage');
const recognitionOutline = document.querySelector('#recognition-outline');
const placeholder = document.querySelector('#placeholder');
const previewPaused = document.querySelector('#preview-paused');
const status = document.querySelector('#status');
const retryTouch = document.querySelector('#retry-touch');
const details = document.querySelector('#details');
const keyboardHint = document.querySelector('#keyboard-hint');
const keepAwake = document.querySelector('#keep-awake');
const keepAwakeNote = document.querySelector('#keep-awake-note');
const keys = Array.from(document.querySelectorAll('#device-toolbar [data-key]'));
for (const key of keys) key.title = key.getAttribute('aria-label');
const image = canvas.getContext('2d', { alpha: false });

let session = null;
let attempt = 0;
let scanning = false;
let installing = false;
let loggingIn = false;
let activeDevice = 'harmony.usb';
const isHarmonyUsb = () => activeDevice === 'harmony.usb';
let pointer = null;
let recognizedBounds;
let monitorLevel = 1;

function setMonitorAudio(volume = 100, muted = false) {
  monitorLevel = muted ? 0 : Math.max(0, Math.min(100, volume)) / 100;
  session?.playback?.setVolume(monitorLevel);
}

function closePlayback(current) {
  current.playback?.close();
  current.playback = null;
}

function message(error) {
  const detail = (error?.message || String(error)).replace(/^Error invoking remote method '[^']+': Error: /, '');
  return hmtI18n.localizeDiagnostic(locale, detail);
}

function buttons() {
  const busy = !!session;
  keepAwake.disabled = !session?.screen || session.stopping || !!session.awakePending;
  device.disabled = busy || scanning || installing || loggingIn || !device.value;
  install.disabled = install.hidden || device.disabled;
  installSigned.disabled = install.disabled;
  account.disabled = account.hidden || busy || installing || loggingIn;
  account.textContent = t(loggingIn ? '等待授权…' : '华为账号签名授权');
  install.textContent = t(installing ? '正在处理…' : '签名并安装投屏所需应用');
  refresh.disabled = !activeDevice || busy || scanning || installing;
  connection.disabled = session?.stopping || (!busy && (scanning || installing || loggingIn || !device.value));
  connection.textContent = t(busy ? '断开' : '连接');
  retryTouch.hidden = !session?.firstFrame || session.stopping || !isHarmonyUsb() ||
    !session.touchFailure || typeof tablet.retryTouch !== 'function';
  retryTouch.disabled = retryTouch.hidden || !!session.touchRetryPending;
  if (!retryTouch.hidden) retryTouch.textContent = t(session.touchFailure.canRestart ? '恢复触控' : '重试触控');
  const acceptingInput = session?.firstFrame && !session.stopping && !session.inputPending;
  for (const key of keys) key.disabled = !acceptingInput;
  canvas.classList.toggle('touch-ready', !!session?.firstFrame && !session.stopping);
}

function displayKeepAwake(state) {
  if (session?.id !== state.attempt) return;
  const notices = {
    preserved: '已保留设备原有的熄屏设置',
    unavailable: '临时常亮不可用',
    restore_failed: '无法确认设备自动熄屏时间已恢复。',
  };
  keepAwake.checked = state.enabled;
  keepAwakeNote.hidden = !notices[state.status];
  keepAwakeNote.textContent = keepAwakeNote.hidden ? '' : t(notices[state.status]);
  keepAwakeNote.dataset.state = state.status;
}
tablet.keepAwakeState(displayKeepAwake);
keepAwake.addEventListener('change', async () => {
  const current = session;
  if (!current?.screen || current.stopping || current.awakePending) return;
  current.awakePending = true;
  buttons();
  try {
    const state = await tablet.setKeepAwake(current.id, keepAwake.checked);
    displayKeepAwake({ ...state, attempt: current.id });
  } catch (error) {
    if (current === session) {
      keepAwake.checked = !keepAwake.checked;
      keepAwakeNote.hidden = false;
      keepAwakeNote.textContent = message(error);
    }
  } finally {
    current.awakePending = false;
    buttons();
  }
});

async function initializeDevices() {
  // Older hosts do not expose the plugin catalog and always use HarmonyOS USB.
  try {
    const catalog = await tablet.viewCall?.('listPlugins', {});
    if (catalog?.activeDevice !== undefined) activeDevice = catalog.activeDevice;
  } catch {}
  if (isHarmonyUsb()) {
    document.querySelector('label[for="device"]').textContent = t('USB 鸿蒙设备');
  } else {
    account.hidden = install.hidden = installSigned.hidden = true;
    document.querySelector('#placeholder p').textContent = t(activeDevice
      ? '连接设备后点击刷新。' : '请在「管理插件」中启用设备插件，然后重启桌面应用。');
  }
  await scan();
}

async function scan() {
  if (scanning || session || installing) return;
  scanning = true;
  buttons();
  const selected = device.value;
  const harmony = isHarmonyUsb();
  try {
    if (!activeDevice) {
      device.replaceChildren(new Option(t('未启用设备插件'), ''));
      status.textContent = t('未启用设备插件');
      return;
    }
    const devices = await tablet.devices();
    device.replaceChildren(...devices.map(item => new Option(item.label || item.id, item.id)));
    if (devices.some(item => item.id === selected)) device.value = selected;
    if (!devices.length) device.replaceChildren(new Option(t(harmony ? '未检测到 USB 鸿蒙设备' : '未检测到设备'), ''));
    status.textContent = harmony ? t(devices.length ? 'USB 已就绪' : '请连接 USB 并在设备上授权调试')
      : t(devices.length ? '设备已就绪' : '连接设备后点击刷新。');
  } catch (error) {
    device.replaceChildren(new Option(t(harmony ? '无法读取 USB 设备' : '无法读取设备'), ''));
    status.textContent = message(error);
  } finally {
    scanning = false;
    buttons();
  }
}

const layout = stage.parentElement;
const layoutStyle = getComputedStyle(layout);
function panelSplitter(panelId, handleId, property, direction) {
  const panel = document.querySelector('#' + panelId);
  const handle = document.querySelector('#' + handleId);
  const widthKey = '--' + property + '-width';
  const min = () => parseFloat(layoutStyle.getPropertyValue('--' + property + '-min'));
  const max = () => Math.max(min(), panel.offsetWidth + stage.offsetWidth - parseFloat(layoutStyle.getPropertyValue('--stage-min')));
  const reset = () => layout.style.removeProperty(widthKey);
  const set = value => layout.style.setProperty(widthKey, Math.max(min(), Math.min(max(), Math.round(value))) + 'px');
  handle.title = t('左右拖动调整宽度，双击恢复默认');
  let dragOffset;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    dragOffset = direction * event.clientX - panel.offsetWidth;
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (handle.hasPointerCapture(event.pointerId)) set(direction * event.clientX - dragOffset);
  });
  handle.addEventListener('dblclick', reset);
  handle.addEventListener('keydown', event => {
    switch (event.key) {
      case 'ArrowLeft': set(panel.offsetWidth - direction * 10); break;
      case 'ArrowRight': set(panel.offsetWidth + direction * 10); break;
      case 'Home': set(min()); break;
      case 'End': set(max()); break;
      case 'Enter': reset(); break;
      default: return;
    }
    event.preventDefault();
  });
  const observer = new ResizeObserver(() => {
    handle.setAttribute('aria-valuemin', min());
    handle.setAttribute('aria-valuemax', max());
    handle.setAttribute('aria-valuenow', panel.offsetWidth);
    handle.setAttribute('aria-valuetext', t('{width} 像素', { width: panel.offsetWidth }));
  });
  observer.observe(panel);
  observer.observe(stage);
}

panelSplitter('workspace-sidebar', 'view-splitter', 'library', 1);
panelSplitter('agent-panel', 'agent-splitter', 'agent', -1);

const displayOriginal = document.querySelector('#display-original');
const displayFit = document.querySelector('#display-fit');
let centeredSession;
for (const button of [displayOriginal, displayFit]) {
  button.title = button.getAttribute('aria-label');
  button.addEventListener('click', () => {
    const original = button === displayOriginal;
    if (original === (stage.dataset.display === 'original')) return;
    stage.dataset.display = original ? 'original' : 'fit';
    displayOriginal.setAttribute('aria-pressed', original);
    displayFit.setAttribute('aria-pressed', !original);
    centeredSession = undefined;
    if (!original) stage.scrollTo(0, 0);
    resize();
  });
}

function resize() {
  if (!session?.firstFrame || !stage.clientWidth || !stage.clientHeight) return;
  const original = stage.dataset.display === 'original';
  const scale = original ? 1 : Math.min(stage.clientWidth / canvas.width, stage.clientHeight / canvas.height);
  const width = Math.max(1, Math.floor(canvas.width * scale)) + 'px';
  const height = Math.max(1, Math.floor(canvas.height * scale)) + 'px';
  const changed = canvas.style.width !== width || canvas.style.height !== height;
  if (changed) {
    canvas.style.width = width;
    canvas.style.height = height;
  }
  // resize() also runs on every video frame. Keep a manually scrolled view in place.
  if (original && (changed || centeredSession !== session.id)) {
    stage.scrollLeft = (canvas.offsetWidth - stage.clientWidth) / 2;
    stage.scrollTop = (canvas.offsetHeight - stage.clientHeight) / 2;
    centeredSession = session.id;
  }
  drawRecognition();
}
const layoutObserver = new ResizeObserver(resize);
layoutObserver.observe(stage);

function drawRecognition() {
  recognitionOutline.hidden = !recognizedBounds || canvas.hidden;
  if (recognitionOutline.hidden) return;
  const { x, y, width, height } = recognizedBounds;
  // Both elements scroll inside the stage, so use their unscrolled content coordinates.
  const frameWidth = canvas.offsetWidth;
  const frameHeight = canvas.offsetHeight;
  const left = canvas.offsetLeft + x * frameWidth;
  const top = canvas.offsetTop + y * frameHeight;
  const end = x + width / 2 > 0.5;
  const space = end ? left + width * frameWidth : Math.max(stage.clientWidth, frameWidth) - left;
  recognitionOutline.style.setProperty('--label-space', Math.floor(space) + 'px');
  recognitionOutline.style.left = left + 'px';
  recognitionOutline.style.top = top + 'px';
  recognitionOutline.style.width = width * frameWidth + 'px';
  recognitionOutline.style.height = height * frameHeight + 'px';
  recognitionOutline.dataset.align = end ? 'end' : 'start';
}

function clearRecognition() {
  recognizedBounds = undefined;
  drawRecognition();
  window.dispatchEvent(new Event('recognition-cleared'));
}

function viewFeatureLabel(kind) {
  const labels = hmtI18n.viewFeatureLabels;
  return Object.hasOwn(labels, kind) ? t(labels[kind]) : kind;
}

function recognitionFeatureText(feature) {
  const score = feature?.score;
  const stage = hmtI18n.viewSearchStages[feature?.searchStage];
  return [
    viewFeatureLabel(feature?.kind),
    Number.isFinite(score) && t('匹配度 {score}%', { score: Math.round(score * 100) }),
    stage && t(stage),
  ].filter(Boolean).join(' · ');
}

tablet.viewRecognized(result => {
  if (!session?.firstFrame) return;
  recognizedBounds = result.status === 'matched' ? result.bounds : undefined;
  recognitionOutline.firstElementChild.textContent = [result.viewName, recognitionFeatureText(result.matchFeature)]
    .filter(Boolean).join(' · ');
  drawRecognition();
});
tablet.activityChanged(entry => {
  if (['tap', 'swipe', 'touch', 'longPress', 'long_press', 'system_key', 'keyboard', 'connect', 'disconnect']
    .includes(entry.command)) clearRecognition();
});

function closeDecoder(current) {
  current.playback?.cancelFrames();
  clearTimeout(current.replayTimeout);
  current.flushing = false;
  if (current.decoder && current.decoder.state !== 'closed') current.decoder.close();
  current.decoder = null;
}

function setPreviewPaused(paused) {
  const current = session;
  if (!current?.screen || current.stopping || !!current.previewPaused === paused) return;
  current.previewPaused = paused;
  current.audioFailed = false;
  if (paused) {
    clearTimeout(current.firstFrameTimeout);
    closePlayback(current);
    closeDecoder(current);
    releaseTouch();
    current.firstFrame = false;
    tablet.keyboardFocus(current.id, false);
    if (document.activeElement === canvas) canvas.blur();
    keyboardHint.hidden = true;
    // Drop the backing store too. A pending capture must never read an old frame.
    canvas.hidden = true;
    canvas.width = canvas.height = 0;
    centeredSession = undefined;
    details.textContent = '';
    clearRecognition();
  }
  placeholder.hidden = true;
  previewPaused.hidden = false;
  document.querySelector('#preview-heading').textContent = status.textContent =
    t(paused ? '纯净模式 · 本地预览已暂停' : '正在恢复预览');
  document.querySelector('#preview-note').textContent = t(paused ? '视频仍在输出。恢复预览不会中断接收端连接。'
    : '正在等待新的关键帧。画面静止时，请让设备画面动起来。');
  document.querySelector('#video-output-resume').hidden = !paused;
  displayOriginal.disabled = displayFit.disabled = true;
  buttons();
  window.dispatchEvent(new Event('preview-changed'));
}

function clear(current, text) {
  if (session !== current) return;
  closePlayback(current);
  closeDecoder(current);
  clearTimeout(current.firstFrameTimeout);
  session = null;
  keepAwake.checked = false;
  keepAwakeNote.hidden = keepAwakeNote.dataset.state !== 'restore_failed';
  pointer = null;
  canvas.hidden = true;
  previewPaused.hidden = true;
  displayOriginal.disabled = displayFit.disabled = false;
  clearRecognition();
  window.dispatchEvent(new Event('preview-changed'));
  placeholder.hidden = false;
  status.textContent = text;
  details.textContent = '';
  keyboardHint.hidden = true;
  buttons();
}

async function stop(text = t('已断开')) {
  const current = session;
  if (!current || current.stopping) return;
  current.stopping = true;
  buttons();
  closePlayback(current);
  closeDecoder(current);
  clearTimeout(current.firstFrameTimeout);
  try {
    await tablet.disconnect(current.id);
  } catch (error) {
    text = message(error);
  }
  clear(current, text);
}

async function start() {
  if (!device.value || session || scanning || installing) return;
  if (isHarmonyUsb() && !globalThis.VideoDecoder) {
    status.textContent = t('当前 Electron 环境无法使用 WebCodecs');
    return;
  }
  const current = { id: ++attempt, screen: null, decoder: null, sps: null, pps: null, firstFrame: false };
  session = current;
  status.textContent = t(isHarmonyUsb() ? '正在连接。请在设备上允许屏幕共享…' : '正在连接…');
  buttons();
  try {
    await tablet.connect(device.value, current.id);
  } catch (error) {
    if (!current.stopping) clear(current, message(error));
  }
}

tablet.mcpSession(({ deviceId, attempt }) => {
  if (session && !session.stopping) return;
  if (session) clear(session, '');
  if (![...device.options].some(option => option.value === deviceId)) {
    device.add(new Option(deviceId, deviceId));
  }
  device.value = deviceId;
  session = { id: attempt, screen: null, decoder: null, sps: null, pps: null, firstFrame: false };
  status.textContent = t(isHarmonyUsb() ? '正在通过 MCP 连接。请在设备上允许屏幕共享…' : '正在通过 MCP 连接…');
  buttons();
});

function connectedStatus(current) {
  if (current.audioFailed) return t('无法播放设备音频，请检查本机音频输出');
  if (current.touchFailure) return t('兼容点击 · 实时触控未就绪 · {error}', { error: current.touchFailure.message });
  if (current.touchReady) return t(isHarmonyUsb() ? '投屏中 · USB · 实时触控' : '投屏中 · 实时触控');
  if (!isHarmonyUsb() && !current.touchReconnecting) return t('投屏中');
  return t(current.touchReconnecting ? '投屏中 · 正在重连实时触控…' : '投屏中 · 正在连接实时触控…');
}

function draw(current, frame) {
  try {
    if (session !== current || current.stopping || current.previewPaused) return;
    const rgba = frame instanceof ImageData;
    const width = rgba ? frame.width : frame.displayWidth;
    const height = rgba ? frame.height : frame.displayHeight;
    const resized = canvas.width !== width || canvas.height !== height;
    if (resized) {
      canvas.width = width;
      canvas.height = height;
    }
    if (rgba) image.putImageData(frame, 0, 0);
    else image.drawImage(frame, 0, 0, width, height);
    current.frameNumber = (current.frameNumber ?? 0) + 1;
    current.frameCapturedAt = Date.now();
    const first = !current.firstFrame;
    if (first) {
      current.firstFrame = true;
      clearTimeout(current.firstFrameTimeout);
      canvas.hidden = false;
      placeholder.hidden = true;
      previewPaused.hidden = true;
      displayOriginal.disabled = displayFit.disabled = false;
      status.textContent = connectedStatus(current);
      updateKeyboardFocus();
      buttons();
    }
    details.textContent = (rgba ? 'RGBA' : 'H.264') + ' · ' + width + ' × ' + height;
    resize();
    if (first || resized) window.dispatchEvent(new Event('preview-changed'));
  } finally {
    frame.close?.();
  }
}

tablet.geometry(({ attempt, screen }) => {
  if (session?.id !== attempt || session.stopping) return;
  const current = session;
  clearRecognition();
  closePlayback(current);
  current.audioFailed = false;
  current.screen = screen;
  buttons();
  if (current.firstFrame || current.previewPaused) return;
  const harmony = isHarmonyUsb();
  status.textContent = t(harmony ? '请在设备允许屏幕共享，正在等候首帧…' : '等待首帧…');
  clearTimeout(current.firstFrameTimeout);
  current.firstFrameTimeout = setTimeout(() => {
    if (session === current && !current.firstFrame && !current.previewPaused) {
      void stop(t(harmony ? '未收到 H.264 首帧，请检查设备的录屏状态' : '未收到首帧，请检查设备连接'));
    }
  }, 75_000);
});

function playbackFailed(current) {
  if (session !== current || current.previewPaused || current.stopping) return;
  current.audioFailed = true;
  closePlayback(current);
  status.textContent = t('无法播放设备音频，请检查本机音频输出');
}

tablet.audio?.(({ attempt, packet }) => {
  const current = session;
  if (current?.id !== attempt || !current?.screen?.audio || !packet ||
      current.stopping || current.previewPaused || current.audioFailed) return;
  try {
    current.playback ??= createAudioPlayback({
      level: monitorLevel, draw: frame => draw(current, frame), failed: () => playbackFailed(current),
    });
    current.playback.push(packet);
  } catch {
    // A missing sound device must never disconnect a working video stream.
    playbackFailed(current);
  }
});

tablet.rgbaFrame?.(({ attempt, data }) => {
  const current = session;
  if (!current?.screen || current.id !== attempt || current.stopping || current.previewPaused) return;
  const { width, height } = current.screen;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      !ArrayBuffer.isView(data) || data.BYTES_PER_ELEMENT !== 1 || data.byteLength !== width * height * 4) return;
  // IPC can supply a view over a larger buffer. Keep its offset and avoid another full-frame copy.
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
  draw(current, new ImageData(pixels, width, height));
});

function withParameterSets(data, sps, pps) {
  const packet = new Uint8Array(sps.length + pps.length + data.length);
  packet.set(sps, 0);
  packet.set(pps, sps.length);
  packet.set(data, sps.length + pps.length);
  return packet;
}

tablet.video(({ attempt, packet, replay }) => {
  const current = session;
  if (current?.id !== attempt || current.stopping || !current.screen || current.previewPaused) return;
  const bytes = new Uint8Array(packet.data);
  const info = inspectAnnexB(bytes);
  current.sps = info.sps || current.sps;
  current.pps = info.pps || current.pps;
  if (!info.picture) return;

  try {
    const key = info.key;
    const codec = annexBCodec(current.sps);
    if (current.flushing && !key) return;
    if (current.decoder && (current.flushing || current.codec !== codec ||
        (replay === undefined && current.decoder.decodeQueueSize >= 8))) closeDecoder(current);
    if (!current.decoder) {
      if (!key || !codec || !current.pps) return;
      const decoder = new VideoDecoder({
        output(frame) {
          if (current.decoder !== decoder || frame.timestamp < 0) frame.close();
          else if (current.playback) current.playback.present(frame);
          else draw(current, frame);
        },
        error(error) {
          if (session === current && current.decoder === decoder) void stop(t('视频解码失败 · {error}', { error: message(error) }));
        },
      });
      current.decoder = decoder;
      current.replayTimestamp = -1_000_000;
      current.codec = codec;
      current.decoder.configure({
        codec, codedWidth: current.screen.width, codedHeight: current.screen.height,
        hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true,
      });
    }

    const data = key && (!info.sps || !info.pps) && current.sps && current.pps
      ? withParameterSets(bytes, current.sps, current.pps)
      : bytes;
    clearTimeout(current.replayTimeout);
    current.decoder.decode(new EncodedVideoChunk({
      type: key ? 'key' : 'delta',
      // Device timestamps are non-negative. Tag reference pictures in the bounded
      // replay batch so only the latest image can enable preview and interaction.
      timestamp: replay ? current.replayTimestamp++ : packet.pts,
      data,
    }));
    if (replay === false) {
      // Some hardware buffers the last picture on a motionless screen. Only flush
      // if it remains pending, since WebCodecs requires a keyframe after flush.
      current.replayTimeout = setTimeout(() => {
        if (current.firstFrame || !current.decoder) return;
        current.flushing = true;
        void current.decoder.flush().catch(() => {});
      }, 250);
    }
  } catch (error) {
    void stop(t('无法解码 H.264 · {error}', { error: message(error) }));
  }
});

tablet.ended(({ attempt, message }) => {
  if (session?.id === attempt && !session.stopping) clear(session, hmtI18n.localizeDiagnostic(locale, message));
});

function point(event) {
  const bounds = canvas.getBoundingClientRect();
  const limit = value => Math.max(0, Math.min(1, value));
  return {
    x: limit((event.clientX - bounds.left) / bounds.width),
    y: limit((event.clientY - bounds.top) / bounds.height),
  };
}

async function control(action) {
  const current = session;
  if (!current?.firstFrame || current.stopping || current.inputPending) return;
  current.inputPending = true;
  buttons();
  try {
    await tablet.control(current.id, action);
    if (session === current && current.firstFrame && !current.stopping) status.textContent = connectedStatus(current);
  } catch (error) {
    if (session === current && current.firstFrame && !current.stopping) status.textContent = t('控制失败 · {error}', { error: message(error) });
  } finally {
    current.inputPending = false;
    buttons();
  }
}

tablet.touchState(({ attempt, ready, message, reconnecting, canRestart }) => {
  if (session?.id !== attempt || session.stopping) return;
  session.touchReady = ready;
  session.touchReconnecting = !!reconnecting;
  session.touchFailure = !ready && !reconnecting && message
    ? { message: hmtI18n.localizeDiagnostic(locale, message), canRestart: canRestart === true } : null;
  if (!ready && pointer?.live) releaseTouch();
  if (session.firstFrame) status.textContent = connectedStatus(session);
  buttons();
});

retryTouch.addEventListener('click', async () => {
  const current = session;
  if (!current?.touchFailure || retryTouch.disabled || retryTouch.hidden) return;
  const failure = current.touchFailure;
  current.touchRetryPending = true;
  buttons();
  try {
    // The next touch-state event owns the result. Cancelling recovery leaves the failure intact.
    await tablet.retryTouch(current.id, failure.canRestart);
  } catch (error) {
    if (session === current && !current.stopping && current.touchFailure === failure) {
      failure.message = message(error);
      if (current.firstFrame) status.textContent = connectedStatus(current);
    }
  } finally {
    current.touchRetryPending = false;
    buttons();
  }
});

function releaseTouch(event) {
  if (!pointer || (event?.pointerId !== undefined && event.pointerId !== pointer.id)) return;
  const { live, id, start, last, moved } = pointer;
  const finish = event?.type === 'pointerup' ? point(event) : last;
  pointer = null;
  if (live) {
    tablet.touch(session?.id, 'up', finish.x, finish.y);
  } else if (event?.type === 'pointerup' && !moved && pointerDistance(start, finish) < 8) {
    void control({ kind: 'tap', x: finish.x, y: finish.y });
  }
  if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
}

function pointerDistance(start, end) {
  return Math.hypot((end.x - start.x) * canvas.clientWidth, (end.y - start.y) * canvas.clientHeight);
}

canvas.addEventListener('pointerdown', event => {
  if (event.defaultPrevented || event.ctrlKey || stage.dataset.marking || pointer || !session?.firstFrame ||
    session.stopping || session.inputPending || event.button !== 0) return;
  canvas.focus({ preventScroll: true });
  canvas.setPointerCapture(event.pointerId);
  const last = point(event);
  pointer = { id: event.pointerId, start: last, last, live: !!session.touchReady, moved: false };
  if (pointer.live) tablet.touch(session.id, 'down', last.x, last.y);
});
canvas.addEventListener('pointermove', event => {
  if (pointer?.id !== event.pointerId) return;
  if ((event.buttons & 1) === 0) {
    releaseTouch();
    return;
  }
  const last = point(event);
  if (pointer.last.x === last.x && pointer.last.y === last.y) return;
  pointer.last = last;
  if (pointer.live) {
    tablet.touch(session.id, 'move', last.x, last.y);
  } else if (pointerDistance(pointer.start, last) >= 8) {
    pointer.moved = true;
  }
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  canvas.addEventListener(type, releaseTouch);
}
let pendingControl;
function updateKeyboardFocus() {
  const current = session;
  if (!current?.firstFrame || current.stopping) return;
  const focused = !stage.dataset.marking && document.activeElement === canvas && document.hasFocus();
  if (!focused) pendingControl = undefined;
  tablet.keyboardFocus(current.id, focused);
  keyboardHint.hidden = false;
  keyboardHint.textContent = t(stage.dataset.marking ? '拖动框选 · Ctrl + 点击切换引用 · Esc 退出'
    : focused ? '键盘控制中 · Ctrl + Esc 退出' : '点击画面使用键盘');
}
function forwardKeyboard(event) {
  if (stage.dataset.marking || !session?.firstFrame || session.stopping || !document.hasFocus()) return;
  event.preventDefault();
  // A bare Control may be the start of a desktop reference gesture. Only
  // forward the modifier once another device key actually needs it.
  if (event.key === 'Control') {
    if (event.type === 'keydown') {
      if (!event.repeat) pendingControl = event.code;
      return;
    }
    if (pendingControl) {
      pendingControl = undefined;
      return;
    }
  } else if (pendingControl && event.type === 'keydown' && event.ctrlKey) {
    tablet.keyboardInput(session.id, { type: 'keydown', code: pendingControl, control: true, repeat: false });
    pendingControl = undefined;
  }
  tablet.keyboardInput(session.id, {
    type: event.type, code: event.code, control: event.ctrlKey, repeat: event.repeat,
  });
}
canvas.addEventListener('keydown', forwardKeyboard);
canvas.addEventListener('keyup', forwardKeyboard);
canvas.addEventListener('focus', updateKeyboardFocus);
canvas.addEventListener('blur', updateKeyboardFocus);
window.addEventListener('focus', updateKeyboardFocus);
window.addEventListener('blur', updateKeyboardFocus);
tablet.keyboardReleaseFocus(() => connection.focus());
tablet.keyboardError(({ attempt, message: detail }) => {
  if (session?.id === attempt && session.firstFrame && !session.stopping) {
    status.textContent = t('键盘控制失败 · {error}', { error: hmtI18n.localizeDiagnostic(locale, detail) });
  }
});

window.addEventListener('blur', releaseTouch);
for (const key of keys) key.addEventListener('click', () => void control({ kind: 'key', key: key.dataset.key }));
account.addEventListener('click', async () => {
  if (account.disabled) return;
  loggingIn = true;
  buttons();
  status.textContent = t('请在打开的浏览器中完成华为账号授权…');
  try {
    await tablet.loginHuawei();
    status.textContent = t('华为账号已授权');
  } catch (error) {
    status.textContent = message(error);
  } finally {
    loggingIn = false;
    buttons();
  }
});

tablet.installProgress(text => { if (installing) status.textContent = hmtI18n.localizeDiagnostic(locale, text); });

async function installApp(useSignedFile) {
  if (install.disabled) return;
  const previous = status.textContent;
  installing = true;
  buttons();
  status.textContent = t('正在准备投屏采集应用的安装…');
  try {
    const installed = await (useSignedFile ? tablet.installSigned(device.value) : tablet.install(device.value));
    status.textContent = installed ? t('已安装并打开「氛围测试采集端」，请在设备上开启投屏') : previous;
  } catch (error) {
    status.textContent = message(error);
  } finally {
    installing = false;
    buttons();
  }
}
install.addEventListener('click', () => void installApp(false));
installSigned.addEventListener('click', () => void installApp(true));
device.addEventListener('change', () => {
  clearRecognition();
  buttons();
});
refresh.addEventListener('click', () => void scan());
connection.addEventListener('click', () => session ? void stop() : void start());
void initializeDevices();
void tablet.version().then(text => { version.textContent = text; }).catch(() => {});
