'use strict';

const { videoOutputSchemas, defaultVideoOutputPort } = require('../../contracts/video-output-contract.cjs');
const { visionError } = require('../../contracts/errors.cjs');
const { inspectAnnexB } = require('../../shared/avc.js');
const { createTcpOutput, host, maxClients } = require('./tcp-output.cjs');

const format = { transport: 'tcp', host, format: 'mpegts', codec: 'h264', audio: false };

function createVideoOutputService({ currentSession = () => null, onChanged }) {
  let source;
  let output;
  let closed = false;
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
      ...format, enabled, port, url: enabled ? output.url : null, clients: output?.count ?? 0,
      available: !!(source?.sps && source.pps), ready: !!output?.ready,
      width: screen?.width ?? 0, height: screen?.height ?? 0,
      stats: output?.stats() ?? { fps: 0, bitrateBps: 0, frames: 0, droppedFrames: 0 },
    };
  }

  function changed() {
    if (!closed) onChanged?.(status());
  }

  function stop() {
    const previous = output;
    output = undefined;
    previous?.close();
    changed();
  }

  function disconnect(attempt) {
    if (!source || (attempt !== undefined && source.attempt !== attempt)) return;
    source = undefined;
    stop();
  }

  function receive(session, packet) {
    if (!session.screen || session.closing || !(packet?.data instanceof Uint8Array) ||
        !Number.isSafeInteger(packet.pts) || packet.pts < 0) return;
    source ??= { session, screenId: session.screenId, attempt: session.attempt, deviceId: session.id };
    const { data, pts } = packet;
    const info = inspectAnnexB(data);
    const available = !!(source.sps && source.pps);
    // Only retain codec configuration while disabled. In particular, Buffer.slice
    // may reference the entire picture, so copy the parameter sets.
    if (info.sps) source.sps = Buffer.from(info.sps);
    if (info.pps) source.pps = Buffer.from(info.pps);
    if (!source.sps || !source.pps) return;
    if (!available) changed();
    if (!output?.enabled || !info.picture) return;
    const bytes = info.key && (!info.sps || !info.pps)
      ? Buffer.concat([source.sps, source.pps, data]) : data;
    output.push({ data: bytes, pts, key: info.key });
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
      else if (name === 'geometry' || name === 'rgba-frame') disconnect(payload.attempt);
    } catch (error) {
      console.error('Video output stopped:', error.message);
      disconnect();
    }
  }

  async function start(args, signal) {
    const session = currentSession();
    if (!session?.screen || session.closing) throw visionError('NO_ACTIVE_SESSION', '请先连接投屏');
    if (args.deviceId !== undefined && args.deviceId !== session.id) {
      throw visionError('SESSION_CHANGED', '投屏设备已变化，请重新确认');
    }
    if (!source?.sps || !source.pps) throw visionError('UNSUPPORTED_DEVICE', '当前会话尚未收到 H.264 视频');
    if (output) {
      if (!output.enabled) throw visionError('BUSY', '正在启动视频输出');
      if (args.port !== undefined && args.port !== output.port) {
        throw visionError('BUSY', '请先停止当前视频输出再更换端口');
      }
      return status();
    }
    const candidate = createTcpOutput({
      port: args.port ?? defaultVideoOutputPort,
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
      changed();
      return status();
    } catch (error) {
      if (output === candidate) stop();
      if (['SESSION_CHANGED', 'CANCELLED'].includes(error.code)) throw error;
      throw visionError('VIDEO_OUTPUT_BIND_FAILED', '视频输出端口已被占用或不可用');
    }
  }

  async function call(name, args = {}, { signal } = {}) {
    if (closed || signal?.aborted) throw visionError('CANCELLED', '视频输出已停止');
    if (!Object.hasOwn(videoOutputSchemas, name) || !videoOutputSchemas[name].safeParse(args).success) {
      throw visionError('INVALID_ARGUMENT', '视频输出参数无效');
    }
    if (source && !valid()) disconnect();
    switch (name) {
      case 'videoOutputList': return { outputs: [{ ...format, defaultPort: defaultVideoOutputPort, maxClients }] };
      case 'videoOutputStart': return start(args, signal);
      case 'videoOutputStop':
        if (output) stop();
        return status();
      case 'videoOutputStatus': return status();
      case 'videoOutputClients': return { clients: output?.clients() ?? [] };
      case 'videoOutputStats': return status().stats;
    }
  }

  function close() {
    closed = true;
    disconnect();
  }

  return { call, close, onDeviceEvent, disconnect };
}

module.exports = { createVideoOutputService };
