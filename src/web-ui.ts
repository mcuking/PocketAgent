/**
 * PocketAgent 双端共享响应式界面（macOS WKWebView / Android WebView / 浏览器 PWA）—— P12
 *
 * 零外部 CDN 依赖（离线/局域网秒开），一套界面自适应两种尺寸：
 *  - 桌面宽屏（macOS 桌面端）：左侧会话与功能导航 + 右侧主工作区；
 *  - 窄屏单手（Android 端 & macOS 快捷悬浮窗）：顶部会话抽屉 + 底部四栏导航。
 *
 * 同时自动桥接原生宿主通知通道：
 *  - macOS：`window.webkit.messageHandlers.pocketNative.postMessage(...)`
 *  - Android：`window.PocketAndroid.postNotification(title, body)`
 */

export const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="55%" stop-color="#1e293b"/>
      <stop offset="100%" stop-color="#0d9488"/>
    </linearGradient>
    <linearGradient id="accent" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#2dd4bf"/>
      <stop offset="100%" stop-color="#38bdf8"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" rx="58" fill="url(#bg)"/>
  <circle cx="128" cy="128" r="74" fill="none" stroke="url(#accent)" stroke-width="14" opacity="0.92"/>
  <circle cx="128" cy="128" r="24" fill="url(#accent)"/>
  <circle cx="178" cy="78" r="13" fill="#f8fafc"/>
</svg>`;

export const WEB_MANIFEST_JSON = JSON.stringify(
  {
    name: "PocketAgent 个人助理",
    short_name: "PocketAgent",
    start_url: "/",
    display: "standalone",
    background_color: "#0b1120",
    theme_color: "#0d9488",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
  },
  null,
  2,
);

export function renderCompanionHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />
<title>PocketAgent · 个人助理</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml" />
<link rel="manifest" href="/app.webmanifest" />
<style>
  :root {
    --bg: #f6f8fb;
    --panel: #ffffff;
    --panel-subtle: #f1f5f9;
    --border: #e2e8f0;
    --text: #0f172a;
    --muted: #64748b;
    --accent: #0d9488;
    --accent-hover: #0f766e;
    --accent-soft: rgba(13, 148, 136, 0.11);
    --warn: #d97706;
    --warn-bg: #fffbeb;
    --danger: #dc2626;
    --user-bubble: #0f172a;
    --user-text: #f8fafc;
    --shadow: 0 4px 20px rgba(15, 23, 42, 0.06);
    --radius: 14px;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0b1120;
      --panel: #111827;
      --panel-subtle: #1e293b;
      --border: #263349;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #2dd4bf;
      --accent-hover: #14b8a6;
      --accent-soft: rgba(45, 212, 191, 0.14);
      --warn: #f59e0b;
      --warn-bg: rgba(245, 158, 11, 0.12);
      --danger: #ef4444;
      --user-bubble: #0d9488;
      --user-text: #ffffff;
      --shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", system-ui, sans-serif;
    background: var(--bg); color: var(--text);
    -webkit-font-smoothing: antialiased;
  }
  button, input, select, textarea { font: inherit; color: inherit; }
  .app { display: flex; height: 100vh; height: 100dvh; overflow: hidden; }

  /* Sidebar */
  .sidebar {
    width: 256px; flex-shrink: 0;
    background: var(--panel); border-right: 1px solid var(--border);
    display: flex; flex-direction: column;
    padding: 16px 12px calc(12px + env(safe-area-inset-bottom));
    transition: transform 0.22s ease;
    z-index: 30;
  }
  .brand {
    display: flex; align-items: center; gap: 10px;
    padding: 6px 8px 14px; border-bottom: 1px solid var(--border);
  }
  .brand img { width: 30px; height: 30px; border-radius: 8px; }
  .brand-title { font-weight: 700; font-size: 15px; letter-spacing: -0.01em; }
  .brand-sub { font-size: 11px; color: var(--muted); display: flex; align-items: center; gap: 5px; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #10b981; display: inline-block; }
  .dot.offline { background: var(--danger); }

  .nav-group { display: flex; flex-direction: column; gap: 4px; margin-top: 12px; }
  .nav-btn {
    display: flex; align-items: center; justify-content: space-between;
    padding: 9px 11px; border-radius: 10px; border: none;
    background: transparent; cursor: pointer; text-align: left;
    font-size: 13.5px; font-weight: 500; color: var(--text);
  }
  .nav-btn:hover { background: var(--panel-subtle); }
  .nav-btn.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .badge {
    font-size: 11px; padding: 1px 7px; border-radius: 99px;
    background: var(--accent-soft); color: var(--accent); font-weight: 600;
  }
  .badge.warn { background: var(--warn-bg); color: var(--warn); }

  .section-head {
    display: flex; align-items: center; justify-content: space-between;
    margin: 16px 8px 6px; font-size: 11.5px; font-weight: 600; color: var(--muted);
  }
  .icon-btn {
    border: 1px solid var(--border); background: var(--panel);
    border-radius: 8px; padding: 3px 8px; cursor: pointer; font-size: 12px;
  }
  .icon-btn:hover { border-color: var(--accent); color: var(--accent); }
  .thread-list { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 3px; }
  .thread-item {
    display: flex; align-items: center; justify-content: space-between;
    padding: 8px 10px; border-radius: 9px; cursor: pointer;
    font-size: 13px; border: none; background: transparent; text-align: left; width: 100%;
  }
  .thread-item:hover { background: var(--panel-subtle); }
  .thread-item.active { background: var(--panel-subtle); font-weight: 600; }
  .thread-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  /* Main Area */
  .main { flex: 1; display: flex; flex-direction: column; min-width: 0; overflow: hidden; }
  .topbar {
    height: 54px; flex-shrink: 0;
    background: var(--panel); border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between;
    padding: 0 18px; gap: 10px;
  }
  .topbar-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .menu-toggle { display: none; border: none; background: transparent; font-size: 20px; cursor: pointer; padding: 4px; }
  .topbar-title { font-weight: 600; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .topbar-status {
    font-size: 11.5px; color: var(--accent); background: var(--accent-soft);
    padding: 2px 8px; border-radius: 99px; font-weight: 500; white-space: nowrap; display: none;
  }
  .topbar-status.show { display: inline-flex; align-items: center; gap: 5px; }
  .topbar-right { display: flex; align-items: center; gap: 8px; position: relative; }

  /* Compact Custom Model Dropdown (告别手机原生全屏大弹窗) */
  .model-dropdown { position: relative; }
  .pill-btn {
    background: var(--panel-subtle); border: 1px solid var(--border);
    border-radius: 99px; padding: 5px 11px; font-size: 12px; cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px; max-width: 175px;
  }
  .pill-btn span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pill-btn:hover { border-color: var(--accent); }
  .model-menu {
    display: none; position: absolute; top: calc(100% + 6px); right: 0;
    width: 210px; max-height: 250px; overflow-y: auto;
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 12px; padding: 5px; box-shadow: var(--shadow); z-index: 80;
  }
  .model-menu.open { display: block; }
  .model-opt {
    width: 100%; border: none; background: transparent; text-align: left;
    padding: 7px 9px; border-radius: 8px; font-size: 12.5px; cursor: pointer;
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
  }
  .model-opt:hover { background: var(--panel-subtle); }
  .model-opt.selected { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .model-opt-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .model-sep {
    font-size: 10.5px; color: var(--muted); padding: 6px 9px 3px;
    border-top: 1px solid var(--border); margin-top: 4px;
  }

  /* Approval Banner */
  .approval-stack { padding: 10px 18px 0; display: flex; flex-direction: column; gap: 8px; }
  .approval-card {
    background: var(--warn-bg); border: 1px solid var(--warn);
    border-radius: 12px; padding: 12px 14px;
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .approval-info { flex: 1; min-width: 200px; }
  .approval-title { font-weight: 600; font-size: 13.5px; color: var(--warn); }
  .approval-desc { font-size: 13px; margin-top: 3px; word-break: break-all; }
  .approval-actions { display: flex; gap: 6px; }
  .btn {
    border: 1px solid var(--border); background: var(--panel);
    padding: 6px 12px; border-radius: 9px; font-size: 12.5px; font-weight: 500; cursor: pointer;
  }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #082f2c; font-weight: 600; }
  @media (prefers-color-scheme: light) { .btn.primary { color: #ffffff; } }
  .btn.danger { color: var(--danger); border-color: rgba(220,38,38,0.35); }

  /* Active Tasks Strip */
  .task-strip { padding: 8px 18px 0; display: flex; flex-direction: column; gap: 6px; }
  .task-chip {
    background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
    padding: 8px 12px; display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12.5px;
  }
  .pulse {
    width: 8px; height: 8px; border-radius: 50%; background: var(--accent);
    animation: pulse 1.3s infinite ease-in-out; flex-shrink: 0;
  }
  @keyframes pulse { 0%, 100% { opacity: 0.35; transform: scale(0.9); } 50% { opacity: 1; transform: scale(1.15); } }

  /* Chat View */
  .view { flex: 1; display: none; flex-direction: column; overflow: hidden; }
  .view.active { display: flex; }
  .messages { flex: 1; overflow-y: auto; padding: 18px; display: flex; flex-direction: column; gap: 14px; }
  .empty-hero {
    margin: auto; max-width: 520px; text-align: center; padding: 28px 16px;
  }
  .empty-hero h2 { margin: 8px 0 6px; font-size: 20px; }
  .empty-hero p { margin: 0 0 18px; font-size: 13.5px; color: var(--muted); line-height: 1.55; }
  .quick-chips { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
  .chip {
    background: var(--panel); border: 1px solid var(--border); border-radius: 99px;
    padding: 7px 13px; font-size: 12.5px; cursor: pointer; box-shadow: var(--shadow);
  }
  .chip:hover { border-color: var(--accent); color: var(--accent); }

  .msg { display: flex; flex-direction: column; max-width: 82%; gap: 4px; }
  .msg.user { align-self: flex-end; align-items: flex-end; }
  .msg.assistant { align-self: flex-start; align-items: flex-start; }
  .bubble {
    padding: 11px 15px; border-radius: 15px; font-size: 14px; line-height: 1.62;
    word-wrap: break-word; box-shadow: var(--shadow);
  }
  .msg.user .bubble { background: var(--user-bubble); color: var(--user-text); border-bottom-right-radius: 4px; }
  .msg.assistant .bubble { background: var(--panel); border: 1px solid var(--border); border-bottom-left-radius: 4px; }
  .bubble pre {
    background: var(--panel-subtle); padding: 10px 12px; border-radius: 8px;
    overflow-x: auto; font-size: 12.5px; margin: 8px 0;
  }
  .bubble code { font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 0.91em; }
  .bubble p { margin: 0 0 8px; }
  .bubble p:last-child { margin-bottom: 0; }
  .bubble ul, .bubble ol { margin: 4px 0 8px; padding-left: 20px; }
  .msg-meta { font-size: 11px; color: var(--muted); padding: 0 4px; }
  .msg-imgs { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; }
  .msg-imgs img { max-height: 140px; border-radius: 10px; border: 1px solid var(--border); }

  /* Animated Thinking / Sending Bubble */
  .thinking-bubble {
    display: inline-flex; align-items: center; gap: 9px;
    color: var(--muted); font-size: 13px; padding: 10px 14px;
  }
  .dots { display: inline-flex; gap: 4px; align-items: center; }
  .dots i {
    width: 6px; height: 6px; border-radius: 50%; background: var(--accent);
    display: inline-block; animation: dotWave 1.2s infinite ease-in-out;
  }
  .dots i:nth-child(2) { animation-delay: 0.18s; }
  .dots i:nth-child(3) { animation-delay: 0.36s; }
  @keyframes dotWave {
    0%, 80%, 100% { opacity: 0.28; transform: translateY(0); }
    40% { opacity: 1; transform: translateY(-3px); }
  }

  /* Composer */
  .composer-wrap {
    padding: 10px 18px calc(12px + env(safe-area-inset-bottom));
    background: var(--bg); border-top: 1px solid var(--border);
  }
  .img-previews { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
  .img-preview-item { position: relative; }
  .img-preview-item img { height: 56px; border-radius: 8px; border: 1px solid var(--border); }
  .img-preview-item button {
    position: absolute; top: -6px; right: -6px; width: 18px; height: 18px;
    border-radius: 50%; border: none; background: var(--danger); color: #fff; font-size: 11px; cursor: pointer;
  }
  .composer {
    display: flex; align-items: flex-end; gap: 8px;
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 14px; padding: 8px 10px; box-shadow: var(--shadow);
  }
  .composer:focus-within { border-color: var(--accent); }
  .composer textarea {
    flex: 1; border: none; background: transparent; resize: none; outline: none;
    min-height: 24px; max-height: 150px; font-size: 14px; line-height: 1.5; padding: 3px 4px;
  }

  /* Scrollable Page Views (Butler / Persona / Settings) */
  .page { flex: 1; overflow-y: auto; padding: 20px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(310px, 1fr)); gap: 16px; max-width: 1120px; margin: 0 auto; }
  .card {
    background: var(--panel); border: 1px solid var(--border);
    border-radius: var(--radius); padding: 16px; box-shadow: var(--shadow);
  }
  .card.full { grid-column: 1 / -1; }
  .card h3 { margin: 0 0 12px; font-size: 15px; display: flex; align-items: center; justify-content: space-between; }
  .row { display: flex; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
  .input {
    flex: 1; min-width: 120px; background: var(--panel-subtle); border: 1px solid var(--border);
    border-radius: 9px; padding: 7px 11px; font-size: 13px; outline: none;
  }
  .input:focus { border-color: var(--accent); }
  .list-item {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    padding: 9px 0; border-bottom: 1px solid var(--border); font-size: 13.5px;
  }
  .list-item:last-child { border-bottom: none; }
  .tag {
    font-size: 11px; padding: 2px 7px; border-radius: 6px;
    background: var(--panel-subtle); color: var(--muted); white-space: nowrap;
  }
  .tag.high { color: var(--danger); background: rgba(220,38,38,0.1); }
  .progress-bar { height: 6px; background: var(--panel-subtle); border-radius: 99px; overflow: hidden; margin-top: 6px; }
  .progress-fill { height: 100%; background: var(--accent); }

  /* Mobile Bottom Nav */
  .bottom-nav {
    display: none; background: var(--panel); border-top: 1px solid var(--border);
    padding: 6px 8px calc(6px + env(safe-area-inset-bottom));
    justify-content: space-around;
  }
  .bottom-nav button {
    border: none; background: transparent; padding: 6px 10px; font-size: 11.5px;
    color: var(--muted); display: flex; flex-direction: column; align-items: center; gap: 2px; cursor: pointer;
  }
  .bottom-nav button.active { color: var(--accent); font-weight: 600; }
  .backdrop { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.45); z-index: 25; }

  @media (max-width: 780px) {
    .sidebar { position: fixed; inset: 0 auto 0 0; transform: translateX(-100%); }
    .sidebar.open { transform: translateX(0); }
    .backdrop.open { display: block; }
    .menu-toggle { display: inline-block; }
    .bottom-nav { display: flex; }
    .msg { max-width: 92%; }
    .page { padding: 14px; }
  }
</style>
</head>
<body>
<div class="app">
  <div class="backdrop" id="backdrop" onclick="toggleSidebar(false)"></div>

  <aside class="sidebar" id="sidebar">
    <div class="brand">
      <img src="/icon.svg" alt="PocketAgent" />
      <div>
        <div class="brand-title">PocketAgent</div>
        <div class="brand-sub"><span class="dot" id="connDot"></span><span id="connText">实时连接中</span></div>
      </div>
    </div>

    <div class="nav-group">
      <button class="nav-btn active" data-view="chat" onclick="switchView('chat')">
        <span>💬 对话与任务</span>
        <span class="badge warn" id="approvalBadge" style="display:none">0</span>
      </button>
      <button class="nav-btn" data-view="butler" onclick="switchView('butler')">
        <span>🌅 今日管家</span>
        <span class="badge" id="todoBadge">0</span>
      </button>
      <button class="nav-btn" data-view="persona" onclick="switchView('persona')">
        <span>🧠 懂我的画像</span>
        <span class="badge" id="memBadge">0</span>
      </button>
      <button class="nav-btn" data-view="settings" onclick="switchView('settings')">
        <span>⚡ 模型与连接</span>
      </button>
    </div>

    <div class="section-head">
      <span>会话（跨会话并发隔离）</span>
      <button class="icon-btn" onclick="createNewThread()">+ 新建</button>
    </div>
    <div class="thread-list" id="threadList"></div>
  </aside>

  <main class="main">
    <header class="topbar">
      <div class="topbar-left">
        <button class="menu-toggle" onclick="toggleSidebar()">☰</button>
        <div class="topbar-title" id="topTitle"># default</div>
        <span class="topbar-status" id="topThinkingBadge"><span class="pulse" style="width:6px;height:6px"></span><span id="topThinkingText">思考中…</span></span>
      </div>
      <div class="topbar-right">
        <div class="model-dropdown" id="modelDropdown">
          <button class="pill-btn" id="modelPillBtn" onclick="toggleModelMenu(event)" title="切换当前会话模型">
            <span id="modelPillLabel">✨ 默认</span>
            <span style="opacity:.65;font-size:10px">▾</span>
          </button>
          <div class="model-menu" id="modelMenu"></div>
        </div>
      </div>
    </header>

    <div class="approval-stack" id="approvalStack"></div>
    <div class="task-strip" id="taskStrip"></div>

    <!-- 1. 对话视图 -->
    <section class="view active" id="view-chat">
      <div class="messages" id="messages"></div>
      <div class="composer-wrap">
        <div class="img-previews" id="imgPreviews"></div>
        <div class="composer">
          <input type="file" id="imgInput" accept="image/*" multiple style="display:none" onchange="handleFiles(this.files)" />
          <button class="icon-btn" onclick="document.getElementById('imgInput').click()" title="上传截图或拍照识图">📷</button>
          <textarea id="chatInput" rows="1" placeholder="交代工作或生活琐事（可直接粘贴截图；Enter 发送，Shift+Enter 换行）"></textarea>
          <button class="btn primary" id="sendBtn" onclick="sendMessage()">发送</button>
        </div>
      </div>
    </section>

    <!-- 2. 今日管家视图 -->
    <section class="view" id="view-butler">
      <div class="page">
        <div class="grid">
          <div class="card full">
            <h3>
              <span>🌅 智能简报与晚间复盘</span>
              <span style="display:flex;gap:6px">
                <button class="btn primary" onclick="loadBriefing('morning')">生成早间简报</button>
                <button class="btn" onclick="loadBriefing('evening')">生成晚间复盘</button>
              </span>
            </h3>
            <div id="briefingBox" style="font-size:13.5px;line-height:1.65;color:var(--muted)">
              点击右上角按钮，汇总你的当前主线、今日日程、待办优先级与长期目标进展。
            </div>
          </div>

          <div class="card">
            <h3><span>✅ 待办清单（GTD）</span></h3>
            <div class="row">
              <input class="input" id="newTodoTitle" placeholder="新增待办事项…" onkeydown="if(event.key==='Enter')addTodoUI()" />
              <select class="input" id="newTodoPri" style="flex:0 0 82px">
                <option value="high">高优</option>
                <option value="medium" selected>普通</option>
                <option value="low">低优</option>
              </select>
              <button class="btn primary" onclick="addTodoUI()">添加</button>
            </div>
            <div id="todoListBox"></div>
          </div>

          <div class="card">
            <h3><span>🎯 长期个人目标</span></h3>
            <div class="row">
              <input class="input" id="newGoalTitle" placeholder="立一个跨周/跨月目标…" onkeydown="if(event.key==='Enter')addGoalUI()" />
              <button class="btn primary" onclick="addGoalUI()">立项</button>
            </div>
            <div id="goalListBox"></div>
          </div>

          <div class="card">
            <h3><span>⏰ 持久化定时提醒</span></h3>
            <div class="row">
              <input class="input" id="newSchedWhen" placeholder="如：每周五 16:30 / 明天 09:00" style="flex:0 0 165px" />
              <input class="input" id="newSchedText" placeholder="提醒内容…" onkeydown="if(event.key==='Enter')addSchedUI()" />
              <button class="btn primary" onclick="addSchedUI()">排定</button>
            </div>
            <div id="schedListBox"></div>
          </div>

          <div class="card">
            <h3><span>📒 随手记（开销 / 健康 / 灵感）</span></h3>
            <div class="row">
              <select class="input" id="newLogCat" style="flex:0 0 92px">
                <option value="expense">记账</option>
                <option value="health">健康</option>
                <option value="idea">灵感</option>
              </select>
              <input class="input" id="newLogSummary" placeholder="如：午餐牛肉面" />
              <input class="input" id="newLogAmt" type="number" step="0.01" placeholder="数值(可选)" style="flex:0 0 95px" />
              <button class="btn primary" onclick="addLogUI()">记一笔</button>
            </div>
            <div id="logListBox"></div>
          </div>
        </div>
      </div>
    </section>

    <!-- 3. 个人画像与记忆视图 -->
    <section class="view" id="view-persona">
      <div class="page">
        <div class="grid">
          <div class="card full">
            <h3>
              <span>🧠 它眼中的你（透明可控，100% 可修改或遗忘）</span>
              <span class="tag" id="personaStatsTag">加载中…</span>
            </h3>
            <div class="row">
              <input class="input" id="memSearchInput" placeholder="混合检索记忆（如：老周、咖啡、汇报风格）…" oninput="loadMemoriesUI()" />
              <select class="input" id="memLayerFilter" style="flex:0 0 150px" onchange="loadMemoriesUI()">
                <option value="">全部三层记忆</option>
                <option value="persona">L1 核心画像</option>
                <option value="episodic">L2 情景经历</option>
                <option value="semantic">L3 人物与偏好</option>
              </select>
            </div>
            <div class="row">
              <select class="input" id="newMemLayer" style="flex:0 0 130px">
                <option value="persona">L1 核心画像</option>
                <option value="semantic">L3 人物/偏好</option>
                <option value="episodic">L2 重要经历</option>
              </select>
              <input class="input" id="newMemKey" placeholder="主题键，如 style/tone 或 person/老王" style="flex:0 0 190px" />
              <input class="input" id="newMemContent" placeholder="希望助理长期记住的事实或习惯…" />
              <button class="btn primary" onclick="addMemoryUI()">保存记忆</button>
            </div>
            <div id="memoryListBox"></div>
          </div>
        </div>
      </div>
    </section>

    <!-- 4. 模型与设置视图 -->
    <section class="view" id="view-settings">
      <div class="page">
        <div class="grid">
          <div class="card full">
            <h3>
              <span>📱 手机端（Android）连接地址与口令</span>
              <span class="tag" id="lanStatusTag">检测中…</span>
            </h3>
            <div id="connInfoBox" style="font-size:13.5px;line-height:1.7">加载中…</div>
          </div>

          <div class="card">
            <h3>
              <span>⚡ 多模型角色分层路由</span>
              <button class="btn" onclick="refreshModelsUI(true)">拉取远端模型目录</button>
            </h3>
            <div id="rolesBox"></div>
          </div>

          <div class="card">
            <h3><span>📊 本次运行 Token 与容灾账单</span></h3>
            <div id="usageBox"></div>
          </div>

          <div class="card">
            <h3><span>🌙 免打扰时段与连接配置</span></h3>
            <div class="row">
              <input class="input" id="quietStart" placeholder="23:00" value="23:00" />
              <span style="align-self:center">至</span>
              <input class="input" id="quietEnd" placeholder="08:00" value="08:00" />
              <button class="btn primary" onclick="saveQuietUI()">保存免打扰</button>
            </div>
            <div class="row" style="margin-top:14px">
              <input class="input" id="tokenInput" type="password" placeholder="访问口令 Bearer Token（若服务端已开启）" />
              <button class="btn" onclick="saveTokenUI()">保存口令</button>
            </div>
            <div style="font-size:12px;color:var(--muted);margin-top:8px">
              macOS 端默认使用全局快捷键 <code>⌥ + Space</code> 随时唤起本窗口；Android 端可在局域网或 Tailscale 下填入本机地址接入同一助理内核。
            </div>
          </div>
        </div>
      </div>
    </section>

    <nav class="bottom-nav">
      <button class="active" data-bview="chat" onclick="switchView('chat')"><span>💬</span><span>对话</span></button>
      <button data-bview="butler" onclick="switchView('butler')"><span>🌅</span><span>管家</span></button>
      <button data-bview="persona" onclick="switchView('persona')"><span>🧠</span><span>画像</span></button>
      <button data-bview="settings" onclick="switchView('settings')"><span>⚡</span><span>设置</span></button>
    </nav>
  </main>
</div>

<script>
const state = {
  view: 'chat',
  activeThread: localStorage.getItem('pa_thread') || 'default',
  threads: new Set(['default', 'work', 'life']),
  runningThreads: new Set(),
  thinkingByThread: {},
  sendingThreads: new Set(),
  lastRenderSig: '',
  modelOptions: [],
  threadModels: {},
  messagesByThread: {},
  approvals: [],
  tasks: [],
  pendingImages: [],
  token: new URLSearchParams(location.search).get('token') || localStorage.getItem('pa_token') || '',
};
if (new URLSearchParams(location.search).get('token')) {
  localStorage.setItem('pa_token', state.token);
}

function authHeaders(extra = {}) {
  const h = { ...extra };
  if (state.token) h['Authorization'] = 'Bearer ' + state.token;
  return h;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: authHeaders({ 'Content-Type': 'application/json', ...(opts.headers || {}) }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || ('HTTP ' + res.status));
  }
  return res.json();
}

function notifyHost(title, body) {
  try {
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.pocketNative) {
      window.webkit.messageHandlers.pocketNative.postMessage({ type: 'notify', title, body });
      return;
    }
    if (window.PocketAndroid && typeof window.PocketAndroid.postNotification === 'function') {
      window.PocketAndroid.postNotification(title, body);
      return;
    }
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      new Notification(title, { body });
    }
  } catch {}
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderMarkdown(md) {
  let text = escapeHtml(md);
  text = text.replace(/\`\`\`([\\s\\S]*?)\`\`\`/g, (_, code) => '<pre><code>' + code.trim() + '</code></pre>');
  text = text.replace(/\`([^\`\\n]+)\`/g, '<code>$1</code>');
  text = text.replace(/^### (.+)$/gm, '<strong>$1</strong>');
  text = text.replace(/^## (.+)$/gm, '<div style="font-weight:700;margin-top:8px">$1</div>');
  text = text.replace(/^# (.+)$/gm, '<div style="font-weight:700;font-size:15px;margin-bottom:4px">$1</div>');
  text = text.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
  text = text.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^)]+)\\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const blocks = text.split(/\\n{2,}/).map((b) => {
    if (b.startsWith('<pre>')) return b;
    if (/^[-*] /m.test(b)) {
      const items = b.split('\\n').map((l) => l.replace(/^[-*]\\s+/, '').trim()).filter(Boolean);
      return '<ul>' + items.map((i) => '<li>' + i + '</li>').join('') + '</ul>';
    }
    return '<p>' + b.replace(/\\n/g, '<br/>') + '</p>';
  });
  return blocks.join('');
}

function toggleSidebar(force) {
  const open = force !== undefined ? force : !document.getElementById('sidebar').classList.contains('open');
  document.getElementById('sidebar').classList.toggle('open', open);
  document.getElementById('backdrop').classList.toggle('open', open);
}

function switchView(v) {
  state.view = v;
  document.querySelectorAll('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + v));
  document.querySelectorAll('.nav-btn').forEach((el) => el.classList.toggle('active', el.dataset.view === v));
  document.querySelectorAll('.bottom-nav button').forEach((el) => el.classList.toggle('active', el.dataset.bview === v));
  toggleSidebar(false);
  if (v === 'butler') refreshButlerData();
  if (v === 'persona') loadMemoriesUI();
  if (v === 'settings') { refreshConnInfoUI(); refreshModelsUI(false); refreshUsageUI(); }
}

function renderThreads() {
  const box = document.getElementById('threadList');
  const names = [...state.threads];
  box.innerHTML = names.map((t) => {
    const busy = state.runningThreads.has(t) || Boolean(state.thinkingByThread[t]);
    return '<button class="thread-item ' + (t === state.activeThread ? 'active' : '') + '" onclick="selectThread(\\'' + escapeHtml(t) + '\\')">' +
      '<span class="thread-name"># ' + escapeHtml(t) + '</span>' +
      (busy ? '<span class="pulse"></span>' : '') +
      '</button>';
  }).join('');
  document.getElementById('topTitle').textContent = '# ' + state.activeThread;
  updateTopStatusAndModelPill();
}

function shortModelLabel(val) {
  if (!val) return '✨ 默认';
  const presets = { fast: '⚡ 极速', smart: '✨ 均衡', reasoning: '🧠 推理', vision: '👁 识图', local: '🔒 本地' };
  if (presets[val]) return presets[val];
  const slash = val.indexOf('/');
  return '📦 ' + (slash >= 0 ? val.slice(slash + 1) : val);
}

function updateTopStatusAndModelPill() {
  const bound = state.threadModels[state.activeThread] || '';
  const labelEl = document.getElementById('modelPillLabel');
  if (labelEl) labelEl.textContent = shortModelLabel(bound);
  renderModelMenuItems();

  const thinking = state.thinkingByThread[state.activeThread];
  const sending = state.sendingThreads.has(state.activeThread);
  const busyTask = state.runningThreads.has(state.activeThread);
  const badge = document.getElementById('topThinkingBadge');
  const textEl = document.getElementById('topThinkingText');
  if (sending || thinking || busyTask) {
    badge.classList.add('show');
    textEl.textContent = sending ? '发送中…' : (thinking || '执行中…');
  } else {
    badge.classList.remove('show');
  }
}

function toggleModelMenu(ev) {
  ev.stopPropagation();
  const menu = document.getElementById('modelMenu');
  menu.classList.toggle('open');
  if (menu.classList.contains('open')) renderModelMenuItems();
}

function renderModelMenuItems() {
  const menu = document.getElementById('modelMenu');
  if (!menu) return;
  const cur = state.threadModels[state.activeThread] || '';
  const tiers = [
    ['', '✨ 跟随默认 (smart)'],
    ['fast', '⚡ 极速轻量 (fast)'],
    ['smart', '✨ 均衡主力 (smart)'],
    ['reasoning', '🧠 深度推理 (reasoning)'],
    ['vision', '👁 视觉识图 (vision)'],
  ];
  let html = tiers.map(([v, label]) =>
    '<button class="model-opt ' + (cur === v ? 'selected' : '') + '" onclick="selectModelOpt(\\'' + escapeHtml(v) + '\\')">' +
      '<span class="model-opt-label">' + escapeHtml(label) + '</span>' +
      (cur === v ? '<span>✓</span>' : '') +
    '</button>'
  ).join('');

  if (state.modelOptions.length > 0) {
    html += '<div class="model-sep">指定具体模型</div>';
    html += state.modelOptions.map((m) => {
      const shortName = m.spec.includes('/') ? m.spec.split('/').slice(1).join('/') : m.spec;
      return '<button class="model-opt ' + (cur === m.spec ? 'selected' : '') + '" onclick="selectModelOpt(\\'' + escapeHtml(m.spec) + '\\')">' +
        '<span class="model-opt-label">' + escapeHtml(shortName) + '</span>' +
        (cur === m.spec ? '<span>✓</span>' : '') +
      '</button>';
    }).join('');
  }
  menu.innerHTML = html;
}

async function selectModelOpt(val) {
  document.getElementById('modelMenu').classList.remove('open');
  await onChangeThreadModel(val);
  updateTopStatusAndModelPill();
}

async function selectThread(t) {
  state.activeThread = t;
  state.threads.add(t);
  localStorage.setItem('pa_thread', t);
  toggleSidebar(false);
  switchView('chat');
  renderThreads();
  await loadThreadHistory(t);
}

function createNewThread() {
  const name = prompt('新会话名称（不同会话可并发执行任务且互不干扰）：', 'topic-' + Math.floor(Math.random() * 900 + 100));
  if (!name || !name.trim()) return;
  selectThread(name.trim());
}

async function loadThreadHistory(t) {
  try {
    const data = await api('/sessions/' + encodeURIComponent(t));
    reconcileThreadMessages(t, data.messages || []);
    if (data.busy) {
      state.thinkingByThread[t] = state.thinkingByThread[t] || '正在思考…';
      ensureReplyPolling(t);
    } else if (!state.sendingThreads.has(t)) {
      delete state.thinkingByThread[t];
    }
    renderThreads();
    renderMessages();
  } catch {
    renderMessages();
  }
}

function reconcileThreadMessages(thread, serverMsgs) {
  const local = state.messagesByThread[thread] || [];
  // 若本地正有一条刚发出尚未落到服务端的乐观消息，且服务端条数更少，先保留本地乐观视图
  if (state.sendingThreads.has(thread) && serverMsgs.length < local.length) {
    return;
  }
  if (serverMsgs.length >= local.length || !state.thinkingByThread[thread]) {
    state.messagesByThread[thread] = serverMsgs;
  }
}

function renderMessages() {
  const box = document.getElementById('messages');
  const list = state.messagesByThread[state.activeThread] || [];
  const activeThinking = state.thinkingByThread[state.activeThread] || (state.runningThreads.has(state.activeThread) ? '后台执行任务中…' : '');
  const lastMsg = list[list.length - 1];
  const sig = [
    state.activeThread,
    list.length,
    lastMsg ? (lastMsg.role + ':' + (lastMsg.sending ? '1' : '0') + ':' + String(lastMsg.content || '').length) : 'empty',
    activeThinking
  ].join('|');
  if (sig === state.lastRenderSig) return;
  state.lastRenderSig = sig;

  if (list.length === 0 && !activeThinking) {
    box.innerHTML =
      '<div class="empty-hero">' +
      '<img src="/icon.svg" style="width:54px;height:54px;border-radius:14px" />' +
      '<h2>你好，我是你的随身个人助理</h2>' +
      '<p>跨会话并发执行 · 自动沉淀你的习惯与人际画像 · 管理日程待办与随手记 · 支持粘贴截图多模态提问</p>' +
      '<div class="quick-chips">' +
      '<button class="chip" onclick="quickAsk(\\'帮我生成一份今日早间简报\\')">🌅 今日早间简报</button>' +
      '<button class="chip" onclick="quickAsk(\\'每周五 16:30 提醒我汇总周报\\')">⏰ 设每周五周报提醒</button>' +
      '<button class="chip" onclick="quickAsk(\\'看看目前我有哪些未完成的待办？\\')">✅ 查看未完待办</button>' +
      '<button class="chip" onclick="quickAsk(\\'根据你的记忆，总结一下我的工作习惯和偏好\\')">🧠 你对我的了解</button>' +
      '</div></div>';
    return;
  }
  let html = list.map((m) => {
    const role = m.role === 'user' ? 'user' : 'assistant';
    const imgs = (m.images || []).map((im) => {
      const src = im.url || ('data:' + (im.mediaType || 'image/png') + ';base64,' + im.base64);
      return '<img src="' + src + '" />';
    }).join('');
    const metaText = m.sending
      ? '发送中…'
      : (m.at ? new Date(m.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
    return '<div class="msg ' + role + '">' +
      (imgs ? '<div class="msg-imgs">' + imgs + '</div>' : '') +
      '<div class="bubble">' + renderMarkdown(m.content || '') + '</div>' +
      (metaText ? '<div class="msg-meta">' + escapeHtml(metaText) + '</div>' : '') +
      '</div>';
  }).join('');

  if (activeThinking) {
    html +=
      '<div class="msg assistant">' +
        '<div class="bubble thinking-bubble">' +
          '<span class="dots"><i></i><i></i><i></i></span>' +
          '<span>' + escapeHtml(activeThinking) + '</span>' +
        '</div>' +
      '</div>';
  }
  box.innerHTML = html;
  box.scrollTop = box.scrollHeight;
}

function quickAsk(text) {
  const input = document.getElementById('chatInput');
  input.value = text;
  sendMessage();
}

function handleFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        state.pendingImages.push({ mediaType: match[1], base64: match[2], preview: dataUrl });
        renderImagePreviews();
      }
    };
    reader.readAsDataURL(file);
  }
}

function renderImagePreviews() {
  const box = document.getElementById('imgPreviews');
  box.innerHTML = state.pendingImages.map((im, idx) =>
    '<div class="img-preview-item"><img src="' + im.preview + '" /><button onclick="removeImg(' + idx + ')">×</button></div>'
  ).join('');
}
function removeImg(idx) { state.pendingImages.splice(idx, 1); renderImagePreviews(); }

async function sendMessage() {
  const input = document.getElementById('chatInput');
  const sendBtn = document.getElementById('sendBtn');
  const text = input.value.trim();
  if (!text && state.pendingImages.length === 0) return;
  const images = state.pendingImages.map((i) => ({ base64: i.base64, mediaType: i.mediaType }));
  input.value = '';
  input.style.height = 'auto';
  state.pendingImages = [];
  renderImagePreviews();

  const thread = state.activeThread;
  state.messagesByThread[thread] = state.messagesByThread[thread] || [];
  const optimisticMsg = { role: 'user', content: text || '（发送了图片）', images, at: Date.now(), sending: true };
  state.messagesByThread[thread].push(optimisticMsg);
  const expectedMinLen = state.messagesByThread[thread].length + 1;

  state.sendingThreads.add(thread);
  state.thinkingByThread[thread] = '正在发送请求…';
  if (sendBtn) sendBtn.textContent = '发送中…';
  renderThreads();
  renderMessages();

  try {
    await api('/ingest', {
      method: 'POST',
      body: JSON.stringify({ text: text || '请查看并分析这张图片', thread, images: images.length ? images : undefined }),
    });
    optimisticMsg.sending = false;
    state.sendingThreads.delete(thread);
    state.thinkingByThread[thread] = '正在思考…';
    if (sendBtn) sendBtn.textContent = '发送';
    renderThreads();
    renderMessages();
    // 启动轮询双保险：即使公网隧道或移动网络吞掉了 SSE 推送，也能在 1 秒内把新回复拉回界面
    ensureReplyPolling(thread, expectedMinLen);
  } catch (err) {
    optimisticMsg.sending = false;
    state.sendingThreads.delete(thread);
    delete state.thinkingByThread[thread];
    if (sendBtn) sendBtn.textContent = '发送';
    state.messagesByThread[thread].push({ role: 'assistant', content: '发送失败：' + err.message, at: Date.now() });
    renderThreads();
    renderMessages();
  }
}

const pollTimers = {};
function ensureReplyPolling(thread, minMessages = 0) {
  if (pollTimers[thread]) return;
  const startedAt = Date.now();
  const step = async () => {
    try {
      const data = await syncFromServer(thread);
      const srvMsgs = (data && data.messages) || [];
      const lastRole = srvMsgs.length ? srvMsgs[srvMsgs.length - 1].role : '';
      const gotReply = srvMsgs.length >= minMessages && lastRole === 'assistant' && !(data && data.busy);
      if (gotReply || (!(data && data.busy) && Date.now() - startedAt > 2500)) {
        delete state.thinkingByThread[thread];
        delete pollTimers[thread];
        renderThreads();
        if (thread === state.activeThread) renderMessages();
        return;
      }
    } catch {}
    if (Date.now() - startedAt < 120000) {
      pollTimers[thread] = setTimeout(step, 1000);
    } else {
      delete state.thinkingByThread[thread];
      delete pollTimers[thread];
      renderThreads();
      if (thread === state.activeThread) renderMessages();
    }
  };
  pollTimers[thread] = setTimeout(step, 800);
}

async function syncFromServer(thread) {
  const th = thread || state.activeThread;
  const data = await api('/sync?thread=' + encodeURIComponent(th));
  const srvMsgs = data.messages || [];
  const prevMsgs = state.messagesByThread[th] || [];
  const prevLen = prevMsgs.length;
  if (!state.sendingThreads.has(th) && (srvMsgs.length >= prevLen || !state.thinkingByThread[th])) {
    state.messagesByThread[th] = srvMsgs;
  }
  if (data.busy) {
    state.thinkingByThread[th] = data.thinkingDetail || state.thinkingByThread[th] || '正在思考…';
  } else if (!state.sendingThreads.has(th)) {
    delete state.thinkingByThread[th];
  }
  if (Array.isArray(data.tasks)) {
    state.tasks = data.tasks;
    renderTaskStrip();
  }
  if (Array.isArray(data.pendingApprovals)) {
    state.approvals = data.pendingApprovals;
    renderApprovals();
  }
  renderThreads();
  if (th === state.activeThread && (srvMsgs.length !== prevLen || data.busy)) {
    renderMessages();
  }
  return data;
}
async function onChangeThreadModel(val) {
  await api('/model', { method: 'POST', body: JSON.stringify({ thread: state.activeThread, model: val || '' }) });
  if (val) state.threadModels[state.activeThread] = val;
  else delete state.threadModels[state.activeThread];
}

/* Approvals & Active Tasks */
function renderApprovals() {
  const stack = document.getElementById('approvalStack');
  const badge = document.getElementById('approvalBadge');
  badge.style.display = state.approvals.length ? 'inline-block' : 'none';
  badge.textContent = String(state.approvals.length);

  stack.innerHTML = state.approvals.map((a) =>
    '<div class="approval-card">' +
      '<div class="approval-info">' +
        '<div class="approval-title">🔒 需要授权执行：' + escapeHtml(a.tool) + '</div>' +
        '<div class="approval-desc">' + escapeHtml(a.summary) + '</div>' +
      '</div>' +
      '<div class="approval-actions">' +
        '<button class="btn primary" onclick="decideApproval(\\'' + a.id + '\\', \\'allow\\')">本次允许</button>' +
        '<button class="btn" onclick="decideApproval(\\'' + a.id + '\\', \\'always\\')">总是允许</button>' +
        '<button class="btn danger" onclick="decideApproval(\\'' + a.id + '\\', \\'deny\\')">拒绝</button>' +
      '</div>' +
    '</div>'
  ).join('');
}

async function decideApproval(id, decision) {
  await api('/approvals/' + encodeURIComponent(id), {
    method: 'POST',
    body: JSON.stringify({ decision }),
  });
  state.approvals = state.approvals.filter((a) => a.id !== id);
  renderApprovals();
}

function renderTaskStrip() {
  const running = state.tasks.filter((t) => t.status === 'running' || t.status === 'queued');
  const busySet = new Set();
  for (const t of running) {
    busySet.add(t.threadId);
    if (t.originThreadId) busySet.add(t.originThreadId);
  }
  state.runningThreads = busySet;
  renderThreads();
  const box = document.getElementById('taskStrip');
  const cur = running.filter((t) => t.threadId === state.activeThread || t.originThreadId === state.activeThread);
  box.innerHTML = cur.map((t) =>
    '<div class="task-chip">' +
      '<div style="display:flex;align-items:center;gap:8px;min-width:0">' +
        '<span class="pulse"></span>' +
        '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
          escapeHtml(t.goal) + (t.modelUsed ? ' <span class="tag">' + escapeHtml(t.modelUsed) + '</span>' : '') +
        '</span>' +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-shrink:0">' +
        '<button class="icon-btn" onclick="steerTaskUI(\\'' + t.id + '\\')">纠偏</button>' +
        '<button class="icon-btn" style="color:var(--danger)" onclick="cancelTaskUI(\\'' + t.id + '\\')">中止</button>' +
      '</div>' +
    '</div>'
  ).join('');
}

async function steerTaskUI(id) {
  const note = prompt('输入要中途补充或纠正的指示（下一步立即生效，通用习惯会自动记入个人画像）：');
  if (!note || !note.trim()) return;
  await api('/tasks/' + encodeURIComponent(id) + '/steer', { method: 'POST', body: JSON.stringify({ note }) });
}

async function cancelTaskUI(id) {
  await api('/tasks/' + encodeURIComponent(id) + '/cancel', { method: 'POST', body: '{}' });
}

/* Butler View */
async function loadBriefing(kind) {
  const box = document.getElementById('briefingBox');
  box.innerHTML = '正在生成…';
  try {
    const res = await api('/briefing?kind=' + kind + '&polish=1');
    box.innerHTML = renderMarkdown(res.briefing.body);
  } catch (e) {
    box.textContent = '生成失败：' + e.message;
  }
}

async function refreshButlerData() {
  const [todosRes, goalsRes, schedRes, logsRes] = await Promise.all([
    api('/todos?status=open').catch(() => ({ todos: [] })),
    api('/goals').catch(() => ({ goals: [] })),
    api('/schedules').catch(() => ({ schedules: [] })),
    api('/logs?days=14').catch(() => ({ logs: [] })),
  ]);
  document.getElementById('todoBadge').textContent = String((todosRes.todos || []).length);

  document.getElementById('todoListBox').innerHTML = (todosRes.todos || []).length === 0
    ? '<div style="color:var(--muted);font-size:13px">暂无未完待办</div>'
    : todosRes.todos.map((t) =>
        '<div class="list-item">' +
          '<label style="display:flex;gap:8px;align-items:center;cursor:pointer">' +
            '<input type="checkbox" onchange="completeTodoUI(\\'' + t.id + '\\')" />' +
            '<span>' + escapeHtml(t.title) + (t.dueAt ? ' <span class="tag">截止 ' + escapeHtml(t.dueAt) + '</span>' : '') + '</span>' +
          '</label>' +
          '<span class="tag ' + (t.priority === 'high' ? 'high' : '') + '">' + escapeHtml(t.priority) + '</span>' +
        '</div>'
      ).join('');

  document.getElementById('goalListBox').innerHTML = (goalsRes.goals || []).length === 0
    ? '<div style="color:var(--muted);font-size:13px">暂无长期目标</div>'
    : goalsRes.goals.map((g) =>
        '<div class="list-item" style="flex-direction:column;align-items:stretch">' +
          '<div style="display:flex;justify-content:space-between;align-items:center">' +
            '<strong>' + escapeHtml(g.title) + '</strong>' +
            '<button class="icon-btn" onclick="bumpGoalUI(\\'' + g.id + '\\',' + g.progress + ')">' + g.progress + '% · 更新</button>' +
          '</div>' +
          '<div class="progress-bar"><div class="progress-fill" style="width:' + g.progress + '%"></div></div>' +
        '</div>'
      ).join('');

  document.getElementById('schedListBox').innerHTML = (schedRes.schedules || []).length === 0
    ? '<div style="color:var(--muted);font-size:13px">暂无定时提醒</div>'
    : schedRes.schedules.map((s) =>
        '<div class="list-item">' +
          '<div><strong>' + new Date(s.at).toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false }) + '</strong> ' +
            escapeHtml(s.text) + (s.rule ? ' <span class="tag">' + escapeHtml(s.spec) + '</span>' : '') + '</div>' +
          '<button class="icon-btn" onclick="delSchedUI(\\'' + s.id + '\\')">取消</button>' +
        '</div>'
      ).join('');

  document.getElementById('logListBox').innerHTML = (logsRes.logs || []).length === 0
    ? '<div style="color:var(--muted);font-size:13px">近 14 天暂无随手记</div>'
    : logsRes.logs.slice(0, 10).map((l) =>
        '<div class="list-item">' +
          '<span><span class="tag">#' + escapeHtml(l.category) + '</span> ' + escapeHtml(l.summary) + '</span>' +
          '<strong>' + (l.amount !== undefined ? l.amount + ' ' + (l.unit || '') : '') + '</strong>' +
        '</div>'
      ).join('');
}

async function addTodoUI() {
  const el = document.getElementById('newTodoTitle');
  const pri = document.getElementById('newTodoPri').value;
  if (!el.value.trim()) return;
  await api('/todos', { method: 'POST', body: JSON.stringify({ title: el.value.trim(), priority: pri }) });
  el.value = '';
  refreshButlerData();
}
async function completeTodoUI(id) {
  await api('/todos/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ status: 'done' }) });
  refreshButlerData();
}
async function addGoalUI() {
  const el = document.getElementById('newGoalTitle');
  if (!el.value.trim()) return;
  await api('/goals', { method: 'POST', body: JSON.stringify({ title: el.value.trim() }) });
  el.value = '';
  refreshButlerData();
}
async function bumpGoalUI(id, cur) {
  const next = prompt('更新目标完成百分比 (0~100)：', String(cur));
  if (next === null) return;
  await api('/goals/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ progress: Number(next) }) });
  refreshButlerData();
}
async function addSchedUI() {
  const w = document.getElementById('newSchedWhen');
  const t = document.getElementById('newSchedText');
  if (!w.value.trim() || !t.value.trim()) return;
  try {
    await api('/schedules', { method: 'POST', body: JSON.stringify({ when: w.value.trim(), text: t.value.trim(), threadId: state.activeThread }) });
    w.value = ''; t.value = '';
    refreshButlerData();
  } catch (e) { alert(e.message); }
}
async function delSchedUI(id) {
  await api('/schedules/' + encodeURIComponent(id), { method: 'DELETE' });
  refreshButlerData();
}
async function addLogUI() {
  const cat = document.getElementById('newLogCat').value;
  const sum = document.getElementById('newLogSummary');
  const amt = document.getElementById('newLogAmt');
  if (!sum.value.trim()) return;
  const num = amt.value ? Number(amt.value) : undefined;
  await api('/logs', {
    method: 'POST',
    body: JSON.stringify({ category: cat, summary: sum.value.trim(), amount: num, unit: cat === 'expense' && num !== undefined ? 'CNY' : undefined }),
  });
  sum.value = ''; amt.value = '';
  refreshButlerData();
}

/* Persona & Memory View */
async function loadMemoriesUI() {
  const q = document.getElementById('memSearchInput').value.trim();
  const layer = document.getElementById('memLayerFilter').value;
  const [pData, mData] = await Promise.all([
    api('/persona').catch(() => ({ stats: { persona: 0, episodic: 0, semantic: 0, superseded: 0 } })),
    api('/memories?q=' + encodeURIComponent(q) + '&layer=' + encodeURIComponent(layer)).catch(() => ({ memories: [] })),
  ]);
  const st = pData.stats;
  const total = st.persona + st.episodic + st.semantic;
  document.getElementById('memBadge').textContent = String(total);
  document.getElementById('personaStatsTag').textContent =
    '画像 ' + st.persona + ' · 经历 ' + st.episodic + ' · 人物偏好 ' + st.semantic + ' · 历史演变 ' + st.superseded;

  const box = document.getElementById('memoryListBox');
  const items = mData.memories || [];
  box.innerHTML = items.length === 0
    ? '<div style="color:var(--muted);padding:12px 0;font-size:13px">暂无记忆记录。日常对话时助理会在后台自动沉淀你的风格、习惯与重要联系人背景。</div>'
    : items.map((m) =>
        '<div class="list-item">' +
          '<div>' +
            '<span class="tag">' + escapeHtml(m.layer + '/' + m.category) + '</span> ' +
            '<strong>' + escapeHtml(m.key) + '</strong>：' + escapeHtml(m.content) +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-shrink:0">' +
            '<button class="icon-btn" onclick="showHistoryUI(\\'' + escapeHtml(m.key) + '\\')">演变链</button>' +
            '<button class="icon-btn" style="color:var(--danger)" onclick="forgetMemoryUI(\\'' + escapeHtml(m.id) + '\\')">遗忘</button>' +
          '</div>' +
        '</div>'
      ).join('');
}

async function addMemoryUI() {
  const layer = document.getElementById('newMemLayer').value;
  const key = document.getElementById('newMemKey');
  const content = document.getElementById('newMemContent');
  if (!key.value.trim() || !content.value.trim()) return;
  await api('/memories', { method: 'POST', body: JSON.stringify({ layer, key: key.value.trim(), content: content.value.trim() }) });
  key.value = ''; content.value = '';
  loadMemoriesUI();
}
async function forgetMemoryUI(id) {
  await api('/memories/' + encodeURIComponent(id), { method: 'DELETE' });
  loadMemoriesUI();
}
async function showHistoryUI(key) {
  const data = await api('/memories?history=' + encodeURIComponent(key));
  const lines = (data.history || []).map((h, i) =>
    (i + 1) + '. [' + new Date(h.createdAt).toISOString().slice(0, 10) + '] ' +
    (h.supersededBy ? '(已归档) ' : '(当前生效) ') + h.content
  );
  alert('「' + key + '」的演化历史：\\n\\n' + (lines.join('\\n') || '无记录'));
}

/* Settings & Models View */
async function refreshConnInfoUI() {
  const box = document.getElementById('connInfoBox');
  const tag = document.getElementById('lanStatusTag');
  try {
    const info = await api('/connection');
    tag.textContent = info.lanListening ? '局域网监听已开启 (0.0.0.0:' + info.port + ')' : '仅本机回环 (' + info.bindHost + ':' + info.port + ')';
    const urls = (info.lanUrls && info.lanUrls.length) ? info.lanUrls : ['http://127.0.0.1:' + info.port];
    const tok = info.token || '（当前未设口令，留空即可）';
    const tun = info.tunnel || {};
    const tunHtml = tun.publicUrl
      ? '<div style="margin:8px 0;padding:10px 12px;border-radius:10px;background:var(--accent-soft)">' +
          '<div><strong>🌐 公网穿透地址（推荐！穿墙 / 公司 Wi-Fi / 5G 流量均可直连）：</strong></div>' +
          '<div style="margin-top:4px"><code>' + escapeHtml(tun.publicUrl) + '</code> ' +
          '<button class="icon-btn" onclick="navigator.clipboard.writeText(\\'' + escapeHtml(tun.publicUrl + (info.token ? '/?token=' + info.token : '')) + '\\')">📋 一键复制完整链接(含口令)</button> ' +
          '<button class="icon-btn" onclick="navigator.clipboard.writeText(\\'' + escapeHtml(tun.publicUrl) + '\\')">仅复制地址</button> ' +
          '<button class="icon-btn" onclick="toggleTunnelUI(false)">关闭穿透</button></div>' +
        '</div>'
      : (tun.available
          ? '<div style="margin:8px 0"><button class="btn primary" onclick="toggleTunnelUI(true)">🌐 一键开启公网 HTTPS 穿透（绕过公司 Wi-Fi 隔离与 5G 限制）</button></div>'
          : '');
    box.innerHTML =
      tunHtml +
      '<div style="margin-top:6px"><strong>局域网地址（家庭同一路由器 Wi-Fi 下可用）：</strong></div>' +
      urls.map((u) => '<div style="margin:4px 0"><code>' + escapeHtml(u) + '</code> <button class="icon-btn" onclick="navigator.clipboard.writeText(\\'' + escapeHtml(u) + '\\')">复制地址</button></div>').join('') +
      '<div style="margin-top:10px"><strong>访问口令（Bearer Token）：</strong> <code>' + escapeHtml(tok) + '</code> ' +
      (info.token ? '<button class="icon-btn" onclick="navigator.clipboard.writeText(\\'' + escapeHtml(info.token) + '\\')">复制口令</button>' : '') +
      '</div>' +
      (!info.lanListening ? '<div style="color:var(--warn);font-size:12px;margin-top:8px">提示：当前服务仅监听本机 127.0.0.1，点击 Mac 顶部菜单栏 ✨ 图标 →「📱 手机局域网连接」即可切换为局域网可访问。</div>' : '');
  } catch (e) {
    box.textContent = '无法读取连接信息（请确认底部访问口令填写正确）：' + e.message;
  }
}

async function toggleTunnelUI(enable) {
  const box = document.getElementById('connInfoBox');
  if (enable) box.innerHTML = '正在建立加密公网穿透隧道，约需 3~5 秒…';
  try {
    await api('/connection/tunnel', { method: 'POST', body: JSON.stringify({ enabled: enable }) });
    await refreshConnInfoUI();
  } catch (e) {
    alert('操作失败：' + e.message);
    await refreshConnInfoUI();
  }
}

async function refreshModelsUI(refresh) {
  const data = await api('/models' + (refresh ? '?refresh=1' : ''));
  state.modelOptions = data.models || [];
  updateTopStatusAndModelPill();

  const roles = data.roles || {};
  document.getElementById('rolesBox').innerHTML = Object.entries(roles).map(([r, chain]) =>
    '<div class="list-item">' +
      '<div><strong>' + escapeHtml(r) + '</strong><div style="font-size:12px;color:var(--muted)">' +
        escapeHtml((chain || []).join(' → ') || '未配置') + '</div></div>' +
      '<button class="icon-btn" onclick="editRoleUI(\\'' + r + '\\', \\'' + escapeHtml((chain || []).join(',')) + '\\')">切换</button>' +
    '</div>'
  ).join('');
}

async function editRoleUI(role, current) {
  const next = prompt('设置角色槽位 [' + role + '] 的主备模型链（逗号分隔）：', current);
  if (!next || !next.trim()) return;
  try {
    await api('/model', { method: 'POST', body: JSON.stringify({ role, model: next.split(',').map((s) => s.trim()).filter(Boolean) }) });
    refreshModelsUI(false);
  } catch (e) { alert(e.message); }
}

async function refreshUsageUI() {
  const u = await api('/usage').catch(() => ({ totalCalls: 0, totalTokens: 0, totalFallbacks: 0, byModel: [] }));
  document.getElementById('usageBox').innerHTML =
    '<div style="font-size:13px;margin-bottom:10px">总调用 <strong>' + u.totalCalls + '</strong> 次 · 总消耗 <strong>' +
    u.totalTokens + '</strong> tok · 自动容灾切换 <strong>' + u.totalFallbacks + '</strong> 次</div>' +
    (u.byModel || []).map((m) =>
      '<div class="list-item"><span>' + escapeHtml(m.spec) + '</span><span class="tag">' +
      m.calls + ' 次 · ' + m.avgLatencyMs + 'ms · ' + m.totalTokens + ' tok</span></div>'
    ).join('');
}

async function saveQuietUI() {
  const s = document.getElementById('quietStart').value.trim();
  const e = document.getElementById('quietEnd').value.trim();
  await api('/proactive', { method: 'POST', body: JSON.stringify({ quietHours: { start: s, end: e } }) });
  alert('已更新免打扰时段：' + s + ' ~ ' + e);
}

function saveTokenUI() {
  state.token = document.getElementById('tokenInput').value.trim();
  localStorage.setItem('pa_token', state.token);
  connectEvents();
  bootLoad();
}

/* Real-time SSE Stream */
let es = null;
function connectEvents() {
  if (es) es.close();
  const url = '/events' + (state.token ? '?token=' + encodeURIComponent(state.token) : '');
  es = new EventSource(url);
  es.onopen = () => {
    document.getElementById('connDot').classList.remove('offline');
    document.getElementById('connText').textContent = '实时在线';
  };
  es.onerror = () => {
    document.getElementById('connDot').classList.add('offline');
    document.getElementById('connText').textContent = '重连中…';
  };
  es.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'reply') {
        const th = msg.threadId || 'default';
        state.threads.add(th);
        const list = state.messagesByThread[th] || [];
        const last = list[list.length - 1];
        if (!last || last.role !== 'assistant' || last.content !== msg.text) {
          list.push({ role: 'assistant', content: msg.text, at: msg.at || Date.now() });
          state.messagesByThread[th] = list;
        }
        if (!state.runningThreads.has(th)) {
          delete state.thinkingByThread[th];
        }
        renderThreads();
        if (th === state.activeThread) renderMessages();
        notifyHost('PocketAgent · #' + th, msg.text.slice(0, 90));
      } else if (msg.type === 'thinking') {
        const th = msg.threadId || 'default';
        if (msg.busy) state.thinkingByThread[th] = msg.detail || '正在思考…';
        else delete state.thinkingByThread[th];
        renderThreads();
        if (th === state.activeThread) renderMessages();
      } else if (msg.type === 'task' && msg.task) {
        const idx = state.tasks.findIndex((t) => t.id === msg.task.id);
        if (idx >= 0) state.tasks[idx] = msg.task;
        else state.tasks.push(msg.task);
        renderTaskStrip();
      } else if (msg.type === 'approval_requested' && msg.ticket) {
        if (!state.approvals.some((a) => a.id === msg.ticket.id)) {
          state.approvals.push(msg.ticket);
          renderApprovals();
          notifyHost('🔒 PocketAgent 请求操作授权', msg.ticket.summary);
        }
      } else if (msg.type === 'approval_resolved' && msg.ticket) {
        state.approvals = state.approvals.filter((a) => a.id !== msg.ticket.id);
        renderApprovals();
      } else if (msg.type === 'proactive' && msg.notice) {
        notifyHost(msg.notice.title, msg.notice.body.slice(0, 100));
      }
    } catch {}
  };
}

async function bootLoad() {
  try {
    const [sess, tasks, appr, models, todos, mems] = await Promise.all([
      api('/sessions').catch(() => ({ sessions: [], threadModels: {} })),
      api('/tasks').catch(() => ({ tasks: [] })),
      api('/approvals').catch(() => ({ pending: [] })),
      api('/models').catch(() => ({ roles: {}, models: [], threadModels: {} })),
      api('/todos?status=open').catch(() => ({ todos: [] })),
      api('/persona').catch(() => ({ stats: { persona: 0, episodic: 0, semantic: 0 } })),
    ]);
    for (const s of (sess.sessions || [])) state.threads.add(s.threadId);
    state.threadModels = models.threadModels || sess.threadModels || {};
    state.tasks = tasks.tasks || [];
    state.approvals = appr.pending || [];
    document.getElementById('todoBadge').textContent = String((todos.todos || []).length);
    const st = mems.stats || { persona: 0, episodic: 0, semantic: 0 };
    document.getElementById('memBadge').textContent = String((st.persona || 0) + (st.episodic || 0) + (st.semantic || 0));
    renderApprovals();
    renderTaskStrip();
    await refreshModelsUI(false).catch(() => {});
    await loadThreadHistory(state.activeThread);
  } catch {}
}

/* Input keybindings & paste screenshot support */
const chatInput = document.getElementById('chatInput');
chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage();
  }
});
chatInput.addEventListener('input', () => {
  chatInput.style.height = 'auto';
  chatInput.style.height = Math.min(150, chatInput.scrollHeight) + 'px';
});
document.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length > 0) handleFiles(files);
});
document.addEventListener('click', (e) => {
  const dd = document.getElementById('modelDropdown');
  const menu = document.getElementById('modelMenu');
  if (dd && menu && !dd.contains(e.target)) menu.classList.remove('open');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncFromServer(state.activeThread).catch(() => {});
});
// 轻量前台保活同步：应对 Cloudflare Quick Tunnel 缓冲长连接 SSE 的情况，确保双端消息与审批实时可见
setInterval(() => {
  if (!document.hidden && state.view === 'chat' && !pollTimers[state.activeThread]) {
    syncFromServer(state.activeThread).catch(() => {});
  }
}, 3500);

window.PocketApp = { quickAsk, switchView, selectThread, loadBriefing };
if ('Notification' in window && Notification.permission === 'default') {
  Notification.requestPermission().catch(() => {});
}
connectEvents();
bootLoad();
</script>
</body>
</html>`;
}
