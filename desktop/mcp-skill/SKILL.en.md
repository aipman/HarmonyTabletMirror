---
name: vibe-testing-mcp
description: Use when an agent needs to operate a USB-connected HarmonyOS device through Vibe Testing, send its screen to local OBS Studio, manage views, sequences and test cases offline or in bulk, run pinned regression sequences, record results, capture evidence, or install a signed HAP.
---

# Vibe Testing MCP

Turn a goal into a reproducible check. Confirm the starting view, explore only the authorized path, and save the actions and assertions once verified. Reuse the sequence on later runs. If the expected screen is missing, keep the evidence and report the failed check before retrying any action.

Local library management works without a device. Check `help` for available tools. Use the device sections only when the corresponding tools are available.

## Connect a device

Use the current Vibe Testing connection. The default MCP name is `vibe_testing`. An external client may have chosen another alias. In the desktop conversation, use only the session’s own server. Start with `help` and use `read_skill_section` if available. For external clients, `download_skill` provides this guide as `vibe-testing-mcp/SKILL.md`. Never put credentials in a skill, a test step or a report.

1. For an external client, select **Enable MCP server** in the desktop app, then **Copy agent setup prompt**. Use Streamable HTTP and the supplied `Authorization: Bearer <TOKEN>` header. Copy the setup prompt again if the address or port changes.
2. Call `help` for tool names and the upload URL. Call `list_devices` for USB device IDs and the `activeDeviceId`. Use the device the user explicitly selected. If multiple devices are connected and the target is unclear, ask the user to identify it.
3. Make sure the device has authorized USB debugging. Open **Vibe Testing Capture** on the device, tap **Start mirroring**, and allow screen recording. Call `connect` with the device ID. If the desktop is already mirroring that device, call a screen or input tool directly.
4. Recheck `activeDeviceId` with `list_devices`. Operate only the device explicitly selected by the user. Mirroring tries temporary keep-awake by default. Use `set_keep_awake` `{"enabled":true}` to enable it or pass `false` to disable it. Call `disconnect` before unplugging so the previous timeout can be restored. Keep-awake does not unlock the device.

## Capture the screen

| Tool | Parameters | Result |
| --- | --- | --- |
| `capture_frame` | `quality` is `compressed` or `original`. Set `grayscale` to a boolean. | Compressed JPEG or original-size PNG. Small frames are also included in the tool result. |
| `record_video` | `durationSeconds` is 1–60. Accepts the same `quality` and `grayscale` options | WebM recording and download link. Original quality keeps frame dimensions. |

The default quality is `compressed` and grayscale is off. Use compressed frames for navigation and `original` for pixel details. Recordings contain frames received after the call begins.

Use `resources/read` with `artifact.uri` to read files up to 8 MiB. For larger files, download `artifact.url` with the same Bearer header. Save files you need to keep. Temporary files expire after 30 minutes of inactivity or when the server stops. `download_skill` provides this guide the same way.

## Local playback and volume

1. Enable **Capture device audio** before mirroring for playback directly in Vibe Testing. OBS and video output are optional. The microphone stays off. Check `video_output_status` for `audioAvailable` (device capture enabled), `audioReceived` (samples received this session), `monitorVolume` and `monitorMuted`. Silent samples can also set `audioReceived`.
2. `video_output_set_monitor` `{"volume":60,"muted":false}` affects only computer playback. Supply a volume from 0 to 100, a mute flag or both. Device keys adjust system volume on the device. Output-only mode pauses local audio.
3. New streams and recordings are silent by default. Only on request and with `audioAvailable=true`, use `includeAudio:true` with `video_output_start`, `video_output_obs_connect` or `record_video`. Omitting it preserves the current stream. Check `audio` for the output track. Get permission before stopping a stream to change tracks. For audio, use the default probe settings and leave FFmpeg Options empty.

To check for sound without a screenshot or recording, use `video_output_audio_waveform` `{"columns":60}`. The `left` and `right` arrays contain alternating signed 16-bit minima and maxima over six seconds, oldest first. Local mute preserves the waveform. Output-only mode pauses it. Both missing data and silence appear as zero.

## Send video to OBS Studio on the same computer

### Detect and connect OBS

Automatic setup fills in **Input** and **Input Format**. For `unreachable`, have the user open **Tools → WebSocket Server Settings** in the local OBS instance, enable the server and authentication, click **Apply** and check the server port. The user can copy the server password from **Show Connect Info** directly into **Video output → Connect to OBS** in Vibe Testing.

1. Call `video_output_obs_detect` `{"obsPort":4455}` for a read-only check on the Vibe Testing computer. Detection leaves the stream and scenes unchanged. `obsPort` is the WebSocket port on 127.0.0.1 and defaults to 4455. The video stream uses `port`, which defaults to 38766.
2. Only proceed when `state=ready` and the user explicitly authorizes sharing the screen and editing the current program scene. Check the selected `activeDeviceId` with `list_devices` and replace USB-12 in `video_output_obs_connect` `{"deviceId":"USB-12","obsPort":4455}`. This starts video output if needed and adds or reuses a Media Source in the current program scene. Optional settings include `port` and `pureMode`. Omitting the mode preserves any existing setting.
3. When `state=connected`, inspect `sceneName`, `inputName` and `created`, then verify the OBS preview. For `failed`, check the scene before retrying to avoid duplicate sources.
4. For `password_required` or `auth_failed`, ask the user to enter the password in the Vibe Testing desktop app and keep authentication enabled. Never request, send or log passwords. A `busy` state means OBS has an active output. Leave streams, recordings and replay buffers running. Let the user handle busy outputs, source conflicts or unsupported setups manually.

### Manual setup and output controls

1. Check supported outputs with `video_output_list` and check for an existing stream with `video_output_status`. If `available=false`, first verify that the mirroring session is receiving H.264 video. Start sharing only on request. While enabled, applications on the Vibe Testing host can read the video and any selected audio track without a token.
2. Call `list_devices` and verify that `activeDeviceId` matches the user's selection. Replace USB-12 with that ID in `video_output_start` `{"deviceId":"USB-12","port":38766}`. The port defaults to 38766 and accepts integers from 1024 to 65535.
3. Manual setup works without WebSocket. In OBS on the same computer, select **Sources → + → Media** (Media Source), clear **Local File**, paste the returned `url` into **Input** and enter `mpegts` as **Input Format**. Both values are available to copy under **Add a Media Source manually** in Vibe Testing. The stream listens only on 127.0.0.1. Keep the MCP address and token out of OBS.
4. In `video_output_status`, check `enabled` for the listener, `ready` for video availability and `clients` for the receiver count. If `ready=false` at startup, wait for a keyframe. A static screen may pause frame delivery. Inspect connections with `video_output_clients` and check frame rate, bitrate and drops with `video_output_stats`. Verify playback in the OBS preview before claiming success.
5. Only enable output-only mode on request. Add `"pureMode":true` to `video_output_start` or call `video_output_set_pure_mode` `{"pureMode":true}` while streaming. Omitting `pureMode` keeps preview on for new streams and preserves the mode for existing streams.
6. When `video_output_status` reports `pureMode=true`, OBS continues receiving video. Vibe Testing pauses local decoding and preview, so screenshots, recognition and recording are unavailable. Avoid repeated retries after `PREVIEW_PAUSED`. To use those features, call `video_output_set_pure_mode` `{"pureMode":false}` when authorized and wait for preview to resume.
7. When sharing is complete, call `video_output_stop` to stop the stream and restore local preview. Ending the mirroring session also stops the stream. Leave any pre-existing output running unless asked to stop it.

## Choose the workflow

- For local lists, bulk creation, deletion or clearing, see “Manage libraries in bulk” below.
- With an existing library, use `recognize_view` `{"mode":"fast"}` for candidates and `get_view_details` for targets and links. If the source and button are known, go straight to `execute_step`. It checks the source, locates the target, taps once and waits for the outcome.
- When exploring, use `capture_frame` and the registration steps below. Flag uncertain screens and transitions for human review. Verify individual steps before running a batch.
- Check `help` for the available tools. `download_skill` provides this guide as a resource. Replace IDs and URIs in angle brackets with real values from tool results.

## Manage test cases and observations

Case management and history work offline. The left tabs open test cases, views, step sequences and activity. Users can Control-click items or Control-drag on the screen. For references, call `get_user_selection` and read `selections` in order. The legacy `selection` holds only one item. For `kind=testCase`, read the case by `caseId` and verify its `revision`. A referenced case or region does not authorize device actions.

1. Start with `list_test_cases` `{"query":"Notifications","limit":10}`. Search titles, conditions, actions or expected results. Page using `offset` and `total`. Inspect `get_test_case` `{"caseId":"<caseId>"}` and check recent runs before repeating any actions.
2. Pair each `action` with an observable `expectedResult`. For a text-only case, omit both sequence fields and collect manual observations. Ask about missing criteria. Keep secrets out of the case. To automate a step, inspect the saved sequence with `get_sequence`, confirm it checks the right outcome, and bind both `sequenceId` and `sequenceRevision`.

   `save_test_case` `{"title":"Notifications entry","preconditions":"Home is visible","steps":[{"action":"Open Profile","expectedResult":"Notifications is visible","sequenceId":"<sequenceId>","sequenceRevision":1}]}`

   Omit `caseId` and `revision` to create. To replace, include both and the complete definition, including any `preconditions`, `postconditions` and all steps. Saving never runs the case. Replace example IDs, revisions and observations with real values. A `caseId` inside an assertion is a reporting label. It does not create a case or a run.
3. Use one recording path per execution.
   - **Manual**. Collect real observations and call `record_test_case_result` `{"caseId":"<caseId>","revision":1,"results":[{"status":"passed","actualResult":"Notifications was visible on Profile"}]}`. Submit one entry per step in order. Use `passed`, `failed`, `blocked` or `skipped` and report what you observed or why verification was impossible. Never substitute an expectation for an observation. The write can return `ok=true` even if the test failed. Check `status`.
   - **Automatic**. Confirm the authorized device, initial screen and every pinned sequence. Each sequence must end with `assert_frame`, `recognize_view` with a specific `viewId`, or `execute_step` with a `linkId`. The limit is 128 instructions across the case. Use `run_test_case` `{"caseId":"<caseId>","revision":1}` to run immediately in the foreground and save results automatically. Review missing or changed bindings before updating them. Verify textual preconditions and handle cleanup yourself.
4. Read `list_test_case_runs` `{"caseId":"<caseId>","limit":5}` for recent results. Report the revision, source and observed differences by step. Only `status=passed` confirms success. Execution stops at the first failure and marks later steps `skipped`. Inspect `sequence` and retrieve any `evidenceRef` promptly. History omits temporary images. For `sent_unconfirmed` or `historySaved=false`, inspect the screen and the response before considering a retry.

Call `remove_test_case` with the latest `caseId` and `revision` only on explicit request. It deletes the case and its history while preserving sequences and views. Existing view and sequence exports exclude test cases.

## Turn a test case into a regression sequence

Identify the starting screen, actions and observable expectations. Use the view library to establish which screen is visible. Use assertions to check what the test case expects on that screen. Check `tools` in `help` for the capabilities of the connected server.

### Reuse existing work

1. Search `list_sequences` and inspect the full steps, source, targets and `revision` with `get_sequence`. For a registered case, inspect its pinned sequences and use `run_test_case` to preserve case history. A matching name alone is insufficient.
2. Before creating steps, inspect screens, targets and links with `list_view_library`, `list_views` and `get_view_details`. Details include both incoming and outgoing links. Check `fromViewId`, `toViewId` and `targetId`. A descriptive link without a target cannot execute.
3. For an unknown or ambiguous screen, review the candidate descriptions, similarities and a fresh screenshot. When authorized, register the new view, validate its features and add transitions as described below. Flag unresolved matches for review. Avoid repeating library recognition with OCR checks. If the text under test is the only view feature, missing text can look like a navigation error.

| Situation | Choose a step |
| --- | --- |
| Check the current screen or wait for a known page | Use `recognize_view` with the expected `viewId` and `timeoutMs`. Omitting the ID accepts any unique match. Standalone query fields `mode` and `expectedViewId` are invalid in a step. |
| Follow an executable link | Use `execute_step` with `linkId`. It rechecks the source, locates the button, taps once and verifies the outcome. Usually you can skip duplicate recognition before and after it. |
| No executable link | Prefer registering a stable target and transition. For a coordinate fallback, check the source before tapping and wait for the destination afterward. For a dialog or change on the same screen, wait with a timed assertion. A fixed `wait` only delays execution. |
| Check a label, displayed value or selected color | `assert_frame` checks pixels or text on the current frame. It does not query the view library. Preserve the original expectation and `caseId`. A visible entry proves only its visibility. |

A step with `viewId` also verifies the page's `required` features without a `targetId`. If a fast query finds the page but the step fails, check whether those features reliably distinguish the page. Inspect `needsReview` matches and keep the intended view ID.

### Check for Notifications on the Profile screen

Choose one path according to the starting screen and available links. Replace example IDs, labels, revision and regions. Coordinates are fractions of the full frame. Recheck them on a different device or layout. Only perform authorized actions.

**Already on Profile.** Verify the screen, then the entry. This example sends no input.

`run_steps` `{"steps":[{"type":"recognize_view","viewId":"<profileId>","timeoutMs":3000},{"type":"assert_frame","timeoutMs":3000,"checks":[{"kind":"text","caseId":"C1","expected":"Notifications","language":"eng","region":{"x":0.05,"y":0.25,"width":0.9,"height":0.5}}]}]}`

**On Home with an executable link.** Prefer the following sequence. To try it first, pass the same `steps` array under `steps` in `run_steps`. A stored transition step takes only `linkId` as its action parameter. Standalone fields such as `action`, `expect` and `stableFrames` do not belong in the step.

`save_sequence` `{"name":"Profile menu","steps":[{"type":"execute_step","linkId":"<homeToProfile>"},{"type":"assert_frame","timeoutMs":3000,"checks":[{"kind":"text","caseId":"C1","expected":"Notifications","language":"eng","region":{"x":0.05,"y":0.25,"width":0.9,"height":0.5}}]}]}`

**On Home with only a verified coordinate.** This sends a real tap. Wait for Profile after the tap. If the destination is uncertain, inspect the screen before any further input.

`run_steps` `{"steps":[{"type":"recognize_view","viewId":"<homeId>","timeoutMs":3000},{"type":"tap","x":0.9,"y":0.92},{"type":"recognize_view","viewId":"<profileId>","timeoutMs":3000},{"type":"assert_frame","timeoutMs":3000,"checks":[{"kind":"text","caseId":"C1","expected":"Notifications","language":"eng","region":{"x":0.05,"y":0.25,"width":0.9,"height":0.5}}]}]}`

### Calibrate assertions

Call `assert_frame` directly to tune checks without repeating navigation. Group 1–16 checks that must all pass on one frame in the same `checks` array. Matching regions, languages and text modes share OCR. Split sequential expectations into separate steps.

`assert_frame` `{"checks":[{"kind":"text","caseId":"C1","expected":"Notifications","language":"eng","region":{"x":0.05,"y":0.25,"width":0.9,"height":0.5}}]}`

- Text defaults to `contains`. Use `equals` for a whole line or `not_contains` for absence. Narrow the region to avoid matching another instance. Blank or low-confidence OCR cannot prove absence.
- For a color check, specify the `region`, RGB value, tolerance per channel and minimum pixel ratio. Sample the active theme before testing a green selection indicator.
  `assert_frame` `{"checks":[{"kind":"color","caseId":"C2","expected":"#00AA77","region":{"x":0.8,"y":0.9,"width":0.2,"height":0.1},"tolerance":30,"minRatio":0.05}]}`
- Recognition and assertion steps accept `timeoutMs` from 0 to 30000. The default 0 checks once. A positive timeout retries observation only, never input. Do not lower thresholds, rewrite expectations or skip failures to make a test pass.

### Try, save and replay

1. `run_steps` immediately executes 1–128 steps without saving. It has no `dryRun`. Review all effects first. Mix recognition, links, assertions, `tap`, `long_press`, `swipe`, `system_key`, `wait` and supported `hdc` actions.
2. Once stable, use `save_sequence` with the same `steps`. Saving sends no input. Omit ID and revision for a new sequence. For an update, pass `sequenceId`, the latest `revision` and the complete replacement. Re-read and compare on conflict. Verify with `get_sequence` and record the returned ID and revision. A local JSON file alone does not populate the desktop library.
3. On the next regression, use `run_sequence` `{"sequenceId":"<sequenceId>","revision":1,"background":true}`. Avoid replaying a trial immediately. For `running`, poll `sequence_status` `{"runId":"<runId>"}` until completion and inspect `lastRun.status`. Use `stop_sequence` with that run ID to cancel.
4. Inspect `structuredContent`. Raw input with `verified` set to false confirms dispatch only. Read `assertionSummary` for passed, failed and `skipped` checks. Several checks may belong to one case. Execution stops on failure. Use zero-based `failedIndex` if a step result exists. Preflight failures may have no step results. Inspect `reason`, the `caseId`, `expected` and `actual` in `checks`, and any `evidenceRef`. Distinguish navigation errors, unreadable frames and real application discrepancies. Never count skipped or unverified outcomes as passes.

Use `remove_sequence` with the verified `sequenceId` and `revision` only when the user requests deletion. Update an existing sequence in place when editing it.

## Verify standalone transitions and routes

For a stored transition, call `execute_step` `{"linkId":"<linkId>"}`. Only `timeoutMs` and `stableFrames` can accompany `linkId`. Without a link, specify a source, a tap and an expectation.

`execute_step` `{"fromViewId":"<data-view>","action":{"type":"tap","targetId":"fieldsTab"},"expect":{"viewId":"<fields-view>"},"timeoutMs":3000,"stableFrames":2}`

Register the button first. Unique names can go in `fromView` and `expect.view`, optionally scoped by `appId`. Prefer IDs for duplicate names and cross-app steps. For a change within one view, require two distinct states of the same button. On repeated rows, pass the row anchor in a direct step's `action.sameRowAs`.

`execute_step` `{"fromViewId":"<list>","action":{"type":"tap","targetId":"switch","state":"off","sameRowAs":"row-A"},"expect":{"viewId":"<list>","targetId":"switch","state":"on"}}`

- `run_test` `{"steps":[{"linkId":"<data-to-fields>"},{"linkId":"<fields-to-detail>"}]}` takes 1–32 connected steps. It checks the plan before input and stops on the first failure.
- `navigate_to_view` `{"viewId":"<detail>","dryRun":true}` plans a shortest route through executable links from the current page. Alternatively pass a unique `destination` name. Inspect `linkIds` and the effects of each hop, especially app switches, submissions and deletions. Only omit `dryRun` or set it to false when the entire route is authorized. `maxSteps` defaults to 8 and accepts 1–16.
- Standalone `execute_step` and `run_test` verify tap transitions. `timeoutMs` accepts 300–30000 and defaults to 3000. `stableFrames` accepts 1–5 and defaults to two consecutive distinct new frames meeting the expectation. Avoid concurrent input. Raw `tap` confirms dispatch only. Verify the outcome separately.

Read `structuredContent` even when MCP returns `isError: true`. For a batch failure, use the zero-based `failedIndex` to inspect the status, `diagnostics` and `evidenceRef` in `steps[failedIndex]`. A preflight failure with `DISCONNECTED_STEPS` and an empty `steps` array means no input was sent. Check that the views and states of adjacent steps connect.

| status | Response |
| --- | --- |
| `passed` | The expectation was verified. Record available `observed`, `checkedFrames` and `elapsedMs` fields. |
| `planned` | Route preview only. No input was sent. |
| `not_executed` | No tap for this step. Resolve the source, button, session or plan issue in `reason`. |
| `sent_unconfirmed` | Input may have reached the device. Check the actual outcome before retrying. Avoid duplicate submissions. |
| `failed` | Earlier steps may already have taken effect. Inspect the failed step and resume from a confirmed state. |

`STALE_FRAME` means the frame was too old. `NO_NEW_FRAME` means no new post-action frame could be checked. Verify the stream, device and orientation. Inspect `diagnostics.candidates`, `diagnostics.evidence` and `evidenceRef` if present. Read the evidence with `resources/read` or reuse it as `frameRef`. Capture a fresh frame if evidence is missing. Also check the actual state after a timeout or connection loss.

## Recognize and register views locally

1. Browse apps and groups with `list_view_library`. Pass `appId` to `list_views` for one app's views and outgoing links. Register system pages such as Home and Recents under `@device`. Omit `appId` from `recognize_view` to include other apps and system pages, especially after switching apps.
2. The default `normal` mode uses configured search policies. `fast` and `expected` default to local regions and viewport mapping. Supply `expectedViewId` for `expected` and still check the actual `viewId`. `previousViewId` prioritizes the last screen and its neighbors. `scope.complete=false` signals limited coverage. For a miss, check all candidates with `exhaustive` and override `searchMode` with `auto`, `local` or `full` as needed. Full-frame search costs more and can pick up shared icons.
3. Read `matches` in descending `similarity` order. Partial hits qualify. Similarity is the sum of matched scores divided by the number of participating feature groups. One shared icon can score 100%. Use `diagnostics:true` to inspect evidence and `searchStage`. For multiple candidates, `ambiguous`, `needsReview` or a conflicting description, inspect a screenshot, stable titles, layout, overlays and the last action. For loading and logo views, wait according to `retryAfterMs`.
4. Register a confirmed new screen with `create_view`, including `appId`, `name`, `description` and `viewType` (`page`, `loading` or `logo`). An existing name in the same app reuses the record. Correct metadata with `update_view`. Use `create_view_group`, `rename_view_group` and `move_view` to organize views. Set `groupId:null` to ungroup. `remove_view_group` preserves its views.
5. Query `list_feature_algorithms` for color, template, contour and Chinese or English OCR parameters. Use `probe_view_features` with independent positive samples and neighboring views as negatives. Avoid assigning the same tab bar or title to multiple views. If a known view falsely matches a new screen, keep that frame as a negative and correct the old feature.
6. `create_view_feature` `{"viewId":"<view>","frameRef":"<artifact.uri>","feature":{"kind":"template","role":"draft","region":{"x":0.05,"y":0.12,"width":0.15,"height":0.1},"params":{"colorWeight":0.5}}}` uses a color reference frame. Normalize `region`, optional `searchRegion` and taps to the full frame even when `viewport` is present. Templates default to `colorWeight` 0. Try 0.5 for icons differing only in color. Text features require `params.expectedText`. For slight animation, add up to four `sampleFrameRefs` from the same session.
7. Omit `targetId` for page evidence. For buttons, provide `targetId` and optionally `state`. Retest on a separate frame with `test_view_feature`. Use `set_view_feature_role` to promote a `draft` to `required` or `support`. For alternate appearances such as dark mode, use `add_view_feature_variant` `{"featureId":"<feature>","frameRef":"<new-frame-uri>"}`. Alternatives count as one match. Each executable view and target needs `required` evidence.
8. `get_view_details` returns `view.targets` and incoming and outgoing links. Use `locate_view_target` with `viewId`, `targetId` and optional `sameRowAs` to check both parent and button on the same frame. If `view_not_confirmed` or ambiguous, inspect the screen before using any saved `point`.

## Diagnose misses after switching devices

1. Use `test_view_feature` with `local` and `full` on the same original color frame. Compare `searchedRegion`, `bounds`, `score` and the threshold. Check that the search covers the actual icon. Tabs often share a selection color, so use a full-screen color hit for diagnosis only.
2. When moving from a landscape tablet to a portrait phone, small bounded page features may retry window mapping after a local miss. Evidence with `inferredViewport` means a legacy record lacked window metadata and the matcher estimated a centered 1:2 portrait window. Check tab positions and the bottom inset in the screenshot. This estimate never locates buttons.
3. A partial hit qualifies as a candidate. Actions still require confirmation of required features. For a different layout, add a phone appearance with `add_view_feature_variant` and supply explicit `region` and `searchRegion` values from the new frame. Keep the original thresholds and replay a separate positive frame and adjacent pages to catch false hits.

## Register transitions and review corrections

`link_views` `{"fromViewId":"<data-view>","toViewId":"<fields-view>","targetId":"fieldsTab","action":"Open fields","timeoutMs":3000}`

Links can cross apps and system views. Here `action` is a descriptive label. Omitting `targetId` creates a descriptive link that cannot execute. Constrain the starting state with `fromState` and verify a destination button with `expectTargetId` and `expectState`. Save the returned `linkId`. A same-view transition must change the state of one target.

- Ask a human to review new descriptions, uncertain matches and destinations. Use `update_view_feature` to correct parameters, search bounds, role or target state. Target and state changes apply to the entire appearance group. If re-extraction is required, register and verify the replacement before demoting the old feature.
- Remove mistaken links by `linkId` with `unlink_views`. Confirm before deleting a feature with `remove_view_feature`. `remove_view` deletes the view, its features and all connected links. Before bulk corrections, consider a desktop library snapshot. Restore is local only.
- `replay_view_samples` `{"samples":[{"frameRef":"<frame-uri>","expectedViewId":"<expected-view>"},{"frameRef":"<unknown-frame-uri>","expectedViewId":null}]}` compares 1–12 labeled frames offline. Check `counts.correct`, `wrong`, `missed`, `ambiguous` and individual candidates before and after changes. Replay sends no device input.
- When the user approves keeping a full screenshot, call `save_view_sample` with `frameRef`, `expectedViewId` and an optional `label`. Use `null` for an unknown page. Local samples stay out of shared library snapshots. Inspect metadata with `list_view_samples` and correct labels with `label_view_sample`. Replay stored samples with `{"samples":[{"sampleId":"<sample>"}]}`. `expectedMissing` means a labeled view was deleted. Delete obsolete samples with `remove_view_sample`.
- `release_artifacts` `{"uris":["<artifact.uri>"]}` frees temporary screenshots, previews or videos. Temporary resources and uploads share 64 slots. Save needed evidence before releasing its URI.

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

- If no device appears, check the USB cable and debugging authorization. If another device is active, pause until the user authorizes switching devices.
- If capture has no frame, wait for the user to allow screen recording and for the desktop to receive video.
- If live touch is unavailable or its result is unclear, check the client's touch status and take a new frame before retrying.
- If installation fails, keep the device's signing, compatibility, or permission error. Ask the user to unlock a locked device.

## Manage libraries in bulk

- List one library with `list_library_items` `{"scope":"testCases","limit":20,"offset":0}`. Choose `views`, `sequences` or `testCases`. Use `query` for names or IDs. Use `items[].id` and `total` to page through results, up to 200 at a time. Verify the ID and revision of each selection, especially for duplicate names.
- Create views with `create_library_items` `{"views":[{"appId":"example.app","name":"Home"},{"appId":"example.app","name":"Profile"}]}`. Review `created` and `reusedViews`. Each app can hold up to 64 views. A matching name in the same app reuses the view without overwriting it. Add recognition features with `create_view_feature` using a verified frame.
- Save a check with `create_library_items` `{"sequences":[{"name":"Verify home","steps":[{"type":"recognize_view","viewId":"<viewId>"}]}]}`. Use the saved ID and actual revision in a subsequent call such as `create_library_items` `{"testCases":[{"title":"Home opens","steps":[{"action":"Check the home screen","expectedResult":"Home is recognized","sequenceId":"<sequenceId>","sequenceRevision":1}]}]}`. Omit both binding fields for manual steps. A request can mix 1–200 new items and saves all or none. References must already exist. IDs are assigned by the server. No steps run. Sequences and cases with identical names are distinct, so check the list before retrying.
- To delete only selected items, preview with `remove_library_items` `{"caseIds":["<caseId>"],"dryRun":true}`. Combine `viewIds`, `sequenceIds` and `caseIds` for 1–1000 IDs in total. For an entire library, preview with `clear_library` `{"scope":"sequences","dryRun":true}`. It ignores the current UI search. Use `project` only for an explicit request to clear all three libraries.
- Report `counts` and `examples` for deletions, plus `affected` and `affectedExamples` for retained dependencies. Removing a view deletes its features and incoming and outgoing links. Clearing views also removes groups. Retained sequences and cases may need new references. Removing a case deletes its run history. Clearing all three libraries preserves private samples, view snapshots, settings and exported files.
- When available, offer `export_library` `{"scope":"project"}` before clearing. The file contains definitions and bindings. It excludes run history. Repair any missing view or link references in saved sequences before exporting. Preview a merge with `import_library` `{"scope":"project"}`.
- Both removal tools default to preview. After the user confirms the scope and impact, repeat the same tool and selection with `dryRun` set to `false` and the returned `digest`. For `LIBRARY_CHANGED` or missing IDs, refresh and confirm a new preview. For `BUSY`, wait for the run to end. Never widen a selection to work around an error.
