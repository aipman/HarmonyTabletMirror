# 鸿蒙高性能投屏

简体中文 · [English](README.en.md)

鸿蒙高性能投屏（HarmonyTabletMirror）是一款通过 USB 将鸿蒙设备投屏到 Windows 或 macOS 的桌面工具。可以在电脑上用鼠标和键盘控制设备，也可以通过内置 MCP 服务接入 Agent。

## 功能

- **USB 投屏**。设备端使用 AVScreenCapture 采集画面，硬件编码为 H.264。视频经 USB 传输，桌面端使用 WebCodecs 解码，目标为 30 FPS。
- **设备控制**。支持点击、长按、连续拖动、键盘输入和系统按键。客户端内置 HDC、USB 库和 UiTest 连续触控组件。
- **采集应用安装**。可安装已签名的 HAP，或通过内置 DevEco CLI 授权华为账号，再由 DevEco 签名运行时签名并安装。
- **MCP 接入**。支持查看设备、截图、录屏、输入文字与操作设备。客户端提供 Streamable HTTP 接入信息及工具使用指南。
- **本地视图识别**。用颜色、模板、轮廓和中英文 OCR 识别画面并框出命中区域。左侧视图库随登记实时更新，下方的操作日志记录桌面、CLI 和 MCP 调用。Agent 可以先识别加载页和 Logo 页，再按返回的间隔等待。
- **语言**。桌面客户端与鸿蒙采集端支持简体中文和英文，随各自系统语言显示。

## 快速开始

1. 选择与电脑匹配的发布包。支持 Windows x64、macOS Apple Silicon 和 macOS Intel。
2. 解压并打开桌面客户端，将已启用 USB 调试的鸿蒙设备接入电脑。
3. 在客户端选中设备，首次使用时安装「鸿蒙USB投屏」采集应用。设备端点「开启投屏」并授权，桌面端点「连接」。

首次安装、签名依赖、MCP 接入和各平台打包步骤见 [使用说明](使用说明.md) 或 [English user guide](USAGE.en.md)。

## 技术栈与 API

| 模块 | 技术 | 主要 API 或命令 |
| --- | --- | --- |
| 桌面客户端 | Electron、Node.js、JavaScript、HTML、CSS | `BrowserWindow`、`contextBridge`、`ipcMain`、`ipcRenderer` |
| 桌面视频 | Chromium WebCodecs、Canvas 2D、MediaRecorder | `VideoDecoder` 解码 H.264，`CanvasRenderingContext2D` 绘制和截图，`HTMLCanvasElement.captureStream` 和 `MediaRecorder` 录制 WebM |
| 视图与按钮识别 | Node.js Worker Threads、Tesseract.js、PNG/JPEG 解码 | `recognize_view`、`locate_view_target`、`probe_view_features`。OCR 模型随包安装，识别在本地进行 |
| 视图库 | SQLite、Node.js `node:sqlite` | `DatabaseSync` 保存视图、按钮位置和跳转关系，`list_view_library`、`get_view_details` 读取共享数据 |
| 鸿蒙应用和资源 | ArkTS、ArkUI、AbilityKit、ResourceManager、Node-API、C++17、CMake | `UIAbility.onWindowStageCreate` 加载界面，`bundleManager.getBundleInfoForSelfSync` 读取采集端版本，`resourceManager.getStringByNameSync` 获取本地化文字，Node-API 连接 ArkTS 和 C++ |
| 鸿蒙后台录屏任务 | BackgroundTasksKit、WantAgent | `wantAgent.getWantAgent` 创建通知跳转，`backgroundTaskManager.startBackgroundRunning` 以系统的 `BackgroundMode.AUDIO_RECORDING` 申请录屏后台任务，`stopBackgroundRunning` 结束任务 |
| 鸿蒙屏幕采集 | HarmonyOS NDK、AVScreenCapture、NativeWindow | `OH_AVScreenCapture_Create` 和 `OH_AVScreenCapture_Init` 配置采集。`OH_AVScreenCapture_SetStateCallback` 和 `OH_AVScreenCapture_SetErrorCallback` 处理录屏状态及错误。`OH_AVScreenCapture_StartScreenCaptureWithSurface` 把画面送入编码器的输入 Surface，结束时调用 `OH_AVScreenCapture_StopScreenCapture` 和 `OH_AVScreenCapture_Release` |
| 鸿蒙硬件编码 | AVCodec、AVFormat、AVBuffer | `OH_AVCodec_GetCapabilityByCategory` 选择 H.264 硬件编码器，`OH_VideoEncoder_Configure` 配置编码参数，`OH_VideoEncoder_GetSurface` 获取输入 Surface。编码输出通过 `OH_VideoEncoder_RegisterCallback` 注册的回调送入传输队列 |
| 鸿蒙显示参数 | Native Display Manager | `OH_NativeDisplayManager_GetDefaultDisplayWidth`、`OH_NativeDisplayManager_GetDefaultDisplayHeight` 和 `OH_NativeDisplayManager_GetDefaultDisplayRotation` 读取设备屏幕尺寸和方向 |
| 鸿蒙音频设置 | AVScreenCapture 麦克风开关 | `OH_AVScreenCapture_SetMicrophoneEnabled(capture, false)` 关闭麦克风。当前 USB 投屏和 WebM 录制只包含视频画面 |
| USB 视频传输 | HDC、TCP、HMT1 帧协议 | `hdc fport` 将电脑临时回环端口转发到所选设备的 `127.0.0.1:28711`。Node.js `net.createConnection` 读取带帧长度、标志和时间戳的 H.264 数据 |
| 设备安装与输入 | HDC、HarmonyOS UiTest | `hdc install` 安装 HAP，`hdc shell uitest uiInput` 发送输入，连续触控使用设备上的 UiTest RPC |
| MCP | `@modelcontextprotocol/sdk`、Zod、Streamable HTTP | `McpServer`、`StreamableHTTPServerTransport`；工具支持画面采集、控制和安装已签名 HAP |
| 构建和签名 | npm、Electron Packager、DevEco Studio、Hvigor | `assembleHap` 构建采集 HAP，DevEco CLI 执行账号授权和调试签名材料生成 |

华为开发者文档提供了采集、编码和端口转发接口的完整定义。 [AVScreenCapture](https://developer.huawei.com/consumer/cn/doc/harmonyos-references/capi-native-avscreen-capture-h/) · [视频编码](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-references/capi-native-avcodec-videoencoder-h/) · [HDC](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-Guides/hdc/)

## 源码目录

| 目录 | 用途 |
| --- | --- |
| [`desktop/`](desktop/) | Electron 客户端、USB 传输与设备控制、MCP 服务 |
| [`device/`](device/) | HarmonyOS 采集应用、H.264 编码与传输协议 |
| [`scripts/`](scripts/) | 桌面发布包和签名素材的构建脚本 |
| [`test/`](test/) | 桌面端测试 |

## 从源码运行

使用 Node.js 22.12 或更新版本，在已安装 HDC 的开发电脑上运行以下命令。HDC 可来自 DevEco Studio 或 OpenHarmony SDK。

```sh
npm ci
npm start
```

运行 `npm test` 执行桌面端测试。构建发布包所需的各平台工具和签名素材见 [构建发布包](使用说明.md#构建发布包)。
