package com.mcuking.pocketagent;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.concurrent.atomic.AtomicInteger;

public class MainActivity extends Activity {

    private static final String CHANNEL_ID = "pocketagent_alerts";
    private static final int REQ_PICK_IMAGE = 1001;
    private static final int REQ_POST_NOTIF = 1002;

    private WebView webView;
    private ValueCallback<Uri[]> fileUploadCallback;
    private final AtomicInteger notifyIdSeq = new AtomicInteger(1000);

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
            public void onReceivedError(
                WebView view,
                WebResourceRequest request,
                WebResourceError error
            ) {
                if (request != null && request.isForMainFrame()) {
                    String desc = error != null && error.getDescription() != null
                        ? error.getDescription().toString()
                        : "无法连接到服务";
                    renderConnectionError(desc);
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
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

        // 右下角轻量悬浮连接胶囊（随时切换 Mac 局域网 / Tailscale 地址）
        TextView connBadge = new TextView(this);
        connBadge.setText("⚙ 连接");
        connBadge.setTextSize(12f);
        connBadge.setTextColor(Color.parseColor("#E2E8F0"));
        int padH = dp(10);
        int padV = dp(6);
        connBadge.setPadding(padH, padV, padH, padV);
        GradientDrawable pillBg = new GradientDrawable();
        pillBg.setColor(Color.parseColor("#CC1E293B"));
        pillBg.setCornerRadius(dp(99));
        pillBg.setStroke(dp(1), Color.parseColor("#334155"));
        connBadge.setBackground(pillBg);
        connBadge.setOnClickListener(v -> promptServerConfig(false));

        FrameLayout.LayoutParams badgeLp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            FrameLayout.LayoutParams.WRAP_CONTENT
        );
        badgeLp.gravity = Gravity.BOTTOM | Gravity.END;
        badgeLp.bottomMargin = dp(126);
        badgeLp.rightMargin = dp(14);
        root.addView(connBadge, badgeLp);

        setContentView(root);

        String savedUrl = prefs().getString("server_url", "");
        if (savedUrl == null || savedUrl.trim().isEmpty()) {
            renderConnectionError("首次使用请配置你电脑上的 PocketAgent 地址");
            promptServerConfig(true);
        } else {
            loadPocketServer();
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
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            moveTaskToBack(true);
        }
    }

    private void loadPocketServer() {
        String rawUrl = prefs().getString("server_url", "");
        String token = prefs().getString("server_token", "");
        if (rawUrl == null || rawUrl.trim().isEmpty()) return;
        String base = rawUrl.trim().replaceAll("/+$", "");
        String tok = token == null ? "" : token.trim();
        String full = !tok.isEmpty() ? base + "/?token=" + Uri.encode(tok) : base + "/";
        webView.loadUrl(full);
    }

    private void renderConnectionError(String reason) {
        String current = prefs().getString("server_url", "尚未配置");
        String html = "<!doctype html><html><head><meta charset='utf-8'>"
            + "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            + "<style>body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;"
            + "justify-content:center;background:#0b1120;color:#f1f5f9;font-family:sans-serif;"
            + "padding:26px;text-align:center;box-sizing:border-box}"
            + "h3{margin:0 0 8px;font-size:18px}"
            + ".sub{color:#94a3b8;font-size:13.5px;line-height:1.65;max-width:340px}"
            + "code{background:#1e293b;padding:2px 6px;border-radius:5px;color:#2dd4bf}"
            + "button{margin-top:18px;padding:11px 22px;border-radius:11px;border:none;"
            + "background:#2dd4bf;color:#082f2c;font-weight:700;font-size:14px}</style></head>"
            + "<body><h3>连接 PocketAgent</h3>"
            + "<div class='sub'>当前地址：" + escape(current) + "<br/>状态：" + escape(reason)
            + "<br/><br/>在 Mac 顶部菜单栏点击 PocketAgent 图标 → <code>📱 手机局域网连接</code> 即可一键获取地址与口令。</div>"
            + "<button onclick='PocketAndroid.openConfig()'>配置地址与口令</button></body></html>";
        webView.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    private String escape(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }

    private void promptServerConfig(boolean force) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(22), dp(14), dp(22), dp(6));

        TextView l1 = new TextView(this);
        l1.setText("服务地址（Mac 局域网 IP 或 Tailscale 地址）");
        l1.setTextSize(12.5f);
        box.addView(l1);

        EditText urlInput = new EditText(this);
        urlInput.setHint("http://192.168.1.x:4318");
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setText(prefs().getString("server_url", "http://192.168.1.10:4318"));
        box.addView(urlInput);

        TextView l2 = new TextView(this);
        l2.setText("访问口令（Bearer Token，没有可留空）");
        l2.setTextSize(12.5f);
        l2.setPadding(0, dp(10), 0, 0);
        box.addView(l2);

        EditText tokInput = new EditText(this);
        tokInput.setHint("pa_...");
        tokInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        tokInput.setText(prefs().getString("server_token", ""));
        box.addView(tokInput);

        AlertDialog.Builder builder = new AlertDialog.Builder(this)
            .setTitle("连接 PocketAgent")
            .setView(box)
            .setCancelable(!force)
            .setPositiveButton("保存并连接", (d, w) -> {
                String url = urlInput.getText().toString().trim().replaceAll("/+$", "");
                String tok = tokInput.getText().toString().trim();
                prefs().edit()
                    .putString("server_url", url)
                    .putString("server_token", tok)
                    .apply();
                loadPocketServer();
            });
        if (!force) {
            builder.setNegativeButton("取消", null);
        }
        builder.show();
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
            runOnUiThread(() -> promptServerConfig(false));
        }
    }
}
