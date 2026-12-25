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
  const [sidebarOpen, setSidebarOpen] = createSignal(true);

  onMount(async () => {
    // 启动加载：拉一次基础数据（连接信息 + 模型选项 + 会话列表）
    try {
      const [conn, models, sessions] = await Promise.all([
        api('/connection').catch(() => null),
        api('/models').catch(() => null),
        api<{ sessions?: { threadId: string }[]; archivedThreads?: string[] }>('/sessions').catch(() => null),
      ]);
      if (models) {
        const opts = (models as { options?: { value: string; label: string }[] })
          .options;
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
  });

  return (
    <div class="app-shell">
      <Sidebar open={sidebarOpen()} onToggle={() => setSidebarOpen(!sidebarOpen())} />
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
