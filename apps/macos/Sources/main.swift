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
    static var onTrigger: (() -> Void)?
    private var hotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?

    func registerOptionSpace() {
        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let status = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, _ -> OSStatus in
                DispatchQueue.main.async {
                    HotKeyBridge.onTrigger?()
                }
                return noErr
            },
            1,
            &eventType,
            nil,
            &eventHandlerRef
        )
        guard status == noErr else { return }

        let hotKeyID = EventHotKeyID(signature: OSType(0x504B4147), id: 1) // 'PKAG'
        RegisterEventHotKey(
            UInt32(kVK_Space),
            UInt32(optionKey),
            hotKeyID,
            GetApplicationEventTarget(),
            0,
            &hotKeyRef
        )
    }

    deinit {
        if let ref = hotKeyRef { UnregisterEventHotKey(ref) }
        if let handler = eventHandlerRef { RemoveEventHandler(handler) }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusItem: NSStatusItem!
    private var daemonProcess: Process?
    private var daemonLogHandle: FileHandle?
    private let hotKey = HotKeyBridge()
    private var serverPort: Int = 4318
    private var isQuitting = false

    private var pocketHome: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".pocketagent")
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
        NSApp.setActivationPolicy(.regular)
        setupMainMenu()
        setupStatusBar()
        setupMainWindow()
        setupNotifications()

        HotKeyBridge.onTrigger = { [weak self] in
            self?.toggleMainWindow()
        }
        hotKey.registerOptionSpace()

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
        menu.addItem(withTitle: "打开主窗口 (⌥Space)", action: #selector(showMainWindow), keyEquivalent: "")
        menu.addItem(withTitle: "生成今日早间简报", action: #selector(openMorningBriefing), keyEquivalent: "")
        menu.addItem(withTitle: "查看待办与管家", action: #selector(openButlerView), keyEquivalent: "")
        menu.addItem(withTitle: "查看我的画像与记忆", action: #selector(openPersonaView), keyEquivalent: "")
        menu.addItem(.separator())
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

    private func setupMainWindow() {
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
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        showBootSplash("正在连接本地常驻助理内核…")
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
                self.webView.load(URLRequest(url: self.uiURL))
                return
            }
            self.startDaemon(manifest: manifest)
            self.pollUntilReady(attemptsLeft: 40)
        }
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
                self.webView.load(URLRequest(url: self.uiURL))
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
        webView.reload()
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
