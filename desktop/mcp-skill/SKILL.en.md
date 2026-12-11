---
name: harmony-mirror-mcp
description: Use when an agent needs to inspect or operate a USB-connected HarmonyOS device through HarmonyTabletMirror, capture visual evidence, or install a signed HAP for device testing.
---

# HarmonyTabletMirror MCP

## Connect a device

1. In the desktop app, select **Enable MCP server**, then **Copy agent setup prompt**. Use Streamable HTTP and the supplied `Authorization: Bearer <TOKEN>` header. Copy the setup prompt again if the address or port changes.
2. Call `help` for tool names and the upload URL. Call `list_devices` for USB device IDs and the `activeDeviceId`. Use the device the user explicitly selected. If multiple devices are connected and the target is unclear, ask the user to identify it.
3. Make sure the device has authorized USB debugging. Open **Harmony USB Mirror** on the device, tap **Start mirroring**, and allow screen recording. Call `connect` with the device ID. If the desktop is already mirroring that device, call a screen or input tool directly.
4. Capture a frame before acting. Inspect a fresh frame to verify the result. Call `disconnect` to end the mirroring session.

## Capture the screen

| Tool | Parameters | Result |
| --- | --- | --- |
| `capture_frame` | `quality` is `compressed` or `original`; `grayscale` is a boolean | Compressed JPEG or original-size PNG. Small frames are also included in the tool result. |
| `record_video` | `durationSeconds` is 1–60; accepts the same `quality` and `grayscale` options | WebM recording and download link. Original quality keeps frame dimensions. |

The default quality is `compressed` and grayscale is off. Use compressed frames for navigation and `original` for pixel details. Recordings contain frames received after the call begins.

Use `resources/read` with `artifact.uri` to read files up to 8 MiB. For larger files, download `artifact.url` with the same Bearer header. Save files you need to keep. Temporary files expire after 30 minutes of inactivity or when the server stops. `download_skill` provides this guide the same way.

## Send input

Coordinates are normalized to the device screen. The top-left is `(0,0)` and the bottom-right is `(1,1)`. Use coordinates from the captured frame.

| Tool | Example arguments |
| --- | --- |
| `tap` | `{"x":0.5,"y":0.8}` |
| `long_press` | `{"x":0.5,"y":0.5,"durationMs":600}` |
| `swipe` | `{"points":[{"x":0.5,"y":0.82},{"x":0.5,"y":0.32}],"durationMs":350}` |
| `keyboard` | `{"keys":["ShiftLeft","KeyA"],"repeat":1}` |
| `input_text` | `{"text":"设备设置"}` |
| `system_key` | `{"key":"back"}` |

Long presses accept 350–6000 ms and default to 600 ms. Swipes accept 2–64 points and 30–10000 ms. `keyboard` uses DOM physical key codes such as `KeyA`, `Digit1`, `Enter`, and `ArrowDown`. Put modifiers before the target key and set `repeat` to 1–20. System keys are `back`, `home`, `recent`, `volumeUp`, `volumeDown`, and `power`.

Tap the device's text field to focus it, then call `input_text` with the full string. It accepts 1–4096 UTF-16 code units. Verify the text with `capture_frame`. To submit, call `keyboard` with `{"keys":["Enter"]}`.

## Install a HAP

1. Use the signed HAP and USB device the user selected. Upload the raw package bytes to `upload.url` from `help` with the same Bearer token. The upload limit is 256 MiB. Keep the returned `uploadId`.
2. Call `install_hap` with `{"deviceId":"<USB ID>","uploadId":"<returned ID>"}`. Upload again if the ID expires.
3. To install the bundled capture app, call `sign_install_capture` with `deviceId`. The desktop may ask the user to authorize Huawei sign-in or a debug certificate. Use `authorize_huawei` to start browser authorization when needed and have the user complete it.

```sh
curl --fail --request POST \
  -H "Authorization: Bearer ${MCP_TOKEN}" \
  -H 'Content-Type: application/octet-stream' \
  -H 'X-Filename: demo.hap' \
  --data-binary @demo.hap "${UPLOAD_URL}"
```

## If a tool fails

- If no device appears, check the USB cable and debugging authorization. Disconnect an existing session before switching devices.
- If capture has no frame, wait for the user to allow screen recording and for the desktop to receive video.
- If live touch is unavailable or its result is unclear, check the client's touch status and take a new frame before retrying.
- If installation fails, keep the device's signing, compatibility, or permission error. Ask the user to unlock a locked device.
