# PocketAgent Android 移动端

轻量原生 Kotlin 客户端（`WebView` + 系统相机/相册选择器 + 原生通知通道），与电脑端共享同一个常驻 PocketAgent 大脑、同一份三层个人记忆和并发任务池。

## 使用与连接方式

1. **在电脑/服务器上启动监听局域网或 Tailscale 的服务**：

   ```bash
   POCKETAGENT_TOKEN=你的安全口令 pnpm serve -- --host 0.0.0.0 --port 4318
   ```

2. **用 Android Studio 打开 `apps/android` 目录**，连接安卓手机运行 `app` 模块（或执行 `./gradlew assembleDebug` 生成安装包 `app/build/outputs/apk/debug/app-debug.apk`）。

3. **首次打开 App**：输入电脑的局域网 IP 或 Tailscale 地址（如 `http://192.168.1.10:4318`）与口令即可接入：
   - 电脑上派出去的长任务，出门在手机上实时看进度、中途 `纠偏 (Steer)` 或点击通过**远程权限审批卡片**；
   - 点击输入框旁 `📷` 直接调起手机相册/拍照上传账单、白板或日程海报交由 `vision` 模型识别；
   - 也可以直接在手机浏览器（Chrome / Edge）打开上述地址并「添加到主屏幕」作为全屏 PWA 使用。
