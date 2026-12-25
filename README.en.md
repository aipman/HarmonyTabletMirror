# Vibe Testing

[简体中文](README.md) · English

**Vibe Testing** lets you describe a test in plain language, explore a real device with an agent, and save the verified steps and assertions for future runs. For example, ask the agent to open a menu from the home screen and check two entries without submitting any changes. After a code change, replay that sequence and inspect the failed step and its screenshot.

The desktop app runs on Windows and macOS. The bundled device plugin supports HarmonyOS over USB. Other device types can be added through plugins.

## Upgrading from older versions

FramePilot became Vibe Testing in 0.1.38. The npm package is `vibe-testing`. Open `氛围测试.app` on macOS (`com.vibetesting.mac`) or `VibeTesting.exe` on Windows.

- Quit the old app before upgrading. The desktop app and CLI reuse your view library, test sequences and settings. Existing scripts can keep using `hmt-view` alongside the new `vibe-testing` launcher.
- Vibe Testing Capture uses the new HarmonyOS bundle ID `com.vibetesting.capture`. Stop the old stream, then sign and install the new capture app for the selected device. The old app remains installed. See the [upgrade instructions](USAGE.en.md#upgrading-from-an-earlier-version) for manually installed USB plugins.
- New MCP setups use `vibe_testing`. Existing clients can keep `harmony_device` or `framepilot` as a local alias. Check the active URL and authorization, and register the service only once. In HarmonyOS mode, call `download_skill` to get the updated [`vibe-testing-mcp/SKILL.md`](desktop/mcp-skill/SKILL.en.md).

## Features

- **Agent conversations.** Connect a locally installed, signed-in Codex or OpenCode CLI. The right panel renders Markdown and lets you choose an agent and model per conversation. Conversations can run in parallel with exclusive access for device control.

- **USB mirroring.** The capture app uses AVScreenCapture to stream hardware-encoded H.264 video and optional PCM device audio over USB. WebCodecs decodes the video at a target of 30 FPS.
- **Device input.** Click, long-press, drag, type, and send system keys. The desktop packages include HDC, its USB library, and UiTest live touch components.
- **Capture app setup.** Install an existing signed HAP or authorize your HUAWEI ID with the bundled DevEco CLI and use the DevEco signing runtime to sign and install the capture app.
- **MCP.** List devices, take screenshots, record video, type text, and control the device. The desktop client provides Streamable HTTP setup details and a tool guide.
- **Local view recognition.** Color, templates, contours, and Chinese or English OCR identify screens and highlight matches. The shared tree updates as views are registered, with a desktop, CLI, and MCP activity log below it. Agents can recognize loading and logo screens before deciding whether to capture an image.
- **Languages.** The desktop and device apps follow their system language and support English and Simplified Chinese.

## Quick start

1. Choose a package for Windows x64, macOS Apple Silicon, or macOS Intel.
2. Extract the package and launch the desktop app. Connect a HarmonyOS device over USB and allow USB debugging on the device.
3. Select the device in the desktop app and install **Vibe Testing Capture** if needed. Open it on the device and enable **Capture device audio** if desired. Tap **Start mirroring**, click **Connect** on the computer and allow screen recording when prompted on the device.

See the [user guide](USAGE.en.md) for first-time signing, MCP setup, and packaging.

## Test cases and regression runs

Version **0.1.42** adds a separate test case library. Existing sequences remain available to bind to new cases. Upgrading does not automatically convert them.

The left activity bar opens **Test cases, Views, Step sequences and Activity log**. Views opens by default. Click the active tab again to collapse it. Drag the divider to resize the sidebar. The preview stays in the middle and agent chat stays on the right. Control-click a saved case, view or step to reference it in chat. Control-drag on the preview to mark a region.

A case describes the behavior to verify. The view library identifies screens and targets. A sequence implements device actions and checks. The case model combines [Azure Test Plans action and expected result pairs](https://learn.microsoft.com/en-us/azure/devops/test/create-test-cases?view=azure-devops), [TestRail preconditions and step results](https://support.testrail.com/hc/en-us/articles/14927678348052-Test-case-templates) and [Gherkin's Given, When and Then](https://cucumber.io/docs/gherkin/reference/).

1. Write a case offline with a title, optional preconditions and postconditions, and ordered steps. Pair each `action` with an observable `expectedResult`. For example, open Profile and check that Notifications is visible. Saving never operates the device.
2. For a manual run, record each observation and its status. For automation, bind each step to a reviewed `sequenceId` and `sequenceRevision`. Each sequence must end with `assert_frame`, `recognize_view` with a specific `viewId`, or `execute_step` with a `linkId`. Verify that the check covers the written expectation.
3. Confirm the device and prerequisites before running. All bindings are checked before any input. A run executes up to 128 instructions in total, stops on failure and marks remaining steps as skipped. Review and rebind changed sequences. Handle textual preconditions and postconditions yourself.

Desktop, MCP and CLI use the [same contract](desktop/contracts/test-case-contract.cjs) through `mirror.testCase(method, args, context)`. Use `list_test_cases` and `get_test_case` to inspect, `save_test_case` to create or replace, `run_test_case` for automatic execution, `record_test_case_result` for manual observations and `list_test_case_runs` for history. See the [agent examples](desktop/mcp-skill/SKILL.en.md#manage-test-cases-and-observations).

Cases and snapshots of historical results live in `test-cases.sqlite` in the profile directory. Sequences remain in `step-sequences.sqlite`. Existing view and sequence exports exclude cases and history. `remove_test_case` deletes the case and its history, leaving views and sequences intact.

## Play device audio on your computer

Vibe Testing 0.1.38 and Vibe Testing Capture 1.0.28 support audio from apps on the device. Capture is off by default. The microphone stays off, and the system or individual apps may restrict capture. Enable capture and reconnect to hear the audio automatically. Vibe Testing uses device timestamps to keep the preview in sync, even with OBS closed.

The L and R waveforms below the preview show six seconds of stereo peaks, scrolling from right to left. **Playback volume** and **Mute locally** affect only this computer. **Volume −** and **Volume +** adjust the device itself. OBS output and WebM recordings have separate opt-ins. See [playback and recording settings](USAGE.en.md#play-device-audio-on-your-computer).

## Use OBS Studio

Start mirroring and open **Video output** at the bottom of Vibe Testing. New streams default to video only. To include device audio, select **Send audio to OBS** before using either method. Stop output before changing the audio track.

- **Add a Media Source manually** without WebSocket. Start video output, add **Media** under **Sources** in OBS and clear **Local File**. Use **Copy URL** to fill in **Input** and **Copy format** to paste `mpegts` into **Input Format**.
- **Connect to OBS** fills in both fields automatically. In OBS, open **Tools → WebSocket Server Settings**, enable the server and authentication, then click **Apply**. Copy the server password from **Show Connect Info**. Enter the WebSocket port (default `4455`) and password in Vibe Testing. Click **Check OBS** to verify the scene, then **Connect** to start video output and add or reuse a media source in the current program scene. Vibe Testing does not save the password.

Keep the default **Network Buffering**. For streams with audio, leave **FFmpeg Options** blank and adjust levels in the OBS Audio Mixer. Sharing is off by default. While enabled, applications on this computer can read the video and any selected audio track without a token.

**Output-only mode** pauses local preview, decoding and audio playback. OBS still receives video and any selected audio track. Click **Resume preview** or stop output to restore local playback. The desktop, CLI and MCP share one output service. See [OBS setup and still screens](USAGE.en.md#send-video-to-obs-studio) and [CLI and MCP commands](USAGE.en.md#control-audio-and-output-with-the-cli-and-mcp).

## Stack and APIs

| Area | Stack | Main APIs or commands |
| --- | --- | --- |
| Desktop | Electron, Node.js, JavaScript, HTML, CSS | `BrowserWindow`, `contextBridge`, `ipcMain`, `ipcRenderer` |
| Desktop playback and recording | Chromium WebCodecs, Canvas 2D, Web Audio, MediaRecorder | `VideoDecoder` decodes H.264 and `CanvasRenderingContext2D` draws frames and screenshots. `AudioContext` schedules playback using device timestamps. `GainNode` controls local volume. `HTMLCanvasElement.captureStream` and `MediaRecorder` record WebM with an optional Opus track via `createMediaStreamDestination()` |
| Local video output | H.264 Annex B, SMPTE ST 302M, MPEG-TS, Node.js TCP | [Video output](desktop/core/video-output/) remuxes H.264 without re-encoding, optionally adds a 48 kHz stereo `s302m` track and serves OBS Media Source on loopback via `net.createServer` |
| View and button recognition | Node.js Worker Threads, Tesseract.js, PNG/JPEG decoding | `recognize_view`, `locate_view_target`, and `probe_view_features`. OCR runs locally with bundled models |
| View library | SQLite, Node.js `node:sqlite` | `DatabaseSync` stores views, target positions, and transitions. `list_view_library` and `get_view_details` read the shared library |
| HarmonyOS app and resources | ArkTS, ArkUI, AbilityKit, ResourceManager, Node-API, C++17, CMake | `UIAbility.onWindowStageCreate` loads the UI, `bundleManager.getBundleInfoForSelfSync` reads the capture app version, and `resourceManager.getStringByNameSync` loads localized strings. Node-API connects ArkTS and C++ |
| HarmonyOS background capture task | BackgroundTasksKit, WantAgent | `wantAgent.getWantAgent` sets the notification action. `backgroundTaskManager.startBackgroundRunning` requests the system's `BackgroundMode.AUDIO_RECORDING` mode for background screen capture. `stopBackgroundRunning` ends the task |
| HarmonyOS screen capture | HarmonyOS NDK, AVScreenCapture, NativeWindow | `OH_AVScreenCapture_Create` and `OH_AVScreenCapture_Init` configure capture. `OH_AVScreenCapture_SetStateCallback` and `OH_AVScreenCapture_SetErrorCallback` handle status changes and errors. `OH_AVScreenCapture_StartScreenCaptureWithSurface` feeds frames to the encoder input surface. `OH_AVScreenCapture_StopScreenCapture` and `OH_AVScreenCapture_Release` end capture |
| HarmonyOS hardware encoding | AVCodec, AVFormat, AVBuffer | `OH_AVCodec_GetCapabilityByCategory` selects an H.264 hardware encoder, `OH_VideoEncoder_Configure` sets its parameters, and `OH_VideoEncoder_GetSurface` supplies the input surface. The output callback registered with `OH_VideoEncoder_RegisterCallback` queues encoded frames for transport |
| HarmonyOS display information | Native Display Manager | `OH_NativeDisplayManager_GetDefaultDisplayWidth`, `OH_NativeDisplayManager_GetDefaultDisplayHeight`, and `OH_NativeDisplayManager_GetDefaultDisplayRotation` read the device display dimensions and orientation |
| HarmonyOS device audio | AVScreenCapture, AVBuffer | `OH_AVScreenCapture_SetMicrophoneEnabled(capture, false)` disables the microphone. With capture enabled, `OH_ALL_PLAYBACK` and `OH_AVScreenCapture_SetDataCallback` read only `OH_SCREEN_CAPTURE_BUFFERTYPE_AUDIO_INNER` as 48 kHz stereo interleaved 16-bit little-endian PCM |
| USB media transport | HDC, TCP, HMT1 / HMT2 | `hdc fport` forwards a temporary desktop loopback port to `127.0.0.1:28711` on the selected device. `net.createConnection` reads packets with sizes, flags and timestamps. HMT1 carries H.264 only. HMT2 interleaves H.264 and PCM using the device’s monotonic clock in microseconds |
| App installation and device input | HDC, HarmonyOS UiTest | `hdc install` installs HAPs, `hdc shell uitest uiInput` sends input, and live touch uses the on-device UiTest RPC |
| MCP | `@modelcontextprotocol/sdk`, Zod, Streamable HTTP | `McpServer`, `StreamableHTTPServerTransport`; tool calls capture the screen, control devices, and install signed HAPs |
| Build and signing | npm, Electron Packager, DevEco Studio, Hvigor | `assembleHap` builds the capture HAP; DevEco CLI handles account authorization and generates debug signing materials |

Huawei documents the capture, hardware encoding, and port forwarding interfaces. [AVScreenCapture](https://developer.huawei.com/consumer/en/doc/harmonyos-references/capi-native-avscreen-capture-h/) · [Video encoding](https://developer.huawei.com/consumer/en/doc/harmonyos-references/capi-native-avcodec-videoencoder-h/) · [HDC](https://developer.huawei.com/consumer/en/doc/HarmonyOS-Guides/hdc/)

## Source layout

| Directory | Purpose |
| --- | --- |
| [`desktop/`](desktop/) | Electron client, USB transport and device input, MCP server |
| [`desktop/core/test-cases/`](desktop/core/test-cases/) | Test case definitions, sequence bindings and run history |
| [`desktop/core/sequences/`](desktop/core/sequences/) | Sequence storage, execution and assertions |
| [`device/`](device/) | HarmonyOS capture app, hardware H.264 encoding, device audio capture and transport protocol |
| [`scripts/`](scripts/) | Desktop packaging and signing asset preparation |
| [`test/`](test/) | Desktop tests |

## Run from source

Use a development computer with Node.js 22.12 or later and HDC from DevEco Studio or the OpenHarmony SDK. Install the dependencies and launch the client.

```sh
npm ci
npm start
```

Run `npm test` for the desktop test suite. See [building the packages](USAGE.en.md#build-the-packages) for platform tools and signing assets.
