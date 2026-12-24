package com.mcuking.pocketagent;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * PocketAgent 锁屏后台守护推送服务（P18）
 *
 * 解决国内手机锁屏或切微信后系统冻结 WebView 导致收不到定时提醒、早晚简报与远程审批卡片的问题：
 *  1. 以极低功耗前台服务常驻（静默状态栏通道 IMPORTANCE_LOW，无打扰提示音）；
 *  2. 每 12 秒通过原生 HttpURLConnection 增量拉取 `/notifications?since=...`（仅百字节开销）；
 *  3. 当手机锁屏或 App 处于后台时，发现新提醒/审批/后台任务回复立即走 IMPORTANCE_HIGH 高优震动通道唤醒通知栏。
 */
public final class PocketKeepAliveService extends Service {

    public static final String ACTION_STOP = "com.mcuking.pocketagent.STOP_KEEPALIVE";
    public static final String EXTRA_TARGET_THREAD = "target_thread";

    private static final String CH_BG = "pocketagent_keepalive_bg";
    private static final String CH_HIGH = "pocketagent_lock_alerts";
    private static final int FG_NOTIFICATION_ID = 9001;
    private static final long POLL_INTERVAL_MS = 12_000L;

    /** 由 MainActivity 维护当前是否在前台可见，避免看屏幕聊天时重复震动 */
    public static volatile boolean appInForeground = false;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean polling = new AtomicBoolean(false);
    private final AtomicInteger alertSeq = new AtomicInteger(2000);
    private volatile boolean stopped = false;
    private volatile long lastSince = 0L;

    private final Runnable pollTick = new Runnable() {
        @Override
        public void run() {
            if (stopped) return;
            triggerPollOnce();
            mainHandler.postDelayed(this, POLL_INTERVAL_MS);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannels();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            getSharedPreferences("pocketagent_prefs", Context.MODE_PRIVATE)
                .edit()
                .putBoolean("keep_alive", false)
                .apply();
            stopSelfSafely();
            return START_NOT_STICKY;
        }

        stopped = false;
        Notification fg = buildForegroundNotification();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(FG_NOTIFICATION_ID, fg, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(FG_NOTIFICATION_ID, fg);
        }

        mainHandler.removeCallbacks(pollTick);
        mainHandler.postDelayed(pollTick, 1500L);
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopped = true;
        mainHandler.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void stopSelfSafely() {
        stopped = true;
        mainHandler.removeCallbacksAndMessages(null);
        stopForeground(true);
        stopSelf();
    }

    private void ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager mgr = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (mgr == null) return;

        NotificationChannel bg = new NotificationChannel(
            CH_BG,
            "PocketAgent 后台常驻守护",
            NotificationManager.IMPORTANCE_LOW
        );
        bg.setDescription("保持后台低功耗连接以接收定时提醒与远程审批");
        bg.setShowBadge(false);
        mgr.createNotificationChannel(bg);

        NotificationChannel high = new NotificationChannel(
            CH_HIGH,
            "PocketAgent 锁屏提醒与远程审批",
            NotificationManager.IMPORTANCE_HIGH
        );
        high.setDescription("定时提醒到点、主动早报与敏感工具授权请求");
        high.enableVibration(true);
        high.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        mgr.createNotificationChannel(high);
    }

    private Notification buildForegroundNotification() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(
            this,
            1,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent stopIntent = new Intent(this, PocketKeepAliveService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(
            this,
            2,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification.Action stopAction = new Notification.Action.Builder(
            android.R.drawable.ic_menu_close_clear_cancel,
            "关闭后台守护",
            stopPi
        ).build();

        return new Notification.Builder(this, CH_BG)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle("PocketAgent 后台守护运行中")
            .setContentText("锁屏或切后台时仍可实时收到定时提醒与审批请求")
            .setOngoing(true)
            .setContentIntent(openPi)
            .addAction(stopAction)
            .build();
    }

    private void triggerPollOnce() {
        if (!polling.compareAndSet(false, true)) return;
        SharedPreferences sp = getSharedPreferences("pocketagent_prefs", Context.MODE_PRIVATE);
        final String base = sp.getString("server_url", "").trim();
        final String tok = sp.getString("server_token", "").trim();
        if (base.isEmpty()) {
            polling.set(false);
            return;
        }

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                long sinceArg = lastSince;
                URL url = new URL(base + "/notifications?since=" + sinceArg);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                if (!tok.isEmpty()) {
                    conn.setRequestProperty("Authorization", "Bearer " + tok);
                }
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) return;

                InputStream in = conn.getInputStream();
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[2048];
                int n;
                while ((n = in.read(buf)) != -1) bos.write(buf, 0, n);
                String raw = new String(bos.toByteArray(), StandardCharsets.UTF_8);

                JSONObject root = new JSONObject(raw);
                long srvTime = root.optLong("serverTime", System.currentTimeMillis());

                // 首次对齐基准水位线，不重放历史旧通知
                if (lastSince == 0L) {
                    lastSince = srvTime;
                    return;
                }

                JSONArray items = root.optJSONArray("items");
                long maxAt = lastSince;
                if (items != null) {
                    for (int i = 0; i < items.length(); i++) {
                        JSONObject it = items.optJSONObject(i);
                        if (it == null) continue;
                        long at = it.optLong("at", srvTime);
                        if (at > maxAt) maxAt = at;

                        String kind = it.optString("kind", "reply");
                        String title = it.optString("title", "PocketAgent");
                        String body = it.optString("body", "");
                        String threadId = it.optString("threadId", "default");

                        // 锁屏/后台时推送全部提醒、审批与回复；前台打开时仅对定时提醒和审批强震动提示
                        if (!appInForeground || "reminder".equals(kind) || "approval".equals(kind)) {
                            postHighPriorityAlert(title, body, threadId);
                        }
                    }
                }
                lastSince = Math.max(maxAt, srvTime);
            } catch (Exception ignored) {
                // 移动网络瞬断忽略，等下一个 12s 周期自愈
            } finally {
                if (conn != null) conn.disconnect();
                polling.set(false);
            }
        }).start();
    }

    private void postHighPriorityAlert(String title, String body, String threadId) {
        NotificationManager mgr = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (mgr == null) return;

        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        open.putExtra(EXTRA_TARGET_THREAD, threadId);
        int id = alertSeq.incrementAndGet();
        PendingIntent pi = PendingIntent.getActivity(
            this,
            id,
            open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification notif = new Notification.Builder(this, CH_HIGH)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new Notification.BigTextStyle().bigText(body))
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build();

        mgr.notify(id, notif);
    }
}
