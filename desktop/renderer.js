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
const status = document.querySelector('#status');
const details = document.querySelector('#details');
const keyboardHint = document.querySelector('#keyboard-hint');
const keys = Array.from(document.querySelectorAll('[data-key]'));
const image = canvas.getContext('2d', { alpha: false });

let session = null;
let attempt = 0;
let scanning = false;
let installing = false;
let loggingIn = false;
let pointer = null;
let recognizedBounds;

function message(error) {
  const detail = (error?.message || String(error)).replace(/^Error invoking remote method '[^']+': Error: /, '');
  return hmtI18n.localizeDiagnostic(locale, detail);
}

function buttons() {
  const busy = !!session;
  device.disabled = busy || scanning || installing || loggingIn || !device.value;
  install.disabled = device.disabled;
  installSigned.disabled = install.disabled;
  account.disabled = busy || installing || loggingIn;
  account.textContent = t(loggingIn ? '等待授权…' : '华为账号签名授权');
  install.textContent = t(installing ? '正在处理…' : '签名并安装投屏所需应用');
  refresh.disabled = busy || scanning || installing;
  connection.disabled = session?.stopping || (!busy && (scanning || installing || loggingIn || !device.value));
  connection.textContent = t(busy ? '断开' : '连接');
  const acceptingInput = session?.firstFrame && !session.stopping && !session.inputPending;
  for (const key of keys) key.disabled = !acceptingInput;
  canvas.classList.toggle('touch-ready', !!session?.firstFrame && !session.stopping);
}

async function scan() {
  if (scanning || session || installing) return;
  scanning = true;
  buttons();
  const selected = device.value;
  try {
    const devices = await tablet.devices();
    device.replaceChildren(...devices.map(item => new Option(item.label || item.id, item.id)));
    if (devices.some(item => item.id === selected)) device.value = selected;
    if (!devices.length) device.replaceChildren(new Option(t('未检测到 USB 鸿蒙设备'), ''));
    status.textContent = t(devices.length ? 'USB 已就绪' : '请连接 USB 并在设备上授权调试');
  } catch (error) {
    device.replaceChildren(new Option(t('无法读取 USB 设备'), ''));
    status.textContent = message(error);
  } finally {
    scanning = false;
    buttons();
  }
}

function resize() {
  if (!session?.firstFrame || !stage.clientWidth || !stage.clientHeight) return;
  const scale = Math.min(stage.clientWidth / canvas.width, stage.clientHeight / canvas.height);
  const width = Math.max(1, Math.floor(canvas.width * scale)) + 'px';
  const height = Math.max(1, Math.floor(canvas.height * scale)) + 'px';
  if (canvas.style.width !== width) canvas.style.width = width;
  if (canvas.style.height !== height) canvas.style.height = height;
  drawRecognition();
}
new ResizeObserver(resize).observe(stage);

function drawRecognition() {
  recognitionOutline.hidden = !recognizedBounds || canvas.hidden;
  if (recognitionOutline.hidden) return;
  const { x, y, width, height } = recognizedBounds;
  recognitionOutline.style.left = canvas.offsetLeft + x * canvas.offsetWidth + 'px';
  recognitionOutline.style.top = canvas.offsetTop + y * canvas.offsetHeight + 'px';
  recognitionOutline.style.width = width * canvas.offsetWidth + 'px';
  recognitionOutline.style.height = height * canvas.offsetHeight + 'px';
  recognitionOutline.dataset.align = x + width / 2 > 0.5 ? 'end' : 'start';
}

function clearRecognition() {
  recognizedBounds = undefined;
  drawRecognition();
}

function recognitionFeatureText(feature) {
  const label = hmtI18n.viewFeatureLabels[feature?.kind];
  const score = feature?.score;
  return [
    label && t(label),
    Number.isFinite(score) && t('匹配度 {score}%', { score: Math.round(score * 100) }),
  ].filter(Boolean).join(' · ');
}

tablet.viewRecognized(result => {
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
  if (current.decoder && current.decoder.state !== 'closed') current.decoder.close();
  current.decoder = null;
}

function clear(current, text) {
  if (session !== current) return;
  closeDecoder(current);
  clearTimeout(current.firstFrameTimeout);
  session = null;
  pointer = null;
  canvas.hidden = true;
  clearRecognition();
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
  if (!globalThis.VideoDecoder) {
    status.textContent = t('当前 Electron 环境无法使用 WebCodecs');
    return;
  }
  const current = { id: ++attempt, screen: null, decoder: null, sps: null, pps: null, firstFrame: false };
  session = current;
  status.textContent = t('正在连接。请在设备上允许屏幕共享…');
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
  status.textContent = t('正在通过 MCP 连接。请在设备上允许屏幕共享…');
  buttons();
});

function connectedStatus(current) {
  if (current.touchError) return t('兼容点击 · 实时触控未就绪 · {error}', { error: current.touchError });
  if (current.touchReady) return t('投屏中 · USB · 实时触控');
  return t(current.touchReconnecting ? '投屏中 · 正在重连实时触控…' : '投屏中 · 正在连接实时触控…');
}

function draw(current, frame) {
  try {
    if (session !== current || current.stopping) return;
    if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
      canvas.width = frame.displayWidth;
      canvas.height = frame.displayHeight;
    }
    image.drawImage(frame, 0, 0, canvas.width, canvas.height);
    current.frameNumber = (current.frameNumber ?? 0) + 1;
    current.frameCapturedAt = Date.now();
    if (!current.firstFrame) {
      current.firstFrame = true;
      clearTimeout(current.firstFrameTimeout);
      canvas.hidden = false;
      placeholder.hidden = true;
      status.textContent = connectedStatus(current);
      updateKeyboardFocus();
      buttons();
    }
    details.textContent = 'H.264 · ' + canvas.width + ' × ' + canvas.height;
    resize();
  } finally {
    frame.close();
  }
}

tablet.geometry(({ attempt, screen }) => {
  if (session?.id !== attempt || session.stopping) return;
  const current = session;
  clearRecognition();
  current.screen = screen;
  status.textContent = t('请在设备允许屏幕共享，正在等候首帧…');
  current.firstFrameTimeout = setTimeout(() => {
    if (session === current && !current.firstFrame) void stop(t('未收到 H.264 首帧，请检查设备的录屏状态'));
  }, 75_000);
});

function withParameterSets(data, sps, pps) {
  const packet = new Uint8Array(sps.length + pps.length + data.length);
  packet.set(sps, 0);
  packet.set(pps, sps.length);
  packet.set(data, sps.length + pps.length);
  return packet;
}

tablet.video(({ attempt, packet }) => {
  const current = session;
  if (current?.id !== attempt || current.stopping || !current.screen) return;
  const bytes = new Uint8Array(packet.data);
  const info = inspectAnnexB(bytes);
  current.sps = info.sps || current.sps;
  current.pps = info.pps || current.pps;
  if (!info.picture) return;

  try {
    const key = info.key;
    const codec = annexBCodec(current.sps);
    if (current.decoder && (current.decoder.decodeQueueSize >= 8 || current.codec !== codec)) closeDecoder(current);
    if (!current.decoder) {
      if (!key || !codec || !current.pps) return;
      current.decoder = new VideoDecoder({
        output: frame => draw(current, frame),
        error: error => { if (session === current) void stop(t('视频解码失败 · {error}', { error: message(error) })); },
      });
      current.codec = codec;
      current.decoder.configure({
        codec, codedWidth: current.screen.width, codedHeight: current.screen.height,
        hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true,
      });
    }

    const data = key && (!info.sps || !info.pps) && current.sps && current.pps
      ? withParameterSets(bytes, current.sps, current.pps)
      : bytes;
    current.decoder.decode(new EncodedVideoChunk({
      type: key ? 'key' : 'delta',
      timestamp: packet.pts,
      data,
    }));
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
    if (session === current && !current.stopping) status.textContent = connectedStatus(current);
  } catch (error) {
    if (session === current && !current.stopping) status.textContent = t('控制失败 · {error}', { error: message(error) });
  } finally {
    current.inputPending = false;
    buttons();
  }
}

tablet.touchState(({ attempt, ready, message, reconnecting }) => {
  if (session?.id !== attempt || session.stopping) return;
  session.touchReady = ready;
  session.touchReconnecting = !!reconnecting;
  session.touchError = message && hmtI18n.localizeDiagnostic(locale, message);
  if (!ready && pointer?.live) releaseTouch();
  if (session.firstFrame) status.textContent = connectedStatus(session);
  buttons();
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
  if (pointer || !session?.firstFrame || session.stopping || session.inputPending || event.button !== 0) return;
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
function updateKeyboardFocus() {
  const current = session;
  if (!current?.firstFrame || current.stopping) return;
  const focused = document.activeElement === canvas && document.hasFocus();
  tablet.keyboardFocus(current.id, focused);
  keyboardHint.hidden = false;
  keyboardHint.textContent = t(focused ? '键盘控制中 · Ctrl + Esc 退出' : '点击画面使用键盘');
}
function forwardKeyboard(event) {
  if (!session?.firstFrame || session.stopping || !document.hasFocus()) return;
  event.preventDefault();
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
  if (session?.id === attempt && !session.stopping) {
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
    status.textContent = installed ? t('已安装并打开「鸿蒙USB投屏」，请在设备上开启投屏') : previous;
  } catch (error) {
    status.textContent = message(error);
  } finally {
    installing = false;
    buttons();
  }
}
install.addEventListener('click', () => void installApp(false));
installSigned.addEventListener('click', () => void installApp(true));
device.addEventListener('change', buttons);
refresh.addEventListener('click', () => void scan());
connection.addEventListener('click', () => session ? void stop() : void start());
void scan();
void tablet.version().then(text => { version.textContent = text; }).catch(() => {});
