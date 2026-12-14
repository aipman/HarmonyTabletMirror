'use strict';

const { createViewService } = require('./view-service.cjs');
const { visionError } = require('./view-contract.cjs');

// All clients share one view store and the same session checks. The capture
// provider supplies original frame data, independent of any presentation size.
function createMirrorApi({
  device, currentSession = device?.currentSession, listDevices = device?.listDevices,
  requestCapture, withInput = device?.withInput, file, legacyFile, onChanged, onRecognized,
}) {
  const views = createViewService({
    file, legacyFile, onChanged, onRecognized, withInput,
    capture: (signal, afterFrameNumber) => capture({
      kind: 'pixels', ...(afterFrameNumber ? { afterFrameNumber } : {}),
    }, signal),
    isCurrent(frame) {
      const current = currentSession();
      return current && !current.closing && current.viewSessionId === frame.sessionId && current.screenId === frame.screenId;
    },
  });

  async function capture(request, signal) {
    signal?.throwIfAborted();
    const current = currentSession();
    if (!current?.screen || current.closing) throw visionError('NO_ACTIVE_SESSION', '请先连接投屏');
    const screenId = current.screenId;
    const result = await requestCapture(request, signal);
    if (currentSession() !== current || current.closing || current.screenId !== screenId || result.attempt !== current.attempt) {
      throw visionError('SESSION_CHANGED', '投屏会话或画面方向已变化，请重新识别');
    }
    return { ...result, frameId: current.viewSessionId + ':' + result.frameId.split(':').at(-1),
      grayscale: request.grayscale === true, sessionId: current.viewSessionId, screenId };
  }

  async function captureReference(signal) {
    const timeout = AbortSignal.timeout(8000);
    const frame = await capture({ kind: 'frame', quality: 'original' }, signal ? AbortSignal.any([timeout, signal]) : timeout);
    return { frameRef: views.holdFrame(frame), width: frame.width, height: frame.height,
      ...(frame.viewport ? { viewport: frame.viewport } : {}), preview: frame.data, mime: frame.mime };
  }

  async function setKeepAwake(enabled, signal, attempt) {
    signal?.throwIfAborted();
    const current = currentSession();
    if (typeof enabled !== 'boolean') throw visionError('INVALID_ARGUMENT', '常亮开关必须是布尔值');
    if (!current?.keepAwake || current.closing || (attempt !== undefined && attempt !== current.attempt)) {
      throw visionError('NO_ACTIVE_SESSION', '请先连接 USB 投屏并在设备上允许录屏');
    }
    const state = await current.keepAwake.setEnabled(enabled);
    if (currentSession() !== current || current.closing) throw visionError('SESSION_CHANGED', '投屏连接已断开');
    return state;
  }

  async function close() {
    const results = await Promise.allSettled([device?.close(), views.close()]);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  return {
    ...device?.actions,
    listDevices: async () => ({ devices: await listDevices(), activeDeviceId: currentSession()?.id ?? null }),
    capture, captureReference, setKeepAwake, view: views.call, close,
  };
}

module.exports = { createMirrorApi };
