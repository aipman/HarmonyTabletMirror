'use strict';

const { randomUUID } = require('node:crypto');

const limitBytes = 64 * 1024 * 1024;
const activeRequests = new WeakMap();

function captureOptions(options) {
  const { kind, quality = 'original', grayscale = false, durationSeconds, afterFrameNumber } = options ?? {};
  if (!['frame', 'video', 'pixels'].includes(kind)) throw new Error('采集类型必须是单帧或视频');
  if (quality !== 'original' && quality !== 'compressed') throw new Error('请选择原画质或压缩画质');
  if (typeof grayscale !== 'boolean') throw new Error('灰度参数必须是布尔值');
  if (options.includeAudio !== undefined && (kind !== 'video' || typeof options.includeAudio !== 'boolean')) {
    throw new Error('仅录像支持布尔参数 includeAudio');
  }
  if (afterFrameNumber !== undefined) {
    if (kind !== 'pixels' || !Number.isSafeInteger(afterFrameNumber) || afterFrameNumber < 1) {
      throw new Error('仅像素采集支持指定正整数帧号');
    }
    return { kind, quality, grayscale, afterFrameNumber };
  }
  if (kind !== 'video') return { kind, quality, grayscale };
  if (!Number.isFinite(durationSeconds) || durationSeconds < 1 || durationSeconds > 60) {
    throw new Error('录像长度必须在 1 至 60 秒之间');
  }
  return { kind, quality, grayscale, durationSeconds, ...(options.includeAudio && { includeAudio: true }) };
}

function captureResult(result, options) {
  if (typeof result?.error === 'string') throw new Error(result.error.slice(0, 300) || '画面采集失败');
  const { data, mime, width, height, frameId, capturedAt, attempt } = result ?? {};
  if (result?.unchanged !== undefined) {
    const frameNumber = typeof frameId === 'string' ? Number(frameId.split(':').at(-1)) : NaN;
    if (result.unchanged !== true || options.kind !== 'pixels' || options.afterFrameNumber === undefined ||
        !Number.isSafeInteger(attempt) || !Number.isFinite(capturedAt) || frameId !== attempt + ':' + frameNumber ||
        !Number.isSafeInteger(frameNumber) || frameNumber < 1 || frameNumber > options.afterFrameNumber ||
        data !== undefined) {
      throw new Error('投屏页面返回了无效或过大的采集结果');
    }
    return { unchanged: true, frameId, capturedAt, attempt };
  }
  const expectedMime = options.kind === 'video' ? 'video/webm'
    : options.kind === 'pixels' ? 'image/rgba'
      : options.quality === 'compressed' ? 'image/jpeg' : 'image/png';
  if (mime !== expectedMime || !(data instanceof Uint8Array) || !data.byteLength || data.byteLength > limitBytes ||
      ![width, height].every(size => Number.isSafeInteger(size) && size > 0 && size <= 16384) ||
      (options.kind === 'pixels' && data.byteLength !== width * height * 4)) {
    throw new Error('投屏页面返回了无效或过大的采集结果');
  }
  const resultMetadata = Number.isFinite(capturedAt) && Number.isSafeInteger(attempt) && typeof frameId === 'string'
    ? { frameId, capturedAt, attempt } : {};
  if (options.kind === 'frame' && result.viewport !== undefined) {
    const { x, y, width, height } = result.viewport ?? {};
    if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0 ||
        x + width > 1 || y + height > 1) {
      throw new Error('投屏页面返回了无效或过大的采集结果');
    }
    resultMetadata.viewport = { x, y, width, height };
  }
  return { data: Buffer.from(data), mime, width, height, ...resultMetadata };
}

async function requestCapture(webContents, request, { signal, ipc = require('electron').ipcMain } = {}) {
  const options = captureOptions(request);
  if (signal?.aborted) throw new Error('采集请求已取消');
  if (!webContents || webContents.isDestroyed()) throw new Error('投屏窗口已关闭');
  const active = activeRequests.get(webContents) ?? new Set();
  if (active.has(options.kind)) throw new Error(options.kind === 'video' ? '已有录像正在进行中' : '已有截屏正在进行中');
  active.add(options.kind);
  activeRequests.set(webContents, active);

  const id = randomUUID();
  const limitMs = options.kind === 'video' ? options.durationSeconds * 1000 + 12_000 : 8000;
  return new Promise((resolve, reject) => {
    function finish(error, result) {
      clearTimeout(timer);
      ipc.removeListener('capture-result', receive);
      webContents.removeListener('destroyed', onClosed);
      webContents.removeListener('render-process-gone', onClosed);
      signal?.removeEventListener('abort', onAbort);
      active.delete(options.kind);
      if (error) reject(error);
      else resolve(result);
    }

    function cancel(error) {
      try {
        if (!webContents.isDestroyed()) webContents.send('capture-cancel', id);
      } catch {
        // A closed renderer no longer has any capture to cancel.
      }
      finish(error);
    }

    function onClosed() {
      finish(new Error('投屏窗口已关闭，采集已结束'));
    }

    function onAbort() {
      cancel(new Error('采集请求已取消'));
    }

    function receive(event, requestId, result) {
      if (requestId !== id || event.sender !== webContents || event.senderFrame !== webContents.mainFrame) return;
      try {
        finish(null, captureResult(result, options));
      } catch (error) {
        finish(error);
      }
    }

    const timer = setTimeout(() => cancel(new Error('等待投屏画面采集超时')), limitMs);
    ipc.on('capture-result', receive);
    webContents.once('destroyed', onClosed);
    webContents.once('render-process-gone', onClosed);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      webContents.send('capture-request', { id, request: options });
    } catch (error) {
      finish(error);
    }
  });
}

module.exports = { requestCapture };
