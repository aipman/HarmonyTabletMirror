const assert = require('node:assert/strict');
const { execPath } = require('node:process');
const { EventEmitter, once } = require('node:events');
const net = require('node:net');
const test = require('node:test');
const { listUsbDevices, UsbVideoSession } = require('../../../desktop/plugins/harmony-usb/transport.cjs');

const DEVICE = '4ZC0225609001445';
const DEVICE_LIST = [
  `${DEVICE}\t\tUSB\tConnected\tlocalhost\thdc`,
  '10.0.0.2:8710\tTCP\tConnected\tlocalhost\thdc',
  'another-usb\tUSB\tOffline\tlocalhost\thdc',
].join('\r\n');

function handshake() {
  const data = Buffer.alloc(20);
  data.write('HMT1');
  [1080, 720, 2880, 1920].forEach((size, i) => data.writeUInt32BE(size, 4 + i * 4));
  return data;
}

function packet(payload, flags, pts) {
  const data = Buffer.alloc(16);
  data.writeUInt32BE(payload.length);
  data.writeUInt32BE(flags, 4);
  data.writeBigUInt64BE(BigInt(pts), 8);
  return Buffer.concat([data, payload]);
}

async function setup(t, serve, settings = {}) {
  const server = net.createServer(serve);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const local = `tcp:${port}`;
  const remote = 'tcp:28711';
  const ownedRule = `${DEVICE}    ${local} ${remote}    [Forward]`;
  const foreignRule = `OTHER    ${local} tcp:9999    [Forward]`;
  const commands = [];
  let rule = settings.foreign ? foreignRule : null;
  const events = new EventEmitter();
  const frames = [];
  const headers = [];
  const ends = [];
  const session = new UsbVideoSession({
    hdcPath: execPath,
    deviceId: settings.deviceId ?? DEVICE,
    onHeader: (header) => headers.push(header),
    onPacket: (frame) => frames.push(frame),
    onEnd: (error) => {
      ends.push(error);
      events.emit('finished', error);
    },
  }, {
    reservePort: async () => port,
    run: async (file, args) => {
      assert.equal(file, execPath);
      commands.push(args);
      if (args.join(' ') === 'list targets -v') return DEVICE_LIST;
      if (args.join(' ') === 'fport ls') return rule || '[Empty]';
      if (args.join(' ') === `-t ${DEVICE} fport ${local} ${remote}`) {
        rule = ownedRule;
        await settings.waitDuringAdd;
        if (settings.uncertain) throw new Error('hdc 命令超时');
        return 'Forwardport result:OK';
      }
      assert.deepEqual(args, ['-t', DEVICE, 'fport', 'rm', local, remote]);
      assert.equal(rule, ownedRule);
      rule = null;
      return `Remove forward ruler success, ruler:${local} ${remote}`;
    },
  });
  t.after(async () => {
    await session.stop();
    await new Promise((resolve) => server.close(resolve));
  });
  return { commands, frames, headers, ends, session, ended: once(events, 'finished') };
}

test('only lists connected USB devices', async () => {
  const devices = await listUsbDevices(execPath, async (file, args) => {
    assert.equal(file, execPath);
    assert.deepEqual(args, ['list', 'targets', '-v']);
    return DEVICE_LIST;
  });
  assert.deepEqual(devices, [{ id: DEVICE, label: DEVICE }]);
});

test('reassembles fragmented video and removes only the exact forward rule on EOF', async (t) => {
  const config = Buffer.from([0, 0, 0, 1, 0x67, 0x01]);
  const key = Buffer.from([0, 0, 0, 1, 0x65, 0x01]);
  const stream = Buffer.concat([handshake(), packet(config, 2, 0), packet(key, 1, 33000)]);
  const { commands, frames, headers, ends, session, ended } = await setup(t, (socket) => {
    socket.setNoDelay(true);
    socket.write(stream.subarray(0, 3), () => {
      setImmediate(() => socket.write(stream.subarray(3, 27), () => {
        setImmediate(() => socket.end(stream.subarray(27)));
      }));
    });
  });
  await session.start();
  assert.deepEqual(await ended, [null]);
  assert.deepEqual(headers, [{ width: 1080, height: 720, physicalWidth: 2880, physicalHeight: 1920 }]);
  assert.deepEqual(frames, [
    { data: config, key: false, config: true, pts: 0 },
    { data: key, key: true, config: false, pts: 33000 },
  ]);
  await session.stop();
  assert.equal(commands.filter((args) => args.includes('rm')).length, 1);
  assert.equal(ends.length, 1);
});

test('HMT2 separates fragmented PCM records from H.264 on one clock', async t => {
  const hello = handshake();
  hello.write('HMT2');
  const picture = Buffer.from('0000016580', 'hex');
  const pcm = Buffer.from('0001ff0080007fff', 'hex');
  const stream = Buffer.concat([hello, packet(picture, 1, 5000000000), packet(pcm, 4, 5000000040), packet(picture, 0, 5000033333)]);
  const { session, frames, headers, ended } = await setup(t, socket => {
    socket.write(stream.subarray(0, 60));
    setImmediate(() => socket.end(stream.subarray(60)));
  });
  await session.start();
  assert.deepEqual(await ended, [null]);
  assert.equal(headers[0].audio, true);
  assert.deepEqual(frames[1], { audio: true, data: pcm, pts: 5000000040 });
  assert.equal(frames[0].key, true);
  assert.equal(frames[2].pts, 5000033333);
});

test('rejects PCM on HMT1, mixed flags and unaligned or oversized HMT2 audio', async t => {
  for (const [magic, flags, size] of [['HMT1', 4, 4], ['HMT2', 5, 4], ['HMT2', 4, 3], ['HMT2', 4, 65540]]) {
    const hello = handshake();
    hello.write(magic);
    const { session, frames, ended } = await setup(t, socket =>
      socket.end(Buffer.concat([hello, packet(Buffer.alloc(size), flags, 1).subarray(0, 16)])));
    await session.start();
    assert.match((await ended)[0].message, /标记|长度/);
    assert.equal(frames.length, 0);
  }
});

test('rejects a TCP device and leaves the forward list untouched', async (t) => {
  const { commands, session, ended } = await setup(t, () => {}, { deviceId: '10.0.0.2:8710' });
  await assert.rejects(session.start(), /USB/);
  assert.equal(commands.some((args) => args.includes('fport')), false);
  await ended;
});

test('a local forward owned by another process is never removed', async (t) => {
  const { commands, session, ended } = await setup(t, () => {}, { foreign: true });
  await assert.rejects(session.start(), /转发/);
  assert.equal(commands.filter((args) => args.includes('fport')).length, 1);
  assert.equal(commands.some((args) => args.includes('rm')), false);
  await ended;
});

test('rejects an oversized frame without allocating it and removes the forward rule', async (t) => {
  const recordHeader = Buffer.alloc(16);
  recordHeader.writeUInt32BE(0xffffffff, 0);
  const { frames, commands, session, ended } = await setup(t, (socket) => {
    socket.end(Buffer.concat([handshake(), recordHeader]));
  });
  await session.start();
  const [error] = await ended;
  assert.match(error.message, /长度/);
  assert.equal(frames.length, 0);
  assert.equal(commands.filter((args) => args.includes('rm')).length, 1);
});

test('stop waits for in-flight forwarding setup and removes its late rule', async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { commands, session, ended } = await setup(t, () => {}, { waitDuringAdd: promise });
  const result = assert.rejects(session.start(), /停止/);
  while (!commands.some((args) => args[0] === '-t')) {
    await new Promise(setImmediate);
  }
  const stop = session.stop();
  resolve();
  await stop;
  await result;
  assert.deepEqual(await ended, [null]);
  assert.equal(commands.filter((args) => args.includes('rm')).length, 1);
});

test('a timed out add cleans up a newly observed matching rule', async (t) => {
  const { commands, session, ended } = await setup(t, () => {}, { uncertain: true });
  await assert.rejects(session.start(), /超时/);
  await ended;
  assert.equal(commands.filter((args) => args.includes('rm')).length, 1);
});
