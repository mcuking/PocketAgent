package com.mcuking.pocketagent;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.util.Base64;

public class MainActivity extends Activity {

    private static final String CHANNEL_ID = "pocketagent_alerts";
    private static final int REQ_PICK_IMAGE = 1001;
    private static final int REQ_POST_NOTIF = 1002;
    private static final int REQ_VOICE_INPUT = 1003;

    private WebView webView;
    private View setupOverlay;
    private EditText urlInput;
    private EditText tokInput;
    private TextView statusHint;
    private Button connectBtn;
    private Button closeOverlayBtn;

    private ValueCallback<Uri[]> fileUploadCallback;
    private TextToSpeech tts;
    private boolean ttsReady = false;
    /** 待播放的 TTS 文本队列：初始化未完成时缓冲，初始化成功后立即播放 */
    private String pendingTtsText = null;
    private final AtomicInteger notifyIdSeq = new AtomicInteger(1000);
    private boolean hasConnectedOnce = false;
    private boolean pageReady = false;
    private String pendingSharedText = null;
    private String pendingTargetThread = null;
    /** P22：待派发的分享图片（压缩后的 base64 与 mime） */
    private String pendingSharedImageBase64 = null;
    private String pendingSharedImageMime = null;
    /** P22：待派发的分享文档（原始 base64、文件名、mime） */
    private String pendingSharedDocBase64 = null;
    private String pendingSharedDocName = null;
    /** P22：原生读取/解码/压缩失败时的待派发提示（不包含路径或内容） */
    private String pendingSharedError = null;
    private final Object pendingShareLock = new Object();
    /** P22：弱网本地缓存快照（首次成功加载后写入） */
    private static final String PREF_CACHED_HTML = "cached_html_snapshot";
    private static final String PREF_CACHED_HTML_URL = "cached_html_url";
    /** 前端壳版本；更换后旧快照与旧 HTTP 资源都不得再展示。只清理 WebView 缓存，保留连接地址与口令。 */
    private static final String PREF_WEB_CACHE_REVISION = "web_cache_revision";
    private static final int WEB_CACHE_REVISION = 2;
    private boolean forceFreshUiLoad = false;
    private static final long OFFLINE_SHELL_TIMEOUT_MS = 2500L;
    private static final long RECONNECT_INTERVAL_MS = 3000L;
    private static final long SNAPSHOT_DELAY_MS = 1500L;
    private volatile long lastSuccessfulLoadAt = 0L;
    private volatile boolean shellRendered = false;
    /** P22：当前 WebView 展示的是本地缓存壳（直到真实页面 onPageFinished 成功接替） */
    private volatile boolean showingCachedShell = false;
    /** P22：每次连接尝试的代号，旧请求/旧定时器不得改动新连接的状态 */
    private final AtomicInteger connectGeneration = new AtomicInteger(0);
    /** P22：缓存壳展示期间是否已发起真实页面重载（仅此时接受 onPageFinished） */
    private volatile boolean realLoadPending = false;
    /** P22：主文档是否加载失败/收到 HTTP 错误，避免把错误页当成功页快照 */
    private volatile boolean mainFrameFailed = false;
    private volatile boolean authRejected = false;
    private volatile String activeBase = null;
    private volatile String activeTarget = null;
    private final Runnable reconnectTask = () -> retryRealPage();

    private SharedPreferences prefs() {
        return getSharedPreferences("pocketagent_prefs", Context.MODE_PRIVATE);
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window window = getWindow();
        if (window != null) {
            window.setStatusBarColor(Color.parseColor("#0B1120"));
            window.setNavigationBarColor(Color.parseColor("#0B1120"));
        }

        ensureNotificationChannel();
        requestNotificationPermissionIfNeeded();

        FrameLayout root = new FrameLayout(this);
        root.setFitsSystemWindows(true);
        root.setBackgroundColor(Color.parseColor("#0B1120"));

        // 1. 底层主工作区 WebView
        webView = new WebView(this);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        webView.setBackgroundColor(Color.parseColor("#0B1120"));
        webView.addJavascriptInterface(new AndroidHostBridge(), "PocketAndroid");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                // P22：loadDataWithBaseURL 加载缓存壳也会回调 onPageFinished（甚至不止一次），
                // 此时 url 仍是原始目标地址、view.getUrl() 为 about:blank，不能当作真实页面。
                if (showingCachedShell && !realLoadPending) {
                    return;
                }
                if (mainFrameFailed) {
                    realLoadPending = false;
                    if (showingCachedShell) scheduleReconnect();
                    return;
                }
                if (url == null || !(url.startsWith("http://") || url.startsWith("https://"))) {
                    return;
                }
                if (showingCachedShell) {
                    // 重试加载真实页面：只有 WebView 已真正提交该地址才算接替成功
                    String current = view.getUrl();
                    if (current == null || current.startsWith("about:") || current.startsWith("data:")) {
                        return;
                    }
                }
                realLoadPending = false;
                pageReady = true;
                showingCachedShell = false;
                shellRendered = false;
                mainFrameFailed = false;
                if (forceFreshUiLoad) {
                    // 首次真实页面已绕过旧 HTTP 缓存，后续恢复正常缓存（含资源加载与弱网壳）。
                    forceFreshUiLoad = false;
                    ws.setCacheMode(WebSettings.LOAD_DEFAULT);
                }
                flushPendingNativeDispatch();
                // P22：页面加载成功后异步快照，供下次弱网启动秒开
                view.postDelayed(() -> cacheHtmlSnapshot(url), SNAPSHOT_DELAY_MS);
            }

            @Override
            public void onReceivedHttpError(
                WebView view,
                WebResourceRequest request,
                WebResourceResponse errorResponse
            ) {
                if (request == null || !request.isForMainFrame() || errorResponse == null) return;
                int status = errorResponse.getStatusCode();
                if (status < 400) return;
                realLoadPending = false;
                mainFrameFailed = true;
                if (status == 401) {
                    // 口令失效时不能继续展示旧缓存并无限重试，交回设置面板重新核对口令
                    authRejected = true;
                    connectGeneration.incrementAndGet();
                    if (webView != null) webView.removeCallbacks(reconnectTask);
                    showSetupPanel("❌ 已连上服务器，但访问口令（Token）不匹配，请核对口令", true);
                    return;
                }
                String message = "❌ 服务器返回异常状态 HTTP " + status;
                if (showingCachedShell) {
                    scheduleReconnect();
                } else if (!pageReady && tryShowCachedShell(connectGeneration.get())) {
                    scheduleReconnect();
                } else {
                    showSetupPanel(message, true);
                }
            }

            @Override
            public void onReceivedError(
                WebView view,
                WebResourceRequest request,
                WebResourceError error
            ) {
                if (request != null && request.isForMainFrame()) {
                    String desc = error != null && error.getDescription() != null
                        ? error.getDescription().toString()
                        : "网络中断";
                    if (authRejected) return;
                    realLoadPending = false;
                    mainFrameFailed = true;
                    if (showingCachedShell) {
                        // 重连失败时 WebView 会把缓存壳替换成内置错误页；重新铺回旧版快照再排期重试。
                        renderCachedShell(activeTarget);
                        scheduleReconnect();
                    } else if (!pageReady && tryShowCachedShell(connectGeneration.get())) {
                        scheduleReconnect();
                    } else {
                        showSetupPanel("页面加载中断（" + desc + "），请检查网络或更新穿透地址", true);
                    }
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> request.grant(request.getResources()));
            }

            @Override
            public boolean onShowFileChooser(
                WebView view,
                ValueCallback<Uri[]> filePathCallback,
                FileChooserParams fileChooserParams
            ) {
                if (fileUploadCallback != null) {
                    fileUploadCallback.onReceiveValue(null);
                }
                fileUploadCallback = filePathCallback;
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("image/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                startActivityForResult(Intent.createChooser(intent, "选择照片或截图"), REQ_PICK_IMAGE);
                return true;
            }
        });

        root.addView(
            webView,
            new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        );

        // 2. 原生全屏配置面板（已连接后可在底部「⚡ 设置」内点击按钮重新唤起，不常驻悬浮遮挡聊天内容）
        setupOverlay = buildNativeSetupOverlay();
        root.addView(
            setupOverlay,
            new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        );

        setContentView(root);
        captureIncomingIntent(getIntent(), false);

        // 旧版 Solid 页面及其 P22 DOM 快照不属于这里的命名空间；升级后一次性失效它们，
        // 避免真实页面或弱网壳继续显示已经回滚掉的暖灰/蓝主题。server_url/server_token 原样保留。
        if (prefs().getInt(PREF_WEB_CACHE_REVISION, 0) != WEB_CACHE_REVISION) {
            prefs().edit()
                .remove(PREF_CACHED_HTML)
                .remove(PREF_CACHED_HTML_URL)
                .putInt(PREF_WEB_CACHE_REVISION, WEB_CACHE_REVISION)
                .apply();
            webView.clearCache(true);
            ws.setCacheMode(WebSettings.LOAD_NO_CACHE);
            forceFreshUiLoad = true;
        } else {
            ws.setCacheMode(WebSettings.LOAD_DEFAULT);
        }

        String savedUrl = prefs().getString("server_url", "");
        String savedTok = prefs().getString("server_token", "");
        if (savedUrl != null && !savedUrl.trim().isEmpty()) {
            urlInput.setText(savedUrl);
            tokInput.setText(savedTok != null ? savedTok : "");
            attemptConnect(savedUrl, savedTok != null ? savedTok : "");
        } else {
            showSetupPanel("请填入 Mac 端『⚡ 模型与连接』显示的公网 https 地址（或局域网地址）与口令", false);
        }
    }

    private View buildNativeSetupOverlay() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Color.parseColor("#0B1120"));

        LinearLayout outer = new LinearLayout(this);
        outer.setOrientation(LinearLayout.VERTICAL);
        outer.setGravity(Gravity.CENTER);
        outer.setPadding(dp(24), dp(32), dp(24), dp(32));

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(22), dp(24), dp(22), dp(22));
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(Color.parseColor("#111827"));
        cardBg.setCornerRadius(dp(18));
        cardBg.setStroke(dp(1), Color.parseColor("#263349"));
        card.setBackground(cardBg);

        TextView title = new TextView(this);
        title.setText("连接你的 PocketAgent");
        title.setTextColor(Color.parseColor("#F8FAFC"));
        title.setTextSize(19f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(title);

        statusHint = new TextView(this);
        statusHint.setTextColor(Color.parseColor("#94A3B8"));
        statusHint.setTextSize(13f);
        statusHint.setPadding(0, dp(8), 0, dp(16));
        card.addView(statusHint);

        // 一键从剪贴板智能粘贴（支持把整段含地址与口令的文本或 ?token= 链接一次性粘进来）
        Button pasteBtn = new Button(this);
        pasteBtn.setText("📋 从剪贴板智能粘贴地址与口令");
        pasteBtn.setAllCaps(false);
        pasteBtn.setTextSize(13f);
        pasteBtn.setTextColor(Color.parseColor("#2DD4BF"));
        GradientDrawable pasteBg = new GradientDrawable();
        pasteBg.setColor(Color.parseColor("#1A2DD4BF"));
        pasteBg.setCornerRadius(dp(10));
        pasteBg.setStroke(dp(1), Color.parseColor("#2DD4BF"));
        pasteBtn.setBackground(pasteBg);
        pasteBtn.setOnClickListener(v -> smartPasteFromClipboard());
        LinearLayout.LayoutParams pasteLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            dp(42)
        );
        pasteLp.bottomMargin = dp(16);
        card.addView(pasteBtn, pasteLp);

        TextView urlLabel = new TextView(this);
        urlLabel.setText("服务地址（推荐填 https://...trycloudflare.com 穿透地址）");
        urlLabel.setTextColor(Color.parseColor("#CBD5E1"));
        urlLabel.setTextSize(12.5f);
        card.addView(urlLabel);

        urlInput = styleInput("https://xxxx.trycloudflare.com");
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        LinearLayout.LayoutParams inLp1 = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        inLp1.topMargin = dp(6);
        inLp1.bottomMargin = dp(14);
        card.addView(urlInput, inLp1);

        TextView tokLabel = new TextView(this);
        tokLabel.setText("访问口令（Bearer Token）");
        tokLabel.setTextColor(Color.parseColor("#CBD5E1"));
        tokLabel.setTextSize(12.5f);
        card.addView(tokLabel);

        tokInput = styleInput("pa_...");
        tokInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        LinearLayout.LayoutParams inLp2 = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        inLp2.topMargin = dp(6);
        inLp2.bottomMargin = dp(20);
        card.addView(tokInput, inLp2);

        connectBtn = new Button(this);
        connectBtn.setText("保存并连接");
        connectBtn.setAllCaps(false);
        connectBtn.setTextSize(15f);
        connectBtn.setTypeface(Typeface.DEFAULT_BOLD);
        connectBtn.setTextColor(Color.parseColor("#082F2C"));
        GradientDrawable btnBg = new GradientDrawable();
        btnBg.setColor(Color.parseColor("#2DD4BF"));
        btnBg.setCornerRadius(dp(12));
        connectBtn.setBackground(btnBg);
        connectBtn.setOnClickListener(v -> {
            hideKeyboard();
            parseCombinedInputIfNeeded();
            String u = urlInput.getText().toString();
            String t = tokInput.getText().toString();
            attemptConnect(u, t);
        });
        card.addView(
            connectBtn,
            new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(46))
        );

        closeOverlayBtn = new Button(this);
        closeOverlayBtn.setText("返回当前页面");
        closeOverlayBtn.setAllCaps(false);
        closeOverlayBtn.setTextSize(13f);
        closeOverlayBtn.setTextColor(Color.parseColor("#94A3B8"));
        closeOverlayBtn.setBackgroundColor(Color.TRANSPARENT);
        closeOverlayBtn.setVisibility(View.GONE);
        closeOverlayBtn.setOnClickListener(v -> setupOverlay.setVisibility(View.GONE));
        LinearLayout.LayoutParams closeLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            dp(40)
        );
        closeLp.topMargin = dp(8);
        card.addView(closeOverlayBtn, closeLp);

        outer.addView(
            card,
            new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        );
        scroll.addView(outer);
        return scroll;
    }

    private EditText styleInput(String hint) {
        EditText et = new EditText(this);
        et.setHint(hint);
        et.setHintTextColor(Color.parseColor("#64748B"));
        et.setTextColor(Color.parseColor("#F8FAFC"));
        et.setTextSize(14f);
        et.setSingleLine(true);
        et.setPadding(dp(12), dp(11), dp(12), dp(11));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#1E293B"));
        bg.setCornerRadius(dp(10));
        bg.setStroke(dp(1), Color.parseColor("#334155"));
        et.setBackground(bg);
        return et;
    }

    private void smartPasteFromClipboard() {
        ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm == null || !cm.hasPrimaryClip() || cm.getPrimaryClip() == null || cm.getPrimaryClip().getItemCount() == 0) {
            showSetupPanel("剪贴板为空，请先复制连接链接或地址", true);
            return;
        }
        CharSequence cs = cm.getPrimaryClip().getItemAt(0).coerceToText(this);
        String text = cs != null ? cs.toString().trim() : "";
        if (text.isEmpty()) {
            showSetupPanel("剪贴板中没有文本内容", true);
            return;
        }
        applySmartText(text);
        showSetupPanel("已从剪贴板填入，点击下方「保存并连接」即可", false);
    }

    private void parseCombinedInputIfNeeded() {
        String raw = urlInput.getText().toString().trim();
        if (raw.contains("?token=") || raw.contains("\n") || raw.contains("口令")) {
            applySmartText(raw);
        }
    }

    private void applySmartText(String text) {
        // 提取 URL（支持 https://xxx/?token=pa_xxx 或多行文本）
        java.util.regex.Matcher urlMatcher = java.util.regex.Pattern
            .compile("(https?://[^\\s\"'<>]+)")
            .matcher(text);
        if (urlMatcher.find()) {
            String fullUrl = urlMatcher.group(1);
            try {
                Uri uri = Uri.parse(fullUrl);
                String qTok = uri.getQueryParameter("token");
                if (qTok != null && !qTok.isEmpty()) {
                    tokInput.setText(qTok);
                }
                String cleanBase = uri.getScheme() + "://" + uri.getAuthority();
                urlInput.setText(cleanBase);
            } catch (Exception ignored) {
                urlInput.setText(fullUrl);
            }
        } else {
            urlInput.setText(normalizeServerUrl(text));
        }

        java.util.regex.Matcher tokMatcher = java.util.regex.Pattern
            .compile("(pa_[a-zA-Z0-9_-]{6,})")
            .matcher(text);
        if (tokMatcher.find()) {
            tokInput.setText(tokMatcher.group(1));
        }
    }

    private String normalizeServerUrl(String raw) {
        if (raw == null) return "";
        String s = raw.trim().replaceAll("^地址[:：]\\s*", "").trim();
        if (s.isEmpty()) return "";
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            if (s.contains(".trycloudflare.com") || s.contains(".ngrok") || (!s.matches("^[0-9.]+(:\\d+)?$") && !s.contains(":"))) {
                s = "https://" + s;
            } else {
                s = "http://" + s;
            }
        }
        try {
            Uri u = Uri.parse(s);
            if (u.getScheme() != null && u.getAuthority() != null) {
                return u.getScheme() + "://" + u.getAuthority();
            }
        } catch (Exception ignored) {}
        return s.replaceAll("/+$", "");
    }

    private void showSetupPanel(String message, boolean isError) {
        setupOverlay.setVisibility(View.VISIBLE);
        statusHint.setText(message);
        statusHint.setTextColor(Color.parseColor(isError ? "#F59E0B" : "#94A3B8"));
        connectBtn.setEnabled(true);
        connectBtn.setText("保存并连接");
        closeOverlayBtn.setVisibility(hasConnectedOnce ? View.VISIBLE : View.GONE);
    }

    private void attemptConnect(String rawUrl, String rawTok) {
        final String base = normalizeServerUrl(rawUrl);
        final String tok = rawTok == null ? "" : rawTok.trim().replaceAll("^口令[:：]\\s*", "").trim();

        if (base.isEmpty()) {
            showSetupPanel("请先填写服务地址（如 https://xxxx.trycloudflare.com）", true);
            return;
        }
        final String target = !tok.isEmpty() ? base + "/?token=" + Uri.encode(tok) : base + "/";
        final int generation = connectGeneration.incrementAndGet();
        if (webView != null) webView.removeCallbacks(reconnectTask);
        activeBase = base;
        activeTarget = target;
        showingCachedShell = false;
        shellRendered = false;
        pageReady = false;
        realLoadPending = false;
        mainFrameFailed = false;
        authRejected = false;

        urlInput.setText(base);
        tokInput.setText(tok);
        prefs().edit()
            .putString("server_url", base)
            .putString("server_token", tok)
            .apply();

        setupOverlay.setVisibility(View.VISIBLE);
        connectBtn.setEnabled(false);
        connectBtn.setText("正在连接校验…");
        statusHint.setTextColor(Color.parseColor("#2DD4BF"));
        statusHint.setText("正在连接 " + base + " …");

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                URL checkUrl = new URL(base + "/connection");
                conn = (HttpURLConnection) checkUrl.openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(7000);
                conn.setReadTimeout(7000);
                if (!tok.isEmpty()) {
                    conn.setRequestProperty("Authorization", "Bearer " + tok);
                }
                final int code = conn.getResponseCode();
                if (code == 401) {
                    runOnUiThread(() -> {
                        if (generation != connectGeneration.get()) return;
                        authRejected = true;
                        connectGeneration.incrementAndGet();
                        if (webView != null) webView.removeCallbacks(reconnectTask);
                        showSetupPanel("❌ 已连上服务器，但访问口令（Token）不匹配，请核对口令", true);
                    });
                    return;
                }
                if (code >= 200 && code < 400) {
                    runOnUiThread(() -> {
                        if (generation != connectGeneration.get()) return;
                        beginRealLoad(generation);
                    });
                    return;
                }
                runOnUiThread(() -> handleConnectFailure(generation, base,
                    "❌ 服务器返回异常状态 HTTP " + code));
            } catch (Exception e) {
                final String reason = e.getClass().getSimpleName()
                    + (e.getMessage() != null ? " (" + e.getMessage() + ")" : "");
                runOnUiThread(() -> handleConnectFailure(generation, base,
                    "❌ 无法连上 " + base + "\n原因：" + reason
                    + "\n\n公司 Wi-Fi 通常禁止手机直连电脑内网 IP（10.x.x.x），请改填 Mac 端『⚡ 模型与连接』顶部的 https://...trycloudflare.com 公网穿透地址。"));
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();

        // P22 弱网兜底：从发起连接起 2.5s 内真实页面仍未就绪，就先展示本地缓存壳并重连
        webView.postDelayed(() -> {
            if (generation != connectGeneration.get() || pageReady || showingCachedShell) return;
            if (tryShowCachedShell(generation)) scheduleReconnect();
        }, OFFLINE_SHELL_TIMEOUT_MS);
    }

    /** P22：真正的页面加载（首次或缓存壳展示后的重连） */
    private void beginRealLoad(int generation) {
        if (webView == null || generation != connectGeneration.get()) return;
        String target = activeTarget;
        if (target == null) return;
        hasConnectedOnce = true;
        pageReady = false;
        mainFrameFailed = false;
        // 缓存壳仍在屏幕上时，此次 loadUrl 是重试：它的 onPageFinished 才允许接替
        realLoadPending = showingCachedShell;
        connectBtn.setEnabled(true);
        connectBtn.setText("保存并连接");
        setupOverlay.setVisibility(View.GONE);
        webView.loadUrl(target);
        syncKeepAliveServiceState();
    }

    /** P22：/connection 校验失败时，有可用缓存则保留缓存壳并重试，否则沿用设置面板错误提示 */
    private void handleConnectFailure(int generation, String base, String message) {
        if (generation != connectGeneration.get()) return;
        if (!pageReady && tryShowCachedShell(generation)) {
            scheduleReconnect();
        } else {
            showSetupPanel(message, true);
        }
    }

    private void scheduleReconnect() {
        if (webView == null || !showingCachedShell || pageReady) return;
        webView.removeCallbacks(reconnectTask);
        webView.postDelayed(reconnectTask, RECONNECT_INTERVAL_MS);
    }

    /** P22：缓存壳展示期间的自动重连（主线程），重新加载真实页面，失败会再次排期 */
    private void retryRealPage() {
        if (webView == null || !showingCachedShell || pageReady || realLoadPending) return;
        int generation = connectGeneration.get();
        if (generation <= 0) return;
        beginRealLoad(generation);
    }

    /** P22：把当前 page 顶层 HTML 快照持久化，供弱网时优先展示 */
    private void cacheHtmlSnapshot(String url) {
        // 只有已确认真实页面加载成功、且当前不在缓存壳/错误页时才允许取快照
        if (webView == null || showingCachedShell || !pageReady || mainFrameFailed) return;
        if (url == null || !(url.startsWith("http://") || url.startsWith("https://"))) return;
        String current = webView.getUrl();
        if (current == null || current.startsWith("about:") || current.startsWith("data:")) return;
        webView.evaluateJavascript(
            "(function(){try{return document.documentElement.outerHTML;}catch(e){return ''}})()",
            value -> {
                if (showingCachedShell || !pageReady || mainFrameFailed) return;
                if (value == null || value.length() < 200) return;
                String html = unescapeJsString(value);
                // 坏编码/非文档内容绝不写回，避免一次异常回调污染后续所有弱网启动
                if (html == null || !looksLikeHtmlDocument(html)) return;
                prefs().edit()
                    .putString(PREF_CACHED_HTML, html)
                    .putString(PREF_CACHED_HTML_URL, url)
                    .apply();
                lastSuccessfulLoadAt = System.currentTimeMillis();
            }
        );
    }

    /** P22：加载本地快照壳（含重连状态条），并在 pageReady 前展示 */
    private void renderCachedShell(String originalUrl) {
        if (webView == null || originalUrl == null) return;
        String cached = prefs().getString(PREF_CACHED_HTML, null);
        if (!looksLikeHtmlDocument(cached)) return;
        // loadData 触发的 onPageFinished 不是真实页面；pageReady 保持 false 等待重连结果
        showingCachedShell = true;
        realLoadPending = false;
        shellRendered = true;
        // 快照是已渲染的 DOM；壳里不能再执行页面脚本，否则 SPA 会在旧 DOM 上二次挂载
        // （出现重复的导航/输入框），还会在离线时发请求。去掉脚本后壳只作只读展示。
        String shell = cached.replaceAll("(?is)<script\\b[^>]*>.*?</script\\s*>", "");
        shell = shell.replace(
            "</body>",
            "<div style='position:fixed;top:0;left:0;right:0;background:#b45309;color:#fff;padding:8px 12px;font-size:13px;z-index:99999;text-align:center'>弱网缓存页面 · 正在重连服务器…</div></body>"
        );
        webView.loadDataWithBaseURL(originalUrl, shell, "text/html", "utf-8", null);
    }

    private boolean looksLikeHtmlDocument(String html) {
        if (html == null || html.length() < 200) return false;
        String lower = html.toLowerCase(Locale.ROOT);
        return lower.contains("<html") && lower.contains("</body>");
    }

    private boolean hasUsableCacheFor(String originalUrl) {
        if (originalUrl == null || originalUrl.isEmpty()) return false;
        if (!looksLikeHtmlDocument(prefs().getString(PREF_CACHED_HTML, null))) return false;
        String cachedUrl = prefs().getString(PREF_CACHED_HTML_URL, null);
        if (cachedUrl == null) return false;
        try {
            Uri cached = Uri.parse(cachedUrl);
            Uri target = Uri.parse(originalUrl);
            String cachedScheme = cached.getScheme();
            String targetScheme = target.getScheme();
            String cachedAuthority = cached.getAuthority();
            String targetAuthority = target.getAuthority();
            return cachedScheme != null && targetScheme != null
                && cachedScheme.equalsIgnoreCase(targetScheme)
                && cachedAuthority != null && targetAuthority != null
                && cachedAuthority.equalsIgnoreCase(targetAuthority);
        } catch (Exception ignored) {
            return false;
        }
    }

    /** 仅当当前尝试仍有有效缓存时展示壳；返回是否展示成功 */
    private boolean tryShowCachedShell(int generation) {
        if (generation != connectGeneration.get()) return false;
        if (showingCachedShell || pageReady) return showingCachedShell;
        String target = activeTarget;
        if (!hasUsableCacheFor(target)) return false;
        renderCachedShell(target);
        if (showingCachedShell) setupOverlay.setVisibility(View.GONE);
        return showingCachedShell;
    }

    private String unescapeJsString(String jsonStr) {
        if (jsonStr == null) return null;
        // evaluateJavascript 返回的是完整 JSON 值；用框架自带的 JSON 解析正确处理
        // Unicode 转义（含 HTML 的尖括号/与号）、代理对、斜杠与反斜杠，避免把转义文本当 HTML。
        try {
            Object value = new org.json.JSONTokener(jsonStr).nextValue();
            return value instanceof String ? (String) value : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private void hideKeyboard() {
        View v = getCurrentFocus();
        if (v != null) {
            InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null) imm.hideSoftInputFromWindow(v.getWindowToken(), 0);
        }
    }

    private int dp(int v) {
        float density = getResources().getDisplayMetrics().density;
        return Math.round(v * density);
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_PICK_IMAGE) {
            ValueCallback<Uri[]> cb = fileUploadCallback;
            fileUploadCallback = null;
            if (cb == null) return;
            if (resultCode != RESULT_OK || data == null) {
                cb.onReceiveValue(null);
                return;
            }
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                Uri[] uris = new Uri[clip.getItemCount()];
                for (int i = 0; i < clip.getItemCount(); i++) {
                    uris[i] = clip.getItemAt(i).getUri();
                }
                cb.onReceiveValue(uris);
            } else if (data.getData() != null) {
                cb.onReceiveValue(new Uri[] { data.getData() });
            } else {
                cb.onReceiveValue(null);
            }
        } else if (requestCode == REQ_VOICE_INPUT && resultCode == RESULT_OK && data != null) {
            ArrayList<String> results = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (results != null && !results.isEmpty() && webView != null) {
                String spoken = results.get(0)
                    .replace("\\", "\\\\")
                    .replace("'", "\\'")
                    .replace("\n", " ");
                webView.evaluateJavascript(
                    "window.__onAndroidVoiceResult && window.__onAndroidVoiceResult('" + spoken + "');",
                    null
                );
            }
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (setupOverlay != null && setupOverlay.getVisibility() == View.VISIBLE && hasConnectedOnce) {
            setupOverlay.setVisibility(View.GONE);
            return;
        }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            moveTaskToBack(true);
        }
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager mgr = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (mgr != null) {
                NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "PocketAgent 提醒与远程审批",
                    NotificationManager.IMPORTANCE_DEFAULT
                );
                mgr.createNotificationChannel(ch);
            }
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQ_POST_NOTIF);
            }
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureIncomingIntent(intent, true);
        if (pageReady) flushPendingNativeDispatch();
    }

    @Override
    protected void onResume() {
        super.onResume();
        PocketKeepAliveService.appInForeground = true;
    }

    @Override
    protected void onPause() {
        PocketKeepAliveService.appInForeground = false;
        super.onPause();
    }

    private void captureIncomingIntent(Intent intent, boolean reconnectNow) {
        if (intent == null) return;
        String targetTh = intent.getStringExtra(PocketKeepAliveService.EXTRA_TARGET_THREAD);
        if (targetTh != null && !targetTh.trim().isEmpty()) {
            pendingTargetThread = targetTh.trim();
        }
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            String txt = intent.getStringExtra(Intent.EXTRA_TEXT);
            String subj = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            if (txt != null && !txt.trim().isEmpty()) {
                pendingSharedText = (subj != null && !subj.trim().isEmpty() && !txt.contains(subj))
                    ? (subj.trim() + "\n" + txt.trim())
                    : txt.trim();
            }
            // P22：处理富媒体（图片 / PDF / Word / Excel / PPT）分享
            Uri streamUri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (streamUri == null && intent.getClipData() != null && intent.getClipData().getItemCount() > 0) {
                streamUri = intent.getClipData().getItemAt(0).getUri();
            }
            if (streamUri != null) {
                handleSharedStreamUri(streamUri, intent.getType());
            }
        } else if (Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            Uri data = intent.getData();
            if ("pocketagent".equals(data.getScheme()) && "connect".equals(data.getHost())) {
                String qUrl = data.getQueryParameter("url");
                String qTok = data.getQueryParameter("token");
                if (qUrl != null && !qUrl.trim().isEmpty()) {
                    String cleanUrl = qUrl.trim();
                    String cleanTok = qTok != null ? qTok.trim() : "";
                    prefs().edit()
                        .putString("server_url", cleanUrl)
                        .putString("server_token", cleanTok)
                        .apply();
                    if (urlInput != null) urlInput.setText(cleanUrl);
                    if (tokInput != null) tokInput.setText(cleanTok);
                    if (reconnectNow) attemptConnect(cleanUrl, cleanTok);
                }
            }
        }
    }

    /** P22：根据分享的 Uri 与 mime 类型分别压缩图片或读取文档字节流 */
    private void handleSharedStreamUri(final Uri uri, final String mimeHint) {
        new Thread(() -> {
            try {
                String mime = mimeHint;
                if (mime == null || mime.isEmpty()) {
                    mime = getContentResolver().getType(uri);
                }
                if (mime == null) mime = "";
                if (mime.startsWith("image/")) {
                    // 图片：先按 EXIF 摆正并缩至长边 <= 1600px，再编码 JPEG 质量 82，防 OOM
                    Bitmap bmp = decodeSampledBitmap(uri, 1600);
                    if (bmp == null) {
                        postShareError("图片读取或解码失败，请换一张图片重试");
                        return;
                    }
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    boolean compressed = bmp.compress(Bitmap.CompressFormat.JPEG, 82, baos);
                    bmp.recycle();
                    byte[] bytes = baos.toByteArray();
                    if (!compressed || bytes.length == 0) {
                        postShareError("图片压缩失败，请换一张图片重试");
                        return;
                    }
                    String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
                    synchronized (pendingShareLock) {
                        pendingSharedImageBase64 = b64;
                        pendingSharedImageMime = "image/jpeg";
                    }
                    // 热启动时页面已就绪，onNewIntent 会早于后台解码返回；完成后主动回主线程派发
                    runOnUiThread(() -> flushPendingNativeDispatch());
                } else if (
                    "application/pdf".equals(mime)
                        || "application/msword".equals(mime)
                        || "application/vnd.openxmlformats-officedocument.wordprocessingml.document".equals(mime)
                        || "application/vnd.ms-excel".equals(mime)
                        || "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".equals(mime)
                        || "application/vnd.ms-powerpoint".equals(mime)
                        || "application/vnd.openxmlformats-officedocument.presentationml.presentation".equals(mime)
                ) {
                    // 文档：原始字节流读入（限制 8MB）
                    byte[] bytes;
                    try {
                        bytes = readUriBytes(uri, 8 * 1024 * 1024);
                    } catch (ShareReadException e) {
                        postShareError(e.getMessage());
                        return;
                    }
                    String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
                    String name = guessFileName(uri, mime);
                    synchronized (pendingShareLock) {
                        pendingSharedDocBase64 = b64;
                        pendingSharedDocName = name;
                    }
                    // 同上：原生已读完全部字节后立即通知已就绪的页面，不依赖再次 onNewIntent
                    runOnUiThread(() -> flushPendingNativeDispatch());
                }
            } catch (Exception e) {
                postShareError("处理分享内容时出错，请重试");
            }
        }).start();
    }

    /** 原生分享失败时记录一条面向用户的提示，并尝试派发给页面 */
    private void postShareError(String message) {
        synchronized (pendingShareLock) {
            pendingSharedError = message;
        }
        runOnUiThread(() -> flushPendingNativeDispatch());
    }

    private static final class ShareReadException extends Exception {
        ShareReadException(String message) {
            super(message);
        }
    }

    /** 从 Uri 读取最多 maxBytes 字节；区分超限与读取失败，便于给出可操作反馈 */
    private byte[] readUriBytes(Uri uri, int maxBytes) throws ShareReadException {
        try (InputStream in = getContentResolver().openInputStream(uri);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            if (in == null) throw new ShareReadException("无法读取分享的文档，请重新分享");
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                if (total + n > maxBytes) throw new ShareReadException("文档超过 8MB 上限，暂不支持分享");
                out.write(buf, 0, n);
                total += n;
            }
            return out.toByteArray();
        } catch (ShareReadException e) {
            throw e;
        } catch (Exception e) {
            throw new ShareReadException("无法读取分享的文档，请重新分享");
        }
    }

    /** 读取 EXIF Orientation；无 EXIF、格式不支持或读取失败都按正常方向处理 */
    private int readExifOrientation(Uri uri) {
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            if (in == null) return ExifInterface.ORIENTATION_NORMAL;
            int orientation = new ExifInterface(in).getAttributeInt(
                ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL
            );
            return orientation;
        } catch (Exception e) {
            return ExifInterface.ORIENTATION_NORMAL;
        }
    }

    /** 按 EXIF 方向摆正，并精确缩至长边 <= maxPx（不放大）；防 OOM，不丢失宽高比 */
    private Bitmap decodeSampledBitmap(Uri uri, int maxPx) {
        try {
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                BitmapFactory.decodeStream(in, null, opts);
            }
            if (opts.outWidth <= 0 || opts.outHeight <= 0) return null;
            int longEdge = Math.max(opts.outWidth, opts.outHeight);
            int sample = 1;
            // 取仍不小于目标长边的最大 2 的幂采样，随后用 Matrix 精确缩放，避免只缩到 maxPx 的 1~2 倍
            while (longEdge / (sample * 2) >= maxPx) sample *= 2;
            BitmapFactory.Options decodeOpts = new BitmapFactory.Options();
            decodeOpts.inSampleSize = sample;
            Bitmap bmp;
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                bmp = BitmapFactory.decodeStream(in, null, decodeOpts);
            }
            if (bmp == null) return null;

            int orientation = readExifOrientation(uri);
            Bitmap oriented = bmp;
            Matrix matrix = new Matrix();
            switch (orientation) {
                case ExifInterface.ORIENTATION_FLIP_HORIZONTAL:
                    matrix.setScale(-1f, 1f);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_180:
                    matrix.setRotate(180f);
                    break;
                case ExifInterface.ORIENTATION_FLIP_VERTICAL:
                    matrix.setScale(1f, -1f);
                    break;
                case ExifInterface.ORIENTATION_TRANSPOSE:
                    matrix.setRotate(90f);
                    matrix.postScale(-1f, 1f);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_90:
                    matrix.setRotate(90f);
                    break;
                case ExifInterface.ORIENTATION_TRANSVERSE:
                    matrix.setRotate(-90f);
                    matrix.postScale(-1f, 1f);
                    break;
                case ExifInterface.ORIENTATION_ROTATE_270:
                    matrix.setRotate(-90f);
                    break;
                default:
                    break;
            }
            if (!matrix.isIdentity()) {
                oriented = Bitmap.createBitmap(bmp, 0, 0, bmp.getWidth(), bmp.getHeight(), matrix, true);
                if (oriented != bmp) bmp.recycle();
            }
            int w = oriented.getWidth();
            int h = oriented.getHeight();
            int outLong = Math.max(w, h);
            if (outLong > maxPx) {
                float ratio = (float) maxPx / (float) outLong;
                int outW = Math.max(1, Math.round(w * ratio));
                int outH = Math.max(1, Math.round(h * ratio));
                Bitmap scaled = Bitmap.createScaledBitmap(oriented, outW, outH, true);
                if (scaled != oriented) oriented.recycle();
                oriented = scaled;
            }
            return oriented;
        } catch (Exception e) {
            return null;
        }
    }

    /** 根据 Uri 推断文件名 */
    private String guessFileName(Uri uri, String mime) {
        String name = null;
        try {
            android.database.Cursor c = getContentResolver().query(
                uri, null, null, null, null
            );
            if (c != null) {
                int idx = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME);
                if (idx >= 0 && c.moveToFirst()) name = c.getString(idx);
                c.close();
            }
        } catch (Exception ignored) {}
        if (name == null || name.isEmpty()) {
            String ext = ".bin";
            if (mime != null) {
                if (mime.contains("pdf")) ext = ".pdf";
                else if (mime.contains("word")) ext = ".docx";
                else if (mime.contains("excel") || mime.contains("spreadsheet")) ext = ".xlsx";
                else if (mime.contains("powerpoint") || mime.contains("presentation")) ext = ".pptx";
            }
            name = "shared" + ext;
        }
        return name;
    }

    private void flushPendingNativeDispatch() {
        if (webView == null || !pageReady) return;
        if (pendingTargetThread != null) {
            String escTh = escapeJsSingleQuoted(pendingTargetThread);
            pendingTargetThread = null;
            webView.evaluateJavascript(
                "window.PocketApp && window.PocketApp.selectThread('" + escTh + "');",
                null
            );
        }
        if (pendingSharedText != null) {
            String esc = pendingSharedText
                .replace("\\", "\\\\")
                .replace("'", "\\'")
                .replace("\r", "")
                .replace("\n", "\\n");
            pendingSharedText = null;
            webView.evaluateJavascript(
                "window.__onAndroidShareText && window.__onAndroidShareText('" + esc + "');",
                null
            );
        }
        // P22：派发生成的图片（base64 + mime）
        synchronized (pendingShareLock) {
            if (pendingSharedImageBase64 != null && pendingSharedImageMime != null) {
                final String b64 = pendingSharedImageBase64;
                final String mime = pendingSharedImageMime;
                pendingSharedImageBase64 = null;
                pendingSharedImageMime = null;
                webView.evaluateJavascript(
                    "window.__onAndroidShareImage && window.__onAndroidShareImage('" + escapeJsSingleQuoted(mime) + "', '" + b64 + "');",
                    null
                );
            }
            // P22：派生文档（base64 + 文件名）
            if (pendingSharedDocBase64 != null && pendingSharedDocName != null) {
                final String b64 = pendingSharedDocBase64;
                final String name = escapeJsSingleQuoted(pendingSharedDocName);
                pendingSharedDocBase64 = null;
                pendingSharedDocName = null;
                webView.evaluateJavascript(
                    "window.__onAndroidShareDocument && window.__onAndroidShareDocument('" + name + "', '" + b64 + "');",
                    null
                );
            }
            if (pendingSharedError != null) {
                final String msg = escapeJsSingleQuoted(pendingSharedError);
                pendingSharedError = null;
                webView.evaluateJavascript(
                    "window.__onAndroidShareError && window.__onAndroidShareError('" + msg + "');",
                    null
                );
            }
        }
    }

    /** 生成可安全嵌入 evaluateJavascript 单引号字面量的文本（含换行、U+2028/U+2029、NUL） */
    private static String escapeJsSingleQuoted(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace("\r", "\\r")
            .replace("\n", "\\n")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
            .replace("\u0000", "\\u0000");
    }

    private void syncKeepAliveServiceState() {
        boolean enabled = prefs().getBoolean("keep_alive", true);
        String base = prefs().getString("server_url", "");
        Intent svc = new Intent(this, PocketKeepAliveService.class);
        if (enabled && base != null && !base.trim().isEmpty()) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(svc);
                } else {
                    startService(svc);
                }
            } catch (Exception ignored) {}
        } else {
            stopService(svc);
        }
    }

    public final class AndroidHostBridge {
        @JavascriptInterface
        public void postNotification(String title, String body) {
            NotificationManager mgr = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (mgr == null) return;
            Intent intent = new Intent(MainActivity.this, MainActivity.class);
            intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent pending = PendingIntent.getActivity(
                MainActivity.this,
                0,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
            Notification notification = new Notification.Builder(MainActivity.this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_popup_reminder)
                .setContentTitle(title != null ? title : "PocketAgent")
                .setContentText(body != null ? body : "")
                .setAutoCancel(true)
                .setContentIntent(pending)
                .build();
            mgr.notify(notifyIdSeq.incrementAndGet(), notification);
        }

        @JavascriptInterface
        public void openConfig() {
            runOnUiThread(() -> showSetupPanel("修改服务连接地址或口令", false));
        }

        @JavascriptInterface
        public boolean isKeepAliveEnabled() {
            return prefs().getBoolean("keep_alive", true);
        }

        @JavascriptInterface
        public void setKeepAliveEnabled(final boolean enabled) {
            prefs().edit().putBoolean("keep_alive", enabled).apply();
            runOnUiThread(() -> syncKeepAliveServiceState());
        }

        @JavascriptInterface
        public boolean startVoiceInput() {
            try {
                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "zh-CN");
                intent.putExtra(RecognizerIntent.EXTRA_PROMPT, "请说出你的指令或待办…");
                startActivityForResult(intent, REQ_VOICE_INPUT);
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public void speakText(final String text) {
            if (text == null || text.trim().isEmpty()) return;
            final String clean = text.trim();
            runOnUiThread(() -> {
                if (tts == null) {
                    pendingTtsText = clean;
                    ttsReady = false;
                    tts = new TextToSpeech(MainActivity.this, status -> {
                        if (status == TextToSpeech.SUCCESS) {
                            int langResult = tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                            if (langResult == TextToSpeech.LANG_MISSING_DATA
                                || langResult == TextToSpeech.LANG_NOT_SUPPORTED) {
                                // 中文语音包缺失 → 通知 JS 弹出提示
                                ttsReady = false;
                                notifyTtsError("missing_language");
                                return;
                            }
                            ttsReady = true;
                            // 设置完成回调，朗读结束通知 JS
                            tts.setOnUtteranceProgressListener(new android.speech.tts.UtteranceProgressListener() {
                                @Override
                                public void onStart(String utteranceId) {}

                                @Override
                                public void onDone(String utteranceId) {
                                    runOnUiThread(() -> notifyTtsDone());
                                }

                                @Override
                                public void onError(String utteranceId) {
                                    runOnUiThread(() -> notifyTtsError("speak_error"));
                                }
                            });
                            // 播放排队文本
                            if (pendingTtsText != null) {
                                tts.speak(pendingTtsText, TextToSpeech.QUEUE_FLUSH, null, "pa_tts");
                                pendingTtsText = null;
                            }
                        } else {
                            ttsReady = false;
                            notifyTtsError("init_failed_" + status);
                        }
                    });
                } else if (ttsReady) {
                    tts.speak(clean, TextToSpeech.QUEUE_FLUSH, null, "pa_tts");
                } else {
                    // tts 已创建但未就绪（仍在初始化），覆盖排队
                    pendingTtsText = clean;
                }
            });
        }

        @JavascriptInterface
        public void stopSpeak() {
            runOnUiThread(() -> {
                if (tts != null) tts.stop();
                pendingTtsText = null;
            });
        }

        /** 通知 JS 朗读结束（按钮重置） */
        private void notifyTtsDone() {
            if (webView != null) {
                webView.evaluateJavascript(
                    "window.__onAndroidTtsDone && window.__onAndroidTtsDone();",
                    null
                );
            }
        }

        /** 通知 JS TTS 错误 */
        private void notifyTtsError(String reason) {
            if (webView != null) {
                webView.evaluateJavascript(
                    "window.__onAndroidTtsError && window.__onAndroidTtsError('" + reason + "');",
                    null
                );
            }
        }

        @JavascriptInterface
        public void shareText(final String title, final String content) {
            runOnUiThread(() -> {
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("text/markdown");
                send.putExtra(Intent.EXTRA_SUBJECT, title != null ? title : "PocketAgent 会话导出");
                send.putExtra(Intent.EXTRA_TEXT, content != null ? content : "");
                startActivity(Intent.createChooser(send, "分享或保存会话记录"));
            });
        }
    }

    @Override
    protected void onDestroy() {
        connectGeneration.incrementAndGet();
        if (webView != null) {
            webView.removeCallbacks(reconnectTask);
            webView.stopLoading();
        }
        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
        ttsReady = false;
        pendingTtsText = null;
        super.onDestroy();
    }
}
