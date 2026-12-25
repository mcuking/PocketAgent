import { createStore } from 'solid-js/store';
import type { Message, Thread, ViewName } from './types';

export interface PendingImage {
  mediaType: string;
  base64: string;
  preview: string;
}

interface AppState {
  view: ViewName;
  activeThread: string;
  threads: string[];
  archivedThreads: string[];
  showArchived: boolean;
  runningThreads: string[];
  thinkingByThread: Record<string, string>;
  streamingByThread: Record<string, string>;
  sendingThreads: string[];
  messagesByThread: Record<string, Message[]>;
  approvals: unknown[];
  tasks: unknown[];
  pendingImages: PendingImage[];
  modelOptions: { value: string; label: string }[];
  threadModels: Record<string, string>;
}

const PRESET_THREADS = ['default', 'work', 'life'];

const savedCustomThreads = (() => {
  try {
    return JSON.parse(
      localStorage.getItem('pa_custom_threads') || '[]',
    ) as string[];
  } catch {
    return [];
  }
})();

const initialState: AppState = {
  view: 'chat',
  activeThread: localStorage.getItem('pa_thread') || 'default',
  threads: [...new Set([...PRESET_THREADS, ...savedCustomThreads])],
  archivedThreads: [],
  showArchived: false,
  runningThreads: [],
  thinkingByThread: {},
  streamingByThread: {},
  sendingThreads: [],
  messagesByThread: {},
  approvals: [],
  tasks: [],
  pendingImages: [],
  modelOptions: [],
  threadModels: {},
};

export const [state, setState] = createStore<AppState>(initialState);

export function addCustomThread(name: string) {
  if (state.threads.includes(name)) return;
  setState('threads', (t) => [...t, name]);
  const customs = state.threads.filter((t) => !PRESET_THREADS.includes(t));
  localStorage.setItem('pa_custom_threads', JSON.stringify(customs));
}

export function setActiveThread(thread: string) {
  setState('activeThread', thread);
  localStorage.setItem('pa_thread', thread);
}

export function removeThread(thread: string) {
  setState('threads', (t) => t.filter((x) => x !== thread));
  setState('archivedThreads', (t) => t.filter((x) => x !== thread));
  const customs = state.threads.filter((t) => !PRESET_THREADS.includes(t));
  localStorage.setItem('pa_custom_threads', JSON.stringify(customs));
  if (state.activeThread === thread) {
    setActiveThread('default');
  }
}

/** 启动时与后端对齐会话列表：后端真实存在的合并进来，归档状态以服务端为准 */
export function syncSessionsFromServer(
  serverThreads: string[],
  archived: string[],
) {
  setState('threads', (t) => [...new Set([...t, ...serverThreads])]);
  setState('archivedThreads', archived);
  // 若当前 activeThread 已不存在于任何列表，回退 default
  if (!state.threads.includes(state.activeThread)) {
    setActiveThread('default');
  }
}

export function archiveThread(thread: string, archived: boolean) {
  if (archived) {
    setState('archivedThreads', (t) => [...t, thread]);
  } else {
    setState('archivedThreads', (t) => t.filter((x) => x !== thread));
  }
}
