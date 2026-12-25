import { Component, For, Show, createSignal, onMount } from 'solid-js';
import { api } from '../lib/api';
import { toast, uiConfirm, uiPrompt, renderMarkdown } from '../lib/ui';

interface Memory {
  id: string;
  layer: 'persona' | 'episodic' | 'semantic';
  category?: string;
  key?: string;
  content: string;
  ts?: number;
  at?: number;
}

interface PersonaResp {
  stats: { persona: number; episodic: number; semantic: number; superseded: number };
  persona: Memory[];
}

interface EmbeddingStatus {
  spec: string;
  dims: number;
  total: number;
  vectorized: number;
}

const PersonaView: Component = () => {
  const [stats, setStats] = createSignal<PersonaResp['stats'] | null>(null);
  const [personaList, setPersonaList] = createSignal<Memory[]>([]);
  const [memories, setMemories] = createSignal<Memory[]>([]);
  const [layerFilter, setLayerFilter] = createSignal<string>('');
  const [embStatus, setEmbStatus] = createSignal<EmbeddingStatus | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [reindexing, setReindexing] = createSignal(false);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [p, m, emb] = await Promise.all([
        api<PersonaResp>('/persona').catch(() => null),
        api<{ memories: Memory[] } | Memory[]>('/memories').catch(() => ({ memories: [] })),
        api<EmbeddingStatus>('/memories/embedding-status').catch(() => null),
      ]);
      if (p) {
        setStats(p.stats || null);
        setPersonaList(Array.isArray(p.persona) ? p.persona : []);
      }
      // /memories 可能返回 {memories: []} 或直接 []
      const memList = Array.isArray(m) ? m : ((m as any)?.memories || []);
      setMemories(memList);
      setEmbStatus(emb);
    } finally {
      setLoading(false);
    }
  };

  onMount(loadAll);

  const filteredMemories = () => {
    const f = layerFilter();
    if (!f) return memories();
    return memories().filter((m) => m.layer === f);
  };

  const addMemory = async () => {
    const content = await uiPrompt('新增记忆', '', '记录一条关于你的事实');
    if (!content) return;
    try {
      await api('/memories', { method: 'POST', body: JSON.stringify({ content }) });
      toast('已添加');
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const forgetMemory = async (id: string) => {
    const ok = await uiConfirm('删除记忆', '确定删除这条记忆？');
    if (!ok) return;
    try {
      await api(`/memories/${id}`, { method: 'DELETE' });
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const reindexEmbeddings = async () => {
    setReindexing(true);
    try {
      const r = await api<{ spec: string; updated: number; dims: number; elapsedMs: number }>(
        '/memories/reindex',
        { method: 'POST', body: '{}' },
      );
      toast(`重建完成：${r.updated} 条 · ${r.dims} 维 · ${r.elapsedMs}ms`);
      loadAll();
    } catch (e) {
      toast(`重建失败：${(e as Error).message}`);
    } finally {
      setReindexing(false);
    }
  };

  const layerBadge = (layer: string) => {
    if (layer === 'persona') return 'primary';
    if (layer === 'episodic') return 'warning';
    return 'success';
  };

  const formatTs = (m: Memory) => {
    const t = m.at || m.ts;
    if (!t) return '';
    return new Date(t).toLocaleString('zh-CN');
  };

  return (
    <div style={{ padding: '16px', 'max-width': '900px', margin: '0 auto' }}>
      <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '16px' }}>
        <h2 style={{ 'font-size': '18px', 'font-weight': 600 }}>🧠 懂我的画像</h2>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button class="btn sm" onClick={reindexEmbeddings} disabled={reindexing()}>
            {reindexing() ? '重建中…' : '🔄 重建语义索引'}
          </button>
          <button class="btn sm" onClick={loadAll} disabled={loading()}>
            {loading() ? '加载中…' : '🔄 刷新'}
          </button>
        </div>
      </div>

      <Show when={embStatus()}>
        <div class="card" style={{ 'margin-bottom': '16px', 'font-size': '12.5px' }}>
          <div style={{ display: 'flex', gap: '16px', 'flex-wrap': 'wrap' }}>
            <span>引擎：<strong>{embStatus()!.spec}</strong></span>
            <span>维度：<strong>{embStatus()!.dims}</strong></span>
            <span>向量化：<strong>{embStatus()!.vectorized}/{embStatus()!.total}</strong></span>
          </div>
        </div>
      </Show>

      <Show when={stats()}>
        <div class="card" style={{ 'margin-bottom': '16px', 'font-size': '12.5px' }}>
          <div style={{ display: 'flex', gap: '16px', 'flex-wrap': 'wrap' }}>
            <span>persona：<strong>{stats()!.persona}</strong></span>
            <span>episodic：<strong>{stats()!.episodic}</strong></span>
            <span>semantic：<strong>{stats()!.semantic}</strong></span>
            <span>已演化：<strong>{stats()!.superseded}</strong></span>
          </div>
        </div>
      </Show>

      <div class="card" style={{ 'margin-bottom': '16px' }}>
        <div style={{ 'font-weight': 600, 'margin-bottom': '8px' }}>核心画像（L1 · persona 层）</div>
        <Show when={personaList().length > 0} fallback={<div style={{ color: 'var(--muted)', 'font-size': '12.5px' }}>暂无画像数据</div>}>
          <For each={personaList()}>
            {(mem) => (
              <div style={{ 'margin-bottom': '10px', padding: '10px', background: 'var(--bg-hover)', 'border-radius': 'var(--radius-sm)' }}>
                <Show when={mem.key}>
                  <div style={{ 'font-size': '11px', color: 'var(--primary)', 'font-weight': 600, 'margin-bottom': '4px' }}>{mem.key}</div>
                </Show>
                <div class="md-body" innerHTML={renderMarkdown(mem.content)} />
              </div>
            )}
          </For>
        </Show>
      </div>

      <div class="card">
        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '12px' }}>
          <div style={{ 'font-weight': 600 }}>记忆 ({filteredMemories().length})</div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <select value={layerFilter()} onChange={(e) => setLayerFilter(e.currentTarget.value)}>
              <option value="">全部层级</option>
              <option value="persona">persona</option>
              <option value="episodic">episodic</option>
              <option value="semantic">semantic</option>
            </select>
            <button class="btn sm" onClick={addMemory}>+ 新增</button>
          </div>
        </div>

        <For each={filteredMemories()}>
          {(mem) => (
            <div style={{ 'margin-bottom': '12px', padding: '10px', background: 'var(--bg-hover)', 'border-radius': 'var(--radius-sm)' }}>
              <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '4px' }}>
                <span class={`badge ${layerBadge(mem.layer)}`}>{mem.layer}</span>
                <button class="icon-btn sm" style={{ width: '20px', height: '20px', 'font-size': '11px', color: 'var(--danger)' }} onClick={() => forgetMemory(mem.id)}>
                  ×
                </button>
              </div>
              <Show when={mem.key}>
                <div style={{ 'font-size': '11px', color: 'var(--primary)', 'margin-bottom': '2px' }}>{mem.key}</div>
              </Show>
              <div style={{ 'font-size': '12.5px', color: 'var(--text-secondary)' }}>{mem.content}</div>
              <Show when={formatTs(mem)}>
                <div style={{ 'font-size': '10px', color: 'var(--muted)', 'margin-top': '4px' }}>
                  {formatTs(mem)}
                </div>
              </Show>
            </div>
          )}
        </For>
        <Show when={filteredMemories().length === 0}>
          <div style={{ color: 'var(--muted)', 'font-size': '12.5px', 'text-align': 'center', padding: '12px' }}>暂无记忆</div>
        </Show>
      </div>
    </div>
  );
};

export default PersonaView;
