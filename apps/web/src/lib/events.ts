import { setState, state } from './store';
import type { Message } from './types';

/**
 * SSE：订阅 /events，把后端推送同步到 store
 *
 * 后端只推 data 行（无 event:），payload 形态：
 * - {type:"task", task}
 * - {type:"reply", threadId, text, reasoning?, at}     ← LLM 完整回复
 * - {type:"activity", ...}                              ← 活动事件（含 thinking/stream/running 等）
 * - {type:"proactive", notice}
 * - {type:"approval", ...}
 */
let es: EventSource | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 1000;

export function connectEvents() {
  if (es) {
    es.close();
    es = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  const token = localStorage.getItem('pa_token');
  const url = token ? `/events?token=${encodeURIComponent(token)}` : '/events';
  es = new EventSource(url);

  es.onopen = () => {
    retryDelay = 1000;
  };

  es.onerror = () => {
    es?.close();
    es = null;
    retryTimer = setTimeout(() => {
      retryDelay = Math.min(retryDelay * 2, 30000);
      connectEvents();
    }, retryDelay);
  };

  es.onmessage = (e) => {
    let d: any;
    try {
      d = JSON.parse(e.data);
    } catch {
      return;
    }
    if (!d || typeof d !== 'object') return;

    switch (d.type) {
      case 'reply': {
        // LLM 完整回复：append 到对应 thread
        const thread = d.threadId || 'default';
        const msg: Message = {
          role: 'assistant',
          content: d.text || '',
          ts: d.at || Date.now(),
        };
        setState('messagesByThread', thread, (prev) => [...(prev || []), msg]);
        // 清掉 streaming/thinking
        setState('streamingByThread', thread, '');
        setState('thinkingByThread', thread, '');
        setState('runningThreads', (prev) => prev.filter((t) => t !== thread));
        break;
      }

      case 'task': {
        const task = d.task;
        if (!task) break;
        setState('tasks', (prev) => {
          const idx = prev.findIndex((t: any) => t.id === task.id);
          if (idx >= 0) {
            const next = prev.slice();
            next[idx] = task;
            return next;
          }
          return [...prev, task];
        });
        // running 状态同步
        const thread = task.thread;
        if (thread) {
          if (task.status === 'running' || task.status === 'blocked') {
            setState('runningThreads', (prev) =>
              prev.includes(thread) ? prev : [...prev, thread],
            );
          } else {
            setState('runningThreads', (prev) => prev.filter((t) => t !== thread));
          }
        }
        break;
      }

      case 'activity': {
        // 活动事件：{type:"activity", kind:"thinking"|"stream"|..., thread, text?}
        const thread = d.thread || d.threadId;
        if (!thread) break;
        if (d.kind === 'thinking') {
          setState('thinkingByThread', thread, d.text || '');
        } else if (d.kind === 'stream') {
          setState('streamingByThread', thread, (prev) => (prev || '') + (d.text || ''));
        } else if (d.kind === 'stream-end' || d.kind === 'done') {
          setState('streamingByThread', thread, '');
        }
        break;
      }

      case 'proactive': {
        // 主动管家提醒：以 system 消息形式塞到 default thread
        const notice = d.notice;
        if (!notice) break;
        const msg: Message = {
          role: 'system',
          content: notice.text || notice.title || '',
          ts: Date.now(),
        };
        setState('messagesByThread', 'default', (prev) => [...(prev || []), msg]);
        break;
      }

      default:
        // 其它类型暂不处理
        break;
    }
  };
}

export function closeEvents() {
  if (es) {
    es.close();
    es = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}
