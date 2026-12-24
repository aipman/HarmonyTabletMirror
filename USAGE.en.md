# Vibe Testing user guide

[简体中文](使用说明.md) · English

## Open the desktop app

On Windows x64, extract the entire ZIP and open `VibeTesting.exe`. On macOS, extract the Apple Silicon or Intel ZIP and open `氛围测试.app` (Vibe Testing).

The full package includes the matching HDC and USB library, DevEco CLI, and UiTest live touch components. Mirroring, input, and HUAWEI ID authorization do not require a separate Node.js installation or environment variables.

## Upgrading from an earlier version

1. Quit FramePilot before opening Vibe Testing 0.1.38. The desktop app and CLI reuse the existing view library, test sequences and settings. Both `vibe-testing` and the legacy `hmt-view` launcher start the same CLI.
2. A manually installed `harmony.usb` plugin takes precedence over the bundled copy. If you installed it yourself, remove the old copy in **Manage plugins** and restart. Use the new bundled plugin or, for the core edition, install the matching standalone plugin and restart. Skip this step if you have always used the bundled plugin.
3. Stop mirroring in the old app. The new Vibe Testing Capture bundle is `com.vibetesting.capture`. The old Harmony USB Mirror HAP and provisioning profile belong to a different bundle. Sign and install the new app on the selected device, or provide a HAP signed for that bundle and device. The old app stays installed.
4. For an external agent, verify the active MCP URL and authorization and [update the guide](#connect-an-mcp-client). OBS can reuse a compatible `FramePilot (video port)` source and preserve its placement.

## Connect and mirror

1. Enable developer mode and USB debugging on the HarmonyOS device. Connect it with a data-capable USB cable and allow debugging.
2. Select the device in the desktop app. For the first installation, choose **Install signed HAP** if you have a signed package for the selected device. To generate debug signing materials, choose **Sign and install capture app** and complete HUAWEI ID authorization in the browser.
3. Open **Vibe Testing Capture** on the selected device. Enable **Capture device audio** if desired. Tap **Start mirroring**, click **Connect** on the computer and allow screen recording when prompted on the device.
4. Click the mirrored screen for keyboard input. Press `Ctrl + Esc` or click outside the screen to stop keyboard control. If live touch is unavailable, ordinary clicks are still available. Reconnect after changing the device orientation.

Automatic signing requires the DevEco signing runtime. If the package does not include it, the app looks for DevEco Studio in its default installation location. Keep only the target physical USB device connected when generating debug signing materials. The debug profile must contain the device UDID and match the capture app bundle.

The device needs USB HDC debugging, AVScreenCapture Surface recording, and hardware H.264 encoding. The client chooses a bundled UiTest component for the device architecture and UiTest version. If there is no matching component, mirror the device once with DevEco Testing and retry.

## Play device audio on your computer

Vibe Testing 0.1.38 and Vibe Testing Capture 1.0.28 can play device audio directly, even with OBS closed and video output off. Capture is off by default. If you are already mirroring, stop mirroring, enable **Capture device audio** on the device and reconnect. App audio travels to the computer. The microphone stays off. The system or individual apps may restrict capture.

| What to adjust | Where to adjust it |
| --- | --- |
| Local playback | **Playback volume** and **Mute locally** below the preview affect only Vibe Testing playback. Device volume, the OBS media source and WebM recordings keep their original levels |
| Device volume | The device volume keys or **Volume −** and **Volume +** in Vibe Testing |
| Broadcast or OBS recording levels | The media source in the OBS Audio Mixer after enabling audio output |

Vibe Testing plays incoming audio automatically and uses device timestamps to keep the preview in sync. Video continues if audio stops. If you hear nothing, open **Video output**. For **Waiting for device audio**, try playing content that allows capture. **Device audio received** means audio packets have arrived, even if they contain silence. Check **Mute locally**, playback volume and the computer’s sound output.

The L and R waveforms show six seconds of left and right channel audio. New samples appear at the right and scroll left. Each column shows the actual minimum and maximum samples for that time interval. Muting the computer preserves the waveforms. Output-only mode pauses and clears them. Use `video_output_audio_waveform` in the CLI or MCP to read the peaks. The optional `columns` value ranges from 1 to 600 and defaults to 60.

### Record WebM with audio

For a local file, run `echo '{"file":"sample.webm","durationSeconds":5,"includeAudio":true}' | .\vibe-testing.cmd record_video -` in PowerShell. On macOS use `./vibe-testing` as the launcher. The CLI only creates new files and preserves existing files.

The MCP tool `record_video` defaults to video only. When the user requests device audio, resume the preview, wait for audio to arrive and call `record_video` with arguments such as `{"durationSeconds":10,"includeAudio":true}`. Recordings last 1 to 60 seconds and use Opus for audio. OBS output can stay off. If audio is unavailable or the computer cannot record WebM with audio, omit `includeAudio` for a silent recording.

## Send video to OBS Studio

Open OBS and Vibe Testing on the same computer. Start mirroring and open **Video output** at the bottom of Vibe Testing. Choose one method below. Video uses port `38766` by default. Automatic setup also uses the OBS WebSocket control port, which defaults to `4455`.

**To include device audio**, enable capture on the device and reconnect as described above. Select **Send audio to OBS** before clicking **Start video output** or **Connect**. New streams default to video only. To change the audio track, click **Stop video output**, change the checkbox and start output again.

### Add a Media Source manually

Manual setup works without WebSocket or a password.

1. In Vibe Testing, click **Start video output**. If the port is in use, choose a free port from 1024 to 65535.
2. In OBS, select a scene. Under **Sources**, click **+** → **Media** (**Media Source** in some versions). Select **Create New** and click **OK**.
3. Clear **Local File** in the properties window to reveal **Input** and **Input Format**. Under **Add a Media Source manually** in Vibe Testing, copy and paste one field at a time, then click **OK** in OBS.

| OBS field | Vibe Testing button | Value |
| --- | --- | --- |
| Input | Copy URL | The full video URL, defaulting to `tcp://127.0.0.1:38766` |
| Input Format | Copy format | Always use lowercase `mpegts` for the stream container |

Keep the default **Network Buffering**. **Leave FFmpeg Options blank for streams with audio** so OBS can detect the track. For video-only streams, you can try `probesize=32 analyzeduration=1 fpsprobesize=0` to shorten initial probing. Clear these options if playback fails.

### Connect to OBS

1. Select the program scene in OBS and open **Tools → WebSocket Server Settings**. Select **Enable WebSocket server**, keep **Enable Authentication** checked, note the **Server Port** and click **Apply**.
2. Click **Show Connect Info**. In **WebSocket Connect Info**, click **Copy** next to **Server Password**. Under **Connect to OBS** in Vibe Testing, paste it into **OBS password (never saved)** and set **WebSocket port** to the server port from step 1.
3. Click **Check OBS** to verify the scene name without modifying it. When ready, click **Connect**. Vibe Testing starts video output if needed, fills in **Input** and **Input Format**, and adds or reuses `Vibe Testing (video port)` in the current program scene. New sources fit inside the canvas. Existing sources keep their placement.

Vibe Testing clears the password after connecting or closing the panel. Keep it out of agent messages. CLI and MCP expose `video_output_obs_detect` and `video_output_obs_connect`. For password-protected connections, use the desktop panel. Use manual setup for source conflicts or if streaming, recording, the virtual camera or the replay buffer is active.

### Verify playback and stop sharing

Check the OBS preview and play something with sound. Look for activity on the media source meter in the Audio Mixer. A connected client only indicates a TCP connection.

- **An existing source has no sound.** Check **Send audio to OBS**, clear **FFmpeg Options**, restore the default **Network Buffering** and restart the media source.
- **You hear an echo.** If OBS captures desktop audio and the media source together, select **Mute locally** in Vibe Testing to avoid capturing the same sound twice.
- **A still screen turns black or audio stops.** Change the device screen for a few seconds. Vibe Testing Capture 1.0.19 and later offers **Keep sending still frames** on API 18 and later. Version 1.0.28 automatically enables and locks it during audio capture. This may increase power use. For video only, enable it manually before mirroring. Older systems cannot repeat still frames, so OBS audio may pause on a static screen.

Frame rate and bitrate cover one second of muxed data. Drops are counted across slow receivers. OBS decoding and buffering can add delay, so use the local preview for interactive control. **Stop video output** keeps mirroring active and preserves the OBS source. Disconnecting, switching devices or restarting a session after rotation stops sharing. Start the output again after reconnecting.

The MPEG-TS stream carries H.264 video and an optional SMPTE ST 302M audio track at 48 kHz stereo. Desktop controls and recognition outlines are excluded. Up to four clients on this computer can read the video and any selected audio track over loopback without authentication. Keep MCP addresses and tokens out of OBS. Starting output does not start recording or broadcasting.

**Output-only mode** is off by default. It releases the local decoder and pauses preview, local audio, screenshots, recognition and recording. Pending captures are cancelled. OBS still receives the video and any selected audio track. Click **Resume preview** to restore local video and audio without reconnecting OBS. Stopping video output also restores local playback.

### Control audio and output with the CLI and MCP

From the application directory, run `.\vibe-testing.cmd video_output_status` in Windows PowerShell or `./vibe-testing video_output_status` on macOS. The CLI and MCP share these commands. An optional `deviceId` must match the active session.

| Command | Usage |
| --- | --- |
| `video_output_status` | `audioAvailable` indicates capture is enabled for this session. `audioReceived` means packets have arrived. `audio` indicates an audio track in the active output. `monitorVolume` and `monitorMuted` describe local playback |
| `video_output_set_monitor` | Supply at least one of `volume` (integer 0–100) or `muted` (boolean), for example `{"volume":60,"muted":false}`. Works with video output off |
| `video_output_start`, `video_output_obs_connect` | New streams default to video only. Pass `{"includeAudio":true}` only on request when `audioAvailable` is true. Omitting the option keeps the current track on a running stream. Call `video_output_stop` before changing tracks. Get user authorization before modifying an OBS scene |
| `video_output_set_pure_mode` | While output is active, pass `{"pureMode":true}` to enable output-only mode or set `pureMode` to `false` to resume the preview. You can also set this option at startup |
| `video_output_list`, `video_output_clients`, `video_output_stats` | List output methods, list connected receivers or inspect transport statistics |

## Use an agent in the desktop app

Open **Agent** and connect a local, signed-in Codex or OpenCode CLI in the right panel. Choose a conversation, agent and model below the message field. The model selection applies to the next message for that agent in the current conversation. Each connection uses a private MCP service. No external setup is required.

Include the current selection to discuss a view, step or assertion. Verify the target and device before granting approval. You can ask questions in parallel. If another task controls the device, wait for it to finish.

## Connect an MCP client

1. In the bottom-right corner, select **Enable MCP server**, then **Copy agent setup prompt**.
2. Use Streamable HTTP and copy the current URL and `Authorization` header into your agent client. The token grants screen access, recording of enabled device audio and device control. Share it only with your authorized agent client.
3. New configurations use `vibe_testing`. Existing clients can retain `harmony_device` or `framepilot` as a local alias. Avoid duplicate entries. Call `help` first. In HarmonyOS mode, call `download_skill`, save the file as `vibe-testing-mcp/SKILL.md` and read it. Operate only the device explicitly selected by the user. See the [Vibe Testing MCP guide](desktop/mcp-skill/SKILL.en.md).

## Recognize a view locally

Browse the library on the left side of the main window. Select **Manage views** to open the editor. Enter an application ID and a name to create a group or register a view. Views under **Ungrouped** can be moved to another group in the same app. The desktop UI, CLI, and MCP share this library.

Once mirroring is active, capture a frame, select a stable title or icon, choose an algorithm, and save it as a required feature. Enter a button ID to register a button, with an optional state and search region. Test on a separate frame. Use **Recognize view** or **Locate button** to highlight live matches. The main window also has a **Recognize view** shortcut before **Manage views**. The highlight shows the feature type and match score. Set the view type to **Loading screen** or **Logo screen** to return a suggested wait time to MCP clients.

The **Activity log** below the tree can be collapsed. Expand a row for its timestamps and result summary. The client keeps the most recent 300 entries locally.

With the desktop app running, call the view library from the release directory:

```powershell
.\vibe-testing.cmd list_view_library
'{"appId":"game","name":"Daily"}' | .\vibe-testing.cmd create_view_group -
```

Use `./vibe-testing` on macOS or `npm run view -- list_view_library` when running from source. The CLI connects to the local desktop app and uses the same view command names and arguments as MCP. `capture_view_reference` gets a CLI `frameRef` for registration or testing.

## Move the view library

The desktop client stores its view library in `visual-views.sqlite` in its user data folder. On first access after upgrading, it imports the older `visual-views.json` with view IDs, target positions, and transitions intact. It keeps the original JSON as a backup.

New installations default to `%APPDATA%\氛围测试` on Windows or `~/Library/Application Support/氛围测试` on macOS. Both the app and CLI prefer the first existing sibling directory in this order, `鸿蒙平板投屏`, `鸿蒙高性能投屏`, then `帧控台`. They leave existing folders in place without merging them.

To move data to another computer, export the library with its test sequences and import it at the destination. Before a manual transfer, quit both apps and back up the destination. Sequences live in `step-sequences.sqlite`. Copying only `visual-views.sqlite` leaves them behind.

## Build the packages

Run `npm ci` using Node.js 22.12 or later. Place each platform's HDC, USB library, and notice from the [OpenHarmony SDK](https://repo.huaweicloud.com/openharmony/os/6.1-Release/) in its target directory under `dist/host-tools`. Use `win32-x64/hdc`, `darwin-arm64/hdc`, or `darwin-x64/hdc`. Download the [HOScrcpy SDK JAR](https://gitcode.com/OpenHarmonyToolkitsPlaza/HOScrcpy/releases/download/v1.0.16-beta/hosScrcpy-1.0.18-beta.jar) to `dist/host-tools/hosScrcpy-1.0.18-beta.jar`.

- On a Mac with DevEco Studio, run `npm run prepare:signing` to prepare the current version's capture HAP and development signing template.
- Run `npm run package:mac` on macOS. To use prepared signing assets, run `npm run package:mac -- --prebuilt-assets`. Set `HMT_MAC_ARCH` to `arm64` or `x64` if you need to select the target explicitly.
- On Windows, copy the current `dist/signing-assets` into place and run `npm run package:win`.

To include the DevEco signing runtime, supply the matching `deveco-runtime` directory for your build target. Use the Studio root layout on Windows and place the Studio contents under `Contents` on macOS. Local signing materials stay on the build machine.

You can also set `HMT_DEVECO_CLT_DIR` to the matching Huawei Command Line Tools and `HMT_DEVECO_JAVA_HOME` to a complete Java 21 runtime when building the package. The packager checks the Java modules required for signing. The app locates the bundled runtime automatically.
