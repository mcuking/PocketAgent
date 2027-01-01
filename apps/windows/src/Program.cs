// PocketAgent Windows 薄壳（.NET 8 WinForms + WebView2）
// 与 macOS（AppKit + WKWebView，见 apps/macos/Sources/main.swift）/ Android（WebView）外壳同思路：
// 原生层只负责「连接配置 → 令牌鉴权 → 全窗口 WebView2 加载远端 serve UI → 错误重试」，
// 具体交互界面全部由远端 `pocketagent serve` 托管的 apps/web 提供，本壳不内置任何业务 UI。

using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.Json;
using System.Drawing;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PocketAgent.Windows;

/// <summary>应用入口：单实例守护 + WinForms 消息循环。</summary>
internal static class Program
{
    // 单实例 Mutex 名称（本机全局唯一；同一用户重复启动时激活已有窗口）
    private const string SingleInstanceMutexName = "PocketAgent.Windows.ThinShell.SingleInstance";

    [STAThread]
    private static int Main()
    {
        using var mutex = new Mutex(initiallyOwned: true, SingleInstanceMutexName, out var createdNew);
        if (!createdNew)
        {
            // 已有实例在运行：尽量把已有窗口激活到前台；找不到则提示后退出
            if (!TryActivateExistingWindow())
            {
                MessageBox.Show("PocketAgent 已在运行。", "PocketAgent",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            return 0;
        }

        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new MainForm());
        return 0;
    }

    /// <summary>按窗口标题找到首个实例的主窗口并置前（主窗口标题恒定为 "PocketAgent"）。</summary>
    private static bool TryActivateExistingWindow()
    {
        var hwnd = FindWindowW(null, "PocketAgent");
        if (hwnd == IntPtr.Zero) return false;
        const int SW_RESTORE = 9;
        if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
        SetForegroundWindow(hwnd);
        return true;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr FindWindowW(string? lpClassName, string lpWindowName);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr hWnd);
}

/// <summary>持久化到 %APPDATA%/PocketAgent/config.json 的连接配置。</summary>
internal sealed class AppConfig
{
    public string Server { get; set; } = string.Empty;
    public string Token { get; set; } = string.Empty;
}

/// <summary>
/// 「从剪贴板智能粘贴」解析器，支持三种来源：
/// 1) 完整连接 URL：http(s)://host[:port][/path]?token=xxx
/// 2) 裸 JSON：{"server": "...", "token": "..."}（兼容 url/address/host、password/key 与中文键名）
/// 3) key=value / key：value 行（兼容 macOS 菜单栏复制的「地址：…\n口令：…」格式）
/// </summary>
internal static class ConnectionInfoParser
{
    private static readonly string[] ServerKeys = { "server", "url", "address", "host", "服务器", "服务器地址", "地址" };
    private static readonly string[] TokenKeys = { "token", "password", "passwd", "key", "口令", "密码" };

    public static (string Server, string Token) Parse(string raw)
    {
        var server = string.Empty;
        var token = string.Empty;
        var text = raw.Trim();
        if (text.Length == 0) return (server, token);

        // 1) 裸 JSON
        if (text.StartsWith('{'))
        {
            try
            {
                using var doc = JsonDocument.Parse(text);
                if (doc.RootElement.ValueKind == JsonValueKind.Object)
                {
                    foreach (var prop in doc.RootElement.EnumerateObject())
                    {
                        if (prop.Value.ValueKind != JsonValueKind.String) continue;
                        var value = prop.Value.GetString() ?? string.Empty;
                        if (server.Length == 0 && IsServerKey(prop.Name)) server = value.Trim();
                        if (token.Length == 0 && IsTokenKey(prop.Name)) token = value.Trim();
                    }
                }
            }
            catch (JsonException)
            {
                // 不是合法 JSON，继续按其他格式解析
            }
        }

        // 2) 整段就是一个 URL
        if (server.Length == 0 && TrySplitUrl(text, out var wholeServer, out var wholeToken))
        {
            server = wholeServer;
            if (token.Length == 0) token = wholeToken;
        }

        // 3) 逐行 key=value / key：value / key: value，或裸 URL 行
        foreach (var rawLine in text.Split('\n'))
        {
            var line = rawLine.Trim().TrimEnd('\r');
            if (line.Length == 0) continue;

            if (server.Length == 0 && TrySplitUrl(line, out var lineServer, out var lineToken))
            {
                server = lineServer;
                if (token.Length == 0) token = lineToken;
                continue;
            }

            var (key, value) = SplitKeyValue(line);
            if (key.Length == 0) continue;
            if (IsServerKey(key) && server.Length == 0)
            {
                // 值本身可能带 ?token=，顺手拆出
                if (TrySplitUrl(value, out var valueServer, out var valueToken))
                {
                    server = valueServer;
                    if (token.Length == 0) token = valueToken;
                }
                else
                {
                    server = value.Trim();
                }
            }
            else if (IsTokenKey(key) && token.Length == 0)
            {
                token = value.Trim();
            }
        }

        // 服务器字段若仍带 ?token=，统一剥离出口令
        if (server.Length > 0 && TrySplitUrl(server, out var strippedServer, out var strippedToken))
        {
            server = strippedServer;
            if (token.Length == 0) token = strippedToken;
        }

        return (server, token);
    }

    /// <summary>把 http(s) URL 拆成「不带 query/fragment 的服务器基址 + token 参数」。</summary>
    private static bool TrySplitUrl(string text, out string server, out string token)
    {
        server = string.Empty;
        token = string.Empty;
        if (!Uri.TryCreate(text.Trim(), UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme != "http" && uri.Scheme != "https") return false;

        token = GetQueryValue(uri.Query, "token");
        var builder = new UriBuilder(uri) { Query = string.Empty, Fragment = string.Empty };
        server = builder.Uri.ToString().TrimEnd('/');
        return true;
    }

    /// <summary>从 query 字符串里取指定参数值（不依赖 System.Web）。</summary>
    private static string GetQueryValue(string query, string name)
    {
        if (string.IsNullOrEmpty(query)) return string.Empty;
        foreach (var pair in query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var idx = pair.IndexOf('=');
            if (idx <= 0) continue;
            var key = Uri.UnescapeDataString(pair[..idx]);
            if (!string.Equals(key, name, StringComparison.OrdinalIgnoreCase)) continue;
            return Uri.UnescapeDataString(pair[(idx + 1)..]);
        }
        return string.Empty;
    }

    /// <summary>按第一个 '=' 或 '：' 切分键值；半角 ':' 仅当冒号前是已知键名时才视为分隔符（避免误切 URL）。</summary>
    private static (string Key, string Value) SplitKeyValue(string line)
    {
        var eq = line.IndexOf('=');
        var fullWidth = line.IndexOf('：');
        var idx = eq >= 0 && fullWidth >= 0 ? Math.Min(eq, fullWidth) : Math.Max(eq, fullWidth);
        if (idx < 0)
        {
            var colon = line.IndexOf(':');
            if (colon > 0)
            {
                var maybeKey = line[..colon].Trim();
                if (IsServerKey(maybeKey) || IsTokenKey(maybeKey)) idx = colon;
            }
        }
        if (idx < 0) return (string.Empty, string.Empty);
        return (line[..idx].Trim(), line[(idx + 1)..].Trim());
    }

    private static bool IsServerKey(string key) =>
        ServerKeys.Any(k => string.Equals(k, key.Trim(), StringComparison.OrdinalIgnoreCase));

    private static bool IsTokenKey(string key) =>
        TokenKeys.Any(k => string.Equals(k, key.Trim(), StringComparison.OrdinalIgnoreCase));
}

/// <summary>
/// 主窗口：先显示原生「连接配置」窗，校验通过后切换为全窗口 WebView2。
/// 深色主题对齐 macOS 外壳启动屏（#0b1120 底 / #e2e8f0 字 / #2dd4bf 主色）。
/// </summary>
internal sealed class MainForm : Form
{
    private static readonly Color BgColor = Color.FromArgb(0x0b, 0x11, 0x20);
    private static readonly Color FgColor = Color.FromArgb(0xe2, 0xe8, 0xf0);
    private static readonly Color MutedColor = Color.FromArgb(0x94, 0xa3, 0xb8);
    private static readonly Color AccentColor = Color.FromArgb(0x2d, 0xd4, 0xbf);
    private static readonly Color InputBgColor = Color.FromArgb(0x1e, 0x29, 0x3b);
    private static readonly Color ErrorColor = Color.FromArgb(0xf8, 0x71, 0x71);

    // 配置与数据目录（%APPDATA%/PocketAgent，按用户隔离）
    private static string ConfigDir => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "PocketAgent");
    private static string ConfigPath => Path.Combine(ConfigDir, "config.json");
    private static string WebViewDataDir => Path.Combine(ConfigDir, "webview2");

    // 鉴权预检用的共享 HttpClient（仅打向用户填写的服务器，不外泄口令）
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(8) };

    private readonly Panel configPanel;
    private readonly Panel errorPanel;
    private readonly WebView2 webView;
    private readonly TextBox serverBox;
    private readonly TextBox tokenBox;
    private readonly Button pasteButton;
    private readonly Button connectButton;
    private readonly Label configStatusLabel;
    private readonly Label errorDetailLabel;

    private AppConfig config = new();
    private string lastTargetUrl = string.Empty;
    // true 表示 WebView2 主文档导航结果需要外壳处理（401/网络错误）；about:blank 等内部导航为 false
    private bool shellNavigationActive;
    private bool webViewReady;

    public MainForm()
    {
        Text = "PocketAgent";
        MinimumSize = new Size(480, 600);
        Size = new Size(1100, 760);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = BgColor;
        ForeColor = FgColor;
        Font = new Font("Microsoft YaHei UI", 9.75f);
        AutoScaleMode = AutoScaleMode.Dpi;

        configPanel = BuildConfigPanel(out serverBox, out tokenBox, out pasteButton, out connectButton, out configStatusLabel);
        errorPanel = BuildErrorPanel(out errorDetailLabel);
        webView = new WebView2
        {
            Dock = DockStyle.Fill,
            Visible = false,
            DefaultBackgroundColor = BgColor, // 页面加载完成前不显白底
        };
        webView.CoreWebView2InitializationCompleted += OnWebViewInitCompleted;

        Controls.Add(webView);
        Controls.Add(errorPanel);
        Controls.Add(configPanel);
        configPanel.BringToFront();

        Load += OnFormLoad;
    }

    // ------------------------------------------------------------------
    // 界面构建（全部为代码布局，无设计器文件）
    // ------------------------------------------------------------------

    private Panel BuildConfigPanel(out TextBox serverBoxOut, out TextBox tokenBoxOut,
        out Button pasteButtonOut, out Button connectButtonOut, out Label statusLabelOut)
    {
        var panel = new Panel { Dock = DockStyle.Fill, BackColor = BgColor, Padding = new Padding(56, 48, 56, 40) };
        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 1,
            RowCount = 10,
            BackColor = Color.Transparent,
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        for (var i = 0; i < 10; i++) layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        var title = MakeLabel("PocketAgent", 20f, FontStyle.Bold, FgColor);
        var subtitle = MakeLabel("连接到你的 PocketAgent 服务（pocketagent serve）", 9.75f, FontStyle.Regular, MutedColor);
        subtitle.Margin = new Padding(0, 4, 0, 28);

        var serverLabel = MakeLabel("服务器地址（如 http://192.168.1.10:4318）", 9.75f, FontStyle.Regular, FgColor);
        serverLabel.Margin = new Padding(0, 0, 0, 6);
        serverBoxOut = MakeInput();
        serverBoxOut.Margin = new Padding(0, 0, 0, 16);

        var tokenLabel = MakeLabel("访问口令（部署时设置的 token；无口令可留空）", 9.75f, FontStyle.Regular, FgColor);
        tokenLabel.Margin = new Padding(0, 0, 0, 6);
        tokenBoxOut = MakeInput();
        tokenBoxOut.PasswordChar = '●';
        tokenBoxOut.Margin = new Padding(0, 0, 0, 16);

        pasteButtonOut = MakeButton("📋 从剪贴板智能粘贴", InputBgColor, FgColor);
        pasteButtonOut.Margin = new Padding(0, 0, 0, 10);
        pasteButtonOut.Click += OnSmartPasteClicked;

        connectButtonOut = MakeButton("连  接", AccentColor, BgColor);
        connectButtonOut.Font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Bold);
        connectButtonOut.Height = 42;
        connectButtonOut.Margin = new Padding(0, 0, 0, 14);
        connectButtonOut.Click += OnConnectClicked;
        AcceptButton = connectButtonOut; // 输入框内回车直接连接

        statusLabelOut = MakeLabel(string.Empty, 9f, FontStyle.Regular, MutedColor);
        var privacyLabel = MakeLabel("口令仅保存在本机 %APPDATA%\\PocketAgent\\config.json，不会上传第三方。", 8.25f, FontStyle.Regular, MutedColor);
        privacyLabel.Margin = new Padding(0, 18, 0, 0);

        layout.Controls.Add(title);
        layout.Controls.Add(subtitle);
        layout.Controls.Add(serverLabel);
        layout.Controls.Add(serverBoxOut);
        layout.Controls.Add(tokenLabel);
        layout.Controls.Add(tokenBoxOut);
        layout.Controls.Add(pasteButtonOut);
        layout.Controls.Add(connectButtonOut);
        layout.Controls.Add(statusLabelOut);
        layout.Controls.Add(privacyLabel);
        panel.Controls.Add(layout);
        return panel;
    }

    private Panel BuildErrorPanel(out Label detailLabelOut)
    {
        var panel = new Panel { Dock = DockStyle.Fill, BackColor = BgColor, Padding = new Padding(56, 48, 56, 40), Visible = false };
        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 1,
            RowCount = 3,
            BackColor = Color.Transparent,
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        for (var i = 0; i < 3; i++) layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        var title = MakeLabel("⚠ 连接失败", 16f, FontStyle.Bold, ErrorColor);
        title.Margin = new Padding(0, 0, 0, 16);
        detailLabelOut = MakeLabel(string.Empty, 10f, FontStyle.Regular, FgColor);
        detailLabelOut.Margin = new Padding(0, 0, 0, 24);

        var buttonRow = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            AutoSize = true,
            FlowDirection = FlowDirection.LeftToRight,
            BackColor = Color.Transparent,
        };
        var retryButton = MakeButton("重  试", AccentColor, BgColor);
        retryButton.Width = 160;
        retryButton.Dock = DockStyle.None;
        retryButton.Margin = new Padding(0, 0, 12, 0);
        retryButton.Click += OnRetryClicked;
        var editButton = MakeButton("修改地址", InputBgColor, FgColor);
        editButton.Width = 160;
        editButton.Dock = DockStyle.None;
        editButton.Click += (_, _) => ShowConfigPanel(null);
        buttonRow.Controls.Add(retryButton);
        buttonRow.Controls.Add(editButton);

        layout.Controls.Add(title);
        layout.Controls.Add(detailLabelOut);
        layout.Controls.Add(buttonRow);
        panel.Controls.Add(layout);
        return panel;
    }

    private static Label MakeLabel(string text, float size, FontStyle style, Color color) => new()
    {
        Text = text,
        Dock = DockStyle.Fill,
        AutoSize = true,
        ForeColor = color,
        BackColor = Color.Transparent,
        Font = new Font("Microsoft YaHei UI", size, style),
    };

    private static TextBox MakeInput() => new()
    {
        Dock = DockStyle.Fill,
        BackColor = InputBgColor,
        ForeColor = FgColor,
        BorderStyle = BorderStyle.FixedSingle,
    };

    private static Button MakeButton(string text, Color back, Color fore)
    {
        var button = new Button
        {
            Text = text,
            Dock = DockStyle.Fill,
            BackColor = back,
            ForeColor = fore,
            FlatStyle = FlatStyle.Flat,
            Height = 36,
            Cursor = Cursors.Hand,
        };
        button.FlatAppearance.BorderSize = 0;
        return button;
    }

    // ------------------------------------------------------------------
    // 启动与连接主流程
    // ------------------------------------------------------------------

    private async void OnFormLoad(object? sender, EventArgs e)
    {
        config = LoadConfig();
        serverBox.Text = config.Server;
        tokenBox.Text = config.Token;
        if (config.Server.Length > 0)
        {
            // 有历史配置则自动连接；口令错误/网络失败会自动回到配置窗或错误面板
            SetConfigStatus("正在使用已保存的配置自动连接…", isError: false);
            await ConnectAsync();
        }
        else
        {
            serverBox.Focus();
        }
    }

    private void OnSmartPasteClicked(object? sender, EventArgs e)
    {
        string text;
        try
        {
            text = Clipboard.ContainsText() ? Clipboard.GetText() : string.Empty;
        }
        catch (Exception)
        {
            // 剪贴板被其他程序占用等情况
            SetConfigStatus("读取剪贴板失败，请稍后再试。", isError: true);
            return;
        }
        if (string.IsNullOrWhiteSpace(text))
        {
            SetConfigStatus("剪贴板为空：请先复制连接地址（如 https://host/?token=xxx）。", isError: true);
            return;
        }

        var (server, token) = ConnectionInfoParser.Parse(text);
        if (server.Length == 0 && token.Length == 0)
        {
            SetConfigStatus("未能识别剪贴板内容，请手动填写服务器地址与口令。", isError: true);
            return;
        }
        if (server.Length > 0) serverBox.Text = server;
        if (token.Length > 0) tokenBox.Text = token;
        var filled = server.Length > 0 && token.Length > 0 ? "服务器地址与口令"
            : server.Length > 0 ? "服务器地址" : "口令";
        SetConfigStatus($"已填入{filled}，点击「连接」。", isError: false);
    }

    private async void OnConnectClicked(object? sender, EventArgs e) => await ConnectAsync();

    /// <summary>连接主流程：规范化地址 → GET /connection 校验口令 → 持久化 → WebView2 加载 UI。</summary>
    private async Task ConnectAsync()
    {
        var rawServer = serverBox.Text.Trim();
        // 服务器框里直接粘贴了完整 URL（含 ?token=）时，自动拆出口令
        var (splitServer, splitToken) = ConnectionInfoParser.Parse(rawServer);
        var server = splitServer.Length > 0 ? splitServer : rawServer.TrimEnd('/');
        var token = tokenBox.Text.Trim();
        if (token.Length == 0 && splitToken.Length > 0)
        {
            token = splitToken;
            tokenBox.Text = token;
        }
        if (server.Length == 0)
        {
            SetConfigStatus("请填写服务器地址。", isError: true);
            return;
        }
        if (!NormalizeServer(ref server))
        {
            SetConfigStatus("服务器地址格式不正确，仅支持 http(s)://host[:port]。", isError: true);
            return;
        }
        serverBox.Text = server;

        SetBusy(true);
        try
        {
            SetConfigStatus("正在校验服务器与口令…", isError: false);
            var error = await ValidateConnectionAsync(server, token);
            if (error != null)
            {
                SetConfigStatus(error, isError: true);
                return;
            }

            config = new AppConfig { Server = server, Token = token };
            SaveConfig(config);

            lastTargetUrl = BuildTargetUrl(server, token);
            await LoadTargetAsync(lastTargetUrl);
        }
        finally
        {
            SetBusy(false);
        }
    }

    /// <summary>补全 scheme（默认 http）并校验为合法 http(s) 绝对地址，去掉末尾斜杠。</summary>
    private static bool NormalizeServer(ref string server)
    {
        var s = server.Trim().TrimEnd('/');
        if (s.Length == 0) return false;
        if (!s.Contains("://", StringComparison.Ordinal)) s = "http://" + s;
        if (!Uri.TryCreate(s, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme != "http" && uri.Scheme != "https") return false;
        if (string.IsNullOrEmpty(uri.Host)) return false;
        server = s;
        return true;
    }

    /// <summary>
    /// 先用 GET /connection 做鉴权预检（Authorization: Bearer 头，与浏览器 ?token= 等价）：
    /// 返回 null 表示可连接；否则返回面向用户的错误文案。401 即口令错误。
    /// </summary>
    private static async Task<string?> ValidateConnectionAsync(string server, string token)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, server + "/connection");
            if (token.Length > 0)
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using var resp = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
            if (resp.StatusCode == HttpStatusCode.Unauthorized)
                return "访问口令错误，请核对后重试。";
            if (resp.StatusCode == HttpStatusCode.NotFound)
                return "目标服务未提供 /connection 接口，请确认这是 PocketAgent 服务地址。";
            if ((int)resp.StatusCode >= 500)
                return $"服务器返回错误（HTTP {(int)resp.StatusCode}），请稍后重试。";
            return resp.IsSuccessStatusCode ? null : $"服务器返回了异常状态（HTTP {(int)resp.StatusCode}）。";
        }
        catch (TaskCanceledException)
        {
            return "连接超时：请确认服务器地址可达、PocketAgent 服务正在运行。";
        }
        catch (HttpRequestException ex)
        {
            return $"无法连接服务器：{ex.Message}";
        }
    }

    /// <summary>拼出加载进 WebView2 的目标 URL：带口令时形如 base/?token=xxx。</summary>
    private static string BuildTargetUrl(string server, string token)
    {
        var builder = new UriBuilder(server);
        if (string.IsNullOrEmpty(builder.Path)) builder.Path = "/";
        builder.Query = token.Length > 0 ? "token=" + Uri.EscapeDataString(token) : string.Empty;
        return builder.Uri.ToString();
    }

    // ------------------------------------------------------------------
    // WebView2 生命周期与导航结果处理
    // ------------------------------------------------------------------

    /// <summary>确保 WebView2 就绪后加载目标 URL，并把导航结果交给外壳逻辑处理。</summary>
    private async Task LoadTargetAsync(string url)
    {
        if (!await EnsureWebViewReadyAsync()) return;
        shellNavigationActive = true;
        ShowWebView();
        webView.CoreWebView2!.Navigate(url);
    }

    /// <summary>初始化 WebView2（用户数据目录固定在 %APPDATA%/PocketAgent/webview2），失败时转错误面板。</summary>
    private async Task<bool> EnsureWebViewReadyAsync()
    {
        if (webViewReady && webView.CoreWebView2 != null) return true;
        try
        {
            Directory.CreateDirectory(WebViewDataDir);
            var env = await CoreWebView2Environment.CreateAsync(null, WebViewDataDir, null);
            await webView.EnsureCoreWebView2Async(env);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            ShowErrorPanel("未检测到 Microsoft Edge WebView2 Runtime。\n\nWindows 11 已自带；Windows 10 请先从微软官网安装「WebView2 Runtime 常青版引导程序」，再点击「重试」。");
            return false;
        }
        catch (Exception ex)
        {
            ShowErrorPanel("WebView2 初始化失败：" + ex.Message);
            return false;
        }

        var core = webView.CoreWebView2;
        if (core == null)
        {
            ShowErrorPanel("WebView2 初始化失败：CoreWebView2 为空。");
            return false;
        }
        core.NavigationCompleted += OnNavigationCompleted;
        core.ProcessFailed += OnWebViewProcessFailed;
        core.NewWindowRequested += OnNewWindowRequested;
        webViewReady = true;
        return true;
    }

    /// <summary>WebView2 初始化完成回调：失败时（多为 Runtime 缺失/损坏）给出可操作提示。</summary>
    private void OnWebViewInitCompleted(object? sender, CoreWebView2InitializationCompletedEventArgs e)
    {
        if (e.IsSuccess) return;
        var reason = e.InitializationException is WebView2RuntimeNotFoundException
            ? "未检测到 Microsoft Edge WebView2 Runtime，请先安装后点击「重试」。"
            : "WebView2 初始化失败：" + e.InitializationException?.Message;
        ShowErrorPanel(reason);
    }

    /// <summary>主文档导航完成：401 → 回配置窗提示口令错误；网络错误 → 错误面板（重试/修改地址）。</summary>
    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (!shellNavigationActive) return; // about:blank 等内部导航不处理

        // 主文档 401：口令错误（服务端对错误口令返回 401）
        if (e.HttpStatusCode == (int)HttpStatusCode.Unauthorized)
        {
            shellNavigationActive = false;
            TryStopAndBlank();
            ShowConfigPanel("访问口令错误，请重新输入。");
            return;
        }

        if (!e.IsSuccess)
        {
            // 用户主动中断/被新导航取代不算失败
            if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            shellNavigationActive = false;
            ShowErrorPanel(DescribeWebError(e.WebErrorStatus) + "\n\n目标地址：" + lastTargetUrl);
        }
        // 成功时 WebView 已在前台，无需额外动作
    }

    /// <summary>停止当前加载并切到空白页，断开与口令有误的服务器之间的连接。</summary>
    private void TryStopAndBlank()
    {
        try
        {
            if (webView.CoreWebView2 == null) return;
            webView.CoreWebView2.Stop();
            webView.CoreWebView2.Navigate("about:blank");
        }
        catch (Exception)
        {
            // 壳内清理动作，失败可忽略
        }
    }

    /// <summary>WebView2 渲染进程崩溃时给出重试入口，而不是静默白屏。</summary>
    private void OnWebViewProcessFailed(object? sender, CoreWebView2ProcessFailedEventArgs e)
    {
        shellNavigationActive = false;
        ShowErrorPanel($"WebView2 渲染进程异常退出（{e.ProcessFailedKind}），请点击「重试」。");
    }

    /// <summary>页面内 target=_blank 链接交给系统默认浏览器，不打断 WebView 内会话。</summary>
    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        try
        {
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) &&
                (uri.Scheme == "http" || uri.Scheme == "https"))
            {
                Process.Start(new ProcessStartInfo(uri.ToString()) { UseShellExecute = true });
            }
        }
        catch (Exception)
        {
            // 打开外部浏览器失败不阻塞主流程
        }
    }

    /// <summary>把 WebView2 的 WebErrorStatus 翻译为可排障的中文文案。</summary>
    private static string DescribeWebError(CoreWebView2WebErrorStatus status) => status switch
    {
        CoreWebView2WebErrorStatus.HostNameNotResolved => "无法解析服务器地址：请检查域名/IP 是否拼写正确。",
        CoreWebView2WebErrorStatus.CannotConnect or CoreWebView2WebErrorStatus.ServerUnreachable =>
            "无法连接服务器：请确认 PocketAgent 服务已启动、地址与端口正确、网络可达。",
        CoreWebView2WebErrorStatus.ConnectionAborted or CoreWebView2WebErrorStatus.ConnectionReset
            or CoreWebView2WebErrorStatus.Disconnected => "连接被中断：服务器或网络异常，请稍后重试。",
        CoreWebView2WebErrorStatus.Timeout => "连接超时：服务器未在限定时间内响应。",
        CoreWebView2WebErrorStatus.CertificateIsInvalid or CoreWebView2WebErrorStatus.CertificateCommonNameIsIncorrect
            or CoreWebView2WebErrorStatus.CertificateExpired => "HTTPS 证书校验失败：请确认服务器证书有效。",
        CoreWebView2WebErrorStatus.RedirectFailed => "重定向失败：请检查服务器反向代理配置。",
        _ => $"网络错误（{status}）。",
    };

    // ------------------------------------------------------------------
    // 面板切换与状态展示
    // ------------------------------------------------------------------

    private void ShowConfigPanel(string? message)
    {
        shellNavigationActive = false;
        errorPanel.Visible = false;
        webView.Visible = false;
        configPanel.Visible = true;
        configPanel.BringToFront();
        if (message != null) SetConfigStatus(message, isError: true);
        serverBox.Focus();
        serverBox.SelectAll();
    }

    private void ShowErrorPanel(string message)
    {
        configPanel.Visible = false;
        webView.Visible = false;
        errorPanel.Visible = true;
        errorPanel.BringToFront();
        errorDetailLabel.Text = message;
    }

    private void ShowWebView()
    {
        configPanel.Visible = false;
        errorPanel.Visible = false;
        webView.Visible = true;
        webView.BringToFront();
        webView.Focus();
    }

    private void SetConfigStatus(string message, bool isError)
    {
        configStatusLabel.Text = message;
        configStatusLabel.ForeColor = isError ? ErrorColor : MutedColor;
    }

    private void SetBusy(bool busy)
    {
        connectButton.Enabled = !busy;
        pasteButton.Enabled = !busy;
        connectButton.Text = busy ? "正在连接…" : "连  接";
        Cursor = busy ? Cursors.WaitCursor : Cursors.Default;
    }

    // ------------------------------------------------------------------
    // 配置持久化（%APPDATA%/PocketAgent/config.json）
    // ------------------------------------------------------------------

    /// <summary>读取配置；文件不存在或损坏都视为无配置。</summary>
    private static AppConfig LoadConfig()
    {
        try
        {
            if (!File.Exists(ConfigPath)) return new AppConfig();
            var json = File.ReadAllText(ConfigPath);
            return JsonSerializer.Deserialize<AppConfig>(json) ?? new AppConfig();
        }
        catch (Exception)
        {
            return new AppConfig();
        }
    }

    /// <summary>
    /// 原子写配置：先写临时文件再整体替换，避免掉电/崩溃留下半个 JSON。
    /// %APPDATA% 本就按用户隔离，另尽力把 ACL 收紧为仅当前用户（0600 的 Windows 等效）。
    /// </summary>
    private static void SaveConfig(AppConfig cfg)
    {
        try
        {
            Directory.CreateDirectory(ConfigDir);
            var tmp = ConfigPath + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(cfg, new JsonSerializerOptions { WriteIndented = true }));
            File.Move(tmp, ConfigPath, overwrite: true);
            TryRestrictAclToCurrentUser(ConfigPath);
        }
        catch (Exception)
        {
            // 配置写盘失败不阻断使用（下次启动重新填写）
        }
    }

    /// <summary>尽力把配置文件 ACL 收紧为「仅当前用户完全控制」；失败（如权限不足）静默忽略。</summary>
    private static void TryRestrictAclToCurrentUser(string path)
    {
        try
        {
            var sid = WindowsIdentity.GetCurrent().User;
            if (sid == null) return;
            var security = new FileSecurity();
            security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, AccessControlType.Allow));
            File.SetAccessControl(path, security);
        }
        catch (Exception)
        {
            // 0600 等效为尽力项，不阻断主流程
        }
    }
}
