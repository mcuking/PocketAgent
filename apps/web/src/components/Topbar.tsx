import { Component, Show } from 'solid-js';
import { state } from '../lib/store';
import type { ViewName } from '../lib/types';

const VIEW_TITLES: Record<ViewName, string> = {
  butler: '🌅 今日管家',
  chat: '💬 对话',
  persona: '🧠 懂我的画像',
  settings: '⚡ 模型与连接',
};

const Topbar: Component<{ onToggleSidebar: () => void }> = (props) => {
  return (
    <div class="topbar">
      <button class="icon-btn" onClick={props.onToggleSidebar} title="收起/展开">
        ☰
      </button>
      <div style={{ 'font-size': '14px', 'font-weight': 600 }}>
        {VIEW_TITLES[state.view]}
      </div>
      <Show when={state.view === 'chat'}>
        <div style={{ 'font-size': '12px', color: 'var(--muted)' }}>
          {state.activeThread}
        </div>
      </Show>
      <div style={{ flex: 1 }} />
      <Show when={state.runningThreads.length > 0}>
        <div class="badge primary">
          {state.runningThreads.length} 个任务进行中
        </div>
      </Show>
    </div>
  );
};

export default Topbar;
