# HarmonyTabletMirror user guide

[简体中文](使用说明.md) · English

## Open the desktop app

On Windows x64, extract the entire ZIP and open `HarmonyTabletMirror.exe`. On macOS, extract the Apple Silicon or Intel ZIP and open `鸿蒙高性能投屏.app`.

Each package includes the matching HDC and USB library, DevEco CLI, and UiTest live touch components. Mirroring, input, and HUAWEI ID authorization do not require a separate Node.js installation or environment variables.

## Connect and mirror

1. Enable developer mode and USB debugging on the HarmonyOS device. Connect it with a data-capable USB cable and allow debugging.
2. Select the device in the desktop app. For the first installation, choose **Install signed HAP** if you have a signed package for the selected device. To generate debug signing materials, choose **Sign and install capture app** and complete HUAWEI ID authorization in the browser.
3. After installation, open **Harmony USB Mirror** on the selected device. Tap **Start mirroring**, allow system screen recording, then click **Connect** on the computer.
4. Click the mirrored screen for keyboard input. Press `Ctrl + Esc` or click outside the screen to stop keyboard control. If live touch is unavailable, ordinary clicks are still available. Reconnect after changing the device orientation.

Automatic signing requires the DevEco signing runtime. If the package does not include it, the app looks for DevEco Studio in its default installation location. Keep only the target physical USB device connected when generating debug signing materials. The debug profile must contain the device UDID and match the capture app bundle.

The device needs USB HDC debugging, AVScreenCapture Surface recording, and hardware H.264 encoding. The client chooses a bundled UiTest component for the device architecture and UiTest version. If there is no matching component, mirror the device once with DevEco Testing and retry.

## Send video to OBS Studio

Open OBS and FramePilot on the same computer. Start mirroring and open **Video output** at the bottom of FramePilot. Choose one method below. Video uses port `38766` by default. Automatic setup also uses the OBS WebSocket control port, which defaults to `4455`.

### Add a Media Source manually

Manual setup works without WebSocket or a password.

1. In FramePilot, click **Start video output**. If the port is in use, choose a free port from 1024 to 65535.
2. In OBS, select a scene. Under **Sources**, click **+** → **Media** (**Media Source** in some versions). Select **Create New** and click **OK**.
3. Clear **Local File** in the properties window to reveal **Input** and **Input Format**. Under **Add a Media Source manually** in FramePilot, copy and paste one field at a time, then click **OK** in OBS.

| OBS field | FramePilot button | Value |
| --- | --- | --- |
| Input | Copy URL | The full video URL, defaulting to `tcp://127.0.0.1:38766` |
| Input Format | Copy format | Always use lowercase `mpegts` for the stream container |

Keep the default **Network Buffering**. To shorten initial probing, try `probesize=32 analyzeduration=1 fpsprobesize=0` under **FFmpeg Options**. Clear these options if playback fails.

### Connect to OBS

1. Select the program scene in OBS and open **Tools → WebSocket Server Settings**. Select **Enable WebSocket server**, keep **Enable Authentication** checked, note the **Server Port** and click **Apply**.
2. Click **Show Connect Info**. In **WebSocket Connect Info**, click **Copy** next to **Server Password**. Under **Connect to OBS** in FramePilot, paste it into **OBS password (never saved)** and set **WebSocket port** to the server port from step 1.
3. Click **Check OBS** to verify the scene name without modifying it. When ready, click **Connect**. FramePilot starts video output if needed, fills in **Input** and **Input Format**, and adds or reuses `FramePilot (video port)` in the current program scene. New sources fit inside the canvas. Existing sources keep their placement.

FramePilot clears the password after connecting or closing the panel. Keep it out of agent messages. CLI and MCP expose `video_output_obs_detect` and `video_output_obs_connect`. For password-protected connections, use the desktop panel. Use manual setup for source conflicts or if streaming, recording, the virtual camera or the replay buffer is active.

### Verify playback and stop sharing

Check the OBS preview. A connected client only indicates a TCP connection. If a static screen stays black, change the device screen for a few seconds, or enable **Keep sending still frames** in Harmony USB Mirror 1.0.19 or later and restart mirroring. This option appears on API 18 or later, defaults to off and may increase power use.

Frame rate and bitrate cover one second of muxed video. Drops are counted across slow receivers. OBS decoding and buffering can add delay, so use the local preview for interactive control. **Stop video output** keeps mirroring active and preserves the OBS source. Disconnecting, switching devices or restarting a session after rotation stops sharing. Start the output again after reconnecting.

The stream contains H.264 video only. Desktop controls and recognition outlines are excluded. Up to four clients on this computer can read the loopback stream without authentication while it is on. Keep MCP addresses and tokens out of OBS. Starting output does not start recording or broadcasting.

**Output-only mode** is off by default. It stops forwarding video to the window and releases the local decoder while OBS stays connected. Screenshots, recognition and local recording are unavailable and pending captures are cancelled. Resume the preview without reconnecting OBS, or stop video output to resume preview only.

CLI and MCP commands include `video_output_list`, `video_output_start`, `video_output_set_pure_mode`, `video_output_status`, `video_output_clients`, `video_output_stats` and `video_output_stop`. From the application directory, run `.\hmt-view.cmd video_output_start` in Windows PowerShell or `./hmt-view video_output_start` on macOS. An optional `deviceId` must match the active session. Pass `{"pureMode":true}` when starting or changing the mode. Use `video_output_set_pure_mode` with `{"pureMode":false}` to restore preview.

## Connect an MCP client

1. In the bottom-right corner, select **Enable MCP server**, then **Copy agent setup prompt**.
2. Use Streamable HTTP and copy the current URL and `Authorization` header into your agent client. The token grants screen access and device control. Share it only with your authorized agent client.
3. Call `help`, then `download_skill`. Select the intended USB device before operating it. See the [bundled MCP guide](desktop/mcp-skill/SKILL.en.md).

## Recognize a view locally

Browse the library on the left side of the main window. Select **Manage views** to open the editor. Enter an application ID and a name to create a group or register a view. Views under **Ungrouped** can be moved to another group in the same app. The desktop UI, CLI, and MCP share this library.

Once mirroring is active, capture a frame, select a stable title or icon, choose an algorithm, and save it as a required feature. Enter a button ID to register a button, with an optional state and search region. Test on a separate frame. Use **Recognize view** or **Locate button** to highlight live matches. The main window also has a **Recognize view** shortcut before **Manage views**. The highlight shows the feature type and match score. Set the view type to **Loading screen** or **Logo screen** to return a suggested wait time to MCP clients.

The **Activity log** below the tree can be collapsed. Expand a row for its timestamps and result summary. The client keeps the most recent 300 entries locally.

With the desktop app running, call the view library from the release directory:

```powershell
.\hmt-view.cmd list_view_library
'{"appId":"game","name":"Daily"}' | .\hmt-view.cmd create_view_group -
```

Use `./hmt-view` on macOS or `npm run view -- list_view_library` when running from source. The CLI connects to the local desktop app and uses the same view command names and arguments as MCP. `capture_view_reference` gets a CLI `frameRef` for registration or testing.

## Move the view library

The desktop client stores its view library in `visual-views.sqlite` in its user data folder. On first access after upgrading, it imports the older `visual-views.json` with view IDs, target positions, and transitions intact. It keeps the original JSON as a backup.

Quit the desktop client on both computers before copying `visual-views.sqlite` into the destination client's user data folder. The default folders are `%APPDATA%\鸿蒙高性能投屏` on Windows and `~/Library/Application Support/鸿蒙高性能投屏` on macOS. Installations upgraded from the previous product name can still use the neighboring `鸿蒙平板投屏` folder. Back up any existing database at the destination.

## Build the packages

Run `npm ci` using Node.js 22.12 or later. Place each platform's HDC, USB library, and notice from the [OpenHarmony SDK](https://repo.huaweicloud.com/openharmony/os/6.1-Release/) in its target directory under `dist/host-tools`. Use `win32-x64/hdc`, `darwin-arm64/hdc`, or `darwin-x64/hdc`. Download the [HOScrcpy SDK JAR](https://gitcode.com/OpenHarmonyToolkitsPlaza/HOScrcpy/releases/download/v1.0.16-beta/hosScrcpy-1.0.18-beta.jar) to `dist/host-tools/hosScrcpy-1.0.18-beta.jar`.

- On a Mac with DevEco Studio, run `npm run prepare:signing` to prepare the current version's capture HAP and development signing template.
- Run `npm run package:mac` on macOS. To use prepared signing assets, run `npm run package:mac -- --prebuilt-assets`. Set `HMT_MAC_ARCH` to `arm64` or `x64` if you need to select the target explicitly.
- On Windows, copy the current `dist/signing-assets` into place and run `npm run package:win`.

To include the DevEco signing runtime, supply the matching `deveco-runtime` directory for your build target. Use the Studio root layout on Windows and place the Studio contents under `Contents` on macOS. Local signing materials stay on the build machine.

You can also set `HMT_DEVECO_CLT_DIR` to the matching Huawei Command Line Tools and `HMT_DEVECO_JAVA_HOME` to a complete Java 21 runtime when building the package. The packager checks the Java modules required for signing. The app locates the bundled runtime automatically.
