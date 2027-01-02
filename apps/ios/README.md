# PocketAgent iOS 移动端（薄壳 · 模拟器）

轻量原生 iOS 客户端：单文件 UIKit + WKWebView 薄壳（`Sources/main.swift`，纯 UIKit + WebKit + Foundation + UserNotifications，不依赖 CocoaPods / SwiftPM / Xcode 工程），与电脑端共享同一个常驻 PocketAgent 大脑、同一份三层个人记忆和并发任务池。

> **构建验证状态（2027-01-02）**：`build-ios-sim.sh` 已在 macOS（Intel x86_64）+ **Xcode 26.3（iPhoneSimulator26.2 SDK）** 实跑通过，产出 **arm64 + x86_64 双架构通用二进制**（`lipo -info` 验证）与 `plutil -lint` 校验通过的 Info.plist；Release v0.9.0 附带构建产物 `PocketAgent-v0.9.0-ios-simulator.zip`。
>
> 已修复的问题：① Swift 编译错误（`webView(_:didFailNavigation:withError:)` 为 Swift 3 起废弃旧名，改为 `webView(_:didFail:withError:)`）；② **模拟器可执行文件跑在宿主 CPU 上，arm64 单架构包在 Intel Mac 上安装会直接挂起**（已用最小对照 app 实验证明），构建脚本已改为双架构 `lipo` 合并。
>
> 模拟器安装/启动验证（2027-01-02 已完成）：iOS 26.3.1 Runtime（10.47 GB）下载安装完成后，通用二进制在 iPhone 17 模拟器上**安装、启动、连接本地 serve、加载 Web UI 全部实测通过**（原生状态栏 / safeArea 布局 / 系统通知授权弹窗均正常）。
>
> **模拟器中文字体问题：已定位并修复（2027-01-02 实测闭环）**。iOS 26.3.1 模拟器 Runtime（Intel 主机）把中文字体做成未下发的按需 MobileAsset 资产，运行时以 APFS sealed/read-only 挂载，原生 UI 靠日文 Hiragino 兜底、WebKit 中文为缺字方块（`CTFontCopyDefaultCascadeListForLanguages(zh-Hans)` 实测为空）。修复由两部分组成：
>
> 1. **官方字体资产手动安装**（[`install-sim-cjk-fonts.sh`](install-sim-cjk-fonts.sh)）：从苹果资产目录（`mesu.apple.com`）拉取并安装 **STSongti**（兜底回退，`com_apple_MobileAsset_Font`）与**真·PingFang SC/TC/HK/MO**（2025 年 Font8 官方包）到已启动模拟器的可写资产库 `data/private/var/MobileAsset/AssetsV2/`，重启 `mobileassetd` / `fontservicesd` 后生效。实测：默认 serif 中文渲染恢复，`"PingFang SC"` 可按名取到真身。
> 2. **`-apple-system` 回退的产品级兜底**（`Sources/main.swift`，`#if targetEnvironment(simulator)`）：WebKit 的 `-apple-system` 中文回退只认系统域 PingFang（只读，资产注入不进该链），故模拟器构建里向页面注入一份把 `"PingFang SC"`（辅以 `"Hiragino Sans GB"`、`"Apple Color Emoji"`）提前的样式。**仅模拟器生效，真机构建不含此注入**，真机由系统内置 PingFang 正常渲染。
>
> 修复后 iPhone 17 模拟器（iOS 26.3）上安装、启动、连接、中文渲染全部实测通过（截图见仓库 `docs/assets/screenshots/06-ios-chat.png`）。残留边界：个别彩色 emoji（如 📅⏰📒）在该运行时仍显示缺字（不影响功能）；`CTFontManagerRegisterFontsForURL(.persistent)` 在该运行时返回错误 307（官方持久注册通道不可用，已改走资产注入）；横屏 / iPad 未适配、真机未验收（同下节清单）。

## 功能边界（先说清楚它是什么、不是什么）

- **薄壳 = WKWebView 加载远端 serve UI**：界面是 `pnpm serve` 托管的共享 Web UI（SSE 实时推送 + `GET /sync` 轮询快照），真实执行（模型调用、工具、文件、任务池）全部在运行 serve 的本机或服务端完成；iOS 端不跑任何助理逻辑。
- iOS 壳只负责：
  - 原生连接配置页：服务器地址输入、口令输入、「📋 从剪贴板智能粘贴」；
  - 配置持久化：`UserDefaults` 键 `PocketAgent.serverURL` / `PocketAgent.token`，冷启动自动重连；
  - 连接前用 `GET {base}/connection` 校验可达性与口令（401 = 口令错误，回配置页提示）；
  - 全屏 WKWebView 加载目标 URL（带口令时形如 `{base}/?token=...`）：safeArea 布局不遮挡状态栏 / Home 指示条、深色 / 浅色自适应、`target=_blank` 与 `window.open` 一律在当前 WebView 内打开（禁止独立弹窗）、JS `alert/confirm/prompt` 走原生弹窗、麦克风 / 相机权限放行（语音与拍照识别）、`<input type="file">` 自动调起系统相册选择器；
  - 网络错误 / 超时 → 原生错误覆盖层（错误文案 + 「重试连接」+「修改服务地址」）；
  - `pocketNative` JS 桥 → 系统通知横幅；右下角浮动 ⚙ 按钮可随时重开配置页。

## 剪贴板智能粘贴支持的格式

与 Android 端解析思路一致，以下格式可以整段复制后一键粘贴（也会自动提取多行文本中的地址与口令）：

```text
https://xxxx.trycloudflare.com/?token=pa_xxxxxxxx        # 带口令的完整链接
{"url": "http://192.168.1.10:4318", "token": "pa_xxx"}   # 裸 JSON（兼容 server/serverURL/base 键名）
url=http://192.168.1.10:4318\ntoken=pa_xxx               # key=value 行
地址：http://192.168.1.10:4318\n口令：pa_xxx               # macOS 菜单复制的多行中文标签文本
192.168.1.10:4318                                        # 纯地址（自动补 http/https scheme）
```

地址归一化规则：域名（含 `trycloudflare.com` / `ngrok`）补 `https://`，IPv4 与带端口地址补 `http://`，最终只保留 `scheme://host[:port]`。

## 构建前置

- macOS + **完整版 Xcode**（含 iOS Simulator SDK 与 `simctl`）；⚠️ 仅安装 Command Line Tools **无法**编译 iOS 目标（`xcrun --sdk iphonesimulator --show-sdk-path` 会失败）。
- 无需 CocoaPods / SwiftPM / npm 依赖；仅编译 `Sources/main.swift` 一个文件。

## 构建与模拟器运行

```bash
# 1. 构建（产物输出到 dist/，dist 已入 .gitignore，不入库）
bash apps/ios/build-ios-sim.sh
#    → dist/PocketAgent-v0.9.0-ios-simulator.app

# 2. 启动一个模拟器（任选其一）
open -a Simulator
xcrun simctl boot "iPhone 15"

# 3a. 一键安装并启动
bash apps/ios/build-ios-sim.sh --install

# 3b. 或手动分步执行
xcrun simctl install booted dist/PocketAgent-v0.9.0-ios-simulator.app
xcrun simctl launch booted com.mcuking.pocketagent.ios
xcrun simctl io booted screenshot /tmp/pocketagent-ios.png   # 截图验证
```

产物为 `arm64-apple-ios16.0-simulator` 可执行包，仅供 **Apple Silicon Mac** 的模拟器运行（Intel Mac 模拟器为 x86_64，未构建该切片）。

## 与 serve 配合的部署方式

| 场景 | serve 侧 | iOS 端填写 |
| --- | --- | --- |
| 模拟器连宿主机 | `pnpm serve`（默认 `127.0.0.1:4318`） | `http://127.0.0.1:4318`（模拟器共享宿主机回环） |
| 局域网真机 | Mac 菜单栏「📱 手机局域网连接」开启 `0.0.0.0:4318` + 口令 | `http://<Mac局域网IP>:4318` + 口令 |
| 公网 / 蜂窝网络 | serve 挂 Cloudflare Quick Tunnel 等穿透 | `https://xxxx.trycloudflare.com` + 口令 |

带口令部署时访问 URL 形如 `https://host/?token=<token>`，可整段复制后用「智能粘贴」一次填入；口令错误（401）会自动回到配置页并提示核对。

## 真机部署（本仓库不提供证书）

- 本脚本只产出**模拟器**包；真机需要有效代码签名与描述文件，本仓库不提供也不包含任何证书。
- 自行部署的两条路径：
  1. 用 Xcode 新建任一 iOS App 工程（UIKit、不勾选 Storyboard 场景清单），把 `apps/ios/Sources/main.swift` 加入工程，设置自己的 Development Team 后直接 Run 到真机（免费账号每 7 天需重签）；
  2. 或把本脚本的 `-sdk` 改为 `iphoneos`、`-target` 改为 `arm64-apple-ios16.0`，再用 `codesign` 配合你自己的证书 / `.mobileprovision` 签名（与 Xcode 自动签名等价，需自行补齐 `embedded.mobileprovision` 与 `CodeResources`）。

## 诚实边界（未覆盖清单，逐条如实保留）

- **未上架 App Store，未做 TestFlight 分发**；本仓库只交付源码与模拟器构建脚本。
- **真机未验收**：构建目标仅为 `iphonesimulator`，真机的签名、性能、耗电与后台行为均未验证。
- **横屏未适配**：`Info.plist` 锁定竖屏（`UIInterfaceOrientationPortrait`），横屏布局未做。
- **iPad 未适配**：`UIDeviceFamily=1`（仅 iPhone），iPad 画布、多任务分屏均未验证。
- **ATS 为开发用途全放开**（`NSAllowsArbitraryLoads=true`，用于直连局域网 HTTP）；正式分发前必须收紧为按域例外。
- **图标为 best-effort**：复用 macOS 渲染脚本产出的散装 PNG（未经 actool 资产目录编译），模拟器 SpringBoard 可能仍显示默认图标，不影响功能。
- **无后台保活**：进入后台后 iOS 会挂起 WebView 与 SSE 连接；长任务进度以服务端状态为准，回前台由 Web UI 自身的 SSE 重连 / `GET /sync` 轮询恢复。Android 端的 P22 弱网缓存壳（本地 HTML 快照秒开）在 iOS 端**未实现**，断网时直接展示原生错误覆盖层。
- **语音输入 / TTS / 分享扩展**等 Android 端原生能力在 iOS 端未实现（Web UI 内会回退到浏览器自带能力或隐藏入口）。
