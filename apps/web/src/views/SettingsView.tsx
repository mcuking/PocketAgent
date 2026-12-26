import { Component, For, Show, createSignal, onMount } from 'solid-js';
import { api, ApiHttpError } from '../lib/api';
import { setToken as applyToken } from '../lib/api';
import { connectEvents } from '../lib/events';
import { toast, uiConfirm, uiPrompt } from '../lib/ui';
import { nativeKeepAlive } from '../lib/native';

interface TunnelStatusInfo {
  available: boolean;
  running: boolean;
  publicUrl: string | null;
  error: string | null;
  mode: 'quick' | 'named';
  publicDomain: string | null;
  tokenConfigured: boolean;
  tokenMasked: string | null;
}

interface TunnelConfigSuccess {
  ok: true;
  changed: boolean;
  restarted: boolean;
  publicUrl: string | null;
  saved: boolean;
  tunnel: TunnelStatusInfo;
}

interface TunnelConfigFailure {
  ok?: false;
  saved?: boolean;
  error?: string;
  tunnel?: TunnelStatusInfo;
}

interface ConnectionInfo {
  bindHost: string;
  port: number;
  lanListening: boolean;
  lanUrls: string[];
  token: string;
  tunnel: TunnelStatusInfo;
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
  // P20：只保存用户正在输入的内容；已保存的 Cloudflare Token 永远不会被读回表单或浏览器存储。
  const [tunnelDomain, setTunnelDomain] = createSignal('');
  const [tunnelDomainDirty, setTunnelDomainDirty] = createSignal(false);
  const [tunnelToken, setTunnelToken] = createSignal('');
  const [tunnelConfigBusy, setTunnelConfigBusy] = createSignal(false);
  const [tunnelNotice, setTunnelNotice] = createSignal<{ kind: 'success' | 'warning' | 'error'; text: string } | null>(null);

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
      if (c && !tunnelDomainDirty()) setTunnelDomain(c.tunnel.publicDomain ?? '');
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
    if (!conn() || tunnelBusy() || tunnelConfigBusy()) return;
    const target = !conn()!.tunnel.running;
    setTunnelNotice(null);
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

  const tunnelFailure = (e: unknown): TunnelConfigFailure | null => {
    if (!(e instanceof ApiHttpError) || !e.payload || typeof e.payload !== 'object') return null;
    return e.payload as TunnelConfigFailure;
  };

  const applyTunnelStatus = (t: TunnelStatusInfo | undefined) => {
    if (!t || !conn()) return;
    setConn({ ...conn()!, tunnel: t });
  };

  /** 保存固定域名与（可选）新 Token；Token 输入留空时请求中省略该字段，服务端保留原值。 */
  const saveTunnelConfig = async () => {
    if (!conn() || tunnelConfigBusy() || tunnelBusy()) return;
    const trimmedDomain = tunnelDomain().trim();
    const publicDomain = trimmedDomain || null;
    const typedToken = tunnelToken();
    const body: { publicDomain: string | null; token?: string } = { publicDomain };
    if (typedToken.length > 0) body.token = typedToken;
    setTunnelNotice(null);
    setTunnelConfigBusy(true);
    try {
      const r = await api<TunnelConfigSuccess>('/connection/tunnel/config', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      // 成功响应即表示配置已落盘：立刻清空表单里的明文 Token，只显示服务端掩码。
      setTunnelToken('');
      setTunnelDomainDirty(false);
      setTunnelDomain(r.tunnel.publicDomain ?? '');
      applyTunnelStatus(r.tunnel);
      let text: string;
      if (!r.changed) text = '配置未发生变化，隧道无需重启。';
      else if (r.restarted) text = '配置已保存并热重启，隧道已按新配置运行。';
      else if (r.tunnel.running) text = '配置已保存；当前隧道无需重启。';
      else text = '配置已保存；隧道当前未运行，点击「开启隧道」或重启服务后生效。';
      setTunnelNotice({ kind: 'success', text });
      toast(r.restarted ? '固定域名配置已生效' : '固定域名配置已保存');
    } catch (e) {
      const failure = tunnelFailure(e);
      const detail = failure?.error || (e instanceof Error ? e.message : '未知错误');
      if (failure?.saved === true) {
        // 502：配置与 Token 已安全落盘，只是旧进程停止后的热重建失败。
        setTunnelToken('');
        setTunnelDomainDirty(false);
        applyTunnelStatus(failure.tunnel);
        setTunnelDomain(failure.tunnel?.publicDomain ?? publicDomain ?? '');
        setTunnelNotice({
          kind: 'warning',
          text: `配置已保存，但热重启失败：${detail}。请检查隧道状态后重试，或重启服务/容器使配置生效。`,
        });
        toast('配置已保存，但热重启失败');
      } else {
        setTunnelNotice({ kind: 'error', text: `保存失败：${detail}` });
        toast('固定域名配置保存失败');
      }
    } finally {
      setTunnelConfigBusy(false);
      await loadAll();
    }
  };

  /** 仅清除 Cloudflare Token，保留已保存的固定域名。 */
  const clearTunnelToken = async () => {
    if (!conn() || tunnelConfigBusy() || tunnelBusy() || !conn()!.tunnel.tokenConfigured) return;
    const confirmed = await uiConfirm(
      '清除 Cloudflare Token',
      '清除后将无法建立 Named 隧道；若隧道正在运行，会切换为 Quick 临时地址。已保存的固定域名会保留，是否继续？',
    );
    if (!confirmed) return;
    setTunnelNotice(null);
    setTunnelConfigBusy(true);
    try {
      const r = await api<TunnelConfigSuccess>('/connection/tunnel/config', {
        method: 'POST',
        body: JSON.stringify({ publicDomain: conn()!.tunnel.publicDomain ?? null, token: null }),
      });
      setTunnelToken('');
      setTunnelDomainDirty(false);
      setTunnelDomain(r.tunnel.publicDomain ?? '');
      applyTunnelStatus(r.tunnel);
      let text: string;
      if (r.restarted) {
        text = r.tunnel.running
          ? 'Cloudflare Token 已清除并热重启，隧道已回退为 Quick 临时地址。'
          : 'Cloudflare Token 已清除；旧隧道已停止，当前未运行。';
      } else {
        text = r.tunnel.running
          ? 'Cloudflare Token 已清除，当前运行中的隧道不受影响。'
          : 'Cloudflare Token 已清除，固定域名设置仍保留。';
      }
      setTunnelNotice({ kind: 'success', text });
      toast('Cloudflare Token 已清除');
    } catch (e) {
      const failure = tunnelFailure(e);
      const detail = failure?.error || (e instanceof Error ? e.message : '未知错误');
      if (failure?.saved === true) {
        setTunnelToken('');
        setTunnelDomainDirty(false);
        applyTunnelStatus(failure.tunnel);
        setTunnelDomain(failure.tunnel?.publicDomain ?? '');
        setTunnelNotice({
          kind: 'warning',
          text: `Cloudflare Token 已清除并保存，但隧道热重启失败：${detail}。请检查隧道状态后重试，或重启服务/容器。`,
        });
        toast('Token 已清除，但热重启失败');
      } else {
        setTunnelNotice({ kind: 'error', text: `清除失败：${detail}` });
        toast('Cloudflare Token 清除失败');
      }
    } finally {
      setTunnelConfigBusy(false);
      await loadAll();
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

      {/* 保存结果独立于 /connection 刷新：即使随后的状态拉取失败，也要让用户看到“已保存但热重启失败”等提示。 */}
      <Show when={tunnelNotice()}>
        {(notice) => (
          <div class={`tunnel-notice ${notice().kind}`} role="status" style={{ 'margin-bottom': '12px' }}>{notice().text}</div>
        )}
      </Show>

      <Show when={conn()}>
        <div class="card" style={{ 'margin-bottom': '16px' }}>
          <div style={{ 'font-weight': 600, 'margin-bottom': '8px' }}>连接信息</div>
          <div style={{ 'font-size': '12.5px', display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' }}>
            <div>监听：{conn()!.bindHost}:{conn()!.port}</div>
            <div>LAN：{conn()!.lanListening ? '已开启' : '未开启'}</div>
            <div>访问口令：{conn()!.token ? '已设置' : '未设置'}</div>
            <div>隧道：{conn()!.tunnel.running ? '🟢 运行中' : '⚪ 未启动'}</div>
          </div>
          <Show when={conn()!.tunnel.publicUrl}>
            <div style={{ 'margin-top': '8px', 'font-size': '11px', color: 'var(--primary)', 'word-break': 'break-all' }}>
              {conn()!.tunnel.publicUrl}
            </div>
          </Show>
          <div style={{ 'margin-top': '12px', display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
            <button class={`btn sm ${conn()!.tunnel.running ? '' : 'primary'}`} onClick={toggleTunnel} disabled={tunnelBusy() || tunnelConfigBusy()}>
              {tunnelBusy()
                ? '正在建立隧道（约 3~5 秒）…'
                : conn()!.tunnel.running ? '关闭隧道' : '开启隧道'}
            </button>
          </div>
        </div>

        <div class="card tunnel-config" style={{ 'margin-bottom': '16px' }}>
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
            <div style={{ 'font-weight': 600 }}>固定域名隧道（Named Tunnel）</div>
            <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
              <span class={`badge ${conn()!.tunnel.mode === 'named' ? 'primary' : ''}`}>
                {conn()!.tunnel.mode === 'named' ? 'Named · 固定域名' : 'Quick · 临时地址'}
              </span>
              <span class={`badge ${conn()!.tunnel.running ? 'success' : ''}`}>
                {conn()!.tunnel.running ? '运行中' : '未运行'}
              </span>
            </div>
          </div>

          <div class="tunnel-summary">
            <div>
              <span class="tunnel-label">固定域名</span>
              <span class="tunnel-value">{conn()!.tunnel.publicDomain || '未配置'}</span>
            </div>
            <div>
              <span class="tunnel-label">Cloudflare Token</span>
              <span class="tunnel-value">
                <Show when={conn()!.tunnel.tokenConfigured} fallback="未配置">
                  已配置<Show when={conn()!.tunnel.tokenMasked}>（<code>{conn()!.tunnel.tokenMasked}</code>）</Show>
                </Show>
              </span>
            </div>
          </div>

          <Show when={conn()!.tunnel.error}>
            <div class="tunnel-notice error">隧道状态：{conn()!.tunnel.error}</div>
          </Show>
          <Show when={conn()!.tunnel.publicDomain && !conn()!.tunnel.tokenConfigured}>
            <div class="tunnel-notice warning">已保存固定域名，但缺少 Cloudflare Tunnel Token，暂时无法建立 Named 隧道。</div>
          </Show>
          <Show when={!conn()!.tunnel.publicDomain && conn()!.tunnel.tokenConfigured}>
            <div class="tunnel-notice warning">已配置 Cloudflare Token，但尚未保存固定域名，当前仍使用 Quick 隧道。</div>
          </Show>

          <div class="tunnel-field">
            <label for="tunnel-public-domain">固定公网域名</label>
            <input
              id="tunnel-public-domain"
              type="url"
              value={tunnelDomain()}
              onInput={(e) => {
                setTunnelDomain(e.currentTarget.value);
                setTunnelDomainDirty(true);
                setTunnelNotice(null);
              }}
              placeholder="https://pa.example.com"
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
              disabled={tunnelConfigBusy()}
            />
            <div class="tunnel-hint">仅支持 https 公网 origin，不含端口、路径、查询参数或账号密码。留空保存可关闭固定域名。</div>
          </div>

          <div class="tunnel-field">
            <label for="tunnel-cloudflare-token">Cloudflare Tunnel Token</label>
            <input
              id="tunnel-cloudflare-token"
              type="password"
              value={tunnelToken()}
              onInput={(e) => {
                setTunnelToken(e.currentTarget.value);
                setTunnelNotice(null);
              }}
              placeholder={conn()!.tunnel.tokenConfigured ? '留空则保留当前 Token' : '粘贴 Named Tunnel 的 Token'}
              autocomplete="new-password"
              autocapitalize="off"
              spellcheck={false}
              disabled={tunnelConfigBusy()}
            />
            <div class="tunnel-hint">
              留空保存会保留已有 Token，不会把掩码写回。Token 只写入状态目录的受保护文件，不回显、不存入浏览器存储或任务日志；但会出现在本机 cloudflared 进程参数中，同机进程可见。此处的访问口令与 Cloudflare Token 是两套凭据。
            </div>
          </div>

          <div class="tunnel-actions">
            <button class="btn primary" onClick={saveTunnelConfig} disabled={tunnelConfigBusy() || tunnelBusy()}>
              {tunnelConfigBusy() ? '正在保存并应用…' : '保存并应用'}
            </button>
            <Show when={conn()!.tunnel.tokenConfigured}>
              <button class="btn danger" onClick={clearTunnelToken} disabled={tunnelConfigBusy() || tunnelBusy()}>
                清除 Token
              </button>
            </Show>
          </div>
          <div class="tunnel-hint">
            在 Cloudflare 侧创建 Named Tunnel 并配置公共主机名的 DNS 路由后，在这里填写该主机名与 Tunnel Token。保存后立即热生效并写入状态目录，容器重启后会继续使用同一固定域名。公网部署请务必设置访问口令 POCKETAGENT_TOKEN。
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
