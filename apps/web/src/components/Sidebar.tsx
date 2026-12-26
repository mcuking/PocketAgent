import { Component, For, Show, createSignal } from 'solid-js';
import { state, setState, addCustomThread, archiveThread, removeThread, setActiveThread } from '../lib/store';
import { uiPrompt, uiConfirm, toast } from '../lib/ui';
import { api } from '../lib/api';
import type { ViewName } from '../lib/types';

const VIEW_TITLES: Record<ViewName, string> = {
  butler: '🌅 今日管家',
  chat: '💬 对话',
  persona: '🧠 懂我的画像',
  settings: '⚡ 模型与连接',
};

const Sidebar: Component<{ open: boolean; onClose: () => void }> = (props) => {
  const [showArchived, setShowArchived] = createSignal(false);
  const closeOnNarrow = () => {
    if (window.matchMedia('(max-width: 768px)').matches) props.onClose();
  };

  const visibleThreads = () =>
    state.threads.filter((t) => !state.archivedThreads.includes(t));
  const archivedThreads = () =>
    state.threads.filter((t) => state.archivedThreads.includes(t));

  const switchView = (v: ViewName) => {
    setState('view', v);
    closeOnNarrow();
  };

  const selectThread = (t: string) => {
    setActiveThread(t);
    setState('view', 'chat');
    closeOnNarrow();
  };

  const createThread = async () => {
    const name = await uiPrompt('新建会话', '', '会话名称（字母数字连字符）');
    if (!name) return;
    const clean = name.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (!clean) {
      toast('会话名不合法');
      return;
    }
    addCustomThread(clean);
    selectThread(clean);
  };

  const renameThread = async (oldName: string, ev: MouseEvent) => {
    ev.stopPropagation();
    const newName = await uiPrompt('重命名会话', oldName);
    if (!newName || newName === oldName) return;
    const clean = newName.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (!clean) {
      toast('会话名不合法');
      return;
    }
    try {
      await api(`/sessions/${encodeURIComponent(oldName)}/rename`, {
        method: 'POST',
        body: JSON.stringify({ newThreadId: clean }),
      });
      setState('threads', (t) => t.map((x) => (x === oldName ? clean : x)));
      setState('archivedThreads', (t) => t.map((x) => (x === oldName ? clean : x)));
      if (state.activeThread === oldName) setActiveThread(clean);
      toast('已重命名');
    } catch (e) {
      toast(`重命名失败：${(e as Error).message}`);
    }
  };

  const deleteThread = async (thread: string, ev: MouseEvent) => {
    ev.stopPropagation();
    if (thread === 'default') {
      toast('default 会话不可删除');
      return;
    }
    const ok = await uiConfirm('删除会话', `确定删除「${thread}」？此操作不可撤销。`);
    if (!ok) return;
    try {
      await api(`/sessions/${encodeURIComponent(thread)}`, { method: 'DELETE' });
      removeThread(thread);
      toast('已删除');
    } catch (e) {
      toast(`删除失败：${(e as Error).message}`);
    }
  };

  const toggleArchive = async (thread: string, archived: boolean, ev: MouseEvent) => {
    ev.stopPropagation();
    try {
      await api(`/sessions/${encodeURIComponent(thread)}/archive`, {
        method: 'POST',
        body: JSON.stringify({ archived }),
      });
      archiveThread(thread, archived);
      toast(archived ? '已归档' : '已恢复');
    } catch (e) {
      toast(`操作失败：${(e as Error).message}`);
    }
  };

  return (
    <div class={`sidebar ${props.open ? '' : 'collapsed'}`}>
      <div style={{ padding: '12px', 'border-bottom': '1px solid var(--border)' }}>
        <div style={{ 'font-size': '15px', 'font-weight': 600 }}>🦀 PocketAgent</div>
      </div>

      <div style={{ padding: '8px', 'border-bottom': '1px solid var(--border)' }}>
        <For each={Object.entries(VIEW_TITLES) as [ViewName, string][]}>
          {([key, label]) => (
            <button
              class={`btn ghost sm ${state.view === key ? 'active' : ''}`}
              style={{
                width: '100%',
                'justify-content': 'flex-start',
                'margin-bottom': '2px',
                background: state.view === key ? 'var(--primary-bg)' : '',
                color: state.view === key ? 'var(--primary)' : '',
              }}
              onClick={() => switchView(key)}
            >
              {label}
            </button>
          )}
        </For>
      </div>

      <div style={{ flex: 1, 'overflow-y': 'auto', padding: '8px' }}>
        <div style={{
          display: 'flex',
          'justify-content': 'space-between',
          'align-items': 'center',
          'margin-bottom': '6px',
          padding: '0 4px',
        }}>
          <span style={{ 'font-size': '11px', 'font-weight': 600, color: 'var(--muted)', 'text-transform': 'uppercase' }}>
            会话
          </span>
          <button class="icon-btn sm" style={{ width: '20px', height: '20px', 'font-size': '14px' }} onClick={createThread} title="新建会话">
            +
          </button>
        </div>

        <For each={visibleThreads()}>
          {(thread) => (
            <ThreadItem
              thread={thread}
              active={state.activeThread === thread && state.view === 'chat'}
              running={state.runningThreads.includes(thread)}
              onSelect={() => selectThread(thread)}
              onRename={(e) => renameThread(thread, e)}
              onDelete={(e) => deleteThread(thread, e)}
              onArchive={(e) => toggleArchive(thread, true, e)}
            />
          )}
        </For>

        <Show when={archivedThreads().length > 0}>
          <button
            class="btn ghost sm"
            style={{
              width: '100%',
              'justify-content': 'flex-start',
              'margin-top': '8px',
              'font-size': '11px',
              color: 'var(--muted)',
            }}
            onClick={() => setShowArchived(!showArchived())}
          >
            {showArchived() ? '▼' : '▶'} 已归档 ({archivedThreads().length})
          </button>
          <Show when={showArchived()}>
            <For each={archivedThreads()}>
              {(thread) => (
                <ThreadItem
                  thread={thread}
                  active={state.activeThread === thread && state.view === 'chat'}
                  running={state.runningThreads.includes(thread)}
                  archived
                  onSelect={() => selectThread(thread)}
                  onRename={(e) => renameThread(thread, e)}
                  onDelete={(e) => deleteThread(thread, e)}
                  onArchive={(e) => toggleArchive(thread, false, e)}
                />
              )}
            </For>
          </Show>
        </Show>
      </div>
    </div>
  );
};

const ThreadItem: Component<{
  thread: string;
  active: boolean;
  running: boolean;
  archived?: boolean;
  onSelect: () => void;
  onRename: (e: MouseEvent) => void;
  onDelete: (e: MouseEvent) => void;
  onArchive: (e: MouseEvent) => void;
}> = (props) => {
  const [hover, setHover] = createSignal(false);

  return (
    <div
      class="thread-item"
      style={{
        display: 'flex',
        'align-items': 'center',
        padding: '6px 8px',
        'border-radius': 'var(--radius-sm)',
        cursor: 'pointer',
        'font-size': '13px',
        background: props.active ? 'var(--primary-bg)' : hover() ? 'var(--bg-hover)' : '',
        color: props.active ? 'var(--primary)' : '',
        opacity: props.archived ? 0.6 : 1,
        'margin-bottom': '1px',
      }}
      onClick={props.onSelect}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <span style={{ flex: 1, overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
        {props.thread}
      </span>
      <Show when={props.running}>
        <span style={{ 'font-size': '11px', color: 'var(--primary)', 'margin-right': '4px' }}>●</span>
      </Show>
      <Show when={hover()}>
        <div style={{ display: 'flex', gap: '2px' }} onClick={(e) => e.stopPropagation()}>
          <button class="icon-btn sm" style={{ width: '20px', height: '20px', 'font-size': '11px' }} onClick={props.onRename} title="重命名">
            ✎
          </button>
          <button class="icon-btn sm" style={{ width: '20px', height: '20px', 'font-size': '11px' }} onClick={props.onArchive} title={props.archived ? '恢复' : '归档'}>
            {props.archived ? '↩' : '📥'}
          </button>
          <Show when={props.thread !== 'default'}>
            <button class="icon-btn sm" style={{ width: '20px', height: '20px', 'font-size': '11px', color: 'var(--danger)' }} onClick={props.onDelete} title="删除">
              ×
            </button>
          </Show>
        </div>
      </Show>
    </div>
  );
};

export default Sidebar;
