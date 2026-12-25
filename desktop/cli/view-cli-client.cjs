'use strict';

const { readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { localViewTools: viewTools } = require('../contracts/view-contract.cjs');
const { sequenceTools } = require('../contracts/sequence-contract.cjs');
const { testCaseTools } = require('../contracts/test-case-contract.cjs');
const { managementTools } = require('../contracts/library-management-contract.cjs');
const { defaultVideoOutputPort, defaultObsPort, videoOutputSchemas, videoOutputTools, obsGuidance } =
  require('../contracts/video-output-contract.cjs');
const { visionError } = require('../contracts/errors.cjs');
const { portFile, maxRequest, maxVideoBytes, recordingOptions } = require('./view-cli-server.cjs');
const { chooseProfile } = require('../shared/profile.cjs');

function defaultProfile() {
  const home = os.homedir();
  const parent = process.platform === 'win32' ? (process.env.APPDATA || path.join(home, 'AppData', 'Roaming'))
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
      : (process.env.XDG_CONFIG_HOME || path.join(home, '.config'));
  return chooseProfile(parent);
}

async function callViewCli(directory, command, args = {}) {
  let file;
  if (command === 'record_video') {
    const { file: target, ...options } = args ?? {};
    if (typeof target !== 'string' || target.includes('\0') || path.extname(target).toLowerCase() !== '.webm') {
      throw visionError('INVALID_ARGUMENT', '请用 file 指定新建的 .webm 文件');
    }
    // The destination belongs only to this client. Check before a long capture
    // and use an exclusive create below in case another process wins the race.
    file = path.resolve(target);
    args = recordingOptions(options);
    try {
      await fs.lstat(file);
      throw visionError('EEXIST', '录像文件已存在，请选择其他文件名');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  // Reject unsupported options (especially OBS passwords) before sending a request.
  const method = videoOutputTools.find(([name]) => name === command)?.[1];
  if (method && !videoOutputSchemas[method].safeParse(args).success) {
    throw visionError('INVALID_ARGUMENT', '视频输出参数无效');
  }
  let info;
  try {
    info = JSON.parse(await fs.readFile(path.join(directory, portFile), 'utf8'));
    if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535 ||
        typeof info.token !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(info.token)) throw new Error('invalid descriptor');
  } catch {
    throw visionError('CLI_UNAVAILABLE', '找不到当前桌面客户端的视图 CLI，请先打开投屏客户端');
  }
  const body = JSON.stringify({ command, args });
  const bytes = Buffer.byteLength(body);
  if (bytes > maxRequest) throw visionError('INVALID_ARGUMENT', 'CLI 请求超出大小限制');
  // A foreground run can contain many long waits. Closing the CLI cancels its HTTP request.
  const foreground = command === 'run_test_case' || (['run_sequence', 'run_steps'].includes(command) && !args?.background);
  const timeout = file ? 90_000 : ['run_test', 'navigate_to_view', 'replay_view_samples'].includes(command) ? 1_000_000 : 65_000;
  const response = await new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port: info.port, path: '/view', method: 'POST', agent: false,
      headers: { Authorization: 'Bearer ' + info.token, 'Content-Type': 'application/json', 'Content-Length': bytes },
      signal: foreground ? undefined : AbortSignal.timeout(timeout),
    }, async incoming => {
      try {
        if (file && incoming.statusCode === 200) {
          const length = Number(incoming.headers['content-length']);
          if (incoming.headers['content-type'] !== 'video/webm' || !Number.isInteger(length) ||
              length < 1 || length > maxVideoBytes) {
            incoming.destroy();
            throw new Error('Invalid WebM response');
          }
          const data = Buffer.allocUnsafe(length);
          let offset = 0;
          for await (const chunk of incoming) {
            data.set(chunk, offset);
            offset += chunk.length;
          }
          if (offset !== length) throw new Error('Incomplete WebM response');
          return resolve({ status: 200, data });
        }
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
  if (file) {
    await fs.writeFile(file, response.data, { flag: 'wx', mode: 0o600 });
    return { file, mime: 'video/webm', bytes: response.data.length, ...args };
  }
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
    const launcher = process.platform === 'win32' ? '.\\vibe-testing.cmd' : './vibe-testing';
    process.stdout.write([
      'vibe-testing [--profile <directory>] <command> [JSON arguments]',
      'vibe-testing [--profile <directory>] <command> -  # read JSON from stdin',
      ...viewTools.map(([name]) => '  ' + name),
      '  capture_view_reference',
      '  record_video',
      ...sequenceTools.map(([name]) => '  ' + name),
      ...testCaseTools.map(([name]) => '  ' + name),
      ...managementTools.map(([name]) => '  ' + name),
      ...videoOutputTools.map(([name]) => '  ' + name),
      '',
      `Check local OBS without changing scenes. obsPort is the WebSocket port (default ${defaultObsPort}).`,
      `  ${launcher} video_output_obs_detect`,
      'If ready and explicitly authorized, start output as needed and add or reuse a Media Source in the program scene.',
      `  echo '{"deviceId":"USB-12","obsPort":${defaultObsPort}}' | ${launcher} video_output_obs_connect -`,
      'In OBS, open Tools > WebSocket Server Settings and enable the server and authentication.',
      'Use Show Connect Info to find the server password. Enter it only in the Vibe Testing desktop app.',
      'If OBS is busy or unavailable, use manual setup. Check the scene before retrying an interrupted request.',
      '',
      'Share H.264 over local TCP. New outputs default to video only.',
      `  ${launcher} video_output_start`,
      `  ${launcher} video_output_status`,
      'Manual setup needs no WebSocket. In OBS Media Source, clear Local File, paste url into Input and set Input Format to mpegts.',
      `  ${launcher} video_output_stop`,
      'To require a specific active device, replace USB-12 and use this form in PowerShell or a POSIX shell.',
      `  echo '{"deviceId":"USB-12","port":${defaultVideoOutputPort}}' | ${launcher} video_output_start -`,
      'Check audioAvailable in video_output_status. Include device playback only when explicitly requested and audioAvailable=true.',
      'Pass includeAudio=true to video_output_start or video_output_obs_connect. Stop the output before changing audio tracks.',
      'For local monitoring, pass volume (0–100), muted (boolean), or both. OBS and recordings retain the original level.',
      'Use video_output_audio_waveform for six seconds of left/right min,max pairs, oldest first (columns 1–600).',
      `  echo '{"volume":55,"muted":false}' | ${launcher} video_output_set_monitor -`,
      '',
      'Record 1–60 seconds to a new .webm file on this CLI host. Existing files are never overwritten.',
      'Use quality "compressed" (default) or "original". grayscale and includeAudio default to false.',
      'Set includeAudio=true only when explicitly requested and audioAvailable=true.',
      `  echo '{"file":"sample.webm","durationSeconds":5}' | ${launcher} record_video -`,
      '',
      'Set pureMode=true only for output-only mode. It pauses local preview, screenshots, recognition and recording.',
      'Omit pureMode on start to keep the current mode. New streams default to normal preview.',
      'While streaming, set pureMode=false to restore preview. Stopping the output also restores preview.',
      `  echo '{"pureMode":true}' | ${launcher} video_output_set_pure_mode -`,
      `  echo '{"pureMode":false}' | ${launcher} video_output_set_pure_mode -`,
      '',
      'Manage saved cases, views and sequences offline. Back up with Export all in the desktop app before clearing.',
      '  vibe-testing list_library_items \'{"scope":"testCases","limit":20}\'',
      '  vibe-testing create_library_items \'{"views":[{"appId":"example.app","name":"Home"}]}\'',
      '  vibe-testing remove_library_items \'{"caseIds":["<caseId>"],"dryRun":true}\'',
      '  vibe-testing clear_library \'{"scope":"project","dryRun":true}\'',
      'Check counts and affected references. Only after user approval, repeat with dryRun=false and the preview digest.',
      '',
      'Run saved steps in order. Use the returned runId to check progress or stop a background run.',
      '  vibe-testing run_sequence \'{"sequenceId":"<id>","background":true}\'',
      '  vibe-testing assert_frame \'{"checks":[{"kind":"text","expected":"Settings","language":"eng"}]}\'',
      '  vibe-testing sequence_status \'{"runId":"<runId>"}\'',
      '  vibe-testing stop_sequence \'{"runId":"<runId>"}\'',
      '',
      'Install only trusted local folders. Restart the desktop app after plugin changes.',
      '  vibe-testing install_plugin \'{"directory":"/path/to/plugin"}\'',
      '  vibe-testing set_plugin_enabled \'{"id":"harmony.tree","enabled":true}\'',
      '  vibe-testing recognize_view \'{"plugins":["harmony.tree"]}\'',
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
  if (command === 'video_output_obs_detect' || command === 'video_output_obs_connect') {
    const hint = obsGuidance(result.state);
    if (hint) result.message = hint;
    if (command === 'video_output_obs_connect' && result.state !== 'connected') process.exitCode = 1;
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  const outcome = command === 'sequence_status' ? result.lastRun?.status : result.status;
  if (!['stop_sequence', 'record_test_case_result'].includes(command) &&
      ['not_executed', 'sent_unconfirmed', 'failed', 'cancelled'].includes(outcome)) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(JSON.stringify({ code: error.code ?? 'CLI_FAILED', message: error.message }) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { callViewCli };
