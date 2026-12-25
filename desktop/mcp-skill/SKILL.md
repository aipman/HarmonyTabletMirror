---
name: vibe-testing-mcp
description: Use when an agent needs to operate a USB-connected HarmonyOS device through 氛围测试 (Vibe Testing), send its screen to local OBS Studio, manage views, sequences and test cases offline or in bulk, run pinned regression sequences, record results, capture evidence, or deploy a signed HAP.
---

# 氛围测试 MCP

把自然语言目标转成可复现的检查。核实起始视图，仅探索用户授权的路径，验证通过后保存操作和断言。后续回归优先复用步骤。预期界面没有出现时，先保留证据并报告失败检查，再决定能否重试。

管理本地库无需连接设备。先查 `help` 列出的可用工具，只有对应工具已提供时才使用设备相关章节。

## 建立真机连接

使用当前连接的氛围测试服务。默认 MCP 名称为 `vibe_testing`，外部客户端可能使用其他别名。在桌面会话中只使用本会话的专用服务。先调用 `help`，若有 `read_skill_section` 可按章节读取。外部客户端可用 `download_skill` 获取本指南，保存为 `vibe-testing-mcp/SKILL.md`。不要把令牌写入技能文件、测试步骤或报告。

1. 接入外部客户端时，在桌面软件右下角勾选「启用 MCP 服务」，使用「一键复制提示词接入 Agent」获取当前地址与授权。将 MCP 传输方式设为 Streamable HTTP，并在请求中使用 `Authorization: Bearer <TOKEN>`。端口或监听地址改变后，在桌面重新复制接入信息。
2. 先调用 `help` 核对工具列表和上传地址。调用 `list_devices` 获取设备 ID 和当前投屏的 `activeDeviceId`，根据用户指定的目标选择设备。存在多台设备且目标不明时，请用户明确设备。
3. 确认设备已授权 USB 调试。在鸿蒙设备打开「氛围测试采集端」，点击「开启投屏」，按提示同意系统录屏授权。用 `connect` 连接设备。桌面已有同一设备的画面时，可直接调用采集或控制工具。
4. 用 `list_devices` 再核对 `activeDeviceId`。只操作用户明确选中的设备。投屏默认尝试临时常亮，用 `set_keep_awake` `{"enabled":true}` 切换，关闭传 `false`。结束时先 `disconnect` 再拔线，便于恢复原有熄屏设置。常亮不会解锁设备。

## 采集画面

| 工具 | 参数 | 结果 |
| --- | --- | --- |
| `capture_frame` | `quality` 取 `compressed` 或 `original`，`grayscale` 是布尔值 | 压缩 JPEG 或原始投屏尺寸 PNG。小图随工具结果返回，也可以下载文件 |
| `record_video` | `durationSeconds` 为 1 至 60 秒，可指定相同的 `quality` 和 `grayscale` | WebM 录像及下载地址。原画质保持投屏帧的像素尺寸，视频仍会编码 |

画质默认 `compressed`，灰度默认关闭。判断页面位置或检查流程时，优先用压缩单帧。颜色无关时可指定 `grayscale: true`。检查像素细节时用 `original`。录像记录的是调用后这段时长内接收到的投屏画面。

不超过 8 MiB 的文件可以把 `artifact.uri` 交给支持 MCP 资源的客户端调用 `resources/read`。较大的录像用 `artifact.url` 下载，并附带 MCP 接入时使用的 Bearer 头。需要把录屏或截图作为证据时，先下载并保存。临时文件闲置 30 分钟或服务关闭后失效。`download_skill` 用相同方式提供本文件。

## 本机播放和音量

1. 设备端开启「采集设备内部声音」再投屏，氛围测试即可播放，无需打开 OBS 或启动视频输出。麦克风保持关闭。用 `video_output_status` 查看设备是否支持本次内录（`audioAvailable`）、本次会话是否收到音频数据（`audioReceived`）、本机音量和静音（`monitorVolume`、`monitorMuted`）。静音样本也算音频数据，不能据此断言用户已听到声音。
2. `video_output_set_monitor` `{"volume":60,"muted":false}` 只影响电脑播放，音量为 0 至 100 的整数。参数至少提供一项。调节设备系统音量请用设备按键。纯净模式会暂停本机声音。
3. 新开启的输出和录像默认无声。仅在用户要求且 `audioAvailable=true` 时，给 `video_output_start`、`video_output_obs_connect` 或 `record_video` 传 `includeAudio:true`。已开启的输出省略此参数将保留现有音轨，`audio` 表示当前输出是否含音轨。更换音轨前须经用户同意停止该输出。带声媒体源使用默认探测设置，FFmpeg 选项留空。

只需判断是否有声音时，调用 `video_output_audio_waveform` `{"columns":60}`，无需截屏或录制。最近 6 秒按从旧到新分列，`left` 和 `right` 分别为左右声道的有符号 16 位最小值、最大值交替数组。静音播放不影响波形，纯净模式暂停波形。缺失数据和静音都显示为零。

## 向本机 OBS Studio 输出视频

### 检测与一键接入

一键接入会自动填写媒体源的「输入」和「输入格式」。若检测返回 `unreachable`，请用户在本机 OBS「工具 → WebSocket 服务器设置」开启服务和身份认证，点「应用」并核对服务器端口。「显示连接信息」里的服务器密码仅由用户填入氛围测试「视频输出 → 一键接入 OBS」。

1. 调用 `video_output_obs_detect` `{"obsPort":4455}`，只读检测氛围测试所在电脑的 OBS，不会启动输出或修改场景。`obsPort` 是 127.0.0.1 上的 WebSocket 端口，默认 4455。`port` 是视频流端口，默认 38766。
2. 仅在 `state=ready` 且用户明确允许共享设备画面并修改当前节目场景时，才可调用 `video_output_obs_connect` `{"deviceId":"USB-12","obsPort":4455}`。先用 `list_devices` 确认选定的 `activeDeviceId` 并替换 USB-12。接入会按需启动视频输出，在当前节目场景添加或复用媒体源。可选 `port` 和 `pureMode`，默认保留已有模式。
3. `state=connected` 时查看 `sceneName`、`inputName` 和 `created`，再核对 OBS 预览。若为 `failed`，先检查场景中的来源再重试，避免重复创建。
4. 若为 `password_required` 或 `auth_failed`，请用户在氛围测试桌面端输入密码并保留身份验证。不要索要、传递或记录密码。`busy` 表示 OBS 正在使用输出功能，切勿代为停止直播、录制或回放缓冲。遇到忙碌、来源冲突或不支持自动接入时，由用户手动处理。

### 手动配置和输出控制

1. 用 `video_output_list` 查看支持的输出方式，用 `video_output_status` 检查是否已开启。若 `available=false`，先确认当前投屏已收到 H.264 视频。仅在用户要求共享画面时开启。运行期间，氛围测试所在电脑上的应用无需令牌即可读取视频和所选音轨。
2. 调用 `list_devices`，核对 `activeDeviceId` 与用户选定的设备一致。将示例中的 USB-12 替换为这个 ID，再调用 `video_output_start` `{"deviceId":"USB-12","port":38766}`。端口可省略，默认 38766，可选 1024 至 65535。
3. 手动添加无需 WebSocket。在同一电脑的 OBS 中点「源 → ＋ → 媒体」（媒体源），取消「本地文件」，将返回的 `url` 填入「输入」，「输入格式」填 `mpegts`。两项也可从氛围测试「手动添加媒体源」分别复制。地址仅监听 127.0.0.1。不要填写 MCP 地址或令牌。
4. 查 `video_output_status` 的 `enabled`、`ready` 和 `clients`，分别确认服务开启、视频就绪和接收端数量。刚开启时若 `ready=false`，等待下一关键帧。静止画面可能暂时没有新帧。用 `video_output_clients` 查看连接，`video_output_stats` 检查帧率、码率和丢帧。连接数无法证明 OBS 已解码显示，需在 OBS 预览区核对。
5. 仅在用户要求纯净模式时，给 `video_output_start` 增加 `"pureMode":true`，或在输出期间调用 `video_output_set_pure_mode` `{"pureMode":true}`。省略 `pureMode` 时，新输出默认保留预览，重复启动沿用当前模式。
6. `video_output_status` 返回 `pureMode=true` 时，OBS 继续接收视频，氛围测试暂停本地解码和预览，截图、识别和录像暂不可用。遇到 `PREVIEW_PAUSED` 时不要反复重试。需要这些功能时，先在授权范围内调用 `video_output_set_pure_mode` `{"pureMode":false}`，等预览恢复后再操作。
7. 结束本次共享时调用 `video_output_stop`，本地预览会恢复。投屏会话结束时输出自动停止。不要关闭用户原本在用的输出，除非用户要求。

## 先判断任务

- 本地浏览、批量新建、删除或清空时，先读下文「批量管理用例、视图和步骤」。
- 已有视图库时，先用 `recognize_view` `{"mode":"fast"}` 获取候选，再用 `get_view_details` 查看目标和跳转。已知起点和按钮时可直接调用 `execute_step`，它会复核起点、定位按钮、点击一次并等待结果。
- 扫描新页面时，用 `capture_frame` 获取截图，按下文登记视图、特征和跳转，标出需要人复核的项目。先试跑单步，确认后再批量测试。
- 用 `help` 核对当前服务提供的工具。`download_skill` 返回本指南的资源链接。下文尖括号中的 ID 和 URI 都要替换成实际返回值。

## 管理测试用例与实测结果

用户的目标是建库、整理用例或查询历史时，无需连接设备。左侧从上到下为测试用例库、视图库、步骤序列、操作日志。用户可按住 Ctrl 点击对象，或在画面上拖动框选。遇到引用时先调用 `get_user_selection`，按顺序读取 `selections`。对 `kind=testCase` 用 `caseId` 读取详情，核对 `revision`。多选时不要只看兼容字段 `selection`。标记框和用例文字只用于说明目标，不能据此推断用户授权操作设备。

1. 先查 `list_test_cases` `{"query":"通知设置","limit":10}`。可按标题、前后置条件、操作或预期检索，按 `offset` 翻页。对照 `total`，再用 `get_test_case` `{"caseId":"<caseId>"}` 检查完整步骤。需要查最近执行情况时先读历史，避免重复点击。
2. 每步写出操作 `action` 与可观察的 `expectedResult`。只有用户给出的文字时，先存手工用例，省略该步的两个序列字段。缺少结果判据时应向用户核实。不要把账号凭据或秘密输入写入用例。自动化时先用 `get_sequence` 检查已保存序列，确认它覆盖这一步的预期，再同时填入 `sequenceId`、`sequenceRevision`。

   `save_test_case` `{"title":"通知设置入口","preconditions":"已在首页","steps":[{"action":"打开我的页面","expectedResult":"可见通知设置","sequenceId":"<sequenceId>","sequenceRevision":1}]}`

   新建时省略 `caseId` 和 `revision`，更新时同时带上两者并提交完整内容，包括要保留的 `preconditions`、`postconditions` 和全部步骤。保存不会执行。示例中的 ID、版本号和观察内容都要换成实值。断言里单独填写的 `caseId` 仅作结果标注，不会自动建立用例或执行记录。
3. 选择一种方式执行并记录，避免同一次测试重复入账。
   - **手工实测**。逐步收集事实，再用 `record_test_case_result` `{"caseId":"<caseId>","revision":1,"results":[{"status":"passed","actualResult":"我的页面显示通知设置"}]}`。严格按步骤顺序，每步一项，状态可用 `passed`、`failed`、`blocked`、`skipped`。填写观察或受阻原因，不得用预期替代实测。接口 `ok=true` 仅表示写入成功，查看 `status` 判断结论。
   - **自动回归**。先核对授权设备、起始画面和所有绑定版本。每个序列末步必须为 `assert_frame`、带 `viewId` 的 `recognize_view` 或带 `linkId` 的 `execute_step`。序列合计最多 128 条指令。用 `run_test_case` `{"caseId":"<caseId>","revision":1}` 前台运行，会立即操作设备并自动记录结果。遇到缺失或变更的绑定先复核，不能自动换成最新版。前后置条件是说明，必须自行确认及处理。
4. 用 `list_test_case_runs` `{"caseId":"<caseId>","limit":5}` 读取最近记录。报告用例版本、来源、每步的预期与实际差异。仅 `status=passed` 表示通过。失败即停，后续为 `skipped`。自动执行的响应中可查看 `sequence` 详情，及时读取可用的 `evidenceRef`，长期历史不保留临时截图。遇到 `sent_unconfirmed` 或 `historySaved=false`，先核对现场和返回结果，切勿为补历史直接重跑。

只有用户明确要求删除时才用 `remove_test_case`，传入 `caseId` 和最新 `revision`。删除会同时移除该用例的历史，不影响序列和视图。视图库、步骤导出文件暂不包括用例库。

## 如何生成回归步骤

先把用例拆成起始页面、操作和可观察的预期。用视图库判断「在哪一页」，用断言核对「这项业务是否符合预期」。先看 `help` 的 `tools`，只调用当前服务已提供的工具。

### 先复用已有数据

1. 用 `list_sequences` 查可复用的序列，用 `get_sequence` 核对完整步骤、起点、目标和 `revision`。若目标是回归已登记的测试用例，先核对其绑定，再用 `run_test_case` 执行并保留用例历史。不要只凭名称执行。
2. 新编步骤前，用 `list_view_library`、`list_views` 和 `get_view_details` 查页面、按钮和跳转。详情同时含入向和出向关系，核对 `fromViewId`、`toViewId` 及 `targetId`。只有说明文字的关联不能执行。
3. 页面缺失或匹配含糊时，先看候选描述、相似度和当前截图。确认是新页面后，在授权范围内按下文建库、验证特征并登记跳转。无法确认时标记待复核。不要用多条 OCR 断言重复识别已有页面，也不要用待测文案作为唯一的页面特征，否则文案缺失会被误报为页面错误。

| 场景 | 步骤选择 |
| --- | --- |
| 已在某页，或需等待页面出现 | `recognize_view` 步骤指定预期 `viewId` 和 `timeoutMs`。省略 ID 仅要求任意视图唯一命中。独立查询的 `mode` 和 `expectedViewId` 不能填进步骤。 |
| 已有可执行跳转 | 用 `execute_step` 步骤传 `linkId`。它会复核起点、定位按钮、点击一次并验证结果，通常无需在前后重复识别。 |
| 暂无可执行跳转 | 优先补登记稳定按钮与跳转。确需坐标点击时先识别起点，点击后等待目标视图。同页弹窗或状态变化可用带超时的断言等待。固定 `wait` 只能延时。 |
| 检查文案、数值文字或选中颜色 | `assert_frame` 只检查当前画面，不查询视图库。按原用例保留独立的业务预期和 `caseId`。入口可见只证明展示，不能据此认定后续业务成功。 |

指定 `viewId` 的步骤还会复核该页不带 `targetId` 的 `required` 特征。快速查询命中但步骤失败时，检查必需特征能否稳定区分页面。遇到 `needsReview` 时核实候选，不要为了通过而省略目标 ID。

### 检查「我的」页是否有「通知设置」

下面是同一用例的不同起点和操作条件，按实际情况选一种。替换示例 ID、文案、版本和区域。坐标相对整帧，换设备或布局后重新确认。仅执行用户授权的操作。

**已经在「我的」页**，先识别视图，再检查入口。此例不发送输入。

`run_steps` `{"steps":[{"type":"recognize_view","viewId":"<profileId>","timeoutMs":3000},{"type":"assert_frame","timeoutMs":3000,"checks":[{"kind":"text","caseId":"C1","expected":"通知设置","language":"chi_sim","region":{"x":0.05,"y":0.25,"width":0.9,"height":0.5}}]}]}`

**从首页出发，有可执行跳转**，优先使用下面的序列。要试跑时，只把其中的 `steps` 数组放进 `run_steps` 的 `steps` 字段。序列中的跳转仅接受 `linkId` 作为操作参数，不能照搬下文独立调用的 `action`、`expect` 或 `stableFrames`。

`save_sequence` `{"name":"我的页面入口检查","steps":[{"type":"execute_step","linkId":"<homeToProfile>"},{"type":"assert_frame","timeoutMs":3000,"checks":[{"kind":"text","caseId":"C1","expected":"通知设置","language":"chi_sim","region":{"x":0.05,"y":0.25,"width":0.9,"height":0.5}}]}]}`

**从首页出发，只有已核实的坐标**，下例会真实点击一次。点击后等待「我的」页，避免盲等或误点。若预期页面未能确认，先复核现场。

`run_steps` `{"steps":[{"type":"recognize_view","viewId":"<homeId>","timeoutMs":3000},{"type":"tap","x":0.9,"y":0.92},{"type":"recognize_view","viewId":"<profileId>","timeoutMs":3000},{"type":"assert_frame","timeoutMs":3000,"checks":[{"kind":"text","caseId":"C1","expected":"通知设置","language":"chi_sim","region":{"x":0.05,"y":0.25,"width":0.9,"height":0.5}}]}]}`

### 校准断言

只调试单项时直接调用 `assert_frame`，省去导航。批量检查时，把必须同时成立的 1 至 16 项放在同一个 `checks` 数组中。相同区域、语言和文字模式会共用 OCR。需要按顺序出现的结果分成不同步骤。

`assert_frame` `{"checks":[{"kind":"text","caseId":"C1","expected":"通知设置","language":"chi_sim","region":{"x":0.05,"y":0.25,"width":0.9,"height":0.5}}]}`

- 文字默认 `contains`，可用 `equals` 校验整行、`not_contains` 校验不含。限定区域避免读到同名内容。空白或低置信度读数不能证明文字不存在。
- 颜色检查指定 `region`、目标 RGB、每个通道的容差和最小像素占比。例如检查绿色选中标记时先按真实主题采样。
  `assert_frame` `{"checks":[{"kind":"color","caseId":"C2","expected":"#00AA77","region":{"x":0.8,"y":0.9,"width":0.2,"height":0.1},"tolerance":30,"minRatio":0.05}]}`
- 识别和断言步骤的 `timeoutMs` 为 0 至 30000 毫秒，默认 0 表示单次检查。非零时只重试观察，不重复输入。不要为了通过而降低阈值、改写预期或跳过失败项。

### 试跑、保存和复测

1. `run_steps` 会立即执行 1 至 128 步，不保存，也不支持 `dryRun`。先检查整条序列的影响。可混合识别、跳转、断言、`tap`、`long_press`、`swipe`、`system_key`、`wait` 和受支持的 `hdc` 操作。
2. 确认稳定后用 `save_sequence` 保存同一份 `steps`。保存不会执行。新建时省略 ID 和版本，更新时带上 `sequenceId`、最新 `revision` 和完整内容。冲突时重新读取再比较。保存后用 `get_sequence` 核对，记录返回的 ID 和版本。只写本地 JSON 不会出现在桌面步骤库。
3. 下次回归用 `run_sequence` `{"sequenceId":"<sequenceId>","revision":1,"background":true}`。不要在试跑后立即重复操作。后台返回 `running` 时按 `sequence_status` `{"runId":"<runId>"}` 查询，结束后看 `lastRun.status`。需要停止时用 `stop_sequence` 并传同一 `runId`。
4. 查看 `structuredContent`。原始输入的 `verified` 为 false 时只确认已发送。按 `assertionSummary` 区分通过、失败和 `skipped`，检查数不等于用例数。失败后停止，按从 0 开始的 `failedIndex` 找到对应步骤。预检可能没有步骤结果。结合 `reason`、`checks` 中的 `caseId`、`expected`、`actual` 和 `evidenceRef` 区分页面未到达、画面不可读与实际业务差异。跳过或未验证的项目不可报通过。

只有用户明确要求删除序列时，才用 `remove_sequence` 传入已核对的 `sequenceId` 和 `revision`。编辑时直接更新原序列，避免先删后建。

## 单独验证跳转与连续导航

已登记的跳转直接用 `execute_step` `{"linkId":"<linkId>"}`。仅可另加 `timeoutMs` 或 `stableFrames`。没有跳转记录时，用起点、点击目标和预期结果描述一次操作。

`execute_step` `{"fromViewId":"<数据页ID>","action":{"type":"tap","targetId":"地块入口"},"expect":{"viewId":"<地块页ID>"},"timeoutMs":3000,"stableFrames":2}`

按钮必须已登记。可以用 `fromView` 和 `expect.view` 传唯一名称，用 `appId` 限定应用。跨应用或同名页面优先用 ID。同页状态切换必须指定同一按钮的不同起止状态。列表中有重复按钮时，直接步骤的 `action.sameRowAs` 指向同一行的定位目标。

`execute_step` `{"fromViewId":"<列表页ID>","action":{"type":"tap","targetId":"switch","state":"off","sameRowAs":"row-A"},"expect":{"viewId":"<列表页ID>","targetId":"switch","state":"on"}}`

- `run_test` `{"steps":[{"linkId":"<数据到地块>"},{"linkId":"<地块到详情>"}]}` 一次传 1 至 32 条首尾相接的步骤。先检查整条计划，再按顺序执行，首次失败即停。
- `navigate_to_view` `{"viewId":"<详情页ID>","dryRun":true}` 从当前页沿可执行跳转规划最短路径。也可用唯一名称 `destination`。核对 `linkIds` 和每一步的影响，尤其是跨应用、提交或删除操作。只有用户授权执行整条路径时才传 `dryRun:false` 或省略该参数。`maxSteps` 默认 8，范围 1 至 16。
- 这里的 `execute_step` 和 `run_test` 验证点击跳转。`timeoutMs` 范围 300 至 30000，默认 3000。`stableFrames` 范围 1 至 5，默认要求连续两张不同的新帧满足预期。验证期间不要并发发送其他输入。原始 `tap` 等命令只确认输入发送，结果需另行验证。

读取 `structuredContent`，包括 `isError: true` 的响应。批量执行失败时，按从 0 开始的 `failedIndex` 读取 `steps[failedIndex]` 中的状态、`diagnostics` 和 `evidenceRef`。预检返回 `DISCONNECTED_STEPS` 且 `steps` 为空时，尚未发送输入，先修正相邻步骤的页面或状态衔接。

| status | 处理 |
| --- | --- |
| `passed` | 已验证预期条件。记录 `observed`、`checkedFrames` 和 `elapsedMs` 等可用信息。 |
| `planned` | 仅规划了路径，未发送输入。 |
| `not_executed` | 当前步骤未点击。先解决 `reason` 指示的起点、按钮、会话或计划问题。 |
| `sent_unconfirmed` | 可能已点击。先核实现状，禁止盲目重试或重复提交。 |
| `failed` | 前面的步骤可能已经生效。检查失败步骤的状态，从已确认的位置恢复。 |

`STALE_FRAME` 表示画面过旧，`NO_NEW_FRAME` 表示未检查到操作后的新帧。检查投屏、设备和方向，等待新帧。优先查看 `diagnostics.candidates`、`diagnostics.evidence` 和 `evidenceRef`。有截图引用时可直接用 `resources/read` 或作为 `frameRef`。缺少证据时重新抓帧。遇到请求超时或连接中断也先核对现状。

## 本地识别与建库

1. `list_view_library` 浏览应用和分组。用 `list_views` 加 `appId` 读取该应用的视图及出向跳转。系统桌面、最近任务等使用 `@device`。`recognize_view` 省略 `appId` 时搜索所有应用和设备视图，跨应用跳转后避免沿用旧应用过滤条件。
2. 默认 `normal` 按已登记策略匹配。`fast` 和 `expected` 默认只查局部区域和映射后的应用窗口。`expected` 需传 `expectedViewId`，仍需核对实际 `viewId`。`previousViewId` 提高上个视图及相邻页的检查优先级。`scope.complete=false` 表示搜索范围受限。漏识别时用 `exhaustive` 复核全部候选，必要时指定 `searchMode` 为 `auto`、`local` 或 `full`。全屏搜索成本较高，共用图标容易误命中。
3. `matches` 按 `similarity` 降序排列。部分特征命中即可入选，相似度为命中分数之和除以参与匹配的特征组数。单个共用图标也可能得到 100%。用 `diagnostics:true` 检查各特征及 `searchStage`。遇到多候选、`ambiguous`、`needsReview` 或描述不符时抓帧核对标题、布局、弹窗和上一步操作。加载页和 Logo 页可按 `retryAfterMs` 等待再识别。
4. 确认新页面后用 `create_view` 登记 `appId`、`name`、`description` 和 `viewType`（`page`、`loading`、`logo`）。同应用同名会复用旧记录。用 `update_view` 修正名称、类型和说明。分组用 `create_view_group`、`rename_view_group`、`move_view`，移到未分组传 `groupId:null`。`remove_view_group` 保留组内视图。
5. 用 `list_feature_algorithms` 查参数。颜色、模板、轮廓和中英文 OCR 均在本机运行。先用 `probe_view_features` 比较独立正样本和相邻页负样本。避免多个视图依赖同一个底栏或标题。把旧页误命中的新帧作为负样本，检查是否确为新页，再修正旧特征。
6. `create_view_feature` `{"viewId":"<视图ID>","frameRef":"<artifact.uri>","feature":{"kind":"template","role":"draft","region":{"x":0.05,"y":0.12,"width":0.15,"height":0.1},"params":{"colorWeight":0.5}}}` 用彩色参考帧提取特征。`region`、可选的 `searchRegion` 和点击坐标均相对整帧归一化，即使返回了 `viewport` 也一样。模板 `colorWeight` 默认为 0，同形异色可从 0.5 起试。文字特征提供 `params.expectedText`。微动区域可传同一会话的 `sampleFrameRefs`，最多 4 张。
7. 页面证据不填 `targetId`。按钮特征填 `targetId`，可加 `state`。用 `test_view_feature` 在独立截图上复测，再用 `set_view_feature_role` 将 `draft` 调成 `required` 或 `support`。深浅色等替代外观用 `add_view_feature_variant` `{"featureId":"<特征ID>","frameRef":"<新截图URI>"}`，命中任一外观只计一次。每个可执行页面和按钮都需要 `required` 证据。
8. `get_view_details` 返回 `view.targets` 及进出跳转。`locate_view_target` 用 `viewId`、`targetId` 和可选的 `sameRowAs` 在同一帧严格检查父页和按钮。出现 `view_not_confirmed` 或位置歧义时停下核查，避免点击旧 `point`。

## 换设备后排查漏识别

1. 在同一张彩色原图上用 `test_view_feature` 对比 `local` 和 `full` 的 `searchedRegion`、`bounds`、`score` 和阈值。先检查搜索框是否覆盖实际图标。底栏常共用选中色，全屏查色只用于诊断，不能据此判定当前页。
2. 横屏平板换到竖屏手机后，小范围页面特征可能在局部未命中时再按应用窗口投影。证据中的 `inferredViewport` 表示旧记录缺少窗口信息，临时按居中的 1:2 竖窗估算。核实截图，尤其是标签位置和底部留白。此估算不用于定位按钮。
3. 部分命中可列为页面候选，执行前仍需核对必需特征。跨屏布局差别较大时，用 `add_view_feature_variant` 给原特征补一份手机外观，显式传新帧的 `region` 和 `searchRegion`。保留原阈值，先用另一帧和相邻页面回放，确认没有串页。

## 登记跳转与人工纠错

`link_views` `{"fromViewId":"<数据页ID>","toViewId":"<地块页ID>","targetId":"地块入口","action":"打开地块","timeoutMs":3000}`

支持跨应用及设备系统视图。这里的 `action` 是说明文字。省略 `targetId` 只记关系，不能执行。可用 `fromState` 限定起始状态，用 `expectTargetId` 和 `expectState` 验证到达后的按钮。保存返回的 `linkId`。同页切换须指定同一目标和两个不同状态。

- 让人核对新页面的说明、可疑命中和跳转终点。`update_view_feature` 可修正参数、搜索范围 `searchRegion`、角色和目标状态。修改按钮标识或状态会同步同组外观。改变提取区域 `region` 时，先建新特征并复测，再停用旧特征。
- 用 `unlink_views` 按 `linkId` 解除错误关系，确认后再用 `remove_view_feature` 删除特征。`remove_view` 会连同特征和所有进出关系一起删除。批量纠错前可请用户在桌面创建视图库快照，恢复仅限本机。
- `replay_view_samples` `{"samples":[{"frameRef":"<截图URI>","expectedViewId":"<正确页ID>"},{"frameRef":"<未知页截图URI>","expectedViewId":null}]}` 离线回放 1 至 12 张，比较修正前后的 `counts.correct`、`wrong`、`missed`、`ambiguous` 和每项候选。回放不会操作设备。
- 经用户同意保留完整截图时，用 `save_view_sample` 提交 `frameRef`、`expectedViewId` 和可选 `label`。未知页传 `null`。本地样本独立于分享的视图库快照。用 `list_view_samples` 查元数据，用 `label_view_sample` 修正标注，复测时传 `{"samples":[{"sampleId":"<样本ID>"}]}`。`expectedMissing` 表示原标注视图已删除。用 `remove_view_sample` 移除不再需要的本地样本。
- `release_artifacts` `{"uris":["<artifact.uri>"]}` 释放用完的临时截图、预览或录像。截图等临时资源和上传共用 64 个文件名额。先保存所需证据，释放后原 URI 失效。

## 操作设备

坐标使用当前设备画面的归一化比例，左上角是 `(0,0)`，右下角是 `(1,1)`。以获取的帧确定坐标，不使用电脑窗口外框或按钮区的坐标。

| 工具 | 示例参数 |
| --- | --- |
| `tap` | `{"x":0.5,"y":0.8}` |
| `long_press` | `{"x":0.5,"y":0.5,"durationMs":600}` |
| `swipe` | `{"points":[{"x":0.5,"y":0.82},{"x":0.5,"y":0.32}],"durationMs":350}` |
| `keyboard` | `{"keys":["ShiftLeft","KeyA"],"repeat":1}` |
| `input_text` | `{"text":"设备设置"}` |
| `system_key` | `{"key":"back"}` |

`long_press` 的时长为 350–6000 毫秒，默认 600 毫秒。`swipe` 接受 2–64 个路径点和 30–10000 毫秒时长。先获取最新画面，再构造可重复的操作。`keyboard` 使用 DOM 物理键位（如 `KeyA`、`Digit1`、`Enter`、`ArrowDown`），组合键把修饰键放在普通键之前，`repeat` 的取值为 1–20。`system_key` 的有效值是 `back`、`home`、`recent`、`volumeUp`、`volumeDown`、`power`。

输入中文等文字时，先点击设备上的文本框使其聚焦，再调用 `input_text` 并传入完整字符串。`text` 的长度为 1–4096 个 UTF-16 代码单元。用 `capture_frame` 确认输入结果，需要提交时再调用 `keyboard` 发送 `{"keys":["Enter"]}`。

## 安装 HAP

1. 对用户明确选中的设备和已签名 HAP 执行安装。用 `help` 返回的 `upload.url` 上传原始包字节，单包上限为 256 MiB，保留返回的 `uploadId`。上传也需要相同的 Bearer 授权。
2. 调用 `install_hap`，参数示例为 `{"deviceId":"<USB ID>","uploadId":"<上传返回的 ID>"}`。上传 ID 过期时重新上传。
3. 安装投屏采集应用可以直接调用 `sign_install_capture`，只传 `deviceId`。桌面可能需要用户确认华为登录或证书申请。需要提前授权时调用 `authorize_huawei` 并让用户本人完成网页登录。

上传示例中，`UPLOAD_URL` 来自 `help`，`MCP_TOKEN` 从本机接入信息设置。

```sh
curl --fail --request POST \
  -H "Authorization: Bearer ${MCP_TOKEN}" \
  -H 'Content-Type: application/octet-stream' \
  -H 'X-Filename: demo.hap' \
  --data-binary @demo.hap "${UPLOAD_URL}"
```

## 处理失败

- USB 设备列表为空时检查数据线和调试授权。若当前投屏是另一台设备，暂停操作，确认用户允许切换后再连接目标设备。
- 采集提示无画面时，让用户完成录屏授权并等到桌面收到首帧，再试 `capture_frame`。
- 触控工具报连续触控未就绪时，核对桌面触控状态。无法确认动作是否执行时先取帧再决定是否重试。
- 安装失败时保留设备返回的具体签名、兼容性或权限错误。出现设备锁屏时请用户解锁。

## 批量管理用例、视图和步骤

- 用 `list_library_items` `{"scope":"testCases","limit":20,"offset":0}` 分页查看一个库，范围可选 `views`、`sequences` 或 `testCases`。可传 `query` 搜名称或 ID，根据 `total` 翻页，每页最多 200 项。取 `items[].id`，重名时逐一核对标识和版本。
- 用 `create_library_items` `{"views":[{"appId":"example.app","name":"首页"},{"appId":"example.app","name":"我的"}]}` 建视图。核对 `created` 和 `reusedViews`，每个应用最多保存 64 个视图，同应用下同名视图会复用，原有内容保留。确认画面后用 `create_view_feature` 补识别条件。
- 用 `create_library_items` `{"sequences":[{"name":"检查首页","steps":[{"type":"recognize_view","viewId":"<viewId>"}]}]}` 保存步骤。取已保存的序列 ID 和实际版本，再用 `create_library_items` `{"testCases":[{"title":"首页展示","steps":[{"action":"检查首页","expectedResult":"识别到首页","sequenceId":"<sequenceId>","sequenceRevision":1}]}]}` 绑定用例。手工步骤省略两个绑定字段。每批可混合新建 1 至 200 项，由服务分配 ID，只能引用已保存的对象。整批保存或整批失败，不执行步骤。同名序列和用例会各自新建，重试前先核对列表。
- 只删除指定项时，用 `remove_library_items` `{"caseIds":["<caseId>"],"dryRun":true}` 预览。可混合传 `viewIds`、`sequenceIds` 和 `caseIds`，共 1 至 1000 项。清空整个库用 `clear_library` `{"scope":"sequences","dryRun":true}` 预览，范围不受界面搜索条件限制。仅在用户明确要求清空三个库时使用 `project`。
- 向用户说明 `counts` 和 `examples` 中将删除的记录，以及 `affected` 和 `affectedExamples` 中受影响但会保留的记录。删除视图会移除其特征以及以它为起点或终点的跳转，清空视图库还会移除分组。保留的步骤和用例可能需要修复引用。删除用例会一并删除其实测历史。清空三库仍保留私有样本、视图快照、设置和已导出文件。
- 清空前可用 `export_library` `{"scope":"project"}` 备份三库定义和绑定，文件不含实测历史。若有步骤引用已删除的视图或跳转，先修复引用再导出。恢复时用 `import_library` `{"scope":"project"}` 预览合并。
- 两个删除工具默认只预览。用户确认范围和影响后，使用同一工具、原范围或原 ID 列表，传 `dryRun=false` 和预览返回的 `digest` 提交。遇到 `LIBRARY_CHANGED` 或条目缺失时刷新数据，重新预览并确认。遇到 `BUSY` 等待运行结束。不要为绕过错误扩大删除范围。
