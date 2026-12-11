# 鸿蒙高性能投屏

简体中文 · [English](README.en.md)

鸿蒙高性能投屏（HarmonyTabletMirror）是一款通过 USB 将鸿蒙设备投屏到 Windows 或 macOS 的桌面工具。可以在电脑上用鼠标和键盘控制设备，也可以通过内置 MCP 服务接入 Agent。

## 功能

- **USB 投屏**。设备端使用 AVScreenCapture 采集画面，硬件编码为 H.264。视频经 USB 传输，桌面端使用 WebCodecs 解码，目标为 30 FPS。
- **设备控制**。支持点击、长按、连续拖动、键盘输入和系统按键。客户端内置 HDC、USB 库和 UiTest 连续触控组件。
- **采集应用安装**。可安装已签名的 HAP，或通过内置 DevEco CLI 授权华为账号，再由 DevEco 签名运行时签名并安装。
- **MCP 接入**。支持查看设备、截图、录屏、输入文字与操作设备。客户端提供 Streamable HTTP 接入信息及工具使用指南。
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
| 桌面视频 | Chromium WebCodecs、Canvas 2D、MediaRecorder | `VideoDecoder` 解码 H.264，`CanvasRenderingContext2D` 绘制和截图，`MediaRecorder` 录制 WebM |
| 鸿蒙采集 | ArkTS、ArkUI、HarmonyOS NDK、C++17、CMake | `OH_AVScreenCapture_StartScreenCaptureWithSurface`、`OH_VideoEncoder_GetSurface`、`OH_NativeDisplayManager_GetDefaultDisplayRotation`；通过 Node-API 连接 ArkTS 和 C++ |
| 鸿蒙应用和资源 | AbilityKit、BackgroundTasksKit、ResourceManager | `getBundleInfoForSelfSync`、`startBackgroundRunning`、`getStringByNameSync` |
| USB 传输与输入 | HDC、设备端 TCP、HarmonyOS UiTest | `hdc fport`、`hdc install`、`hdc shell uitest uiInput`，连续触控使用设备上的 UiTest RPC |
| MCP | `@modelcontextprotocol/sdk`、Zod、Streamable HTTP | `McpServer`、`StreamableHTTPServerTransport`；工具支持画面采集、控制和安装已签名 HAP |
| 构建和签名 | npm、Electron Packager、DevEco Studio、Hvigor | `assembleHap` 构建采集 HAP，DevEco CLI 执行账号授权和调试签名材料生成 |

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
