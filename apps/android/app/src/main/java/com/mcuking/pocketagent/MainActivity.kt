package com.mcuking.pocketagent

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private val notifyIdSeq = AtomicInteger(1000)

    private val prefs by lazy {
        getSharedPreferences("pocketagent_prefs", Context.MODE_PRIVATE)
    }

    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileUploadCallback ?: return@registerForActivityResult
        fileUploadCallback = null
        val data = result.data
        val uris: Array<Uri>? = when {
            result.resultCode != RESULT_OK || data == null -> null
            data.clipData != null -> {
                val count = data.clipData!!.itemCount
                Array(count) { i -> data.clipData!!.getItemAt(i).uri }
            }
            data.data != null -> arrayOf(data.data!!)
            else -> null
        }
        callback.onReceiveValue(uris)
    }

    private val notificationPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ -> }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ensureNotificationChannel()
        requestNotificationPermissionIfNeeded()

        val root = FrameLayout(this)
        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            addJavascriptInterface(AndroidHostBridge(), "PocketAndroid")
            webViewClient = object : WebViewClient() {
                override fun onReceivedError(
                    view: WebView,
                    request: WebResourceRequest,
                    error: WebResourceError
                ) {
                    if (request.isForMainFrame) {
                        renderConnectionError(error.description?.toString() ?: "无法连接服务器")
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    fileUploadCallback?.onReceiveValue(null)
                    fileUploadCallback = filePathCallback
                    val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "image/*"
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                    filePickerLauncher.launch(Intent.createChooser(intent, "选择图片或照片"))
                    return true
                }
            }
        }
        root.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )

        // 右下角悬浮连接配置小按钮（长按或断连时随时切服务器地址）
        val connBtn = ImageButton(this).apply {
            setImageResource(android.R.drawable.ic_menu_preferences)
            alpha = 0.65f
            setOnClickListener { promptServerConfig(force = true) }
        }
        val btnLp = FrameLayout.LayoutParams(108, 108).apply {
            gravity = Gravity.TOP or Gravity.END
            topMargin = 20
            marginEnd = 16
        }
        root.addView(connBtn, btnLp)

        setContentView(root)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else moveTaskToBack(true)
            }
        })

        val savedUrl = prefs.getString("server_url", "") ?: ""
        if (savedUrl.isBlank()) {
            promptServerConfig(force = true)
        } else {
            loadPocketServer()
        }
    }

    private fun loadPocketServer() {
        val rawUrl = (prefs.getString("server_url", "") ?: "").trim().trimEnd('/')
        val token = (prefs.getString("server_token", "") ?: "").trim()
        if (rawUrl.isEmpty()) return
        val full = if (token.isNotEmpty()) {
            "$rawUrl/?token=${Uri.encode(token)}"
        } else {
            "$rawUrl/"
        }
        webView.loadUrl(full)
    }

    private fun renderConnectionError(reason: String) {
        val current = prefs.getString("server_url", "未配置") ?: "未配置"
        val html = """
            <!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
            <style>body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;
            background:#0b1120;color:#f1f5f9;font-family:sans-serif;padding:24px;text-align:center}
            button{margin-top:14px;padding:10px 18px;border-radius:10px;border:none;background:#2dd4bf;color:#082f2c;font-weight:700;font-size:14px}
            .sub{color:#94a3b8;font-size:13px;margin-top:8px;line-height:1.6}</style></head>
            <body><h3>暂时连不上你的 PocketAgent</h3>
            <div class="sub">当前地址：$current<br/>原因：$reason<br/>请确认电脑端已运行 <code>pocketagent serve --host 0.0.0.0</code> 且在同一局域网或 Tailscale 网络下。</div>
            <button onclick="PocketAndroid.openConfig()">修改地址或重试</button></body></html>
        """.trimIndent()
        webView.loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
    }

    private fun promptServerConfig(force: Boolean) {
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(56, 36, 56, 12)
        }
        val urlInput = EditText(this).apply {
            hint = "例如 http://192.168.1.10:4318"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setText(prefs.getString("server_url", "http://192.168.1.10:4318"))
        }
        val tokenInput = EditText(this).apply {
            hint = "访问口令 Bearer Token（可选）"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setText(prefs.getString("server_token", ""))
        }
        container.addView(urlInput)
        container.addView(tokenInput)

        val dialog = AlertDialog.Builder(this)
            .setTitle("连接你的 PocketAgent 服务")
            .setView(container)
            .setCancelable(!force)
            .setPositiveButton("连接") { _, _ ->
                val url = urlInput.text.toString().trim().trimEnd('/')
                val tok = tokenInput.text.toString().trim()
                prefs.edit()
                    .putString("server_url", url)
                    .putString("server_token", tok)
                    .apply()
                loadPocketServer()
            }
        if (!force) {
            dialog.setNegativeButton("取消", null)
        }
        dialog.show()
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val channel = NotificationChannel(
                CHANNEL_ID,
                "PocketAgent 助理提醒与审批",
                NotificationManager.IMPORTANCE_DEFAULT
            )
            mgr.createNotificationChannel(channel)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    inner class AndroidHostBridge {
        @JavascriptInterface
        fun postNotification(title: String, body: String) {
            val intent = Intent(this@MainActivity, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pending = PendingIntent.getActivity(
                this@MainActivity,
                0,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notification = NotificationCompat.Builder(this@MainActivity, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_popup_reminder)
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true)
                .setContentIntent(pending)
                .build()

            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            mgr.notify(notifyIdSeq.incrementAndGet(), notification)
        }

        @JavascriptInterface
        fun openConfig() {
            runOnUiThread { promptServerConfig(force = false) }
        }
    }

    companion object {
        private const val CHANNEL_ID = "pocketagent_alerts"
    }
}
