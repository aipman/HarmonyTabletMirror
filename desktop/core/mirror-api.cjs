'use strict';

const path = require('node:path');
const { createViewService } = require('./views/view-service.cjs');
const { createSequenceService } = require('./sequences/sequence-service.cjs');
const { createTestCaseService } = require('./test-cases/test-case-service.cjs');
const { createUserSelection } = require('./user-selection.cjs');
const { createVideoOutputService } = require('./video-output/video-output-service.cjs');
const { visionError } = require('../contracts/errors.cjs');

// All clients share one view store and the same session checks. The capture
// provider supplies original frame data, independent of any presentation size.
function createMirrorApi({
  device, currentSession = device?.currentSession, listDevices = device?.listDevices,
  requestCapture = device?.requestCapture, withInput = device?.withInput, file, legacyFile, onChanged, onRecognized,
  plugins, resourcesPath, sequenceFile, onSequenceChanged, testCaseFile, onTestCaseChanged, onVideoOutputChanged,
}) {
  let preview = new AbortController();
  const output = createVideoOutputService({
    currentSession, replayPreview: device?.replayPreview,
    onChanged(status) {
      if (status.pureMode !== preview.signal.aborted) {
        device?.pausePreview?.(status.pureMode);
        if (status.pureMode) {
          preview.abort(visionError('PREVIEW_PAUSED', '纯净模式已暂停预览，请先恢复预览再采集画面'));
        } else {
          preview = new AbortController();
        }
      }
      onVideoOutputChanged?.(status);
    },
  });
  const unsubscribe = device?.subscribe?.(output.onDeviceEvent);
  const views = createViewService({
    file, legacyFile, onChanged, onRecognized, withInput, plugins, currentSession, resourcesPath,
    capture: (signal, afterFrameNumber) => capture({
      kind: 'pixels', ...(afterFrameNumber ? { afterFrameNumber } : {}),
    }, signal),
    isCurrent(frame) {
      const current = currentSession();
      return current && !current.closing && current.viewSessionId === frame.sessionId && current.screenId === frame.screenId;
    },
  });

  sequenceFile ??= file && file !== ':memory:' ? path.join(path.dirname(file), 'step-sequences.sqlite') : undefined;
  const sequences = createSequenceService({
    file: sequenceFile,
    currentSession, withInput, views, onChanged: onSequenceChanged,
  });
  testCaseFile ??= file && file !== ':memory:' ? path.join(path.dirname(file), 'test-cases.sqlite') : undefined;
  const testCases = createTestCaseService({ file: testCaseFile, sequences, onChanged: onTestCaseChanged });
  const library = require('./library/library-service.cjs').createLibraryService({
    views, sequences, testCases, file, sequenceFile, testCaseFile,
  });
  const selection = createUserSelection({ view: views.call, sequence: sequences.call, testCase: testCases.call });

  async function capture(request, signal) {
    signal?.throwIfAborted();
    const current = currentSession();
    if (!current?.screen || current.closing) throw visionError('NO_ACTIVE_SESSION', '请先连接投屏');
    const screenId = current.screenId;
    const live = preview.signal;
    live.throwIfAborted();
    let result;
    try {
      result = await requestCapture(request, signal ? AbortSignal.any([live, signal]) : live);
    } finally {
      // An in-flight recording or screenshot must not return the last frame
      // from before the preview was disabled, even if it has since resumed.
      live.throwIfAborted();
    }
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
    unsubscribe?.();
    output.close();
    await sequences.close();
    const results = await Promise.allSettled([testCases.close(), device?.close(), views.close()]);
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  return {
    ...device?.actions,
    ...(device?.actions?.disconnect && {
      disconnect(attempt) {
        // A local disconnect need not emit an 'ended' event.
        output.disconnect(attempt);
        return device.actions.disconnect(attempt);
      },
    }),
    supportedActions: device?.supportedActions,
    validateKeyCode: device?.validateKeyCode, maxInputTextLength: device?.maxInputTextLength,
    ...(plugins && { listPlugins: plugins.list }),
    listDevices: async () => ({ devices: await listDevices(), activeDeviceId: currentSession()?.id ?? null }),
    capture, captureReference, setKeepAwake, view: views.call, sequence: sequences.call, testCase: testCases.call,
    videoOutput: output.call, library, ...selection, close,
  };
}

module.exports = { createMirrorApi };
