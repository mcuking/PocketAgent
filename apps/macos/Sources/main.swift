import AppKit
import Carbon
import Darwin
import Foundation
import UserNotifications
import WebKit

struct RuntimeManifest: Decodable {
    let nodePath: String?
    let cliPath: String?
    let workspacePath: String?
    let port: Int?
}

final class HotKeyBridge {
    static var onQuickBarTrigger: (() -> Void)?
    static var onMainWindowTrigger: (() -> Void)?
    private var quickHotKeyRef: EventHotKeyRef?
    private var mainHotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?

    func registerHotKeys() {
        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let status = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, eventRef, _ -> OSStatus in
                guard let eventRef = eventRef else { return noErr }
                var hkID = EventHotKeyID()
                let err = GetEventParameter(
                    eventRef,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hkID
                )
                guard err == noErr else { return noErr }
                DispatchQueue.main.async {
                    if hkID.id == 1 {
                        HotKeyBridge.onQuickBarTrigger?()
                    } else if hkID.id == 2 {
                        HotKeyBridge.onMainWindowTrigger?()
                    }
                }
                return noErr
            },
            1,
            &eventType,
            nil,
            &eventHandlerRef
        )
        guard status == noErr else { return }

        // 1. ⌥Space -> Spotlight 式极简悬浮输入条
        let quickID = EventHotKeyID(signature: OSType(0x504B4147), id: 1)
        RegisterEventHotKey(
            UInt32(kVK_Space),
            UInt32(optionKey),
            quickID,
            GetApplicationEventTarget(),
            0,
            &quickHotKeyRef
        )

        // 2. ⌘⇧Space -> 直接切换完整主窗口
        let mainID = EventHotKeyID(signature: OSType(0x504B4147), id: 2)
        RegisterEventHotKey(
            UInt32(kVK_Space),
            UInt32(cmdKey | shiftKey),
            mainID,
            GetApplicationEventTarget(),
            0,
            &mainHotKeyRef
        )
    }

    deinit {
        if let ref = quickHotKeyRef { UnregisterEventHotKey(ref) }
        if let ref = mainHotKeyRef { UnregisterEventHotKey(ref) }
        if let handler = eventHandlerRef { RemoveEventHandler(handler) }
    }
}

/** 无边框毛玻璃悬浮输入面板（支持成为 Key Window 接收键盘输入与 Esc 快速收起） */
final class QuickLauncherPanel: NSPanel {
    var onEscape: (() -> Void)?
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        onEscape?()
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var quickPanel: QuickLauncherPanel!
    private var quickInputField: NSTextField!
    private var quickImageTagButton: NSButton!
    private var pendingQuickShotBase64: String?
    private var isCapturingScreen = false
    private var statusItem: NSStatusItem!
    private var launchAtLoginItem: NSMenuItem!
    private var daemonProcess: Process?
    private var daemonLogHandle: FileHandle?
    private let hotKey = HotKeyBridge()
    private var serverPort: Int = 4318
    private var isQuitting = false
    private let launchAgentLabel = "com.mcuking.pocketagent"

    private var pocketHome: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".pocketagent")
    }

    private var launchAgentURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(launchAgentLabel).plist")
    }

    private var serverURL: URL {
        URL(string: "http://127.0.0.1:\(serverPort)")!
    }

    private var uiURL: URL {
        let envVars = readPocketEnv()
        if let tok = envVars["POCKETAGENT_TOKEN"], !tok.isEmpty {
            var comps = URLComponents(url: serverURL, resolvingAgainstBaseURL: false)!
            comps.queryItems = [URLQueryItem(name: "token", value: tok)]
            return comps.url ?? serverURL
        }
        return serverURL
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let silentBoot = CommandLine.arguments.contains("--hidden")
        NSApp.setActivationPolicy(.regular)
        // 旧版界面以暗色为默认观感；不让系统浅色外观把旧 CSS 切到白底主题。
        NSApp.appearance = NSAppearance(named: .darkAqua)
        setupMainMenu()
        setupStatusBar()
        setupMainWindow(showImmediately: !silentBoot)
        setupQuickLauncherPanel()
        setupNotifications()

        HotKeyBridge.onQuickBarTrigger = { [weak self] in
            self?.toggleQuickBar()
        }
        HotKeyBridge.onMainWindowTrigger = { [weak self] in
            self?.toggleMainWindow()
        }
        hotKey.registerHotKeys()

        ensureDaemonAndLoadUI()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            showMainWindow()
        }
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        isQuitting = true
        stopDaemon()
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if isQuitting { return true }
        // 点左上角红叉隐藏到菜单栏常驻，不杀后台任务池
        sender.orderOut(nil)
        return false
    }

    // MARK: - Menu & Status Bar

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 PocketAgent", action: #selector(orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏窗口（后台常驻）", action: #selector(hideWindowAction), keyEquivalent: "w")
        appMenu.addItem(withTitle: "刷新界面", action: #selector(reloadWebView), keyEquivalent: "r")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 PocketAgent", action: #selector(quitApp), keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        // 标准编辑菜单：保证 WKWebView 内 ⌘C / ⌘V（含粘贴截图）/ ⌘X / ⌘A / ⌘Z 原生可用
        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    @objc private func orderFrontStandardAboutPanel(_ sender: Any?) {
        NSApp.orderFrontStandardAboutPanel(sender)
    }

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = statusItem.button {
            if let img = NSImage(systemSymbolName: "sparkles", accessibilityDescription: "PocketAgent") {
                img.isTemplate = true
                btn.image = img
            } else {
                btn.title = "PA"
            }
            btn.toolTip = "PocketAgent 个人助理（⌥Space 随时呼出）"
        }

        let menu = NSMenu()
        menu.addItem(withTitle: "⚡️ 呼出快捷悬浮条 (⌥Space)", action: #selector(showQuickBar), keyEquivalent: "")
        menu.addItem(withTitle: "📸 框选截屏并提问", action: #selector(captureScreenAndAsk), keyEquivalent: "")
        menu.addItem(withTitle: "打开完整主窗口 (⌘⇧Space)", action: #selector(showMainWindow), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "生成今日早间简报", action: #selector(openMorningBriefing), keyEquivalent: "")
        menu.addItem(withTitle: "查看待办与管家", action: #selector(openButlerView), keyEquivalent: "")
        menu.addItem(withTitle: "查看我的画像与记忆", action: #selector(openPersonaView), keyEquivalent: "")
        menu.addItem(.separator())
        launchAtLoginItem = NSMenuItem(title: "开机自动启动", action: #selector(toggleLaunchAtLogin), keyEquivalent: "")
        launchAtLoginItem.state = isLaunchAtLoginEnabled() ? .on : .off
        menu.addItem(launchAtLoginItem)
        menu.addItem(withTitle: "📱 手机局域网连接（地址与口令）", action: #selector(enableLanForPhone), keyEquivalent: "")
        menu.addItem(withTitle: "打开数据与配置目录 (~/.pocketagent)", action: #selector(openPocketHome), keyEquivalent: "")
        menu.addItem(withTitle: "在浏览器中打开", action: #selector(openInBrowser), keyEquivalent: "")
        menu.addItem(withTitle: "重启后台内核", action: #selector(restartDaemon), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 PocketAgent", action: #selector(quitApp), keyEquivalent: "q")
        menu.items.forEach { $0.target = self }
        statusItem.menu = menu
    }

    // MARK: - Window & WebView

    private func setupMainWindow(showImmediately: Bool = true) {
        let contentController = WKUserContentController()
        contentController.add(self, name: "pocketNative")

        let cfg = WKWebViewConfiguration()
        cfg.userContentController = contentController
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")

        webView = WKWebView(frame: .zero, configuration: cfg)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = false

        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 820)
        let w = min(1140, max(860, screenFrame.width * 0.76))
        let h = min(780, max(620, screenFrame.height * 0.80))
        let rect = NSRect(
            x: screenFrame.midX - w / 2,
            y: screenFrame.midY - h / 2,
            width: w,
            height: h
        )

        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "PocketAgent · 个人助理"
        window.minSize = NSSize(width: 420, height: 520)
        window.delegate = self
        window.contentView = webView
        window.isReleasedWhenClosed = false
        if showImmediately {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }

        showBootSplash("正在连接本地常驻助理内核…")
    }

    // MARK: - Spotlight-Style Floating Quick Bar (⌥Space)

    private func setupQuickLauncherPanel() {
        let barRect = NSRect(x: 0, y: 0, width: 620, height: 60)
        quickPanel = QuickLauncherPanel(
            contentRect: barRect,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        quickPanel.isOpaque = false
        quickPanel.backgroundColor = .clear
        quickPanel.hasShadow = true
        quickPanel.level = .floating
        quickPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        quickPanel.isMovableByWindowBackground = true
        quickPanel.delegate = self
        quickPanel.onEscape = { [weak self] in
            self?.hideQuickBar()
        }

        let effect = NSVisualEffectView(frame: barRect)
        effect.autoresizingMask = [.width, .height]
        effect.material = .hudWindow
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 16
        effect.layer?.masksToBounds = true
        effect.layer?.borderWidth = 1
        effect.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        let iconView = NSImageView()
        iconView.translatesAutoresizingMaskIntoConstraints = false
        if let sym = NSImage(systemSymbolName: "sparkles", accessibilityDescription: nil) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 18, weight: .semibold)
            iconView.image = sym.withSymbolConfiguration(cfg)
            iconView.contentTintColor = NSColor(calibratedRed: 0.18, green: 0.83, blue: 0.75, alpha: 1.0)
        }

        quickInputField = NSTextField()
        quickInputField.translatesAutoresizingMaskIntoConstraints = false
        quickInputField.isBordered = false
        quickInputField.drawsBackground = false
        quickInputField.focusRingType = .none
        quickInputField.font = NSFont.systemFont(ofSize: 16.5, weight: .regular)
        quickInputField.placeholderString = "问 PocketAgent，或记待办/提醒… (回车查看回复 · ⇧回车静默执行)"
        quickInputField.delegate = self
        quickInputField.cell?.wraps = false
        quickInputField.cell?.isScrollable = true

        quickImageTagButton = NSButton(title: "✓ 已附截图 ×", target: self, action: #selector(clearPendingQuickShot))
        quickImageTagButton.translatesAutoresizingMaskIntoConstraints = false
        quickImageTagButton.bezelStyle = .recessed
        quickImageTagButton.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        quickImageTagButton.isHidden = true

        let snapBtn = NSButton(title: "📸", target: self, action: #selector(captureScreenAndAsk))
        snapBtn.translatesAutoresizingMaskIntoConstraints = false
        snapBtn.bezelStyle = .inline
        snapBtn.isBordered = false
        snapBtn.font = NSFont.systemFont(ofSize: 15)
        snapBtn.toolTip = "框选屏幕区域附带提问"

        let expandBtn = NSButton(title: "↗", target: self, action: #selector(expandQuickBarToMain))
        expandBtn.translatesAutoresizingMaskIntoConstraints = false
        expandBtn.bezelStyle = .inline
        expandBtn.isBordered = false
        expandBtn.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        expandBtn.toolTip = "展开完整主窗口 (⌘⇧Space)"

        let stack = NSStackView(views: [iconView, quickInputField, quickImageTagButton, snapBtn, expandBtn])
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = 10
        effect.addSubview(stack)

        NSLayoutConstraint.activate([
            iconView.widthAnchor.constraint(equalToConstant: 24),
            snapBtn.widthAnchor.constraint(equalToConstant: 28),
            expandBtn.widthAnchor.constraint(equalToConstant: 26),
            stack.leadingAnchor.constraint(equalTo: effect.leadingAnchor, constant: 16),
            stack.trailingAnchor.constraint(equalTo: effect.trailingAnchor, constant: -14),
            stack.centerYAnchor.constraint(equalTo: effect.centerYAnchor),
        ])

        quickPanel.contentView = effect
    }

    func windowDidResignKey(_ notification: Notification) {
        if let w = notification.object as? NSWindow, w === quickPanel, !isCapturingScreen {
            hideQuickBar()
        }
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        guard control === quickInputField else { return false }
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            let silent = NSEvent.modifierFlags.contains(.shift)
            submitQuickBarInput(silentBackground: silent)
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            hideQuickBar()
            return true
        }
        return false
    }

    @objc private func toggleQuickBar() {
        if quickPanel.isVisible && quickPanel.isKeyWindow {
            hideQuickBar()
        } else {
            showQuickBar()
        }
    }

    @objc private func showQuickBar() {
        let mouseLoc = NSEvent.mouseLocation
        let activeScreen = NSScreen.screens.first(where: { NSMouseInRect(mouseLoc, $0.frame, false) }) ?? NSScreen.main
        let vf = activeScreen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 820)
        let x = vf.midX - 310
        let y = vf.minY + vf.height * 0.68
        quickPanel.setFrame(NSRect(x: x, y: y, width: 620, height: 60), display: true)
        quickPanel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        quickPanel.makeFirstResponder(quickInputField)
    }

    private func hideQuickBar() {
        quickPanel?.orderOut(nil)
    }

    @objc private func clearPendingQuickShot() {
        pendingQuickShotBase64 = nil
        quickImageTagButton.isHidden = true
    }

    @objc private func expandQuickBarToMain() {
        let draft = quickInputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        hideQuickBar()
        showMainWindow()
        if !draft.isEmpty {
            let esc = draft.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
            quickInputField.stringValue = ""
            webView.evaluateJavaScript(
                "(() => { const el = document.getElementById('chatInput'); if (el) { el.value = '\(esc)'; el.focus(); } })()",
                completionHandler: nil
            )
        }
    }

    @objc private func captureScreenAndAsk() {
        isCapturingScreen = true
        hideQuickBar()
        let tmpFile = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("pa-snap-\(UUID().uuidString).png")
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            proc.arguments = ["-i", "-x", tmpFile.path]
            try? proc.run()
            proc.waitUntilExit()
            let data = try? Data(contentsOf: tmpFile)
            try? FileManager.default.removeItem(at: tmpFile)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isCapturingScreen = false
                if let imgData = data, !imgData.isEmpty {
                    self.pendingQuickShotBase64 = imgData.base64EncodedString()
                    self.quickImageTagButton.isHidden = false
                }
                self.showQuickBar()
            }
        }
    }

    private func submitQuickBarInput(silentBackground: Bool) {
        let rawText = quickInputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        let shotBase64 = pendingQuickShotBase64
        if rawText.isEmpty && shotBase64 == nil {
            hideQuickBar()
            return
        }
        let finalPrompt = rawText.isEmpty ? "请识别并分析这张屏幕截图" : rawText
        quickInputField.stringValue = ""
        clearPendingQuickShot()
        hideQuickBar()

        guard let ingestURL = URL(string: "http://127.0.0.1:\(serverPort)/ingest") else { return }
        var req = URLRequest(url: ingestURL)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let env = readPocketEnv()
        if let tok = env["POCKETAGENT_TOKEN"], !tok.isEmpty {
            req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization")
        }

        var payload: [String: Any] = [
            "text": finalPrompt,
            "thread": "default"
        ]
        if let b64 = shotBase64 {
            payload["images"] = [["base64": b64, "mediaType": "image/png"]]
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if silentBackground {
                    self.postNativeNotification(title: "⚡️ 已转入后台执行", body: finalPrompt)
                } else {
                    self.showMainWindow()
                    self.webView.evaluateJavaScript(
                        "window.PocketApp && window.PocketApp.selectThread('default');",
                        completionHandler: nil
                    )
                }
            }
        }.resume()
    }

    // MARK: - Launch at Login (~/Library/LaunchAgents)

    private func isLaunchAtLoginEnabled() -> Bool {
        FileManager.default.fileExists(atPath: launchAgentURL.path)
    }

    @objc private func toggleLaunchAtLogin() {
        if isLaunchAtLoginEnabled() {
            try? FileManager.default.removeItem(at: launchAgentURL)
            launchAtLoginItem.state = .off
            postNativeNotification(title: "已关闭开机自动启动", body: "下次开机将不再自动运行 PocketAgent")
            return
        }

        let execPath = Bundle.main.executablePath ?? "/Applications/PocketAgent.app/Contents/MacOS/PocketAgent"
        let plistContent = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
            <key>Label</key>
            <string>\(launchAgentLabel)</string>
            <key>ProgramArguments</key>
            <array>
                <string>\(execPath)</string>
                <string>--hidden</string>
            </array>
            <key>RunAtLoad</key>
            <true/>
            <key>KeepAlive</key>
            <false/>
            <key>ProcessType</key>
            <string>Interactive</string>
        </dict>
        </plist>
        """

        do {
            try FileManager.default.createDirectory(
                at: launchAgentURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try plistContent.write(to: launchAgentURL, atomically: true, encoding: .utf8)
            launchAtLoginItem.state = .on
            postNativeNotification(title: "✓ 已开启开机自动启动", body: "每次登录 Mac 时将静默驻留菜单栏并自动拉起助理服务")
        } catch {
            let alert = NSAlert()
            alert.messageText = "写入开机启动项失败"
            alert.informativeText = error.localizedDescription
            alert.runModal()
        }
    }

    private func showBootSplash(_ message: String) {
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;
        font-family:-apple-system,sans-serif;background:#0b1120;color:#e2e8f0;gap:12px}
        .spin{width:28px;height:28px;border:3px solid rgba(45,212,191,.25);border-top-color:#2dd4bf;border-radius:50%;animation:s .8s linear infinite}
        @keyframes s{to{transform:rotate(360deg)}}
        .msg{font-size:14px;color:#94a3b8;max-width:480px;text-align:center;line-height:1.6}
        </style></head><body><div class="spin"></div><div class="msg">\(message)</div></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // 支持页面内 <input type="file"> 弹出 macOS 原生文件选择器上传图片
    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "PocketAgent"
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "PocketAgent"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { resp in
            completionHandler(resp == .alertFirstButtonReturn)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = prompt
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { resp in
            completionHandler(resp == .alertFirstButtonReturn ? input.stringValue : nil)
        }
    }

    @available(macOS 12.0, *)
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.grant)
    }

    // MARK: - Notifications & JS Bridge

    private func setupNotifications() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "pocketNative",
              let dict = message.body as? [String: Any],
              let type = dict["type"] as? String else { return }

        if type == "notify" {
            let title = (dict["title"] as? String) ?? "PocketAgent"
            let body = (dict["body"] as? String) ?? ""
            if !window.isKeyWindow || !NSApp.isActive {
                postNativeNotification(title: title, body: body)
            }
        } else if type == "pickDirectory" {
            let panel = NSOpenPanel()
            panel.canChooseFiles = false
            panel.canChooseDirectories = true
            panel.allowsMultipleSelection = false
            panel.canCreateDirectories = true
            panel.message = "选择要挂载到 PocketAgent 的本地知识库文件夹"
            panel.prompt = "选择此文件夹"
            panel.beginSheetModal(for: window) { [weak self] resp in
                guard resp == .OK, let url = panel.url else { return }
                let escaped = url.path
                    .replacingOccurrences(of: "\\", with: "\\\\")
                    .replacingOccurrences(of: "'", with: "\\'")
                self?.webView.evaluateJavaScript(
                    "window.__onNativeDirPicked && window.__onNativeDirPicked('\(escaped)');",
                    completionHandler: nil
                )
            }
        }
    }

    private func postNativeNotification(title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        showMainWindow()
        completionHandler()
    }

    // MARK: - Daemon Lifecycle

    private func loadManifest() -> RuntimeManifest? {
        guard let url = Bundle.main.url(forResource: "runtime", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(RuntimeManifest.self, from: data)
    }

    private func resolveNodeExecutable(manifest: RuntimeManifest?) -> String? {
        let fm = FileManager.default
        var candidates: [String] = []
        if let p = manifest?.nodePath, !p.isEmpty { candidates.append(p) }
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node"
        ])

        let home = fm.homeDirectoryForCurrentUser.path
        let versionRoots = [
            "\(home)/Library/Application Support/fnm/node-versions",
            "\(home)/.local/share/fnm/node-versions",
            "\(home)/.nvm/versions/node",
            "\(home)/.volta/tools/image/node"
        ]
        for root in versionRoots {
            if let items = try? fm.contentsOfDirectory(atPath: root).sorted().reversed() {
                for item in items {
                    candidates.append("\(root)/\(item)/installation/bin/node")
                    candidates.append("\(root)/\(item)/bin/node")
                }
            }
        }

        for c in candidates where fm.isExecutableFile(atPath: c) {
            return c
        }
        return nil
    }

    private func resolveCliScript(manifest: RuntimeManifest?) -> String? {
        let fm = FileManager.default
        if let bundled = Bundle.main.resourceURL?.appendingPathComponent("backend/dist/cli.js").path,
           fm.fileExists(atPath: bundled) {
            return bundled
        }
        if let p = manifest?.cliPath, fm.fileExists(atPath: p) {
            return p
        }
        return nil
    }

    private func checkHealth(completion: @escaping (Bool) -> Void) {
        var req = URLRequest(url: serverURL.appendingPathComponent("health"))
        req.timeoutInterval = 1.2
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { completion(ok) }
        }.resume()
    }

    private func ensureDaemonAndLoadUI() {
        let manifest = loadManifest()
        if let p = manifest?.port, p > 0 { serverPort = p }

        checkHealth { [weak self] alreadyUp in
            guard let self = self else { return }
            if alreadyUp {
                self.loadUIFresh()
                return
            }
            self.startDaemon(manifest: manifest)
            self.pollUntilReady(attemptsLeft: 40)
        }
    }

    /// 每次从启动壳或手动刷新回到应用，都重新验证页面与资源，不复用可能仍属于旧前端的 WebKit 缓存。
    private func loadUIFresh() {
        let request = URLRequest(
            url: uiURL,
            cachePolicy: .reloadIgnoringLocalAndRemoteCacheData,
            timeoutInterval: 30
        )
        webView.load(request)
    }

    private func readPocketEnv() -> [String: String] {
        let envFile = pocketHome.appendingPathComponent(".env")
        guard let raw = try? String(contentsOf: envFile, encoding: .utf8) else { return [:] }
        var out: [String: String] = [:]
        for line in raw.components(separatedBy: .newlines) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty || trimmed.hasPrefix("#") { continue }
            if let idx = trimmed.firstIndex(of: "=") {
                let k = String(trimmed[..<idx]).trimmingCharacters(in: .whitespaces)
                let v = String(trimmed[trimmed.index(after: idx)...]).trimmingCharacters(in: .whitespaces)
                out[k] = v
            }
        }
        return out
    }

    private func upsertPocketEnv(_ updates: [String: String]) {
        try? FileManager.default.createDirectory(at: pocketHome, withIntermediateDirectories: true)
        let envFile = pocketHome.appendingPathComponent(".env")
        let raw = (try? String(contentsOf: envFile, encoding: .utf8)) ?? ""
        var lines = raw.components(separatedBy: .newlines).filter { line in
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.isEmpty { return false }
            for k in updates.keys where t.hasPrefix("\(k)=") { return false }
            return true
        }
        for (k, v) in updates {
            lines.append("\(k)=\(v)")
        }
        let content = lines.joined(separator: "\n") + "\n"
        try? content.write(to: envFile, atomically: true, encoding: .utf8)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: envFile.path)
    }

    private func localIPv4Addresses() -> [String] {
        var addrs: [String] = []
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return addrs }
        defer { freeifaddrs(first) }
        var ptr: UnsafeMutablePointer<ifaddrs>? = first
        while let cur = ptr {
            let flags = Int32(cur.pointee.ifa_flags)
            if (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0,
               let sa = cur.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) {
                var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
                    let ip = String(cString: host)
                    if !ip.hasPrefix("169.254.") && !addrs.contains(ip) {
                        addrs.append(ip)
                    }
                }
            }
            ptr = cur.pointee.ifa_next
        }
        return addrs
    }

    private func startDaemon(manifest: RuntimeManifest?) {
        guard let node = resolveNodeExecutable(manifest: manifest) else {
            showBootSplash("未找到 Node.js (>=20) 可执行文件。<br/>请确认本机已安装 Node.js 后点击菜单栏「重启后台内核」。")
            return
        }
        guard let cli = resolveCliScript(manifest: manifest) else {
            showBootSplash("未找到内置 PocketAgent 后端脚本（dist/cli.js）。")
            return
        }

        try? FileManager.default.createDirectory(at: pocketHome, withIntermediateDirectories: true)
        let logFile = pocketHome.appendingPathComponent("desktop-daemon.log")
        if !FileManager.default.fileExists(atPath: logFile.path) {
            FileManager.default.createFile(atPath: logFile.path, contents: nil)
        }
        daemonLogHandle = try? FileHandle(forWritingTo: logFile)
        daemonLogHandle?.seekToEndOfFile()

        let envFile = pocketHome.appendingPathComponent(".env").path
        let pocketEnv = readPocketEnv()
        let bindHost = pocketEnv["POCKETAGENT_HOST"] ?? "127.0.0.1"
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: node)
        proc.arguments = [
            "--disable-warning=ExperimentalWarning",
            "--env-file-if-exists=\(envFile)",
            cli,
            "serve",
            "--host", bindHost,
            "--port", String(serverPort)
        ]

        var env = ProcessInfo.processInfo.environment
        let extraPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = "\(URL(fileURLWithPath: node).deletingLastPathComponent().path):\(extraPath)"
        // 默认以 ~/.pocketagent 为启动目录（避开 ~/Downloads 等受 macOS TCC 弹窗阻塞的目录）
        if let ws = manifest?.workspacePath, FileManager.default.fileExists(atPath: ws) {
            proc.currentDirectoryURL = URL(fileURLWithPath: ws)
        } else {
            proc.currentDirectoryURL = pocketHome
        }
        proc.environment = env

        if let handle = daemonLogHandle {
            proc.standardOutput = handle
            proc.standardError = handle
        }

        do {
            try proc.run()
            daemonProcess = proc
        } catch {
            showBootSplash("启动本地服务失败：\(error.localizedDescription)")
        }
    }

    private func pollUntilReady(attemptsLeft: Int) {
        guard attemptsLeft > 0 else {
            showBootSplash("等待本地服务就绪超时，请查看 ~/.pocketagent/desktop-daemon.log")
            return
        }
        checkHealth { [weak self] ok in
            guard let self = self else { return }
            if ok {
                self.loadUIFresh()
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                    self.pollUntilReady(attemptsLeft: attemptsLeft - 1)
                }
            }
        }
    }

    private func stopDaemon() {
        if let proc = daemonProcess, proc.isRunning {
            proc.terminate()
            proc.waitUntilExit()
        }
        daemonProcess = nil
        try? daemonLogHandle?.close()
        daemonLogHandle = nil
    }

    // MARK: - Actions

    @objc private func toggleMainWindow() {
        if window.isVisible && window.isKeyWindow && NSApp.isActive {
            window.orderOut(nil)
        } else {
            showMainWindow()
        }
    }

    @objc private func showMainWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func hideWindowAction() {
        window.orderOut(nil)
    }

    @objc private func reloadWebView() {
        loadUIFresh()
    }

    @objc private func openMorningBriefing() {
        showMainWindow()
        webView.evaluateJavaScript("window.PocketApp && (window.PocketApp.switchView('butler'), window.PocketApp.loadBriefing('morning'));", completionHandler: nil)
    }

    @objc private func openButlerView() {
        showMainWindow()
        webView.evaluateJavaScript("window.PocketApp && window.PocketApp.switchView('butler');", completionHandler: nil)
    }

    @objc private func openPersonaView() {
        showMainWindow()
        webView.evaluateJavaScript("window.PocketApp && window.PocketApp.switchView('persona');", completionHandler: nil)
    }

    @objc private func openPocketHome() {
        try? FileManager.default.createDirectory(at: pocketHome, withIntermediateDirectories: true)
        NSWorkspace.shared.open(pocketHome)
    }

    @objc private func openInBrowser() {
        NSWorkspace.shared.open(uiURL)
    }

    @objc private func enableLanForPhone() {
        let env = readPocketEnv()
        let existingToken = env["POCKETAGENT_TOKEN"] ?? ""
        let token = existingToken.isEmpty
            ? "pa_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased()
            : existingToken
        let wasLan = (env["POCKETAGENT_HOST"] == "0.0.0.0") && !existingToken.isEmpty
        upsertPocketEnv([
            "POCKETAGENT_HOST": "0.0.0.0",
            "POCKETAGENT_TOKEN": token
        ])
        if !wasLan {
            restartDaemon()
        }

        let ips = localIPv4Addresses()
        let urlList = ips.isEmpty
            ? "http://<本机局域网IP>:\(serverPort)"
            : ips.map { "http://\($0):\(serverPort)" }.joined(separator: "\n")

        let alert = NSAlert()
        alert.messageText = "Android 手机端连接信息（已开启局域网监听）"
        alert.informativeText = """
        在手机 PocketAgent App 中填入以下任一可达地址与口令：

        服务器地址：
        \(urlList)

        访问口令（Bearer Token）：
        \(token)
        """
        alert.addButton(withTitle: "复制地址与口令")
        alert.addButton(withTitle: "好的")
        let resp = alert.runModal()
        if resp == .alertFirstButtonReturn {
            let firstUrl = ips.first.map { "http://\($0):\(serverPort)" } ?? "http://127.0.0.1:\(serverPort)"
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString("地址：\(firstUrl)\n口令：\(token)", forType: .string)
        }
    }

    @objc private func restartDaemon() {
        stopDaemon()
        showBootSplash("正在重启本地常驻内核…")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            self?.ensureDaemonAndLoadUI()
        }
    }

    @objc private func quitApp() {
        isQuitting = true
        stopDaemon()
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
