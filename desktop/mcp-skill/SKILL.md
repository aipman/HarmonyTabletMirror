---
name: harmony-mirror-mcp
description: Use when an agent needs to inspect or operate a USB-connected HarmonyOS device through 鸿蒙高性能投屏, capture visual evidence, or deploy a signed HAP for real-device testing.
---

# 鸿蒙高性能投屏 MCP

## 建立真机连接

1. 在桌面软件右下角勾选「启用 MCP 服务」，使用「一键复制提示词接入 Agent」获取当前地址与授权。将 MCP 传输方式设为 Streamable HTTP，并在请求中使用 `Authorization: Bearer <TOKEN>`。端口或监听地址改变后，在桌面重新复制接入信息。
2. 先调用 `help` 核对工具列表和上传地址。调用 `list_devices` 获取设备 ID 和当前投屏的 `activeDeviceId`，根据用户指定的目标选择设备。存在多台设备且目标不明时，请用户明确设备。
3. 确认设备已授权 USB 调试。在鸿蒙设备打开「鸿蒙USB投屏」，点击「开启投屏」，按提示同意系统录屏授权。用 `connect` 连接设备。桌面已有同一设备的画面时，可直接调用采集或控制工具。
4. 已登记的应用先用 `recognize_view` 检查当前画面和操作结果。遇到未知画面时用 `capture_frame`。用 `disconnect` 结束投屏会话。

## 采集画面

| 工具 | 参数 | 结果 |
| --- | --- | --- |
| `capture_frame` | `quality` 取 `compressed` 或 `original`，`grayscale` 是布尔值 | 压缩 JPEG 或原始投屏尺寸 PNG。小图随工具结果返回，也可以下载文件 |
| `record_video` | `durationSeconds` 为 1 至 60 秒，可指定相同的 `quality` 和 `grayscale` | WebM 录像及下载地址。原画质保持投屏帧的像素尺寸，视频仍会编码 |

画质默认 `compressed`，灰度默认关闭。判断页面位置或检查流程时，优先用压缩单帧。颜色无关时可指定 `grayscale: true`。检查像素细节时用 `original`。录像记录的是调用后这段时长内接收到的投屏画面。

不超过 8 MiB 的文件可以把 `artifact.uri` 交给支持 MCP 资源的客户端调用 `resources/read`。较大的录像用 `artifact.url` 下载，并附带 MCP 接入时使用的 Bearer 头。需要把录屏或截图作为证据时，先下载并保存。临时文件闲置 30 分钟或服务关闭后失效。`download_skill` 用相同方式提供本文件。

## 本地识别视图和按钮

游戏或自绘界面可直接从投屏像素识别。颜色、图像模板、轮廓和中英文 OCR 在桌面端本地运行。

先调用 `recognize_view`。命中 `viewType: "loading"` 或 `"logo"` 时，按返回的 `retryAfterMs` 等待后重试识别。正常转场只需要文本结果，只有持续未识别、出现歧义或需要登记新的视觉特征时才调用 `capture_frame`。为每个应用登记实际出现的 Logo 和加载页，使用固定的标题、标记或局部轮廓识别，别把动画中的内容当成必要特征。

命中时，`matchFeature` 给出对应高亮区域的特征 ID、类型（`kind`）、匹配度（`score`）及登记阈值（`threshold`）。调试多特征视图时，可用 `diagnostics: true` 查看每条证据的类型和匹配结果。

探索页面时，确认一项就写入一项。遇到新页面先用 `create_view` 登记名称、`viewType` 和简短 `description`。有新观察时用 `update_view` 更新说明。看到一个按钮、状态或辨识特征，就用 `create_view_feature` 写入该视图，尚待验证的特征先用 `role: "draft"`。同一画面里的多个项目复用同一个 `artifact.uri`。独立样本复测后再用 `set_view_feature_role` 升级，确认跳转后立即调用 `link_views`。桌面视图树会随每次写入更新。

1. 调用 `list_feature_algorithms` 查看参数。登记视图后用 `capture_frame` 保存一张彩色参考帧，复测时再取独立样本。
2. 用 `create_view_feature` 登记必要的视图证据。示例结构为 `{"viewId":"<ID>","frameRef":"<artifact.uri>","feature":{"kind":"template","region":{"x":0.05,"y":0.12,"width":0.15,"height":0.1},"role":"required"}}`。以实际截图框选，区域以设备画面归一化宽高表示。
3. 为按钮特征指定 `targetId`，可选填 `state`，例如同一目标的 `ready` 和 `done`。按钮可移动时加 `searchRegion`。文字特征提供 `params.expectedText`，默认整行匹配。`textMode: "sparse"` 可用来扫描短词。用 `probe_view_features` 对比标注为 `expected: true` 或 `false` 的样本，再用 `test_view_feature` 独立复测。
4. 操作前调用 `recognize_view`。用 `get_view_details` 读取 `view.targets` 中的按钮。目标带 `point` 时，在同一视图和画面比例下可直接点击保存的位置。布局有变化、需要确认按钮状态或目标缺少 `point` 时，再传 `viewId`、`targetId` 调用 `locate_view_target`。可加 `sameRowAs` 将查找限制在另一目标所在行。操作后重新识别核对结果，出现 `ambiguous` 或 `unrecognized` 时等画面稳定后重试。

`list_views` 查询已登记特征，`set_view_feature_role` 更新必要、辅助或待验证角色。`link_views` 记录同一应用内的跳转，配合 `recognize_view.previousViewId` 优先比较相关视图。

`list_view_library` 浏览与桌面树形界面共用的应用、视图组和视图。`create_view_group` 用 `appId` 和 `name` 创建分组。创建视图时可指定 `groupId`，也可以用 `move_view` 调整现有视图的分组。用 `groupId: null` 放回「未分组」。移动分组保留视图 ID、特征和跳转关系。

## 操作设备

坐标使用当前设备画面的归一化比例，左上角是 `(0,0)`，右下角是 `(1,1)`。以获取的帧确定坐标，不使用电脑窗口外框或按钮区的坐标。

| 工具 | 示例参数 |
| --- | --- |
| `tap` | `{"x":0.5,"y":0.8}` |
| `long_press` | `{"x":0.5,"y":0.5,"durationMs":600}` |
| `swipe` | `{"points":[{"x":0.5,"y":0.82},{"x":0.5,"y":0.32}],"durationMs":350}` |
| `keyboard` | `{"keys":["ShiftLeft","KeyA"],"repeat":1}` |
| `input_text` | `{"text":"设备设置"}` |
| `system_key` | `{"key":"back"}` |

`long_press` 的时长为 350–6000 毫秒，默认 600 毫秒。`swipe` 接受 2–64 个路径点和 30–10000 毫秒时长。先获取最新画面，再构造可重复的操作。`keyboard` 使用 DOM 物理键位（如 `KeyA`、`Digit1`、`Enter`、`ArrowDown`），组合键把修饰键放在普通键之前，`repeat` 的取值为 1–20。`system_key` 的有效值是 `back`、`home`、`recent`、`volumeUp`、`volumeDown`、`power`。

输入中文等文字时，先点击设备上的文本框使其聚焦，再调用 `input_text` 并传入完整字符串。`text` 的长度为 1–4096 个 UTF-16 代码单元。用 `capture_frame` 确认输入结果，需要提交时再调用 `keyboard` 发送 `{"keys":["Enter"]}`。

## 安装 HAP

1. 对用户明确选中的设备和已签名 HAP 执行安装。用 `help` 返回的 `upload.url` 上传原始包字节，单包上限为 256 MiB，保留返回的 `uploadId`。上传也需要相同的 Bearer 授权。
2. 调用 `install_hap`，参数示例为 `{"deviceId":"<USB ID>","uploadId":"<上传返回的 ID>"}`。上传 ID 过期时重新上传。
3. 安装投屏采集应用可以直接调用 `sign_install_capture`，只传 `deviceId`。桌面可能需要用户确认华为登录或证书申请。需要提前授权时调用 `authorize_huawei` 并让用户本人完成网页登录。

上传示例中，`UPLOAD_URL` 来自 `help`，`MCP_TOKEN` 从本机接入信息设置。

```sh
curl --fail --request POST \
  -H "Authorization: Bearer ${MCP_TOKEN}" \
  -H 'Content-Type: application/octet-stream' \
  -H 'X-Filename: demo.hap' \
  --data-binary @demo.hap "${UPLOAD_URL}"
```

## 处理失败

- USB 设备列表为空时检查数据线和调试授权。正在使用另一台设备时，先断开现有投屏会话。
- 采集提示无画面时，让用户完成录屏授权并等到桌面收到首帧，再试 `capture_frame`。
- 触控工具报连续触控未就绪时，核对桌面触控状态。无法确认动作是否执行时先取帧再决定是否重试。
- 安装失败时保留设备返回的具体签名、兼容性或权限错误。出现设备锁屏时请用户解锁。
