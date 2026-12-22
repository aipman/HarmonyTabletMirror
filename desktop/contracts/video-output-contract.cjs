'use strict';

const { z } = require('zod');

const defaultVideoOutputPort = 38766;
const defaultObsPort = 4455;
const obsPort = z.number().int().min(1024).max(65535).optional()
  .describe(`OBS WebSocket port on 127.0.0.1. Defaults to ${defaultObsPort}. Keep passwords in the desktop app.`);
const pureMode = z.boolean().describe('True pauses local preview, screenshots, recognition and recording. False restores preview.');
const videoOutputStart = z.strictObject({
  deviceId: z.string().regex(/^[a-zA-Z0-9][\w.-]{0,159}$/).optional()
    .describe('Require this activeDeviceId from list_devices. Never switches devices.'),
  port: z.number().int().min(1024).max(65535).optional()
    .describe(`TCP port on 127.0.0.1. Defaults to ${defaultVideoOutputPort}.`),
  pureMode: pureMode.optional().describe('Enable output-only mode on request. Omit for normal preview on a new stream or to keep the current mode.'),
});
const videoOutputSchemas = {
  videoOutputList: z.strictObject({}),
  videoOutputStart,
  videoOutputObsDetect: z.strictObject({ obsPort }),
  videoOutputObsConnect: videoOutputStart.extend({ obsPort }),
  videoOutputSetPureMode: z.strictObject({ pureMode }),
  videoOutputStop: z.strictObject({}),
  videoOutputStatus: z.strictObject({}),
  videoOutputClients: z.strictObject({}),
  videoOutputStats: z.strictObject({}),
};

const videoOutputTools = [
  ['video_output_list', 'videoOutputList', '列出支持的视频输出方式'],
  ['video_output_start', 'videoOutputStart', '为当前投屏开启本机 MPEG-TS 视频流，供 OBS 等本机应用读取，无音频'],
  ['video_output_obs_detect', 'videoOutputObsDetect', '检测本机 OBS WebSocket 和媒体源支持情况，不修改场景'],
  ['video_output_obs_connect', 'videoOutputObsConnect', '为当前投屏开启本机视频输出，在 OBS 当前节目场景添加或复用媒体源。仅在用户明确授权后调用'],
  ['video_output_set_pure_mode', 'videoOutputSetPureMode', '在输出期间切换纯净模式。开启后暂停本地预览、截图、识别和录像'],
  ['video_output_stop', 'videoOutputStop', '停止本机视频输出并断开所有接收端，保留投屏'],
  ['video_output_status', 'videoOutputStatus', '查询视频输出地址、就绪状态和接收端数量'],
  ['video_output_clients', 'videoOutputClients', '列出连接到本机视频输出的接收端'],
  ['video_output_stats', 'videoOutputStats', '查询视频输出帧率、码率和丢帧统计'],
];

function obsGuidance(state) {
  switch (state) {
    case 'auth_failed':
    case 'password_required': return '请在帧控台桌面端输入 OBS WebSocket 密码，保留身份验证。请勿向 Agent 提供密码。';
    case 'unsupported':
    case 'unreachable': return '无法自动接入 OBS，请检查本机 WebSocket 设置或手动添加媒体源。';
    case 'busy': return 'OBS 正在使用输出功能，请在 OBS 中手动处理场景。';
    case 'source_conflict': return 'OBS 来源冲突，请在 OBS 中检查现有来源并手动处理。';
    case 'failed': return 'OBS 请求未完成，请先核对场景中的来源再重试。';
  }
}

module.exports = { defaultVideoOutputPort, defaultObsPort, videoOutputSchemas, videoOutputTools, obsGuidance };
