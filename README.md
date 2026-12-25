# 氛围测试 Vibe Testing

简体中文 · [English](README.en.md)

**氛围测试（Vibe Testing）** 让开发者用自然语言描述测试目标，让 Agent 在指定真机上探索界面，再把操作和预期结果保存为可重复执行的测试步骤。

例如，你可以告诉 Agent「从首页打开灌溉菜单，检查是否有轮灌和自动化两个入口，只查看，不提交修改」。第一次执行时，Agent 可以借助截图和视图识别区分菜单收起、展开等状态。确认路径后，保存带有起点检查、点击和断言的步骤。下次改完代码，直接运行这组步骤，根据失败位置和截图排查问题。

桌面端支持 macOS 和 Windows。当前真机插件通过 USB 连接鸿蒙设备，也可以通过插件接口扩展到其他设备。Android 和 PC 游戏窗口尚无内置插件。

连接后可以直接截图和操作设备。游戏画面缺少可用的控件树时，可以在本地识别画面特征。常规应用还可以按需获取组件树。[什么时候值得建库？](#什么时候值得建库)

## 从旧版升级

从 **0.1.38** 起，帧控台（FramePilot）更名为氛围测试。npm 包名为 `vibe-testing`，macOS 应用为 `氛围测试.app`（`com.vibetesting.mac`），Windows 程序为 `VibeTesting.exe`。

- 升级前退出旧版。桌面端和 CLI 继续读取原用户目录中的视图库、步骤和设置。新版本同时提供 `vibe-testing` 和兼容旧脚本的 `hmt-view` 启动器。
- 鸿蒙应用「氛围测试采集端」使用新包名 `com.vibetesting.capture`。先停止旧版投屏，再为所选设备签名并安装新应用。旧应用不会被自动卸载。手动安装过鸿蒙 USB 插件的用户还需更新该插件，详见[升级说明](使用说明.md#从旧版升级)。
- 新的 MCP 接入配置使用 `vibe_testing`。已有的 `harmony_device` 或 `framepilot` 可以继续用作客户端别名。核对当前地址和授权，避免重复注册同一服务。鸿蒙模式下，调用 `download_skill` 获取新版 [`vibe-testing-mcp/SKILL.md`](desktop/mcp-skill/SKILL.md)。

## 选择安装包

| 使用场景 | 需要的内容 |
| --- | --- |
| 直接调测鸿蒙真机 | 完整版。默认启用 `harmony.usb`，附带的 `harmony.tree` 默认关闭 |
| 只需要鸿蒙投屏和控制 | 核心版加独立的 `harmony-usb` 插件包 |
| 在其他设备实现上开发或测试插件 | 核心版加自己的设备插件，或先安装[离线静态设备示例](examples/plugins/static-device/) |

核心版包含桌面界面、共享 API、MCP、CLI、测试用例库、视图库、步骤序列、四种基础特征算法及插件管理。它不带鸿蒙 HDC、签名素材和设备驱动。插件压缩包需先解压，在「管理插件」中选择「从文件夹安装」，选中直接包含 `plugin.json` 的文件夹。一次可以安装多个插件，退出并重新启动氛围测试后统一生效。

**只安装可信插件。** 插件可以使用桌面应用的本机权限。Worker 用于分担计算和隔离部分故障，无法限制插件访问文件或网络。

## 快速开始

1. 解压并打开适用于本机的氛围测试。使用核心版时，先安装设备插件。使用完整版时，可直接将启用 USB 调试的鸿蒙设备接入电脑。
2. 在桌面端选中设备。首次使用时安装「氛围测试采集端」。如需声音，先打开「采集设备内部声音」。在设备上点「开启投屏」，在桌面端点「连接」，按设备提示授权录屏。
3. 在桌面端点「Agent」，接入本机已安装并登录的 Codex 或 OpenCode。右侧会话支持 Markdown，可在发送区选择 Agent 和模型。不同会话可以并行提问，同一台设备的控制操作有占用保护。使用外部 Agent 时，在桌面端启用 MCP 服务并复制接入配置。Bearer 令牌允许读取画面、录制已开启的设备声音和控制设备，请勿分享或写入仓库。
4. 让 Agent 先调用 `help` 和 `list_plugins`。鸿蒙模式还可调用 `download_skill`。通过 `list_devices` 确认用户明确选定的设备，按需调用 `connect`，再用 `capture_frame` 检查画面。

首次安装、签名依赖和平台环境见 [使用说明](使用说明.md) 或 [English user guide](USAGE.en.md)。

## 用例库、视图库和步骤序列

从 **0.1.42** 起，测试用例独立存储。升级会保留已有步骤序列，可直接在新用例中选择并绑定。旧序列不会自动变成测试用例。

左侧图标栏从上到下是**测试用例库、视图库、步骤序列、操作日志**。默认显示视图库。再次点击当前图标可收起侧栏，拖动分隔线调宽。步骤编辑器在左侧，设备画面留在中间，Agent 对话在右侧。按住 Control（Windows 上为 Ctrl）点击已保存的用例、视图或步骤即可引用到对话中。也可以按住该键在画面上拖出编号框。

用例库回答“做什么、看到什么算通过”。步骤序列负责可重复的设备操作与校验。视图库提供页面识别、按钮定位和跳转关系。可以在没有设备时先写用例，再逐步补全自动化。

| 用例部分 | 示例 | 用途 |
| --- | --- | --- |
| 标题、前置条件 | 通知设置入口，已在首页 | 运行者先确认设备和起始状态 |
| 第一步操作 | 打开“我的”页面 | 每步一个 `action`，可绑定一个已保存的序列版本 |
| 第一步预期 | 能看到“通知设置” | 每步一个可观察的 `expectedResult`，明确检查对象 |
| 后置条件 | 返回首页 | 由运行者处理和核对 |
| 一次执行记录 | 第一步实际显示“通知设置”，已通过 | 保留当时的操作、预期、实测、版本及来源，后续编辑不会改写历史 |

这个结构综合了 [Azure Test Plans 的逐步操作和预期](https://learn.microsoft.com/en-us/azure/devops/test/create-test-cases?view=azure-devops)、[TestRail 的前置条件与逐步记录](https://support.testrail.com/hc/en-us/articles/14927678348052-Test-case-templates) 和 [Gherkin 的 Given、When、Then](https://cucumber.io/docs/gherkin/reference/)。同一个用例可以多次执行。例如周一失败、周二修复后通过，两次实测都可追溯。

1. 打开「测试用例库」新建用例。每步填写操作与预期，保存时不会操作设备。手工执行时为每步记录实际观察及通过、失败、阻塞或跳过状态。
2. 在「步骤序列」创建并验证自动化路径。将用例步骤绑定到对应的 `sequenceId` 与 `sequenceRevision`。一个业务步骤可以包含多条指令，末条必须是 `assert_frame`、指定 `viewId` 的 `recognize_view` 或带 `linkId` 的 `execute_step`。确认校验内容覆盖文字预期。单纯点击成功无法证明页面正确。
3. 全部步骤绑定后，核对前置条件和设备，再执行用例。所有序列合计最多 128 条指令。运行前统一检查绑定版本，某步失败即停止，后续记为跳过。序列更新后需重新核对并绑定。前后置条件是文本说明，自动执行只运行绑定的序列。

桌面、MCP 和 CLI 共用 [测试用例契约](desktop/contracts/test-case-contract.cjs) 和 `mirror.testCase(method, args, context)`。

| 操作 | MCP / CLI | 底层 API 方法 |
| --- | --- | --- |
| 检索、查看 | `list_test_cases`、`get_test_case` | `listTestCases`、`getTestCase` |
| 新建或完整更新、删除 | `save_test_case`、`remove_test_case` | `saveTestCase`、`removeTestCase` |
| 前台自动执行 | `run_test_case` | `runTestCase` |
| 记录手工实测、查看历史 | `record_test_case_result`、`list_test_case_runs` | `recordTestCaseResult`、`listTestCaseRuns` |

查阅 [Agent 用例操作示例](desktop/mcp-skill/SKILL.md#管理测试用例与实测结果)。用例和历史独立保存在用户数据目录的 `test-cases.sqlite`，绑定的序列在 `step-sequences.sqlite`。当前视图库和步骤导出的 SQLite 文件只包含原有视图和序列数据。删除用例会同时删除其运行历史，保留视图和序列。

## 在电脑上播放设备声音

氛围测试 0.1.38 搭配「氛围测试采集端」1.0.28 支持采集应用播放的声音。采集默认关闭，麦克风始终关闭，系统或应用可能限制内录。开启后重新投屏，氛围测试会自动播放声音，按设备时间戳同步画面，无需启动 OBS。

投屏画面下方的 L、R 波形显示最近 6 秒的双声道采样，新声音从右侧向左滚动。「电脑播放音量」和「电脑静音」只影响本机播放。「音量 −」和「音量 +」调节设备音量。OBS 输出和 WebM 录像可分别选择是否带声音。见[声音与录像设置](使用说明.md#在电脑上播放设备声音)。

## 接入 OBS Studio

连接投屏后，打开氛围测试底部的「视频输出」。新输出默认无声。需要声音时，先勾选「向 OBS 输出声音」，再选择以下一种接入方式。切换音轨前请先停止输出。

- **手动添加媒体源**无需 WebSocket。开启视频输出，在本机 OBS 的「源」中添加「媒体」，取消勾选「本地文件」。用「复制地址」填写「输入」，用「复制格式」填写「输入格式」`mpegts`。
- **一键接入 OBS**会自动填写这两项。在 OBS「工具 → WebSocket 服务器设置」开启服务和身份认证，点「应用」。从「显示连接信息」复制服务器密码，在氛围测试填入 WebSocket 端口（默认 `4455`）和密码。点「检测 OBS」核对场景，再点「一键接入」。氛围测试会开启输出，在当前节目场景添加或复用媒体源。密码仅在桌面窗口输入，不写入配置。

保留默认「网络缓冲」。带声音时将媒体源的「FFmpeg 选项」留空，在 OBS 混音器调节节目音量。输出默认关闭，开启后本机程序无需令牌即可读取视频及所选音轨。

「纯净模式」暂停氛围测试本地预览、解码和声音播放，OBS 仍会收到画面和所选音轨。点击「恢复预览」或停止输出可恢复本地播放。桌面端、CLI 和 MCP 共用同一套输出服务。见[操作步骤与静止画面设置](使用说明.md#把设备画面送到-obs-studio)和[CLI 与 MCP 命令](使用说明.md#通过-cli-和-mcp-控制声音与输出)。

## 软件架构

桌面 UI、CLI 和 MCP 通过适配层调用同一个 [Mirror API](desktop/core/mirror-api.cjs)。[公共契约](desktop/contracts/) 定义参数、返回类型和插件接口，[核心服务](desktop/core/) 负责执行。设备会话由选中的设备插件管理。核心服务不依赖 Electron、客户端适配层或具体设备驱动，可以脱离桌面窗口运行和测试。

```mermaid
flowchart TB
  UI["桌面 UI · IPC"] --> API["Mirror API"]
  CLI["本地 CLI"] --> API
  MCP["Agent · Streamable HTTP MCP"] --> API
  API --> Host["插件管理 · 安装、选择、依赖"]
  API --> Device["设备插件 · 会话、采集、输入"]
  API --> Output["本机视频输出"]
  Device -->|"H.264 Annex B · 可选 PCM"| Output
  Device -->|"设备时间戳"| Preview["本地预览 · 声音播放 · WebM 录像"]
  Output -->|"MPEG-TS / TCP"| OBS["OBS 媒体源"]
  API --> Views["视图服务 · 识别、定位、测试"]
  API --> Cases["测试用例 · 操作与预期"]
  Cases <--> CaseStore["SQLite · 用例和执行历史"]
  Cases -->|校验绑定版本| Sequences["步骤序列 · 输入和断言"]
  API --> Sequences
  Sequences --> Views
  Host -.-> Device
  Host -.-> Views
  Views <--> Store["SQLite · 视图、特征、按钮和跳转"]
  Device -->|"原始画面"| Vision["视觉 Worker · 内置算法和特征插件"]
  Views --> Vision
  Vision --> Context["上下文插件 · 可选组件树或画面统计"]
  Context --> Match["视图插件 · 补充已登记的候选页面"]
  Match --> Result["识别结果 · matches、needsReview、context"]
```

### 四类插件

| 类型 | 入口 | 责任与示例 |
| --- | --- | --- |
| `device` 设备 | `createDevice` | 发现设备、管理会话、提供画面和支持的操作。一次启用一个设备实现。[鸿蒙 USB](desktop/plugins/harmony-usb/) · [静态画面](examples/plugins/static-device/) |
| `feature` 特征 | `extract`、`match` | 同步提取可保存的特征并返回匹配分数和位置。宿主检查阈值和搜索范围。[区域平均亮度](examples/plugins/mean-brightness/) |
| `context` 上下文 | `collect` | 为本次识别补充数据。需要原始 RGBA 时在清单声明 `pixels: true`。[鸿蒙组件树](desktop/plugins/harmony-tree/) · [帧亮度统计](examples/plugins/frame-stats/) |
| `view` 视图 | `recognize` | 读取视觉结果、已登记的视图和 `requires` 声明的上下文，返回候选 `viewId` 与相似度。[用组件树标题识别视图](examples/plugins/tree-title/) |

### 一次识别会返回什么

1. `recognize_view` 获取一帧原始画面。桌面预览的缩放和滚动不会改变识别坐标。视觉 Worker 执行颜色、模板、轮廓、OCR 以及当前特征使用的扩展算法。
2. 启用的上下文插件补充本次观测。视图插件可以根据这些数据提出候选。例如 `example.tree-title` 会自动请求它依赖的 `harmony.tree`。
3. 顶层 `matches` 按相似度排序，同一视图的证据会合并。多个视图竞争时保留候选并标记 `ambiguous`。出现 `needsReview` 时应对照截图和视图描述复核。自动化步骤仍会单独验证画面和点击目标。

使用扩展时，`context.frameId` 和 `context.capturedAt` 标记原始帧，`context.visual` 保留视觉结果，`context.extensions` 按插件 ID 保存成功值或错误码。组件树在截图后查询，页面可能已经变化。可比较 `startedAt`、`observedAt` 和截图时间，页面切换时重新识别。树查询失败时仍可读取视觉结果。

## 用 MCP 管理插件

以下调用使用与桌面端和 `vibe-testing` 相同的插件目录和配置。无需先连接真机即可管理插件。

| 工具 | 参数示例 | 行为 |
| --- | --- | --- |
| `list_plugins` | `{}` | 查看插件 ID、种类、来源、依赖、错误及启用状态 |
| `install_plugin` | `{"directory":"/absolute/path/to/harmony-tree"}` | 从运行氛围测试的电脑读取已解压目录，桌面确认后复制并启用 |
| `set_plugin_enabled` | `{"id":"harmony.tree","enabled":true}` | 启停已有插件。启用另一个设备插件会替换原来的选择 |
| `remove_plugin` | `{"id":"example.frame-stats"}` | 桌面确认后卸载本地安装的副本，保留原始目录。随包插件可以停用，内置算法常驻 |

### 在鸿蒙真机上联合使用截图和组件树

1. 调用 `list_plugins`。若已列出 `harmony.tree`，直接启用即可。核心版缺少插件时，先安装对应平台的 `harmony-usb` 和 `harmony-tree`。安装参数是氛围测试主机上的绝对目录，不能传下载链接、ZIP 文件或另一台电脑的路径。
2. 检查响应的 `restartRequired`。为真时退出并重新打开氛围测试，重新接入 MCP 后再次查询。确认 `activeDevice` 为 `harmony.usb`，且 `harmony.tree` 的 `active` 为 `true`。`enabled` 和 `nextDevice` 表示下次启动的选择，依赖不满足时插件仍可能无法运行。
3. 连接已选定的鸿蒙设备，调用 `recognize_view`，参数为 `{"plugins":["harmony.tree"]}`。检查 `context.extensions["harmony.tree"].status`，成功时读取 `value`，失败时查看 `code`。
4. 游戏画面不需要组件树时，传 `{"plugins":[]}` 只做视觉识别。省略 `plugins` 时会使用全部正在运行的上下文和视图插件。如果这两类插件都没有运行，省略 `plugins` 的响应会沿用旧格式，不含 `context`。可用 `pluginOptions` 按 ID 传入本次调用的参数。

## 开发插件

参考 [TypeScript 接口定义](desktop/contracts/plugin-sdk.d.ts) 和 [四个可安装示例](examples/plugins/)。每个插件有独立目录和 `plugin.json`，声明 `apiVersion: 1`、唯一的点分 ID、名称、版本、类型与入口文件。可用 `device` 约束设备类型，视图插件可用 `requires` 声明依赖的上下文插件。

入口支持 CommonJS `.cjs`，或仅含可擦除类型语法的 `.cts`、`.ts`。TypeScript 示例使用 `import type` 和 `module.exports`。安装时移除入口文件的类型，运行时直接执行 JavaScript。需要编译或打包依赖的插件，请先构建为独立的 CommonJS 包。特征签名格式发生不兼容变化时应递增 `algorithm.version`。

无真机时，可先在核心版安装 `static-device`、`mean-brightness` 和 `frame-stats`。重启后连接 `static`，调用 `list_feature_algorithms` 查找 `example.mean-brightness`，用 `recognize_view` 读取 `context.extensions["example.frame-stats"]`。静态设备用于验证采集和识别，不支持触控。

## 鸿蒙完整版功能

- **USB 投屏**。设备端使用 AVScreenCapture 采集画面及可选的内部声音，通过 USB 传输硬件编码的 H.264 视频与 PCM 音频。桌面端用 WebCodecs 解码，目标为 30 FPS。
- **设备控制**。支持点击、长按、连续拖动、键盘输入和系统按键。客户端内置 HDC、USB 库和 UiTest 连续触控组件。
- **采集应用安装**。可安装已签名的 HAP，或通过内置 DevEco CLI 授权华为账号，再由 DevEco 签名运行时签名并安装。
- **MCP 接入**。支持查看设备、截图、录屏、输入文字与操作设备。客户端提供 Streamable HTTP 接入信息及工具使用指南。
- **本地视图识别**。用颜色、模板、轮廓和中英文 OCR 识别画面并框出命中区域。左侧视图库随登记实时更新，下方的操作日志记录桌面、CLI 和 MCP 调用。Agent 可以先识别加载页和 Logo 页，再按返回的间隔等待。
- **语言**。桌面客户端与鸿蒙采集端支持简体中文和英文，随各自系统语言显示。

## 模型已经能看懂截图，为什么还要做这个项目？

多模态模型已经能根据截图选择操作。[Open-AutoGLM](https://github.com/zai-org/Open-AutoGLM) 支持通过 HDC 操作鸿蒙设备，[华为 UITest](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/uitest-guidelines/) 也提供截图、控件树查询和输入模拟。开发者可以直接让 Agent 调用这些工具或编写测试脚本。如果模型推理成本继续下降，节省的图片 Token 可能抵不过维护视图库的成本。

这个项目要解决的实际问题是，**Agent 修改代码后，怎样在真机上复现操作、验证结果，并在失败时留下足够的排查证据？** 例如点击开关后连接中断，直接重试可能把已经打开的开关再次关闭。区分“还没点”和“可能已点，结果未知”很重要。

当前的 [`execute_step` 和 `run_test`](desktop/core/views/view-automation.cjs) 支持验证点击步骤。点击前检查当前页面、目标及指定的状态，点击后默认要求连续两张新帧满足预期。返回 `sent_unconfirmed` 时应先核实现状，再决定是否重试。滑动、输入等操作可以通过 MCP 单独调用，尚未纳入这套步骤验证。

### 什么时候值得建库

| 场景 | 建议做法 |
| --- | --- |
| 第一次探索应用、临时排查问题、界面频繁变化 | 让 Agent 直接看截图并操作，省去建库和维护成本。 |
| 自研应用有稳定的控件标识 | 优先评估原生 UITest 脚本。布局变化时，控件标识可能比像素位置更稳定。 |
| 高频回归、自绘控件、地图等难以从控件树定位的区域 | 只登记需要复用的关键特征和状态。用相邻页面、不同设备和异常画面验证，再决定是否扩大覆盖。 |

### 一次跨屏测试暴露的局限

0.1.25 开发期间，我们用平板建立的视图库，在一台 860 × 1920 的直板手机上采集了五个一级页面，每页两张。修正窗口映射后，同一批截图的页面识别从 2/10 提升到 10/10。原库只有 8/10 能通过自动化步骤所需的严格页面校验。在副本中为“灌溉”页补充一条手机外观后，严格校验达到 10/10。

更值得注意的是，在另外 6 种模拟分辨率下，我们只保留底部导航栏附近的画面，页面主体全部留白。原库仍有 25/30 张被识别为对应页面。**选中了“数据”标签，不能证明数据已经加载成功。** 若测试目标是数据加载，就要另行验证内容区的预期记录，并把白屏、加载失败等画面加入负样本。

这些结果来自一台真机和离线回放。`replay_view_samples` 衡量页面识别，无法证明整条操作流程成功。真机截图回放中，快速识别单帧约需 22 毫秒，仅计本地识别，未包含采集、模型推理、输入和页面响应时间。

### 如何判断是否值得继续投入

长期目标是让 Agent 修改代码后，能自行编译、安装、执行真机测试，根据失败现场修复代码并再次验证。下一步优先评估接入控件树、HiLog、崩溃信息和业务断言的收益。

要衡量平台本身和视图库各自带来的收益，可以让同一模型在相同设备上完成同一组任务，比较三种方式。

1. 直接使用 HDC、UITest 和截图。
2. 通过本项目的 MCP 操作设备，不建视图库。
3. 通过 MCP 复用已登记的特征和测试步骤。

分别记录首次跑通和重复执行 100 次的总耗时、Token 消耗、误操作、异常漏检，以及换设备或改版后的维护工时。如果第二种方式没有明显收益，应考虑精简客户端。如果第三种方式节省的成本抵不过建库和维护成本，就应停止扩大视图库。

## 技术栈与 API

| 模块 | 技术 | 主要 API 或命令 |
| --- | --- | --- |
| 桌面客户端 | Electron、Node.js、JavaScript、HTML、CSS | `BrowserWindow`、`contextBridge`、`ipcMain`、`ipcRenderer` |
| 桌面音画与录像 | Chromium WebCodecs、Canvas 2D、Web Audio、MediaRecorder | `VideoDecoder` 解码 H.264，`CanvasRenderingContext2D` 绘制和截图。`AudioContext` 按设备时间戳安排播放，`GainNode` 独立控制电脑音量。`HTMLCanvasElement.captureStream` 和 `MediaRecorder` 录制 WebM，可通过 `createMediaStreamDestination()` 加入 Opus 音轨 |
| 本机视频输出 | H.264 Annex B、SMPTE ST 302M、MPEG-TS、Node.js TCP | [视频输出模块](desktop/core/video-output/) 直接封装 H.264 码流，可附加 48 kHz 双声道 `s302m` 音轨。`net.createServer` 仅监听本机回环，OBS 媒体源可直接接收 |
| 视图与按钮识别 | Node.js Worker Threads、Tesseract.js、PNG/JPEG 解码 | `recognize_view`、`locate_view_target`、`probe_view_features`。OCR 模型随包安装，识别在本地进行 |
| 视图库 | SQLite、Node.js `node:sqlite` | `DatabaseSync` 保存视图、按钮位置和跳转关系，`list_view_library`、`get_view_details` 读取共享数据 |
| 鸿蒙应用和资源 | ArkTS、ArkUI、AbilityKit、ResourceManager、Node-API、C++17、CMake | `UIAbility.onWindowStageCreate` 加载界面，`bundleManager.getBundleInfoForSelfSync` 读取采集端版本，`resourceManager.getStringByNameSync` 获取本地化文字，Node-API 连接 ArkTS 和 C++ |
| 鸿蒙后台录屏任务 | BackgroundTasksKit、WantAgent | `wantAgent.getWantAgent` 创建通知跳转，`backgroundTaskManager.startBackgroundRunning` 以系统的 `BackgroundMode.AUDIO_RECORDING` 申请录屏后台任务，`stopBackgroundRunning` 结束任务 |
| 鸿蒙屏幕采集 | HarmonyOS NDK、AVScreenCapture、NativeWindow | `OH_AVScreenCapture_Create` 和 `OH_AVScreenCapture_Init` 配置采集。`OH_AVScreenCapture_SetStateCallback` 和 `OH_AVScreenCapture_SetErrorCallback` 处理录屏状态及错误。`OH_AVScreenCapture_StartScreenCaptureWithSurface` 把画面送入编码器的输入 Surface，结束时调用 `OH_AVScreenCapture_StopScreenCapture` 和 `OH_AVScreenCapture_Release` |
| 鸿蒙硬件编码 | AVCodec、AVFormat、AVBuffer | `OH_AVCodec_GetCapabilityByCategory` 选择 H.264 硬件编码器，`OH_VideoEncoder_Configure` 配置编码参数，`OH_VideoEncoder_GetSurface` 获取输入 Surface。编码输出通过 `OH_VideoEncoder_RegisterCallback` 注册的回调送入传输队列 |
| 鸿蒙显示参数 | Native Display Manager | `OH_NativeDisplayManager_GetDefaultDisplayWidth`、`OH_NativeDisplayManager_GetDefaultDisplayHeight` 和 `OH_NativeDisplayManager_GetDefaultDisplayRotation` 读取设备屏幕尺寸和方向 |
| 鸿蒙内部声音 | AVScreenCapture、AVBuffer | `OH_AVScreenCapture_SetMicrophoneEnabled(capture, false)` 关闭麦克风。启用内录后，`OH_ALL_PLAYBACK` 配合 `OH_AVScreenCapture_SetDataCallback` 只读取 `OH_SCREEN_CAPTURE_BUFFERTYPE_AUDIO_INNER`，格式为 48 kHz 双声道 16 位小端交错 PCM |
| USB 音画传输 | HDC、TCP、HMT1 / HMT2 | `hdc fport` 将电脑临时回环端口转发到所选设备的 `127.0.0.1:28711`。`net.createConnection` 读取带长度、标志和时间戳的数据包。HMT1 只传 H.264，HMT2 交错传输 H.264 与 PCM，时间戳统一为设备单调时钟微秒 |
| 设备安装与输入 | HDC、HarmonyOS UiTest | `hdc install` 安装 HAP，`hdc shell uitest uiInput` 发送输入，连续触控使用设备上的 UiTest RPC |
| MCP | `@modelcontextprotocol/sdk`、Zod、Streamable HTTP | `McpServer`、`StreamableHTTPServerTransport`；工具支持画面采集、控制和安装已签名 HAP |
| 构建和签名 | npm、Electron Packager、DevEco Studio、Hvigor | `assembleHap` 构建采集 HAP，DevEco CLI 执行账号授权和调试签名材料生成 |

华为开发者文档提供了采集、编码和端口转发接口的完整定义。 [AVScreenCapture](https://developer.huawei.com/consumer/cn/doc/harmonyos-references/capi-native-avscreen-capture-h/) · [视频编码](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-references/capi-native-avcodec-videoencoder-h/) · [HDC](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-Guides/hdc/)

## 源码目录

| 目录 | 用途 |
| --- | --- |
| [`desktop/contracts/`](desktop/contracts/) | 视图和插件命令、参数校验、错误定义、TypeScript 插件接口 |
| [`desktop/core/`](desktop/core/) | 共享 API、[插件宿主](desktop/core/plugin-host.cjs) 和操作日志 |
| [`desktop/core/views/`](desktop/core/views/) | 视图库、SQLite 存储、样本和自动化步骤 |
| [`desktop/core/test-cases/`](desktop/core/test-cases/) | 测试用例、执行计划、逐步实测和历史 |
| [`desktop/core/sequences/`](desktop/core/sequences/) | 序列存储、设备操作与结果校验 |
| [`desktop/core/vision/`](desktop/core/vision/) | 像素处理、匹配算法、OCR、识别 Worker 和[单帧上下文](desktop/core/vision/frame-context.cjs) |
| [`desktop/plugins/`](desktop/plugins/) | 鸿蒙 USB 驱动、签名安装、触控和组件树的具体实现 |
| [`desktop/electron/`](desktop/electron/) | 应用启动、窗口、预加载脚本和 IPC |
| [`desktop/renderer/`](desktop/renderer/) | 界面、视频解码、画布和各功能面板 |
| [`desktop/mcp/`](desktop/mcp/) · [`desktop/cli/`](desktop/cli/) | Streamable HTTP 服务、MCP 工具和本地命令行入口 |
| [`desktop/shared/`](desktop/shared/) | 多个入口共用的语言资源、配置目录选择和画面范围计算 |
| [`examples/plugins/`](examples/plugins/) | 可安装的 TypeScript 示例 |
| [`device/`](device/) | HarmonyOS 采集应用、H.264 编码、内部声音采集与传输协议 |
| [`scripts/`](scripts/) | 桌面发布包和签名素材的构建脚本 |
| [`test/`](test/) | 按桌面模块归类的测试，以及检查依赖方向和启动入口的[模块测试](test/desktop-modules.test.cjs) |

## 从源码运行

建议使用 Node.js 24。运行鸿蒙设备插件时需要 HDC，可来自 DevEco Studio 或 OpenHarmony SDK。

```sh
npm ci
npm start
```

运行 `npm test` 执行桌面端测试，`npm run check:plugins` 检查插件示例的类型。构建环境和签名素材见 [构建发布包](使用说明.md#构建发布包)。支持 Windows x64、macOS Apple Silicon 和 macOS Intel。

| macOS 构建命令 | 产物 |
| --- | --- |
| `npm run package:mac` | 完整版 |
| `npm run package:mac -- --core-only` | 不含鸿蒙设备实现的核心版 |
| `npm run package:mac -- --plugins-only` | 可独立分发的插件目录，含其运行依赖 |
| `npm run package:mac -- --without-tree` | 仅带鸿蒙 USB 设备插件的版本 |

Windows 使用 `npm run package:win` 和对应参数。构建多个版本时，用 `HMT_RELEASE_DIR` 分别指定输出目录，避免同名应用互相覆盖。安装独立鸿蒙插件时请使用 `--plugins-only` 的产物，源码目录引用了仓库中的其他模块。

构建包含鸿蒙设备插件的版本时，macOS 脚本默认从 Git 的 `HEAD` 导出干净的采集端工程。若工作区的桌面版本与 `HEAD` 不同，需使用与当前版本匹配的无凭据签名素材。将其放在输出目录的 `signing-assets/` 下，构建时追加 `--prebuilt-assets`。
