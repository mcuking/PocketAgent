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
    const failure = new Error((err && err.error) || ('HTTP ' + res.status));
    // 保留后端结构化失败信息（例如固定域名配置已保存但热重启失败）。
    failure.payload = err;
    failure.status = res.status;
    throw failure;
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
  let raw = String(md ?? '').replace(/\r\n/g, '\n');

  // 1. 先完整保护围栏代码块（含内部空行），避免后续按段落切分撕裂 <pre>
  raw = raw.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const trimmed = code.replace(/\n+$/, '');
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
    return '\u0000CODE_' + localIdx + '\u0000';
  });

  // 2. 转义其余普通文本与行内语法
  let text = escapeHtml(raw);
  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  // 3. 按空行分段处理标题、列表、表格与普通段落
  const blocks = text.split(/\n{2,}/).map((b) => {
    const trimmed = b.trim();
    if (!trimmed) return '';
    if (/^\u0000CODE_\d+\u0000$/.test(trimmed)) return trimmed;

    // 简易表格渲染（包裹横向滚动容器防撑宽页面）
    const lines = trimmed.split('\n');
    if (lines.length >= 2 && lines[0].includes('|') && /^\s*\|?[-:|\s]+\|?\s*$/.test(lines[1])) {
      const parseRow = (r) => r.replace(/^\s*\||\|\s*$/g, '').split('|').map((c) => c.trim());
      const heads = parseRow(lines[0]);
      const rows = lines.slice(2).filter((l) => l.includes('|')).map(parseRow);
      return '<div class="table-wrap"><table><thead><tr>' +
        heads.map((h) => '<th>' + h + '</th>').join('') +
        '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') +
        '</tbody></table></div>';
    }

    if (/^#{1,3}\s+/.test(trimmed) && lines.length === 1) {
      const m = trimmed.match(/^(#{1,3})\s+(.+)$/);
      if (m) {
        const sz = m[1].length === 1 ? '15.5px' : (m[1].length === 2 ? '14.5px' : '14px');
        return '<div style="font-weight:700;font-size:' + sz + ';margin:6px 0 3px">' + m[2] + '</div>';
      }
    }

    if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
      return '<ul>' + lines.map((l) => '<li>' + l.replace(/^\s*[-*]\s+/, '') + '</li>').join('') + '</ul>';
    }
    if (lines.every((l) => /^\s*\d+\.\s+/.test(l))) {
      return '<ol>' + lines.map((l) => '<li>' + l.replace(/^\s*\d+\.\s+/, '') + '</li>').join('') + '</ol>';
    }

    const formatted = lines.map((l) => {
      const hm = l.match(/^(#{1,3})\s+(.+)$/);
      return hm ? '<strong>' + hm[2] + '</strong>' : l;
    }).join('<br/>');
    return '<p>' + formatted + '</p>';
  });

  let finalHtml = blocks.filter(Boolean).join('');
  finalHtml = finalHtml.replace(/\u0000CODE_(\d+)\u0000/g, (_, idx) => localCodes[Number(idx)] || '');
  if (codeStore.length > 300) codeStore.splice(0, codeStore.length - 150);
  return finalHtml;
}

function toggleSidebar(force) {
  const open = force !== undefined ? force : !document.getElementById('sidebar').classList.contains('open');
  document.getElementById('sidebar').classList.toggle('open', open);
  document.getElementById('backdrop').classList.toggle('open', open);
}

async function switchView(v) {
  if (state.view === 'settings' && v !== 'settings' && state.proactiveDirty) {
    // macOS WKWebView / Android WebView 不保证原生 confirm 可用，沿用应用内弹窗。
    if (state.proactiveViewPrompt) return;
    state.proactiveViewPrompt = true;
    let leave = false;
    try {
      leave = await uiConfirm('放弃未保存的更改？', '主动管家设置有未保存的更改，确定离开吗？');
    } finally {
      state.proactiveViewPrompt = false;
    }
    if (!leave) return;
    // 用户已确认放弃未保存的改动；再次进入设置页时重新读取服务器快照。
    state.proactiveDirty = false;
  }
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
    loadProactiveUI();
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
      '<button class="thread-item" onclick="selectThread(\'' + escapeHtml(t) + '\')">' +
        '<span class="thread-name"># ' + escapeHtml(t) + '</span>' +
        (busy ? '<span class="pulse"></span>' : '') +
      '</button>' +
      (canManage
        ? '<button class="thread-act" title="重命名会话" onclick="renameThreadUI(event, \'' + escapeHtml(t) + '\')">改名</button>' +
          '<button class="thread-act" title="归档此会话" onclick="archiveThreadUI(event, \'' + escapeHtml(t) + '\', true)">归档</button>' +
          '<button class="thread-act danger" title="彻底删除会话" onclick="deleteThreadUI(event, \'' + escapeHtml(t) + '\')">×</button>'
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
        '<button class="thread-item" onclick="selectThread(\'' + escapeHtml(t) + '\')">' +
          '<span class="thread-name"># ' + escapeHtml(t) + '</span>' +
        '</button>' +
        '<button class="thread-act" style="opacity:0.9;color:var(--accent)" title="恢复到活跃列表" onclick="archiveThreadUI(event, \'' + escapeHtml(t) + '\', false)">恢复</button>' +
        '<button class="thread-act danger" style="opacity:0.85" title="彻底删除" onclick="deleteThreadUI(event, \'' + escapeHtml(t) + '\')">×</button>' +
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
    '<button class="model-opt ' + (cur === v ? 'selected' : '') + '" onclick="selectModelOpt(\'' + escapeHtml(v) + '\')">' +
      '<span class="model-opt-label">' + escapeHtml(label) + '</span>' +
      (cur === v ? '<span>✓</span>' : '') +
    '</button>'
  ).join('');

  if (state.modelOptions.length > 0) {
    html += '<div class="model-sep">指定具体模型</div>';
    html += state.modelOptions.map((m) => {
      const shortName = m.spec.includes('/') ? m.spec.split('/').slice(1).join('/') : m.spec;
      return '<button class="model-opt ' + (cur === m.spec ? 'selected' : '') + '" onclick="selectModelOpt(\'' + escapeHtml(m.spec) + '\')">' +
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
  const clean = name.trim().replace(/^#+\s*/, '');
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
      '<button class="chip" onclick="quickAsk(\'帮我生成一份今日早间简报\')">🌅 今日早间简报</button>' +
      '<button class="chip" onclick="quickAsk(\'每周五 16:30 提醒我汇总周报\')">⏰ 设每周五周报提醒</button>' +
      '<button class="chip" onclick="quickAsk(\'看看目前我有哪些未完成的待办？\')">✅ 查看未完待办</button>' +
      '<button class="chip" onclick="quickAsk(\'根据你的记忆，总结一下我的工作习惯和偏好\')">🧠 你对我的了解</button>' +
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
    const ext = (file.name.match(/.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
    if (['pdf', 'docx', 'xlsx', 'pptx'].includes(ext)) {
      uploadDocumentToInput(file);
    }
  }
}

async function uploadDocumentToInput(file) {
  const ext = (file.name.match(/.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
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
    const prefix = '请帮我分析这份文档「' + file.name + '」（已提取 ' + (r.chars || 0) + ' 字）：\n\n';
    input.value = (input.value ? (input.value + '\n\n') : '') + prefix + text;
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
        '<button class="btn primary" onclick="decideApproval(\'' + a.id + '\', \'allow\')">本次允许</button>' +
        '<button class="btn" onclick="decideApproval(\'' + a.id + '\', \'always\')">总是允许</button>' +
        '<button class="btn danger" onclick="decideApproval(\'' + a.id + '\', \'deny\')">拒绝</button>' +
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
        '<button class="icon-btn" onclick="steerTaskUI(\'' + t.id + '\')">纠偏</button>' +
        '<button class="icon-btn" style="color:var(--danger)" onclick="cancelTaskUI(\'' + t.id + '\')">中止</button>' +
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
            '<input type="checkbox" style="margin-top:3px" onchange="completeTodoUI(\'' + t.id + '\')" />' +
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
            '<button class="icon-btn" onclick="bumpGoalUI(\'' + g.id + '\',' + g.progress + ')">' + g.progress + '% · 更新</button>' +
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
          '<button class="icon-btn" onclick="delSchedUI(\'' + s.id + '\')">取消</button>' +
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
            '<button class="icon-btn" onclick="showHistoryUI(\'' + escapeHtml(m.key) + '\')">演变</button>' +
            '<button class="icon-btn" style="color:var(--danger)" onclick="forgetMemoryUI(\'' + escapeHtml(m.id) + '\')">遗忘</button>' +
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
      '引擎：' + r.spec + '\n重算记忆：' + r.updated + ' 条\n维度：' + r.dims + '\n耗时：' + r.elapsedMs + ' ms'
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
  await uiAlert('「' + key + '」的演化历史', lines.join('\n') || '无历史记录');
}

/* Settings · 固定域名隧道（Named Tunnel） */
let namedTunnelConfigBusy = false;
let namedTunnelQuickBusy = false;
let namedTunnelHasStatus = false;
let namedTunnelDirty = false;
let namedTunnelStatus = null;
let namedTunnelRequestSeq = 0;

function normalizeNamedTunnelStatus(raw) {
  const tunnel = raw && typeof raw === 'object' ? raw : {};
  return {
    available: tunnel.available === true,
    running: tunnel.running === true,
    publicUrl: typeof tunnel.publicUrl === 'string' ? tunnel.publicUrl : null,
    error: typeof tunnel.error === 'string' && tunnel.error ? tunnel.error : null,
    mode: tunnel.mode === 'named' ? 'named' : 'quick',
    publicDomain: typeof tunnel.publicDomain === 'string' ? tunnel.publicDomain : null,
    tokenConfigured: tunnel.tokenConfigured === true,
    tokenMasked: typeof tunnel.tokenMasked === 'string' && tunnel.tokenMasked ? tunnel.tokenMasked : null,
  };
}

function setNamedTunnelNoticeUI(kind, text) {
  const notice = document.getElementById('namedTunnelNotice');
  if (!notice) return;
  if (!kind || !text) {
    notice.hidden = true;
    notice.textContent = '';
    notice.className = 'tunnel-notice';
    return;
  }
  notice.className = 'tunnel-notice ' + kind;
  notice.textContent = text;
  notice.hidden = false;
}

function renderNamedTunnelStatusNoticesUI(status) {
  const wrap = document.getElementById('namedTunnelStatusNotices');
  if (!wrap) return;
  const messages = [];
  if (status.error) messages.push({ kind: 'error', text: '隧道状态：' + status.error });
  if (status.publicDomain && !status.tokenConfigured) {
    messages.push({
      kind: 'warning',
      text: '已保存固定域名，但缺少 Cloudflare Tunnel Token，暂时无法建立 Named 隧道。',
    });
  }
  if (!status.publicDomain && status.tokenConfigured) {
    messages.push({
      kind: 'warning',
      text: '已配置 Cloudflare Token，但尚未保存固定域名，当前仍使用 Quick 隧道。',
    });
  }
  wrap.textContent = '';
  messages.forEach((message) => {
    const el = document.createElement('div');
    el.className = 'tunnel-notice ' + message.kind;
    el.textContent = message.text;
    wrap.appendChild(el);
  });
}

function syncNamedTunnelControlsUI() {
  const domainInput = document.getElementById('tunnel-public-domain');
  const tokenInput = document.getElementById('tunnel-cloudflare-token');
  const saveBtn = document.getElementById('saveNamedTunnelBtn');
  const clearBtn = document.getElementById('clearNamedTokenBtn');
  if (domainInput) domainInput.disabled = namedTunnelConfigBusy || !namedTunnelHasStatus;
  if (tokenInput) tokenInput.disabled = namedTunnelConfigBusy || !namedTunnelHasStatus;
  if (saveBtn) {
    saveBtn.disabled = namedTunnelConfigBusy || namedTunnelQuickBusy || !namedTunnelHasStatus;
    saveBtn.textContent = namedTunnelConfigBusy ? '正在保存并应用…' : '保存并应用';
  }
  if (clearBtn) {
    clearBtn.disabled = namedTunnelConfigBusy || namedTunnelQuickBusy || !namedTunnelHasStatus;
    clearBtn.hidden = !(namedTunnelHasStatus && namedTunnelStatus && namedTunnelStatus.tokenConfigured);
  }
}

function applyNamedTunnelStatusUI(raw) {
  const status = normalizeNamedTunnelStatus(raw);
  namedTunnelStatus = status;
  namedTunnelHasStatus = true;

  const modeBadge = document.getElementById('namedTunnelModeBadge');
  const runBadge = document.getElementById('namedTunnelRunBadge');
  if (modeBadge) {
    modeBadge.textContent = status.mode === 'named' ? 'Named · 固定域名' : 'Quick · 临时地址';
    modeBadge.className = status.mode === 'named' ? 'badge' : 'tag';
  }
  if (runBadge) {
    runBadge.textContent = status.running ? '运行中' : '未运行';
    runBadge.className = status.running ? 'badge' : 'tag';
  }

  const domainValue = document.getElementById('namedTunnelDomainValue');
  if (domainValue) domainValue.textContent = status.publicDomain || '未配置';
  const tokenValue = document.getElementById('namedTunnelTokenValue');
  if (tokenValue) {
    tokenValue.textContent = status.tokenConfigured ? '已配置' : '未配置';
    if (status.tokenConfigured && status.tokenMasked) {
      tokenValue.appendChild(document.createTextNode('（'));
      const mask = document.createElement('code');
      mask.textContent = status.tokenMasked;
      tokenValue.appendChild(mask);
      tokenValue.appendChild(document.createTextNode('）'));
    }
  }

  const domainInput = document.getElementById('tunnel-public-domain');
  if (domainInput && !namedTunnelDirty) domainInput.value = status.publicDomain || '';
  const tokenInput = document.getElementById('tunnel-cloudflare-token');
  if (tokenInput) {
    tokenInput.placeholder = status.tokenConfigured ? '留空则保留当前 Token' : '粘贴 Named Tunnel 的 Token';
  }
  renderNamedTunnelStatusNoticesUI(status);
  syncNamedTunnelControlsUI();
}

function renderNamedTunnelUnavailableUI(message) {
  const modeBadge = document.getElementById('namedTunnelModeBadge');
  const runBadge = document.getElementById('namedTunnelRunBadge');
  if (modeBadge) {
    modeBadge.className = 'tag';
    modeBadge.textContent = '状态未知';
  }
  if (runBadge) {
    runBadge.className = 'tag';
    runBadge.textContent = '状态未知';
  }
  const domainValue = document.getElementById('namedTunnelDomainValue');
  if (domainValue) domainValue.textContent = '—';
  const tokenValue = document.getElementById('namedTunnelTokenValue');
  if (tokenValue) tokenValue.textContent = '—';
  const wrap = document.getElementById('namedTunnelStatusNotices');
  if (wrap) {
    wrap.textContent = '';
    const el = document.createElement('div');
    el.className = 'tunnel-notice error';
    el.textContent = '无法读取固定域名隧道状态：' + (message || '未知错误');
    wrap.appendChild(el);
  }
  syncNamedTunnelControlsUI();
}

async function saveTunnelConfigUI() {
  if (!namedTunnelHasStatus || namedTunnelConfigBusy || namedTunnelQuickBusy) return;
  const domainInput = document.getElementById('tunnel-public-domain');
  const tokenInput = document.getElementById('tunnel-cloudflare-token');
  if (!domainInput || !tokenInput) return;

  const trimmedDomain = domainInput.value.trim();
  const publicDomain = trimmedDomain || null;
  const typedToken = tokenInput.value;
  const payload = { publicDomain };
  if (typedToken.length > 0) payload.token = typedToken;

  setNamedTunnelNoticeUI(null);
  namedTunnelConfigBusy = true;
  syncNamedTunnelControlsUI();
  try {
    const r = await api('/connection/tunnel/config', { method: 'POST', body: JSON.stringify(payload) });
    if (!r || r.ok !== true || !r.tunnel || typeof r.tunnel !== 'object') {
      throw new Error('服务器返回了无法识别的固定域名配置结果');
    }
    tokenInput.value = '';
    namedTunnelDirty = false;
    namedTunnelRequestSeq += 1;
    applyNamedTunnelStatusUI(r.tunnel);
    domainInput.value = namedTunnelStatus.publicDomain || '';

    let message;
    if (!r.changed) {
      message = '配置未发生变化，隧道无需重启。';
    } else if (r.restarted) {
      message = '配置已保存并热重启，隧道已按新配置运行。';
    } else if (namedTunnelStatus.running) {
      message = '配置已保存；当前隧道无需重启。';
    } else {
      message = '配置已保存；隧道当前未运行，点击「开启隧道」或重启服务后生效。';
    }
    setNamedTunnelNoticeUI('success', message);
    uiToast(r.restarted ? '固定域名配置已生效' : '固定域名配置已保存');
  } catch (e) {
    const failure = e && e.payload && typeof e.payload === 'object' ? e.payload : null;
    const detail = (failure && failure.error) || (e instanceof Error ? e.message : '未知错误');
    if (failure && failure.saved === true) {
      tokenInput.value = '';
      namedTunnelDirty = false;
      namedTunnelRequestSeq += 1;
      if (failure.tunnel && typeof failure.tunnel === 'object') {
        applyNamedTunnelStatusUI(failure.tunnel);
      }
      const savedStatus = failure.tunnel && typeof failure.tunnel === 'object'
        ? normalizeNamedTunnelStatus(failure.tunnel)
        : null;
      domainInput.value = (savedStatus ? savedStatus.publicDomain : null) ?? publicDomain ?? '';
      setNamedTunnelNoticeUI(
        'warning',
        '配置已保存，但热重启失败：' + detail + '。请检查隧道状态后重试，或重启服务/容器使配置生效。'
      );
      uiToast('配置已保存，但热重启失败');
    } else {
      setNamedTunnelNoticeUI('error', '保存失败：' + detail);
      uiToast('固定域名配置保存失败');
    }
  } finally {
    namedTunnelConfigBusy = false;
    syncNamedTunnelControlsUI();
    await refreshConnInfoUI();
  }
}

async function clearTunnelTokenUI() {
  if (
    !namedTunnelHasStatus || namedTunnelConfigBusy || namedTunnelQuickBusy ||
    !namedTunnelStatus || !namedTunnelStatus.tokenConfigured
  ) return;

  const confirmed = await uiConfirm(
    '清除 Cloudflare Token',
    '清除后将无法建立 Named 隧道；若隧道正在运行，会切换为 Quick 临时地址。已保存的固定域名会保留，是否继续？'
  );
  if (!confirmed || namedTunnelConfigBusy || namedTunnelQuickBusy) return;

  const domainInput = document.getElementById('tunnel-public-domain');
  const tokenInput = document.getElementById('tunnel-cloudflare-token');
  if (!domainInput || !tokenInput) return;
  const publicDomain = namedTunnelStatus.publicDomain ?? null;

  setNamedTunnelNoticeUI(null);
  namedTunnelConfigBusy = true;
  syncNamedTunnelControlsUI();
  try {
    const r = await api('/connection/tunnel/config', {
      method: 'POST',
      body: JSON.stringify({ publicDomain: publicDomain, token: null }),
    });
    if (!r || r.ok !== true || !r.tunnel || typeof r.tunnel !== 'object') {
      throw new Error('服务器返回了无法识别的固定域名配置结果');
    }
    tokenInput.value = '';
    namedTunnelDirty = false;
    namedTunnelRequestSeq += 1;
    applyNamedTunnelStatusUI(r.tunnel);
    domainInput.value = namedTunnelStatus.publicDomain || '';

    let message;
    if (r.restarted && namedTunnelStatus.running) {
      message = 'Cloudflare Token 已清除并热重启，隧道已回退为 Quick 临时地址。';
    } else if (r.restarted) {
      message = 'Cloudflare Token 已清除；旧隧道已停止，当前未运行。';
    } else if (namedTunnelStatus.running) {
      message = 'Cloudflare Token 已清除，当前运行中的隧道不受影响。';
    } else {
      message = 'Cloudflare Token 已清除，固定域名设置仍保留。';
    }
    setNamedTunnelNoticeUI('success', message);
    uiToast('Cloudflare Token 已清除');
  } catch (e) {
    const failure = e && e.payload && typeof e.payload === 'object' ? e.payload : null;
    const detail = (failure && failure.error) || (e instanceof Error ? e.message : '未知错误');
    if (failure && failure.saved === true) {
      tokenInput.value = '';
      namedTunnelDirty = false;
      namedTunnelRequestSeq += 1;
      if (failure.tunnel && typeof failure.tunnel === 'object') {
        applyNamedTunnelStatusUI(failure.tunnel);
      }
      const savedStatus = failure.tunnel && typeof failure.tunnel === 'object'
        ? normalizeNamedTunnelStatus(failure.tunnel)
        : null;
      domainInput.value = (savedStatus ? savedStatus.publicDomain : null) ?? '';
      setNamedTunnelNoticeUI(
        'warning',
        'Cloudflare Token 已清除并保存，但隧道热重启失败：' + detail + '。请检查隧道状态后重试，或重启服务/容器。'
      );
      uiToast('Token 已清除，但热重启失败');
    } else {
      setNamedTunnelNoticeUI('error', '清除失败：' + detail);
      uiToast('Cloudflare Token 清除失败');
    }
  } finally {
    namedTunnelConfigBusy = false;
    syncNamedTunnelControlsUI();
    await refreshConnInfoUI();
  }
}

function initNamedTunnelUI() {
  const domainInput = document.getElementById('tunnel-public-domain');
  const tokenInput = document.getElementById('tunnel-cloudflare-token');
  if (domainInput) {
    domainInput.addEventListener('input', () => {
      if (namedTunnelConfigBusy) return;
      namedTunnelDirty = true;
      setNamedTunnelNoticeUI(null);
    });
  }
  if (tokenInput) {
    tokenInput.addEventListener('input', () => {
      if (namedTunnelConfigBusy) return;
      setNamedTunnelNoticeUI(null);
    });
  }
  syncNamedTunnelControlsUI();
}

/* Settings & Models View */
async function refreshConnInfoUI() {
  const namedSeq = ++namedTunnelRequestSeq;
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
    if (namedSeq === namedTunnelRequestSeq) applyNamedTunnelStatusUI(tun);
    const fullTunnelLink = tun.publicUrl ? (tun.publicUrl + (info.token ? '/?token=' + info.token : '')) : '';
    const tunHtml = tun.publicUrl
      ? '<div style="margin:6px 0 12px;padding:11px 12px;border-radius:11px;background:var(--accent-soft)">' +
          '<div style="font-weight:600;font-size:13px">🌐 公网穿透地址（5G / 公司 Wi-Fi 直连）</div>' +
          '<span class="url-box">' + escapeHtml(tun.publicUrl) + '</span>' +
          '<div class="btn-group">' +
            '<button class="icon-btn" onclick="copyText(\'' + escapeHtml(fullTunnelLink) + '\', this)">📋 复制完整连接链接</button>' +
            '<button class="icon-btn" onclick="copyText(\'' + escapeHtml(tun.publicUrl) + '\', this)">复制地址</button>' +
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
          '<button class="icon-btn" onclick="copyText(\'' + escapeHtml(u) + '\', this)">复制</button>' +
        '</div>'
      ).join('') +
      '<div style="margin-top:10px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">' +
        '<span><strong>访问口令：</strong><code>' + escapeHtml(tok) + '</code></span>' +
        (info.token ? '<button class="icon-btn" onclick="copyText(\'' + escapeHtml(info.token) + '\', this)">复制口令</button>' : '') +
      '</div>';
  } catch (e) {
    box.innerHTML = androidBtnHtml + '<div>无法读取连接信息：' + escapeHtml(e.message) + '</div>';
    if (namedSeq === namedTunnelRequestSeq && !namedTunnelHasStatus) {
      renderNamedTunnelUnavailableUI(e && e.message ? e.message : '未知错误');
    }
  }
}

async function toggleTunnelUI(enable) {
  if (namedTunnelConfigBusy || namedTunnelQuickBusy) return;
  namedTunnelQuickBusy = true;
  syncNamedTunnelControlsUI();
  const box = document.getElementById('connInfoBox');
  if (enable) box.innerHTML = '正在建立加密公网穿透隧道，约需 3~5 秒…';
  try {
    await api('/connection/tunnel', { method: 'POST', body: JSON.stringify({ enabled: enable }) });
    namedTunnelRequestSeq += 1;
    await refreshConnInfoUI();
  } catch (e) {
    await uiAlert('操作失败', e.message);
    await refreshConnInfoUI();
  } finally {
    namedTunnelQuickBusy = false;
    syncNamedTunnelControlsUI();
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
          '<button class="icon-btn" style="color:var(--danger)" onclick="deleteProviderUI(\'' + escapeHtml(p.name) + '\')">删除</button>' +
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
      '<button class="icon-btn" onclick="editRoleUI(\'' + r + '\', \'' + escapeHtml((chain || []).join(',')) + '\')">切换</button>' +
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

/* P23 主动管家设置：只展示服务端安全投影，秘密字段永不回填，留空表示保留。 */
state.proactiveDirty = false;
state.proactiveBusy = false;
state.proactiveStatus = null;

function proactiveNotice(text, kind) {
  const box = document.getElementById('proactiveNotice');
  if (!box) return;
  box.hidden = !text;
  box.className = 'tunnel-notice' + (kind ? ' ' + kind : '');
  box.textContent = text || '';
}

function markProactiveDirty() {
  if (!state.proactiveDirty) {
    state.proactiveDirty = true;
    proactiveNotice('有未保存的更改。留空的地址或密钥不会覆盖已保存内容。', 'warning');
  }
}

function proactiveField(labelText, control) {
  const wrap = document.createElement('div');
  wrap.className = 'tunnel-field';
  const label = document.createElement('label');
  label.textContent = labelText;
  wrap.appendChild(label);
  wrap.appendChild(control);
  return wrap;
}

function proactiveInput(type, placeholder, value) {
  const input = document.createElement('input');
  input.className = 'input';
  input.type = type;
  input.placeholder = placeholder || '';
  if (value !== undefined && value !== null) input.value = String(value);
  if (type === 'password') input.autocomplete = 'new-password';
  input.addEventListener('input', markProactiveDirty);
  input.addEventListener('change', markProactiveDirty);
  return input;
}

function proactiveSelect(labelText, options, value, onChange) {
  const wrap = document.createElement('div');
  wrap.className = 'tunnel-field';
  const label = document.createElement('label');
  label.textContent = labelText;
  const select = document.createElement('select');
  select.className = 'input';
  for (const [val, text] of options) {
    const option = document.createElement('option');
    option.value = val;
    option.textContent = text;
    select.appendChild(option);
  }
  select.value = value || '';
  select.addEventListener('change', () => {
    if (onChange) onChange(select);
    markProactiveDirty();
  });
  wrap.appendChild(label);
  wrap.appendChild(select);
  return { wrap, select };
}

function proactiveRow(kind, item, index) {
  const row = document.createElement('div');
  row.className = 'proactive-item';
  row.dataset.proactiveKind = kind;
  if (item && item.id) row.dataset.id = item.id;
  const line = document.createElement('div');
  line.className = 'row';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'btn danger';
  remove.textContent = '删除';
  remove.addEventListener('click', () => {
    row.remove();
    markProactiveDirty();
    proactiveNotice('已移除条目，点击保存后生效。', 'warning');
  });
  if (kind === 'feed') {
    const label = proactiveInput('text', '名称（可选）', item && item.label);
    label.dataset.field = 'label';
    const url = proactiveInput('url', item ? '已配置：' + (item.maskedUrl || '') + '（留空保留）' : 'https://example.com/feed.xml 或 .ics', '');
    url.dataset.field = 'url';
    url.autocomplete = 'off';
    const kindSelect = proactiveSelect('类型', [['', '自动识别'], ['feed', 'RSS / Atom'], ['ics', 'iCalendar']], item && item.kind);
    kindSelect.select.dataset.field = 'kind';
    const limit = proactiveInput('number', '条数 1–20', item && item.limit !== undefined ? item.limit : '');
    limit.dataset.field = 'limit';
    limit.min = '1'; limit.max = '20'; limit.step = '1';
    line.append(label, url, remove);
    row.append(line, kindSelect.wrap, proactiveField('RSS/Atom 条数（留空使用默认）', limit));
  } else {
    const label = proactiveInput('text', '名称（可选）', item && item.label);
    label.dataset.field = 'label';
    const hook = proactiveInput('password', item ? '已配置：' + (item.maskedWebhook || '') + '（留空保留）' : '通道 Webhook 地址', '');
    hook.dataset.field = 'webhook';
    hook.autocomplete = 'off';
    const kinds = [['bark', 'Bark（iOS）'], ['feishu', '飞书机器人'], ['wecom', '企业微信机器人'], ['telegram', 'Telegram Bot']];
    const kindSelect = proactiveSelect('通道类型', item ? kinds : kinds, item && item.kind ? item.kind : 'bark');
    kindSelect.select.dataset.field = 'kind';
    if (item) kindSelect.select.disabled = true;
    const urgency = proactiveSelect('最低推送级别', [['', '默认（不限级别）'], ['normal', 'normal · 日常'], ['high', 'high · 重要'], ['critical', 'critical · 紧急']], item && item.minUrgency);
    urgency.select.dataset.field = 'minUrgency';
    line.append(label, hook, remove);
    row.append(line, kindSelect.wrap, urgency.wrap);
  }
  return row;
}

function appendProactiveRow(kind) {
  const list = document.getElementById(kind === 'feed' ? 'proactiveFeeds' : 'proactiveChannels');
  if (!list) return;
  const row = proactiveRow(kind, null, 0);
  list.appendChild(row);
  markProactiveDirty();
  const input = row.querySelector('input');
  if (input) input.focus();
}

function bindProactiveCard(status) {
  const editor = document.getElementById('proactiveEditor');
  if (!editor) return;
  editor.textContent = '';
  const top = document.createElement('div');
  const enabledLabel = document.createElement('label');
  enabledLabel.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:10px;font-size:13px';
  const enabled = document.createElement('input');
  enabled.type = 'checkbox';
  enabled.id = 'proactiveEnabled';
  enabled.checked = Boolean(status.enabled);
  enabled.addEventListener('change', markProactiveDirty);
  enabledLabel.append(enabled, document.createTextNode('启用定时早晚简报、目标心跳与外部通知'));
  const times = document.createElement('div');
  times.className = 'row';
  const morning = proactiveInput('time', '', typeof status.morningBriefingTime === 'string' ? status.morningBriefingTime : '');
  morning.id = 'proactiveMorning'; morning.dataset.field = 'morningBriefingTime';
  const evening = proactiveInput('time', '', typeof status.eveningReviewTime === 'string' ? status.eveningReviewTime : '');
  evening.id = 'proactiveEvening'; evening.dataset.field = 'eveningReviewTime';
  times.append(proactiveField('早报时间（留空关闭）', morning), proactiveField('晚报时间（留空关闭）', evening));
  top.append(enabledLabel, times);
  const feeds = document.createElement('section');
  feeds.className = 'proactive-group';
  const feedTitle = document.createElement('h4');
  feedTitle.textContent = '📅 外部日程与资讯订阅';
  const feedList = document.createElement('div');
  feedList.id = 'proactiveFeeds';
  (status.feedSources || []).forEach((item, i) => feedList.appendChild(proactiveRow('feed', item, i)));
  const addFeed = document.createElement('button');
  addFeed.type = 'button'; addFeed.className = 'btn'; addFeed.id = 'addFeedBtn'; addFeed.textContent = '＋ 添加订阅源';
  addFeed.addEventListener('click', () => appendProactiveRow('feed'));
  const feedHint = document.createElement('div');
  feedHint.className = 'tunnel-hint';
  feedHint.textContent = '支持公开可访问的 RSS、Atom 与 ICS（iCalendar）地址。地址可能含私有订阅令牌，保存后只显示主机名，不会回传或回填原文。';
  feeds.append(feedTitle, feedList, addFeed, feedHint);
  const channels = document.createElement('section');
  channels.className = 'proactive-group';
  const chTitle = document.createElement('h4');
  chTitle.textContent = '🔔 主动通知通道';
  const chList = document.createElement('div');
  chList.id = 'proactiveChannels';
  (status.outboundChannels || []).forEach((item, i) => chList.appendChild(proactiveRow('channel', item, i)));
  const addCh = document.createElement('button');
  addCh.type = 'button'; addCh.className = 'btn'; addCh.id = 'addChannelBtn'; addCh.textContent = '＋ 添加通知通道';
  addCh.addEventListener('click', () => appendProactiveRow('channel'));
  const chHint = document.createElement('div');
  chHint.className = 'tunnel-hint';
  chHint.textContent = '模板提示：Bark 填 https://api.day.app/<你的设备密钥>；飞书/企业微信填群机器人 Webhook；Telegram 填 https://api.telegram.org/bot<令牌>/sendMessage 并把 chat_id 放在查询参数中。密钥只保存在本机配置，浏览器只显示掩码。更改已有通道类型需删除后重新添加。';
  channels.append(chTitle, chList, addCh, chHint);
  const actions = document.createElement('div');
  actions.className = 'proactive-actions';
  const save = document.createElement('button');
  save.type = 'button'; save.className = 'btn primary'; save.id = 'saveProactiveBtn'; save.textContent = '保存主动设置';
  save.addEventListener('click', saveProactiveUI);
  const reload = document.createElement('button');
  reload.type = 'button'; reload.className = 'btn'; reload.id = 'reloadProactiveBtn'; reload.textContent = '放弃更改并重新读取';
  reload.addEventListener('click', () => loadProactiveUI(true));
  actions.append(save, reload);
  editor.append(top, feeds, channels, actions);
  proactiveNotice(status.enabled ? '主动管家已启用。' : '主动管家当前未启用。', status.enabled ? 'success' : '');
}

async function loadProactiveUI(force) {
  const editor = document.getElementById('proactiveEditor');
  if (!editor || state.proactiveBusy || (state.proactiveDirty && !force)) return;
  if (force && state.proactiveDirty) {
    if (state.proactiveReloadPrompt) return;
    state.proactiveReloadPrompt = true;
    let discard = false;
    try {
      discard = await uiConfirm('重新读取主动管家设置？', '放弃未保存的主动管家设置并重新读取吗？');
    } finally {
      state.proactiveReloadPrompt = false;
    }
    if (!discard || state.proactiveBusy) return;
  }
  const seq = (state.proactiveLoadSeq = (state.proactiveLoadSeq || 0) + 1);
  try {
    const status = await api('/proactive');
    if (seq !== state.proactiveLoadSeq) return;
    // 若请求返回前已经开始编辑，不能用旧状态覆盖用户输入。
    if (state.proactiveDirty && !force) return;
    state.proactiveStatus = status;
    state.proactiveDirty = false;
    bindProactiveCard(status);
  } catch (err) {
    if (seq !== state.proactiveLoadSeq) return;
    // 只切换了开关/时间或刚新增空行时还没有 .proactive-item，同样必须保留未保存输入。
    if (state.proactiveDirty) {
      proactiveNotice('重新读取失败：' + ((err && err.message) || '请稍后重试') + '。你的输入仍保留在此页面。', 'error');
      return;
    }
    editor.textContent = '';
    proactiveNotice('读取主动管家设置失败：' + ((err && err.message) || '请稍后重试') + '。可重新切换到设置页重试。', 'error');
  }
}

async function saveProactiveUI() {
  if (state.proactiveBusy) return;
  const status = state.proactiveStatus || {};
  const payload = {};
  const enabled = document.getElementById('proactiveEnabled');
  if (enabled) payload.enabled = enabled.checked;
  for (const key of ['morningBriefingTime', 'eveningReviewTime']) {
    const input = document.getElementById(key === 'morningBriefingTime' ? 'proactiveMorning' : 'proactiveEvening');
    if (!input) continue;
    const raw = input.value.trim();
    if (raw !== '') payload[key] = raw;
    else if (typeof status[key] === 'string') payload[key] = false;
  }
  const feeds = [];
  for (const row of document.querySelectorAll('#proactiveFeeds .proactive-item')) {
    const entry = {};
    if (row.dataset.id) entry.id = row.dataset.id;
    const url = row.querySelector('[data-field="url"]').value.trim();
    if (url) entry.url = url;
    const kind = row.querySelector('[data-field="kind"]').value;
    if (kind) entry.kind = kind;
    entry.label = row.querySelector('[data-field="label"]').value.trim();
    const limit = row.querySelector('[data-field="limit"]').value.trim();
    if (limit !== '') {
      const parsed = Number(limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
        proactiveNotice('订阅源的 RSS/Atom 条数必须是 1–20 的整数（留空使用默认值）。', 'error');
        return;
      }
      entry.limit = parsed;
    } else {
      entry.limit = null;
    }
    if (!row.dataset.id && !url) { proactiveNotice('新增订阅源需要填写地址。', 'error'); return; }
    feeds.push(entry);
  }
  const channels = [];
  for (const row of document.querySelectorAll('#proactiveChannels .proactive-item')) {
    const entry = {};
    if (row.dataset.id) entry.id = row.dataset.id;
    const kindSelect = row.querySelector('[data-field="kind"]');
    if (!row.dataset.id) entry.kind = kindSelect.value;
    const webhook = row.querySelector('[data-field="webhook"]').value.trim();
    if (webhook) entry.webhook = webhook;
    if (!row.dataset.id && (!webhook || !entry.kind)) { proactiveNotice('新增通知通道需要选择类型并填写 Webhook。', 'error'); return; }
    entry.label = row.querySelector('[data-field="label"]').value.trim();
    const urgency = row.querySelector('[data-field="minUrgency"]').value;
    entry.minUrgency = urgency || null;
    channels.push(entry);
  }
  payload.feedSources = feeds;
  payload.outboundChannels = channels;
  const button = document.getElementById('saveProactiveBtn');
  state.proactiveBusy = true;
  if (button) { button.disabled = true; button.textContent = '保存中…'; }
  // 写入期间锁定当前编辑器，避免慢响应把它覆盖成提交时的旧快照；失败时原输入与控件保留。
  const editor = document.getElementById('proactiveEditor');
  const locked = [];
  if (editor) {
    editor.querySelectorAll('input, select, button').forEach((el) => {
      if (!el.disabled) { el.disabled = true; locked.push(el); }
    });
  }
  proactiveNotice('正在保存…', '');
  try {
    const result = await api('/proactive', { method: 'POST', body: JSON.stringify(payload) });
    state.proactiveDirty = false;
    state.proactiveStatus = result.status || payload;
    bindProactiveCard(state.proactiveStatus);
    proactiveNotice('主动设置已保存并生效。', 'success');
    uiToast('主动设置已保存');
  } catch (err) {
    proactiveNotice('保存失败：' + ((err && err.message) || '请稍后重试') + '。你的输入已保留。', 'error');
  } finally {
    state.proactiveBusy = false;
    locked.forEach((el) => { if (el.isConnected) el.disabled = false; });
    if (button && button.isConnected) { button.disabled = false; button.textContent = '保存主动设置'; }
  }
}

window.addEventListener('beforeunload', (e) => {
  if (!state.proactiveDirty) return;
  e.preventDefault();
  e.returnValue = '';
});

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
  const clean = next.trim().replace(/^#+\s*/, '');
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
          '<button class="icon-btn" style="color:var(--danger)" onclick="deleteVaultUI(\'' + escapeHtml(v.name) + '\')">解绑</button>' +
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
          '<button class="icon-btn" style="color:var(--danger)" onclick="deleteMcpUI(\'' + escapeHtml(s.name) + '\')">删除</button>' +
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
    .replace(/```[\s\S]*?```/g, '（代码段已略过）')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_~|-]+/g, ' ')
    .replace(/\s+/g, ' ')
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
  input.value = '请帮我总结或处理以下内容：\n' + shared;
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
    const prefix = '请帮我分析这份文档「' + filename + '」（已提取 ' + (r.chars || 0) + ' 字）：\n\n';
    input.value = (input.value ? (input.value + '\n\n') : '') + prefix + text;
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
    const parts = pickedPath.replace(/\/+$/, '').split('/');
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
      '<button type="button" class="filter-pill ' + (s.path === browsingDirCurrent ? 'active' : '') + '" onclick="loadDirListUI(\'' + escapeHtml(s.path) + '\')">' +
        escapeHtml(s.label) +
      '</button>'
    ).join('');

    const dirs = data.dirs || [];
    if (dirs.length === 0) {
      listBox.innerHTML = '<div style="padding:16px 12px;font-size:12.5px;color:var(--muted);text-align:center">此文件夹下没有子文件夹，可直接点击右下角「✓ 选择当前目录」</div>';
      return;
    }
    listBox.innerHTML = dirs.map((d) =>
      '<button type="button" class="dir-row" onclick="loadDirListUI(\'' + escapeHtml(d.path) + '\')">' +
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
initNamedTunnelUI();
bootLoad();
