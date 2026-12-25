import { Component, For, Show, createSignal, onMount } from 'solid-js';
import { api } from '../lib/api';
import { setToken as applyToken } from '../lib/api';
import { connectEvents } from '../lib/events';
import { toast, uiConfirm, uiPrompt } from '../lib/ui';
import { nativeKeepAlive } from '../lib/native';

interface ConnectionInfo {
  bindHost: string;
  port: number;
  lanListening: boolean;
  lanUrls: string[];
  token: string;
  tunnel: {
    available: boolean;
    running: boolean;
    publicUrl: string | null;
    error: string | null;
  };
}

interface ModelsResp {
  roles: Record<string, string[]>;
  threadModels?: Record<string, string>;
}

interface ProvidersResp {
  providers?: { name: string; baseUrl?: string; models?: string[] }[];
}

interface VaultsResp {
  vaults?: { path: string; writable?: boolean }[];
}

interface McpResp {
  servers?: Record<string, unknown>;
}

const SettingsView: Component = () => {
  const [conn, setConn] = createSignal<ConnectionInfo | null>(null);
  const [roles, setRoles] = createSignal<Record<string, string[]>>({});
  const [providers, setProviders] = createSignal<{ name: string; baseUrl?: string; models?: string[] }[]>([]);
  const [vaults, setVaults] = createSignal<{ path: string; writable?: boolean }[]>([]);
  const [mcpServers, setMcpServers] = createSignal<Record<string, unknown>>({});
  const [loading, setLoading] = createSignal(false);
  const [token, setToken] = createSignal(localStorage.getItem('pa_token') || '');

  const loadAll = async () => {
    setLoading(true);
    try {
      const [c, m, p, v, mc] = await Promise.all([
        api<ConnectionInfo>('/connection').catch(() => null),
        api<ModelsResp>('/models').catch(() => ({ roles: {} })),
        api<ProvidersResp | unknown[]>('/providers').catch(() => ({ providers: [] })),
        api<VaultsResp | unknown[]>('/vaults').catch(() => ({ vaults: [] })),
        api<McpResp | Record<string, unknown>>('/mcp').catch(() => ({ servers: {} })),
      ]);
      setConn(c);
      setRoles(m.roles || {});
      const provList = Array.isArray(p) ? p : ((p as ProvidersResp)?.providers || []);
      setProviders(provList as { name: string; baseUrl?: string; models?: string[] }[]);
      const vaultList = Array.isArray(v) ? v : ((v as VaultsResp)?.vaults || []);
      setVaults(vaultList as { path: string; writable?: boolean }[]);
      const mcpObj = (mc as McpResp)?.servers || (mc as Record<string, unknown>) || {};
      setMcpServers(mcpObj);
    } finally {
      setLoading(false);
    }
  };

  onMount(loadAll);

  const [tunnelBusy, setTunnelBusy] = createSignal(false);

  const saveToken = () => {
    applyToken(token().trim());
    // 与旧版一致：保存后立即重连 SSE 并刷新数据，不需要手动刷新页面
    connectEvents();
    loadAll();
    toast('Token 已保存并生效');
  };

  const toggleTunnel = async () => {
    if (!conn() || tunnelBusy()) return;
    const target = !conn()!.tunnel.running;
    setTunnelBusy(true);
    try {
      // 后端契约是 {enabled:boolean}；响应为 {ok, publicUrl?, tunnel:{...}}
      const r = await api<{ ok: boolean; publicUrl?: string; tunnel?: { running: boolean; publicUrl: string | null } }>(
        '/connection/tunnel',
        { method: 'POST', body: JSON.stringify({ enabled: target }) },
      );
      const t = r.tunnel;
      setConn({
        ...conn()!,
        tunnel: {
          ...conn()!.tunnel,
          running: t ? t.running : target,
          publicUrl: (t ? t.publicUrl : r.publicUrl) || null,
        },
      });
      toast(target ? '隧道已开启' : '隧道已关闭');
    } catch (e) {
      toast(`操作失败：${(e as Error).message}`);
    } finally {
      setTunnelBusy(false);
      loadAll();
    }
  };

  const editRole = async (role: string, current: string[]) => {
    const next = await uiPrompt(`设置 ${role} 主模型`, current[0] || '', '模型标识（主）');
    if (!next || next === current[0]) return;
    try {
      await api('/model', {
        method: 'POST',
        body: JSON.stringify({ role, model: next }),
      });
      toast('已更新');
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const addProvider = async () => {
    const name = await uiPrompt('新增 Provider', '', '例如：codemaker');
    if (!name) return;
    const baseUrl = await uiPrompt('Base URL', '', '例如：https://api.example.com/v1');
    if (!baseUrl) return;
    const apiKey = await uiPrompt('API Key', '', 'sk-...');
    if (!apiKey) return;
    try {
      await api('/providers', {
        method: 'POST',
        body: JSON.stringify({ name, baseUrl, apiKey, models: [] }),
      });
      toast('已添加');
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const deleteProvider = async (name: string) => {
    const ok = await uiConfirm('删除 Provider', `确定删除「${name}」？`);
    if (!ok) return;
    try {
      await api(`/providers/${encodeURIComponent(name)}`, { method: 'DELETE' });
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const addVault = async () => {
    const path = await uiPrompt('新增知识库目录', '', '例如：/Users/you/docs');
    if (!path) return;
    try {
      await api('/vaults', { method: 'POST', body: JSON.stringify({ path }) });
      toast('已添加');
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const deleteVault = async (path: string) => {
    const ok = await uiConfirm('删除知识库', `确定删除「${path}」？`);
    if (!ok) return;
    try {
      await api(`/vaults/${encodeURIComponent(path)}`, { method: 'DELETE' });
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const addMcpServer = async () => {
    const name = await uiPrompt('MCP 服务名', '', '例如：filesystem');
    if (!name) return;
    const transport = await uiPrompt('传输方式', 'stdio', 'stdio 或 http');
    if (!transport) return;
    const command = await uiPrompt('命令/URL', '', '例如：npx -y @modelcontextprotocol/server-filesystem');
    if (!command) return;
    try {
      await api('/mcp', {
        method: 'POST',
        body: JSON.stringify({ name, transport, command }),
      });
      toast('已添加');
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  const deleteMcpServer = async (name: string) => {
    const ok = await uiConfirm('删除 MCP 服务', `确定删除「${name}」？`);
    if (!ok) return;
    try {
      await api(`/mcp/${encodeURIComponent(name)}`, { method: 'DELETE' });
      loadAll();
    } catch (e) {
      toast(`失败：${(e as Error).message}`);
    }
  };

  return (
    <div style={{ padding: '16px', 'max-width': '900px', margin: '0 auto' }}>
      <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '16px' }}>
        <h2 style={{ 'font-size': '18px', 'font-weight': 600 }}>⚡ 模型与连接</h2>
        <button class="btn sm" onClick={loadAll} disabled={loading()}>
          {loading() ? '加载中…' : '🔄 刷新'}
        </button>
      </div>

      <Show when={conn()}>
        <div class="card" style={{ 'margin-bottom': '16px' }}>
          <div style={{ 'font-weight': 600, 'margin-bottom': '8px' }}>连接信息</div>
          <div style={{ 'font-size': '12.5px', display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' }}>
            <div>监听：{conn()!.bindHost}:{conn()!.port}</div>
            <div>LAN：{conn()!.lanListening ? '已开启' : '未开启'}</div>
            <div>Token：{conn()!.token ? '已设置' : '未设置'}</div>
            <div>隧道：{conn()!.tunnel.running ? '🟢 运行中' : '⚪ 未启动'}</div>
          </div>
          <Show when={conn()!.tunnel.publicUrl}>
            <div style={{ 'margin-top': '8px', 'font-size': '11px', color: 'var(--primary)', 'word-break': 'break-all' }}>
              {conn()!.tunnel.publicUrl}
            </div>
          </Show>
          <div style={{ 'margin-top': '12px', display: 'flex', 'align-items': 'center', gap: '8px' }}>
            <button class={`btn sm ${conn()!.tunnel.running ? '' : 'primary'}`} onClick={toggleTunnel} disabled={tunnelBusy()}>
              {tunnelBusy()
                ? '正在建立隧道（约 3~5 秒）…'
                : conn()!.tunnel.running ? '关闭隧道' : '开启隧道'}
            </button>
          </div>
        </div>
      </Show>

      <div class="card" style={{ 'margin-bottom': '16px' }}>
        <div style={{ 'font-weight': 600, 'margin-bottom': '12px' }}>模型角色</div>
        <For each={Object.entries(roles())}>
          {([role, models]) => (
            <div style={{ 'margin-bottom': '10px' }}>
              <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '4px' }}>
                <span style={{ 'font-weight': 500, 'font-size': '13px' }}>{role}</span>
                <button class="btn ghost sm" onClick={() => editRole(role, models)}>修改</button>
              </div>
              <For each={models}>
                {(m, idx) => (
                  <code style={{
                    display: 'block',
                    'font-size': '11px',
                    background: 'var(--bg-hover)',
                    padding: '4px 8px',
                    'border-radius': '4px',
                    'margin-bottom': '2px',
                    'border-left': idx() === 0 ? '3px solid var(--primary)' : '3px solid transparent',
                  }}>
                    {idx() === 0 ? '▸ ' : '  '}{m}
                  </code>
                )}
              </For>
            </div>
          )}
        </For>
      </div>

      <div class="card" style={{ 'margin-bottom': '16px' }}>
        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '12px' }}>
          <div style={{ 'font-weight': 600 }}>Provider ({providers().length})</div>
          <button class="btn sm" onClick={addProvider}>+ 新增</button>
        </div>
        <For each={providers()}>
          {(p) => (
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '8px', 'font-size': '13px' }}>
              <div>
                <div style={{ 'font-weight': 500 }}>{p.name}</div>
                <Show when={p.baseUrl}>
                  <div style={{ 'font-size': '11px', color: 'var(--muted)' }}>{p.baseUrl}</div>
                </Show>
              </div>
              <button class="icon-btn sm" style={{ color: 'var(--danger)' }} onClick={() => deleteProvider(p.name)}>×</button>
            </div>
          )}
        </For>
        <Show when={providers().length === 0}>
          <div style={{ color: 'var(--muted)', 'font-size': '12.5px', 'text-align': 'center', padding: '12px' }}>暂无 Provider</div>
        </Show>
      </div>

      <div class="card" style={{ 'margin-bottom': '16px' }}>
        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '12px' }}>
          <div style={{ 'font-weight': 600 }}>知识库 ({vaults().length})</div>
          <button class="btn sm" onClick={addVault}>+ 新增</button>
        </div>
        <For each={vaults()}>
          {(v) => (
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '6px', 'font-size': '13px' }}>
              <code style={{ 'font-size': '11px' }}>{v.path}</code>
              <button class="icon-btn sm" style={{ color: 'var(--danger)' }} onClick={() => deleteVault(v.path)}>×</button>
            </div>
          )}
        </For>
        <Show when={vaults().length === 0}>
          <div style={{ color: 'var(--muted)', 'font-size': '12.5px', 'text-align': 'center', padding: '12px' }}>暂无知识库</div>
        </Show>
      </div>

      <div class="card" style={{ 'margin-bottom': '16px' }}>
        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '12px' }}>
          <div style={{ 'font-weight': 600 }}>MCP 服务 ({Object.keys(mcpServers()).length})</div>
          <button class="btn sm" onClick={addMcpServer}>+ 新增</button>
        </div>
        <For each={Object.entries(mcpServers())}>
          {([name, cfg]) => (
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'margin-bottom': '6px', 'font-size': '13px' }}>
              <div>
                <div style={{ 'font-weight': 500 }}>{name}</div>
                <div style={{ 'font-size': '11px', color: 'var(--muted)', 'word-break': 'break-all' }}>{JSON.stringify(cfg).slice(0, 100)}</div>
              </div>
              <button class="icon-btn sm" style={{ color: 'var(--danger)' }} onClick={() => deleteMcpServer(name)}>×</button>
            </div>
          )}
        </For>
        <Show when={Object.keys(mcpServers()).length === 0}>
          <div style={{ color: 'var(--muted)', 'font-size': '12.5px', 'text-align': 'center', padding: '12px' }}>暂无 MCP 服务</div>
        </Show>
      </div>

      <div class="card">
        <div style={{ 'font-weight': 600, 'margin-bottom': '8px' }}>访问 Token</div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <input
            type="password"
            value={token()}
            onInput={(e) => setToken(e.currentTarget.value)}
            placeholder="留空表示无 Token"
            style={{ flex: 1 }}
          />
          <button class="btn primary" onClick={saveToken}>保存</button>
        </div>
        <div style={{ 'font-size': '11px', color: 'var(--muted)', 'margin-top': '6px' }}>
          本浏览器访问后端用的 Bearer 口令（服务端以 POCKETAGENT_TOKEN 环境变量设定）。保存后立即生效并重连实时推送。
        </div>
      </div>

      <div class="card" style={{ 'margin-top': '16px' }}>
        <div style={{ 'font-weight': 600, 'margin-bottom': '8px' }}>Android 保活</div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button class="btn sm" onClick={() => nativeKeepAlive(true)}>开启保活</button>
          <button class="btn sm" onClick={() => nativeKeepAlive(false)}>关闭保活</button>
        </div>
      </div>
    </div>
  );
};

export default SettingsView;
