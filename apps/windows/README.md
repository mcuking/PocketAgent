# PocketAgent Windows 桌面端（薄壳）

基于 **.NET 8 WinForms + WebView2** 的原生薄壳，与 macOS（AppKit + WKWebView）/ Android（WebView）外壳同一思路：原生层只负责连接配置、令牌鉴权与错误重试，真正的交互界面全部由远端 `pocketagent serve` 托管的共享 Web UI（`apps/web`）提供。

## 功能边界

**薄壳做的事：**

- 原生连接配置窗：服务器地址 + 访问口令（密码框），支持「从剪贴板智能粘贴」：
  - 完整连接 URL：`http(s)://host[:port][/path]?token=xxx`
  - 裸 JSON：`{"server": "...", "token": "..."}`
  - `key=value` / `key：value` 行（兼容 macOS 菜单栏「📱 手机局域网连接」复制的「地址：… 口令：…」格式）
- 连接前用 `GET /connection`（`Authorization: Bearer <token>`）做鉴权预检：**401 即口令错误**；
- 校验通过后切换为全窗口 WebView2，加载 `base/?token=xxx`；
- 主文档导航结果检查：HTTP 401 → 回配置窗提示口令错误；网络错误（`WebErrorStatus`）→ 错误面板（错误文案 + 「重试」+「修改地址」）；
- 配置持久化到 `%APPDATA%\PocketAgent\config.json`（先写临时文件再原子替换；尽力把 ACL 收紧为仅当前用户，等效 0600）；
- WebView2 用户数据目录固定在 `%APPDATA%\PocketAgent\webview2`；
- 单实例运行（Mutex），重复启动时尝试激活已有窗口；深色主题配置窗；窗口最小尺寸 480×600。

**薄壳不做的事（与 macOS/Android 薄壳一致）：**

- 不内置任务调度、记忆、工具调用等任何业务逻辑（全部在服务端 `pocketagent serve`）；
- 不托管/拉起本地后端进程（macOS 外壳才内置 daemon 托管；Windows 端只连接已在运行的服务）；
- 页面内的 SSE 实时推送 / `GET /sync` 轮询由共享 Web UI 自己维护，外壳不介入。

## 前置要求

- **构建**：Windows 10/11 x64 + .NET 8 SDK（`dotnet --list-sdks` 中应有 `8.x`）；
- **运行**：Windows 10/11 x64 + Microsoft Edge WebView2 Runtime（**Windows 11 自带**；Windows 10 大多已随系统更新预装，缺失时可从微软官网安装「Evergreen Bootstrapper」，薄壳检测到缺失时也会提示）；
- 一个已在运行的 PocketAgent 服务（如 macOS 端菜单栏开启局域网监听后得到的地址与口令）。

## 使用

1. 在已运行 PocketAgent 的设备上获取连接信息（macOS：菜单栏图标 →「📱 手机局域网连接（地址与口令）」，可复制地址与口令）；
2. 打开 Windows 端，点「📋 从剪贴板智能粘贴」自动填入地址与口令（或手动填写）；
3. 点「连接」。口令错误会提示重填；网络不可达会进入错误面板，可「重试」或「修改地址」；
4. 连接成功后即为完整 PocketAgent 界面；下次启动会使用已保存配置自动连接。

## 构建

```powershell
powershell -ExecutionPolicy Bypass -File apps\windows\build-windows.ps1
# 可选：同时打出 zip 压缩包
powershell -ExecutionPolicy Bypass -File apps\windows\build-windows.ps1 -Zip
```

脚本会检查 .NET SDK ≥ 8，然后执行：

```powershell
dotnet publish apps\windows\src\PocketAgent.Windows.csproj -c Release -r win-x64 --self-contained true /p:PublishSingleFile=true
```

产物（不提交入库，根目录 `dist/` 已被 `.gitignore` 覆盖）：

- `dist\PocketAgent-v0.9.0-windows-x64.exe`（单文件、自包含 .NET 8 运行时）
- `dist\PocketAgent-v0.9.0-windows-x64.zip`（仅 `-Zip` 时）

## 分发方式

- 直接拷贝单文件 exe 即可运行（.NET 运行时已自包含，**但 WebView2 Runtime 不在自包含范围内**，目标机器需具备，见「前置要求」）；
- exe 未做代码签名，首次运行可能出现 SmartScreen 提示，属预期；
- **暂未提供 MSIX / 安装器打包**（后续如需可加）。

## ⚠️ 诚实边界（务必阅读）

- **本仓库在 macOS 上维护，此 Windows 项目未在本机构建与验收**（本机无 dotnet/Windows 环境，属预期限制）；源码经过静态走查（csproj XML 合法性、WebView2 WinForms 公开 API 对照：`CoreWebView2InitializationCompleted` / `NavigationCompleted` / `HttpStatusCode` / `WebErrorStatus` / `ProcessFailed` 等），但未经过真实编译与运行。
- **首次构建请在 Windows 上执行**，并按下面清单逐项核对后反馈结果（发现问题请连同 `dotnet publish` 完整输出一起反馈）：
  1. `build-windows.ps1` 能正常检出 SDK 并完成 publish，产出 `dist\PocketAgent-v0.9.0-windows-x64.exe`；
  2. 启动后出现深色连接配置窗，窗口标题为 PocketAgent；
  3. 智能粘贴能正确解析：完整 URL（含 `?token=`）、裸 JSON、「地址：… 口令：…」两种以上格式；
  4. 错误口令 → 提示「访问口令错误」并留在配置窗；正确口令 → 进入全窗口 Web UI；
  5. 关闭服务器后刷新/重连 → 出现错误面板，「重试」「修改地址」均可用；
  6. `%APPDATA%\PocketAgent\config.json` 已生成且内容正确；`%APPDATA%\PocketAgent\webview2` 为 WebView2 数据目录；
  7. 重复启动第二个实例不会多开窗口。
- WebView2 NuGet 版本按编写时最新稳定版固定（见 csproj 注释），如构建时提示还原问题可升级到更新稳定版。
