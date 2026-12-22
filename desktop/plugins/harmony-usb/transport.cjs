const { execFile } = require('node:child_process');
const net = require('node:net');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const HOST = '127.0.0.1';
const DEVICE_ENDPOINT = 'tcp:28711';
const HEADER_BYTES = 20;
const PACKET_HEADER_BYTES = 16;
const MAX_PACKET_BYTES = 16 * 1024 * 1024;
// HMT2 keeps HMT1 video records and interleaves 48 kHz stereo s16le PCM.
const AUDIO_FLAG = 4;
const MAX_AUDIO_BYTES = 65536;
const MAX_DIMENSION = 16384;
const HANDSHAKE_TIMEOUT_MS = 30_000;

async function runHdc(hdcPath, args) {
  try {
    const { stdout } = await exec(hdcPath, args, { timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true });
    return stdout.trim();
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('找不到 HDC，请检查 DevEco Studio 或 HDC_PATH。', { cause: error });
    }
    if (error.killed && error.signal === 'SIGTERM') {
      throw new Error('HDC 命令超时，请检查设备的 USB 连接。', { cause: error });
    }
    const detail = error.stderr?.trim() || error.stdout?.trim() || error.message;
    throw new Error(`HDC 命令失败：${detail.slice(-700)}`, { cause: error });
  }
}

async function listUsbDevices(hdcPath, run = runHdc) {
  const output = await run(hdcPath, ['list', 'targets', '-v']);
  if (/^\s*\[Fail\]/im.test(output)) throw new Error(output);
  const devices = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9][\w.-]{0,159})[ \t]+USB[ \t]+Connected(?:[ \t]|$)/i.exec(line.trim());
    if (match) {
      const id = match[1];
      devices.set(id, { id, label: id });
    }
  }
  return [...devices.values()];
}

async function reserveLocalPort() {
  const server = net.createServer();
  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, () => resolve(server.address().port));
  });
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

class FrameReader {
  #audio = false;
  #kind = 'stream';
  #buffer = Buffer.allocUnsafe(HEADER_BYTES);
  #filled = 0;
  #packet;

  constructor(onHeader, onPacket) {
    this.onHeader = onHeader;
    this.onPacket = onPacket;
  }

  feed(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      const count = Math.min(chunk.length - offset, this.#buffer.length - this.#filled);
      chunk.copy(this.#buffer, this.#filled, offset, offset + count);
      offset += count;
      this.#filled += count;
      if (this.#filled === this.#buffer.length) this.#readRecord();
    }
  }

  finish() {
    if (this.#kind === 'stream') {
      throw new Error('设备未返回投屏信息，请在设备端打开采集应用并启动投屏。');
    }
    if (this.#kind !== 'packetHeader' || this.#filled !== 0) {
      throw new Error('USB 视频流在一帧结束前断开。');
    }
  }

  #next(kind, bytes) {
    this.#kind = kind;
    this.#buffer = Buffer.allocUnsafe(bytes);
    this.#filled = 0;
  }

  #readRecord() {
    const data = this.#buffer;
    switch (this.#kind) {
      case 'stream': {
        const protocol = data.toString('latin1', 0, 4);
        this.#audio = protocol === 'HMT2';
        if (!this.#audio && protocol !== 'HMT1') {
          throw new Error('设备返回了无法识别的投屏协议。');
        }
        const [width, height, physicalWidth, physicalHeight] =
          [4, 8, 12, 16].map((offset) => data.readUInt32BE(offset));
        if ([width, height, physicalWidth, physicalHeight].some((size) => size === 0 || size > MAX_DIMENSION)) {
          throw new Error('设备返回了无效的屏幕尺寸。');
        }
        this.#next('packetHeader', PACKET_HEADER_BYTES);
        this.onHeader({ width, height, physicalWidth, physicalHeight, ...(this.#audio && { audio: true }) });
        break;
      }
      case 'packetHeader': {
        const length = data.readUInt32BE(0);
        const flags = data.readUInt32BE(4);
        const pts = data.readBigUInt64BE(8);
        if (length === 0 || length > MAX_PACKET_BYTES) throw new Error('设备返回了无效的视频帧长度。');
        const audio = this.#audio && flags === AUDIO_FLAG;
        if ((!audio && flags > 3) || pts > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error('设备返回了无效的视频帧标记或时间戳。');
        }
        if (audio && (length > MAX_AUDIO_BYTES || length % 4)) throw new Error('设备返回了无效的音频帧长度。');
        this.#packet = audio ? { audio: true, pts: Number(pts) }
          : { key: Boolean(flags & 1), config: Boolean(flags & 2), pts: Number(pts) };
        this.#next('packetData', length);
        break;
      }
      case 'packetData': {
        const packet = { data, ...this.#packet };
        this.#packet = null;
        this.#next('packetHeader', PACKET_HEADER_BYTES);
        this.onPacket(packet);
        break;
      }
    }
  }
}

function stoppedError() {
  return new Error('投屏已停止。');
}

class UsbVideoSession {
  #hdcPath;
  #deviceId;
  #onHeader;
  #onPacket;
  #onEnd;
  #run;
  #reservePort;
  #port;
  #forwardAttempted = false;
  #setup;
  #ending;
  #closed = false;
  #socket;

  constructor({ hdcPath, deviceId, onHeader, onPacket, onEnd },
              { run = runHdc, reservePort = reserveLocalPort } = {}) {
    this.#hdcPath = hdcPath;
    this.#deviceId = deviceId;
    this.#onHeader = onHeader;
    this.#onPacket = onPacket;
    this.#onEnd = onEnd;
    this.#run = run;
    this.#reservePort = reservePort;
  }

  async start() {
    if (this.#closed || this.#setup) throw new Error('请为新的投屏连接创建会话。');
    this.#setup = this.#createForward();
    try {
      await this.#setup;
      this.#checkOpen();
      await this.#readVideo();
    } catch (error) {
      await this.#finish(error);
      throw error;
    }
  }

  stop() {
    return this.#finish(null);
  }

  #checkOpen() {
    if (this.#closed) throw stoppedError();
  }

  get #localEndpoint() {
    return `tcp:${this.#port}`;
  }

  async #matchingForwards() {
    const output = await this.#run(this.#hdcPath, ['fport', 'ls']);
    if (/^\s*\[Fail\]/im.test(output)) throw new Error(output);
    return output.split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields[1] === this.#localEndpoint && fields[3] === '[Forward]');
  }

  #ownsForward(matches) {
    return matches.length === 1 && matches[0][0] === this.#deviceId && matches[0][2] === DEVICE_ENDPOINT;
  }

  async #createForward() {
    const devices = await listUsbDevices(this.#hdcPath, this.#run);
    if (!devices.some(({ id }) => id === this.#deviceId)) {
      throw new Error('所选设备已断开，请通过 USB 连接并授权调试。');
    }
    this.#checkOpen();
    this.#port = await this.#reservePort();
    if ((await this.#matchingForwards()).length) {
      throw new Error('本机转发端口已被占用，请重试。');
    }
    this.#checkOpen();
    this.#forwardAttempted = true;
    const receipt = await this.#run(this.#hdcPath, [
      '-t', this.#deviceId, 'fport', this.#localEndpoint, DEVICE_ENDPOINT,
    ]);
    if (/^\s*\[Fail\]/im.test(receipt)) {
      this.#forwardAttempted = false;
      throw new Error(`建立 USB 转发失败：${receipt.slice(-500)}`);
    }
    if (!/^\s*Forwardport result:\s*OK\.?\s*$/im.test(receipt) ||
        !this.#ownsForward(await this.#matchingForwards())) {
      throw new Error('HDC 未确认所选设备的 USB 视频转发。');
    }
  }

  #readVideo() {
    return new Promise((resolve, reject) => {
      let ready = false;
      const reader = new FrameReader((header) => {
        this.#onHeader(header);
        ready = true;
        clearTimeout(timeout);
        resolve();
      }, this.#onPacket);
      const socket = net.createConnection({ host: HOST, port: this.#port });
      this.#socket = socket;
      const timeout = setTimeout(() => {
        end(new Error('等待设备投屏超时，请检查是否已启动采集并同意系统录屏授权。'));
      }, HANDSHAKE_TIMEOUT_MS);
      const end = (error) => {
        clearTimeout(timeout);
        if (!ready) reject(error ?? stoppedError());
        this.#finish(error).catch((failure) => console.error(failure));
      };

      socket.setNoDelay(true);
      socket.on('data', (chunk) => {
        if (this.#closed) return;
        try {
          reader.feed(chunk);
        } catch (error) {
          end(error);
        }
      });
      socket.once('error', (error) => {
        end(new Error(`USB 视频连接失败：${error.message}`, { cause: error }));
      });
      socket.once('close', () => {
        if (this.#closed) {
          clearTimeout(timeout);
          if (!ready) reject(stoppedError());
          return;
        }
        try {
          reader.finish();
          end(null);
        } catch (error) {
          end(error);
        }
      });
    });
  }

  #finish(error) {
    if (!this.#ending) {
      this.#closed = true;
      this.#socket?.destroy();
      this.#ending = this.#cleanUp(error);
    }
    return this.#ending;
  }

  async #cleanUp(error) {
    try {
      await this.#setup;
    } catch {
      // The caller of start receives the setup error. Check whether a forward was created anyway.
    }

    try {
      if (this.#forwardAttempted && this.#ownsForward(await this.#matchingForwards())) {
        const receipt = await this.#run(this.#hdcPath, [
          '-t', this.#deviceId, 'fport', 'rm', this.#localEndpoint, DEVICE_ENDPOINT,
        ]);
        if (!receipt.includes('Remove forward ruler success') &&
            this.#ownsForward(await this.#matchingForwards())) {
          throw new Error('HDC 未能移除本次投屏的 USB 转发。');
        }
      }
    } catch (cleanupError) {
      error = error ? new Error(`${error.message}\n${cleanupError.message}`, { cause: error }) : cleanupError;
    }
    this.#onEnd?.(error);
  }
}

module.exports = { listUsbDevices, UsbVideoSession, runHdc };
