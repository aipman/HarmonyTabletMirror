'use strict';

// One clock per mirroring session. The device timestamps both H.264 and PCM in
// microseconds. Keep recording upstream of the local monitor's volume control.
function createAudioPlayback({ level, draw, failed }) {
  const rate = 48_000;
  const lead = 0.024;
  const context = new AudioContext({ latencyHint: 'interactive', sampleRate: rate });
  const mix = context.createGain();
  const monitor = context.createGain();
  monitor.gain.value = level;
  mix.connect(monitor);
  monitor.connect(context.destination);
  const sources = new Set();
  const frames = [];
  let clock;
  let timer;
  let recording;
  let closed = false;
  let resuming = false;

  function resetAudio() {
    clock = undefined;
    for (const node of sources) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    sources.clear();
  }

  function resume() {
    if (closed || resuming || context.state === 'running') return;
    resuming = true;
    void context.resume().catch(() => { if (!closed) failed(); }).finally(() => { resuming = false; });
  }
  context.onstatechange = () => {
    if (context.state !== 'running') resetAudio();
  };
  resume();

  function setVolume(value) {
    if (closed || value === level) return;
    level = value;
    monitor.gain.setTargetAtTime(value, context.currentTime, 0.004);
  }

  function push({ pts, data }) {
    if (closed || !Number.isSafeInteger(pts) || pts < 0 ||
        !ArrayBuffer.isView(data) || data.BYTES_PER_ELEMENT !== 1 ||
        !data.byteLength || data.byteLength % 4 || data.byteLength > 65536) return;
    if (context.state !== 'running') return resume();
    const now = context.currentTime;
    const samples = data.byteLength / 4;
    const duration = samples / rate;
    let start = now + lead;
    if (clock) {
      const gap = (pts - clock.pts) / 1e6 - clock.duration;
      // Ignore late duplicates. On a discontinuity discard any outstanding
      // audio instead of playing an ever-growing backlog after an IPC stall.
      if (pts <= clock.pts && now - clock.end < 0.5) return;
      if (Math.abs(gap) > 0.080 || clock.end + Math.max(0, gap) - now > 0.100 || sources.size >= 96) {
        resetAudio();
      } else if (clock.end > now + 0.002) {
        // Clip timestamp noise at packet boundaries, but preserve missing audio.
        start = clock.end + (gap > 0.006 ? gap : 0);
      }
    }
    const buffer = context.createBuffer(2, samples, rate);
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    const bytes = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let i = 0; i < samples; i++) {
      left[i] = bytes.getInt16(i * 4, true) / 32768;
      right[i] = bytes.getInt16(i * 4 + 2, true) / 32768;
    }
    // Compensate for drift between the device and sound card without gaps.
    const speed = 1 + Math.max(-0.004, Math.min(0.004, (start - now - lead) * 0.1));
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.playbackRate.value = speed;
    node.connect(mix);
    node.onended = () => { sources.delete(node); node.disconnect(); };
    node.start(start);
    sources.add(node);
    clock = { pts, start, duration, speed, end: start + duration / speed };
  }

  function cancelFrames() {
    clearTimeout(timer);
    for (const item of frames) item.frame.close();
    frames.length = 0;
  }

  function tick() {
    const now = performance.now();
    let next = frames.shift();
    // When the renderer was busy, paint only the newest due picture.
    while (frames.length && frames[0].due <= now + 1) {
      next.frame.close();
      next = frames.shift();
    }
    if (frames.length) timer = setTimeout(tick, frames[0].due - now);
    draw(next.frame);
  }

  function present(frame) {
    if (closed) return frame.close();
    let wait = 0;
    if (clock && context.state === 'running' && context.currentTime - clock.end < 0.050) {
      const offset = (frame.timestamp - clock.pts) / 1e6;
      const latency = Math.min(0.035, (context.baseLatency || 0) + (context.outputLatency || 0));
      wait = clock.start + offset / clock.speed + latency - context.currentTime;
    }
    // No audio, an unrelated PTS, late video or a stalled audio device must
    // never hold the preview. In particular, do not wait for an audio packet.
    if (!(wait > 0.001 && wait <= 0.090)) {
      if (frames.length) cancelFrames();
      draw(frame);
      return;
    }
    if (frames.length >= 4) frames.pop().frame.close();
    frames.push({ frame, due: performance.now() + wait * 1000 });
    if (frames.length === 1) timer = setTimeout(tick, wait * 1000);
  }

  function record() {
    if (closed || !clock || context.state !== 'running' || recording) return;
    const destination = context.createMediaStreamDestination();
    mix.connect(destination);
    const track = destination.stream.getAudioTracks()[0];
    recording = { track, close() {
      if (recording?.track !== track) return;
      mix.disconnect(destination);
      track.stop();
      recording = undefined;
    } };
    return recording;
  }

  function close() {
    if (closed) return;
    closed = true;
    context.onstatechange = null;
    cancelFrames();
    recording?.close();
    resetAudio();
    mix.disconnect();
    monitor.disconnect();
    void context.close().catch(() => {});
  }
  return { push, present, cancelFrames, setVolume, record, close };
}
