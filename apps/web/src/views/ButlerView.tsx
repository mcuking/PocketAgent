import { Component, For, Show, createSignal, onMount } from 'solid-js';
import { api } from '../lib/api';
import { toast, uiConfirm, uiPrompt, renderMarkdown } from '../lib/ui';
import { nativeSpeak, nativeStopSpeak } from '../lib/native';

interface Briefing {
  kind: string;
  title: string;
  body: string;
  at: number;
}

interface Todo {
  id: string;
  title: string;
  priority: 'high' | 'medium' | 'low';
  dueAt?: string;
  status?: string; // 'pending' | 'done'
  done?: boolean;
}

interface Goal {
  id: string;
  title: string;
  progress: number;
  targetDate?: string;
}

interface Schedule {
  id: string;
  kind: 'once' | 'daily' | 'weekly' | 'monthly' | 'cron';
  time: string;
  text: string;
}

const ButlerView: Component = () => {
  const [morning, setMorning] = createSignal<Briefing | null>(null);
  const [evening, setEvening] = createSignal<Briefing | null>(null);
  const [todos, setTodos] = createSignal<Todo[]>([]);
  const [goals, setGoals] = createSignal<Goal[]>([]);
  const [schedules, setSchedules] = createSignal<Schedule[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [isSpeaking, setIsSpeaking] = createSignal(false);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [mRes, eRes, t, g, s] = await Promise.all([
        api<{ briefing: Briefing }>('/briefing?kind=morning').catch(() => null),
        api<{ briefing: Briefing }>('/briefing?kind=evening').catch(() => null),
        api<{ todos: Todo[] }>('/todos?status=open').catch(() => null),
        api<{ goals: Goal[] }>('/goals').catch(() => null),
        api<{ schedules: Schedule[] }>('/schedules').catch(() => null),
      ]);
      setMorning((mRes as any)?.briefing || null);
      setEvening((eRes as any)?.briefing || null);
      setTodos(Array.isArray((t as any)?.todos) ? (t as any).todos : []);
      setGoals(Array.isArray((g as any)?.goals) ? (g as any).goals : []);
      setSchedules(Array.isArray((s as any)?.schedules) ? (s as any).schedules : []);
    } finally {
      setLoading(false);
    }
  };

  onMount(loadAll);

  const addTodo = async () => {
    const title = await uiPrompt('新增待办', '', '例如：写周报');
    if (!title) return;
    try {
      await api('/todos', { method: 'POST', body: JSON.stringify({ title }) });
      toast('已添加');
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const completeTodo = async (id: string) => {
    try {
      await api(`/todos/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status: 'done' }) });
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const addGoal = async () => {
    const title = await uiPrompt('新增长期目标', '', '例如：写完 PocketAgent v0.9');
    if (!title) return;
    try {
      await api('/goals', { method: 'POST', body: JSON.stringify({ title }) });
      toast('已添加');
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const bumpGoal = async (id: string, cur: number) => {
    const next = Math.min(100, cur + 10);
    try {
      await api(`/goals/${id}`, { method: 'PATCH', body: JSON.stringify({ progress: next }) });
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const addSchedule = async () => {
    const text = await uiPrompt('新增日程', '', '例如：每天 09:00 站会');
    if (!text) return;
    try {
      await api('/schedules', { method: 'POST', body: JSON.stringify({ text }) });
      toast('已添加');
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const delSchedule = async (id: string) => {
    const ok = await uiConfirm('删除日程', '确定删除这条日程？');
    if (!ok) return;
    try {
      await api(`/schedules/${id}`, { method: 'DELETE' });
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const speakBriefing = (b: Briefing | null) => {
    if (!b) return;
    if (isSpeaking()) {
      nativeStopSpeak();
      setIsSpeaking(false);
      return;
    }
    const plain = b.body.replace(/[#*`[\]()]/g, '').slice(0, 500);
    nativeSpeak(plain);
    setIsSpeaking(true);
  };

  return (
    <div style={{ padding: '16px', 'max-width': '900px', margin: '0 auto' }}>
      <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '16px' }}>
        <h2 style={{ 'font-size': '18px', 'font-weight': 600 }}>🌅 今日管家</h2>
        <button class="btn sm" onClick={loadAll} disabled={loading()}>
          {loading() ? '加载中…' : '🔄 刷新'}
        </button>
      </div>

      <Show when={morning()}>
        <div class="card" style={{ 'margin-bottom': '16px' }}>
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '8px' }}>
            <div style={{ 'font-weight': 600 }}>🌅 早间简报</div>
            <button class="icon-btn sm" onClick={() => speakBriefing(morning())} title="朗读">
              {isSpeaking() ? '⏹' : '🔊'}
            </button>
          </div>
          <div class="md-body" innerHTML={renderMarkdown(morning()!.body)} />
          <div style={{ 'font-size': '11px', color: 'var(--muted)', 'margin-top': '8px' }}>
            {new Date(morning()!.at).toLocaleString('zh-CN')}
          </div>
        </div>
      </Show>

      <Show when={evening()}>
        <div class="card" style={{ 'margin-bottom': '16px' }}>
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '8px' }}>
            <div style={{ 'font-weight': 600 }}>🌙 晚间复盘</div>
            <button class="icon-btn sm" onClick={() => speakBriefing(evening())} title="朗读">
              {isSpeaking() ? '⏹' : '🔊'}
            </button>
          </div>
          <div class="md-body" innerHTML={renderMarkdown(evening()!.body)} />
        </div>
      </Show>

      <div style={{ display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(280px, 1fr))', gap: '16px' }}>
        <div class="card">
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '12px' }}>
            <div style={{ 'font-weight': 600 }}>📋 待办 ({todos().length})</div>
            <button class="btn sm" onClick={addTodo}>+ 新增</button>
          </div>
          <For each={todos()}>
            {(todo) => (
              <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'margin-bottom': '6px', 'font-size': '13px' }}>
                <input type="checkbox" checked={todo.done || false} onChange={() => completeTodo(todo.id)} />
                <span style={{ flex: 1, 'text-decoration': todo.done ? 'line-through' : '', opacity: todo.done ? 0.6 : 1 }}>
                  {todo.title}
                </span>
                <span class={`badge ${todo.priority === 'high' ? 'danger' : todo.priority === 'low' ? '' : 'primary'}`}>
                  {todo.priority}
                </span>
              </div>
            )}
          </For>
          <Show when={todos().length === 0}>
            <div style={{ color: 'var(--muted)', 'font-size': '12.5px', 'text-align': 'center', padding: '12px' }}>暂无待办</div>
          </Show>
        </div>

        <div class="card">
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '12px' }}>
            <div style={{ 'font-weight': 600 }}>🎯 目标 ({goals().length})</div>
            <button class="btn sm" onClick={addGoal}>+ 新增</button>
          </div>
          <For each={goals()}>
            {(goal) => (
              <div style={{ 'margin-bottom': '10px' }}>
                <div style={{ display: 'flex', 'justify-content': 'space-between', 'font-size': '13px', 'margin-bottom': '4px' }}>
                  <span>{goal.title}</span>
                  <button class="btn ghost sm" style={{ 'font-size': '11px' }} onClick={() => bumpGoal(goal.id, goal.progress)}>
                    +10%
                  </button>
                </div>
                <div style={{ height: '6px', background: 'var(--bg-hover)', 'border-radius': '3px', overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${goal.progress}%`, background: 'var(--primary)', transition: 'width .3s' }} />
                </div>
                <div style={{ 'font-size': '11px', color: 'var(--muted)', 'margin-top': '2px' }}>{goal.progress}%</div>
              </div>
            )}
          </For>
          <Show when={goals().length === 0}>
            <div style={{ color: 'var(--muted)', 'font-size': '12.5px', 'text-align': 'center', padding: '12px' }}>暂无目标</div>
          </Show>
        </div>

        <div class="card">
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '12px' }}>
            <div style={{ 'font-weight': 600 }}>📅 日程 ({schedules().length})</div>
            <button class="btn sm" onClick={addSchedule}>+ 新增</button>
          </div>
          <For each={schedules()}>
            {(sched) => (
              <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '6px', 'font-size': '13px' }}>
                <span>{sched.text}</span>
                <button class="icon-btn sm" style={{ width: '20px', height: '20px', 'font-size': '11px', color: 'var(--danger)' }} onClick={() => delSchedule(sched.id)}>
                  ×
                </button>
              </div>
            )}
          </For>
          <Show when={schedules().length === 0}>
            <div style={{ color: 'var(--muted)', 'font-size': '12.5px', 'text-align': 'center', padding: '12px' }}>暂无日程</div>
          </Show>
        </div>
      </div>
    </div>
  );
};

export default ButlerView;
