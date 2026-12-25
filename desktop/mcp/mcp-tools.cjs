'use strict';

const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { z } = require('zod');
const { translator, localizeDiagnostic } = require('../shared/i18n.js');
const { viewSchemas, viewTools } = require('../contracts/view-contract.cjs');
const { pluginTools } = require('../contracts/plugin-contract.cjs');
const { sequenceSchemas, sequenceTools } = require('../contracts/sequence-contract.cjs');
const { testCaseSchemas, testCaseTools } = require('../contracts/test-case-contract.cjs');
const { defaultVideoOutputPort, defaultObsPort, videoOutputSchemas, videoOutputTools, obsGuidance } =
  require('../contracts/video-output-contract.cjs');
const { libraryScope } = require('../contracts/library-contract.cjs');
const { managementSchemas, managementTools } = require('../contracts/library-management-contract.cjs');
const input = require('../contracts/input-contract.cjs');
const { visionError } = require('../contracts/errors.cjs');

const inlineFrameLimit = 1024 * 1024;

function sequenceExamples(locale) {
  const en = locale === 'en';
  const checkMenu = { type: 'assert_frame', timeoutMs: 3000, checks: [{
    kind: 'text', caseId: 'C1', expected: en ? 'Notifications' : '通知设置',
    language: en ? 'eng' : 'chi_sim', region: { x: 0.05, y: 0.25, width: 0.9, height: 0.5 },
  }] };
  return {
    assert_frame: { checks: checkMenu.checks },
    run_steps: { steps: [
      { type: 'recognize_view', viewId: '<profileId>', timeoutMs: 3000 },
      checkMenu,
    ] },
    save_sequence: { name: en ? 'Profile menu' : '我的页面入口检查', steps: [
      { type: 'execute_step', linkId: '<homeToProfile>' },
      checkMenu,
    ] },
    run_sequence: { sequenceId: '<sequenceId>', revision: 1, background: true },
    sequence_status: { runId: '<runId>' },
  };
}

function testCaseExamples(locale) {
  const en = locale === 'en';
  const version = { caseId: '<caseId>', revision: 1 };
  return {
    list_test_cases: { query: en ? 'Notifications' : '通知设置', limit: 10 },
    get_test_case: { caseId: version.caseId },
    save_test_case: {
      title: en ? 'Notifications entry' : '通知设置入口',
      preconditions: en ? 'Home is visible' : '已在首页',
      steps: [{
        action: en ? 'Open Profile' : '打开我的页面',
        expectedResult: en ? 'Notifications is visible' : '可见通知设置',
        sequenceId: '<sequenceId>', sequenceRevision: 1,
      }],
    },
    run_test_case: version,
    record_test_case_result: { ...version, results: [{
      status: 'passed', actualResult: en ? 'Notifications was visible on Profile' : '我的页面显示通知设置',
    }] },
    list_test_case_runs: { caseId: version.caseId, limit: 5 },
  };
}

const count = z.number().int().nonnegative();
// Project the desktop response onto public metadata only, including nested counts.
const libraryResults = new Map(libraryScope.options.map(scope => {
  const project = scope === 'project';
  const counts = z.object({
    groups: count, views: count, links: count, sequences: count, ...(project && { testCases: count }),
  });
  return [scope, z.object({
    scope: z.literal(scope), counts, skipped: counts.optional(), renamed: counts.optional(),
    digest: z.string().regex(/^[a-f0-9]{64}$/i), ...(project && { staleBindings: count }),
  })];
}));
const libraryErrors = new Set(['BUSY', 'INVALID_ARGUMENT', 'LIBRARY_INVALID', 'LIBRARY_REFERENCE_MISSING', 'LIBRARY_CHANGED',
  'LIBRARY_TOO_LARGE', 'LIBRARY_FILE_EXISTS', 'LIBRARY_PATH_INVALID', 'LIBRARY_IO_FAILED',
  'TEST_CASE_CORRUPT', 'TEST_CASE_STORE_FAILED', 'LINK_CONFLICT', 'LIMIT_REACHED']);

function resourceLink(artifact) {
  return {
    type: 'resource_link',
    uri: artifact.uri,
    name: artifact.name,
    mimeType: artifact.mime,
    size: artifact.bytes,
  };
}

// Never inspect a client-supplied directory before the desktop user accepts it.
function installDirectory(input) {
  const directory = path.normalize(input);
  if (!path.isAbsolute(input) || directory === path.parse(directory).root ||
      /^[\\/]{2}/.test(input) || /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(input) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(input))) {
    throw visionError('INVALID_ARGUMENT', '请提供氛围测试所在电脑上的本地插件绝对目录');
  }
  return directory;
}

function createPluginCommands(actions, confirmPluginChange) {
  let waiting = false;
  return async (method, input, signal) => {
    const parsed = viewSchemas[method].safeParse(input);
    if (!parsed.success) throw visionError('INVALID_ARGUMENT', '插件参数无效');
    const args = parsed.data;
    if (method === 'installPlugin') args.directory = installDirectory(args.directory);
    if (method === 'removePlugin' && !actions.listPlugins().plugins.some(p => p.id === args.id && p.source === 'installed')) {
      throw visionError('INVALID_PLUGIN', '仅允许卸载本地安装的插件');
    }
    if (method === 'installPlugin' || method === 'removePlugin') {
      if (!confirmPluginChange) throw visionError('PLUGIN_APPROVAL_REQUIRED', '此操作需要氛围测试桌面端确认');
      if (waiting) throw visionError('PLUGIN_BUSY', '请先处理已有的插件确认请求');
      waiting = true;
      let accepted;
      try {
        accepted = await confirmPluginChange({ method, ...args }, signal);
      } catch {
        accepted = false;
      } finally {
        waiting = false;
      }
      if (accepted !== true || signal?.aborted) throw visionError('CANCELLED', '插件操作已取消');
    }
    try {
      return await actions.view(method, args, { signal });
    } catch (error) {
      if (signal?.aborted || error.code === 'CANCELLED') throw visionError('CANCELLED', '插件操作已取消');
      if (error.code === 'INVALID_PLUGIN') throw error;
      throw visionError('PLUGIN_OPERATION_FAILED', '插件操作失败，请在桌面端检查插件配置和文件权限');
    }
  };
}

function createMcpTools(actions, artifacts, locale = 'zh-CN', serviceSignal, { confirmPluginChange, libraryDialog } = {}) {
  const definitions = [];
  const t = translator(locale);
  const hasHost = Object.hasOwn(actions, 'listPlugins');
  const hasSelection = Object.hasOwn(actions, 'getUserSelection') && typeof actions.getUserSelection === 'function';
  const hasSequences = Object.hasOwn(actions, 'sequence') && typeof actions.sequence === 'function';
  const hasTestCases = Object.hasOwn(actions, 'testCase') && typeof actions.testCase === 'function';
  const hasVideoOutput = Object.hasOwn(actions, 'videoOutput') && typeof actions.videoOutput === 'function';
  const hasLibraryDialog = typeof libraryDialog === 'function';
  const hasManagement = Object.hasOwn(actions, 'library') && typeof actions.library === 'function';
  const libraryScopes = locale === 'en'
    ? 'scope=project includes test cases and bindings, views and sequences without run history. scope=all (default) includes views and sequences only. scope=sequences includes sequences and the views they depend on.'
    : 'scope=project 总导出或总导入测试用例、绑定、视图库和步骤，不含执行记录。默认 scope=all 仅包含视图库和步骤。scope=sequences 包含步骤及其依赖的视图。';
  // The device provider stays fixed for the lifetime of the MCP server.
  const provider = hasHost ? actions.listPlugins().activeDevice : 'harmony.usb';
  const harmony = provider === 'harmony.usb';
  const optionalActions = {
    connect: 'connect', disconnect: 'disconnect', tap: 'tap', long_press: 'longPress',
    swipe: 'swipe', keyboard: 'keyboard', input_text: 'inputText', system_key: 'systemKey',
  };
  const validateKey = (Object.hasOwn(actions, 'validateKeyCode') && actions.validateKeyCode) || (code =>
    /^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Arrow(?:Up|Down|Left|Right)|Enter|Escape|Tab|Backspace|Space|(?:Shift|Meta|Control|Alt)(?:Left|Right))$/.test(code));
  const skillPath = path.join(__dirname, '../mcp-skill', locale === 'en' ? 'SKILL.en.md' : 'SKILL.md');
  const deviceId = z.string().regex(/^[a-zA-Z0-9][\w.-]{0,159}$/)
    .describe(t('list_devices 返回的设备 id'));
  const point = {
    x: input.point.x.describe(t('横坐标比例，左边缘为 0')),
    y: input.point.y.describe(t('纵坐标比例，上边缘为 0')),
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
    if (actions.supportedActions instanceof Set && optionalActions[name] &&
        !actions.supportedActions.has(optionalActions[name])) return;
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

  const deviceGuide = harmony
    ? '先调用 list_devices 核对用户明确选定的 USB 设备。在设备上的「氛围测试采集端」点击「开启投屏」，再用设备 ID 调用 connect 并同意系统录屏授权。用 capture_frame 检查画面。点击文本框后，用 input_text 直接输入中文等文字，用 keyboard 发送 Enter 等物理按键。调用 download_skill 获取详细用法。'
    : provider ? '先调用 list_devices 查找用户指定的设备，再用设备 ID 调用 connect。用 capture_frame 检查画面，用 recognize_view 获取识别结果。'
      : '请先通过 install_plugin 安装设备插件，或用 set_plugin_enabled 启用已有设备插件，重启后调用 list_devices。';
  const libraryGuide = locale === 'en'
    ? 'See libraryManagement for offline tasks. Use download_skill and follow only the tools listed in help.tools. Only device tasks require this setup. '
    : '库管理可离线进行，见 libraryManagement。用 download_skill 查阅指南，以 help.tools 列出的工具为准。执行设备任务时，';
  add('help', '查看氛围测试的设备连接、画面采集、视图识别和插件用法', {}, () => reply(
    hasManagement ? libraryGuide + t(deviceGuide) : deviceGuide,
    {
      product: t('氛围测试'),
      tools: definitions.map(tool => tool.name),
      ...(hasSelection && {
        userSelection: locale === 'en'
          ? 'Call get_user_selection first for desktop references. Read selections in order. The legacy selection is only the last valid item or null. Ask the user to select any missing targets. For kind=region, number identifies the box. Its region uses x, y, width and height normalized to the full frame (frameWidth × frameHeight), measured from the top left. Use capture_frame to verify the current screen before acting. A box alone does not authorize a tap. stepIndex and checkIndex start at 0. stepNumber and checkNumber start at 1. For dirty items, wait for the user to save and read again. Verify edits with get_view_details or get_sequence. Check revision and preserve other steps in save_sequence.'
          : '用户提到选中项时先调用 get_user_selection。按顺序读取 selections，旧字段 selection 只返回最后一个有效项或 null。目标缺失时请用户重新选择。kind=region 时，number 为标记框编号，region 的 x、y、width、height 以整帧（frameWidth × frameHeight）左上角为原点归一化。操作前用 capture_frame 核对当前画面，标记框不代表点击授权。stepIndex 和 checkIndex 从 0 开始，stepNumber 和 checkNumber 从 1 开始。dirty 为 true 时只提供标识和位置，等用户保存后重新读取。修改前用 get_view_details 或 get_sequence 核对目标。调用 save_sequence 时核对 revision，保留其他步骤。',
      }),
      ...(hasVideoOutput && {
        obs: locale === 'en'
          ? 'Use video_output_obs_detect to check local OBS without changing scenes. obsPort is the WebSocket port (default 4455). Only when ready and explicitly authorized may you call video_output_obs_connect for the selected device. It starts output as needed and adds or reuses a Media Source in the current program scene. In OBS, enable the server and authentication under Tools → WebSocket Server Settings. Enter passwords only in the Vibe Testing desktop app. For busy or unsupported OBS, use manual setup. Check the scene before retrying an interrupted request.'
          : '先用 video_output_obs_detect 只读检测本机 OBS。obsPort 为 WebSocket 端口，默认 4455。仅在 ready 且用户明确授权后，才可对选定设备调用 video_output_obs_connect。它会按需启动输出，在当前节目场景添加或复用媒体源。在 OBS「工具 → WebSocket 服务器设置」开启服务和身份认证，密码仅在氛围测试桌面端输入。OBS 忙碌或不支持时改为手动配置。请求中断后先核对场景再重试。',
        videoOutput: locale === 'en'
          ? 'Check video_output_status first. Share only on request with video_output_start using the selected activeDeviceId as deviceId. Local apps can read shared tracks without a token. Manual OBS setup needs no WebSocket. In Media Source, clear Local File, paste url into Input and set Input Format to mpegts. Check ready and clients. Only set pureMode=true on request. This pauses local preview, screenshots, recognition and recording. Omission preserves the mode and defaults to false on new streams. Restore preview with video_output_set_pure_mode and pureMode=false or stop your stream with video_output_stop.'
          : '先查 video_output_status。用户要求共享时，将选定的 activeDeviceId 作为 deviceId 传给 video_output_start。本机应用无需令牌即可读取所选音视频轨。手动接入 OBS 无需 WebSocket。在媒体源取消「本地文件」，将 url 填入「输入」，「输入格式」填 mpegts。查看 ready 和 clients。仅在用户要求纯净模式时设 pureMode=true，会暂停本地预览、截图、识别和录像。省略时沿用当前模式，新输出默认关闭纯净模式。输出期间调用 video_output_set_pure_mode 传 pureMode=false 可恢复预览，停止本次输出用 video_output_stop 也会恢复预览。',
        audio: locale === 'en'
          ? 'Enable Capture device audio on the device before mirroring for local playback without OBS. Check audioAvailable and audioReceived via video_output_status. video_output_set_monitor controls local volume (0–100) and mute only. Output-only mode pauses local playback. New streams and recordings are silent unless requested. Only when authorized and available, pass includeAudio=true to video_output_start, video_output_obs_connect or record_video.'
          : '设备上开启「采集设备内部声音」后重新投屏，电脑即可直接播放，无需 OBS。查 video_output_status 的 audioAvailable 和 audioReceived。video_output_set_monitor 仅调电脑音量（0 至 100）或静音。纯净模式暂停电脑播放。新输出与录像默认无声，仅在用户要求且有音频时向 video_output_start、video_output_obs_connect 或 record_video 传 includeAudio=true。',
      }),
      ...(hasLibraryDialog && {
        libraryUsage: locale === 'en'
          ? 'Use export_library or import_library for a single SQLite file. ' + libraryScopes + ' For projects, staleBindings counts invalid sequence bindings. Review these before running cases. The user selects the file on the desktop and confirms a preview before merging. Never send a file path.'
          : '用 export_library 导出或 import_library 导入单个 SQLite 文件。' + libraryScopes + '总导出和总导入返回 staleBindings 失效绑定数，执行前应核对并重新绑定。由用户在桌面端选择文件，导入时预览并确认后合并。请勿传文件路径。',
      }),
      ...(hasManagement && {
        libraryManagement: (locale === 'en'
          ? 'No device required. Page through list_library_items by scope (testCases, views, sequences). Use items[].id for caseIds, viewIds or sequenceIds. ' +
            'create_library_items saves 1–200 records together or none on error. Omit each new record’s own ID and revision. Same-name views in the same app appear in reusedViews. Duplicate case and sequence names create new records. Check saved IDs before binding. ' +
            'remove_library_items takes 1–1000 IDs. clear_library clears an entire scope regardless of search, or project for all three. Both default to a read-only preview. Review counts, examples and affected (retained sequences and cases with broken references). Only with explicit approval of this scope, repeat the same request with dryRun=false and its digest. On LIBRARY_CHANGED, preview and confirm again.'
          : '无需设备。用 list_library_items 按 scope（testCases、views、sequences）分页查询，items[].id 对应 caseIds、viewIds 或 sequenceIds。' +
            'create_library_items 每次新建 1–200 项，不传记录自身 ID 或版本，出错则整批不写入。同应用同名视图会复用并列在 reusedViews，同名用例和步骤序列仍会新建。绑定前核对已保存的 ID。' +
            'remove_library_items 接受 1–1000 个 ID。clear_library 清空整个指定库或用 project 清空三库，不受搜索条件限制。两者默认只预览。检查 counts、examples 和 affected（保留但引用失效的序列和用例）。仅在用户明确同意该范围后，原参数追加 dryRun=false 和预览 digest 提交。遇 LIBRARY_CHANGED 重新预览并确认。') +
          (hasLibraryDialog ? (locale === 'en'
            ? ' Offer a backup with export_library scope=project before deletion. Exports exclude run history.'
            : '删除前建议用 export_library 的 scope=project 总导出备份，导出不含执行记录。') : ''),
      }),
      ...(hasTestCases && {
        testCases: locale === 'en'
          ? 'Search with list_test_cases and inspect get_test_case, including kind=testCase selections. Save steps with action and expectedResult. Bind sequenceId and sequenceRevision for automation. Verify prerequisites, the device and every sequence before run_test_case. Each sequence must end with assert_frame, recognize_view with viewId, or execute_step with linkId. Handle postconditions yourself. Only passed confirms success. Record actual manual observations with record_test_case_result. Read list_test_case_runs for history.'
          : '用 list_test_cases 检索，按 caseId 用 get_test_case 读取，包括 kind=testCase 的选中项。每步保存 action 与 expectedResult。自动执行需逐步绑定 sequenceId 和 sequenceRevision。先核对设备、前置条件及每条序列，再调用 run_test_case。序列需以 assert_frame、指定 viewId 的 recognize_view 或带 linkId 的 execute_step 结束。自行处理后置条件。仅 passed 表示通过。人工实测用 record_test_case_result 记录，历史用 list_test_case_runs 查询。',
      }),
      ...(hasSequences && {
        sequenceGuide: locale === 'en'
          ? 'Check list_sequences and get_sequence for a reusable sequence. Inspect list_views and get_view_details. To verify a known screen, use a recognize_view step with viewId and timeoutMs. For a registered transition, execute_step with linkId already checks both ends. If you must tap coordinates, verify the source and wait for the expected destination. Use assert_frame for business expectations only. It does not search the view library. Replace example IDs, revision and regions before use.'
          : '先用 list_sequences 和 get_sequence 查找可复用的序列，再用 list_views 和 get_view_details 核对页面与跳转。检查已知页面用 recognize_view 步骤，指定 viewId 和 timeoutMs。已有可执行跳转时，execute_step 带 linkId 会验证起点和终点。必须用坐标点击时，先核对起点，再等待预期页面。业务预期用 assert_frame，它不会查询视图库。示例 ID、版本和区域需按实际情况替换。',
        sequences: locale === 'en'
          ? 'run_steps executes 1–128 steps immediately. It has no dryRun. After review, save_sequence stores the same steps without running them. For later runs call run_sequence with sequenceId and revision. For background=true, poll sequence_status by runId and inspect lastRun.status. Use stop_sequence to cancel. Raw inputs confirm dispatch only. Check the screen before retrying sent_unconfirmed.'
          : 'run_steps 会立即执行 1 至 128 步，不支持 dryRun。核对后用 save_sequence 保存同一份 steps，保存不会执行。下次用 sequenceId 和 revision 调用 run_sequence。后台运行传 background=true，按 runId 调用 sequence_status 查看 lastRun.status，或用 stop_sequence 取消。原始输入只确认已发送，遇到 sent_unconfirmed 先检查现场，勿直接重试。',
        assertions: locale === 'en'
          ? 'Use assert_frame directly or as a step. Group 1–16 text or color checks on one frame. Regions use screen fractions from 0 to 1. Reuse a region to share OCR. Add caseId per check. timeoutMs retries observation only. Failure stops the run. Inspect checks for expected, actual and reason, plus assertionSummary and zero-based failedIndex. Read evidenceRef with resources/read when available.'
          : 'assert_frame 可单独调用或作为步骤。在同一帧检查 1 至 16 项文字或颜色，区域为 0 至 1 的屏幕比例。相同区域可复用 OCR。用 caseId 关联用例。timeoutMs 只重试观察。断言失败即停，查看 checks 中的 expected、actual 和 reason。运行结果含 assertionSummary，failedIndex 从 0 开始。若有 evidenceRef，可用 resources/read 读取。',
      }),
      ...(hasHost && {
        plugins: actions.listPlugins(),
        pluginUsage: locale === 'en'
          ? 'Use list_plugins to check active (now) and enabled (next launch). install_plugin takes an absolute folder on the desktop host. Installation and remove_plugin require desktop approval. Use set_plugin_enabled for trusted plugins. If restartRequired, restart the desktop app and reconnect. For recognize_view, pass active context/view IDs in plugins ([] for visual only), and pluginOptions keyed by ID.'
          : 'list_plugins 查看 active（当前运行）和 enabled（下次启动）。install_plugin 传氛围测试所在电脑的插件绝对目录，安装和 remove_plugin 需桌面确认。set_plugin_enabled 切换已有插件。restartRequired 为真时重启桌面端并重新连接。recognize_view 的 plugins 可指定运行中的上下文或视图插件 ID，[] 仅看画面，pluginOptions 按 ID 提供参数。',
      }),
      testing: t('先用 link_views 登记带 targetId 的跳转，再传 linkId 调用 execute_step 或 run_test。仅 passed 表示验证通过。sent_unconfirmed 表示可能已点击，请检查现场，勿重复提交。navigate_to_view 可用 dryRun=true 先查看路径。'),
      examples: {
        ...(hasSelection && { get_user_selection: {} }),
        ...(hasVideoOutput && {
          video_output_obs_detect: { obsPort: defaultObsPort },
          video_output_obs_connect: { deviceId: 'USB-12', obsPort: defaultObsPort },
          video_output_start: { deviceId: 'USB-12', port: defaultVideoOutputPort },
          video_output_set_pure_mode: { pureMode: true },
          video_output_set_monitor: { volume: 60, muted: false },
        }),
        ...(hasLibraryDialog && {
          export_library: { scope: 'project' },
          import_library: { scope: 'project' },
        }),
        ...(hasManagement && {
          list_library_items: { scope: 'testCases', limit: 20, offset: 0 },
          create_library_items: { views: [
            { appId: 'example.app', name: locale === 'en' ? 'Home' : '首页' },
            { appId: 'example.app', name: locale === 'en' ? 'Profile' : '我的' },
          ] },
          remove_library_items: { caseIds: ['<caseId>'], dryRun: true },
          clear_library: { scope: 'sequences', dryRun: true },
        }),
        ...(hasSequences && sequenceExamples(locale)),
        ...(hasTestCases && testCaseExamples(locale)),
        ...(hasHost && {
          install_plugin: { directory: process.platform === 'win32' ? 'C:\\plugins\\example' : '/path/to/plugin' },
          set_plugin_enabled: { id: 'harmony.tree', enabled: true },
          recognize_view: { plugins: ['harmony.tree'] },
        }),
        execute_step: { fromViewId: '<source>', action: { type: 'tap', targetId: '<button>' }, expect: { viewId: '<destination>' } },
        run_test: { steps: [{ linkId: '<link>' }] },
        replay_view_samples: { samples: [{ frameRef: '<artifact.uri>', expectedViewId: '<view>' }] },
      },
      samples: t('只在需要长期保留时用 save_view_sample 保存完整截图。复测可用 sampleId，临时截图用完后请调用 release_artifacts。'),
      ...(harmony && {
        keepAwake: t('投屏时默认尝试临时常亮。调用 set_keep_awake 可切换，断开时恢复，不会解锁设备。'),
        upload: { url: artifacts.uploadUrl, method: 'POST', filenameHeader: 'X-Filename', contentType: 'application/octet-stream' },
      }),
      artifactDownload: t('小文件可用 resources/read 读取 artifact.uri，较大视频请用与 MCP 相同的 Bearer 授权下载 artifact.url。'),
      visualRecognition: t('先用 recognize_view 查询按相似度排序的 matches。出现多个候选或 needsReview 时，用截图和候选描述复核。确认加载页或 Logo 页后，按 retryAfterMs 等待再识别。'),
      viewSearch: t('viewport 为应用窗口在整帧中的归一化范围。region、searchRegion 和点击坐标仍相对整帧。固定标签用 params.searchMode=local，移动目标用 auto。绿色与灰色状态可用彩色模板 params.colorWeight=0.5。识别时可临时传 searchMode，diagnostics=true 可查看各特征的 searchStage。'),
    },
  ));

  add('release_artifacts', '释放已用完的截图、预览或录像等临时文件，使用 artifact.uri，重复释放无影响', {
    uris: z.array(z.string().min(1).max(200)).min(1).max(64)
      .describe(t('仅接受本服务的 artifact.uri，不接受文件路径、下载网址或上传标识')),
  }, async ({ uris }) => reply('已处理临时文件释放请求。', await artifacts.releaseArtifacts(uris)));

  if (harmony || hasManagement) add('download_skill', '下载氛围测试的 Agent 使用说明 SKILL.md', {}, async () => {
    const artifact = await artifacts.addArtifact({
      name: 'SKILL.md', mime: 'text/markdown', data: await readFile(skillPath),
    });
    return reply('下载后保存为 vibe-testing-mcp/SKILL.md。', { artifact }, [resourceLink(artifact)]);
  });

  if (hasSelection) {
    add('get_user_selection', '只读查询用户选中的测试用例、视图、序列、步骤、断言检查项和编号标记框，无需连接设备', z.strictObject({}), async () => {
      const result = await actions.getUserSelection();
      const selections = result.selections ?? (result.selection ? [result.selection] : []);
      const selection = selections.at(-1) ?? null;
      const message = !selection ? '桌面端当前没有选中项。'
        : selections.some(item => item.dirty) ? '选中项有未保存的更改，请等用户保存后重新读取。' : '已读取用户选中项。';
      return reply(message, { selection, selections });
    });
  }

  add('list_devices', '列出当前设备插件发现的设备和正在投屏的设备', {}, async () => {
    const { devices, activeDeviceId } = await actions.listDevices();
    return reply('已查询设备。', { devices, activeDeviceId });
  });

  add('connect', '连接用户指定的设备，按设备提示完成授权', { deviceId }, async (args, signal) => {
    const result = await actions.connect(args.deviceId, signal);
    return reply('已连接投屏会话。', { deviceId: args.deviceId, ...(result?.screen ? { screen: result.screen } : {}) });
  });

  action('disconnect', '断开当前投屏会话', {},
    () => actions.disconnect(), '已断开投屏会话。');

  if (harmony) add('set_keep_awake', '设置当前投屏会话的临时常亮，断开时恢复', {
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
    includeAudio: z.boolean().optional().describe(t('仅在用户要求时录入设备内部声音，默认关闭')),
  }, (args, signal) => capture('video', args, signal));

  if (hasVideoOutput) {
    for (const [tool, method, description] of videoOutputTools) {
      add(tool, description, videoOutputSchemas[method], async (args, signal) => {
        const result = await actions.videoOutput(method, args, { signal });
        if (method === 'videoOutputObsDetect') return reply(obsGuidance(result.state) ?? '已检测本机 OBS。', result);
        if (method === 'videoOutputObsConnect') {
          if (result.state === 'connected') return reply('已接入 OBS。', result);
          const hint = obsGuidance(result.state) ?? obsGuidance('failed');
          return { ...reply(hint, { ...result, ok: false }), isError: true };
        }
        const message = method === 'videoOutputStart' ? '已开启本机视频输出。'
          : method === 'videoOutputSetPureMode' ? '已更新纯净模式。'
          : method === 'videoOutputSetMonitor' ? '已更新电脑播放音量。'
          : method === 'videoOutputStop' ? '已停止本机视频输出。' : '已查询视频输出。';
        return reply(message, result);
      });
    }
  }

  if (hasHost) {
    const command = createPluginCommands(actions, confirmPluginChange);
    for (const [tool, method, description] of pluginTools) {
      add(tool, description, viewSchemas[method].shape, async (args, signal) => {
        const result = await command(method, args, signal);
        const message = method === 'listPlugins' ? '已查询插件。'
          : result.restartRequired ? '已保存插件设置，请重启氛围测试后重新连接 MCP。' : '已保存插件设置。';
        return reply(message, result);
      });
    }
  }

  async function saveObservation(frame) {
    const { width, height, frameId, capturedAt, sessionId, grayscale } = frame;
    const { data, mime } = await require('../core/vision/view-pixels.cjs').encodedFrame(frame);
    const artifact = await artifacts.addArtifact({
      name: mime === 'image/jpeg' ? 'observation.jpg' : 'observation.png', data, mime,
      frame: { frameId, capturedAt, sessionId, grayscale, width, height },
    });
    return artifact;
  }

  if (hasLibraryDialog) {
    const en = locale === 'en';
    const libraryOptions = z.strictObject({ scope: libraryScope.default('all').describe(libraryScopes) });
    async function transfer(method, args, signal) {
      const options = libraryOptions.safeParse(args);
      if (!options.success) throw visionError('INVALID_ARGUMENT', en ? 'Invalid library scope.' : '导入导出范围无效。');
      let result;
      try {
        result = await libraryDialog(method, options.data.scope, signal);
        if (result !== null) result = libraryResults.get(options.data.scope).parse(result);
      } catch (error) {
        if (signal?.aborted || error?.code === 'CANCELLED') throw visionError('CANCELLED', '操作已取消。');
        const code = libraryErrors.has(error?.code) ? error.code : 'LIBRARY_IO_FAILED';
        throw visionError(code, en ? 'Library operation failed. Check the desktop app.' : '导入导出失败，请在桌面端查看详情。');
      }
      if (result === null) throw visionError('CANCELLED', '操作已取消。');
      if (method === 'exportLibrary') return reply(en ? 'Library exported.' : '已导出。', result);
      if (!Object.values(result.counts).some(Boolean)) {
        return reply(en ? 'No new items to merge.' : '没有需要合并的新增数据。', result);
      }
      return reply(en ? 'Library merged.' : '已导入并合并。', result);
    }
    const exportDescription = en
      ? 'Export to a single desktop-selected SQLite file. Set scope=project to include test cases with views and sequences.'
      : '在桌面端选择单个 SQLite 文件。总导出用 scope=project，包含测试用例、视图库和步骤。';
    const importDescription = en
      ? 'Merge a SQLite file after desktop preview and confirmation. Use scope=project for cases, views and sequences. Check staleBindings before running.'
      : '在桌面端选择 SQLite 文件，预览并确认后合并。总导入用 scope=project，包含测试用例、视图库和步骤。执行前检查 staleBindings。';
    add('export_library', exportDescription, libraryOptions, (args, signal) => transfer('exportLibrary', args, signal));
    add('import_library', importDescription, libraryOptions, (args, signal) => transfer('importLibrary', args, signal));
  }

  if (hasManagement) {
    // Only publish management methods. File transfer keeps its native picker
    // and must never accept a path through MCP.
    const en = locale === 'en';
    for (const [tool, method, description] of managementTools) {
      add(tool, description, managementSchemas[method], async (args, signal) => {
        const result = await actions.library(method, args, { signal });
        if (method === 'listLibraryItems') return reply(en ? 'Library items listed.' : '已获取库条目。', result);
        if (method === 'createLibraryItems') return reply(en ? 'Batch created.' : '已批量新建。', result);
        if (result.dryRun) {
          return reply(en
            ? 'Preview only. Check counts and affected references. After user approval, repeat with dryRun=false and this digest.'
            : '仅预览。核对删除数量和受影响的引用，用户同意后原参数追加 dryRun=false 和本次 digest 提交。', result);
        }
        return reply(en ? 'Deletion completed.' : '删除完成。', result);
      });
    }
  }

  if (hasTestCases) {
    for (const [tool, method, description] of testCaseTools) {
      add(tool, description, testCaseSchemas[method], async (args, signal) => {
        let evidence;
        const result = await actions.testCase(method, args, {
          signal, serviceSignal,
          async saveEvidence(frame) {
            evidence = await saveObservation(frame);
            return evidence.uri;
          },
        });
        // Recording a failed manual observation is itself a successful write.
        if (method !== 'runTestCase') return reply('测试用例库操作完成。', result);
        const failed = result.status !== 'passed';
        const message = result.historySaved === false ? '用例已执行，但历史写入失败。请核对返回结果，勿直接重试。'
          : result.status === 'sent_unconfirmed' ? '操作可能已发送，结果未确认。请检查现场，勿直接重试。'
          : failed ? '测试用例未通过，请检查逐步实测结果。' : '测试用例通过。';
        const response = reply(message, { ...result, ok: !failed }, evidence ? [resourceLink(evidence)] : []);
        return failed ? { ...response, isError: true } : response;
      });
    }
  }

  if (hasSequences) {
    for (const [tool, method, description] of sequenceTools) {
      // A raw shape lets the SDK silently strip unknown options before execution.
      add(tool, description, sequenceSchemas[method], async (args, signal) => {
        let evidence;
        const result = await actions.sequence(method, args, {
          signal, serviceSignal,
          async saveEvidence(frame) {
            evidence = await saveObservation(frame);
            return evidence.uri;
          },
        });
        const assertion = method === 'assertFrame';
        if (!assertion && method !== 'runSequence' && method !== 'runSteps') return reply('步骤序列操作完成。', result);
        if (result.status === 'running') return reply('步骤序列已在后台启动。', result);
        if (result.status === 'passed') return reply(assertion ? '画面断言通过。' : '步骤序列已执行完成。', result);
        const message = assertion ? '画面断言未通过，请检查预期、实测和原因。'
          : result.status === 'sent_unconfirmed' ? '操作可能已发送，结果未确认。请检查现场，勿直接重试。'
            : '步骤序列已停止，请检查失败位置和原因。';
        return { ...reply(message, { ...result, ok: false }, evidence ? [resourceLink(evidence)] : []), isError: true };
      });
    }
  }

  for (const [tool, method, description] of viewTools) {
    add(tool, description, viewSchemas[method].shape, async (args, signal) => {
      let evidence;
      const { preview, ...result } = await actions.view(method, args, {
        signal, readFrame: uri => artifacts.readFrame(uri),
        async saveEvidence(frame) {
          evidence = await saveObservation(frame);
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
    durationMs: input.pressDuration.describe(t('按住时长，单位为毫秒')),
  }, (args, signal) => actions.longPress(args, signal), '长按已发送。');

  action('swipe', '沿屏幕相对坐标轨迹执行持续触控滑动', {
    points: input.trajectory.describe(t('从按下到抬起的路径点')),
    durationMs: input.swipeDuration.describe(t('整段滑动时长，单位为毫秒')),
  }, (args, signal) => actions.swipe(args, signal), '滑动已发送。');

  action('keyboard', '根据物理键位注入按键或组合键，例如 ShiftLeft 和 KeyA', {
    keys: z.array(z.string().refine(validateKey, t('不支持此物理键位')))
      .min(1).max(8).describe(t('标准 DOM KeyboardEvent.code，包含一个目标键，修饰键放在前面')),
    repeat: z.number().int().min(1).max(20).default(1).describe(t('执行次数')),
  }, (args, signal) => actions.keyboard(args, signal), '键盘输入已发送。');

  action('input_text', '向当前投屏设备上已聚焦的文本框直接输入文字，支持中文', {
    text: z.string().min(1).max(Number.isInteger(actions.maxInputTextLength) ? actions.maxInputTextLength : 4096)
      .regex(/^[^\0]+$/u, t('文字不能包含空字符'))
      .describe(t('要输入的原始字符串，先点击文本框使其聚焦')),
  }, (args, signal) => actions.inputText(args, signal), '文字输入已发送。');

  action('system_key', '在当前投屏设备上触发系统按键', {
    key: input.systemKey,
  }, args => actions.systemKey(args.key), '系统按键已发送。');

  if (!harmony) return definitions;

  add('install_hap', '在明确选择的 USB 设备上安装通过服务上传的已签名 HAP 包', {
    deviceId,
    uploadId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).describe(t('授权上传接口返回的 uploadId')),
  }, async (args, signal) => {
    const upload = await artifacts.readUpload(args.uploadId);
    signal?.throwIfAborted();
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
