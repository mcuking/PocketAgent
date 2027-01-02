// PocketAgent iOS 薄壳 —— UIKit + WKWebView 单文件实现（不依赖 CocoaPods / SwiftPM）
//
// 与 macOS（AppKit）/ Android（WebView）薄壳同一思路：
//   真实执行（模型调用、工具、文件、并发任务池）全部在运行 `pnpm serve` 的本机或服务端；
//   本壳只负责：连接配置（含剪贴板智能粘贴）、全屏加载远端 Web UI、主文档 401 回配置页、
//   网络错误覆盖层重试，以及把页面内的 pocketNative.notify 桥接成系统通知。
//
// 配置持久化键（UserDefaults）：
//   PocketAgent.serverURL —— 服务器根地址（scheme://host[:port]，不带路径与查询串）
//   PocketAgent.token     —— 访问口令（Bearer Token，可空）

import Foundation
import UIKit
import UserNotifications
import WebKit

// MARK: - 动态配色（深色 / 浅色自适应）

/// 壳层配色：深色延续 macOS / Android 端的藏青观感，浅色跟随系统语义色。
/// 填充类颜色全部走 UIColor(dynamicProvider:) 随外观自动切换；
/// 仅 CALayer.borderColor 这类不感知外观的属性需要在 trait 变化时手动刷新。
private enum ShellPalette {
    /// 深色与浅色共用的主题色（对齐两端 #2DD4BF）
    static let accent = UIColor(red: 0x2D / 255.0, green: 0xD4 / 255.0, blue: 0xBF / 255.0, alpha: 1.0)
    /// 主题色按钮上的文字色（深青 #082F2C）
    static let accentText = UIColor(red: 0x08 / 255.0, green: 0x2F / 255.0, blue: 0x2C / 255.0, alpha: 1.0)
    /// 错误提示色（琥珀 #F59E0B）
    static let errorText = UIColor(red: 0xF5 / 255.0, green: 0x9E / 255.0, blue: 0x0B / 255.0, alpha: 1.0)

    private static func adaptive(_ dark: UIColor, _ light: UIColor) -> UIColor {
        UIColor(dynamicProvider: { traits in
            traits.userInterfaceStyle == .dark ? dark : light
        })
    }

    /// 画布底色：深色 #0B1120 / 浅色系统底色
    static let canvas = adaptive(
        UIColor(red: 0x0B / 255.0, green: 0x11 / 255.0, blue: 0x20 / 255.0, alpha: 1.0),
        .systemBackground
    )
    /// 卡片底色：深色 #111827 / 浅色系统分组底色
    static let card = adaptive(
        UIColor(red: 0x11 / 255.0, green: 0x18 / 255.0, blue: 0x27 / 255.0, alpha: 1.0),
        .secondarySystemBackground
    )
    /// 主文字：深色 #F8FAFC / 浅色 label
    static let primaryText = adaptive(
        UIColor(red: 0xF8 / 255.0, green: 0xFA / 255.0, blue: 0xFC / 255.0, alpha: 1.0),
        .label
    )
    /// 次级提示文字：深色 #94A3B8 / 浅色 secondaryLabel
    static let hintText = adaptive(
        UIColor(red: 0x94 / 255.0, green: 0xA3 / 255.0, blue: 0xB8 / 255.0, alpha: 1.0),
        .secondaryLabel
    )
    /// 输入框底色：深色 #1E293B / 浅色 #F1F5F9
    static let inputBg = adaptive(
        UIColor(red: 0x1E / 255.0, green: 0x29 / 255.0, blue: 0x3B / 255.0, alpha: 1.0),
        UIColor(red: 0xF1 / 255.0, green: 0xF5 / 255.0, blue: 0xF9 / 255.0, alpha: 1.0)
    )
    /// 卡片描边：深色 #263349 / 浅色系统分隔色
    static let cardBorder = adaptive(
        UIColor(red: 0x26 / 255.0, green: 0x33 / 255.0, blue: 0x49 / 255.0, alpha: 1.0),
        .separator
    )
    /// 输入框描边：深色 #334155 / 浅色 #CBD5E1
    static let inputBorder = adaptive(
        UIColor(red: 0x33 / 255.0, green: 0x41 / 255.0, blue: 0x55 / 255.0, alpha: 1.0),
        UIColor(red: 0xCB / 255.0, green: 0xD5 / 255.0, blue: 0xE1 / 255.0, alpha: 1.0)
    )
    /// 占位符：深色 #64748B / 浅色系统占位色
    static let placeholder = adaptive(
        UIColor(red: 0x64 / 255.0, green: 0x74 / 255.0, blue: 0x8B / 255.0, alpha: 1.0),
        .placeholderText
    )
}

// MARK: - 壳层主控制器（配置页 / WebView / 错误覆盖层三态切换）

final class ShellViewController: UIViewController {

    /// UserDefaults 持久化键（任务约定，勿改）
    private enum PrefKey {
        static let serverURL = "PocketAgent.serverURL"
        static let token = "PocketAgent.token"
    }

    // MARK: 视图引用

    private var webView: WKWebView!
    private var settingsButton: UIButton!
    private var setupView: UIView!
    private var setupScrollView: UIScrollView!
    private var statusHint: UILabel!
    private var urlInput: UITextField!
    private var tokenInput: UITextField!
    private var connectButton: UIButton!
    private var returnButton: UIButton!
    private var errorOverlay: UIView!
    private var errorLabel: UILabel!

    /// 需要随外观手动刷新 borderColor 的图层（CALayer 不感知 trait 变化）
    private var dynamicBorderLayers: [(layer: CALayer, resolve: (UITraitCollection) -> UIColor)] = []

    // MARK: 连接状态

    private var hasConnectedOnce = false
    private var pageReady = false
    private var authRejected = false
    /// 当前生效的连接配置（错误覆盖层「重试」与冷启动自动重连使用）
    private var activeBase: String?
    private var activeToken = ""
    /// 每次连接尝试递增的代号：过期的异步回调不得改动新连接的状态（与 Android 端一致）
    private var connectGeneration = 0

    // MARK: - 生命周期

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = ShellPalette.canvas

        buildWebView()
        buildSettingsButton()
        buildSetupView()
        buildErrorOverlay()

        // 键盘弹起时抬升配置页滚动区，避免输入框被遮挡
        NotificationCenter.default.addObserver(
            self, selector: #selector(keyboardWillShow(_:)),
            name: UIResponder.keyboardWillShowNotification, object: nil
        )
        NotificationCenter.default.addObserver(
            self, selector: #selector(keyboardWillHide(_:)),
            name: UIResponder.keyboardWillHideNotification, object: nil
        )

        UNUserNotificationCenter.current().delegate = self

        // 启动即恢复上次配置：已有地址直接自动重连，否则进入配置页
        let defaults = UserDefaults.standard
        let savedURL = defaults.string(forKey: PrefKey.serverURL) ?? ""
        let savedToken = defaults.string(forKey: PrefKey.token) ?? ""
        urlInput.text = savedURL
        tokenInput.text = savedToken
        if !savedURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            attemptConnect(savedURL, token: savedToken)
        } else {
            showSetup(
                message: "请填入 Mac 端『⚡ 模型与连接』显示的公网 https 地址（或局域网地址）与口令",
                isError: false
            )
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        traitCollection.userInterfaceStyle == .dark ? .lightContent : .darkContent
    }

    override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
        super.traitCollectionDidChange(previousTraitCollection)
        guard traitCollection.userInterfaceStyle != previousTraitCollection?.userInterfaceStyle else { return }
        setNeedsStatusBarAppearanceUpdate()
        // CALayer.borderColor 不随外观自动刷新，手动按当前 trait 重新取色
        for item in dynamicBorderLayers {
            item.layer.borderColor = item.resolve(traitCollection).cgColor
        }
    }

    // MARK: - 视图搭建

    private func buildWebView() {
        let contentController = WKUserContentController()
        contentController.add(self, name: "pocketNative")

        let config = WKWebViewConfiguration()
        config.userContentController = contentController

        #if targetEnvironment(simulator)
        // 仅模拟器：部分 iOS 模拟器运行时把 PingFang 中文字体做成按需下载资产且未下发，
        // 导致 WebKit 的 -apple-system 中文回退退化为缺字方块（详见 apps/ios/README.md）。
        // 真机 PingFang 系统内置不受影响；这里把 "PingFang SC" 提到字体栈最前，
        // 让缺失资产修复（或已内置 PingFang 的健康模拟器）下均可正常渲染中文。
        let cjkCss = """
            (function() {
              var style = document.createElement('style');
              style.textContent = 'body, body * { font-family: "PingFang SC", "Hiragino Sans GB", -apple-system, BlinkMacSystemFont, "Apple Color Emoji", system-ui, sans-serif !important; }';
              (document.head || document.documentElement).appendChild(style);
            })();
            """
        let cjkScript = WKUserScript(source: cjkCss, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        contentController.addUserScript(cjkScript)
        #endif

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear

        // 约束在 safeArea 内：状态栏 / Home 指示条区域由底色填充，不遮挡页面内容
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
        ])
        webView.isHidden = true
    }

    /// 连接成功后的浮动设置入口（对齐 Android 端 ⚙ 胶囊的用途：随时切换服务器地址/口令）
    private func buildSettingsButton() {
        settingsButton = UIButton(type: .system)
        settingsButton.setTitle("⚙", for: .normal)
        settingsButton.titleLabel?.font = .systemFont(ofSize: 20)
        settingsButton.tintColor = ShellPalette.hintText
        settingsButton.backgroundColor = ShellPalette.card.withAlphaComponent(0.72)
        settingsButton.layer.cornerRadius = 22
        settingsButton.layer.masksToBounds = true
        settingsButton.addTarget(self, action: #selector(settingsTapped), for: .touchUpInside)
        settingsButton.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(settingsButton)
        NSLayoutConstraint.activate([
            settingsButton.widthAnchor.constraint(equalToConstant: 44),
            settingsButton.heightAnchor.constraint(equalToConstant: 44),
            settingsButton.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -14),
            settingsButton.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -14),
        ])
        settingsButton.isHidden = true
    }

    /// 全屏原生配置页（不透明，完全覆盖 WebView；与 Android 的 setupOverlay 同职责）
    private func buildSetupView() {
        setupView = UIView()
        setupView.backgroundColor = ShellPalette.canvas
        setupView.translatesAutoresizingMaskIntoConstraints = false

        setupScrollView = UIScrollView()
        setupScrollView.alwaysBounceVertical = true
        setupScrollView.keyboardDismissMode = .interactive
        setupScrollView.translatesAutoresizingMaskIntoConstraints = false
        setupView.addSubview(setupScrollView)
        view.addSubview(setupView)
        NSLayoutConstraint.activate([
            setupView.topAnchor.constraint(equalTo: view.topAnchor),
            setupView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            setupView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            setupView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            setupScrollView.topAnchor.constraint(equalTo: setupView.safeAreaLayoutGuide.topAnchor),
            setupScrollView.leadingAnchor.constraint(equalTo: setupView.leadingAnchor),
            setupScrollView.trailingAnchor.constraint(equalTo: setupView.trailingAnchor),
            setupScrollView.bottomAnchor.constraint(equalTo: setupView.bottomAnchor),
        ])

        // 内容容器：宽度跟随滚动区，高度由内容决定
        let content = UIView()
        content.translatesAutoresizingMaskIntoConstraints = false
        setupScrollView.addSubview(content)
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: setupScrollView.contentLayoutGuide.topAnchor),
            content.leadingAnchor.constraint(equalTo: setupScrollView.contentLayoutGuide.leadingAnchor),
            content.trailingAnchor.constraint(equalTo: setupScrollView.contentLayoutGuide.trailingAnchor),
            content.bottomAnchor.constraint(equalTo: setupScrollView.contentLayoutGuide.bottomAnchor),
            content.widthAnchor.constraint(equalTo: setupScrollView.frameLayoutGuide.widthAnchor),
        ])

        // 卡片容器（对齐 Android 端卡片观感：圆角 + 描边）
        let card = UIView()
        card.backgroundColor = ShellPalette.card
        card.layer.cornerRadius = 18
        card.layer.borderWidth = 1
        card.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(card)
        NSLayoutConstraint.activate([
            card.topAnchor.constraint(equalTo: content.topAnchor, constant: 28),
            card.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 22),
            card.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -22),
            card.bottomAnchor.constraint(lessThanOrEqualTo: content.bottomAnchor, constant: -28),
        ])
        registerDynamicBorder(card.layer) { ShellPalette.cardBorder.resolvedColor(with: $0) }

        let title = UILabel()
        title.text = "连接你的 PocketAgent"
        title.textColor = ShellPalette.primaryText
        title.font = .systemFont(ofSize: 19, weight: .bold)

        statusHint = UILabel()
        statusHint.textColor = ShellPalette.hintText
        statusHint.font = .systemFont(ofSize: 13)
        statusHint.numberOfLines = 0

        // 一键从剪贴板智能粘贴（支持 ?token= 链接 / 裸 JSON / key=value / 多行中文标签文本）
        let pasteButton = UIButton(type: .system)
        pasteButton.setTitle("📋 从剪贴板智能粘贴地址与口令", for: .normal)
        pasteButton.setTitleColor(ShellPalette.accent, for: .normal)
        pasteButton.titleLabel?.font = .systemFont(ofSize: 13)
        pasteButton.backgroundColor = ShellPalette.accent.withAlphaComponent(0.10)
        pasteButton.layer.cornerRadius = 10
        pasteButton.layer.borderWidth = 1
        pasteButton.layer.borderColor = ShellPalette.accent.cgColor // 主题色两种外观一致，无需刷新
        pasteButton.heightAnchor.constraint(equalToConstant: 42).isActive = true
        pasteButton.addTarget(self, action: #selector(smartPasteFromClipboard), for: .touchUpInside)

        let urlLabel = makeFormLabel("服务地址（推荐填 https://...trycloudflare.com 穿透地址）")
        urlInput = makeFormInput(placeholder: "https://xxxx.trycloudflare.com")
        urlInput.keyboardType = .URL
        urlInput.returnKeyType = .next

        let tokenLabel = makeFormLabel("访问口令（Bearer Token）")
        tokenInput = makeFormInput(placeholder: "pa_...")
        tokenInput.keyboardType = .asciiCapable
        tokenInput.returnKeyType = .go

        connectButton = UIButton(type: .system)
        connectButton.setTitle("保存并连接", for: .normal)
        connectButton.setTitleColor(ShellPalette.accentText, for: .normal)
        connectButton.titleLabel?.font = .systemFont(ofSize: 15, weight: .bold)
        connectButton.backgroundColor = ShellPalette.accent
        connectButton.layer.cornerRadius = 12
        connectButton.heightAnchor.constraint(equalToConstant: 46).isActive = true
        connectButton.addTarget(self, action: #selector(connectTapped), for: .touchUpInside)

        returnButton = UIButton(type: .system)
        returnButton.setTitle("返回当前页面", for: .normal)
        returnButton.setTitleColor(ShellPalette.hintText, for: .normal)
        returnButton.titleLabel?.font = .systemFont(ofSize: 13)
        returnButton.heightAnchor.constraint(equalToConstant: 40).isActive = true
        returnButton.addTarget(self, action: #selector(returnTapped), for: .touchUpInside)
        returnButton.isHidden = true

        let stack = UIStackView(arrangedSubviews: [
            title, statusHint, pasteButton,
            urlLabel, urlInput,
            tokenLabel, tokenInput,
            connectButton, returnButton,
        ])
        stack.axis = .vertical
        stack.spacing = 10
        stack.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 24),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 22),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -22),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -22),
        ])
        // 微调各区间距（节奏对齐 Android 端配置面板）
        stack.setCustomSpacing(8, after: title)
        stack.setCustomSpacing(16, after: statusHint)
        stack.setCustomSpacing(18, after: pasteButton)
        stack.setCustomSpacing(6, after: urlLabel)
        stack.setCustomSpacing(14, after: urlInput)
        stack.setCustomSpacing(6, after: tokenLabel)
        stack.setCustomSpacing(20, after: tokenInput)
        stack.setCustomSpacing(8, after: connectButton)
    }

    /// 原生错误覆盖层：网络错误 / 超时时盖住全部内容，提供「重试」与「修改地址」
    private func buildErrorOverlay() {
        errorOverlay = UIView()
        errorOverlay.backgroundColor = ShellPalette.canvas
        errorOverlay.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(errorOverlay)
        NSLayoutConstraint.activate([
            errorOverlay.topAnchor.constraint(equalTo: view.topAnchor),
            errorOverlay.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            errorOverlay.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            errorOverlay.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        let icon = UILabel()
        icon.text = "📡"
        icon.font = .systemFont(ofSize: 44)
        icon.textAlignment = .center

        let errorTitle = UILabel()
        errorTitle.text = "连接中断"
        errorTitle.textColor = ShellPalette.primaryText
        errorTitle.font = .systemFont(ofSize: 18, weight: .semibold)
        errorTitle.textAlignment = .center

        errorLabel = UILabel()
        errorLabel.textColor = ShellPalette.hintText
        errorLabel.font = .systemFont(ofSize: 13)
        errorLabel.numberOfLines = 0
        errorLabel.textAlignment = .center

        let retryButton = UIButton(type: .system)
        retryButton.setTitle("重试连接", for: .normal)
        retryButton.setTitleColor(ShellPalette.accentText, for: .normal)
        retryButton.titleLabel?.font = .systemFont(ofSize: 15, weight: .bold)
        retryButton.backgroundColor = ShellPalette.accent
        retryButton.layer.cornerRadius = 12
        retryButton.heightAnchor.constraint(equalToConstant: 46).isActive = true
        retryButton.addTarget(self, action: #selector(retryTapped), for: .touchUpInside)

        let changeButton = UIButton(type: .system)
        changeButton.setTitle("修改服务地址", for: .normal)
        changeButton.setTitleColor(ShellPalette.accent, for: .normal)
        changeButton.titleLabel?.font = .systemFont(ofSize: 14)
        changeButton.heightAnchor.constraint(equalToConstant: 40).isActive = true
        changeButton.addTarget(self, action: #selector(changeAddressTapped), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [icon, errorTitle, errorLabel, retryButton, changeButton])
        stack.axis = .vertical
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        errorOverlay.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: errorOverlay.safeAreaLayoutGuide.centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: errorOverlay.leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: errorOverlay.trailingAnchor, constant: -32),
        ])
        errorOverlay.isHidden = true
    }

    private func makeFormLabel(_ text: String) -> UILabel {
        let label = UILabel()
        label.text = text
        label.textColor = ShellPalette.hintText
        label.font = .systemFont(ofSize: 12.5)
        return label
    }

    private func makeFormInput(placeholder: String) -> UITextField {
        let field = UITextField()
        field.attributedPlaceholder = NSAttributedString(
            string: placeholder,
            attributes: [.foregroundColor: ShellPalette.placeholder]
        )
        field.textColor = ShellPalette.primaryText
        field.font = .systemFont(ofSize: 14)
        field.backgroundColor = ShellPalette.inputBg
        field.layer.cornerRadius = 10
        field.layer.borderWidth = 1
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.spellCheckingType = .no
        field.clearButtonMode = .whileEditing
        // 左侧留出 12pt 内边距（对齐 Android 端输入框观感）
        field.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 12, height: 1))
        field.leftViewMode = .always
        field.delegate = self
        field.translatesAutoresizingMaskIntoConstraints = false
        field.heightAnchor.constraint(equalToConstant: 44).isActive = true
        registerDynamicBorder(field.layer) { ShellPalette.inputBorder.resolvedColor(with: $0) }
        return field
    }

    private func registerDynamicBorder(_ layer: CALayer, resolve: @escaping (UITraitCollection) -> UIColor) {
        dynamicBorderLayers.append((layer, resolve))
        layer.borderColor = resolve(traitCollection).cgColor
    }

    // MARK: - 界面三态切换

    private func showSetup(message: String, isError: Bool) {
        setupView.isHidden = false
        errorOverlay.isHidden = true
        webView.isHidden = true
        statusHint.text = message
        statusHint.textColor = isError ? ShellPalette.errorText : ShellPalette.hintText
        connectButton.isEnabled = true
        connectButton.setTitle("保存并连接", for: .normal)
        returnButton.isHidden = !hasConnectedOnce
        updateSettingsButtonVisibility()
    }

    private func showErrorOverlay(_ message: String) {
        errorLabel.text = message
        errorOverlay.isHidden = false
        setupView.isHidden = true
        connectButton.isEnabled = true
        connectButton.setTitle("保存并连接", for: .normal)
        updateSettingsButtonVisibility()
    }

    private func updateSettingsButtonVisibility() {
        settingsButton.isHidden = !(hasConnectedOnce && setupView.isHidden && errorOverlay.isHidden)
    }

    // MARK: - 连接流程

    @objc private func connectTapped() {
        view.endEditing(true)
        parseCombinedInputIfNeeded()
        attemptConnect(urlInput.text ?? "", token: tokenInput.text ?? "")
    }

    @objc private func returnTapped() {
        guard hasConnectedOnce else { return }
        setupView.isHidden = true
        webView.isHidden = false
        updateSettingsButtonVisibility()
    }

    @objc private func retryTapped() {
        guard let base = activeBase else {
            showSetup(message: "请先填写服务地址与口令", isError: false)
            return
        }
        attemptConnect(base, token: activeToken)
    }

    @objc private func changeAddressTapped() {
        showSetup(message: "请修改服务地址或口令后重新连接", isError: false)
    }

    @objc private func settingsTapped() {
        showSetup(message: "修改连接配置后点「保存并连接」，或「返回当前页面」继续", isError: false)
    }

    private func attemptConnect(_ rawURL: String, token rawToken: String) {
        let base = normalizeServerURL(rawURL)
        var token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        // 兼容把整段「口令：xxx」粘进口令框的场景
        for prefix in ["口令：", "口令:", "口令 "] where token.hasPrefix(prefix) {
            token = String(token.dropFirst(prefix.count))
        }

        guard !base.isEmpty else {
            showSetup(message: "请先填写服务地址（如 https://xxxx.trycloudflare.com）", isError: true)
            return
        }

        connectGeneration += 1
        let generation = connectGeneration
        activeBase = base
        activeToken = token
        authRejected = false
        pageReady = false

        urlInput.text = base
        tokenInput.text = token
        // 配置持久化：下次冷启动自动重连
        let defaults = UserDefaults.standard
        defaults.set(base, forKey: PrefKey.serverURL)
        defaults.set(token, forKey: PrefKey.token)

        // 连接中的按钮态（与 Android 端「正在连接校验…」一致）
        setupView.isHidden = false
        errorOverlay.isHidden = true
        webView.isHidden = true
        connectButton.isEnabled = false
        connectButton.setTitle("正在连接校验…", for: .normal)
        statusHint.textColor = ShellPalette.accent
        statusHint.text = "正在连接 \(base) …"
        returnButton.isHidden = !hasConnectedOnce
        updateSettingsButtonVisibility()

        probeConnection(base: base, token: token, generation: generation)
    }

    /// 先用 GET /connection 校验口令与可达性（与服务端约定一致：401 表示口令错误）
    private func probeConnection(base: String, token: String, generation: Int) {
        guard let checkURL = URL(string: base + "/connection") else {
            showSetup(message: "服务地址格式无法识别，请检查后重试", isError: true)
            return
        }
        var request = URLRequest(url: checkURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 7)
        if !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        URLSession.shared.dataTask(with: request) { [weak self] _, response, error in
            DispatchQueue.main.async {
                guard let self = self, generation == self.connectGeneration else { return }
                if let http = response as? HTTPURLResponse {
                    if http.statusCode == 401 {
                        // 口令错误：回到配置页提示核对，与 Android 端一致
                        self.authRejected = true
                        self.showSetup(message: "❌ 已连上服务器，但访问口令（Token）不匹配，请核对口令", isError: true)
                        return
                    }
                    if (200..<400).contains(http.statusCode) {
                        self.beginRealLoad()
                        return
                    }
                    self.showErrorOverlay("❌ 服务器返回异常状态 HTTP \(http.statusCode)")
                    return
                }
                let reason = error?.localizedDescription ?? "网络中断"
                self.showErrorOverlay("""
                ❌ 无法连上 \(base)
                原因：\(reason)

                公司或公共 Wi-Fi 常禁止设备直连电脑内网 IP（10.x.x.x），请改填 Mac 端『⚡ 模型与连接』显示的 https://...trycloudflare.com 公网穿透地址。
                """)
            }
        }.resume()
    }

    /// 校验通过：全屏加载目标 URL（带 token 时形如 base/?token=...）
    private func beginRealLoad() {
        guard let base = activeBase else { return }
        pageReady = false
        connectButton.isEnabled = true
        connectButton.setTitle("保存并连接", for: .normal)
        setupView.isHidden = true
        errorOverlay.isHidden = true
        webView.isHidden = false

        var target = "\(base)/"
        if !activeToken.isEmpty {
            let encoded = activeToken.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? activeToken
            target = "\(base)/?token=\(encoded)"
        }
        guard let url = URL(string: target) else {
            showErrorOverlay("❌ 目标地址拼接失败，请检查服务地址")
            return
        }
        // 每次连接都重新验证页面与资源，不复用可能属于旧前端的 WebKit 缓存
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 30)
        webView.load(request)
        updateSettingsButtonVisibility()
    }

    // MARK: - 剪贴板智能粘贴（解析思路对齐 Android 端 applySmartText）

    @objc private func smartPasteFromClipboard() {
        guard let text = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty else {
            statusHint.text = "剪贴板为空，请先复制连接链接或地址"
            statusHint.textColor = ShellPalette.errorText
            return
        }
        applySmartText(text)
        statusHint.text = "已从剪贴板填入，点击下方「保存并连接」即可"
        statusHint.textColor = ShellPalette.accent
    }

    /// 连接前兜底：地址框里若整段粘了带口令的链接/多行文本，先做一次智能解析
    private func parseCombinedInputIfNeeded() {
        let raw = (urlInput.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.contains("?token=") || raw.contains("\n") || raw.contains("口令") {
            applySmartText(raw)
        }
    }

    private func applySmartText(_ text: String) {
        var tokenFilled = false

        // 1) 裸 JSON：{"url": "...", "token": "..."}（兼容 server / serverURL / base 等键名）
        if let data = text.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            for key in ["url", "server", "serverURL", "server_url", "base", "address"] {
                if let value = obj[key] as? String, !value.isEmpty {
                    urlInput.text = normalizeServerURL(value)
                    break
                }
            }
            if let token = obj["token"] as? String, !token.isEmpty {
                tokenInput.text = token
                tokenFilled = true
            }
        }

        // 2) key=value / 中文标签多行文本（如 macOS 菜单复制的「地址：...\n口令：...」）
        let urlKeys = ["url", "server", "serverurl", "server_url", "address", "base", "host", "地址", "服务地址", "服务器地址"]
        let tokenKeys = ["token", "password", "bearer", "口令", "访问口令"]
        for line in text.components(separatedBy: .newlines) {
            if let value = extractValue(fromLine: line, keys: urlKeys), !value.isEmpty {
                urlInput.text = normalizeServerURL(value)
            }
            if let value = extractValue(fromLine: line, keys: tokenKeys), !value.isEmpty {
                tokenInput.text = value
                tokenFilled = true
            }
        }

        // 3) 提取首个 http(s) URL（兼容 https://host/path?token=xxx 整段粘贴）
        if let fullURL = firstRegexMatch(#"(https?://[^\s"'<>]+)"#, in: text),
           let comps = URLComponents(string: fullURL),
           let scheme = comps.scheme, let host = comps.host {
            if !tokenFilled, let queryToken = comps.queryItems?.first(where: { $0.name == "token" })?.value,
               !queryToken.isEmpty {
                tokenInput.text = queryToken
                tokenFilled = true
            }
            var cleanBase = "\(scheme)://\(host)"
            if let port = comps.port { cleanBase += ":\(port)" }
            urlInput.text = cleanBase
        } else if (urlInput.text ?? "").isEmpty {
            // 整段没有 URL 时按纯地址处理（自动补 scheme）
            urlInput.text = normalizeServerURL(text)
        }

        // 4) 最后兜底：从全文中抓 pa_ 开头的令牌
        if !tokenFilled, (tokenInput.text ?? "").isEmpty,
           let token = firstRegexMatch(#"(pa_[a-zA-Z0-9_-]{6,})"#, in: text) {
            tokenInput.text = token
        }
    }

    /// 从单行文本中提取「键 + 分隔符（= / ： / :）」后的值
    private func extractValue(fromLine line: String, keys: [String]) -> String? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        for key in keys {
            for separator in ["=", "：", ":"] {
                let prefix = key + separator
                if trimmed.lowercased().hasPrefix(prefix.lowercased()) {
                    return String(trimmed.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
                }
            }
        }
        return nil
    }

    private func firstRegexMatch(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: []) else { return nil }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let match = regex.firstMatch(in: text, options: [], range: range),
              let first = Range(match.range(at: 1), in: text) else { return nil }
        return String(text[first])
    }

    /// 地址归一化（对齐 Android 端 normalizeServerUrl）：
    /// 去掉「地址：」前缀；域名补 https、IP/带端口补 http；最终只保留 scheme://host[:port]
    private func normalizeServerURL(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["地址：", "地址:"] where s.hasPrefix(prefix) {
            s = String(s.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
        }
        guard !s.isEmpty else { return "" }
        if !s.hasPrefix("http://") && !s.hasPrefix("https://") {
            let isIPv4 = s.range(of: #"^[0-9.]+(:\d+)?$"#, options: .regularExpression) != nil
            if s.contains(".trycloudflare.com") || s.contains(".ngrok") || (!isIPv4 && !s.contains(":")) {
                s = "https://" + s
            } else {
                s = "http://" + s
            }
        }
        if let comps = URLComponents(string: s), let scheme = comps.scheme, let host = comps.host {
            var out = "\(scheme)://\(host)"
            if let port = comps.port { out += ":\(port)" }
            return out
        }
        // 兜底：去掉末尾多余的斜杠
        while s.hasSuffix("/") { s.removeLast() }
        return s
    }

    // MARK: - 键盘避让

    @objc private func keyboardWillShow(_ note: Notification) {
        guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
        let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
        let keyboardInView = view.convert(frame, from: nil)
        let overlap = max(0, view.bounds.maxY - keyboardInView.minY - view.safeAreaInsets.bottom)
        UIView.animate(withDuration: duration) {
            self.setupScrollView.contentInset.bottom = overlap + 8
            self.setupScrollView.verticalScrollIndicatorInsets.bottom = overlap
        }
        // 让聚焦的输入框保持可见
        let active: UITextField? = urlInput.isFirstResponder ? urlInput : (tokenInput.isFirstResponder ? tokenInput : nil)
        if let field = active {
            let rectInScroll = field.convert(field.bounds, to: setupScrollView)
            setupScrollView.scrollRectToVisible(rectInScroll.insetBy(dx: 0, dy: -16), animated: true)
        }
    }

    @objc private func keyboardWillHide(_ note: Notification) {
        let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
        UIView.animate(withDuration: duration) {
            self.setupScrollView.contentInset.bottom = 0
            self.setupScrollView.verticalScrollIndicatorInsets.bottom = 0
        }
    }

    // MARK: - 系统通知（pocketNative 桥）

    private func postNativeNotification(title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request, withCompletionHandler: nil)
    }
}

// MARK: - WKNavigationDelegate（401 / 网络错误分流）

extension ShellViewController: WKNavigationDelegate {

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        guard navigationResponse.isForMainFrame,
              let http = navigationResponse.response as? HTTPURLResponse else {
            decisionHandler(.allow)
            return
        }
        if http.statusCode == 401 {
            // 主文档 401：口令错误，取消加载并回配置页（与 Android 端一致，不无限重试）
            decisionHandler(.cancel)
            authRejected = true
            connectGeneration += 1
            showSetup(message: "❌ 已连上服务器，但访问口令（Token）不匹配，请核对口令", isError: true)
            return
        }
        if http.statusCode >= 400 {
            decisionHandler(.cancel)
            showErrorOverlay("❌ 服务器返回异常状态 HTTP \(http.statusCode)")
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageReady = true
        hasConnectedOnce = true
        setupView.isHidden = true
        errorOverlay.isHidden = true
        updateSettingsButtonVisibility()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleNavigationFailure(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleNavigationFailure(error)
    }

    private func handleNavigationFailure(_ error: Error) {
        let nsError = error as NSError
        // -999 是主动取消（如 401 拦截 / 重复加载），不算失败
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        if authRejected { return }
        showErrorOverlay("❌ 页面加载中断（\(nsError.localizedDescription)），请检查网络或更新穿透地址")
    }
}

// MARK: - WKUIDelegate（原生弹窗 / 禁止独立窗口 / 媒体权限）

extension ShellViewController: WKUIDelegate {

    /// 禁止弹出独立窗口：target=_blank / window.open 一律在当前 WebView 内打开
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if navigationAction.targetFrame == nil, let url = navigationAction.request.url {
            webView.load(URLRequest(url: url))
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: "PocketAgent", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: "PocketAgent", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = UIAlertController(title: prompt, message: nil, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
        present(alert, animated: true)
    }

    /// 与 macOS 端一致：壳内页面默认可用麦克风 / 相机（语音提问、拍照识别）
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.grant)
    }
}

// MARK: - WKScriptMessageHandler（pocketNative JS 桥）

extension ShellViewController: WKScriptMessageHandler {

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "pocketNative",
              let dict = message.body as? [String: Any],
              let type = dict["type"] as? String else { return }
        // 共享 Web UI 目前只发 notify；pickDirectory 为 macOS 专属能力，这里直接忽略
        guard type == "notify" else { return }
        let title = (dict["title"] as? String) ?? "PocketAgent"
        let body = (dict["body"] as? String) ?? ""
        postNativeNotification(title: title, body: body)
    }
}

// MARK: - UITextFieldDelegate（回车键流转：地址 → 口令 → 连接）

extension ShellViewController: UITextFieldDelegate {

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField === urlInput {
            tokenInput.becomeFirstResponder()
        } else {
            textField.resignFirstResponder()
            connectTapped()
        }
        return true
    }
}

// MARK: - UNUserNotificationCenterDelegate（前台也展示横幅）

extension ShellViewController: UNUserNotificationCenterDelegate {

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        // 点击通知回到应用（页面本身就在前台，无需额外路由）
        completionHandler()
    }
}

// MARK: - App 入口

final class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        // 提前申请通知权限（pocketNative.notify 桥使用）
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }

        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = ShellViewController()
        window.makeKeyAndVisible()
        self.window = window
        return true
    }

    /// 与 Info.plist 一致锁定竖屏（横屏与 iPad 未适配，见 README 边界说明）
    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        .portrait
    }
}

// 单文件应用的显式入口（文件名为 main.swift，允许顶层代码）
UIApplicationMain(
    CommandLine.argc,
    CommandLine.unsafeArgv,
    nil,
    NSStringFromClass(AppDelegate.self)
)
