import { Component, Show, createSignal, onMount } from 'solid-js';
import { state, setState, syncSessionsFromServer } from './lib/store';
import { modal, toasts, closeModal } from './lib/ui';
import { api } from './lib/api';
import Sidebar from './components/Sidebar';
import Topbar from './components/Topbar';
import ChatView from './views/ChatView';
import ButlerView from './views/ButlerView';
import PersonaView from './views/PersonaView';
import SettingsView from './views/SettingsView';
import Modal from './components/Modal';
import Toast from './components/Toast';

const App: Component = () => {
  // 窄屏下侧栏是覆盖主内容的 fixed 抽屉，默认收起，避免遮住聊天与待发送预览。
  // 桌面端保持默认展开；跨断点缩放时同步切换，避免缩窄后遗留遮罩。
  const narrowViewport = '(max-width: 768px)';
  const [isNarrow, setIsNarrow] = createSignal(
    typeof window !== 'undefined' && window.matchMedia(narrowViewport).matches,
  );
  const [sidebarOpen, setSidebarOpen] = createSignal(!isNarrow());

  onMount(() => {
    const media = window.matchMedia(narrowViewport);
    const onViewportChange = (e: MediaQueryListEvent) => {
      setIsNarrow(e.matches);
      setSidebarOpen(!e.matches);
    };
    media.addEventListener('change', onViewportChange);
    let disposed = false;

    // 启动加载：拉一次基础数据（连接信息 + 模型选项 + 会话列表）
    void (async () => {
      try {
        const [, models, sessions] = await Promise.all([
          api('/connection').catch(() => null),
          api('/models').catch(() => null),
          api<{ sessions?: { threadId: string }[]; archivedThreads?: string[] }>('/sessions').catch(() => null),
        ]);
        if (disposed) return;
        if (models) {
          const opts = (models as { options?: { value: string; label: string }[] }).options;
          if (Array.isArray(opts)) setState('modelOptions', opts);
        }
        if (sessions) {
          const serverThreads = Array.isArray(sessions.sessions)
            ? sessions.sessions.map((s) => s.threadId).filter(Boolean)
            : [];
          syncSessionsFromServer(serverThreads, sessions.archivedThreads || []);
        }
      } catch {
        /* 后端未启动也允许 UI 先渲染 */
      }
    })();

    return () => {
      disposed = true;
      media.removeEventListener('change', onViewportChange);
    };
  });

  return (
    <div class="app-shell">
      <Show when={isNarrow() && sidebarOpen()}>
        <div class="sidebar-backdrop" aria-hidden="true" onClick={() => setSidebarOpen(false)} />
      </Show>
      <Sidebar open={sidebarOpen()} onClose={() => setSidebarOpen(false)} />
      <div class="main">
        <Topbar onToggleSidebar={() => setSidebarOpen(!sidebarOpen())} />
        <div class="content">
          <Show when={state.view === 'chat'}><ChatView /></Show>
          <Show when={state.view === 'butler'}><ButlerView /></Show>
          <Show when={state.view === 'persona'}><PersonaView /></Show>
          <Show when={state.view === 'settings'}><SettingsView /></Show>
        </div>
      </div>
      <Toast items={toasts()} />
      <Show when={modal()}>
        {(m) => <Modal spec={m()} onClose={closeModal} />}
      </Show>
    </div>
  );
};

export default App;
