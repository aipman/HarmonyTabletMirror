'use strict';

const net = require('node:net');
const { once } = require('node:events');
const { createMpegTsMuxer } = require('./mpeg-ts.cjs');

const host = '127.0.0.1';
const maxClients = 4;
const maxCacheBytes = 4 * 1024 * 1024;
const maxPendingBytes = 512 * 1024;

// One mux per output, never a second device connection. Each receiver has its
// own bounded TCP queue. A stalled consumer cannot pause the USB socket.
function createTcpOutput({ port, isCurrent, onChanged, onFailure }) {
  const muxer = createMpegTsMuxer();
  const peers = new Map();
  const server = net.createServer(accept);
  server.maxConnections = maxClients;
  let listening = false;
  let lastPts;
  let lastSourcePts;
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
    peer.waiting = false;
    socket.write(bytes);
  }

  // Starting a moving stream at the next live IDR avoids playing history at
  // normal speed. If the encoder goes idle, supply the entire last decodable
  // group instead. Nothing from before Start is ever put in this cache.
  function primeIdlePeers() {
    idleTimer = undefined;
    if (!cache.length || !isCurrent()) return;
    let burst;
    for (const [socket, peer] of peers) {
      if (peer.waiting && !socket.writableLength) write(socket, peer, burst ??= Buffer.concat(cache, cacheBytes));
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
    const delta = frame.pts - lastSourcePts;
    lastPts = lastPts === undefined ? 0 : lastPts + (delta >= 12 ? delta : 33_333);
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
    listen, close, push, stats, clients,
    get enabled() { return listening; },
    get ready() { return frames > 0; },
    get count() { return peers.size; },
    port, url: `tcp://${host}:${port}`,
  };
}

module.exports = { createTcpOutput, host, maxClients };
