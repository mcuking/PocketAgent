---
id: IDEA-0004
type: idea
title: Android 真机与 P22 其余分享、缓存分支验收
status: inbox
date: 2026-12-27
summary: 当前只有模拟器与四视口浏览器回归；真机 Gradle 构建、完整分享分支、缓存失效与真实坐标点按仍未验证。
related: [SPEC-0005, VER-0003]
---

# IDEA-0004：Android 真机与 P22 其余分享、缓存分支验收

> 本 Idea 是待证伪的验收探索，不是已排期任务、规格或已发布承诺。当前 `status: inbox`；截至 2026-12-27 迁移交付时**本轮未运行**任何 Android 真机、模拟器、真实浏览器或新的 APK 构建。文中的历史通过数字来自迁移前文档，只作背景，见 [VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。

## 触发背景与已观察事实

P22 交付了 Android 富媒体系统分享（图片 / PDF / Word / Excel / PPT）、待发预览栏与弱网本地缓存壳。迁移前 `docs/ROADMAP.md` P22 与 `docs/IMPLEMENTATION.md` P22 节记录了两类当时证据，但都带有明确的未覆盖面；[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md) 第 3、5 节按当前源码写明了已实现行为与未验收项，当前代码锚点如下：

- **当前源码已实现的部分。**
  - [`MainActivity.java`](../../../apps/android/app/src/main/java/com/mcuking/pocketagent/MainActivity.java)：`captureIncomingIntent()` 处理 `ACTION_SEND` 的文本（`EXTRA_TEXT`/`EXTRA_SUBJECT`）与单个 `EXTRA_STREAM`（无则取 `ClipData` 第一项）；`handleSharedStreamUri()` 按 MIME 分流——`image/*` 经 `decodeSampledBitmap(uri, 1600)` 按 EXIF 摆正、长边 ≤1600px、JPEG 质量 82 后 Base64 注入待发图片；PDF/Word/Excel/PPT 七种 MIME 经 `readUriBytes(uri, 8MB)` 读原始字节并转 Base64 交给 Web 侧 `POST /upload-doc`。当前只取**一个**流；多图/多项 `ClipData` 不在已实现范围。
  - EXIF：`decodeSampledBitmap()` 的 `Matrix` 分支覆盖正常、`FLIP_HORIZONTAL`、`ROTATE_180`、`FLIP_VERTICAL`、`TRANSPOSE`、`ROTATE_90`、`TRANSVERSE`、`ROTATE_270`；镜像方向（5/7）与旋转是否在所有设备/解码器上像素正确未有真机样本证明。
  - 弱网缓存：[`MainActivity.java`](../../../apps/android/app/src/main/java/com/mcuking/pocketagent/MainActivity.java) 的真实页面 `onPageFinished` 后约 1500ms 用 `document.documentElement.outerHTML` 写 `cached_html_snapshot`/`cached_html_url`（`WEB_CACHE_REVISION=2`；版本不匹配时清快照并 `LOAD_NO_CACHE` 一次）；连接起 2500ms 未就绪、或主文档网络错误/非 401 HTTP 错误时，若 `hasUsableCacheFor()` 通过就展示去脚本并带“弱网缓存页面 · 正在重连服务器…”横幅的只读壳，每 3000ms 重试真实页面；主文档 401 或 `/connection` 401 走设置面板，不展示缓存壳。
  - 后台与语音：[`PocketKeepAliveService.java`](../../../apps/android/app/src/main/java/com/mcuking/pocketagent/PocketKeepAliveService.java) 以前台服务每 12s 拉 `GET /notifications?since=` 并在锁屏/后台弹高优通知；`MainActivity` 提供 `RecognizerIntent` 语音输入与 `TextToSpeech` 朗读桥。
  - 构建元数据：[`apps/android/app/build.gradle.kts`](../../../apps/android/app/build.gradle.kts) 为 `versionCode = 15`、`versionName = "0.8.0"`、`minSdk 26`、`targetSdk 36`、`compileSdk 37`；[`AndroidManifest.xml`](../../../apps/android/app/src/main/AndroidManifest.xml) 声明 `text/*`、`image/*` 与七种文档 MIME 的 `ACTION_SEND`。
  - **Web 接收端与一处当前源码缺口。** [`controller.js`](../../../apps/web/src/legacy/controller.js) 定义 `window.__onAndroidShareText`、`__onAndroidShareImage`（推入 `state.pendingImages` 并显示待发预览）与 `__onAndroidShareDocument`（调 `/upload-doc` 后把正文填入输入框）。但 [`MainActivity.java`](../../../apps/android/app/src/main/java/com/mcuking/pocketagent/MainActivity.java) 在图片解码/压缩失败、文档读取失败或超 8MB 时走 `postShareError()` → `pendingSharedError` → 带存在性保护的 `window.__onAndroidShareError(...)` 派发，而**当前 `apps/web/src` 没有定义 `__onAndroidShareError`（也没有迁移前 `docs/ROADMAP.md` 提到的 `native.ts` / `registerToast`）**。因此损坏图片、损坏文档、超限文档等原生分享失败在现行 Web 控制器里不会显示错误 toast，只是被原生侧消费掉。这是源码核对发现的具体缺口，需真机确认现象后决定按 Incident 修复还是登记为已知限制。
- **历史证据（迁移前记录，非本轮执行）。** 2026-12-25 的 v0.8.0 收尾记录：`pnpm app:android` 构建出约 37KB 的 release APK（当时 `versionCode 14`，后重建为 `15`），`adb install -r` 到模拟器 `emulator-5554`；经真实 `ACTION_SEND` + `EXTRA_STREAM` + `ClipData` 分享 fixture PNG，OCR 可见“已接收系统分享图片 ✓”，Pillow 像素采样在缩略图区域采到红/蓝/黄 fixture 像素。`pnpm test` 当时 28 个测试文件 246 passed / 2 skipped；后续 P23 时点记录 37 个文件 349 passed / 2 skipped。更早的临时调试副本（带 `P22TRACE`，非正式包）观察到弱网壳/缓存重写，但正式包不可调试（`run-as` 拒绝），无法直接核验正式包运行时 `cached_html` 内容。
- **历史四视口浏览器回归（非本轮执行）。** [`scripts/mobile-share-browser.mjs`](../../../scripts/mobile-share-browser.mjs)（`npm run test:mobile-share`）用真实 `startServer` + 隔离临时状态 + 无头 Chrome CDP，在 360×800、375×812、390×844、411×866 四个视口经 Android 分享桥注入 64×48 JPEG，历史记录 **124 PASS / 0 FAIL**：无文档横向溢出、关闭态侧栏移出视口且无遮挡、缩略图可见可命中、删除/重分享/发送清空待发并出现 optimistic 用户气泡；每视口有强制显示遮罩的负控制证明检测器能发现遮挡（测试注入，不是产品 CSS 修复）。它验证浏览器版待发图片预览与交互，**不验证 Android WebView 的真实几何与点按**。
- **迁移前记录仍未实测/未解决的事项。** 真机 Gradle 构建与真机系统分享；PDF/Word/多图/其他冷热分享分支；EXIF 5/7 镜像方向完整性；`/events` 401 既有噪声；`cached_html_url` 运行时仍带 token；`rootStatus:401`、`dropAll` 离线冷启重试、503、无缓存 `dropRoot`、URL/token 不匹配不展示旧缓存等缓存失效场景；Android 真机/模拟器的 DOM 几何、真实坐标点按与完整发送回复。历史弱网缓存证据仅来自当时调试副本，不能当作当前正式包验收。

**当前源码核对后的补充观察（事实，非结论）：**
- `cacheHtmlSnapshot(url)` 仍把 `onPageFinished` 的目标 URL 原样写入 `cached_html_url`；`attemptConnect()` 生成的 `activeTarget` 在带口令时形如 `base/?token=<token>`，因此调试/运行快照键中可能包含访问口令。该 URL 仅存于应用私有 `SharedPreferences`，不会回传服务器，但属于本机状态中的敏感值，是否应按敏感凭据处理需在验收时一并评估。
- `hasUsableCacheFor()` 只比较目标与缓存 URL 的 `scheme` 与 `authority`，**不比较路径或查询串/token**；而 `cached_html_url` 是带 `?token=` 的目标 URL。同一 origin 下更换口令后，若真实页面连接慢/失败，旧快照是否会被展示、是否可能展示旧会话 DOM，是迁移前“URL/token 不匹配不展示旧缓存”待验事项的直接来源；本轮未做实验，不能断言已发生泄漏或已修复。
- 迁移前记录的 `rootStatus:401`、`dropAll` 是旧调试副本的内部标记；当前源码使用 `authRejected`、`connectGeneration`、`showSetupPanel`、`WEB_CACHE_REVISION` 等机制，没有 `rootStatus`/`dropAll` 字样。那些旧分支必须在当前 release 包上按现象重新验证，不能拿旧调试副本的行为推断当前包。

## 可证伪假设与问题

1. **真机构建与系统分享可用。** 在真实 Android 设备（Android 8.0+，当前 `minSdk 26`）用当前源码 `pnpm app:android` 产出的签名 release APK 安装并分享。若 Gradle/签名/安装、`ACTION_SEND` 的 URI 授权、OEM WebView 的桥接或 `SharedPreferences` 行为与模拟器不同（例如无法读取相册 URI、JS 桥未注入、待发栏不出现、OCR 与像素采样看不到缩略图），则模拟器证据不足以支撑“Android 分享可用”。**成功判据**：真机上文本、PNG、JPEG 分享均进入预期 UI，发送后服务端收到对应消息；APK 为 release 构建且不含调试痕迹；logcat 无 FATAL/SecurityException/Permission Denial。**无结论**：无真机、无法安装或系统 WebView 版本不可控。
2. **分享分支覆盖完整且失败可解释。** 对 PDF、Word（doc/docx）、Excel（xls/xlsx）、PPT（ppt/pptx）、超过 8MB 的文档、损坏文档、损坏图片、`ClipData` 多图、冷启动/热启动/已在前台时分享、分享到非默认会话等组合逐一观察。若某分支崩溃、无提示、临时文件残留、错误文案缺失，或文档正文与解析结果不符，则“P22 分享完成”只对已测分支成立。**当前已知范围与缺口**：源码只取单个 `EXTRA_STREAM` 或 `ClipData` 第一项，多图不是既有承诺；若产品要求多图聚合，需另立实现项与规格，不在本 Idea 中默认为缺陷。原生 `postShareError()` 的派发目标 `__onAndroidShareError` 在当前 Web 控制器中不存在（见上文），所以“损坏/超限时显示可读提示”这一历史声明按当前源码不成立，需先复现再决定修复。**成功判据**：每个声明支持的 MIME 有成功/超限/损坏至少三条证据，失败路径要么有可读提示、要么明确记录已知缺口；修复后需能在真机看到提示。
3. **EXIF 方向（尤其 5/7 镜像）像素正确。** 用带 1–8 全部方向标记的图片在真机/模拟器分享，比较待发缩略图与发送后的图像方向。若 5（`TRANSPOSE`）或 7（`TRANSVERSE`）在真机上左右/上下镜像错误，或不同解码器路径表现不同，则当前 `Matrix` 分支不完整，应记 Incident 并补回归。**成功判据**：8 种方向视觉与像素均与预期一致；否则保留失败证据，不以“代码里有分支”判通过。
4. **缓存壳在真实弱网下只读、可恢复且不串内容。** 用可控代理/防火墙构造慢根（如 8s 延迟）、离线、503、401、无缓存冷启、缓存版本升级、URL 变更与 token 变更。若弱网壳展示了可交互的旧 DOM、脚本二次挂载/重复控件、旧口令/旧会话内容被不应展示地保留、恢复后未清横幅、或 401 时仍展示旧缓存，则现有缓存边界不成立。**成功判据**：慢根约 2.5s 出现去脚本只读壳与横幅、真实页面就绪后接替并恢复正常缓存；离线重连周期行为与记录一致；401 进入设置面板；503/无缓存时不展示误导性旧内容；当前源码对同 origin 不同 token 的缓存可用性有明确、经测试的行为（无论决定“按 token 隔离/清除”还是“确认只读壳不含敏感内容”，都要有证据与文档）。
5. **真实坐标点按与完整发送回复可用。** 在真机/模拟器上通过 `adb shell input tap` 等真实触摸坐标点按待发预览的删除钮、侧栏遮罩、发送按钮，并完成一次含图片的消息发送与模型回复。若真实点按命中错误元素、发送后 optimistic 气泡/待发栏状态异常、或回复未到达，则历史浏览器 CDP 命中测试与模拟器像素采样不足以证明可操作性。**成功判据**：真实触摸完成删除、重分享、发送清空与回复渲染；至少覆盖 375×812 等效窄屏与一台常见真机分辨率。**无结论**：无法取得 DOM 几何时只能用截图/OCR/像素与真实点按交叉验证，不把调试副本 CDP 结果当正式包结果。
6. **调试副本证据不外推。** 迁移前正式包不可调试、`run-as` 拒绝，弱网缓存内容/脚本数/重复节点等细节只来自带 `P22TRACE` 的调试副本。若正式包与调试副本在缓存重写、重连时序或页面接替上不同，则以正式包实测为准，旧调试结论只作假设来源。

## 范围、非目标与成本上限

- **范围：** 一台真实 Android 设备（或可用的真机云测设备）与一个本地 Android 模拟器；当前仓库源码构建的 release APK；本地隔离的 PocketAgent 测试服务（临时状态目录、测试口令、测试知识库/测试会话，不接用户生产数据）；可选的受限模型或假模型用于“完整发送回复”链路；真实浏览器四视口回归可在无头 Chrome 环境复跑。覆盖：真机 Gradle 构建与安装、文本/图片/文档分享矩阵、EXIF 1–8、待发预览真实点按、弱网壳体/缓存版本/401/503/离线重连、发送与回复、日志与敏感残留检查。
- **非目标：** 不验收 iOS（项目无 iOS 端）；不验收 P20/P21 云主机/隧道/Mac 节点（[IDEA-0002](IDEA-0002-real-environment-acceptance-p20-p21.md)）、P23 真实订阅/推送（[IDEA-0003](IDEA-0003-real-third-party-delivery-and-outbound-safety.md)）或 P19 真实 embedding；不重做 UI 视觉设计、不承诺所有 Android 厂商/OEM WebView；不在本 Idea 默认范围内修复产品代码，先复现与登记。真机 Gradle/Android SDK、签名密钥与设备需用户环境；若需真实模型回复，优先使用隔离测试服务与受控假模型/已授权测试 Key，不擅自动用付费额度或真实生产 Token。
- **成本上限：** 预计 1–2 个工作日（不含设备借用/云测排队与 Android SDK 下载）；不购买付费云测或应用商店资源；不修改用户真实 `~/.pocketagent` 或线上服务；测试产生的 APK、截图与日志只放临时目录/隔离目录，不提交含 token、口令或真实会话的截图。

## 最小 Spike 与证据计划

1. **基线与构建：** 记录仓库提交/工作区、macOS/Android SDK/Gradle/JDK/设备型号与 Android/WebView 版本；执行 `pnpm app:android`，记录退出码、APK 路径、大小、`apksigner` 校验、`aapt`/`dumpsys package` 的 versionCode/versionName/minSdk/targetSdk；扫描包内无 `P22TRACE`/`setWebContentsDebuggingEnabled`/devtools 等调试痕迹、无 token/口令残留。若 `pnpm test` 或 `pnpm typecheck` 需要作为回归基线，单独记录环境与结果，不把本轮迁移的文档检查冒充产品测试。
2. **真机安装与基础连通：** `adb install -r` 到真机（与模拟器对照），用隔离服务地址与测试口令连接；检查 `/connection` 校验、401 口令错误提示、设置面板重连、`/events` 是否出现 401 噪声（抓 logcat 与代理日志）；确认 Web 桥 `PocketAndroid` 与 `pocketNative` 通知在真机 WebView 上可用。
3. **分享矩阵：** 逐项在真机分享文本/链接、PNG/JPEG/WebP、各 EXIF 1–8 方向图片、PDF、doc/docx、xls/xlsx、ppt/pptx、超 8MB 文档、损坏图片、损坏文档、`ClipData` 多项与多图（预期：当前只取第一项，记录实际表现）；覆盖冷启、热启、已在前台与另一个会话打开时分享；记录预览是否出现、删除/重分享/发送、错误 toast（重点确认损坏图片/超限文档是否因 `__onAndroidShareError` 缺失而无提示）、服务端 `POST /upload-doc` 临时目录无残留、图片 JPEG 质量 82/长边 ≤1600 的压缩结果与方向。
4. **真实点按与回复：** 在窄屏与真机分辨率下用真实触摸坐标（`adb shell input tap` 或设备操作）点击删除钮、遮罩、发送按钮；发送一条含图消息并等待真实/测试回复，核对 optimistic 气泡、待发清空、消息顺序与输入框状态；与四视口无头 Chrome 回归（[`scripts/mobile-share-browser.mjs`](../../../scripts/mobile-share-browser.mjs)）对照，记录浏览器与 WebView 差异。
5. **弱网与缓存失效：** 用可控代理对隔离服务注入延迟/断网/HTTP 503/401，按迁移前记录的场景逐一测试：慢根约 2.5s 壳出现与约 3s 重连、真实页面接替与横幅消失、离线冷启、无缓存、缓存版本 1→2 升级、URL 变更、**同 origin 更换 token**、`/connection` 401 与 `/events` 401；检查 `cached_html_url` 是否写入 token、快照是否含旧会话内容、壳是否去掉脚本且只读、是否有重复导航/输入框；用 `adb logcat`、代理日志、截图 OCR/像素采样留证（不导出真实 token）。正式包不可调试时，可辅以带受控调试标记的隔离构建定位根因，但须标明不是正式包证据，最终以正式包现象为准。
6. **停止条件：** 出现崩溃、权限绕过/凭据回显、旧内容被不应展示地暴露、发送重复或数据残留等真实缺陷时，停止扩大矩阵并先固化为 Incident；环境不具备（无真机、无 SDK/签名条件）时记录 blocked 与缺项；不得用浏览器模拟器结果或调试副本代替真机结论。

## 验收、淘汰与去向

- **晋升为 Verification：** 当 1–5 有真实设备/版本、命令与可核对输出、逐分支结果和未覆盖清单时，新增 VER 或在迁移后 VER 体系中登记实际结果；只对实际执行范围判 `passed`/`failed`/`blocked`。
- **转 Incident / 修复项：** `__onAndroidShareError` 缺失导致原生分享失败无提示（已由源码核对确认接线缺口，仍需真机现象取证）、EXIF 5/7 方向错误、缓存壳展示旧内容、401/503 仍显示缓存、真实点按失效、分享崩溃或文档解析错误等，先写 Incident（现象、最小复现、根因证据、修复与回归），再决定是否改 `MainActivity.java`/Web 控制器；修复后在同一 Incident 追加回归证据。
- **产品/架构取舍：** 若验收决定“多图分享需要支持”或“缓存必须按 token/会话隔离/清除”，先更新 [SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md) 并评估是否需要 ADR 或独立工作项，不在本 Idea 里暗改契约；若确认当前弱网缓存不承载敏感数据且带 token URL 可接受，也需在规格与 `IDEA-0004` 结论中记录判断与依据。
- **淘汰或 parked：** 无真机/无 Android 构建环境时标 `parked` 并写明缺项；若决定不再维护 Android 壳，标 `rejected` 并保留历史证据与替代方案；不得用历史 124 PASS 或模拟器结果使本 Idea 自动变成通过。
- **去向：** 结果回写 [SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md)、[VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md)（新增当前证据）、[IDEA-0002](IDEA-0002-real-environment-acceptance-p20-p21.md)（若涉及容器/隧道与 Android 共同路径）与相关 Incident；历史验收数字不变。

## 当前状态与限制

- **状态：** `inbox`；截至 2026-12-27 迁移交付时**未执行**真机、模拟器、新 APK 构建或真实浏览器回归；没有新的通过/失败结论。Idea 的步骤与判据只是计划，不是 `verified`。
- **已有证据：** 当前源码（`apps/android/**`、`apps/web/src/legacy/**`、`scripts/mobile-share-browser.mjs`、`test/p22-upload-doc.test.ts`）与迁移前 `docs/ROADMAP.md`/`docs/IMPLEMENTATION.md` 的历史记录；历史四视口 124 PASS/0 FAIL、模拟器截图/像素采样与版本号均属历史，见 [VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。
- **限制：** Android 厂商 WebView/相册/分享实现差异大；真机不可调试时缓存内部状态只能靠代理/日志/现象推断；正式包无 DOM 几何，真实点按需截图/OCR/坐标交叉验证；迁移前 `cached_html_url` 带 token 与 `hasUsableCacheFor` 只比 scheme+authority 是当前源码事实，是否需要产品修正取决于真实场景与安全评估，不能在本记录中预先宣称已修复或已发生泄漏；`__onAndroidShareError` 未定义是当前源码可见的接线缺口，本轮未改代码，也未在真机复现其用户可见后果。
