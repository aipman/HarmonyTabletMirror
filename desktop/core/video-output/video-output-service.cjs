'use strict';

const { videoOutputSchemas, defaultVideoOutputPort, defaultObsPort } = require('../../contracts/video-output-contract.cjs');
const { visionError } = require('../../contracts/errors.cjs');
const { inspectAnnexB } = require('../../shared/avc.js');
const { createAudioWaveform } = require('../../shared/audio-waveform.js');
const { createTcpOutput, host, maxClients } = require('./tcp-output.cjs');
const { setupObs } = require('./obs-bridge.cjs');

const format = { transport: 'tcp', host, format: 'mpegts', codec: 'h264', audio: false };
const audioFormat = { ...format, audio: true, audioCodec: 's302m', sampleRate: 48000, channels: 2 };

function createVideoOutputService({ currentSession = () => null, onChanged, replayPreview, openObs }) {
  let source;
  let output;
  let closed = false;
  let pureMode = false;
  let monitorVolume = 100;
  let monitorMuted = false;
  let resumeTimer;
  let linking;
  const shutdown = new AbortController();
  let port = defaultVideoOutputPort;

  function valid() {
    return !!source && currentSession() === source.session && !source.session.closing &&
      source.attempt === source.session.attempt && source.deviceId === source.session.id &&
      source.screenId === source.session.screenId && !!source.session.screen;
  }

  function status() {
    const enabled = !!output?.enabled;
    const screen = source?.session.screen;
    return {
      ...(enabled && output.audio ? audioFormat : format), enabled, pureMode, port,
      url: enabled ? output.url : null, clients: output?.count ?? 0,
      audioAvailable: screen?.audio === true, audioReceived: !!source?.audioReceived, monitorVolume, monitorMuted,
      available: !!(source?.sps && source.pps), ready: !!output?.ready,
      width: screen?.width ?? 0, height: screen?.height ?? 0,
      stats: output?.stats() ?? { fps: 0, bitrateBps: 0, frames: 0, droppedFrames: 0 },
    };
  }

  function changed() {
    if (!closed) onChanged?.(status());
  }

  // Usually the preview can resume at the next live IDR. If the encoder has
  // gone idle, let the decoder rebuild its references once, without replaying
  // this history to TCP clients or displaying intermediate pictures.
  function resumeIfIdle() {
    if (closed || pureMode || !valid() || !replayPreview) return;
    if (performance.now() - source.lastFrameAt < 180) {
      resumeTimer = setTimeout(resumeIfIdle, 180);
      return;
    }
    const { attempt, group } = source;
    for (let i = 0; i < group.length; i++) {
      replayPreview({ attempt, packet: group[i], replay: i < group.length - 1 });
    }
  }

  function updateMode(next) {
    const resume = pureMode && !next;
    pureMode = next;
    if (pureMode && source) source.waveform = undefined;
    clearTimeout(resumeTimer);
    changed();
    if (resume && !closed && valid() && replayPreview) {
      // Configuration may have changed while the local decoder was closed.
      replayPreview({ attempt: source.attempt, packet: {
        data: Buffer.concat([source.sps, source.pps]), pts: 0, config: true,
      } });
      resumeIfIdle();
    }
  }

  function setPureMode(next) {
    if (!output?.enabled) throw visionError('NOT_RUNNING', '视频输出尚未开启');
    if (next !== pureMode) updateMode(next);
    return status();
  }

  function setMonitor({ volume, muted }) {
    monitorVolume = volume ?? monitorVolume;
    monitorMuted = muted ?? monitorMuted;
    changed();
    return status();
  }

  function stop() {
    linking?.abort(visionError('CANCELLED', '视频输出已停止'));
    const previous = output;
    output = undefined;
    previous?.close();
    updateMode(false);
  }

  function disconnect(attempt) {
    if (!source || (attempt !== undefined && source.attempt !== attempt)) return;
    source = undefined;
    stop();
  }

  function receive(session, packet) {
    if (!session.screen || session.closing || !(packet?.data instanceof Uint8Array) ||
        !Number.isSafeInteger(packet.pts) || packet.pts < 0) return;
    source ??= { session, screenId: session.screenId, attempt: session.attempt, deviceId: session.id,
      group: [], groupBytes: 0, lastFrameAt: 0 };
    const { data, pts } = packet;
    const info = inspectAnnexB(data);
    const available = !!(source.sps && source.pps);
    // Buffer.slice may reference the entire picture, so copy the parameter sets.
    if (info.sps) source.sps = Buffer.from(info.sps);
    if (info.pps) source.pps = Buffer.from(info.pps);
    if (!source.sps || !source.pps) return;
    if (!available) changed();
    if (!info.picture) return;
    const bytes = info.key && (!info.sps || !info.pps)
      ? Buffer.concat([source.sps, source.pps, data]) : data;
    const frame = { data: bytes, pts, key: info.key };
    if (replayPreview) {
      source.lastFrameAt = performance.now();
      if (info.key) {
        clearTimeout(resumeTimer);
        source.group = [];
        source.groupBytes = 0;
      }
      // Keep only encoded packet references for local preview recovery. This
      // cache never goes to a new output or a different session.
      if (info.key || source.group.length) {
        source.groupBytes += bytes.length;
        if (source.groupBytes > 4 * 1024 * 1024 || source.group.length >= 120) source.group = [];
        else source.group.push(frame);
      }
    }
    if (output?.enabled) output.push(frame);
  }

  function receiveAudio(session, packet) {
    if (!source || source.session !== session || session.screen?.audio !== true ||
        !(packet?.data instanceof Uint8Array) || !packet.data.length || packet.data.length > 65536 ||
        packet.data.length % 4 || !Number.isSafeInteger(packet.pts) || packet.pts < 0) return;
    if (!source.audioReceived) {
      source.audioReceived = true;
      changed();
    }
    if (!pureMode) {
      source.waveform ??= createAudioWaveform();
      source.waveform.push(packet);
    }
    if (output?.enabled && output.audio) output.pushAudio(packet);
  }

  function onDeviceEvent(name, payload) {
    if (closed) return;
    // No failure in a secondary sink may propagate into the device reader.
    try {
      if (source && !valid()) disconnect();
      if (name === 'ended') return disconnect(payload.attempt);
      const session = currentSession();
      if (!session || session.attempt !== payload?.attempt) return;
      if (name === 'video') receive(session, payload.packet);
      else if (name === 'audio') receiveAudio(session, payload.packet);
      else if (name === 'geometry' || name === 'rgba-frame') disconnect(payload.attempt);
    } catch (error) {
      console.error('Video output stopped:', error.message);
      disconnect();
    }
  }

  function checkAudio(requested) {
    if (requested && source?.session.screen?.audio !== true) {
      throw visionError('UNSUPPORTED_DEVICE', '请先在设备上开启「采集设备内部声音」并重新投屏');
    }
    if (output && requested !== undefined && requested !== output.audio) {
      throw visionError('BUSY', '请先停止视频输出再更改音轨');
    }
  }

  async function start(args, signal) {
    const session = currentSession();
    if (!session?.screen || session.closing) throw visionError('NO_ACTIVE_SESSION', '请先连接投屏');
    if (args.deviceId !== undefined && args.deviceId !== session.id) {
      throw visionError('SESSION_CHANGED', '投屏设备已变化，请重新确认');
    }
    if (!source?.sps || !source.pps) throw visionError('UNSUPPORTED_DEVICE', '当前会话尚未收到 H.264 视频');
    checkAudio(args.includeAudio);
    if (output) {
      if (!output.enabled) throw visionError('BUSY', '正在启动视频输出');
      if (args.port !== undefined && args.port !== output.port) {
        throw visionError('BUSY', '请先停止当前视频输出再更换端口');
      }
      return setPureMode(args.pureMode ?? pureMode);
    }
    const candidate = createTcpOutput({
      port: args.port ?? defaultVideoOutputPort,
      audio: args.includeAudio === true,
      isCurrent: () => output === candidate && valid(),
      onChanged: changed,
      onFailure() { if (output === candidate) stop(); },
    });
    output = candidate;
    try {
      const started = await candidate.listen();
      if (signal?.aborted || output !== candidate) throw visionError('CANCELLED', '视频输出已停止');
      if (!started || !valid()) throw visionError('SESSION_CHANGED', '投屏设备已变化，请重新确认');
      port = candidate.port;
      updateMode(args.pureMode ?? false);
      return status();
    } catch (error) {
      if (output === candidate) stop();
      if (['SESSION_CHANGED', 'CANCELLED'].includes(error.code)) throw error;
      throw visionError('VIDEO_OUTPUT_BIND_FAILED', '视频输出端口已被占用或不可用');
    }
  }

  async function obs(attach, args, password, signal) {
    const obsPort = args.obsPort ?? defaultObsPort;
    const targetPort = args.port ?? output?.port ?? defaultVideoOutputPort;
    if (obsPort === targetPort) throw visionError('INVALID_ARGUMENT', '视频输出参数无效');
    const url = `tcp://${host}:${targetPort}`;
    const signals = [shutdown.signal, AbortSignal.timeout(15_000)];
    if (signal) signals.push(signal);
    if (!attach) return setupObs({ obsPort, url, password, signal: AbortSignal.any(signals), open: openObs });

    if (linking || (output && !output.enabled)) throw visionError('BUSY', '正在启动视频输出');
    if (!valid()) throw visionError('NO_ACTIVE_SESSION', '请先连接投屏');
    checkAudio(args.includeAudio);
    const original = output;
    const selected = source;
    linking = new AbortController();
    signals.push(linking.signal);
    const pending = AbortSignal.any(signals);
    let started;
    let success = false;
    try {
      const result = await setupObs({
        obsPort, password, url, audio: args.includeAudio ?? output?.audio, attach, open: openObs, signal: pending,
        async beforeAttach() {
          pending.throwIfAborted();
          if (source !== selected || !valid() || output !== original) {
            throw visionError('SESSION_CHANGED', '投屏设备已变化，请重新确认');
          }
          await start({ port: targetPort, deviceId: args.deviceId, includeAudio: args.includeAudio }, pending);
          if (!original) started = output;
        },
      });
      pending.throwIfAborted();
      if (result.state === 'connected') {
        if (args.pureMode !== undefined) setPureMode(args.pureMode);
        success = true;
      }
      return result;
    } finally {
      linking = undefined;
      if (!success && started && output === started) stop();
    }
  }

  async function call(name, args = {}, { signal, obsPassword } = {}) {
    if (closed || signal?.aborted) throw visionError('CANCELLED', '视频输出已停止');
    if (!Object.hasOwn(videoOutputSchemas, name) || !videoOutputSchemas[name].safeParse(args).success) {
      throw visionError('INVALID_ARGUMENT', '视频输出参数无效');
    }
    if (source && !valid()) disconnect();
    switch (name) {
      case 'videoOutputList': return { outputs: [format, audioFormat].map(item => ({ ...item, defaultPort: defaultVideoOutputPort, maxClients })) };
      case 'videoOutputStart':
        if (linking) throw visionError('BUSY', '正在启动视频输出');
        return start(args, signal);
      case 'videoOutputObsDetect': return obs(false, args, obsPassword, signal);
      case 'videoOutputObsConnect': return obs(true, args, obsPassword, signal);
      case 'videoOutputSetPureMode': return setPureMode(args.pureMode);
      case 'videoOutputSetMonitor': return setMonitor(args);
      case 'videoOutputStop':
        if (output || linking) stop();
        return status();
      case 'videoOutputStatus': return status();
      case 'videoOutputAudioWaveform': {
        if (pureMode) throw visionError('PREVIEW_PAUSED', '纯净模式已暂停预览，请先恢复预览再采集画面');
        if (!source?.waveform) throw visionError('AUDIO_UNAVAILABLE', '请先在设备上打开『采集设备内部声音』并等待音频数据');
        return source.waveform.read(args.columns);
      }
      case 'videoOutputClients': return { clients: output?.clients() ?? [] };
      case 'videoOutputStats': return status().stats;
    }
  }

  function close() {
    closed = true;
    shutdown.abort(visionError('CANCELLED', '视频输出已停止'));
    disconnect();
  }

  return { call, close, onDeviceEvent, disconnect };
}

module.exports = { createVideoOutputService };
