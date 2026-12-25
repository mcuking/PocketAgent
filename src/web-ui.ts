/**
 * PocketAgent 双端共享响应式界面（macOS WKWebView / Android WebView / 浏览器 PWA）—— P12
 *
 * 零外部 CDN 依赖（离线/局域网秒开），一套界面自适应两种尺寸：
 *  - 桌面宽屏（macOS 桌面端）：左侧会话与功能导航 + 右侧主工作区；
 *  - 窄屏单手（Android 端 & 小窗）：顶部单行不挤压状态栏 + 抽屉会话栏 + 底部四栏导航。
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
    --accent-soft: rgba(13, 148, 136, 0.12);
    --warn: #d97706;
    --warn-bg: #fffbeb;
    --danger: #dc2626;
    --user-bubble: #0d9488;
    --user-text: #ffffff;
    --shadow: 0 4px 18px rgba(15, 23, 42, 0.06);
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
      --shadow: 0 8px 24px rgba(0, 0, 0, 0.32);
    }
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", system-ui, sans-serif;
    background: var(--bg); color: var(--text);
    -webkit-font-smoothing: antialiased;
  }
  button, input, select, textarea { font: inherit; color: inherit; }
  .app { display: flex; width: 100%; height: 100vh; height: 100dvh; overflow: hidden; }

  /* Sidebar */
  .sidebar {
    width: 256px; flex-shrink: 0;
    background: var(--panel); border-right: 1px solid var(--border);
    display: flex; flex-direction: column;
    padding: calc(14px + env(safe-area-inset-top)) 12px calc(12px + env(safe-area-inset-bottom));
    transition: transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
    z-index: 40;
  }
  .brand {
    display: flex; align-items: center; gap: 10px;
    padding: 4px 8px 14px; border-bottom: 1px solid var(--border);
  }
  .brand img { width: 30px; height: 30px; border-radius: 8px; flex-shrink: 0; }
  .brand-title { font-weight: 700; font-size: 15px; letter-spacing: -0.01em; }
  .brand-sub { font-size: 11px; color: var(--muted); display: flex; align-items: center; gap: 5px; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #10b981; display: inline-block; flex-shrink: 0; }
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
    background: var(--accent-soft); color: var(--accent); font-weight: 600; flex-shrink: 0;
  }
  .badge.warn { background: var(--warn-bg); color: var(--warn); }

  .section-head {
    display: flex; align-items: center; justify-content: space-between;
    margin: 16px 8px 6px; font-size: 11.5px; font-weight: 600; color: var(--muted);
  }
  .icon-btn {
    border: 1px solid var(--border); background: var(--panel);
    border-radius: 8px; padding: 4px 9px; cursor: pointer; font-size: 12px;
    white-space: nowrap; flex-shrink: 0;
  }
  .icon-btn:hover { border-color: var(--accent); color: var(--accent); }
  .icon-btn.recording {
    background: rgba(239, 68, 68, 0.16); border-color: var(--danger); color: var(--danger);
    animation: pulse 1.1s infinite ease-in-out;
  }
  .thread-list { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 3px; }
  .thread-row {
    display: flex; align-items: center; gap: 4px; border-radius: 9px; padding-right: 4px;
  }
  .thread-row:hover { background: var(--panel-subtle); }
  .thread-row.active { background: var(--panel-subtle); }
  .thread-item {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 8px 8px 10px; border-radius: 9px; cursor: pointer;
    font-size: 13.5px; border: none; background: transparent; text-align: left; flex: 1; min-width: 0;
  }
  .thread-row.active .thread-item { font-weight: 600; }
  .thread-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .thread-act {
    border: none; background: transparent; color: var(--muted); cursor: pointer;
    font-size: 11.5px; padding: 4px 5px; border-radius: 6px; opacity: 0; flex-shrink: 0;
    transition: opacity 0.15s ease;
  }
  .thread-row:hover .thread-act, .thread-row.active .thread-act { opacity: 0.85; }
  .thread-act:hover { background: var(--border); color: var(--text); opacity: 1 !important; }
  .thread-act.danger:hover { color: var(--danger); }
  .archive-section { border-top: 1px solid var(--border); margin-top: 8px; padding-top: 6px; flex-shrink: 0; }
  .archive-toggle {
    width: 100%; border: none; background: transparent; color: var(--muted);
    font-size: 12px; font-weight: 600; padding: 6px 8px; cursor: pointer;
    display: flex; align-items: center; justify-content: space-between; border-radius: 8px;
  }
  .archive-toggle:hover { background: var(--panel-subtle); color: var(--text); }
  .archive-list { max-height: 150px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; margin-top: 3px; }

  /* Main Area */
  .main { flex: 1; display: flex; flex-direction: column; min-width: 0; max-width: 100%; overflow: hidden; }
  .topbar {
    height: 52px; flex-shrink: 0;
    background: var(--panel); border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between;
    padding: 0 14px; gap: 8px; min-width: 0;
  }
  .topbar-left {
    display: flex; align-items: center; gap: 8px;
    flex: 1; min-width: 0; overflow: hidden;
  }
  .menu-toggle {
    display: none; border: none; background: transparent;
    font-size: 20px; line-height: 1; cursor: pointer; padding: 6px 4px; flex-shrink: 0;
  }
  .topbar-title {
    font-weight: 600; font-size: 15px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    min-width: 0; flex-shrink: 1;
  }
  .topbar-status {
    font-size: 11px; color: var(--accent); background: var(--accent-soft);
    padding: 2px 8px; border-radius: 99px; font-weight: 600;
    display: none; min-width: 0; max-width: 150px; flex-shrink: 1;
  }
  .topbar-status.show { display: inline-flex; align-items: center; gap: 5px; }
  .topbar-status-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .topbar-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; position: relative; }

  /* Compact Custom Model Dropdown */
  .model-dropdown { position: relative; flex-shrink: 0; }
  .pill-btn {
    background: var(--panel-subtle); border: 1px solid var(--border);
    border-radius: 99px; padding: 5px 10px; font-size: 12px; cursor: pointer;
    display: inline-flex; align-items: center; gap: 5px; max-width: 152px;
  }
  .pill-btn span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .pill-btn:hover { border-color: var(--accent); }
  .model-menu {
    display: none; position: absolute; top: calc(100% + 6px); right: 0;
    width: 208px; max-height: 260px; overflow-y: auto;
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 12px; padding: 5px; box-shadow: var(--shadow); z-index: 90;
  }
  .model-menu.open { display: block; }
  .model-opt {
    width: 100%; border: none; background: transparent; text-align: left;
    padding: 8px 9px; border-radius: 8px; font-size: 12.5px; cursor: pointer;
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
  }
  .model-opt:hover { background: var(--panel-subtle); }
  .model-opt.selected { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .model-opt-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .model-sep {
    font-size: 10.5px; color: var(--muted); padding: 6px 9px 3px;
    border-top: 1px solid var(--border); margin-top: 4px;
  }

  /* Buttons */
  .btn {
    border: 1px solid var(--border); background: var(--panel);
    padding: 7px 13px; border-radius: 9px; font-size: 13px; font-weight: 500;
    cursor: pointer; white-space: nowrap; flex-shrink: 0;
  }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #082f2c; font-weight: 600; }
  @media (prefers-color-scheme: light) { .btn.primary { color: #ffffff; } }
  .btn.danger { color: var(--danger); border-color: rgba(220,38,38,0.35); }

  /* Chat Sub-Banners (Strictly Inside Chat View!) */
  .approval-stack { padding: 8px 14px 0; display: flex; flex-direction: column; gap: 8px; flex-shrink: 0; }
  .approval-stack:empty { display: none; }
  .approval-card {
    background: var(--warn-bg); border: 1px solid var(--warn);
    border-radius: 12px; padding: 11px 13px;
    display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  }
  .approval-info { flex: 1 1 200px; min-width: 0; }
  .approval-title { font-weight: 600; font-size: 13px; color: var(--warn); }
  .approval-desc { font-size: 12.5px; margin-top: 3px; overflow-wrap: anywhere; word-break: break-word; }
  .approval-actions { display: flex; gap: 6px; flex-wrap: wrap; }

  .task-strip {
    padding: 8px 14px; display: flex; flex-direction: column; gap: 6px;
    border-bottom: 1px solid var(--border); background: var(--bg); flex-shrink: 0;
  }
  .task-strip:empty { display: none; }
  .task-chip {
    background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
    padding: 7px 11px; display: flex; align-items: center; justify-content: space-between;
    gap: 8px; font-size: 12.5px; min-width: 0;
  }
  .pulse {
    width: 7px; height: 7px; border-radius: 50%; background: var(--accent);
    animation: pulse 1.3s infinite ease-in-out; flex-shrink: 0;
  }
  @keyframes pulse { 0%, 100% { opacity: 0.35; transform: scale(0.9); } 50% { opacity: 1; transform: scale(1.15); } }

  /* Views */
  .view { flex: 1; display: none; flex-direction: column; min-width: 0; max-width: 100%; overflow: hidden; }
  .view.active { display: flex; }

  /* Chat Messages (Strict Horizontal Overflow Isolation) */
  .messages {
    flex: 1; overflow-y: auto; overflow-x: hidden;
    padding: 16px 14px; display: flex; flex-direction: column; gap: 13px;
    min-width: 0; max-width: 100%;
  }
  .empty-hero {
    margin: auto; max-width: 480px; width: 100%; text-align: center; padding: 24px 12px;
  }
  .empty-hero h2 { margin: 10px 0 6px; font-size: 19px; }
  .empty-hero p { margin: 0 0 18px; font-size: 13px; color: var(--muted); line-height: 1.6; }
  .quick-chips { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
  .chip {
    background: var(--panel); border: 1px solid var(--border); border-radius: 99px;
    padding: 7px 13px; font-size: 12.5px; cursor: pointer; box-shadow: var(--shadow);
  }
  .chip:hover { border-color: var(--accent); color: var(--accent); }

  .msg { display: flex; flex-direction: column; max-width: 85%; min-width: 0; gap: 4px; }
  .msg.user { align-self: flex-end; align-items: flex-end; }
  .msg.assistant { align-self: flex-start; align-items: flex-start; }
  .bubble {
    max-width: 100%; min-width: 0;
    padding: 10px 14px; border-radius: 15px; font-size: 14px; line-height: 1.62;
    overflow-wrap: anywhere; word-break: break-word; overflow-x: hidden;
    box-shadow: var(--shadow);
  }
  .msg.user .bubble { background: var(--user-bubble); color: var(--user-text); border-bottom-right-radius: 4px; }
  .msg.assistant .bubble { background: var(--panel); border: 1px solid var(--border); border-bottom-left-radius: 4px; }

  /* Code Blocks: Scroll ONLY Inside Code Box, Never Stretch Bubble or Page! */
  .code-wrap {
    margin: 8px 0; border-radius: 10px; border: 1px solid var(--border);
    background: var(--panel-subtle); max-width: 100%; overflow: hidden;
  }
  .code-head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 4px 10px; font-size: 11px; color: var(--muted);
    border-bottom: 1px solid var(--border); background: rgba(127, 127, 127, 0.05);
  }
  .code-copy {
    border: none; background: transparent; color: var(--accent);
    font-size: 11px; cursor: pointer; padding: 2px 4px; font-weight: 600;
  }
  .bubble pre {
    margin: 0; padding: 10px 12px;
    max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch;
    font-size: 12.5px; line-height: 1.5;
    white-space: pre; word-break: normal; overflow-wrap: normal;
  }
  .bubble code {
    font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 0.9em;
  }
  .bubble :not(pre) > code {
    background: var(--panel-subtle); padding: 1px 5px; border-radius: 5px;
    word-break: normal; overflow-wrap: anywhere;
  }
  .msg.user .bubble :not(pre) > code {
    background: rgba(255, 255, 255, 0.18); color: #fff;
  }
  .table-wrap { max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 8px 0; }
  .bubble table { border-collapse: collapse; font-size: 12.5px; min-width: 100%; }
  .bubble th, .bubble td { border: 1px solid var(--border); padding: 6px 9px; text-align: left; word-break: normal; overflow-wrap: break-word; }
  .bubble th { white-space: nowrap; background: rgba(127, 127, 127, 0.06); }
  .bubble td:first-child, .bubble td:last-child { white-space: nowrap; }
  .bubble p { margin: 0 0 8px; }
  .bubble p:last-child { margin-bottom: 0; }
  .bubble ul, .bubble ol { margin: 4px 0 8px; padding-left: 19px; }
  .bubble a { color: var(--accent); word-break: break-all; }
  .msg-meta { font-size: 11px; color: var(--muted); padding: 0 4px; }
  .meta-btn {
    border: none; background: transparent; color: var(--muted); cursor: pointer;
    font-size: 11px; padding: 0 4px; margin-left: 4px;
  }
  .meta-btn:hover { color: var(--accent); }
  .msg-imgs { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; max-width: 100%; }
  .msg-imgs img { max-height: 140px; max-width: 100%; border-radius: 10px; border: 1px solid var(--border); }

  /* Collapsible Reasoning / Thinking Block & Streaming Cursor (P13) */
  .think-box {
    margin: 0 0 8px; border-radius: 9px; border: 1px solid var(--border);
    background: var(--panel-subtle); overflow: hidden; font-size: 12.5px;
  }
  .think-box summary {
    padding: 6px 10px; cursor: pointer; color: var(--muted); font-weight: 600;
    user-select: none; list-style: none; display: flex; align-items: center; gap: 6px;
  }
  .think-box summary::-webkit-details-marker { display: none; }
  .think-box summary::before { content: "▸"; font-size: 11px; transition: transform 0.15s ease; }
  .think-box[open] summary::before { transform: rotate(90deg); }
  .think-body {
    padding: 8px 10px; border-top: 1px solid var(--border); color: var(--muted);
    white-space: pre-wrap; line-height: 1.55; max-height: 240px; overflow-y: auto;
    font-size: 12px; overflow-wrap: anywhere;
  }
  .stream-cursor {
    display: inline-block; color: var(--accent); font-weight: 700; margin-left: 2px;
    animation: blinkCur 0.85s steps(1) infinite;
  }
  @keyframes blinkCur { 0%, 50% { opacity: 1; } 51%, 100% { opacity: 0; } }

  /* Animated Thinking / Sending Bubble */
  .thinking-bubble {
    display: inline-flex; align-items: center; gap: 9px;
    color: var(--muted); font-size: 13px; padding: 10px 14px; max-width: 100%;
  }
  .thinking-bubble span:last-child { overflow-wrap: anywhere; word-break: break-word; min-width: 0; }
  .dots { display: inline-flex; gap: 4px; align-items: center; flex-shrink: 0; }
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
    padding: 8px 14px calc(10px + env(safe-area-inset-bottom));
    background: var(--bg); border-top: 1px solid var(--border); flex-shrink: 0;
  }
  .img-previews { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
  .img-previews:empty { display: none; }
  .img-preview-item { position: relative; }
  .img-preview-item img { height: 54px; border-radius: 8px; border: 1px solid var(--border); }
  .img-preview-item button {
    position: absolute; top: -6px; right: -6px; width: 18px; height: 18px;
    border-radius: 50%; border: none; background: var(--danger); color: #fff; font-size: 11px; cursor: pointer;
  }
  .composer {
    display: flex; align-items: flex-end; gap: 8px;
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 14px; padding: 7px 9px; box-shadow: var(--shadow);
  }
  .composer:focus-within { border-color: var(--accent); }
  .composer textarea {
    flex: 1; min-width: 0; border: none; background: transparent; resize: none; outline: none;
    min-height: 24px; max-height: 135px; font-size: 15px; line-height: 1.45; padding: 3px 2px;
  }

  /* Scrollable Page Views (Butler / Persona / Settings) */
  .page { flex: 1; overflow-y: auto; overflow-x: hidden; padding: 18px; min-width: 0; }
  .grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
    gap: 14px; max-width: 1100px; margin: 0 auto; min-width: 0;
  }
  .card {
    background: var(--panel); border: 1px solid var(--border);
    border-radius: var(--radius); padding: 15px; box-shadow: var(--shadow);
    min-width: 0; overflow: hidden;
  }
  .card.full { grid-column: 1 / -1; }
  .card-head {
    display: flex; align-items: center; justify-content: space-between;
    gap: 8px; flex-wrap: wrap; margin-bottom: 12px;
  }
  .card-title { font-size: 15px; font-weight: 600; margin: 0; }
  .row { display: flex; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; align-items: center; }
  .input {
    flex: 1 1 140px; min-width: 0; width: 100%;
    background: var(--panel-subtle); border: 1px solid var(--border);
    border-radius: 9px; padding: 8px 11px; font-size: 13.5px; outline: none;
  }
  .input:focus { border-color: var(--accent); }
  .select-sm {
    flex: 0 0 auto; width: auto; min-width: 86px;
    background: var(--panel-subtle); border: 1px solid var(--border);
    border-radius: 9px; padding: 8px 10px; font-size: 13px; outline: none;
  }
  /* Custom Unified Select Trigger & Popover/Sheet (彻底替代 Android/系统原生超大字号 <select> 弹窗) */
  .ui-select-btn {
    flex: 0 1 auto; min-width: 108px; max-width: 100%;
    background: var(--panel-subtle); border: 1px solid var(--border);
    border-radius: 9px; padding: 8px 10px; font-size: 13px; line-height: 1.3;
    color: var(--text); cursor: pointer; display: inline-flex;
    align-items: center; justify-content: space-between; gap: 8px;
    text-align: left;
  }
  .ui-select-btn:hover, .ui-select-btn.active { border-color: var(--accent); }
  .ui-select-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .ui-select-caret { font-size: 10px; color: var(--muted); flex-shrink: 0; }
  .ui-select-mask {
    display: none; position: fixed; inset: 0; z-index: 135;
    background: rgba(8, 15, 30, 0.36);
  }
  .ui-select-mask.open { display: block; }
  .ui-select-pop {
    position: fixed; z-index: 136; min-width: 180px; max-width: min(300px, calc(100vw - 24px));
    background: var(--panel); border: 1px solid var(--border); border-radius: 13px;
    padding: 5px; box-shadow: var(--shadow); max-height: min(300px, 65dvh); overflow-y: auto;
  }
  .ui-select-opt {
    width: 100%; border: none; background: transparent; color: var(--text);
    padding: 8px 10px; border-radius: 8px; font-size: 13px; line-height: 1.35;
    text-align: left; cursor: pointer; display: flex; align-items: center;
    justify-content: space-between; gap: 8px;
  }
  .ui-select-opt:hover { background: var(--panel-subtle); }
  .ui-select-opt.selected { background: var(--accent-soft); color: var(--accent); font-weight: 600; }

  /* Directory Picker Modal */
  .dir-modal {
    width: 100%; max-width: 440px; max-height: 82dvh;
    display: flex; flex-direction: column;
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 16px; padding: 15px 16px; box-shadow: var(--shadow);
  }
  .dir-path-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 7px 10px; border-radius: 9px; background: var(--panel-subtle);
    border: 1px solid var(--border); margin-bottom: 8px; font-size: 12px;
  }
  .dir-path-text {
    font-family: "SF Mono", Menlo, monospace; font-size: 11.5px; color: var(--muted);
    word-break: break-all; overflow-wrap: anywhere; min-width: 0; flex: 1;
  }
  .dir-list {
    flex: 1; min-height: 150px; max-height: 260px; overflow-y: auto;
    border: 1px solid var(--border); border-radius: 10px; padding: 4px;
    background: var(--panel-subtle);
  }
  .dir-row {
    width: 100%; border: none; background: transparent; color: var(--text);
    padding: 8px 10px; border-radius: 8px; font-size: 13px; text-align: left;
    cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .dir-row:hover { background: var(--accent-soft); color: var(--accent); }

  /* Filter Chips (替代全屏原生下拉框) */
  .filter-pills { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
  .filter-pill {
    border: 1px solid var(--border); background: var(--panel-subtle); color: var(--muted);
    border-radius: 99px; padding: 5px 11px; font-size: 12px; cursor: pointer; font-weight: 500;
  }
  .filter-pill.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }

  .list-item {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    padding: 10px 0; border-bottom: 1px solid var(--border); font-size: 13.5px; min-width: 0;
  }
  .list-item > div:first-child, .list-item > span:first-child, .list-item > label:first-child {
    min-width: 0; flex: 1; overflow-wrap: anywhere; word-break: break-word;
  }
  .list-item:last-child { border-bottom: none; }
  .tag {
    display: inline-block; font-size: 11px; padding: 2px 7px; border-radius: 6px;
    background: var(--panel-subtle); color: var(--muted); white-space: nowrap; flex-shrink: 0;
  }
  .tag.high { color: var(--danger); background: rgba(220,38,38,0.12); }
  .url-box {
    display: block; padding: 7px 10px; margin: 5px 0; border-radius: 8px;
    background: var(--panel-subtle); border: 1px solid var(--border);
    font-family: "SF Mono", Menlo, monospace; font-size: 12px;
    word-break: break-all; overflow-wrap: anywhere;
  }
  .btn-group { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
  .progress-bar { height: 6px; background: var(--panel-subtle); border-radius: 99px; overflow: hidden; margin-top: 7px; }
  .progress-fill { height: 100%; background: var(--accent); }

  /* Mobile Bottom Nav */
  .bottom-nav {
    display: none; flex-shrink: 0;
    background: var(--panel); border-top: 1px solid var(--border);
    padding: 5px 6px calc(5px + env(safe-area-inset-bottom));
    justify-content: space-around;
  }
  .bottom-nav button {
    flex: 1; border: none; background: transparent; padding: 5px 4px; font-size: 11px;
    color: var(--muted); display: flex; flex-direction: column; align-items: center;
    gap: 2px; cursor: pointer; position: relative;
  }
  .bottom-nav button.active { color: var(--accent); font-weight: 600; }
  .bnav-dot {
    display: none; position: absolute; top: 3px; right: calc(50% - 14px);
    width: 7px; height: 7px; border-radius: 50%; background: var(--warn);
  }
  .bnav-dot.show { display: block; }
  .backdrop { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.48); z-index: 35; }

  /* Built-in Unified Modal & Toast (彻底替代 WKWebView 默认静默拦截的原生 prompt / alert) */
  .pa-modal-mask {
    display: none; position: fixed; inset: 0; z-index: 120;
    background: rgba(8, 15, 30, 0.58); backdrop-filter: blur(4px);
    align-items: center; justify-content: center; padding: 18px;
  }
  .pa-modal-mask.open { display: flex; }
  .pa-modal {
    width: 100%; max-width: 400px; background: var(--panel);
    border: 1px solid var(--border); border-radius: 16px;
    padding: 18px 18px 16px; box-shadow: var(--shadow);
  }
  .pa-modal-title { font-size: 15.5px; font-weight: 700; margin: 0 0 8px; }
  .pa-modal-desc {
    font-size: 13px; color: var(--muted); line-height: 1.6;
    margin-bottom: 12px; white-space: pre-wrap; max-height: 240px; overflow-y: auto;
  }
  .pa-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
  .pa-toast {
    position: fixed; bottom: 76px; left: 50%; transform: translateX(-50%) translateY(12px);
    background: var(--text); color: var(--bg); padding: 8px 16px; border-radius: 99px;
    font-size: 12.5px; font-weight: 600; box-shadow: var(--shadow); z-index: 130;
    opacity: 0; pointer-events: none; transition: opacity 0.18s ease, transform 0.18s ease;
  }
  .pa-toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

  @media (max-width: 780px) {
    .thread-act { opacity: 0.78; }
    .sidebar { position: fixed; inset: 0 auto 0 0; transform: translateX(-100%); width: 268px; }
    .sidebar.open { transform: translateX(0); }
    .backdrop.open { display: block; }
    .menu-toggle { display: inline-flex; align-items: center; justify-content: center; }
    .bottom-nav { display: flex; }
    .composer-wrap { padding: 8px 12px 8px; }
    .topbar { padding: 0 10px; height: 50px; }
    .topbar-status { max-width: 96px; padding: 2px 7px; }
    .pill-btn { max-width: 132px; padding: 4px 9px; font-size: 11.5px; }
    .msg { max-width: 91%; }
    .messages { padding: 12px; gap: 11px; }
    .page { padding: 12px; }
    .grid { grid-template-columns: minmax(0, 1fr); gap: 12px; }
    .card { padding: 14px; }
    .card-title { font-size: 14px; }
    .btn { padding: 7px 12px; font-size: 12.5px; }
    .input { font-size: 13px; padding: 8px 10px; }
    .ui-select-btn { font-size: 12.5px; padding: 8px 10px; }
    .pa-modal { padding: 16px; border-radius: 14px; }
    .pa-modal-title { font-size: 14.5px; }
    .pa-modal-desc { font-size: 12.5px; }
    .ui-select-mask.open { background: rgba(8, 15, 30, 0.52); backdrop-filter: blur(3px); }
  }
</style>
</head>
<body>
<div class="app">
  <div class="backdrop" id="backdrop" onclick="toggleSidebar(false)"></div>

  <aside class="sidebar" id="sidebar">
    <div class="brand">
      <img src="/icon.svg" alt="PocketAgent" />
      <div style="min-width:0">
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
      <span>会话列表（并发隔离）</span>
      <button class="icon-btn" onclick="createNewThread()">+ 新建</button>
    </div>
    <div class="thread-list" id="threadList"></div>
    <div class="archive-section" id="archiveSection" style="display:none">
      <button class="archive-toggle" onclick="toggleArchivedList()">
        <span id="archiveToggleLabel">📦 已归档会话 (0)</span>
        <span id="archiveChevron">▸</span>
      </button>
      <div class="archive-list" id="archivedThreadList" style="display:none"></div>
    </div>
  </aside>

  <main class="main">
    <header class="topbar">
      <div class="topbar-left">
        <button class="menu-toggle" onclick="toggleSidebar()" aria-label="菜单">☰</button>
        <div class="topbar-title" id="topTitle"># default</div>
        <span class="topbar-status" id="topThinkingBadge">
          <span class="pulse" style="width:6px;height:6px"></span>
          <span class="topbar-status-text" id="topThinkingText">思考中</span>
        </span>
      </div>
      <div class="topbar-right" id="topbarChatControls">
        <button class="icon-btn" onclick="exportSessionMarkdownUI()" title="导出当前会话为 Markdown 文档">📥</button>
        <div class="model-dropdown" id="modelDropdown">
          <button class="pill-btn" id="modelPillBtn" onclick="toggleModelMenu(event)" title="切换当前会话模型">
            <span id="modelPillLabel">✨ 默认</span>
            <span style="opacity:.65;font-size:10px;flex-shrink:0">▾</span>
          </button>
          <div class="model-menu" id="modelMenu"></div>
        </div>
      </div>
    </header>

    <!-- 1. 对话视图（任务条与授权卡片严格归属在对话视图内部，切其他 Tab 不残留） -->
    <section class="view active" id="view-chat">
      <div class="approval-stack" id="approvalStack"></div>
      <div class="task-strip" id="taskStrip"></div>
      <div class="messages" id="messages"></div>
      <div class="composer-wrap">
        <div class="img-previews" id="imgPreviews"></div>
        <div class="composer">
          <input type="file" id="imgInput" accept="image/*,.pdf,.docx,.xlsx,.pptx" multiple style="display:none" onchange="handleFiles(this.files)" />
          <button class="icon-btn" onclick="document.getElementById('imgInput').click()" title="上传图片或文档（PDF/Word/Excel/PPT）">📎</button>
          <button class="icon-btn" id="voiceBtn" onclick="toggleVoiceInput()" title="语音输入转文字">🎤</button>
          <textarea id="chatInput" rows="1" placeholder="输入问题或交代事务…"></textarea>
          <button class="btn primary" id="sendBtn" onclick="sendMessage()">发送</button>
        </div>
      </div>
    </section>

    <!-- 2. 今日管家视图 -->
    <section class="view" id="view-butler">
      <div class="page">
        <div class="grid">
          <div class="card full">
            <div class="card-head">
              <h3 class="card-title">🌅 早间简报与晚间复盘</h3>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button class="btn primary" onclick="loadBriefing('morning')">生成早报</button>
                <button class="btn" onclick="loadBriefing('evening')">晚间复盘</button>
                <button class="btn" id="speakBriefBtn" onclick="toggleSpeakBriefing()" style="display:none">🔊 朗读</button>
              </div>
            </div>
            <div id="briefingBox" style="font-size:13.5px;line-height:1.65;color:var(--muted)">
              点击上方按钮，汇总你的当前主线、今日日程、待办优先级与长期目标进展。
            </div>
          </div>

          <div class="card">
            <div class="card-head"><h3 class="card-title">✅ 待办清单（GTD）</h3></div>
            <div class="row">
              <input class="input" id="newTodoTitle" placeholder="新增待办事项…" onkeydown="if(event.key==='Enter')addTodoUI()" />
            </div>
            <div class="row" style="justify-content:space-between">
              <select class="select-sm" id="newTodoPri">
                <option value="high">🔥 高优</option>
                <option value="medium" selected>📌 普通</option>
                <option value="low">🌱 低优</option>
              </select>
              <button class="btn primary" onclick="addTodoUI()">添加待办</button>
            </div>
            <div id="todoListBox"></div>
          </div>

          <div class="card">
            <div class="card-head"><h3 class="card-title">🎯 长期个人目标</h3></div>
            <div class="row">
              <input class="input" id="newGoalTitle" placeholder="立一个跨周/跨月长期目标…" onkeydown="if(event.key==='Enter')addGoalUI()" />
              <button class="btn primary" onclick="addGoalUI()">立项</button>
            </div>
            <div id="goalListBox"></div>
          </div>

          <div class="card">
            <div class="card-head"><h3 class="card-title">⏰ 持久化定时提醒</h3></div>
            <div class="row">
              <input class="input" id="newSchedWhen" placeholder="触发时间：如 每周五 16:30 / 明天 09:00" />
            </div>
            <div class="row">
              <input class="input" id="newSchedText" placeholder="提醒事项内容…" onkeydown="if(event.key==='Enter')addSchedUI()" />
              <button class="btn primary" onclick="addSchedUI()">排定</button>
            </div>
            <div id="schedListBox"></div>
          </div>

          <div class="card">
            <div class="card-head"><h3 class="card-title">📒 随手记（开销 / 健康 / 灵感）</h3></div>
            <div class="row">
              <select class="select-sm" id="newLogCat">
                <option value="expense">💰 记账</option>
                <option value="health">🏃 健康</option>
                <option value="idea">💡 灵感</option>
              </select>
              <input class="input" id="newLogAmt" type="number" step="0.01" placeholder="金额/数值（可选）" />
            </div>
            <div class="row">
              <input class="input" id="newLogSummary" placeholder="摘要：如 午餐牛肉面 / 跑步 5 公里" onkeydown="if(event.key==='Enter')addLogUI()" />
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
            <div class="card-head">
              <h3 class="card-title">🧠 它眼中的你（个人记忆库）</h3>
              <span class="tag" id="personaStatsTag">加载中…</span>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:4px 0 10px;font-size:12.5px;color:var(--muted)">
              <span>语义向量引擎：<code id="embedSpecTag" style="font-size:12px">加载中…</code></span>
              <button class="icon-btn" id="reindexBtn" onclick="reindexEmbeddingsUI()" title="切换或升级向量模型后，用当前引擎重算全部记忆的语义向量">🔄 重建语义索引</button>
            </div>
            <div class="filter-pills" id="memLayerPills">
              <button class="filter-pill active" data-layer="" onclick="setMemLayerFilter('')">全部记忆</button>
              <button class="filter-pill" data-layer="persona" onclick="setMemLayerFilter('persona')">L1 核心画像</button>
              <button class="filter-pill" data-layer="episodic" onclick="setMemLayerFilter('episodic')">L2 情景经历</button>
              <button class="filter-pill" data-layer="semantic" onclick="setMemLayerFilter('semantic')">L3 人物与偏好</button>
            </div>
            <div class="row">
              <input class="input" id="memSearchInput" placeholder="搜索记忆关键词（如：老周、咖啡、汇报习惯）…" oninput="loadMemoriesUI()" />
            </div>
            <details style="margin:6px 0 12px;border:1px solid var(--border);border-radius:10px;padding:9px 12px;background:var(--panel-subtle)">
              <summary style="cursor:pointer;font-size:13px;font-weight:600;color:var(--accent)">+ 手动补充或覆写一条长期记忆</summary>
              <div style="margin-top:10px">
                <div class="row">
                  <select class="select-sm" id="newMemLayer">
                    <option value="persona">L1 核心画像</option>
                    <option value="semantic">L3 人物/偏好</option>
                    <option value="episodic">L2 重要经历</option>
                  </select>
                  <input class="input" id="newMemKey" placeholder="主题键（如 style/tone 或 person/老王）" />
                </div>
                <div class="row" style="margin-bottom:0">
                  <input class="input" id="newMemContent" placeholder="希望助理长期记住的事实、边界或习惯…" />
                  <button class="btn primary" onclick="addMemoryUI()">保存记忆</button>
                </div>
              </div>
            </details>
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
            <div class="card-head">
              <h3 class="card-title">📱 跨端连接与访问口令</h3>
              <span class="tag" id="lanStatusTag">检测中…</span>
            </div>
            <div id="connInfoBox" style="font-size:13.5px;line-height:1.65">加载中…</div>
          </div>

          <div class="card full">
            <div class="card-head">
              <h3 class="card-title">🔑 模型提供商与 API Key</h3>
              <button class="btn primary" onclick="toggleProviderForm()">+ 配置 Key</button>
            </div>
            <div id="providerFormWrap" style="display:none;margin-bottom:14px;padding:13px;border-radius:12px;border:1px solid var(--border);background:var(--panel-subtle)">
              <div style="font-size:12px;color:var(--muted);margin-bottom:8px">一键填入常用厂商模板（密钥将加密权限写入本机 <code>~/.pocketagent/.env</code>，绝不进代码库）：</div>
              <div class="filter-pills" style="margin-bottom:10px">
                <button class="filter-pill" onclick="fillProviderPreset('deepseek')">DeepSeek 官方</button>
                <button class="filter-pill" onclick="fillProviderPreset('claude')">Anthropic Claude</button>
                <button class="filter-pill" onclick="fillProviderPreset('openai')">OpenAI 官方</button>
                <button class="filter-pill" onclick="fillProviderPreset('siliconflow')">硅基流动 (含 bge/Qwen)</button>
                <button class="filter-pill" onclick="fillProviderPreset('ollama')">本地 Ollama (免 Key)</button>
              </div>
              <div class="row">
                <input class="input" id="provName" placeholder="提供商标识（如 deepseek / claude）" />
                <select class="select-sm" id="provProto">
                  <option value="openai-completions">OpenAI 兼容 (/chat)</option>
                  <option value="openai-responses">OpenAI Responses</option>
                  <option value="anthropic-messages">Anthropic 原生</option>
                </select>
              </div>
              <div class="row">
                <input class="input" id="provBaseUrl" placeholder="接口 Base URL（如 https://api.deepseek.com/v1）" />
              </div>
              <div class="row">
                <input class="input" id="provKeyEnv" placeholder="环境变量名（如 DEEPSEEK_API_KEY）" />
                <input class="input" id="provApiKey" type="password" placeholder="填入个人 API Key（留空保留原密钥）" />
              </div>
              <div class="row">
                <input class="input" id="provModels" placeholder="可用模型 ID（逗号分隔，如 deepseek-chat, deepseek-reasoner）" />
              </div>
              <div class="row" style="justify-content:space-between;margin-bottom:4px">
                <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer">
                  <input type="checkbox" id="provApplyRoles" checked />
                  <span>同时设为默认主力模型（自动绑定 smart / fast / reasoning 槽位）</span>
                </label>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                  <button class="btn" onclick="testProviderUI()">⚡ 测试连通性</button>
                  <button class="btn primary" onclick="saveProviderUI()">保存并立即生效</button>
                </div>
              </div>
              <div id="provTestStatus" style="font-size:12px;margin-top:6px"></div>
            </div>
            <div id="providersListBox">加载中…</div>
          </div>

          <div class="card full">
            <div class="card-head">
              <h3 class="card-title">📂 本地知识库挂载</h3>
              <button class="btn primary" onclick="toggleVaultForm()">+ 挂载目录</button>
            </div>
            <div style="font-size:12px;color:var(--muted);margin:-6px 0 10px">支持直接检索阅读 Markdown、Word (.docx)、Excel (.xlsx)、PPT 与 PDF</div>
            <div id="vaultFormWrap" style="display:none;margin-bottom:14px;padding:13px;border-radius:12px;border:1px solid var(--border);background:var(--panel-subtle)">
              <div class="row">
                <input class="input" id="vaultName" placeholder="短名（如 notes / interview）" />
                <select class="select-sm" id="vaultMode">
                  <option value="readonly">🔒 只读模式 (安全)</option>
                  <option value="readwrite">✏️ 允许读写归档</option>
                </select>
              </div>
              <div class="row">
                <input class="input" id="vaultPath" placeholder="本地目录路径（可点右侧直接浏览选择）" />
                <button type="button" class="btn" onclick="openDirPickerUI()">📂 选择目录</button>
              </div>
              <div class="row" style="margin-bottom:0">
                <input class="input" id="vaultDesc" placeholder="用途说明（可选，如：个人面试笔记与简历库）" />
                <button class="btn primary" onclick="saveVaultUI()">保存挂载</button>
              </div>
            </div>
            <div id="vaultsListBox">加载中…</div>
          </div>

          <div class="card full">
            <div class="card-head">
              <h3 class="card-title">🔌 MCP 外部工具服务管理</h3>
              <button class="btn primary" onclick="toggleMcpForm()">+ 添加 MCP</button>
            </div>
            <div id="mcpFormWrap" style="display:none;margin-bottom:14px;padding:13px;border-radius:12px;border:1px solid var(--border);background:var(--panel-subtle)">
              <div class="row">
                <input class="input" id="mcpName" placeholder="服务名（如 github / filesystem）" />
                <select class="select-sm" id="mcpTransport" onchange="onChangeMcpTransport()">
                  <option value="stdio">本地命令 (stdio)</option>
                  <option value="http">远端 HTTP</option>
                </select>
                <select class="select-sm" id="mcpTrust">
                  <option value="ask">🔒 每次询问</option>
                  <option value="allow">✅ 自动放行</option>
                </select>
              </div>
              <div class="row" id="mcpStdioRow">
                <input class="input" id="mcpCommand" placeholder="启动命令（如 npx）" style="flex:0 1 130px" />
                <input class="input" id="mcpArgs" placeholder="参数（空格分隔，如 -y @modelcontextprotocol/server-memory）" />
              </div>
              <div class="row" id="mcpHttpRow" style="display:none">
                <input class="input" id="mcpUrl" placeholder="HTTP MCP 地址（如 http://127.0.0.1:8080/mcp）" />
              </div>
              <div class="row" style="justify-content:flex-end;margin-bottom:0">
                <button class="btn primary" onclick="saveMcpUI()">连接并保存</button>
              </div>
            </div>
            <div id="mcpListBox">加载中…</div>
          </div>

          <div class="card">
            <div class="card-head">
              <h3 class="card-title">⚡ 多模型角色分层路由</h3>
              <button class="icon-btn" onclick="refreshModelsUI(true)">刷新模型目录</button>
            </div>
            <div id="rolesBox"></div>
          </div>

          <div class="card">
            <div class="card-head"><h3 class="card-title">📊 Token 与自动容灾统计</h3></div>
            <div id="usageBox"></div>
          </div>

          <div class="card">
            <div class="card-head"><h3 class="card-title">🌙 夜间免打扰与安全口令</h3></div>
            <div class="row">
              <input class="input" id="quietStart" placeholder="23:00" value="23:00" style="flex:1 1 80px" />
              <span style="color:var(--muted);font-size:13px">至</span>
              <input class="input" id="quietEnd" placeholder="08:00" value="08:00" style="flex:1 1 80px" />
              <button class="btn primary" onclick="saveQuietUI()">保存时段</button>
            </div>
            <div class="row" style="margin-top:10px;margin-bottom:4px">
              <input class="input" id="tokenInput" type="password" placeholder="当前浏览器口令（Bearer Token）" />
              <button class="btn" onclick="saveTokenUI()">更新</button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <nav class="bottom-nav">
      <button class="active" data-bview="chat" onclick="switchView('chat')">
        <span class="bnav-dot" id="bnavApprDot"></span>
        <span>💬</span><span>对话</span>
      </button>
      <button data-bview="butler" onclick="switchView('butler')"><span>🌅</span><span>管家</span></button>
      <button data-bview="persona" onclick="switchView('persona')"><span>🧠</span><span>画像</span></button>
      <button data-bview="settings" onclick="switchView('settings')"><span>⚡</span><span>设置</span></button>
    </nav>
  </main>
</div>

<div class="pa-modal-mask" id="paModalMask" onclick="if(event.target===this)closePaModal(null)">
  <div class="pa-modal">
    <div class="pa-modal-title" id="paModalTitle"></div>
    <div class="pa-modal-desc" id="paModalDesc"></div>
    <input class="input" id="paModalInput" />
    <div class="pa-modal-actions">
      <button class="btn" id="paModalCancelBtn" onclick="closePaModal(null)">取消</button>
      <button class="btn primary" id="paModalOkBtn" onclick="confirmPaModal()">确定</button>
    </div>
  </div>
</div>

<div class="ui-select-mask" id="uiSelectMask" onclick="if(event.target===this)closeUiSelect()">
  <div class="ui-select-pop" id="uiSelectPop"></div>
</div>

<div class="pa-modal-mask" id="dirPickerMask" onclick="if(event.target===this)closeDirPickerUI()">
  <div class="dir-modal">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">
      <div class="pa-modal-title" style="margin:0">📂 选择服务器文件夹</div>
      <button type="button" class="icon-btn" id="macNativeDirBtn" style="display:none;color:var(--accent)" onclick="triggerMacFinderPicker()">🖥 用访达选…</button>
    </div>
    <div class="filter-pills" id="dirShortcutsBox" style="margin-bottom:8px"></div>
    <div class="dir-path-bar">
      <span class="dir-path-text" id="dirCurrentPath">~</span>
      <button type="button" class="icon-btn" id="dirUpBtn" onclick="browseDirUp()">⬆️ 上级</button>
    </div>
    <div class="dir-list" id="dirListBox">加载目录中…</div>
    <div class="pa-modal-actions" style="margin-top:12px">
      <button type="button" class="btn" onclick="closeDirPickerUI()">取消</button>
      <button type="button" class="btn primary" onclick="confirmDirPickerUI()">✓ 选择当前目录</button>
    </div>
  </div>
</div>
<div class="pa-toast" id="paToast"></div>

<script>
const VIEW_TITLES = {
  butler: '🌅 今日管家',
  persona: '🧠 懂我的画像',
  settings: '⚡ 模型与连接',
};

const savedCustomThreads = (() => {
  try { return JSON.parse(localStorage.getItem('pa_custom_threads') || '[]'); } catch { return []; }
})();
const state = {
  view: 'chat',
  activeThread: localStorage.getItem('pa_thread') || 'default',
  threads: new Set(['default', 'work', 'life', ...savedCustomThreads]),
  archivedThreads: new Set(),
  showArchived: false,
  runningThreads: new Set(),
  thinkingByThread: {},
  streamingByThread: {},
  sendingThreads: new Set(),
  lastRenderSig: '',
  memLayerFilter: '',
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
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function copyText(text, btn) {
  navigator.clipboard.writeText(text).then(() => {
    if (!btn) return;
    const old = btn.textContent;
    btn.textContent = '已复制 ✓';
    setTimeout(() => { btn.textContent = old; }, 1200);
  }).catch(() => {});
}

let modalResolver = null;
let modalIsInput = false;
function uiPrompt(title, defaultVal = '', desc = '') {
  return new Promise((resolve) => {
    modalResolver = resolve;
    modalIsInput = true;
    document.getElementById('paModalTitle').textContent = title;
    const descEl = document.getElementById('paModalDesc');
    descEl.textContent = desc;
    descEl.style.display = desc ? 'block' : 'none';
    const inputEl = document.getElementById('paModalInput');
    inputEl.style.display = 'block';
    inputEl.value = defaultVal;
    document.getElementById('paModalCancelBtn').style.display = 'inline-block';
    document.getElementById('paModalMask').classList.add('open');
    setTimeout(() => { inputEl.focus(); inputEl.select(); }, 20);
  });
}

function uiAlert(title, body = '') {
  return new Promise((resolve) => {
    modalResolver = resolve;
    modalIsInput = false;
    document.getElementById('paModalTitle').textContent = title;
    const descEl = document.getElementById('paModalDesc');
    descEl.textContent = body;
    descEl.style.display = body ? 'block' : 'none';
    document.getElementById('paModalInput').style.display = 'none';
    document.getElementById('paModalCancelBtn').style.display = 'none';
    document.getElementById('paModalMask').classList.add('open');
    setTimeout(() => document.getElementById('paModalOkBtn').focus(), 20);
  });
}

function uiConfirm(title, body = '') {
  return new Promise((resolve) => {
    modalResolver = (v) => resolve(Boolean(v));
    modalIsInput = false;
    document.getElementById('paModalTitle').textContent = title;
    const descEl = document.getElementById('paModalDesc');
    descEl.textContent = body;
    descEl.style.display = body ? 'block' : 'none';
    document.getElementById('paModalInput').style.display = 'none';
    document.getElementById('paModalCancelBtn').style.display = 'inline-block';
    document.getElementById('paModalMask').classList.add('open');
    setTimeout(() => document.getElementById('paModalOkBtn').focus(), 20);
  });
}

function confirmPaModal() {
  const val = modalIsInput ? document.getElementById('paModalInput').value : true;
  closePaModal(val);
}

function closePaModal(result) {
  document.getElementById('paModalMask').classList.remove('open');
  const fn = modalResolver;
  modalResolver = null;
  if (fn) fn(result);
}

let toastTimer = null;
function uiToast(msg) {
  const el = document.getElementById('paToast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2000);
}

/* 安全的分阶段 Markdown 渲染器：先抽离代码块占位，绝不被空行切碎 <pre>，代码仅在块内横向滚动 */
const codeStore = [];
function copyCodeByIndex(idx, btn) {
  if (codeStore[idx] !== undefined) copyText(codeStore[idx], btn);
}

function renderMarkdown(md) {
  const localCodes = [];
  let raw = String(md ?? '').replace(/\\r\\n/g, '\\n');

  // 1. 先完整保护围栏代码块（含内部空行），避免后续按段落切分撕裂 <pre>
  raw = raw.replace(/\`\`\`([a-zA-Z0-9_+-]*)\\n?([\\s\\S]*?)\`\`\`/g, (_, lang, code) => {
    const trimmed = code.replace(/\\n+$/, '');
    const storeIdx = codeStore.length;
    codeStore.push(trimmed);
    const localIdx = localCodes.length;
    localCodes.push(
      '<div class="code-wrap">' +
        '<div class="code-head"><span>' + escapeHtml(lang || 'code') + '</span>' +
        '<button class="code-copy" onclick="copyCodeByIndex(' + storeIdx + ', this)">复制</button></div>' +
        '<pre><code>' + escapeHtml(trimmed) + '</code></pre>' +
      '</div>'
    );
    return '\\u0000CODE_' + localIdx + '\\u0000';
  });

  // 2. 转义其余普通文本与行内语法
  let text = escapeHtml(raw);
  text = text.replace(/\`([^\`\\n]+)\`/g, '<code>$1</code>');
  text = text.replace(/\\*\\*([^*\\n]+)\\*\\*/g, '<strong>$1</strong>');
  text = text.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^)\\s]+)\\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  // 3. 按空行分段处理标题、列表、表格与普通段落
  const blocks = text.split(/\\n{2,}/).map((b) => {
    const trimmed = b.trim();
    if (!trimmed) return '';
    if (/^\\u0000CODE_\\d+\\u0000$/.test(trimmed)) return trimmed;

    // 简易表格渲染（包裹横向滚动容器防撑宽页面）
    const lines = trimmed.split('\\n');
    if (lines.length >= 2 && lines[0].includes('|') && /^\\s*\\|?[-:|\\s]+\\|?\\s*$/.test(lines[1])) {
      const parseRow = (r) => r.replace(/^\\s*\\||\\|\\s*$/g, '').split('|').map((c) => c.trim());
      const heads = parseRow(lines[0]);
      const rows = lines.slice(2).filter((l) => l.includes('|')).map(parseRow);
      return '<div class="table-wrap"><table><thead><tr>' +
        heads.map((h) => '<th>' + h + '</th>').join('') +
        '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') +
        '</tbody></table></div>';
    }

    if (/^#{1,3}\\s+/.test(trimmed) && lines.length === 1) {
      const m = trimmed.match(/^(#{1,3})\\s+(.+)$/);
      if (m) {
        const sz = m[1].length === 1 ? '15.5px' : (m[1].length === 2 ? '14.5px' : '14px');
        return '<div style="font-weight:700;font-size:' + sz + ';margin:6px 0 3px">' + m[2] + '</div>';
      }
    }

    if (lines.every((l) => /^\\s*[-*]\\s+/.test(l))) {
      return '<ul>' + lines.map((l) => '<li>' + l.replace(/^\\s*[-*]\\s+/, '') + '</li>').join('') + '</ul>';
    }
    if (lines.every((l) => /^\\s*\\d+\\.\\s+/.test(l))) {
      return '<ol>' + lines.map((l) => '<li>' + l.replace(/^\\s*\\d+\\.\\s+/, '') + '</li>').join('') + '</ol>';
    }

    const formatted = lines.map((l) => {
      const hm = l.match(/^(#{1,3})\\s+(.+)$/);
      return hm ? '<strong>' + hm[2] + '</strong>' : l;
    }).join('<br/>');
    return '<p>' + formatted + '</p>';
  });

  let finalHtml = blocks.filter(Boolean).join('');
  finalHtml = finalHtml.replace(/\\u0000CODE_(\\d+)\\u0000/g, (_, idx) => localCodes[Number(idx)] || '');
  if (codeStore.length > 300) codeStore.splice(0, codeStore.length - 150);
  return finalHtml;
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
  updateTopbarByView();
  if (v === 'butler') refreshButlerData();
  if (v === 'persona') loadMemoriesUI();
  if (v === 'settings') {
    refreshConnInfoUI();
    refreshProvidersUI();
    refreshVaultsUI();
    refreshMcpUI();
    refreshModelsUI(false);
    refreshUsageUI();
  }
}

function renderThreads() {
  const box = document.getElementById('threadList');
  const allNames = [...state.threads];
  const activeNames = allNames.filter((t) => !state.archivedThreads.has(t));
  const archivedNames = allNames.filter((t) => state.archivedThreads.has(t));

  box.innerHTML = activeNames.map((t) => {
    const busy = state.runningThreads.has(t) || Boolean(state.thinkingByThread[t]);
    const canManage = t !== 'default';
    return '<div class="thread-row ' + (t === state.activeThread ? 'active' : '') + '">' +
      '<button class="thread-item" onclick="selectThread(\\'' + escapeHtml(t) + '\\')">' +
        '<span class="thread-name"># ' + escapeHtml(t) + '</span>' +
        (busy ? '<span class="pulse"></span>' : '') +
      '</button>' +
      (canManage
        ? '<button class="thread-act" title="重命名会话" onclick="renameThreadUI(event, \\'' + escapeHtml(t) + '\\')">改名</button>' +
          '<button class="thread-act" title="归档此会话" onclick="archiveThreadUI(event, \\'' + escapeHtml(t) + '\\', true)">归档</button>' +
          '<button class="thread-act danger" title="彻底删除会话" onclick="deleteThreadUI(event, \\'' + escapeHtml(t) + '\\')">×</button>'
        : '') +
    '</div>';
  }).join('');

  const archSec = document.getElementById('archiveSection');
  const archList = document.getElementById('archivedThreadList');
  if (archivedNames.length > 0) {
    archSec.style.display = 'block';
    document.getElementById('archiveToggleLabel').textContent = '📦 已归档 (' + archivedNames.length + ')';
    document.getElementById('archiveChevron').textContent = state.showArchived ? '▾' : '▸';
    archList.style.display = state.showArchived ? 'flex' : 'none';
    archList.innerHTML = archivedNames.map((t) =>
      '<div class="thread-row ' + (t === state.activeThread ? 'active' : '') + '" style="opacity:0.82">' +
        '<button class="thread-item" onclick="selectThread(\\'' + escapeHtml(t) + '\\')">' +
          '<span class="thread-name"># ' + escapeHtml(t) + '</span>' +
        '</button>' +
        '<button class="thread-act" style="opacity:0.9;color:var(--accent)" title="恢复到活跃列表" onclick="archiveThreadUI(event, \\'' + escapeHtml(t) + '\\', false)">恢复</button>' +
        '<button class="thread-act danger" style="opacity:0.85" title="彻底删除" onclick="deleteThreadUI(event, \\'' + escapeHtml(t) + '\\')">×</button>' +
      '</div>'
    ).join('');
  } else {
    archSec.style.display = 'none';
  }
  updateTopbarByView();
}

function toggleArchivedList() {
  state.showArchived = !state.showArchived;
  renderThreads();
}

async function archiveThreadUI(ev, thread, archived) {
  ev.stopPropagation();
  try {
    const res = await api('/sessions/' + encodeURIComponent(thread) + '/archive', {
      method: 'POST',
      body: JSON.stringify({ archived }),
    });
    state.archivedThreads = new Set(res.archivedThreads || []);
    if (archived && state.activeThread === thread) {
      const fallback = [...state.threads].find((x) => !state.archivedThreads.has(x)) || 'default';
      await selectThread(fallback);
    } else {
      renderThreads();
    }
    uiToast(archived ? ('已归档会话 # ' + thread) : ('已恢复会话 # ' + thread));
  } catch (e) {
    await uiAlert('操作失败', e.message);
  }
}

function shortModelLabel(val) {
  if (!val) return '✨ 默认';
  const presets = { fast: '⚡ 极速', smart: '✨ 均衡', reasoning: '🧠 推理', vision: '👁 识图', local: '🔒 本地' };
  if (presets[val]) return presets[val];
  const slash = val.indexOf('/');
  return '📦 ' + (slash >= 0 ? val.slice(slash + 1) : val);
}

/* 顶栏严格按当前 Tab 展示：仅在「对话」页展示当前会话名、短状态胶囊与模型选择器，绝不跨 Tab 残留或挤压重叠 */
function updateTopbarByView() {
  const titleEl = document.getElementById('topTitle');
  const badge = document.getElementById('topThinkingBadge');
  const textEl = document.getElementById('topThinkingText');
  const chatRight = document.getElementById('topbarChatControls');

  if (state.view !== 'chat') {
    titleEl.textContent = VIEW_TITLES[state.view] || 'PocketAgent';
    badge.classList.remove('show');
    chatRight.style.display = 'none';
    return;
  }

  chatRight.style.display = 'flex';
  const isArch = state.archivedThreads.has(state.activeThread);
  titleEl.textContent = '# ' + state.activeThread + (isArch ? ' (已归档)' : '');

  const bound = state.threadModels[state.activeThread] || '';
  const labelEl = document.getElementById('modelPillLabel');
  if (labelEl) labelEl.textContent = shortModelLabel(bound);
  renderModelMenuItems();

  const thinking = state.thinkingByThread[state.activeThread];
  const sending = state.sendingThreads.has(state.activeThread);
  const busyTask = state.runningThreads.has(state.activeThread);
  if (sending || thinking || busyTask) {
    badge.classList.add('show');
    // 顶栏保持精炼短词防止小屏挤压；完整工具动作描述已在下方任务卡片与对话气泡中展示
    textEl.textContent = sending ? '发送中' : (busyTask ? '后台执行中' : '思考中');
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
  updateTopbarByView();
}

async function selectThread(t) {
  state.activeThread = t;
  state.lastRenderSig = '';
  localStorage.setItem('pa_thread', t);
  state.threads.add(t);
  localStorage.setItem('pa_custom_threads', JSON.stringify([...state.threads]));
  switchView('chat');
  renderThreads();
  renderTaskStrip();
  await loadThreadHistory(t);
}

async function createNewThread() {
  const suggested = 'topic-' + Math.floor(Math.random() * 900 + 100);
  const name = await uiPrompt('新建并发会话', suggested, '不同会话各自拥有独立上下文，可同时并发执行不同任务且互不干扰：');
  if (!name || !name.trim()) return;
  const clean = name.trim().replace(/^#+\\s*/, '');
  if (!clean) return;
  await selectThread(clean);
  uiToast('已切换到新会话 # ' + clean);
  setTimeout(() => document.getElementById('chatInput').focus(), 40);
}

async function loadThreadHistory(t) {
  try {
    const data = await api('/sessions/' + encodeURIComponent(t));
    reconcileThreadMessages(t, data.messages || []);
    if (data.streaming && (data.streaming.content || data.streaming.reasoning)) {
      state.streamingByThread[t] = data.streaming;
    } else {
      delete state.streamingByThread[t];
    }
    if (data.busy) {
      state.thinkingByThread[t] = data.thinkingDetail || state.thinkingByThread[t] || '正在思考…';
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
  const liveStream = state.streamingByThread[state.activeThread];
  const hasLiveStream = Boolean(liveStream && (liveStream.content || liveStream.reasoning));
  const activeThinking = state.thinkingByThread[state.activeThread] || (state.runningThreads.has(state.activeThread) ? '后台执行任务中…' : '');
  const lastMsg = list[list.length - 1];
  const sig = [
    state.activeThread,
    list.length,
    lastMsg ? (lastMsg.role + ':' + (lastMsg.sending ? '1' : '0') + ':' + String(lastMsg.content || '').length + ':' + String(lastMsg.reasoning || '').length) : 'empty',
    hasLiveStream ? (String(liveStream.reasoning || '').length + ':' + String(liveStream.content || '').length) : 'nostream',
    activeThinking
  ].join('|');
  if (sig === state.lastRenderSig) return;
  state.lastRenderSig = sig;

  if (list.length === 0 && !activeThinking && !hasLiveStream) {
    box.innerHTML =
      '<div class="empty-hero">' +
      '<img src="/icon.svg" style="width:52px;height:52px;border-radius:14px" />' +
      '<h2>你好，我是你的随身个人助理</h2>' +
      '<p>跨会话并发执行 · 自动沉淀习惯与人物画像 · 管理日程待办与随手记 · 支持拍照/粘贴截图提问</p>' +
      '<div class="quick-chips">' +
      '<button class="chip" onclick="quickAsk(\\'帮我生成一份今日早间简报\\')">🌅 今日早间简报</button>' +
      '<button class="chip" onclick="quickAsk(\\'每周五 16:30 提醒我汇总周报\\')">⏰ 设每周五周报提醒</button>' +
      '<button class="chip" onclick="quickAsk(\\'看看目前我有哪些未完成的待办？\\')">✅ 查看未完待办</button>' +
      '<button class="chip" onclick="quickAsk(\\'根据你的记忆，总结一下我的工作习惯和偏好\\')">🧠 你对我的了解</button>' +
      '</div></div>';
    return;
  }
  let html = list.map((m, idx) => {
    const role = m.role === 'user' ? 'user' : 'assistant';
    const imgs = (m.images || []).map((im) => {
      const src = im.url || ('data:' + (im.mediaType || 'image/png') + ';base64,' + im.base64);
      return '<img src="' + src + '" />';
    }).join('');
    const metaText = m.sending
      ? '发送中…'
      : (m.at ? new Date(m.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
    const speakBtn = role === 'assistant' && m.content
      ? '<button class="meta-btn" onclick="speakMessageAt(' + idx + ')" title="语音朗读此条回复">🔊 朗读</button>'
      : '';
    const thinkHtml = m.reasoning
      ? '<details class="think-box">' +
          '<summary>💭 深度思考过程（' + m.reasoning.length + ' 字 · 点击展开）</summary>' +
          '<div class="think-body">' + escapeHtml(m.reasoning) + '</div>' +
        '</details>'
      : '';
    return '<div class="msg ' + role + '">' +
      (imgs ? '<div class="msg-imgs">' + imgs + '</div>' : '') +
      '<div class="bubble">' + thinkHtml + renderMarkdown(m.content || '') + '</div>' +
      ((metaText || speakBtn) ? '<div class="msg-meta">' + escapeHtml(metaText) + speakBtn + '</div>' : '') +
      '</div>';
  }).join('');

  if (hasLiveStream) {
    const rText = liveStream.reasoning || '';
    const cText = liveStream.content || '';
    const liveThinkHtml = rText
      ? '<details class="think-box" ' + (cText ? '' : 'open') + '>' +
          '<summary>💭 ' + (cText ? ('深度思考已完成（' + rText.length + ' 字）') : '正在深度思考…') + '</summary>' +
          '<div class="think-body">' + escapeHtml(rText) + (cText ? '' : '▍') + '</div>' +
        '</details>'
      : '';
    html +=
      '<div class="msg assistant">' +
        '<div class="bubble">' +
          liveThinkHtml +
          (cText ? (renderMarkdown(cText) + '<span class="stream-cursor">▍</span>') : '') +
        '</div>' +
      '</div>';
  } else if (activeThinking) {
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
    if (file.type.startsWith('image/')) {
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
      continue;
    }
    // P22：文档上传（pdf/docx/xlsx/pptx）→ 调用 /upload-doc 提取正文后填入输入框
    const ext = (file.name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
    if (['pdf', 'docx', 'xlsx', 'pptx'].includes(ext)) {
      uploadDocumentToInput(file);
    }
  }
}

async function uploadDocumentToInput(file) {
  const ext = (file.name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
  uiToast('正在解析 ' + file.name + ' …');
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ''));
      r.onerror = reject;
      r.readAsDataURL(file);
    });
    const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) throw new Error('文件读取失败');
    const r = await api('/upload-doc', {
      method: 'POST',
      body: JSON.stringify({ filename: file.name, base64: m[2] }),
    });
    const text = (r.text || '').slice(0, 20000);
    const input = document.getElementById('chatInput');
    const prefix = '请帮我分析这份文档「' + file.name + '」（已提取 ' + (r.chars || 0) + ' 字）：\\n\\n';
    input.value = (input.value ? (input.value + '\\n\\n') : '') + prefix + text;
    input.dispatchEvent(new Event('input'));
    input.focus();
    uiToast('文档已解析填入输入框 ✓');
  } catch (err) {
    uiAlert('文档解析失败', (err && err.message) ? err.message : String(err));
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
  if (sendBtn) sendBtn.textContent = '发送中';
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
        delete state.streamingByThread[thread];
        delete pollTimers[thread];
        renderThreads();
        if (thread === state.activeThread) renderMessages();
        return;
      }
    } catch {}
    if (Date.now() - startedAt < 120000) {
      pollTimers[thread] = setTimeout(step, 450);
    } else {
      delete state.thinkingByThread[thread];
      delete state.streamingByThread[thread];
      delete pollTimers[thread];
      renderThreads();
      if (thread === state.activeThread) renderMessages();
    }
  };
  pollTimers[thread] = setTimeout(step, 400);
}

async function syncFromServer(thread) {
  const th = thread || state.activeThread;
  const data = await api('/sync?thread=' + encodeURIComponent(th));
  if (data.threadModels && typeof data.threadModels === 'object') {
    state.threadModels = data.threadModels;
  }
  if (Array.isArray(data.archivedThreads)) {
    state.archivedThreads = new Set(data.archivedThreads);
    for (const a of data.archivedThreads) state.threads.add(a);
  }
  const srvMsgs = data.messages || [];
  const prevMsgs = state.messagesByThread[th] || [];
  const prevLen = prevMsgs.length;
  if (!state.sendingThreads.has(th) && (srvMsgs.length >= prevLen || !state.thinkingByThread[th])) {
    state.messagesByThread[th] = srvMsgs;
  }
  if (data.streaming && (data.streaming.content || data.streaming.reasoning)) {
    state.streamingByThread[th] = data.streaming;
  } else {
    delete state.streamingByThread[th];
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
  if (th === state.activeThread) {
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
  const bnavDot = document.getElementById('bnavApprDot');
  const hasAppr = state.approvals.length > 0;
  badge.style.display = hasAppr ? 'inline-block' : 'none';
  badge.textContent = String(state.approvals.length);
  if (bnavDot) bnavDot.classList.toggle('show', hasAppr);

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
      '<div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">' +
        '<span class="pulse"></span>' +
        '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0">' +
          escapeHtml(t.goal) +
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
  const note = await uiPrompt('中途纠偏 / 补充条件', '', '下一步模型决策前立即生效；表达通用习惯时会自动沉淀进个人画像：');
  if (!note || !note.trim()) return;
  await api('/tasks/' + encodeURIComponent(id) + '/steer', { method: 'POST', body: JSON.stringify({ note }) });
  uiToast('已注入纠偏指示 ✓');
}

async function cancelTaskUI(id) {
  await api('/tasks/' + encodeURIComponent(id) + '/cancel', { method: 'POST', body: '{}' });
}

/* Butler View */
let lastBriefingPlainText = '';
async function loadBriefing(kind) {
  const box = document.getElementById('briefingBox');
  const speakBtn = document.getElementById('speakBriefBtn');
  box.innerHTML = '正在生成…';
  try {
    const res = await api('/briefing?kind=' + kind + '&polish=1');
    lastBriefingPlainText = stripMarkdownForSpeech(res.briefing.body || '');
    box.innerHTML = renderMarkdown(res.briefing.body);
    if (speakBtn) speakBtn.style.display = lastBriefingPlainText ? 'inline-block' : 'none';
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
    ? '<div style="color:var(--muted);font-size:13px;padding-top:4px">暂无未完待办</div>'
    : todosRes.todos.map((t) =>
        '<div class="list-item">' +
          '<label style="display:flex;gap:8px;align-items:flex-start;cursor:pointer">' +
            '<input type="checkbox" style="margin-top:3px" onchange="completeTodoUI(\\'' + t.id + '\\')" />' +
            '<span>' + escapeHtml(t.title) + (t.dueAt ? ' <span class="tag">截止 ' + escapeHtml(t.dueAt) + '</span>' : '') + '</span>' +
          '</label>' +
          '<span class="tag ' + (t.priority === 'high' ? 'high' : '') + '">' + escapeHtml(t.priority) + '</span>' +
        '</div>'
      ).join('');

  document.getElementById('goalListBox').innerHTML = (goalsRes.goals || []).length === 0
    ? '<div style="color:var(--muted);font-size:13px;padding-top:4px">暂无长期目标</div>'
    : goalsRes.goals.map((g) =>
        '<div class="list-item" style="flex-direction:column;align-items:stretch">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px">' +
            '<strong style="min-width:0;overflow-wrap:anywhere">' + escapeHtml(g.title) + '</strong>' +
            '<button class="icon-btn" onclick="bumpGoalUI(\\'' + g.id + '\\',' + g.progress + ')">' + g.progress + '% · 更新</button>' +
          '</div>' +
          '<div class="progress-bar"><div class="progress-fill" style="width:' + g.progress + '%"></div></div>' +
        '</div>'
      ).join('');

  document.getElementById('schedListBox').innerHTML = (schedRes.schedules || []).length === 0
    ? '<div style="color:var(--muted);font-size:13px;padding-top:4px">暂无定时提醒</div>'
    : schedRes.schedules.map((s) =>
        '<div class="list-item">' +
          '<div><strong>' + new Date(s.at).toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false }) + '</strong> ' +
            escapeHtml(s.text) + (s.rule ? ' <span class="tag">' + escapeHtml(s.spec) + '</span>' : '') + '</div>' +
          '<button class="icon-btn" onclick="delSchedUI(\\'' + s.id + '\\')">取消</button>' +
        '</div>'
      ).join('');

  document.getElementById('logListBox').innerHTML = (logsRes.logs || []).length === 0
    ? '<div style="color:var(--muted);font-size:13px;padding-top:4px">近 14 天暂无随手记</div>'
    : logsRes.logs.slice(0, 10).map((l) =>
        '<div class="list-item">' +
          '<span><span class="tag">#' + escapeHtml(l.category) + '</span> ' + escapeHtml(l.summary) + '</span>' +
          '<strong style="flex-shrink:0">' + (l.amount !== undefined ? l.amount + ' ' + (l.unit || '') : '') + '</strong>' +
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
  const next = await uiPrompt('更新目标完成百分比 (0~100)', String(cur));
  if (next === null) return;
  await api('/goals/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ progress: Number(next) }) });
  refreshButlerData();
  uiToast('目标进度已更新 ✓');
}
async function addSchedUI() {
  const w = document.getElementById('newSchedWhen');
  const t = document.getElementById('newSchedText');
  if (!w.value.trim() || !t.value.trim()) return;
  try {
    await api('/schedules', { method: 'POST', body: JSON.stringify({ when: w.value.trim(), text: t.value.trim(), threadId: state.activeThread }) });
    w.value = ''; t.value = '';
    refreshButlerData();
    uiToast('定时提醒已排定 ✓');
  } catch (e) { await uiAlert('排定提醒失败', e.message); }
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
function setMemLayerFilter(layer) {
  state.memLayerFilter = layer;
  document.querySelectorAll('#memLayerPills .filter-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.layer === layer);
  });
  loadMemoriesUI();
}

async function loadMemoriesUI() {
  const q = document.getElementById('memSearchInput').value.trim();
  const layer = state.memLayerFilter || '';
  const [pData, mData, eData] = await Promise.all([
    api('/persona').catch(() => ({ stats: { persona: 0, episodic: 0, semantic: 0, superseded: 0 } })),
    api('/memories?q=' + encodeURIComponent(q) + '&layer=' + encodeURIComponent(layer)).catch(() => ({ memories: [] })),
    api('/memories/embedding-status').catch(() => null),
  ]);
  const st = pData.stats;
  const total = st.persona + st.episodic + st.semantic;
  document.getElementById('memBadge').textContent = String(total);
  document.getElementById('personaStatsTag').textContent =
    '画像 ' + st.persona + ' · 经历 ' + st.episodic + ' · 偏好 ' + st.semantic;

  const specTag = document.getElementById('embedSpecTag');
  const reBtn = document.getElementById('reindexBtn');
  if (eData && eData.spec) {
    specTag.textContent = eData.spec + ' (' + eData.dims + ' 维)' +
      (eData.remoteConfigured ? ' · 远程 ' + eData.remoteSpec : ' · 本地特征哈希');
    reBtn.disabled = !eData.remoteConfigured;
    reBtn.title = eData.remoteConfigured
      ? '用当前远程引擎（' + eData.remoteSpec + '）重算全部记忆的语义向量'
      : '未配置远程 embedding 槽位，请先挂载含 embedding 模型的 provider';
  } else {
    specTag.textContent = '本地特征哈希（128 维）';
    reBtn.disabled = true;
  }

  const box = document.getElementById('memoryListBox');
  const items = mData.memories || [];
  box.innerHTML = items.length === 0
    ? '<div style="color:var(--muted);padding:10px 0;font-size:13px">暂无匹配记录。日常对话中助理会自动沉淀你的习惯与联系人背景，全部支持随时查看演变或彻底遗忘。</div>'
    : items.map((m) =>
        '<div class="list-item">' +
          '<div>' +
            '<span class="tag">' + escapeHtml(m.layer + '/' + m.category) + '</span> ' +
            '<strong>' + escapeHtml(m.key) + '</strong>：' + escapeHtml(m.content) +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-shrink:0">' +
            '<button class="icon-btn" onclick="showHistoryUI(\\'' + escapeHtml(m.key) + '\\')">演变</button>' +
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
async function reindexEmbeddingsUI() {
  const btn = document.getElementById('reindexBtn');
  btn.disabled = true;
  btn.textContent = '正在重建…';
  try {
    const r = await api('/memories/reindex', { method: 'POST', body: '{}' });
    await uiAlert(
      '语义索引已重建',
      '引擎：' + r.spec + '\\n重算记忆：' + r.updated + ' 条\\n维度：' + r.dims + '\\n耗时：' + r.elapsedMs + ' ms'
    );
  } catch (e) {
    await uiAlert('重建失败', (e && e.message) ? e.message : String(e));
  } finally {
    btn.textContent = '🔄 重建语义索引';
    loadMemoriesUI();
  }
}
async function showHistoryUI(key) {
  const data = await api('/memories?history=' + encodeURIComponent(key));
  const lines = (data.history || []).map((h, i) =>
    (i + 1) + '. [' + new Date(h.createdAt).toISOString().slice(0, 10) + '] ' +
    (h.supersededBy ? '(已归档) ' : '(当前生效) ') + h.content
  );
  await uiAlert('「' + key + '」的演化历史', lines.join('\\n') || '无历史记录');
}

/* Settings & Models View */
async function refreshConnInfoUI() {
  const box = document.getElementById('connInfoBox');
  const tag = document.getElementById('lanStatusTag');
  const isAndroidHost = Boolean(window.PocketAndroid && typeof window.PocketAndroid.openConfig === 'function');
  const hasKeepAliveApi = Boolean(window.PocketAndroid && typeof window.PocketAndroid.isKeepAliveEnabled === 'function');
  const keepOn = hasKeepAliveApi ? Boolean(window.PocketAndroid.isKeepAliveEnabled()) : false;
  const androidBtnHtml = isAndroidHost
    ? '<div style="display:flex;flex-direction:column;gap:8px;margin-bottom:12px">' +
        '<button class="btn primary" style="width:100%" onclick="window.PocketAndroid.openConfig()">🔌 切换连接的服务器地址或口令</button>' +
        (hasKeepAliveApi
          ? '<button class="btn" style="width:100%" onclick="toggleAndroidKeepAliveUI()">' +
              (keepOn ? '🔔 锁屏后台守护推送：已开启（点击关闭）' : '🔕 锁屏后台守护推送：已关闭（点击开启）') +
            '</button>'
          : '') +
      '</div>'
    : '';
  try {
    const info = await api('/connection');
    tag.textContent = info.lanListening ? '局域网已开启 (:' + info.port + ')' : '仅本机 (:' + info.port + ')';
    const urls = (info.lanUrls && info.lanUrls.length) ? info.lanUrls : ['http://127.0.0.1:' + info.port];
    const tok = info.token || '（当前未设口令）';
    const tun = info.tunnel || {};
    const fullTunnelLink = tun.publicUrl ? (tun.publicUrl + (info.token ? '/?token=' + info.token : '')) : '';
    const tunHtml = tun.publicUrl
      ? '<div style="margin:6px 0 12px;padding:11px 12px;border-radius:11px;background:var(--accent-soft)">' +
          '<div style="font-weight:600;font-size:13px">🌐 公网穿透地址（5G / 公司 Wi-Fi 直连）</div>' +
          '<span class="url-box">' + escapeHtml(tun.publicUrl) + '</span>' +
          '<div class="btn-group">' +
            '<button class="icon-btn" onclick="copyText(\\'' + escapeHtml(fullTunnelLink) + '\\', this)">📋 复制完整连接链接</button>' +
            '<button class="icon-btn" onclick="copyText(\\'' + escapeHtml(tun.publicUrl) + '\\', this)">复制地址</button>' +
            '<button class="icon-btn" onclick="toggleTunnelUI(false)">关闭穿透</button>' +
          '</div>' +
        '</div>'
      : (tun.available
          ? '<div style="margin:8px 0"><button class="btn primary" style="width:100%" onclick="toggleTunnelUI(true)">🌐 开启公网 HTTPS 穿透（5G 可连）</button></div>'
          : '');
    box.innerHTML =
      androidBtnHtml +
      tunHtml +
      '<div style="font-weight:600;font-size:13px;margin-top:4px">🏠 局域网地址（同一家庭路由器下可用）</div>' +
      urls.map((u) =>
        '<div style="display:flex;align-items:center;gap:8px;margin:5px 0">' +
          '<span class="url-box" style="margin:0;flex:1">' + escapeHtml(u) + '</span>' +
          '<button class="icon-btn" onclick="copyText(\\'' + escapeHtml(u) + '\\', this)">复制</button>' +
        '</div>'
      ).join('') +
      '<div style="margin-top:10px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">' +
        '<span><strong>访问口令：</strong><code>' + escapeHtml(tok) + '</code></span>' +
        (info.token ? '<button class="icon-btn" onclick="copyText(\\'' + escapeHtml(info.token) + '\\', this)">复制口令</button>' : '') +
      '</div>';
  } catch (e) {
    box.innerHTML = androidBtnHtml + '<div>无法读取连接信息：' + escapeHtml(e.message) + '</div>';
  }
}

async function toggleTunnelUI(enable) {
  const box = document.getElementById('connInfoBox');
  if (enable) box.innerHTML = '正在建立加密公网穿透隧道，约需 3~5 秒…';
  try {
    await api('/connection/tunnel', { method: 'POST', body: JSON.stringify({ enabled: enable }) });
    await refreshConnInfoUI();
  } catch (e) {
    await uiAlert('操作失败', e.message);
    await refreshConnInfoUI();
  }
}

/* Visual Provider & Personal API Key Manager (P14) */
const PROVIDER_PRESETS = {
  deepseek: {
    name: 'deepseek',
    protocol: 'openai-completions',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    models: 'deepseek-chat, deepseek-reasoner',
  },
  claude: {
    name: 'anthropic',
    protocol: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    models: 'claude-sonnet-4-5, claude-haiku-4-5',
  },
  openai: {
    name: 'openai',
    protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    models: 'gpt-4o, o3-mini',
  },
  siliconflow: {
    name: 'siliconflow',
    protocol: 'openai-completions',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    models: 'deepseek-ai/DeepSeek-V3, Qwen/Qwen2.5-72B-Instruct',
  },
  ollama: {
    name: 'ollama',
    protocol: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: 'OLLAMA_API_KEY',
    models: 'qwen2.5:7b, llama3.2',
  },
};

function toggleProviderForm(forceOpen) {
  const wrap = document.getElementById('providerFormWrap');
  const open = forceOpen !== undefined ? forceOpen : (wrap.style.display === 'none');
  wrap.style.display = open ? 'block' : 'none';
  document.getElementById('provTestStatus').textContent = '';
}

function fillProviderPreset(key) {
  const p = PROVIDER_PRESETS[key];
  if (!p) return;
  document.getElementById('provName').value = p.name;
  document.getElementById('provProto').value = p.protocol;
  document.getElementById('provBaseUrl').value = p.baseUrl;
  document.getElementById('provKeyEnv').value = p.apiKeyEnv;
  document.getElementById('provModels').value = p.models;
  document.getElementById('provApiKey').value = '';
  document.getElementById('provApiKey').focus();
}

let cachedProviders = [];
async function refreshProvidersUI() {
  const box = document.getElementById('providersListBox');
  try {
    const data = await api('/providers');
    cachedProviders = data.providers || [];
    if (cachedProviders.length === 0) {
      box.innerHTML = '<div style="color:var(--muted);font-size:13px">尚未配置任何模型提供商，点击右上角「+ 新增 / 配置个人 Key」一键添加。</div>';
      return;
    }
    box.innerHTML = cachedProviders.map((p, idx) => {
      const modelTags = (p.models || []).map((m) => '<span class="tag">' + escapeHtml(m.id) + '</span>').join(' ');
      const keyTag = p.hasKey
        ? '<span class="tag" style="color:var(--accent)">🔑 已配密钥 (' + escapeHtml(p.maskedKey) + ')</span>'
        : '<span class="tag" style="color:var(--warn)">⚠ 未配密钥 (' + escapeHtml(p.apiKeyEnv) + ')</span>';
      return '<div class="list-item">' +
        '<div>' +
          '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
            '<strong>' + escapeHtml(p.name) + '</strong>' +
            (p.isDefault ? '<span class="tag" style="background:var(--accent-soft);color:var(--accent)">默认</span>' : '') +
            '<span class="tag">' + escapeHtml(p.protocol) + '</span>' +
            keyTag +
          '</div>' +
          '<div style="font-size:12px;color:var(--muted);margin:3px 0">' + escapeHtml(p.baseUrl) + '</div>' +
          (modelTags ? '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px">' + modelTags + '</div>' : '') +
        '</div>' +
        '<div style="display:flex;gap:6px;flex-shrink:0">' +
          '<button class="icon-btn" onclick="editProviderUI(' + idx + ')">编辑</button>' +
          '<button class="icon-btn" style="color:var(--danger)" onclick="deleteProviderUI(\\'' + escapeHtml(p.name) + '\\')">删除</button>' +
        '</div>' +
      '</div>';
    }).join('');
  } catch (e) {
    box.textContent = '读取提供商失败：' + e.message;
  }
}

function editProviderUI(idx) {
  const p = cachedProviders[idx];
  if (!p) return;
  toggleProviderForm(true);
  document.getElementById('provName').value = p.name;
  document.getElementById('provProto').value = p.protocol;
  document.getElementById('provBaseUrl').value = p.baseUrl;
  document.getElementById('provKeyEnv').value = p.apiKeyEnv;
  document.getElementById('provApiKey').value = '';
  document.getElementById('provModels').value = (p.models || []).map((m) => m.id).join(', ');
  document.getElementById('provApplyRoles').checked = false;
  document.getElementById('provTestStatus').textContent = '正在编辑 [' + p.name + ']（密钥框留空代表继续沿用原密钥 ' + (p.maskedKey || '') + '）';
}

async function testProviderUI() {
  const st = document.getElementById('provTestStatus');
  const baseUrl = document.getElementById('provBaseUrl').value.trim();
  const models = document.getElementById('provModels').value.split(',').map((s) => s.trim()).filter(Boolean);
  if (!baseUrl || models.length === 0) {
    st.style.color = 'var(--warn)';
    st.textContent = '请先填写接口 Base URL 和至少一个模型 ID';
    return;
  }
  st.style.color = 'var(--muted)';
  st.textContent = '正在向 ' + models[0] + ' 发送探活请求…';
  try {
    const res = await api('/providers/test', {
      method: 'POST',
      body: JSON.stringify({
        protocol: document.getElementById('provProto').value,
        baseUrl,
        apiKeyEnv: document.getElementById('provKeyEnv').value.trim(),
        apiKey: document.getElementById('provApiKey').value.trim(),
        model: models[0],
      }),
    });
    if (res.ok) {
      st.style.color = 'var(--accent)';
      st.textContent = '✓ 连通成功（耗时 ' + res.latencyMs + 'ms，模型响应：' + (res.reply || 'OK') + '）';
    } else {
      st.style.color = 'var(--danger)';
      st.textContent = '✗ 连通失败（' + res.latencyMs + 'ms）：' + (res.error || '未知错误');
    }
  } catch (e) {
    st.style.color = 'var(--danger)';
    st.textContent = '✗ 请求异常：' + e.message;
  }
}

async function saveProviderUI() {
  const name = document.getElementById('provName').value.trim();
  const protocol = document.getElementById('provProto').value;
  const baseUrl = document.getElementById('provBaseUrl').value.trim();
  const apiKeyEnv = document.getElementById('provKeyEnv').value.trim();
  const apiKey = document.getElementById('provApiKey').value.trim();
  const models = document.getElementById('provModels').value.split(',').map((s) => s.trim()).filter(Boolean);
  const applyToRoles = document.getElementById('provApplyRoles').checked;

  if (!name || !baseUrl || models.length === 0) {
    await uiAlert('请补全必填项', '提供商标识、接口 Base URL 以及至少一个模型 ID 不能为空。');
    return;
  }
  try {
    await api('/providers', {
      method: 'POST',
      body: JSON.stringify({
        name,
        protocol,
        baseUrl,
        apiKeyEnv: apiKeyEnv || undefined,
        apiKey: apiKey || undefined,
        models,
        setDefault: applyToRoles,
        applyToRoles,
      }),
    });
    document.getElementById('provApiKey').value = '';
    toggleProviderForm(false);
    await Promise.all([refreshProvidersUI(), refreshModelsUI(false)]);
    uiToast('已保存提供商 [' + name + '] 并立即热生效 ✓');
  } catch (e) {
    await uiAlert('保存失败', e.message);
  }
}

async function deleteProviderUI(name) {
  const ok = await uiConfirm('删除模型提供商 [' + name + ']？', '删除后将从 config.json 中移除该提供商配置。');
  if (!ok) return;
  try {
    await api('/providers/' + encodeURIComponent(name), { method: 'DELETE' });
    await Promise.all([refreshProvidersUI(), refreshModelsUI(false)]);
    uiToast('已删除提供商 [' + name + ']');
  } catch (e) {
    await uiAlert('删除失败', e.message);
  }
}

async function refreshModelsUI(refresh) {
  const data = await api('/models' + (refresh ? '?refresh=1' : ''));
  state.modelOptions = data.models || [];
  updateTopbarByView();

  const roles = data.roles || {};
  document.getElementById('rolesBox').innerHTML = Object.entries(roles).map(([r, chain]) =>
    '<div class="list-item">' +
      '<div><strong>' + escapeHtml(r) + '</strong><div style="font-size:12px;color:var(--muted);margin-top:2px">' +
        escapeHtml((chain || []).join(' → ') || '未配置') + '</div></div>' +
      '<button class="icon-btn" onclick="editRoleUI(\\'' + r + '\\', \\'' + escapeHtml((chain || []).join(',')) + '\\')">切换</button>' +
    '</div>'
  ).join('');
}

async function editRoleUI(role, current) {
  const next = await uiPrompt('设置角色 [' + role + '] 模型链', current, '可填多个模型标识（逗号分隔），按顺序作为主备自动容灾：');
  if (!next || !next.trim()) return;
  try {
    await api('/model', { method: 'POST', body: JSON.stringify({ role, model: next.split(',').map((s) => s.trim()).filter(Boolean) }) });
    refreshModelsUI(false);
    uiToast('角色模型链已更新 ✓');
  } catch (e) { await uiAlert('切换失败', e.message); }
}

async function refreshUsageUI() {
  const u = await api('/usage').catch(() => ({ totalCalls: 0, totalTokens: 0, totalFallbacks: 0, byModel: [] }));
  document.getElementById('usageBox').innerHTML =
    '<div style="font-size:13px;margin-bottom:10px">总调用 <strong>' + u.totalCalls + '</strong> 次 · 消耗 <strong>' +
    u.totalTokens + '</strong> tok · 容灾切换 <strong>' + u.totalFallbacks + '</strong> 次</div>' +
    (u.byModel || []).map((m) =>
      '<div class="list-item"><span>' + escapeHtml(m.spec) + '</span><span class="tag">' +
      m.calls + ' 次 · ' + m.avgLatencyMs + 'ms</span></div>'
    ).join('');
}

async function saveQuietUI() {
  const s = document.getElementById('quietStart').value.trim();
  const e = document.getElementById('quietEnd').value.trim();
  await api('/proactive', { method: 'POST', body: JSON.stringify({ quietHours: { start: s, end: e } }) });
  uiToast('已保存免打扰时段：' + s + ' ~ ' + e);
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
        delete state.streamingByThread[th];
        const list = state.messagesByThread[th] || [];
        const last = list[list.length - 1];
        if (!last || last.role !== 'assistant' || last.content !== msg.text) {
          list.push({
            role: 'assistant',
            content: msg.text,
            ...(msg.reasoning ? { reasoning: msg.reasoning } : {}),
            at: msg.at || Date.now(),
          });
          state.messagesByThread[th] = list;
        } else if (msg.reasoning && !last.reasoning) {
          last.reasoning = msg.reasoning;
        }
        if (!state.runningThreads.has(th)) {
          delete state.thinkingByThread[th];
        }
        renderThreads();
        if (th === state.activeThread) renderMessages();
        notifyHost('PocketAgent · #' + th, msg.text.slice(0, 90));
      } else if (msg.type === 'stream_delta') {
        const th = msg.threadId || 'default';
        state.streamingByThread[th] = { content: msg.content || '', reasoning: msg.reasoning || '' };
        if (th === state.activeThread) renderMessages();
      } else if (msg.type === 'thinking') {
        const th = msg.threadId || 'default';
        if (msg.busy) {
          state.thinkingByThread[th] = msg.detail || '正在思考…';
        } else {
          delete state.thinkingByThread[th];
          delete state.streamingByThread[th];
        }
        renderThreads();
        if (th === state.activeThread) renderMessages();
      } else if (msg.type === 'thread_model') {
        const th = msg.threadId || 'default';
        if (msg.model) state.threadModels[th] = msg.model;
        else delete state.threadModels[th];
        updateTopbarByView();
      } else if (msg.type === 'session_archived') {
        const th = msg.threadId;
        if (th) {
          state.threads.add(th);
          if (msg.archived) state.archivedThreads.add(th);
          else state.archivedThreads.delete(th);
          renderThreads();
        }
      } else if (msg.type === 'session_renamed') {
        if (msg.oldThreadId && msg.newThreadId) {
          applyLocalRename(msg.oldThreadId, msg.newThreadId);
        }
      } else if (msg.type === 'session_deleted') {
        if (msg.threadId) {
          applyLocalDelete(msg.threadId).catch(() => {});
        }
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
    state.archivedThreads = new Set(sess.archivedThreads || []);
    for (const a of state.archivedThreads) state.threads.add(a);
    if (state.archivedThreads.has(state.activeThread)) {
      state.activeThread = 'default';
      localStorage.setItem('pa_thread', 'default');
    }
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
  chatInput.style.height = Math.min(135, chatInput.scrollHeight) + 'px';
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
document.getElementById('paModalInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); confirmPaModal(); }
  if (e.key === 'Escape') { e.preventDefault(); closePaModal(null); }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('paModalMask').classList.contains('open')) {
    closePaModal(null);
  }
});
document.addEventListener('click', (e) => {
  const dd = document.getElementById('modelDropdown');
  const menu = document.getElementById('modelMenu');
  if (dd && menu && !dd.contains(e.target)) menu.classList.remove('open');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncFromServer(state.activeThread).catch(() => {});
});
setInterval(() => {
  if (!document.hidden && state.view === 'chat' && !pollTimers[state.activeThread]) {
    syncFromServer(state.activeThread).catch(() => {});
  }
}, 3500);

async function renameThreadUI(ev, oldName) {
  ev.stopPropagation();
  const next = await uiPrompt('重命名会话', oldName, '输入新的会话名称（聊天记录与绑定的模型会自动迁移）：');
  if (!next || !next.trim()) return;
  const clean = next.trim().replace(/^#+\\s*/, '');
  if (!clean || clean === oldName) return;
  try {
    await api('/sessions/' + encodeURIComponent(oldName) + '/rename', {
      method: 'POST',
      body: JSON.stringify({ newThreadId: clean }),
    });
    applyLocalRename(oldName, clean);
    uiToast('已重命名为 # ' + clean);
  } catch (e) {
    await uiAlert('重命名失败', e.message);
  }
}

function applyLocalRename(from, to) {
  const rebuilt = new Set();
  for (const item of state.threads) rebuilt.add(item === from ? to : item);
  rebuilt.add(to);
  state.threads = rebuilt;
  localStorage.setItem('pa_custom_threads', JSON.stringify([...state.threads]));
  if (state.messagesByThread[from]) {
    state.messagesByThread[to] = state.messagesByThread[from];
    delete state.messagesByThread[from];
  }
  if (state.threadModels[from]) {
    state.threadModels[to] = state.threadModels[from];
    delete state.threadModels[from];
  }
  if (state.archivedThreads.has(from)) {
    state.archivedThreads.delete(from);
    state.archivedThreads.add(to);
  }
  if (state.activeThread === from) {
    state.activeThread = to;
    localStorage.setItem('pa_thread', to);
  }
  state.lastRenderSig = '';
  renderThreads();
  renderMessages();
}

async function deleteThreadUI(ev, thread) {
  ev.stopPropagation();
  const ok = await uiConfirm('彻底删除会话 # ' + thread + '？', '删除后该会话的本地聊天记录文件将被物理清除（如果只是暂时不用，建议点「归档」）。');
  if (!ok) return;
  try {
    await api('/sessions/' + encodeURIComponent(thread), { method: 'DELETE' });
    await applyLocalDelete(thread);
    uiToast('已删除会话 # ' + thread);
  } catch (e) {
    await uiAlert('删除失败', e.message);
  }
}

async function applyLocalDelete(thread) {
  state.threads.delete(thread);
  state.archivedThreads.delete(thread);
  delete state.messagesByThread[thread];
  delete state.threadModels[thread];
  delete state.thinkingByThread[thread];
  delete state.streamingByThread[thread];
  localStorage.setItem('pa_custom_threads', JSON.stringify([...state.threads]));
  if (state.activeThread === thread) {
    const fallback = [...state.threads].find((x) => !state.archivedThreads.has(x)) || 'default';
    await selectThread(fallback);
  } else {
    renderThreads();
  }
}

/* P15: Visual Vaults & MCP Servers Management */
let cachedVaults = [];
function toggleVaultForm(force) {
  const el = document.getElementById('vaultFormWrap');
  el.style.display = (force !== undefined ? force : el.style.display === 'none') ? 'block' : 'none';
}

async function refreshVaultsUI() {
  const box = document.getElementById('vaultsListBox');
  try {
    const data = await api('/vaults');
    cachedVaults = data.vaults || [];
    if (cachedVaults.length === 0) {
      box.innerHTML = '<div style="color:var(--muted);font-size:13px">尚未挂载外部文件夹。点击右上角「+ 挂载目录」即可让助理直接检索并阅读你的笔记、Word 简历、Excel 表格与 PDF 资料。</div>';
      return;
    }
    box.innerHTML = cachedVaults.map((v, idx) =>
      '<div class="list-item">' +
        '<div>' +
          '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
            '<strong>' + escapeHtml(v.name) + '</strong>' +
            '<span class="tag">' + (v.mode === 'readwrite' ? '✏️ 读写' : '🔒 只读') + '</span>' +
            (v.exists
              ? '<span class="tag" style="color:var(--accent)">✓ 路径可用</span>'
              : '<span class="tag" style="color:var(--danger)">⚠ 路径不存在</span>') +
          '</div>' +
          '<div style="font-size:12px;color:var(--muted);margin-top:3px">' + escapeHtml(v.path) + '</div>' +
          (v.description ? '<div style="font-size:12px;margin-top:2px">' + escapeHtml(v.description) + '</div>' : '') +
        '</div>' +
        '<div style="display:flex;gap:6px;flex-shrink:0">' +
          '<button class="icon-btn" onclick="editVaultUI(' + idx + ')">编辑</button>' +
          '<button class="icon-btn" style="color:var(--danger)" onclick="deleteVaultUI(\\'' + escapeHtml(v.name) + '\\')">解绑</button>' +
        '</div>' +
      '</div>'
    ).join('');
  } catch (e) {
    box.textContent = '读取知识库失败：' + e.message;
  }
}

function editVaultUI(idx) {
  const v = cachedVaults[idx];
  if (!v) return;
  toggleVaultForm(true);
  document.getElementById('vaultName').value = v.name;
  document.getElementById('vaultMode').value = v.mode;
  document.getElementById('vaultPath').value = v.path;
  document.getElementById('vaultDesc').value = v.description || '';
}

async function saveVaultUI() {
  const name = document.getElementById('vaultName').value.trim();
  const mode = document.getElementById('vaultMode').value;
  const pathVal = document.getElementById('vaultPath').value.trim();
  const description = document.getElementById('vaultDesc').value.trim();
  if (!name || !pathVal) {
    await uiAlert('请补全信息', '请填写知识库短名与本地文件夹路径。');
    return;
  }
  try {
    await api('/vaults', {
      method: 'POST',
      body: JSON.stringify({ name, mode, path: pathVal, description: description || undefined }),
    });
    document.getElementById('vaultName').value = '';
    document.getElementById('vaultPath').value = '';
    document.getElementById('vaultDesc').value = '';
    toggleVaultForm(false);
    await refreshVaultsUI();
    uiToast('已挂载知识库 [' + name + '] ✓');
  } catch (e) {
    await uiAlert('挂载失败', e.message);
  }
}

async function deleteVaultUI(name) {
  const ok = await uiConfirm('解绑知识库 [' + name + ']？', '仅解除 PocketAgent 的挂载引用，绝不会删除你电脑上的原始文件夹与文档。');
  if (!ok) return;
  try {
    await api('/vaults/' + encodeURIComponent(name), { method: 'DELETE' });
    await refreshVaultsUI();
    uiToast('已解绑知识库 [' + name + ']');
  } catch (e) {
    await uiAlert('解绑失败', e.message);
  }
}

let cachedMcpServers = [];
function toggleMcpForm(force) {
  const el = document.getElementById('mcpFormWrap');
  el.style.display = (force !== undefined ? force : el.style.display === 'none') ? 'block' : 'none';
}
function onChangeMcpTransport() {
  const isHttp = document.getElementById('mcpTransport').value === 'http';
  document.getElementById('mcpStdioRow').style.display = isHttp ? 'none' : 'flex';
  document.getElementById('mcpHttpRow').style.display = isHttp ? 'flex' : 'none';
}

async function refreshMcpUI() {
  const box = document.getElementById('mcpListBox');
  try {
    const data = await api('/mcp');
    cachedMcpServers = data.servers || [];
    if (cachedMcpServers.length === 0) {
      box.innerHTML = '<div style="color:var(--muted);font-size:13px">尚未接入外部 MCP 服务。支持标准 stdio 本地命令与 Streamable HTTP 协议服务。</div>';
      return;
    }
    box.innerHTML = cachedMcpServers.map((s, idx) =>
      '<div class="list-item">' +
        '<div>' +
          '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
            '<strong>' + escapeHtml(s.name) + '</strong>' +
            '<span class="tag">' + escapeHtml(s.transport) + '</span>' +
            '<span class="tag">策略:' + escapeHtml(s.trust) + '</span>' +
            (s.enabled
              ? (s.error
                  ? '<span class="tag" style="color:var(--danger)">⚠ 连接异常</span>'
                  : '<span class="tag" style="color:var(--accent)">✓ ' + s.tools.length + ' 个工具就绪</span>')
              : '<span class="tag">已停用</span>') +
          '</div>' +
          '<div style="font-size:12px;color:var(--muted);margin-top:3px">' +
            escapeHtml(s.target + (s.args && s.args.length ? (' ' + s.args.join(' ')) : '')) +
          '</div>' +
          (s.error ? '<div style="font-size:12px;color:var(--danger);margin-top:2px">' + escapeHtml(s.error) + '</div>' : '') +
        '</div>' +
        '<div style="display:flex;gap:6px;flex-shrink:0">' +
          '<button class="icon-btn" onclick="toggleMcpEnabledUI(' + idx + ')">' + (s.enabled ? '停用' : '启用') + '</button>' +
          '<button class="icon-btn" style="color:var(--danger)" onclick="deleteMcpUI(\\'' + escapeHtml(s.name) + '\\')">删除</button>' +
        '</div>' +
      '</div>'
    ).join('');
  } catch (e) {
    box.textContent = '读取 MCP 服务失败：' + e.message;
  }
}

async function saveMcpUI() {
  const name = document.getElementById('mcpName').value.trim();
  const transport = document.getElementById('mcpTransport').value;
  const trust = document.getElementById('mcpTrust').value;
  const command = document.getElementById('mcpCommand').value.trim();
  const args = document.getElementById('mcpArgs').value.trim();
  const url = document.getElementById('mcpUrl').value.trim();
  if (!name || (transport === 'http' ? !url : !command)) {
    await uiAlert('请补全信息', '请填写服务名以及对应的启动命令或 HTTP 地址。');
    return;
  }
  try {
    const res = await api('/mcp', {
      method: 'POST',
      body: JSON.stringify({ name, transport, trust, command, args, url, enabled: true }),
    });
    toggleMcpForm(false);
    await refreshMcpUI();
    if (res.warning) {
      await uiAlert('已保存配置，但连接时出现告警', res.warning);
    } else {
      uiToast('已接入 MCP [' + name + ']，发现 ' + (res.tools || []).length + ' 个工具 ✓');
    }
  } catch (e) {
    await uiAlert('添加 MCP 失败', e.message);
  }
}

async function toggleMcpEnabledUI(idx) {
  const s = cachedMcpServers[idx];
  if (!s) return;
  try {
    await api('/mcp', {
      method: 'POST',
      body: JSON.stringify({
        name: s.name,
        transport: s.transport,
        trust: s.trust,
        url: s.transport === 'http' ? s.target : undefined,
        command: s.transport === 'stdio' ? s.target : undefined,
        args: s.args,
        enabled: !s.enabled,
      }),
    });
    await refreshMcpUI();
    uiToast((!s.enabled ? '已启用 ' : '已停用 ') + s.name);
  } catch (e) {
    await uiAlert('操作失败', e.message);
  }
}

async function deleteMcpUI(name) {
  const ok = await uiConfirm('删除 MCP 服务 [' + name + ']？', '将断开该外部服务连接并卸载其发现的工具。');
  if (!ok) return;
  try {
    await api('/mcp/' + encodeURIComponent(name), { method: 'DELETE' });
    await refreshMcpUI();
    uiToast('已删除 MCP [' + name + ']');
  } catch (e) {
    await uiAlert('删除失败', e.message);
  }
}

/* P17: Voice Input (Speech-to-Text), TTS Read-Aloud & Markdown Session Export */
function stripMarkdownForSpeech(md) {
  return String(md ?? '')
    .replace(/\`\`\`[\\s\\S]*?\`\`\`/g, '（代码段已略过）')
    .replace(/\`([^\`]+)\`/g, '$1')
    .replace(/\\[([^\\]]+)\\]\\([^)]+\\)/g, '$1')
    .replace(/[#>*_~|-]+/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim();
}

function toggleAndroidKeepAliveUI() {
  if (!window.PocketAndroid || typeof window.PocketAndroid.isKeepAliveEnabled !== 'function') return;
  const next = !window.PocketAndroid.isKeepAliveEnabled();
  window.PocketAndroid.setKeepAliveEnabled(next);
  refreshConnInfoUI();
  uiToast(next ? '已开启锁屏后台守护推送 ✓' : '已关闭后台守护推送');
}

window.__onAndroidShareText = (shared) => {
  if (!shared) return;
  switchView('chat');
  const input = document.getElementById('chatInput');
  input.value = '请帮我总结或处理以下内容：\\n' + shared;
  input.dispatchEvent(new Event('input'));
  input.focus();
  uiToast('已填入系统分享内容，按发送即可处理 ✓');
};

// P22：Android 系统分享图片（已压缩为 JPEG base64）
window.__onAndroidShareImage = (mime, base64) => {
  if (!mime || !base64) return;
  switchView('chat');
  state.pendingImages.push({
    mediaType: mime,
    base64,
    preview: 'data:' + mime + ';base64,' + base64,
  });
  renderImagePreviews();
  const input = document.getElementById('chatInput');
  input.focus();
  uiToast('已接收系统分享图片 ✓');
};

// P22：Android 系统分享文档（原始 base64 + 文件名），调用 /upload-doc 提取
window.__onAndroidShareDocument = async (filename, base64) => {
  if (!filename || !base64) return;
  switchView('chat');
  uiToast('正在解析 ' + filename + ' …');
  try {
    const r = await api('/upload-doc', {
      method: 'POST',
      body: JSON.stringify({ filename, base64 }),
    });
    const text = (r.text || '').slice(0, 20000);
    const input = document.getElementById('chatInput');
    const prefix = '请帮我分析这份文档「' + filename + '」（已提取 ' + (r.chars || 0) + ' 字）：\\n\\n';
    input.value = (input.value ? (input.value + '\\n\\n') : '') + prefix + text;
    input.dispatchEvent(new Event('input'));
    input.focus();
    uiToast('文档已解析填入输入框 ✓');
  } catch (err) {
    uiAlert('文档解析失败', (err && err.message) ? err.message : String(err));
  }
};

let speechRec = null;
let isRecordingVoice = false;
window.__onAndroidVoiceResult = (spoken) => {
  const input = document.getElementById('chatInput');
  input.value = (input.value ? (input.value + ' ') : '') + spoken;
  input.dispatchEvent(new Event('input'));
  input.focus();
};

function toggleVoiceInput() {
  const btn = document.getElementById('voiceBtn');
  if (window.PocketAndroid && typeof window.PocketAndroid.startVoiceInput === 'function') {
    const started = window.PocketAndroid.startVoiceInput();
    if (!started) uiToast('当前设备未安装系统语音输入服务');
    return;
  }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    uiAlert('当前环境不支持网页语音识别', '在手机上请使用键盘自带语音键或更新版 Android 客户端；在电脑上可使用 Chrome / Edge 或系统听写快捷键。');
    return;
  }
  if (isRecordingVoice && speechRec) {
    speechRec.stop();
    return;
  }
  const input = document.getElementById('chatInput');
  const baseText = input.value ? (input.value + ' ') : '';
  speechRec = new SR();
  speechRec.lang = 'zh-CN';
  speechRec.continuous = false;
  speechRec.interimResults = true;
  speechRec.onstart = () => {
    isRecordingVoice = true;
    btn.classList.add('recording');
    btn.textContent = '🎙';
    uiToast('请说话…');
  };
  speechRec.onresult = (ev) => {
    let transcript = '';
    for (let i = 0; i < ev.results.length; i++) {
      transcript += ev.results[i][0].transcript;
    }
    input.value = baseText + transcript;
    input.dispatchEvent(new Event('input'));
  };
  speechRec.onerror = () => {
    isRecordingVoice = false;
    btn.classList.remove('recording');
    btn.textContent = '🎤';
  };
  speechRec.onend = () => {
    isRecordingVoice = false;
    btn.classList.remove('recording');
    btn.textContent = '🎤';
    input.focus();
  };
  speechRec.start();
}

let isSpeakingNow = false;

// Android TTS 完成/错误回调（由 MainActivity.PocketBridge 触发）
window.__onAndroidTtsDone = () => {
  isSpeakingNow = false;
  const briefBtn = document.getElementById('speakBriefBtn');
  if (briefBtn) briefBtn.textContent = '🔊 朗读';
};
window.__onAndroidTtsError = (reason) => {
  isSpeakingNow = false;
  const briefBtn = document.getElementById('speakBriefBtn');
  if (briefBtn) briefBtn.textContent = '🔊 朗读';
  if (reason === 'missing_language') {
    uiAlert('TTS 语音包缺失', '请在系统「设置 → 语言和输入 → 文本转语音」中安装中文（简体）语音包。');
  } else if (reason && reason.startsWith('init_failed')) {
    uiAlert('TTS 初始化失败', '请检查系统默认文本转语音引擎是否可用。错误码：' + reason);
  } else {
    uiToast('朗读失败：' + reason);
  }
};

function speakPlainText(text, onDone) {
  const clean = stripMarkdownForSpeech(text);
  if (!clean) return;
  if (window.PocketAndroid && typeof window.PocketAndroid.speakText === 'function') {
    if (isSpeakingNow) {
      window.PocketAndroid.stopSpeak();
      isSpeakingNow = false;
      if (onDone) onDone();
      return;
    }
    isSpeakingNow = true;
    window.PocketAndroid.speakText(clean);
    uiToast('正在朗读（再次点击停止）');
    return;
  }
  if (!('speechSynthesis' in window)) {
    uiToast('当前环境不支持语音朗读');
    return;
  }
  if (window.speechSynthesis.speaking || isSpeakingNow) {
    window.speechSynthesis.cancel();
    isSpeakingNow = false;
    if (onDone) onDone();
    return;
  }
  const utter = new SpeechSynthesisUtterance(clean);
  utter.lang = 'zh-CN';
  utter.rate = 1.05;
  isSpeakingNow = true;
  utter.onend = () => { isSpeakingNow = false; if (onDone) onDone(); };
  utter.onerror = () => { isSpeakingNow = false; if (onDone) onDone(); };
  window.speechSynthesis.speak(utter);
  uiToast('正在语音播报（再次点击停止）');
}

function speakMessageAt(idx) {
  const list = state.messagesByThread[state.activeThread] || [];
  const msg = list[idx];
  if (!msg || !msg.content) return;
  speakPlainText(msg.content);
}

function toggleSpeakBriefing() {
  const btn = document.getElementById('speakBriefBtn');
  if (!lastBriefingPlainText) return;
  if (isSpeakingNow) {
    speakPlainText(lastBriefingPlainText, () => { btn.textContent = '🔊 朗读'; });
    btn.textContent = '🔊 朗读';
  } else {
    btn.textContent = '⏹ 停止';
    speakPlainText(lastBriefingPlainText, () => { btn.textContent = '🔊 朗读'; });
  }
}

async function exportSessionMarkdownUI() {
  const th = state.activeThread;
  try {
    const res = await fetch('/sessions/' + encodeURIComponent(th) + '/export', {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const md = await res.text();
    if (window.PocketAndroid && typeof window.PocketAndroid.shareText === 'function') {
      window.PocketAndroid.shareText('PocketAgent-' + th + '.md', md);
      return;
    }
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'PocketAgent-' + th + '.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    uiToast('已导出 PocketAgent-' + th + '.md ✓');
  } catch (e) {
    await uiAlert('导出失败', e.message);
  }
}

window.PocketApp = { quickAsk, switchView, selectThread, loadBriefing };

/* Custom Unified Select System & Visual Directory Browser */
let activeUiSelectTarget = null;
let activeUiSelectBtn = null;
const nativeSelectValueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');

function upgradeAllSelects() {
  document.querySelectorAll('select.select-sm').forEach((sel) => {
    if (sel.dataset.uiUpgraded === '1') return;
    sel.dataset.uiUpgraded = '1';
    sel.style.display = 'none';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ui-select-btn';
    const labelSpan = document.createElement('span');
    labelSpan.className = 'ui-select-label';
    const caretSpan = document.createElement('span');
    caretSpan.className = 'ui-select-caret';
    caretSpan.textContent = '▾';
    btn.appendChild(labelSpan);
    btn.appendChild(caretSpan);

    const syncLabel = () => {
      const opt = sel.options[sel.selectedIndex] || sel.options[0];
      labelSpan.textContent = opt ? opt.textContent : '';
    };
    syncLabel();

    if (nativeSelectValueDesc && nativeSelectValueDesc.get && nativeSelectValueDesc.set) {
      Object.defineProperty(sel, 'value', {
        get() { return nativeSelectValueDesc.get.call(this); },
        set(v) {
          nativeSelectValueDesc.set.call(this, v);
          syncLabel();
        },
      });
    }
    sel.addEventListener('change', syncLabel);
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openUiSelect(sel, btn, syncLabel);
    });
    sel.parentNode.insertBefore(btn, sel.nextSibling);
  });
}

function openUiSelect(sel, btn, syncLabel) {
  const mask = document.getElementById('uiSelectMask');
  const pop = document.getElementById('uiSelectPop');
  activeUiSelectTarget = sel;
  activeUiSelectBtn = btn;
  btn.classList.add('active');

  const curVal = sel.value;
  pop.innerHTML = [...sel.options].map((opt, idx) => {
    const isSel = opt.value === curVal;
    return '<button type="button" class="ui-select-opt ' + (isSel ? 'selected' : '') + '" data-idx="' + idx + '">' +
      '<span>' + escapeHtml(opt.textContent) + '</span>' +
      (isSel ? '<span>✓</span>' : '') +
    '</button>';
  }).join('');

  pop.querySelectorAll('.ui-select-opt').forEach((optBtn) => {
    optBtn.addEventListener('click', () => {
      const i = Number(optBtn.dataset.idx);
      const picked = sel.options[i];
      if (picked) {
        sel.value = picked.value;
        syncLabel();
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        if (typeof sel.onchange === 'function') sel.onchange(new Event('change'));
      }
      closeUiSelect();
    });
  });

  mask.classList.add('open');
  const isMobile = window.innerWidth <= 780;
  if (isMobile) {
    pop.style.left = '50%';
    pop.style.top = '50%';
    pop.style.transform = 'translate(-50%, -50%)';
    pop.style.width = 'min(290px, calc(100vw - 36px))';
  } else {
    pop.style.transform = 'none';
    const rect = btn.getBoundingClientRect();
    pop.style.width = Math.max(180, rect.width) + 'px';
    const popW = Math.max(180, rect.width);
    const left = Math.min(rect.left, window.innerWidth - popW - 14);
    const top = Math.min(rect.bottom + 5, window.innerHeight - 240);
    pop.style.left = Math.max(10, left) + 'px';
    pop.style.top = Math.max(10, top) + 'px';
  }
}

function closeUiSelect() {
  document.getElementById('uiSelectMask').classList.remove('open');
  if (activeUiSelectBtn) activeUiSelectBtn.classList.remove('active');
  activeUiSelectTarget = null;
  activeUiSelectBtn = null;
}

let browsingDirCurrent = '';
let browsingDirParent = null;

window.__onNativeDirPicked = (pickedPath) => {
  applyPickedVaultPath(pickedPath);
  closeDirPickerUI();
};

function applyPickedVaultPath(pickedPath) {
  if (!pickedPath) return;
  document.getElementById('vaultPath').value = pickedPath;
  const nameInput = document.getElementById('vaultName');
  if (!nameInput.value.trim()) {
    const parts = pickedPath.replace(/\\/+$/, '').split('/');
    const base = parts[parts.length - 1] || 'notes';
    nameInput.value = base.slice(0, 32);
  }
}

function triggerMacFinderPicker() {
  try {
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.pocketNative) {
      window.webkit.messageHandlers.pocketNative.postMessage({ type: 'pickDirectory' });
    }
  } catch {}
}

async function openDirPickerUI() {
  const mask = document.getElementById('dirPickerMask');
  const macBtn = document.getElementById('macNativeDirBtn');
  const hasMacNative = Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.pocketNative);
  macBtn.style.display = hasMacNative ? 'inline-block' : 'none';
  mask.classList.add('open');
  const initial = document.getElementById('vaultPath').value.trim() || '';
  await loadDirListUI(initial);
}

function closeDirPickerUI() {
  document.getElementById('dirPickerMask').classList.remove('open');
}

function confirmDirPickerUI() {
  if (browsingDirCurrent) applyPickedVaultPath(browsingDirCurrent);
  closeDirPickerUI();
}

function browseDirUp() {
  if (browsingDirParent) loadDirListUI(browsingDirParent);
}

async function loadDirListUI(targetPath) {
  const listBox = document.getElementById('dirListBox');
  const pathEl = document.getElementById('dirCurrentPath');
  const upBtn = document.getElementById('dirUpBtn');
  const scBox = document.getElementById('dirShortcutsBox');
  listBox.innerHTML = '<div style="padding:12px;font-size:12.5px;color:var(--muted)">读取目录中…</div>';
  try {
    const q = targetPath ? ('?path=' + encodeURIComponent(targetPath)) : '';
    const data = await api('/fs/dirs' + q);
    browsingDirCurrent = data.current || '';
    browsingDirParent = data.parent || null;
    pathEl.textContent = browsingDirCurrent;
    upBtn.disabled = !browsingDirParent;
    upBtn.style.opacity = browsingDirParent ? '1' : '0.4';

    scBox.innerHTML = (data.shortcuts || []).map((s) =>
      '<button type="button" class="filter-pill ' + (s.path === browsingDirCurrent ? 'active' : '') + '" onclick="loadDirListUI(\\'' + escapeHtml(s.path) + '\\')">' +
        escapeHtml(s.label) +
      '</button>'
    ).join('');

    const dirs = data.dirs || [];
    if (dirs.length === 0) {
      listBox.innerHTML = '<div style="padding:16px 12px;font-size:12.5px;color:var(--muted);text-align:center">此文件夹下没有子文件夹，可直接点击右下角「✓ 选择当前目录」</div>';
      return;
    }
    listBox.innerHTML = dirs.map((d) =>
      '<button type="button" class="dir-row" onclick="loadDirListUI(\\'' + escapeHtml(d.path) + '\\')">' +
        '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">📁 ' + escapeHtml(d.name) + '</span>' +
        '<span style="font-size:11px;color:var(--muted);flex-shrink:0">进入 ›</span>' +
      '</button>'
    ).join('');
  } catch (e) {
    listBox.innerHTML = '<div style="padding:12px;font-size:12.5px;color:var(--danger)">' + escapeHtml(e.message) + '（可点上方快捷按钮切回主目录）</div>';
  }
}

if ('Notification' in window && Notification.permission === 'default') {
  Notification.requestPermission().catch(() => {});
}
upgradeAllSelects();
connectEvents();
bootLoad();
</script>
</body>
</html>`;
}
