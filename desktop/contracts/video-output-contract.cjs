'use strict';

const { z } = require('zod');

const defaultVideoOutputPort = 38766;
const videoOutputSchemas = {
  videoOutputList: z.strictObject({}),
  videoOutputStart: z.strictObject({
    deviceId: z.string().regex(/^[a-zA-Z0-9][\w.-]{0,159}$/).optional()
      .describe('Require this activeDeviceId from list_devices. Never switches devices.'),
    port: z.number().int().min(1024).max(65535).optional()
      .describe(`TCP port on 127.0.0.1. Defaults to ${defaultVideoOutputPort}.`),
  }),
  videoOutputStop: z.strictObject({}),
  videoOutputStatus: z.strictObject({}),
  videoOutputClients: z.strictObject({}),
  videoOutputStats: z.strictObject({}),
};

const videoOutputTools = [
  ['video_output_list', 'videoOutputList', '列出支持的视频输出方式'],
  ['video_output_start', 'videoOutputStart', '为当前投屏开启本机 MPEG-TS 视频流，供 OBS 等本机应用读取，无音频'],
  ['video_output_stop', 'videoOutputStop', '停止本机视频输出并断开所有接收端，保留投屏'],
  ['video_output_status', 'videoOutputStatus', '查询视频输出地址、就绪状态和接收端数量'],
  ['video_output_clients', 'videoOutputClients', '列出连接到本机视频输出的接收端'],
  ['video_output_stats', 'videoOutputStats', '查询视频输出帧率、码率和丢帧统计'],
];

module.exports = { defaultVideoOutputPort, videoOutputSchemas, videoOutputTools };
