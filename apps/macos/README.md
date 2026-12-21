# PocketAgent macOS 原生桌面端

基于原生 **Swift（AppKit + WKWebView + Carbon HotKey + UserNotifications）** 构建的轻量桌面客户端（体积仅 ~150KB 原生壳 + 内置后端，零 Electron 内存负担）。

## 核心特性

- **菜单栏常驻（Menu Bar Tray）**：点击左上角关闭按钮（或 `⌘W`）仅隐藏主窗口到顶部菜单栏，后台 Super-agent 任务池、定时提醒与早晚管家继续常驻运行；
- **全局快捷键呼出（`⌥ + Space`）**：在任意应用中按下 `Option + Space` 即可一键呼出或收起主窗口；
- **内置本地守护托管**：打开应用自动拉起本地 `pocketagent serve`（读取 `~/.pocketagent/.env` 与 `~/.pocketagent/config.json`），退出应用（`⌘Q`）自动优雅回收子进程；
- **多模态截图直粘**：在窗口中直接 `⌘V` 粘贴剪贴板截图，或点击 `📷` 调用 macOS 原生文件选择器上传图片；
- **系统级原生通知与日历/提醒桥接**：后台任务完成、到点提醒或遇到敏感工具需审批时弹出 macOS 原生横幅通知；内置 `macos_calendar` 与 `macos_reminders` 工具可按指令读写系统日历与提醒事项。

## 一键构建与安装

在仓库根目录执行：

```bash
# 仅构建到 dist/PocketAgent.app
pnpm app:mac

# 构建并直接安装到 /Applications/PocketAgent.app
pnpm app:mac:install
```

安装完成后，可直接在「应用程序（Applications）」、Launchpad 或 Spotlight 中打开 **PocketAgent**。
