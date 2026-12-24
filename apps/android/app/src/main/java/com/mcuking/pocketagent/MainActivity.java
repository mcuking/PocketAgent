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
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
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
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;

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
    private final AtomicInteger notifyIdSeq = new AtomicInteger(1000);
    private boolean hasConnectedOnce = false;
    private boolean pageReady = false;
    private String pendingSharedText = null;
    private String pendingTargetThread = null;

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
                pageReady = true;
                flushPendingNativeDispatch();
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
                    showSetupPanel("页面加载中断（" + desc + "），请检查网络或更新穿透地址", true);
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
                    runOnUiThread(() -> showSetupPanel("❌ 已连上服务器，但访问口令（Token）不匹配，请核对口令", true));
                    return;
                }
                if (code >= 200 && code < 400) {
                    final String target = !tok.isEmpty() ? base + "/?token=" + Uri.encode(tok) : base + "/";
                    runOnUiThread(() -> {
                        hasConnectedOnce = true;
                        pageReady = false;
                        connectBtn.setEnabled(true);
                        connectBtn.setText("保存并连接");
                        setupOverlay.setVisibility(View.GONE);
                        webView.loadUrl(target);
                        syncKeepAliveServiceState();
                    });
                    return;
                }
                runOnUiThread(() -> showSetupPanel("❌ 服务器返回异常状态 HTTP " + code, true));
            } catch (Exception e) {
                final String reason = e.getClass().getSimpleName()
                    + (e.getMessage() != null ? " (" + e.getMessage() + ")" : "");
                runOnUiThread(() -> showSetupPanel(
                    "❌ 无法连上 " + base + "\n原因：" + reason
                    + "\n\n公司 Wi-Fi 通常禁止手机直连电脑内网 IP（10.x.x.x），请改填 Mac 端『⚡ 模型与连接』顶部的 https://...trycloudflare.com 公网穿透地址。",
                    true
                ));
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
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

    private void flushPendingNativeDispatch() {
        if (webView == null || !pageReady) return;
        if (pendingTargetThread != null) {
            String escTh = pendingTargetThread.replace("\\", "\\\\").replace("'", "\\'");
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
            runOnUiThread(() -> {
                if (tts == null) {
                    tts = new TextToSpeech(MainActivity.this, status -> {
                        if (status == TextToSpeech.SUCCESS) {
                            tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                            ttsReady = true;
                            tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "pa_tts");
                        }
                    });
                } else if (ttsReady) {
                    tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "pa_tts");
                }
            });
        }

        @JavascriptInterface
        public void stopSpeak() {
            runOnUiThread(() -> {
                if (tts != null) tts.stop();
            });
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
        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
        super.onDestroy();
    }
}
