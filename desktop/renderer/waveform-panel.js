'use strict';

(() => {
  const surface = document.getElementById('audio-waveform');
  const toggle = document.getElementById('audio-waveform-toggle');
  const context = surface.getContext('2d', { alpha: false });
  let expanded = true;
  let source;
  let history;
  let timer;
  let lastPacket;

  function paint() {
    if (surface.hidden || !history || !surface.clientWidth || !surface.clientHeight) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(surface.clientWidth * ratio);
    const height = Math.round(surface.clientHeight * ratio);
    if (surface.width !== width) surface.width = width;
    if (surface.height !== height) surface.height = height;
    context.fillStyle = '#10171c';
    context.fillRect(0, 0, width, height);
    const start = Math.round(30 * ratio);
    const span = width - start - Math.round(8 * ratio);
    if (span <= 0) return;
    const { columns, left, right } = history.read(Math.min(span, 2400));
    const bar = span / columns;
    context.fillStyle = '#22323a';
    for (let i = 0; i <= 6; i++) context.fillRect(Math.round(start + span * i / 6), 0, 1, height);
    context.fillRect(0, Math.round(height / 2), width, 1);
    context.font = '600 ' + Math.round(11 * ratio) + 'px sans-serif';
    context.textBaseline = 'middle';
    function track(values, channel, center, color) {
      context.fillStyle = '#35444e';
      context.fillRect(start, center, span, 1);
      context.fillStyle = color;
      context.fillText(channel, Math.round(10 * ratio), center);
      const scale = (height / 4 - 2 * ratio) / 32768;
      for (let i = 0; i < columns; i++) {
        const lo = values[2 * i];
        const hi = values[2 * i + 1];
        if (!lo && !hi) continue;
        const top = Math.round(center - hi * scale);
        context.fillRect(start + Math.floor(i * bar), top, Math.ceil(bar), Math.max(1, Math.round(center - lo * scale) - top));
      }
    }
    track(left, 'L', Math.round(height * 0.25), '#80e9c5');
    track(right, 'R', Math.round(height * 0.75), '#7bc8ff');
  }

  function animate() {
    if (timer || surface.hidden || lastPacket == null || performance.now() - lastPacket > 6050) return;
    timer = setInterval(() => {
      paint();
      if (performance.now() - lastPacket > 6050) {
        clearInterval(timer);
        timer = null;
      }
    }, 1000 / 30);
  }

  function updateVisibility() {
    clearInterval(timer);
    timer = null;
    toggle.hidden = !source;
    surface.hidden = !source || !expanded;
    toggle.setAttribute('aria-expanded', String(!surface.hidden));
    toggle.title = t(surface.hidden ? '展开音频轨道' : '折叠音频轨道');
    toggle.setAttribute('aria-label', toggle.title);
    if (surface.hidden) {
      surface.width = 0;
    } else {
      paint();
      animate();
    }
  }

  function sync() {
    const next = session?.firstFrame && session.screen?.audio && !session.previewPaused && !session.stopping ? session.screen : null;
    if (next === source) return;
    source = next;
    lastPacket = null;
    history = source ? createAudioWaveform() : null;
    updateVisibility();
  }
  toggle.addEventListener('click', () => {
    expanded = !expanded;
    updateVisibility();
  });
  new ResizeObserver(paint).observe(surface);
  window.addEventListener('preview-changed', sync);
  tablet.audio?.(({ attempt, packet }) => {
    if (attempt !== session?.id || !packet) return;
    sync();
    if (!history) return;
    lastPacket = performance.now();
    history.push(packet, lastPacket);
    animate();
  });
})();
