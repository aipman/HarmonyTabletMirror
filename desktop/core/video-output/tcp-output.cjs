'use strict';

const net = require('node:net');
const { once } = require('node:events');
const { createMpegTsMuxer } = require('./mpeg-ts.cjs');

const host = '127.0.0.1';
const maxClients = 4;
const maxCacheBytes = 4 * 1024 * 1024;
const maxPendingBytes = 512 * 1024;
const samplesPerMs = 48;
const pcmStride = 4; // two signed 16-bit samples
const maxPcmBytes = 65536;
const audioGrace = 100 * samplesPerMs;
const silence = Buffer.alloc(audioGrace * pcmStride);
const sampleAt = pts => Math.round(pts * samplesPerMs / 1000);

// One mux per output, never a second device connection. Each receiver has its
// own bounded TCP queue. A stalled consumer cannot pause the USB socket.
function createTcpOutput({ port, isCurrent, onChanged, onFailure, audio = false }) {
  const muxer = createMpegTsMuxer({ audio });
  const peers = new Map();
  const server = net.createServer(accept);
  server.maxConnections = maxClients;
  let listening = false;
  let lastPts;
  let lastSourcePts;
  let originPts;
  let nextSample = 0;
  let frames = 0;
  let droppedFrames = 0;
  let cache = [];
  let cacheBytes = 0;
  let idleTimer;
  const recent = [];

  function stats() {
    const cutoff = performance.now() - 1000;
    while (recent.length && recent[0].time <= cutoff) recent.shift();
    return {
      fps: recent.length, bitrateBps: recent.reduce((sum, frame) => sum + frame.bytes * 8, 0),
      frames, droppedFrames,
    };
  }

  function clients() {
    return Array.from(peers, ([socket, peer]) => ({
      port: socket.remotePort, connectedAt: peer.connectedAt, bytesSent: socket.bytesWritten,
      droppedFrames: peer.droppedFrames, waitingForKey: peer.waiting,
    }));
  }

  function write(socket, peer, bytes) {
    if (socket.destroyed) return;
    if (socket.writableLength > maxPendingBytes) {
      droppedFrames++;
      peer.droppedFrames++;
      peer.waiting = true;
      return;
    }
    if (peer.waiting) peer.audioFrom = sampleAt(lastPts);
    peer.waiting = false;
    socket.write(bytes);
  }

  // Audio never enters the video GOP cache or contributes to video statistics.
  // Split USB buffers into at most 40 ms per PES. Sound from before a client's
  // first decodable frame must not be sent to it, including on late joins.
  function sendPcm(data, start) {
    const chunk = 40 * samplesPerMs * pcmStride;
    for (let i = 0; i < data.length; i += chunk) {
      const sample = start + i / pcmStride;
      let bytes;
      for (const [socket, peer] of peers) {
        if (peer.waiting || socket.destroyed || sample < peer.audioFrom || socket.writableLength > maxPendingBytes) continue;
        bytes ??= muxer.muxAudio({ data: data.subarray(i, i + chunk), pts: sample * 1000 / samplesPerMs });
        socket.write(bytes);
      }
    }
    nextSample = start + data.length / pcmStride;
  }

  // OBS waits for both tracks. Allow for delayed audio callbacks, then cover
  // missing audio on the video clock without expanding a clock jump into a
  // large synchronous burst or generating data when the source is paused.
  function fillSilence(until) {
    if (until <= nextSample) return;
    const count = Math.min(until - nextSample, audioGrace);
    sendPcm(silence.subarray(0, count * pcmStride), until - count);
  }

  function pushAudio({ data, pts }) {
    if (!audio || !listening || !peers.size || originPts === undefined || !isCurrent() ||
        !(data instanceof Uint8Array) || !data.length || data.length % pcmStride || data.length > maxPcmBytes ||
        !Number.isSafeInteger(pts) || pts < 0) return;
    let start = sampleAt(pts - originPts);
    // Trim samples timestamped before output began. Smooth minor callback
    // jitter against the sample clock rather than repeatedly rounding durations.
    if (pts < originPts) {
      const skip = Math.ceil((originPts - pts) * samplesPerMs / 1000);
      data = data.subarray(skip * pcmStride);
      start = 0;
    }
    if (nextSample && Math.abs(start - nextSample) <= samplesPerMs * 2) start = nextSample;
    if (start < nextSample) {
      data = data.subarray((nextSample - start) * pcmStride);
      start = nextSample;
    }
    if (!data.length) return;
    if (start - nextSample > audioGrace) fillSilence(start);
    sendPcm(data, start);
  }

  // Starting a moving stream at the next live IDR avoids playing history at
  // normal speed. If the encoder goes idle, supply the entire last decodable
  // group instead. Nothing from before Start is ever put in this cache.
  function idleBurst() {
    if (!audio) return Buffer.concat(cache, cacheBytes);
    // Give the demuxer a stereo descriptor even if the source stopped sending
    // both tracks. Never cache or replay a user's actual audio to a new peer.
    const probe = muxer.muxAudio({
      data: silence.subarray(0, 20 * samplesPerMs * pcmStride),
      pts: Math.max(0, lastPts - 20_000), preroll: true,
    });
    return Buffer.concat([...cache, probe], cacheBytes + probe.length);
  }

  function primeIdlePeers() {
    idleTimer = undefined;
    if (!cache.length || !isCurrent()) return;
    if (audio && peers.size) fillSilence(Math.max(sampleAt(lastPts), 20 * samplesPerMs));
    let burst;
    for (const [socket, peer] of peers) {
      if (peer.waiting && !socket.writableLength) write(socket, peer, burst ??= idleBurst());
    }
  }

  function accept(socket) {
    if (!listening || !isCurrent()) return socket.destroy();
    const peer = { waiting: true, connectedAt: Date.now(), droppedFrames: 0 };
    peers.set(socket, peer);
    socket.setNoDelay(true);
    socket.on('error', () => socket.destroy());
    socket.on('drain', () => {
      if (peer.waiting && !idleTimer) primeIdlePeers();
    });
    socket.on('close', () => {
      if (peers.delete(socket)) onChanged();
    });
    // This endpoint is output-only. Never interpret client input as commands.
    socket.on('data', () => socket.destroy());
    if (!idleTimer) primeIdlePeers();
    onChanged();
  }

  function push(frame) {
    if (!listening) return;
    if (lastPts === undefined && !frame.key) return;
    // The original encoder timestamps can start at system uptime or repeat.
    // Map them to a local monotonic clock (one 90 kHz tick is ~11.1 us).
    originPts ??= frame.pts;
    const delta = frame.pts - lastSourcePts;
    if (lastPts === undefined) lastPts = 0;
    else if (audio) lastPts = Math.max(lastPts + 12, frame.pts - originPts);
    else lastPts += delta >= 12 ? delta : 33_333;
    lastSourcePts = frame.pts;
    const bytes = muxer.mux({ ...frame, pts: lastPts });
    frames++;
    recent.push({ time: performance.now(), bytes: bytes.length });
    if (recent.length > 256) recent.shift();
    if (frame.key) {
      cache = [];
      cacheBytes = 0;
    }
    if (frame.key || cache.length) {
      if (cacheBytes + bytes.length > maxCacheBytes || cache.length >= 120) {
        cache = [];
        cacheBytes = 0;
      } else {
        cache.push(bytes);
        cacheBytes += bytes.length;
      }
    }
    for (const [socket, peer] of peers) {
      if (peer.waiting && !frame.key) {
        if (peer.droppedFrames) {
          droppedFrames++;
          peer.droppedFrames++;
        }
        continue;
      }
      write(socket, peer, bytes);
    }
    if (audio && peers.size) fillSilence(sampleAt(lastPts) - audioGrace);
    clearTimeout(idleTimer);
    idleTimer = setTimeout(primeIdlePeers, 180);
    if (frames === 1) onChanged();
  }

  async function listen() {
    server.listen({ host, port, exclusive: true });
    await once(server, 'listening');
    server.on('error', onFailure);
    if (!isCurrent()) {
      server.close();
      return false;
    }
    listening = true;
    return true;
  }

  function close() {
    listening = false;
    clearTimeout(idleTimer);
    for (const socket of peers.keys()) socket.destroy();
    peers.clear();
    cache = [];
    if (server.listening) server.close();
  }

  return {
    listen, close, push, pushAudio, stats, clients, audio,
    get enabled() { return listening; },
    get ready() { return frames > 0; },
    get count() { return peers.size; },
    port, url: `tcp://${host}:${port}`,
  };
}

module.exports = { createTcpOutput, host, maxClients };
