/** 通用 UI 反馈：toast / modal / markdown 渲染 */

import { createSignal } from 'solid-js';

export interface ToastItem {
  id: number;
  msg: string;
}

const [toasts, setToasts] = createSignal<ToastItem[]>([]);
let toastSeq = 0;

export { toasts };

export function toast(msg: string, durationMs = 2400) {
  const id = ++toastSeq;
  setToasts((t) => [...t, { id, msg }]);
  setTimeout(() => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, durationMs);
}

export interface ModalSpec {
  kind: 'alert' | 'confirm' | 'prompt';
  title: string;
  body?: string;
  defaultVal?: string;
  desc?: string;
  resolve: (val: string | boolean | null) => void;
}

const [modal, setModal] = createSignal<ModalSpec | null>(null);
export { modal };

export function uiAlert(title: string, body = ''): Promise<void> {
  return new Promise((resolve) => {
    setModal({
      kind: 'alert',
      title,
      body,
      resolve: () => resolve(),
    });
  });
}

export function uiConfirm(title: string, body = ''): Promise<boolean> {
  return new Promise((resolve) => {
    setModal({
      kind: 'confirm',
      title,
      body,
      resolve: (v) => resolve(v === true),
    });
  });
}

export function uiPrompt(
  title: string,
  defaultVal = '',
  desc = '',
): Promise<string | null> {
  return new Promise((resolve) => {
    setModal({
      kind: 'prompt',
      title,
      defaultVal,
      desc,
      resolve: (v) => resolve(typeof v === 'string' ? v : null),
    });
  });
}

export function closeModal(result: string | boolean | null) {
  const m = modal();
  if (m) {
    m.resolve(result);
    setModal(null);
  }
}

/** 极简 markdown → html（标题/加粗/斜体/代码块/列表/链接） */
export function renderMarkdown(md: string): string {
  if (!md) return '';
  let html = escapeHtml(md);

  // 代码块（先处理避免被 inline 转义）
  html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    return `<pre class="md-code"><code>${code}</code></pre>`;
  });
  html = html.replace(/`([^`]+)`/g, '<code class="md-inline">$1</code>');

  // 标题
  html = html.replace(/^### (.*)$/gm, '<h3>$1</h3>');
  html = html.replace(/^## (.*)$/gm, '<h2>$1</h2>');
  html = html.replace(/^# (.*)$/gm, '<h1>$1</h1>');

  // 加粗、斜体
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');

  // 链接
  html = html.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener">$1</a>',
  );

  // 无序列表
  html = html.replace(/^\s*[-*] (.*)$/gm, '<li>$1</li>');
  html = html.replace(/(<li>[\s\S]*?<\/li>)/g, (m) => {
    if (m.includes('<ul>')) return m;
    return `<ul>${m}</ul>`;
  });
  // 合并相邻 ul
  html = html.replace(/<\/ul>\s*<ul>/g, '');

  // 段落（连续两个换行分段）
  html = html
    .split(/\n\n+/)
    .map((p) => {
      if (/^<(h\d|ul|ol|pre|blockquote)/.test(p.trim())) return p;
      return `<p>${p.replace(/\n/g, '<br/>')}</p>`;
    })
    .join('');

  return html;
}

export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function stripMarkdownForSpeech(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, '代码段')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '、')
    .replace(/\n{2,}/g, '。')
    .replace(/\n/g, '，')
    .trim();
}
