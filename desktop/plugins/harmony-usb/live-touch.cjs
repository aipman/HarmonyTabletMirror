'use strict';

const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { windowsSystemTool } = require('./host-tools.cjs');

const exec = promisify(execFile);
const host = '127.0.0.1';
const controlPort = 8012;
const tcpEndpoint = `tcp:${controlPort}`;
const abstractSocket = 'uitest_socket';
const abstractEndpoint = `localabstract:${abstractSocket}`;
const testMode = 'persist.ace.testmode.enabled';
const prefix = Buffer.from('_uitestkit_rpc_message_head_');
const suffix = Buffer.from('_uitestkit_rpc_message_tail_');
const metadataSize = prefix.length + 8;
const maximumReply = 64 * 1024;
const operations = { down: 'touchDown', move: 'touchMove', up: 'touchUp' };

async function runHdc(hdcPath, args) {
  const { stdout, stderr } = await exec(hdcPath, args, { timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true });
  const output = [stdout, stderr].filter(Boolean).join('\n').trim();
  if (/\[(?:fail|error)\]|permission denied/i.test(output)) throw new Error(output.slice(-500));
  return output;
}

async function reserveLocalPort() {
  const server = net.createServer().listen(0, host);
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function hasLoopbackClient(port) {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await exec(windowsSystemTool('netstat.exe'), ['-n', '-p', 'tcp'], {
        timeout: 3000, maxBuffer: 1024 * 1024, windowsHide: true,
      });
      return stdout.split(/\r?\n/).some(line => {
        const [protocol, local, , state] = line.trim().split(/\s+/);
        return protocol === 'TCP' && local?.endsWith(`:${port}`) && state !== 'TIME_WAIT';
      });
    } catch (error) {
      throw new Error('无法确认已有触控转发是否空闲', { cause: error });
    }
  }
  try {
    const { stdout } = await exec('/usr/sbin/lsof', [
      '-nP', `-iTCP:${port}`, '-sTCP:ESTABLISHED',
    ], { timeout: 2000, maxBuffer: 64 * 1024 });
    return Boolean(stdout.trim());
  } catch (error) {
    if (error.code === 1 && !error.stdout?.trim() && !error.stderr?.trim()) return false;
    throw new Error('无法确认已有触控转发是否空闲');
  }
}

function encode(method, params) {
  let id;
  do {
    id = randomBytes(4);
  } while (id.includes(0));
  const payload = Buffer.from(JSON.stringify({ module: 'com.ohos.devicetest.hypiumApiHelper', method, params }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  return { id: id.readUInt32BE(), data: Buffer.concat([prefix, id, length, payload, suffix]) };
}

class UiTestRpc {
  #buffer = Buffer.alloc(0);
  #pending;
  #socket;

  constructor(socket, onDisconnect) {
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.on('data', block => {
      try {
        this.#feed(block);
      } catch (error) {
        this.#complete(error);
        socket.destroy();
      }
    });
    socket.on('error', error => this.#complete(error));
    socket.once('close', () => {
      const error = new Error('实时触控连接已关闭');
      this.#complete(error);
      onDisconnect(error);
    });
  }

  get closed() { return this.#socket.destroyed; }

  close() { this.#socket.destroy(); }

  call(method, params, timeout = 1500) {
    if (this.closed || this.#pending) return Promise.reject(new Error('实时触控服务未就绪'));
    const { id, data } = encode(method, params);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#socket.destroy(new Error('设备未及时响应实时触控')), timeout);
      this.#pending = { id, timer, resolve, reject };
      this.#socket.write(data, error => {
        if (error && this.#pending?.id === id) this.#socket.destroy(error);
      });
    });
  }

  #complete(error) {
    const request = this.#pending;
    if (!request) return;
    this.#pending = undefined;
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve();
  }

  #feed(block) {
    this.#buffer = Buffer.concat([this.#buffer, block]);
    while (this.#buffer.length >= metadataSize) {
      const data = this.#buffer;
      if (!data.subarray(0, prefix.length).equals(prefix)) throw new Error('实时触控收到无效的帧头');
      const id = data.readUInt32BE(prefix.length);
      const length = data.readUInt32BE(prefix.length + 4);
      if (length > maximumReply) throw new Error('实时触控响应超过大小限制');
      const end = metadataSize + length;
      const size = end + suffix.length;
      if (data.length < size) return;
      if (!data.subarray(end, size).equals(suffix)) throw new Error('实时触控收到无效的帧尾');
      this.#buffer = data.subarray(size);
      if (id !== this.#pending?.id) continue;
      const reply = JSON.parse(data.toString('utf8', metadataSize, end));
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw new Error('实时触控响应格式无效');
      const exception = reply.exception;
      this.#complete(exception && Object.keys(exception).length
        ? new Error(exception.message || '设备拒绝触控操作') : null);
    }
  }
}

async function openRpc(port, onDisconnect) {
  const socket = net.createConnection({ host, port });
  const rpc = new UiTestRpc(socket, onDisconnect);
  const signal = AbortSignal.timeout(3000);
  try {
    await once(socket, 'connect', { signal });
    return rpc;
  } catch (error) {
    rpc.close();
    throw error;
  }
}

function daemonKind(cmdline) {
  const [program, start, mode, ...extra] = cmdline.split(/[\0\s]+/).filter(Boolean);
  if ((program !== 'uitest' && program !== '/system/bin/uitest') || start !== 'start-daemon' || mode !== 'singleness') {
    return null;
  }
  if (!extra.length) return 'control';
  const portFlag = extra.indexOf('-p');
  if (extra[0] === '--extension-name' && extra[1] === 'libscreen_casting.z.so' &&
      extra.lastIndexOf('--extension-name') === 0 && portFlag !== -1 && extra.lastIndexOf('-p') === portFlag) {
    const port = Number(extra[portFlag + 1]);
    if (Number.isInteger(port) && port > 0 && port <= 65535 && `tcp:${port}` !== tcpEndpoint) return 'video';
  }
  return null;
}

function taskStartTime(stat) {
  const end = stat.lastIndexOf(')');
  const time = stat.slice(end + 1).trim().split(/\s+/)[19];
  return end >= 0 && /^\d+$/.test(time) ? time : null;
}

class LiveTouchSession {
  #hdcPath;
  #deviceId;
  #studio;
  #resourcesPath;
  #ensureAgent;
  #run;
  #delay;
  #reservePort;
  #hasLocalClient;
  #onDisconnect;
  #ready = false;
  #setup;
  #ending;
  #closed = false;
  #rpc;
  #port;
  #endpoint;
  #forwardAttempted = false;
  #ownedProcess;
  #gesture;
  #lastTouch;

  constructor({ hdcPath, deviceId, studio, resourcesPath, onDisconnect = () => {} }, {
    run = runHdc, reservePort = reserveLocalPort, delay: pause = delay, hasLocalClient = hasLoopbackClient,
    ensureAgent = options => require('./touch-agent.cjs').ensureTouchAgent(options),
  } = {}) {
    if (!/^[a-zA-Z0-9][\w.-]{0,159}$/.test(deviceId)) throw new Error('USB 设备标识无效');
    this.#hdcPath = hdcPath;
    this.#deviceId = deviceId;
    this.#studio = studio;
    this.#resourcesPath = resourcesPath;
    this.#ensureAgent = ensureAgent;
    this.#run = run;
    this.#reservePort = reservePort;
    this.#hasLocalClient = hasLocalClient;
    this.#onDisconnect = onDisconnect;
    this.#delay = pause;
  }

  async start(confirmedDaemon) {
    if (this.#setup || this.#closed) throw new Error('请为实时触控创建新会话');
    this.#setup = this.#connect(confirmedDaemon);
    try {
      await this.#setup;
    } catch (error) {
      try { await this.stop(); }
      catch (cleanupError) { throw new Error(error.message + ' · ' + cleanupError.message, { cause: error }); }
      throw error;
    }
  }

  async send(phase, x, y) {
    if (!Object.hasOwn(operations, phase) ||
        ![x, y].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 16384)) {
      throw new Error('实时触控坐标或事件无效');
    }
    this.#checkOpen();
    if (!this.#rpc || this.#rpc.closed) throw new Error('实时触控连接已关闭');
    if (this.#gesture) throw new Error('正在发送实时触控事件');
    if ((phase === 'down') === !!this.#lastTouch) throw new Error('实时触控事件顺序无效');
    this.#lastTouch = { x, y };
    this.#gesture = this.#rpc.call('Gestures', { api: operations[phase], args: this.#lastTouch });
    try {
      await this.#gesture;
      if (phase === 'up') this.#lastTouch = undefined;
    } finally {
      this.#gesture = undefined;
    }
  }

  stop() {
    if (this.#ending) return this.#ending;
    this.#closed = true;
    this.#ending = this.#cleanUp();
    return this.#ending;
  }

  #checkOpen() {
    if (this.#closed) throw new Error('实时触控已停止');
  }

  #hdc(args) {
    return this.#run(this.#hdcPath, ['-t', this.#deviceId, ...args]);
  }

  #shell(...args) {
    return this.#hdc(['shell', ...args]);
  }

  async #pids() {
    const output = await this.#shell('pidof', 'uitest');
    return [...new Set(output.split(/\s+/).filter(value => /^[1-9]\d{0,8}$/.test(value) && value !== '1'))];
  }

  async #daemonKind(pid) {
    // Some HDC builds truncate shell output at the first NUL in /proc/<pid>/cmdline.
    const bytes = (await this.#shell('od', '-An', '-v', '-t', 'x1', `/proc/${pid}/cmdline`)).replace(/\s+/g, '');
    if (!/^(?:[0-9a-f]{2})+$/i.test(bytes)) return null;
    return daemonKind(Buffer.from(bytes, 'hex').toString('utf8'));
  }

  async #processIdentity(pid) {
    if (await this.#daemonKind(pid) !== 'control') return null;
    return taskStartTime(await this.#shell('cat', `/proc/${pid}/stat`));
  }

  async #startDaemon(confirmedDaemon) {
    const existing = await this.#pids();
    let existingControl;
    for (const pid of existing) {
      const kind = await this.#daemonKind(pid);
      if (kind !== 'video') {
        if (kind !== 'control' || existingControl) {
          throw new Error('设备已有 UiTest 服务，请关闭同一设备的其他设备控制工具或测试任务后重连');
        }
        existingControl = pid;
      }
    }
    if (confirmedDaemon) {
      // The dialog may have stayed open while another client took over or the PID was recycled.
      if (!existingControl || existingControl !== confirmedDaemon.pid ||
          await this.#listenerState() !== 'stalled' ||
          !confirmedDaemon.start || await this.#restartableIdentity(existingControl) !== confirmedDaemon.start) {
        throw new Error('触控服务状态已变化，请重试');
      }
      this.#checkOpen();
      await this.#shell('kill', '-9', existingControl);
      for (let attempt = 0; (await this.#pids()).includes(existingControl); attempt++) {
        if (attempt === 14) throw new Error('触控服务状态已变化，请重试');
        await this.#delay(100);
      }
      return this.#startDaemon();
    }
    if (existingControl) return existingControl;
    this.#checkOpen();
    const mode = await this.#shell('param', 'get', testMode);
    if (mode !== '1') {
      const enabled = await this.#shell('param', 'set', testMode, '1');
      if (enabled !== `Set parameter ${testMode} 1 success` && (await this.#shell('param', 'get', testMode)) !== '1') {
        throw new Error('设备未允许启用 UiTest 模式，请检查 USB 调试授权');
      }
    }
    this.#checkOpen();
    await this.#shell('uitest', 'start-daemon', 'singleness');
    for (let attempt = 0; attempt < 15; attempt++) {
      const candidates = (await this.#pids()).filter(pid => !existing.includes(pid));
      if (candidates.length > 1) break;
      if (candidates.length === 1) {
        const start = await this.#processIdentity(candidates[0]);
        if (start) {
          this.#ownedProcess = { pid: candidates[0], start };
          return;
        }
        break;
      }
      await this.#delay(100);
    }
    throw new Error('无法确认本次启动的 UiTest 服务，请关闭其他测试会话后重试');
  }

  get #localEndpoint() { return `tcp:${this.#port}`; }

  async #restartableIdentity(pid) {
    if ((await this.#forwardRules()).some(rule => this.#conflictsWithForward(rule))) return null;
    return this.#processIdentity(pid);
  }

  async #listenerState() {
    const connections = await this.#shell('netstat', '-an');
    const tcpStates = [];
    const abstractLines = [];
    for (const line of connections.split(/\r?\n/)) {
      const fields = line.trim().split(/\s+/);
      if (/^tcp[46]?$/.test(fields[0]) && fields[3]?.endsWith(`:${controlPort}`)) {
        tcpStates.push(fields[5]);
      }
      if (fields[0] === 'unix' && fields.at(-1) === `@${abstractSocket}`) {
        abstractLines.push(fields);
      }
    }
    // CLOSE_WAIT means the peer has gone, but UiTest can still be stuck with
    // unread RPCs. Treating the listener as idle just queues another handshake.
    if (!abstractLines.length && tcpStates.includes('LISTEN') && tcpStates.includes('CLOSE_WAIT') &&
        tcpStates.every(state => ['LISTEN', 'TIME_WAIT', 'CLOSE_WAIT'].includes(state))) return 'stalled';
    if (tcpStates.some(state => state !== 'LISTEN' && state !== 'TIME_WAIT') ||
        abstractLines.some(fields => !fields.includes('LISTENING'))) {
      throw new Error('实时触控端口已被其他客户端占用，请关闭后重连');
    }
    if (abstractLines.length) return abstractEndpoint;
    if (tcpStates.includes('LISTEN')) return tcpEndpoint;
  }

  async #findIdleListener(existingControl) {
    for (let attempt = 0; attempt < 15; attempt++) {
      this.#checkOpen();
      const state = await this.#listenerState();
      if (state === 'stalled') {
        const start = existingControl && await this.#restartableIdentity(existingControl);
        if (!start) throw new Error('实时触控端口已被其他客户端占用，请关闭后重连');
        const error = new Error('实时触控服务未释放断开的连接，请恢复触控');
        error.stalledDaemon = { pid: existingControl, start };
        throw error;
      }
      if (state) return state;
      await this.#delay(100);
    }
    throw new Error('UiTest 未开放实时触控端口，请检查设备测试服务后重试');
  }

  #conflictsWithForward([device, local, remote]) {
    return local === this.#localEndpoint ||
      (device === this.#deviceId && (remote === tcpEndpoint || remote === abstractEndpoint));
  }

  async #forwardRules() {
    const rules = await this.#run(this.#hdcPath, ['fport', 'ls']);
    return rules.split(/\r?\n/).map(line => line.trim().split(/\s+/))
      .filter(([, , , direction]) => direction === '[Forward]');
  }

  async #localForwards() {
    return (await this.#forwardRules()).filter(([, local]) => local === this.#localEndpoint);
  }

  #ownsForward(matches) {
    return matches.length === 1 && matches[0][0] === this.#deviceId && matches[0][2] === this.#endpoint;
  }

  async #reuseForward(rules) {
    const [[device, local, remote]] = rules;
    const port = Number(/^tcp:(\d+)$/.exec(local)?.[1]);
    if (rules.length !== 1 || device !== this.#deviceId || remote !== this.#endpoint ||
        !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('实时触控端口已被其他客户端占用，请关闭后重连');
    }
    this.#port = port;
    // A leftover rule can listen locally even after the app that created it has exited.
    // Reuse only an exact, idle rule and leave it in place when this session closes.
    if (!this.#ownsForward(await this.#localForwards()) ||
        await this.#findIdleListener() !== this.#endpoint || await this.#hasLocalClient(port)) {
      throw new Error('实时触控端口已被其他客户端占用，请关闭后重连');
    }
  }

  async #createForward() {
    this.#port = await this.#reservePort();
    const forwards = await this.#forwardRules();
    if (forwards.some(rule => this.#conflictsWithForward(rule))) {
      throw new Error('实时触控端口被其他客户端占用，请关闭后重连');
    }
    this.#checkOpen();
    this.#forwardAttempted = true;
    const receipt = await this.#hdc(['fport', this.#localEndpoint, this.#endpoint]);
    const current = await this.#forwardRules();
    if (!/^Forwardport result:\s*OK\.?$/im.test(receipt) ||
        !this.#ownsForward(current.filter(([, local]) => local === this.#localEndpoint))) {
      throw new Error('HDC 未确认实时触控 USB 转发');
    }
    if (current.some(rule => rule[1] !== this.#localEndpoint && this.#conflictsWithForward(rule))) {
      throw new Error('实时触控端口被其他客户端占用，请关闭后重连');
    }
    this.#checkOpen();
  }

  async #connect(confirmedDaemon) {
    await this.#ensureAgent({
      hdcPath: this.#hdcPath, deviceId: this.#deviceId, studio: this.#studio, resourcesPath: this.#resourcesPath, run: this.#run,
    });
    this.#checkOpen();
    const existingControl = await this.#startDaemon(confirmedDaemon);
    this.#endpoint = await this.#findIdleListener(existingControl);
    this.#checkOpen();
    const existing = (await this.#forwardRules()).filter(rule => this.#conflictsWithForward(rule));
    if (existing.length) {
      await this.#reuseForward(existing);
    } else {
      await this.#createForward();
    }
    this.#checkOpen();
    this.#rpc = await openRpc(this.#port, error => {
      if (this.#ready && !this.#closed) this.#onDisconnect(error);
    });
    this.#checkOpen();
    await this.#rpc.call('callHypiumApi', { api: 'Driver.create', args: [], this: null, message_type: 'hypium' }, 3000);
    this.#checkOpen();
    this.#ready = true;
  }

  async #cleanUp() {
    await this.#setup?.catch(() => {});
    await this.#gesture?.catch(() => {});
    if (this.#lastTouch && this.#rpc && !this.#rpc.closed) {
      await this.#rpc.call('Gestures', { api: 'touchUp', args: this.#lastTouch }, 700).catch(() => {});
    }
    this.#rpc?.close();

    const errors = [];
    try {
      if (this.#forwardAttempted && this.#ownsForward(await this.#localForwards())) {
        await this.#hdc(['fport', 'rm', this.#localEndpoint, this.#endpoint]);
        if (this.#ownsForward(await this.#localForwards())) throw new Error('该 USB 转发仍在使用');
      }
    } catch (error) {
      errors.push('无法清理实时触控 USB 转发：' + error.message);
    }

    try {
      if (this.#ownedProcess) {
        const { pid, start } = this.#ownedProcess;
        if ((await this.#pids()).includes(pid) && (await this.#processIdentity(pid)) === start) {
          // The tablet rejects SIGTERM for UiTest from the debug shell. Release the finger and close RPC first.
          await this.#shell('kill', '-9', pid);
        }
      }
    } catch (error) {
      errors.push('无法关闭本次启动的 UiTest 服务：' + error.message);
    }
    if (errors.length) throw new Error(errors.join(' · '));
  }
}

module.exports = { LiveTouchSession };
