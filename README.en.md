# HarmonyTabletMirror

[简体中文](README.md) · English

HarmonyTabletMirror streams a HarmonyOS device to Windows or macOS over USB. Control the device from your computer with a mouse and keyboard, or connect an agent through the bundled MCP server.

## Features

- **USB mirroring.** The capture app uses AVScreenCapture and hardware H.264 encoding. Video travels over USB and is decoded with WebCodecs, with a target of 30 FPS.
- **Device input.** Click, long-press, drag, type, and send system keys. The desktop packages include HDC, its USB library, and UiTest live touch components.
- **Capture app setup.** Install an existing signed HAP or authorize your HUAWEI ID with the bundled DevEco CLI and use the DevEco signing runtime to sign and install the capture app.
- **MCP.** List devices, take screenshots, record video, type text, and control the device. The desktop client provides Streamable HTTP setup details and a tool guide.
- **Local view recognition.** Color, templates, contours, and Chinese or English OCR identify screens and highlight matches. The shared tree updates as views are registered, with a desktop, CLI, and MCP activity log below it. Agents can recognize loading and logo screens before deciding whether to capture an image.
- **Languages.** The desktop and device apps follow their system language and support English and Simplified Chinese.

## Quick start

1. Choose a package for Windows x64, macOS Apple Silicon, or macOS Intel.
2. Extract the package and launch the desktop app. Connect a HarmonyOS device over USB and allow USB debugging on the device.
3. Select the device in the desktop app and install **Harmony USB Mirror** if needed. Open it on the device, tap **Start mirroring**, and allow screen recording. Then click **Connect** on the computer.

See the [user guide](USAGE.en.md) for first-time signing, MCP setup, and packaging.

## Use OBS Studio

Start mirroring, open **Video output** at the bottom of FramePilot and choose one method.

- **Add a Media Source manually** without WebSocket. Start video output, add **Media** under **Sources** in OBS and clear **Local File**. Use **Copy URL** to fill in **Input** and **Copy format** to paste `mpegts` into **Input Format**.
- **Connect to OBS** fills in both fields automatically. In OBS, open **Tools → WebSocket Server Settings**, enable the server and authentication, then click **Apply**. Copy the server password from **Show Connect Info**. Enter the WebSocket port (default `4455`) and password in FramePilot. Click **Check OBS** to verify the scene, then **Connect** to start video output and add or reuse a media source in the current program scene. FramePilot does not save the password.

Video sharing is off by default. While enabled, applications on this computer can read the video without a token. Audio is not included.

Enable **Output-only mode** to suspend the local preview and decoder while keeping OBS connected. Resume the preview or stop output to restore it. The desktop, CLI and MCP share one output service. See the [setup guide](USAGE.en.md#send-video-to-obs-studio) for commands, still screens and playback settings.

## Stack and APIs

| Area | Stack | Main APIs or commands |
| --- | --- | --- |
| Desktop | Electron, Node.js, JavaScript, HTML, CSS | `BrowserWindow`, `contextBridge`, `ipcMain`, `ipcRenderer` |
| Desktop video | Chromium WebCodecs, Canvas 2D, MediaRecorder | `VideoDecoder` decodes H.264, `CanvasRenderingContext2D` draws frames and screenshots, and `HTMLCanvasElement.captureStream` and `MediaRecorder` record WebM |
| Local video output | H.264 Annex B, MPEG-TS, Node.js TCP | [Video output](desktop/core/video-output/) remuxes encoded frames without re-encoding and serves OBS Media Source on loopback via `net.createServer` |
| View and button recognition | Node.js Worker Threads, Tesseract.js, PNG/JPEG decoding | `recognize_view`, `locate_view_target`, and `probe_view_features`. OCR runs locally with bundled models |
| View library | SQLite, Node.js `node:sqlite` | `DatabaseSync` stores views, target positions, and transitions. `list_view_library` and `get_view_details` read the shared library |
| HarmonyOS app and resources | ArkTS, ArkUI, AbilityKit, ResourceManager, Node-API, C++17, CMake | `UIAbility.onWindowStageCreate` loads the UI, `bundleManager.getBundleInfoForSelfSync` reads the capture app version, and `resourceManager.getStringByNameSync` loads localized strings. Node-API connects ArkTS and C++ |
| HarmonyOS background capture task | BackgroundTasksKit, WantAgent | `wantAgent.getWantAgent` sets the notification action. `backgroundTaskManager.startBackgroundRunning` requests the system's `BackgroundMode.AUDIO_RECORDING` mode for background screen capture. `stopBackgroundRunning` ends the task |
| HarmonyOS screen capture | HarmonyOS NDK, AVScreenCapture, NativeWindow | `OH_AVScreenCapture_Create` and `OH_AVScreenCapture_Init` configure capture. `OH_AVScreenCapture_SetStateCallback` and `OH_AVScreenCapture_SetErrorCallback` handle status changes and errors. `OH_AVScreenCapture_StartScreenCaptureWithSurface` feeds frames to the encoder input surface. `OH_AVScreenCapture_StopScreenCapture` and `OH_AVScreenCapture_Release` end capture |
| HarmonyOS hardware encoding | AVCodec, AVFormat, AVBuffer | `OH_AVCodec_GetCapabilityByCategory` selects an H.264 hardware encoder, `OH_VideoEncoder_Configure` sets its parameters, and `OH_VideoEncoder_GetSurface` supplies the input surface. The output callback registered with `OH_VideoEncoder_RegisterCallback` queues encoded frames for transport |
| HarmonyOS display information | Native Display Manager | `OH_NativeDisplayManager_GetDefaultDisplayWidth`, `OH_NativeDisplayManager_GetDefaultDisplayHeight`, and `OH_NativeDisplayManager_GetDefaultDisplayRotation` read the device display dimensions and orientation |
| HarmonyOS audio settings | AVScreenCapture microphone control | `OH_AVScreenCapture_SetMicrophoneEnabled(capture, false)` disables the microphone. USB mirroring and WebM recording currently carry video only |
| USB video transport | HDC, TCP, HMT1 framing | `hdc fport` forwards a temporary desktop loopback port to `127.0.0.1:28711` on the selected device. Node.js `net.createConnection` reads the H.264 stream with frame sizes, flags, and timestamps |
| App installation and device input | HDC, HarmonyOS UiTest | `hdc install` installs HAPs, `hdc shell uitest uiInput` sends input, and live touch uses the on-device UiTest RPC |
| MCP | `@modelcontextprotocol/sdk`, Zod, Streamable HTTP | `McpServer`, `StreamableHTTPServerTransport`; tool calls capture the screen, control devices, and install signed HAPs |
| Build and signing | npm, Electron Packager, DevEco Studio, Hvigor | `assembleHap` builds the capture HAP; DevEco CLI handles account authorization and generates debug signing materials |

Huawei documents the capture, hardware encoding, and port forwarding interfaces. [AVScreenCapture](https://developer.huawei.com/consumer/en/doc/harmonyos-references/capi-native-avscreen-capture-h/) · [Video encoding](https://developer.huawei.com/consumer/en/doc/harmonyos-references/capi-native-avcodec-videoencoder-h/) · [HDC](https://developer.huawei.com/consumer/en/doc/HarmonyOS-Guides/hdc/)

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
