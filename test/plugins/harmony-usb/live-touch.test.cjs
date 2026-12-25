'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const { test } = require('node:test');
const { LiveTouchSession } = require('../../../desktop/plugins/harmony-usb/live-touch.cjs');

const head = Buffer.from('_uitestkit_rpc_message_head_');
const tail = Buffer.from('_uitestkit_rpc_message_tail_');
const normal = '/system/bin/uitest\0start-daemon\0singleness\0';

async function harness(t, initial = '', {
  stalled = false,
  otherForward = false, existingForward = false, localConnection = false, missingAgent = false, otherConnection = false, abstract = false, listenerDelay = 0, stallGestures = false,
} = {}) {
  const calls = [];
  const requests = [];
  const clients = new Set();
  let proc = '';
  let startTime = '157';
  let forwarded = existingForward;
  let listenerChecks = 0;
  let helperReady = !missingAgent;
  let disconnects = 0;
  const endpoint = abstract ? 'localabstract:uitest_socket' : 'tcp:8012';
  const server = net.createServer(socket => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      const offset = head.length + 8;
      if (buffer.length < offset) return;
      const length = buffer.readUInt32BE(head.length + 4);
      if (buffer.length < offset + length + tail.length) return;
      assert.ok(buffer.subarray(0, head.length).equals(head));
      const id = buffer.readUInt32BE(head.length);
      const request = JSON.parse(buffer.subarray(offset, offset + length).toString());
      requests.push(request);
      buffer = buffer.subarray(offset + length + tail.length);
      if (stallGestures && request.method === 'Gestures') return;
      const reply = Buffer.from(JSON.stringify({ result: null }));
      const metadata = Buffer.alloc(8);
      metadata.writeUInt32BE(id);
      metadata.writeUInt32BE(reply.length, 4);
      socket.write(head);
      socket.write(Buffer.concat([metadata, reply, tail]));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of clients) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  const port = server.address().port;
  const run = async (hdc, args) => {
    assert.equal(hdc, '/fake/hdc');
    calls.push(args);
    if (args.join(' ') === 'fport ls') {
      return [
        otherForward && 'USB123 tcp:49151 tcp:8012 [Forward]',
        forwarded && `USB123 tcp:${port} ${endpoint} [Forward]`,
      ].filter(Boolean).join('\n');
    }
    const [target, id, command, arg, ...rest] = args;
    assert.deepEqual([target, id], ['-t', 'USB123']);
    if (command === 'fport') {
      if (arg === 'rm') {
        assert.deepEqual(rest, [`tcp:${port}`, endpoint]);
        forwarded = false;
        return 'Remove forward ruler success';
      }
      assert.deepEqual([arg, ...rest], [`tcp:${port}`, endpoint]);
      forwarded = true;
      return 'Forwardport result:OK';
    }
    if (command === 'shell') {
      if (arg === 'pidof') return [initial && '40522', proc && '597'].filter(Boolean).join(' ');
      if (arg === 'ls') return helperReady ? '/data/local/tmp/agent.so' : 'ls: /data/local/tmp/agent.so: No such file or directory';
      if (arg === 'param') return '1';
      if (arg === 'netstat') {
        if (++listenerChecks <= listenerDelay) return '';
        if (abstract) {
          return [
            'unix  2      [ ACC ]     STREAM     LISTENING     15957671 @uitest_socket',
            otherConnection && 'unix  2      [ ]     STREAM     CONNECTED     15957711 @uitest_socket',
          ].filter(Boolean).join('\n');
        }
        return [
          'Proto Recv-Q Send-Q Local Address Foreign Address State',
          'tcp 0 0 0.0.0.0:8012 0.0.0.0:* LISTEN',
          stalled && initial && 'tcp 217 0 127.0.0.1:8012 127.0.0.1:44882 CLOSE_WAIT',
          otherConnection && 'tcp 0 0 127.0.0.1:8012 127.0.0.1:44011 ESTABLISHED',
        ].filter(Boolean).join('\n');
      }
      if (arg === 'uitest') {
        assert.deepEqual(rest, ['start-daemon', 'singleness']);
        proc = normal;
        return '';
      }
      // Windows HDC truncates cat output at the first NUL. od keeps the full argument list.
      if (arg === 'cat' && rest[0].endsWith('/cmdline')) return (rest[0].includes('40522') ? initial : proc).split('\0')[0];
      if (arg === 'od') {
        const [, , , , file] = rest;
        assert.deepEqual(rest.slice(0, 4), ['-An', '-v', '-t', 'x1']);
        const cmdline = file === '/proc/40522/cmdline' ? initial : proc;
        return Buffer.from(cmdline).toString('hex').match(/.{1,32}/g)
          ?.map(line => line.match(/../g).join(' ')).join('\r\n') || '';
      }
      if (arg === 'cat' && rest[0] === '/proc/597/stat') return '597 (uitest) S ' + '0 '.repeat(18) + startTime + ' 0';
      if (arg === 'cat' && rest[0] === '/proc/40522/stat') return '40522 (uitest) S ' + '0 '.repeat(18) + startTime + ' 0';
      if (arg === 'kill') {
        if (rest.at(-1) === '40522' && stalled) {
          initial = '';
          return '';
        }
        assert.equal(rest.at(-1), '597');
        proc = '';
        return '';
      }
    }
    assert.fail('unexpected command ' + args.join(' '));
  };
  const session = new LiveTouchSession({ hdcPath: '/fake/hdc', deviceId: 'USB123', onDisconnect: () => disconnects++ },
    { run, reservePort: async () => port, delay: async () => {}, ensureAgent: async ({ deviceId }) => {
      await run('/fake/hdc', ['-t', deviceId, 'shell', 'ls', '/data/local/tmp/agent.so']);
      if (helperReady) return;
      calls.push(['provision', deviceId]);
      helperReady = true;
    }, hasLocalClient: async candidate => localConnection || (otherForward && candidate === 49151) });
  return {
    calls, requests, session, get disconnects() { return disconnects; },
    dropSockets() { for (const socket of clients) socket.destroy(); },
    setStartTime(time) { startTime = time; },
  };
}

test('streams independent touch events over one connection and releases the pressed finger before removing the forward', async t => {
  const { calls, requests, session } = await harness(t);
  await session.start();
  await session.send('down', 100, 120);
  await session.send('move', 180, 250);
  await session.send('up', 217, 265);
  await session.send('down', 50, 50);
  await session.stop();
  await session.stop();
  assert.equal(requests[0].params.api, 'Driver.create');
  assert.deepEqual(requests.slice(1).map(({ module, method, params }) => [module, method, params.api, params.args]), [
    ['com.ohos.devicetest.hypiumApiHelper', 'Gestures', 'touchDown', { x: 100, y: 120 }],
    ['com.ohos.devicetest.hypiumApiHelper', 'Gestures', 'touchMove', { x: 180, y: 250 }],
    ['com.ohos.devicetest.hypiumApiHelper', 'Gestures', 'touchUp', { x: 217, y: 265 }],
    ['com.ohos.devicetest.hypiumApiHelper', 'Gestures', 'touchDown', { x: 50, y: 50 }],
    ['com.ohos.devicetest.hypiumApiHelper', 'Gestures', 'touchUp', { x: 50, y: 50 }],
  ]);
  assert.equal(calls.filter(args => args.includes('rm')).length, 1);
  assert.equal(calls.filter(args => args.includes('kill')).length, 1);
});

test('reuses an idle UiTest listener without stopping or starting its process', async t => {
  const { calls, requests, session } = await harness(t, normal);
  await session.start();
  await session.stop();
  assert.equal(requests[0].params.api, 'Driver.create');
  assert.ok(calls.every(args => !args.includes('kill') && !args.includes('start-daemon')));
  assert.equal(calls.filter(args => args.includes('rm')).length, 1);
});

test('does not borrow a UiTest listener in use by another client', async t => {
  for (const condition of [{ otherForward: true }, { otherConnection: true }]) {
    const { calls, requests, session } = await harness(t, normal, condition);
    await assert.rejects(session.start(), /占用/);
    assert.equal(requests.length, 0);
    assert.ok(calls.every(args => !args.includes('kill') && !args.includes('rm')));
  }
});

test('reports a stuck UiTest without terminating it or sending another handshake', async t => {
  const { calls, requests, session } = await harness(t, normal, { stalled: true });
  await assert.rejects(session.start(), error => {
    assert.deepEqual(error.stalledDaemon, { pid: '40522', start: '157' });
    assert.match(error.message, /恢复触控/);
    return true;
  });
  assert.equal(requests.length, 0);
  assert.ok(calls.every(args => !args.includes('kill') && !args.includes('start-daemon')));
});

test('confirmed recovery restarts only the identified stalled daemon and enables live input again', async t => {
  const { calls, requests, session } = await harness(t, normal, { stalled: true });
  await session.start({ pid: '40522', start: '157' });
  await session.send('down', 13, 27);
  await session.send('move', 18, 29);
  await session.send('up', 18, 29);
  await session.stop();
  assert.deepEqual(requests.map(request => request.params.api), ['Driver.create', 'touchDown', 'touchMove', 'touchUp']);
  assert.deepEqual(calls.filter(args => args.includes('kill')).map(args => args.at(-1)), ['40522', '597']);
});

test('rechecks process identity, clients, forwarding and listener state after confirmation', async t => {
  for (const condition of [{ otherConnection: true }, { otherForward: true }, { existingForward: true },
    { stalled: false }, { abstract: true }, { changedStart: true }, { changedPid: true }]) {
    const { calls, session, setStartTime } = await harness(t, normal, { stalled: true, ...condition });
    if (condition.changedStart) setStartTime('999');
    await assert.rejects(session.start({ pid: condition.changedPid ? '123' : '40522', start: '157' }));
    assert.ok(calls.every(args => !args.includes('kill') && !args.includes('start-daemon') && !args.includes('rm')));
  }
});

test('refuses unidentified UiTest daemons', async t => {
  const { calls, session } = await harness(t, normal + '--some-extension');
  await assert.rejects(session.start(), /关闭/);
  assert.ok(calls.every(args => !args.includes('fport') && !args.includes('kill')));
});

test('does not kill a process that reused the daemon PID during the session', async t => {
  const { calls, session, setStartTime } = await harness(t);
  await session.start();
  setStartTime('199');
  await session.stop();
  assert.ok(calls.every(args => !args.includes('kill')));
});

test('starts separate control beside a DevEco video-only extension and only stops its own daemon', async t => {
  const cast = normal + ['--extension-name', 'libscreen_casting.z.so', '-scale', '1', '-p', '50001'].join('\0');
  const { calls, session } = await harness(t, cast);
  await session.start();
  await session.stop();
  assert.deepEqual(calls.filter(args => args.includes('kill')).map(args => args.at(-1)), ['597']);
});

test('waits for the device UiTest abstract socket and forwards it instead of TCP 8012', async t => {
  const { calls, requests, session } = await harness(t, '', { abstract: true, listenerDelay: 2 });
  await session.start();
  await session.stop();
  assert.equal(requests[0].params.api, 'Driver.create');
  assert.equal(calls.filter(args => args.includes('netstat')).length, 3);
  assert.equal(calls.filter(args => args.includes('localabstract:uitest_socket')).length, 2);
});

test('does not borrow an abstract UiTest already connected or forwarded through TCP', async t => {
  for (const condition of [{ otherForward: true }, { otherConnection: true }]) {
    const { calls, requests, session } = await harness(t, normal, { ...condition, abstract: true });
    await assert.rejects(session.start(), /占用/);
    assert.equal(requests.length, 0);
    assert.ok(calls.every(args => !args.includes('kill') && !args.includes('rm')));
  }
});


test('reattaches an idle matching HDC forward without claiming its ownership', async t => {
  for (const abstract of [false, true]) {
    const { calls, requests, session } = await harness(t, normal, { existingForward: true, abstract });
    await session.start();
    await session.send('down', 100, 100);
    await session.send('move', 120, 140);
    await session.send('up', 120, 140);
    await session.stop();
    assert.deepEqual(requests.map(request => request.params.api), ['Driver.create', 'touchDown', 'touchMove', 'touchUp']);
    assert.ok(calls.every(args => !args.includes('-t') || !args.includes('fport')));
    assert.ok(calls.every(args => !args.includes('kill')));
  }
});

test('protects a matching forward while a local client is connected', async t => {
  const { calls, requests, session } = await harness(t, normal, { existingForward: true, localConnection: true });
  await assert.rejects(session.start(), /占用/);
  assert.equal(requests.length, 0);
  assert.ok(calls.every(args => !args.includes('kill') && !args.includes('rm')));
});


test('provisions a missing helper for the selected device before opening the socket', async t => {
  const { calls, requests, session } = await harness(t, '', { missingAgent: true });
  await session.start();
  await session.stop();
  const provisioned = calls.findIndex(args => args[0] === 'provision');
  const started = calls.findIndex(args => args.includes('start-daemon'));
  assert.ok(provisioned >= 0 && started > provisioned);
  assert.deepEqual(calls[provisioned], ['provision', 'USB123']);
  assert.equal(requests[0].params.api, 'Driver.create');
});

test('notifies a disconnected idle RPC socket without requiring a click', async t => {
  const f = await harness(t, normal);
  await f.session.start();
  f.dropSockets();
  for (let index = 0; index < 30 && f.disconnects === 0; index++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await f.session.stop();
  assert.equal(f.disconnects, 1);
});

test('closes an unresponsive RPC socket so callers can recover after a gesture timeout', async t => {
  const f = await harness(t, normal, { stallGestures: true });
  await f.session.start();
  await assert.rejects(f.session.send('down', 20, 30), /未及时响应/);
  for (let index = 0; index < 30 && f.disconnects === 0; index++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(f.disconnects, 1);
  await f.session.stop();
});
