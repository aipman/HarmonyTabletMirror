'use strict';

(() => {
  const element = id => document.getElementById('video-output-' + id);
  const panel = element('panel');
  const open = element('open');
  const port = element('port');
  const toggle = element('toggle');
  const pure = element('pure');
  const audio = element('audio');
  const volume = element('volume');
  const muted = element('muted');
  const level = element('level');
  const resume = element('resume');
  const resumeStatus = element('resume-status');
  const detect = element('obs-detect');
  const connect = element('obs-connect');
  const obsPort = element('obs-port');
  const password = element('obs-password');
  const obsStatus = element('obs-status');
  const copy = element('copy');
  const copyFormat = element('copy-format');
  const format = element('format');
  const summary = element('state');
  const status = element('status');
  const url = element('url');
  url.placeholder = t('开启后生成本机地址');
  let current;
  let busy = false;
  let revision = 0;
  let timer;
  let adjustingVolume = false;

  function renderAudio() {
    element('monitor').hidden = !current.audioAvailable || current.pureMode === true;
    if (!adjustingVolume) {
      volume.value = current.monitorVolume ?? 100;
      muted.checked = !!current.monitorMuted;
      level.textContent = volume.value + '%';
      setMonitorAudio(volume.valueAsNumber, muted.checked);
    }
    element('codecs').textContent = t(audio.checked
      ? 'H.264 · MPEG-TS / TCP · 48 kHz 立体声' : 'H.264 · MPEG-TS / TCP · 无音频');
    element('audio-state').textContent = t(!current.audioAvailable
      ? '在设备上开启「采集设备内部声音」后重新投屏'
      : current.pureMode ? '纯净模式已暂停电脑播放'
      : current.audioReceived ? '已收到设备音频' : '等待设备音频');
  }

  function notice(text = '', error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
  }

  function controls() {
    port.disabled = busy || current?.enabled;
    toggle.disabled = busy || !(current?.enabled || current?.available);
    pure.disabled = busy;
    audio.disabled = busy || !!current?.enabled || !current?.audioAvailable;
    volume.disabled = muted.disabled = busy || !current?.audioAvailable || !!current?.pureMode;
    resume.disabled = busy || !current?.pureMode;
    obsPort.disabled = password.disabled = detect.disabled = busy;
    connect.disabled = toggle.disabled;
    copy.disabled = busy || !current?.enabled;
    copyFormat.disabled = busy || !current?.format;
  }

  function render(state) {
    const { enabled, available, ready, clients, width, height, stats } = state;
    if (current?.enabled !== enabled || current?.available !== available || current?.pureMode !== state.pureMode) {
      notice();
      resumeStatus.textContent = '';
    }
    // Leave a port under edit untouched by background status reads.
    if (!current || enabled || current.enabled) {
      port.value = state.port;
      pure.checked = !!state.pureMode;
    }
    if (!state.audioAvailable || state.pureMode) adjustingVolume = false;
    if (!state.audioAvailable || enabled || current?.enabled) audio.checked = !!state.audio;
    current = state;
    renderAudio();
    setPreviewPaused(enabled && !!state.pureMode);
    open.dataset.enabled = panel.dataset.enabled = String(enabled);
    element('count').textContent = enabled ? t(' · {clients} 个连接', { clients }) : '';
    open.title = open.ariaLabel = t('视频输出') + element('count').textContent;
    toggle.textContent = t(enabled ? '停止视频输出' : '开启视频输出');
    const label = !enabled ? (available ? '视频输出已停止' : '请先连接 H.264 投屏')
      : !ready ? '等待关键帧，请让设备画面动起来' : clients ? '已连接 {clients} 个接收端' : '等待接收端连接';
    const text = t(label, { clients });
    if (summary.textContent !== text) summary.textContent = text;
    const address = enabled ? state.url : '';
    if (url.value !== address) url.value = address;
    if (format.value !== state.format) format.value = state.format;
    controls();
    element('stats').hidden = !enabled;
    if (!enabled) return;
    element('size').textContent = width && height ? width + ' × ' + height : '—';
    element('fps').textContent = stats.fps.toFixed(1) + ' fps';
    element('bitrate').textContent = (stats.bitrateBps / 1e6).toFixed(2) + ' Mbps';
    element('dropped').textContent = stats.droppedFrames;
  }

  async function refresh() {
    if (busy) return;
    const request = ++revision;
    try {
      const state = await tablet.videoOutputCall('videoOutputStatus');
      if (request === revision) render(state);
    } catch (error) {
      if (request === revision) notice(message(error), true);
    }
  }

  // An external start, stop or disconnect takes precedence over a pending status read.
  tablet.videoOutputChanged(state => {
    revision++;
    render(state);
  });
  open.addEventListener('click', () => {
    notice();
    panel.showModal();
    timer = setInterval(() => current?.enabled && refresh(), 1000);
    return refresh();
  });
  panel.addEventListener('close', () => {
    clearInterval(timer);
    password.value = '';
    obsStatus.textContent = '';
  });
  async function change(method, args = {}) {
    if (busy) return;
    busy = true;
    controls();
    notice();
    resumeStatus.textContent = '';
    const request = ++revision;
    try {
      const state = await tablet.videoOutputCall(method, args);
      if (request === revision) render(state);
    } catch (error) {
      if (current.enabled) pure.checked = !!current.pureMode;
      renderAudio();
      if (!panel.open) resumeStatus.textContent = message(error);
      notice(message(error), true);
    } finally {
      busy = false;
      controls();
    }
  }
  toggle.addEventListener('click', () => {
    if (toggle.disabled || (!current.enabled && !port.reportValidity())) return;
    if (current.enabled) return change('videoOutputStop');
    return change('videoOutputStart', { port: port.valueAsNumber, ...(pure.checked && { pureMode: true }),
      ...(audio.checked && { includeAudio: true }) });
  });
  audio.addEventListener('change', renderAudio);
  volume.addEventListener('input', () => {
    adjustingVolume = true;
    level.textContent = volume.value + '%';
    setMonitorAudio(volume.valueAsNumber, muted.checked);
  });
  volume.addEventListener('change', () => {
    adjustingVolume = false;
    return change('videoOutputSetMonitor', { volume: volume.valueAsNumber });
  });
  muted.addEventListener('change', () => change('videoOutputSetMonitor', { muted: muted.checked }));
  pure.addEventListener('change', () => {
    if (current?.enabled) return change('videoOutputSetPureMode', { pureMode: pure.checked });
  });
  resume.addEventListener('click', () => change('videoOutputSetPureMode', { pureMode: false }));

  const obsMessages = {
    unreachable: '无法连接本机 OBS。请启动 OBS，检查 WebSocket 服务和端口。',
    password_required: '请填写 OBS WebSocket 密码，可在服务器设置中查看。',
    auth_failed: 'OBS 密码不正确，请在服务器设置中核对。',
    unsupported: '当前 OBS 不支持自动接入，请手动设置媒体源。',
    ready: 'OBS 已就绪，可一键接入。',
    source_conflict: 'OBS 中存在同名来源，已保留原设置。请手动添加媒体源。',
    busy: 'OBS 正在直播、录像或使用虚拟摄像机或回放缓存。请停止后重试，或手动设置媒体源。',
    failed: 'OBS 请求未完成，请先核对场景中的来源再重试。',
  };

  async function setupObs(addSource) {
    if (busy || !obsPort.reportValidity()) return;
    if (addSource && (connect.disabled || (!current.enabled && !port.reportValidity()))) return;
    const args = { obsPort: obsPort.valueAsNumber };
    if (password.value) args.password = password.value;
    if (addSource && !current.enabled) {
      args.port = port.valueAsNumber;
      args.pureMode = pure.checked;
      if (audio.checked) args.includeAudio = true;
    }
    busy = true;
    controls();
    notice();
    obsStatus.dataset.error = 'false';
    obsStatus.textContent = t(addSource ? '正在接入 OBS…' : '正在检测 OBS…');
    try {
      const result = await tablet.videoOutputCall(addSource ? 'videoOutputObsConnect' : 'videoOutputObsDetect', args);
      if (!panel.open) return;
      const { state, obsVersion, sceneName, inputName, created } = result;
      const connected = state === 'connected';
      obsStatus.dataset.error = String(!connected && state !== 'ready');
      const label = connected ? (created ? '已添加媒体源' : '已复用媒体源') : obsMessages[state] ?? obsMessages.failed;
      obsStatus.textContent = [t(label), obsVersion && 'OBS ' + obsVersion, sceneName, inputName].filter(Boolean).join(' · ');
      if (connected) password.value = '';
    } catch {
      // Never render raw OBS errors, which may include request details.
      if (!panel.open) return;
      obsStatus.dataset.error = 'true';
      obsStatus.textContent = t('OBS 操作未完成，请检查投屏、端口和 OBS 设置。');
    } finally {
      busy = false;
      controls();
      if (addSource) await refresh();
      if (panel.open) obsStatus.scrollIntoView({ block: 'nearest' });
    }
  }
  for (const field of [obsPort, password]) {
    field.addEventListener('input', () => { obsStatus.textContent = ''; });
  }
  detect.addEventListener('click', () => setupObs(false));
  connect.addEventListener('click', () => setupObs(true));

  copy.addEventListener('click', async () => {
    const address = url.value;
    try {
      await tablet.videoOutputCopy();
      if (url.value === address) notice(t('已复制视频输出地址'));
    } catch (error) {
      notice(message(error), true);
    }
  });
  copyFormat.addEventListener('click', async () => {
    try {
      await tablet.videoOutputCopyFormat();
      notice(t('已复制输入格式 {format}', { format: format.value }));
    } catch (error) {
      notice(message(error), true);
    }
  });
  void refresh();
})();
