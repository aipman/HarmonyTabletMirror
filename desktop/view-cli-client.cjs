'use strict';

const { existsSync, readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { localViewTools: viewTools, visionError } = require('./view-contract.cjs');
const { portFile } = require('./view-cli-server.cjs');

function defaultProfile() {
  const home = os.homedir();
  const parent = process.platform === 'win32' ? (process.env.APPDATA || path.join(home, 'AppData', 'Roaming'))
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
      : (process.env.XDG_CONFIG_HOME || path.join(home, '.config'));
  const legacy = path.join(parent, '鸿蒙平板投屏');
  if (existsSync(legacy)) return legacy;
  return path.join(parent, '鸿蒙高性能投屏');
}

async function callViewCli(directory, command, args = {}) {
  let info;
  try {
    info = JSON.parse(await fs.readFile(path.join(directory, portFile), 'utf8'));
    if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535 ||
        typeof info.token !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(info.token)) throw new Error('invalid descriptor');
  } catch {
    throw visionError('CLI_UNAVAILABLE', '找不到当前桌面客户端的视图 CLI，请先打开投屏客户端');
  }
  const body = JSON.stringify({ command, args });
  const response = await new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port: info.port, path: '/view', method: 'POST', agent: false,
      headers: { Authorization: 'Bearer ' + info.token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(['run_test', 'navigate_to_view', 'replay_view_samples'].includes(command) ? 1_000_000 : 65_000),
    }, async incoming => {
      try {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        resolve({ status: incoming.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch {
        reject(visionError('CLI_UNAVAILABLE', '桌面客户端返回了无效的 CLI 响应'));
      }
    });
    request.on('error', () => reject(visionError('CLI_UNAVAILABLE', '无法连接桌面客户端的视图 CLI')));
    request.end(body);
  });
  if (response.status !== 200) throw visionError(response.data.code, response.data.message ?? 'CLI 请求失败');
  return response.data;
}

async function main(args) {
  let directory = defaultProfile();
  if (args[0] === '--profile') {
    if (!args[1]) throw visionError('INVALID_ARGUMENT', '--profile 需要用户数据目录');
    directory = path.resolve(args[1]);
    args = args.slice(2);
  }
  const [command, json, ...rest] = args;
  if (!command || command === '--help') {
    process.stdout.write([
      'hmt-view [--profile <directory>] <command> [JSON arguments]',
      'hmt-view [--profile <directory>] <command> -  # read JSON from stdin',
      ...viewTools.map(([name]) => '  ' + name),
      '  capture_view_reference',
    ].join('\n') + '\n');
    return;
  }
  if (rest.length) throw visionError('INVALID_ARGUMENT', '请传入一个 JSON 参数，或用 - 从标准输入读取');
  const payload = json === '-' ? readFileSync(0, 'utf8') : json;
  let parsed = {};
  if (payload !== undefined) {
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw visionError('INVALID_ARGUMENT', 'CLI 参数需要有效的 JSON');
    }
  }
  const result = await callViewCli(directory, command, parsed);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (['not_executed', 'sent_unconfirmed', 'failed'].includes(result.status)) process.exitCode = 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(JSON.stringify({ code: error.code ?? 'CLI_FAILED', message: error.message }) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { callViewCli };
