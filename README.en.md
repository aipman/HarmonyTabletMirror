# HarmonyTabletMirror

[简体中文](README.md) · English

HarmonyTabletMirror streams a HarmonyOS device to Windows or macOS over USB. Control the device from your computer with a mouse and keyboard, or connect an agent through the bundled MCP server.

## Features

- **USB mirroring.** The capture app uses AVScreenCapture and hardware H.264 encoding. Video travels over USB and is decoded with WebCodecs, with a target of 30 FPS.
- **Device input.** Click, long-press, drag, type, and send system keys. The desktop packages include HDC, its USB library, and UiTest live touch components.
- **Capture app setup.** Install an existing signed HAP or authorize your HUAWEI ID with the bundled DevEco CLI and use the DevEco signing runtime to sign and install the capture app.
- **MCP.** List devices, take screenshots, record video, type text, and control the device. The desktop client provides Streamable HTTP setup details and a tool guide.
- **Languages.** The desktop and device apps follow their system language and support English and Simplified Chinese.

## Quick start

1. Choose a package for Windows x64, macOS Apple Silicon, or macOS Intel.
2. Extract the package and launch the desktop app. Connect a HarmonyOS device over USB and allow USB debugging on the device.
3. Select the device in the desktop app and install **Harmony USB Mirror** if needed. Open it on the device, tap **Start mirroring**, and allow screen recording. Then click **Connect** on the computer.

See the [user guide](USAGE.en.md) for first-time signing, MCP setup, and packaging.

## Stack and APIs

| Area | Stack | Main APIs or commands |
| --- | --- | --- |
| Desktop | Electron, Node.js, JavaScript, HTML, CSS | `BrowserWindow`, `contextBridge`, `ipcMain`, `ipcRenderer` |
| Desktop video | Chromium WebCodecs, Canvas 2D, MediaRecorder | `VideoDecoder` for H.264, `CanvasRenderingContext2D` for drawing and screenshots, `MediaRecorder` for WebM recording |
| HarmonyOS capture | ArkTS, ArkUI, HarmonyOS NDK, C++17, CMake | `OH_AVScreenCapture_StartScreenCaptureWithSurface`, `OH_VideoEncoder_GetSurface`, `OH_NativeDisplayManager_GetDefaultDisplayRotation`; Node-API connects ArkTS and C++ |
| HarmonyOS app and resources | AbilityKit, BackgroundTasksKit, ResourceManager | `getBundleInfoForSelfSync`, `startBackgroundRunning`, `getStringByNameSync` |
| USB transport and input | HDC, device-side TCP, HarmonyOS UiTest | `hdc fport`, `hdc install`, `hdc shell uitest uiInput`; continuous touch uses the on-device UiTest RPC |
| MCP | `@modelcontextprotocol/sdk`, Zod, Streamable HTTP | `McpServer`, `StreamableHTTPServerTransport`; tool calls capture the screen, control devices, and install signed HAPs |
| Build and signing | npm, Electron Packager, DevEco Studio, Hvigor | `assembleHap` builds the capture HAP; DevEco CLI handles account authorization and generates debug signing materials |

## Source layout

| Directory | Purpose |
| --- | --- |
| [`desktop/`](desktop/) | Electron client, USB transport and device input, MCP server |
| [`device/`](device/) | HarmonyOS capture app, hardware H.264 encoding, and transport protocol |
| [`scripts/`](scripts/) | Desktop packaging and signing asset preparation |
| [`test/`](test/) | Desktop tests |

## Run from source

Use a development computer with Node.js 22.12 or later and HDC from DevEco Studio or the OpenHarmony SDK. Install the dependencies and launch the client.

```sh
npm ci
npm start
```

Run `npm test` for the desktop test suite. See [building the packages](USAGE.en.md#build-the-packages) for platform tools and signing assets.
