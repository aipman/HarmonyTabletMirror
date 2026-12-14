'use strict';

const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { z } = require('zod');
const { maxInputTextLength } = require('./control.cjs');
const { keyCodeFor } = require('./keyboard.cjs');
const { translator, localizeDiagnostic } = require('./i18n.js');
const { viewSchemas, viewTools } = require('./view-contract.cjs');

const inlineFrameLimit = 1024 * 1024;

function resourceLink(artifact) {
  return {
    type: 'resource_link',
    uri: artifact.uri,
    name: artifact.name,
    mimeType: artifact.mime,
    size: artifact.bytes,
  };
}

function createMcpTools(actions, artifacts, locale = 'zh-CN', serviceSignal) {
  const definitions = [];
  const t = translator(locale);
  const skillPath = path.join(__dirname, 'mcp-skill', locale === 'en' ? 'SKILL.en.md' : 'SKILL.md');
  const deviceId = z.string().regex(/^[a-zA-Z0-9][\w.-]{0,159}$/)
    .describe(t('list_devices 返回的 USB 设备 id'));
  const point = {
    x: z.number().min(0).max(1).describe(t('横坐标比例，左边缘为 0')),
    y: z.number().min(0).max(1).describe(t('纵坐标比例，上边缘为 0')),
  };
  const quality = {
    quality: z.enum(['original', 'compressed']).default('compressed')
      .describe(t('original 保留投屏帧的像素尺寸，compressed 缩小画面并降低体积')),
    grayscale: z.boolean().default(false).describe(t('为 true 时输出黑白灰度画面')),
  };

  function reply(message, values = {}, extraContent = []) {
    const structuredContent = { ok: true, message: t(message), ...values };
    return {
      content: [{ type: 'text', text: JSON.stringify(structuredContent) }, ...extraContent],
      structuredContent,
    };
  }

  function errorReply(error) {
    const detail = error instanceof Error ? error.message : '操作失败，请检查桌面客户端状态。';
    const message = localizeDiagnostic(locale, detail).slice(0, 1000);
    return { isError: true, content: [{ type: 'text', text: message }],
      ...(error?.code ? { structuredContent: { ok: false, code: error.code, message } } : {}) };
  }

  function add(name, description, inputSchema, run) {
    definitions.push({
      name, description: t(description), inputSchema,
      async handler(args = {}, extra) {
        try {
          const signal = serviceSignal && extra?.signal
            ? AbortSignal.any([serviceSignal, extra.signal])
            : serviceSignal ?? extra?.signal;
          signal?.throwIfAborted();
          return await run(args, signal);
        } catch (error) {
          return errorReply(error);
        }
      },
    });
  }

  function action(name, description, inputSchema, run, completed) {
    add(name, description, inputSchema, async (args, signal) => {
      if (await run(args, signal) === false) return errorReply(new Error('操作已取消。'));
      return reply(completed);
    });
  }

  async function capture(kind, args, signal) {
    const { mime, data, width, height, frameId, capturedAt, sessionId, grayscale, viewport } =
      await actions.capture({ kind, ...args }, signal);
    const viewportInfo = kind === 'frame' && viewport ? { viewport } : {};
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const extension = kind === 'video' ? 'webm' : mime === 'image/png' ? 'png' : 'jpg';
    const artifact = await artifacts.addArtifact({
      name: (kind === 'video' ? 'recording' : 'frame') + '.' + extension, mime, data: bytes,
      ...(kind === 'frame' && frameId ? { frame: { frameId, capturedAt, sessionId, grayscale, width, height, ...viewportInfo } } : {}),
    });
    const content = [resourceLink(artifact)];
    if (kind === 'frame' && bytes.length <= inlineFrameLimit) {
      content.push({ type: 'image', data: bytes.toString('base64'), mimeType: mime });
    }
    return reply(kind === 'video' ? '录像已生成。' : '已取得一帧画面。', {
      width, height, artifact, ...viewportInfo, ...(kind === 'frame' && frameId ? { frameId, capturedAt } : {}),
    }, content);
  }

  add('help', '查看连接、采集、设备控制及上传 HAP 的基本用法', {}, () => reply(
    '先调用 list_devices 选择 USB 设备。在设备上点击「开启投屏」，再用设备 ID 调用 connect 并同意系统录屏授权。用 capture_frame 检查画面。点击文本框后，用 input_text 直接输入中文等文字，用 keyboard 发送 Enter 等物理按键。调用 download_skill 获取详细用法。',
    {
      tools: definitions.map(tool => tool.name),
      testing: t('先用 link_views 登记带 targetId 的跳转，再传 linkId 调用 execute_step 或 run_test。仅 passed 表示验证通过。sent_unconfirmed 表示可能已点击，请检查现场，勿重复提交。navigate_to_view 可用 dryRun=true 先查看路径。'),
      examples: {
        execute_step: { fromViewId: '<source>', action: { type: 'tap', targetId: '<button>' }, expect: { viewId: '<destination>' } },
        run_test: { steps: [{ linkId: '<link>' }] },
        replay_view_samples: { samples: [{ frameRef: '<artifact.uri>', expectedViewId: '<view>' }] },
      },
      samples: t('只在需要长期保留时用 save_view_sample 保存完整截图。复测可用 sampleId，临时截图用完后请调用 release_artifacts。'),
      keepAwake: t('投屏时默认尝试临时常亮。调用 set_keep_awake 可切换，断开时恢复，不会解锁设备。'),
      upload: { url: artifacts.uploadUrl, method: 'POST', filenameHeader: 'X-Filename', contentType: 'application/octet-stream' },
      artifactDownload: t('小文件可用 resources/read 读取 artifact.uri，较大视频请用与 MCP 相同的 Bearer 授权下载 artifact.url。'),
      visualRecognition: t('先用 recognize_view 查询按相似度排序的 matches。出现多个候选或 needsReview 时，用截图和候选描述复核。确认加载页或 Logo 页后，按 retryAfterMs 等待再识别。'),
      viewSearch: t('viewport 为应用窗口在整帧中的归一化范围。region、searchRegion 和点击坐标仍相对整帧。固定标签用 params.searchMode=local，移动目标用 auto。绿色与灰色状态可用彩色模板 params.colorWeight=0.5。识别时可临时传 searchMode，diagnostics=true 可查看各特征的 searchStage。'),
    },
  ));

  add('release_artifacts', '释放已用完的截图、预览或录像等临时文件，使用 artifact.uri，重复释放无影响', {
    uris: z.array(z.string().min(1).max(200)).min(1).max(64)
      .describe(t('仅接受本服务的 artifact.uri，不接受文件路径、下载网址或上传标识')),
  }, async ({ uris }) => reply('已处理临时文件释放请求。', await artifacts.releaseArtifacts(uris)));

  add('download_skill', '下载可安装到 Agent 的 SKILL.md 使用说明', {}, async () => {
    const artifact = await artifacts.addArtifact({
      name: 'SKILL.md', mime: 'text/markdown', data: await readFile(skillPath),
    });
    return reply('下载后保存为 harmony-mirror-mcp/SKILL.md。', { artifact }, [resourceLink(artifact)]);
  });

  add('list_devices', '列出当前可连接的鸿蒙 USB 设备和正在投屏的设备', {}, async () => {
    const { devices, activeDeviceId } = await actions.listDevices();
    return reply('已查询 USB 设备。', { devices, activeDeviceId });
  });

  add('connect', '连接指定 USB 设备的投屏会话，按设备提示完成录屏授权', { deviceId }, async (args, signal) => {
    const result = await actions.connect(args.deviceId, signal);
    return reply('已连接投屏会话。', { deviceId: args.deviceId, ...(result?.screen ? { screen: result.screen } : {}) });
  });

  action('disconnect', '断开当前投屏会话', {},
    () => actions.disconnect(), '已断开投屏会话。');

  add('set_keep_awake', '设置当前投屏会话的临时常亮，断开时恢复', {
    enabled: z.boolean().describe(t('是否开启临时常亮')),
  }, async ({ enabled }, signal) => {
    const state = await actions.setKeepAwake(enabled, signal);
    if (state.status === 'unavailable' || state.status === 'restore_failed') {
      const restoring = state.status === 'restore_failed';
      const message = restoring ? '无法确认设备自动熄屏时间已恢复。' : '设备不支持临时常亮或已有其他超时设置。';
      const code = restoring ? 'KEEP_AWAKE_RESTORE_FAILED' : 'KEEP_AWAKE_UNAVAILABLE';
      return { ...reply(message, { ...state, ok: false, code }), isError: true };
    }
    return reply('已更新当前投屏会话的常亮状态。', state);
  });

  add('capture_frame', '获取投屏中的最新一帧，支持原始投屏尺寸、压缩和灰度', quality,
    (args, signal) => capture('frame', args, signal));

  add('record_video', '按时长记录当前投屏画面并返回 WebM 文件，支持原始投屏尺寸、压缩和灰度', {
    ...quality,
    durationSeconds: z.number().min(1).max(60).describe(t('录像时长，单位为秒')),
  }, (args, signal) => capture('video', args, signal));

  for (const [tool, method, description] of viewTools) {
    add(tool, description, viewSchemas[method].shape, async (args, signal) => {
      let evidence;
      const { preview, ...result } = await actions.view(method, args, {
        signal, readFrame: uri => artifacts.readFrame(uri),
        async saveEvidence(frame) {
          const { width, height, frameId, capturedAt, sessionId, grayscale } = frame;
          const { data, mime } = await require('./view-pixels.cjs').encodedFrame(frame);
          evidence = await artifacts.addArtifact({
            name: mime === 'image/jpeg' ? 'observation.jpg' : 'observation.png', data, mime,
            frame: { frameId, capturedAt, sessionId, grayscale, width, height },
          });
          return evidence.uri;
        },
      });
      if (['executeStep', 'runTest', 'navigateToView'].includes(method)) {
        if (result.status === 'planned') return reply('已规划路径，尚未操作设备。', result);
        if (result.status === 'passed') return reply('步骤验证通过。', result);
        const phase = result.steps?.at(-1)?.status ?? result.status;
        const message = phase === 'sent_unconfirmed' ? '操作可能已发送，结果未确认。请检查现场，勿直接重试。'
          : '当前步骤未执行，请检查前置条件。';
        return { ...reply(message, { ...result, ok: false }, evidence ? [resourceLink(evidence)] : []), isError: true };
      }
      if (!preview) return reply('视图操作完成。', result);
      let artifact;
      try {
        artifact = await artifacts.addArtifact({ name: 'feature-preview.png', mime: 'image/png', data: preview });
      } catch {
        return reply('视图操作完成。', { ...result, previewUnavailable: true });
      }
      return reply('视图操作完成。', { ...result, previewRef: artifact.uri }, [resourceLink(artifact)]);
    });
  }

  action('tap', '在当前投屏画面的相对坐标处执行一次点击', point,
    (args, signal) => actions.tap(args, signal), '点击已发送。');

  action('long_press', '在当前投屏画面的相对坐标处执行长按', {
    ...point,
    durationMs: z.number().int().min(350).max(6000).default(600).describe(t('按住时长，单位为毫秒')),
  }, (args, signal) => actions.longPress(args, signal), '长按已发送。');

  action('swipe', '沿屏幕相对坐标轨迹执行持续触控滑动', {
    points: z.array(z.object(point)).min(2).max(64).describe(t('从按下到抬起的路径点')),
    durationMs: z.number().int().min(30).max(10_000).default(300).describe(t('整段滑动时长，单位为毫秒')),
  }, (args, signal) => actions.swipe(args, signal), '滑动已发送。');

  action('keyboard', '根据物理键位注入按键或组合键，例如 ShiftLeft 和 KeyA', {
    keys: z.array(z.string().refine(code => keyCodeFor(code) !== null, t('不支持此物理键位')))
      .min(1).max(8).describe(t('标准 DOM KeyboardEvent.code，包含一个目标键，修饰键放在前面')),
    repeat: z.number().int().min(1).max(20).default(1).describe(t('执行次数')),
  }, (args, signal) => actions.keyboard(args, signal), '键盘输入已发送。');

  action('input_text', '向当前投屏设备上已聚焦的文本框直接输入文字，支持中文', {
    text: z.string().min(1).max(maxInputTextLength).regex(/^[^\0]+$/u, t('文字不能包含空字符'))
      .describe(t('要输入的原始字符串，先点击文本框使其聚焦')),
  }, (args, signal) => actions.inputText(args, signal), '文字输入已发送。');

  action('system_key', '在当前投屏设备上触发系统按键', {
    key: z.enum(['back', 'home', 'recent', 'volumeUp', 'volumeDown', 'power']),
  }, args => actions.systemKey(args.key), '系统按键已发送。');

  add('install_hap', '在明确选择的 USB 设备上安装通过服务上传的已签名 HAP 包', {
    deviceId,
    uploadId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).describe(t('授权上传接口返回的 uploadId')),
  }, async args => {
    const upload = await artifacts.readUpload(args.uploadId);
    if (await actions.installHap(args.deviceId, upload.path) === false) {
      return errorReply(new Error('安装已取消。'));
    }
    return reply('HAP 已安装。', { deviceId: args.deviceId, name: upload.name });
  });

  action('sign_install_capture', '使用桌面客户端的签名流程安装并打开内置投屏采集应用', { deviceId },
    args => actions.signInstallCapture(args.deviceId), '内置投屏采集应用已安装并打开。');

  action('authorize_huawei', '在电脑上打开华为登录页面进行交互式签名授权', {},
    () => actions.authorizeHuawei(), '华为账号已授权。');

  return definitions;
}

module.exports = { createMcpTools };
