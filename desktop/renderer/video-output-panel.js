'use strict';

(() => {
  const element = id => document.getElementById('video-output-' + id);
  const panel = element('panel');
  const open = element('open');
  const port = element('port');
  const toggle = element('toggle');
  const copy = element('copy');
  const summary = element('state');
  const status = element('status');
  const url = element('url');
  url.placeholder = t('开启后生成本机地址');
  let current;
  let busy = false;
  let revision = 0;
  let timer;

  function notice(text = '', error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
  }

  function controls() {
    port.disabled = busy || current?.enabled;
    toggle.disabled = busy || !(current?.enabled || current?.available);
    copy.disabled = busy || !current?.enabled;
  }

  function render(state) {
    const { enabled, available, ready, clients, width, height, stats } = state;
    if (current?.enabled !== enabled || current?.available !== available) notice();
    // Leave a port under edit untouched by background status reads.
    if (!current || enabled || current.enabled) port.value = state.port;
    current = state;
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
  panel.addEventListener('close', () => clearInterval(timer));
  toggle.addEventListener('click', async () => {
    if (toggle.disabled || (!current.enabled && !port.reportValidity())) return;
    busy = true;
    controls();
    notice();
    const request = ++revision;
    try {
      const state = current.enabled ? await tablet.videoOutputCall('videoOutputStop')
        : await tablet.videoOutputCall('videoOutputStart', { port: port.valueAsNumber });
      if (request === revision) render(state);
    } catch (error) {
      notice(message(error), true);
    } finally {
      busy = false;
      controls();
    }
  });
  copy.addEventListener('click', async () => {
    const address = url.value;
    try {
      await tablet.videoOutputCopy();
      if (url.value === address) notice(t('已复制视频输出地址'));
    } catch (error) {
      notice(message(error), true);
    }
  });
  void refresh();
})();
