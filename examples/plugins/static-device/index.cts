import type { DevicePlugin, DeviceSession } from '../../../desktop/contracts/plugin-sdk';
declare const module: { exports: DevicePlugin };

const device = { id: 'static', label: '静态示例画面' };
const width = 64;
const height = 48;
const screen = { width, height, physicalWidth: width, physicalHeight: height };
const pixels = new Uint8Array(width * height * 4);
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const v = x >= 16 && x < 48 && y >= 12 && y < 36 ? 224 : 32;
    pixels.set([v, v, v, 255], (y * width + x) * 4);
  }
}
// PNG encoding of the same gray rectangle, so the example needs no image codec.
const png = Uint8Array.from(atob(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAAAAACEICPDAAAAX0lEQVR4AaXBMRHAMBDAML+vQAKl0AstczNksTSLRiKJJJJIIokkkkgiiSR6OHzc' +
  'vfxJJJFEEkkkkUQSSSSRRBJJJJFEEkkkkUQSSSSRRLNoJJJIIokkkkgiiSSSSKINV28BoUrTFJIAAAAASUVORK5CYII='
), byte => byte.charCodeAt(0));

module.exports = {
  createDevice({ onEvent }) {
    let active: (DeviceSession & { capturedAt: number }) | undefined;
    let remoteAttempt = 0;
    function disconnect(attempt?: number) {
      if (!active || (attempt !== undefined && attempt !== active.attempt)) return { disconnected: false };
      const previous = active;
      active = undefined;
      if (attempt === undefined) onEvent?.('ended', { attempt: previous.attempt, message: '已断开' });
      return { disconnected: true };
    }
    return {
      listDevices: () => [device],
      currentSession: () => active,
      close() { disconnect(); },
      actions: {
        connect(deviceId, signal, localAttempt) {
          signal?.throwIfAborted();
          if (deviceId !== device.id) throw new Error('未知示例设备');
          if (!active || localAttempt !== undefined) {
            disconnect();
            const attempt = localAttempt ?? --remoteAttempt;
            active = { id: deviceId, attempt, screen, capturedAt: Date.now(),
              screenId: crypto.randomUUID(), viewSessionId: crypto.randomUUID() };
            if (localAttempt === undefined) onEvent?.('session-starting', { deviceId, attempt });
            onEvent?.('geometry', { attempt, screen });
            onEvent?.('rgba-frame', { attempt, data: pixels.slice() });
          }
          return { deviceId, connected: true, screen };
        },
        disconnect,
      },
      requestCapture(request, signal) {
        signal?.throwIfAborted();
        if (!active) throw new Error('请先连接示例设备');
        const { attempt, capturedAt } = active;
        const meta = { attempt, capturedAt, frameId: attempt + ':1' };
        if (request.kind === 'pixels') {
          if (request.afterFrameNumber) return { ...meta, unchanged: true };
          return { ...meta, width, height, mime: 'image/rgba', data: pixels.slice() };
        }
        if (request.kind === 'frame' && request.quality !== 'compressed') {
          return { ...meta, width, height, mime: 'image/png', data: png.slice() };
        }
        throw new Error('静态示例设备仅支持原画质截图和像素采集');
      },
    };
  },
};
