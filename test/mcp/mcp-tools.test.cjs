'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createMcpTools } = require('../../desktop/mcp/mcp-tools.cjs');
const { z } = require('zod');

function fixture(overrides = {}) {
  const calls = [];
  const files = [];
  const actions = new Proxy({}, {
    get(_target, name) {
      if (name in overrides) return overrides[name];
      return async (...args) => {
        calls.push([name, ...args]);
        if (name === 'capture') {
          return {
            data: Buffer.from('image bytes'),
            mime: args[0].kind === 'frame' ? 'image/jpeg' : 'video/webm',
            width: 1024, height: 640,
          };
        }
        if (name === 'listDevices') return { devices: [{ id: 'USB-12', label: 'Harmony' }], activeDeviceId: null };
      };
    },
  });
  const artifacts = {
    url: 'http://127.0.0.1:18720/mcp',
    uploadUrl: 'http://127.0.0.1:18720/uploads',
    token: 'SECRET_SESSION_TOKEN',
    async addArtifact({ name, mime, data }) {
      files.push({ name, mime, data });
      return { name, mime, bytes: data.length, uri: 'vibe-testing://artifacts/test',
        url: 'http://127.0.0.1:18720/artifacts/test' };
    },
    async readUpload(id) {
      calls.push(['readUpload', id]);
      if (id !== 'upload-42') throw new Error('上传已失效');
      return { path: '/tmp/staged-package.hap', name: 'demo.hap' };
    },
  };
  const declarations = new Map(createMcpTools(actions, artifacts).map(d => [d.name, d]));
  const invoke = (name, input = {}, extra) => {
    const tool = declarations.get(name);
    assert.ok(tool, 'missing tool ' + name);
    return tool.handler(z.object(tool.inputSchema).strict().parse(input), extra);
  };
  return { declarations, invoke, calls, files };
}

test('help gives the normal device workflow and skill is downloadable without embedding authorization', async () => {
  const { invoke, files } = fixture();
  const help = await invoke('help');
  const overview = JSON.stringify(help);
  assert.equal(help.structuredContent.product, '氛围测试');
  assert.match(overview, /list_devices/);
  assert.match(help.structuredContent.message, /input_text/);
  assert.ok(help.structuredContent.tools.includes('input_text'));
  assert.match(overview, /download_skill/);
  assert.doesNotMatch(overview, /SECRET_SESSION_TOKEN/);
  const downloaded = await invoke('download_skill');
  assert.match(downloaded.structuredContent.message, /vibe-testing-mcp\/SKILL\.md/);
  assert.equal(files[0].name, 'SKILL.md');
  const skill = files[0].data.toString('utf8');
  assert.match(skill, /^---\r?\nname: vibe-testing-mcp\r?\ndescription: Use when /);
  assert.match(skill, /# 氛围测试 MCP/);
  assert.match(skill, /vibe_testing/);
  assert.match(skill, /capture_frame/);
  assert.match(skill, /record_video/);
  assert.match(skill, /`input_text`.*\{"text":"设备设置"\}/);
  assert.match(skill, /resources\/read/);
  assert.match(skill, /uploadId/);
  assert.match(skill, /Authorization/);
  assert.doesNotMatch(skill, /SECRET_SESSION_TOKEN|\/Users\//);
  assert.equal(downloaded.content.at(-1).type, 'resource_link');
  assert.equal(downloaded.content.at(-1).uri, 'vibe-testing://artifacts/test');
});

test('desktop selection is optional and is not inferred from device activity', async () => {
  const { declarations, invoke } = fixture();
  const { structuredContent: help } = await invoke('help');
  assert.equal(declarations.has('get_user_selection'), false);
  assert.equal('userSelection' in help, false);
  assert.equal('get_user_selection' in help.examples, false);
});

for (const locale of ['zh-CN', 'en']) {
  test(`reads live desktop selections without a device and explains draft handling in ${locale}`, async () => {
    let selection = null;
    let selections;
    let reads = 0;
    const tools = createMcpTools({
      listPlugins: () => ({ activeDevice: null }),
      async getUserSelection() { reads++; return { selection, selections }; },
    }, {}, locale);
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    const tool = byName.get('get_user_selection');
    const { structuredContent: help } = await byName.get('help').handler();
    assert.equal(reads, 0);
    assert.ok(help.tools.includes(tool.name));
    assert.equal(byName.has('set_user_selection'), false);
    assert.deepEqual(tool.inputSchema.parse(help.examples[tool.name]), {});
    assert.equal(tool.inputSchema.safeParse({ viewId: 'other' }).success, false);
    for (const term of ['get_user_selection', 'selections', 'region', 'number', 'frameWidth', 'capture_frame',
      'stepIndex', 'checkNumber', 'dirty', 'get_sequence', 'revision']) {
      assert.ok(help.userSelection.includes(term), term);
    }
    const empty = await tool.handler();
    assert.equal(empty.structuredContent.ok, true);
    assert.equal(empty.structuredContent.selection, null);
    assert.deepEqual(empty.structuredContent.selections, []);
    selection = { kind: 'view', viewId: 'home', featureId: 'caption', view: { name: 'Home' } };
    const view = await tool.handler();
    assert.deepEqual(view.structuredContent.selection, selection);
    assert.deepEqual(view.structuredContent.selections, [selection]);
    selection = {
      kind: 'step', sequenceId: 'all', revision: 2, stepIndex: 0, stepNumber: 1, checkIndex: 1, checkNumber: 2,
    };
    const check = { kind: 'text', expected: 'Menu' };
    selection = { ...selection, step: { type: 'assert_frame', checks: [{ kind: 'text', expected: 'Home' }, check] }, check };
    const result = await tool.handler();
    assert.deepEqual(JSON.parse(result.content[0].text).selection, selection);
    selection = { kind: 'step', sequenceId: 'all', stepIndex: 0, stepNumber: 1, dirty: true };
    const draft = await tool.handler();
    assert.deepEqual(draft.structuredContent.selection, selection);
    assert.match(draft.structuredContent.message, locale === 'zh-CN' ? /保存/ : /save/);
    const box = { kind: 'region', number: 4, region: { x: 0.2, y: 0.3, width: 0.4, height: 0.5 },
      frameWidth: 100, frameHeight: 200 };
    selections = [selection, box];
    const mixed = await tool.handler();
    assert.deepEqual(mixed.structuredContent.selection, box);
    assert.deepEqual(mixed.structuredContent.selections, selections);
    assert.deepEqual(JSON.parse(mixed.content[0].text).selections, selections);
    assert.match(mixed.structuredContent.message, locale === 'zh-CN' ? /保存/ : /save/);
    for (const text of [tool.description, help.userSelection, empty.structuredContent.message, view.structuredContent.message]) {
      assert.equal(/\p{Script=Han}/u.test(text), locale === 'zh-CN', text);
    }
    assert.equal(reads, 5);
  });

  test(`downloaded ${locale} skill covers published tools and uses valid automation examples`, async () => {
    let guide;
    const tools = createMcpTools({ sequence() {}, testCase() {}, videoOutput() {}, library() {} }, {
      async addArtifact({ data, name, mime }) {
        guide = data.toString('utf8');
        return { uri: 'vibe-testing://artifacts/guide', name, mime, bytes: data.length };
      },
    }, locale, undefined, { libraryDialog: async () => null });
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    await byName.get('download_skill').handler();
    const missing = tools.filter(tool => !guide.includes('`' + tool.name + '`')).map(tool => tool.name);
    assert.deepEqual(missing, []);
    const examples = new Map();
    for (const [, name, json] of guide.matchAll(/`([a-z_]+)` +`(\{[^`\n]*\})`/g)) {
      assert.ok(byName.has(name), name);
      const schema = byName.get(name).inputSchema;
      const input = JSON.parse(json);
      (schema instanceof z.ZodObject ? schema : z.strictObject(schema)).parse(input);
      if (!examples.has(name)) examples.set(name, []);
      examples.get(name).push(input);
    }
    for (const name of ['execute_step', 'link_views', 'run_test', 'navigate_to_view', 'replay_view_samples']) {
      assert.ok(examples.has(name), 'Missing example for ' + name);
    }
    const { structuredContent: help } = await byName.get('help').handler();
    assert.match(help.videoOutput, /mpegts/);
    assert.match(help.videoOutput, /pureMode=false/);
    assert.match(help.obs, /video_output_obs_detect/);
    assert.equal(/[\u4e00-\u9fff]/.test(help.obs), locale === 'zh-CN');
    assert.equal(/[\u4e00-\u9fff]/.test(help.videoOutput), locale === 'zh-CN');
    assert.equal(/\p{Script=Han}/u.test(help.testCases), locale === 'zh-CN');
    assert.equal(/\p{Script=Han}/u.test(help.libraryManagement), locale === 'zh-CN');
    assert.match(help.libraryManagement, /reusedViews/);
    assert.match(help.libraryManagement, /export_library.*scope=project/);
    for (const name of ['assert_frame', 'run_steps', 'save_sequence', 'run_sequence', 'sequence_status',
      'list_library_items', 'create_library_items', 'remove_library_items', 'clear_library', 'export_library', 'import_library',
      'list_test_cases', 'get_test_case', 'save_test_case', 'run_test_case', 'record_test_case_result', 'list_test_case_runs',
      'video_output_start', 'video_output_set_pure_mode', 'video_output_obs_detect', 'video_output_obs_connect']) {
      assert.deepEqual(examples.get(name)?.[0], help.examples[name], 'Keep the guide and help aligned for ' + name);
    }
    assert.deepEqual(examples.get('video_output_set_pure_mode'), [{ pureMode: true }, { pureMode: false }]);
    const trials = examples.get('run_steps').map(({ steps }) => steps);
    assert.deepEqual(trials[0].map(step => step.type), ['recognize_view', 'assert_frame']);
    assert.deepEqual(trials[1].map(step => step.type), ['recognize_view', 'tap', 'recognize_view', 'assert_frame']);
    for (const step of trials.flat().filter(s => s.type === 'recognize_view')) {
      assert.ok(step.viewId && step.timeoutMs > 0);
    }
    assert.deepEqual(examples.get('save_sequence')[0].steps.map(step => step.type), ['execute_step', 'assert_frame']);
    for (const key of ['caseId', 'assertionSummary', 'lastRun.status', 'revision', 'verified', 'skipped']) {
      assert.ok(guide.includes('`' + key + '`'), 'Missing guidance for ' + key);
    }
    for (const status of ['passed', 'planned', 'not_executed', 'sent_unconfirmed', 'failedIndex']) {
      assert.ok(guide.includes('`' + status + '`'), 'Missing result guidance for ' + status);
    }
  });
}

test('screenshot has compact default arguments, inline image, and a retrievable artifact', async () => {
  const { invoke, calls } = fixture();
  const result = await invoke('capture_frame', { grayscale: true });
  assert.deepEqual(calls, [['capture', { kind: 'frame', quality: 'compressed', grayscale: true }, undefined]]);
  assert.equal(result.structuredContent.width, 1024);
  assert.equal(result.structuredContent.height, 640);
  assert.equal('viewport' in result.structuredContent, false);
  assert.ok(result.content.some(content => content.type === 'image' && content.mimeType === 'image/jpeg'));
  assert.ok(result.content.some(content => content.type === 'resource_link'));
});

test('capture_frame exposes the detected app viewport in normalized frame coordinates', async () => {
  const viewport = { x: 1 / 3, y: 0, width: 1 / 3, height: 1 };
  const { invoke } = fixture({
    async capture() {
      return { data: Buffer.from('image'), mime: 'image/png', width: 1920, height: 1280, viewport };
    },
  });
  const result = await invoke('capture_frame', { quality: 'original' });
  assert.deepEqual(result.structuredContent.viewport, viewport);
});

test('large screenshots and recordings use resources without embedding binary payloads', async () => {
  const { invoke, calls, files } = fixture();
  const large = fixture({
    async capture() {
      return { data: Buffer.alloc(1024 * 1024 + 1), mime: 'image/png', width: 2000, height: 1000 };
    },
  });
  const screenshot = await large.invoke('capture_frame', { quality: 'original' });
  assert.equal(screenshot.content.filter(content => content.type === 'image').length, 0);
  assert.ok(screenshot.content.some(content => content.type === 'resource_link'));
  const video = await invoke('record_video', { quality: 'original', grayscale: true, durationSeconds: 2.5 });
  assert.deepEqual(calls, [['capture', { kind: 'video', quality: 'original', grayscale: true, durationSeconds: 2.5 }, undefined]]);
  assert.equal(files[0].mime, 'video/webm');
  assert.ok(files[0].name.endsWith('.webm'));
  assert.ok(video.content.some(content => content.type === 'resource_link'));
  assert.ok(video.content.every(content => content.type !== 'image'));
  await invoke('record_video', { includeAudio: true, durationSeconds: 1 });
  assert.equal(calls.at(-1)[1].includeAudio, true);
  assert.throws(() => invoke('record_video', { durationSeconds: 1, includeAudio: 'true' }));
});

test('set_keep_awake controls only the active session and reports unavailable devices', async () => {
  const calls = [];
  const { invoke } = fixture({
    async setKeepAwake(enabled) {
      calls.push(enabled);
      return enabled ? { enabled, status: 'enabled', timeoutMs: 3600000 } : { enabled, status: 'disabled' };
    },
  });
  assert.ok((await invoke('help')).structuredContent.tools.includes('set_keep_awake'));
  assert.equal((await invoke('set_keep_awake', { enabled: true })).structuredContent.timeoutMs, 3600000);
  assert.equal((await invoke('set_keep_awake', { enabled: false })).structuredContent.enabled, false);
  assert.throws(() => invoke('set_keep_awake', { enabled: 'true' }));
  assert.throws(() => invoke('set_keep_awake', { enabled: true, deviceId: 'other' }));
  assert.deepEqual(calls, [true, false]);
  const unsupported = fixture({ setKeepAwake: async () => ({ enabled: false, status: 'unavailable' }) });
  const failure = await unsupported.invoke('set_keep_awake', { enabled: true });
  assert.equal(failure.isError, true);
  assert.equal(failure.structuredContent.code, 'KEEP_AWAKE_UNAVAILABLE');
});

test('dispatches connected device, touch, and keyboard operations with exact normalized arguments', async () => {
  const { invoke, calls } = fixture();
  assert.deepEqual((await invoke('list_devices')).structuredContent.devices, [{ id: 'USB-12', label: 'Harmony' }]);
  await invoke('connect', { deviceId: 'USB-12' });
  await invoke('tap', { x: 0, y: 1 });
  await invoke('long_press', { x: 0.25, y: 0.5 });
  const swipe = { points: [{ x: 0.1, y: 0.8 }, { x: 0.1, y: 0.2 }], durationMs: 300 };
  await invoke('swipe', swipe);
  await invoke('keyboard', { keys: ['ShiftLeft', 'KeyA'] });
  await invoke('system_key', { key: 'home' });
  await invoke('disconnect');
  assert.deepEqual(calls, [['listDevices'], ['connect', 'USB-12', undefined], ['tap', { x: 0, y: 1 }, undefined],
    ['longPress', { x: 0.25, y: 0.5, durationMs: 600 }, undefined], ['swipe', swipe, undefined], ['keyboard', { keys: ['ShiftLeft', 'KeyA'], repeat: 1 }, undefined], ['systemKey', 'home'], ['disconnect']]);
});

test('accepts authorized upload handles and keeps local paths out of tool replies', async () => {
  const { invoke, calls } = fixture();
  const result = await invoke('install_hap', { deviceId: 'USB-12', uploadId: 'upload-42' });
  assert.deepEqual(calls, [['readUpload', 'upload-42'], ['installHap', 'USB-12', '/tmp/staged-package.hap']]);
  assert.match(JSON.stringify(result), /demo\.hap/);
  assert.doesNotMatch(JSON.stringify(result), /\/tmp\/staged-package/);
  const expired = await invoke('install_hap', { deviceId: 'USB-12', uploadId: 'expired' });
  assert.equal(expired.isError, true);
  assert.match(expired.content[0].text, /上传已失效/);
  await invoke('sign_install_capture', { deviceId: 'USB-12' });
  await invoke('authorize_huawei');
  assert.deepEqual(calls.slice(-2), [['signInstallCapture', 'USB-12'], ['authorizeHuawei']]);
});

test('rejects bad coordinates, unsupported keys, long captures, and arbitrary file paths', () => {
  const { invoke, calls } = fixture();
  assert.throws(() => invoke('tap', { x: 1.1, y: 0 }));
  assert.throws(() => invoke('swipe', { points: [{ x: 0, y: 0 }], durationMs: 30 }));
  assert.throws(() => invoke('long_press', { x: 0.25, y: 0.5, durationMs: 349 }));
  assert.throws(() => invoke('record_video', { durationSeconds: 61 }));
  assert.throws(() => invoke('keyboard', { keys: ['Unsupported'] }));
  assert.throws(() => invoke('connect', { deviceId: 'USB-12; shell' }));
  assert.throws(() => invoke('install_hap', { deviceId: 'USB-12', uploadId: '/tmp/demo.hap' }));
  assert.equal(calls.length, 0);
});

test('inputs Unicode text as a single action and rejects empty or NUL text', async () => {
  const { invoke, calls } = fixture();
  const { signal } = new AbortController();
  const text = "  绝对演绎 O'Neil\n第二行  ";
  const result = await invoke('input_text', { text }, { signal });
  assert.deepEqual(calls, [['inputText', { text }, signal]]);
  assert.equal(result.structuredContent.ok, true);
  assert.throws(() => invoke('input_text', { text: '' }));
  assert.throws(() => invoke('input_text', { text: '中文\0' }));
  assert.throws(() => invoke('input_text', { text: '字'.repeat(4097) }));
  assert.equal(calls.length, 1);
});

test('routes visual recognition through the shared view service and returns its structured result', async () => {
  const { invoke, calls } = fixture({
    async view(name, args, context) {
      assert.equal(name, 'recognizeView');
      assert.deepEqual(args, { appId: 'game', diagnostics: false });
      assert.equal(typeof context.signal?.aborted, 'boolean');
      return { status: 'matched', viewId: 'daily', frameId: 'new-frame' };
    },
  });
  const { signal } = new AbortController();
  const result = await invoke('recognize_view', { appId: 'game' }, { signal });
  assert.equal(result.structuredContent.viewId, 'daily');
  assert.equal(result.structuredContent.frameId, 'new-frame');
  assert.equal(calls.length, 0);
});


test('passes the MCP request cancellation signal to capture and simulated input', async () => {
  const { invoke, calls } = fixture();
  const { signal } = new AbortController();
  const extra = { signal };
  await invoke('record_video', { durationSeconds: 1 }, extra);
  await invoke('tap', { x: 0, y: 1 }, extra);
  await invoke('long_press', { x: 0, y: 1 }, extra);
  await invoke('swipe', { points: [{ x: 0, y: 1 }, { x: 1, y: 0 }] }, extra);
  await invoke('keyboard', { keys: ['KeyA'] }, extra);
  assert.deepEqual(calls.map(([method, _input, forwarded]) => [method, forwarded === signal]),
    [['capture', true], ['tap', true], ['longPress', true], ['swipe', true], ['keyboard', true]]);
});
