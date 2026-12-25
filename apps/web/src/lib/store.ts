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
  threads: ['default', 'work', 'life', ...savedCustomThreads],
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
  const customs = state.threads.filter(
    (t) => !['default', 'work', 'life'].includes(t),
  );
  localStorage.setItem('pa_custom_threads', JSON.stringify(customs));
}

export function setActiveThread(thread: string) {
  setState('activeThread', thread);
  localStorage.setItem('pa_thread', thread);
}

export function removeThread(thread: string) {
  setState('threads', (t) => t.filter((x) => x !== thread));
  setState('archivedThreads', (t) => t.filter((x) => x !== thread));
  const customs = state.threads.filter(
    (t) => !['default', 'work', 'life'].includes(t),
  );
  localStorage.setItem('pa_custom_threads', JSON.stringify(customs));
  if (state.activeThread === thread) {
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
