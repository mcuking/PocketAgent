---
id: SPEC-0005
type: spec
title: 多端接入、双轨同步与工具权限
status: current
date: 2026-12-29
summary: 多端接入、双轨同步与工具权限的现行契约，覆盖 SYNC-01～02、PERM-01～03 稳定条款、远程审批归属与取消撤销、持久收件箱/发件箱的同步边界、文档/知识库/MCP 及实现与证据边界。
related: [ADR-0003, ADR-0008, IDEA-0004, VER-0002, VER-0003, VER-0005]
---

# SPEC-0005：多端接入、双轨同步与工具权限

本文规定 PocketAgent **多端接入、双轨同步、远程审批、工具权限与知识/文档/网络/MCP 能力**的现行行为契约。`current` 表示约定有效，不表示所有条款均已无差距或完成真机/浏览器端到端验收；源码与实际运行用来判断实现是否满足本文，发现差距（如第 5 节指出的分享错误回调接线缺口）应修复或明确变更要求，不能按缺陷现状降低要求。同域演进原地更新本规格并保留稳定条款 ID。系统模块地图见[架构蓝图](../architecture/overview.md)，准入与串行决定见 [ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)，持久收件箱/发件箱决定见 [ADR-0008](../decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)，部署与节点边界见 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md)，客户端与真机未验收边界见 [IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)。

## 范围与目标用户结果

- **一个内核，多种入口。** `pocketagent serve` 在 CLI 之外暴露 HTTP 服务；Web 浏览器、macOS 桌面壳、Android 移动壳、脚本、CI 与 webhook 驱动同一个 Router，不另写一份 Agent 逻辑。协议层只使用 Node 内置 `node:http`，不引入 Express、WebSocket 等依赖。
- **客户端可恢复地观察状态。** 流式片段与任务/会话状态既通过 SSE 实时推送，也通过 `GET /sync` 聚合快照轮询；两者必须同时维护，因为公网隧道或反代可能缓冲长连接（工程红线）。
- **敏感动作有刹车。** 工具调用经过三态权限、危险命令黑名单、工作区/知识库路径沙箱与审计；需要确认时可经 CLI 本机审批或 `ApprovalBroker` 异步远程审批；无审批通道或超时按失败关闭。
- **本地资料与外部能力可达但受限。** Office/PDF 文档解析、会话导出、多知识库挂载、技能包、联网检索与 MCP 工具接入现有权限体系；上传/分享入口有大小与类型边界。
- **非目标。** 不做 WebSocket 双向通道、第三方 IM 机器人、多租户账号体系、跨客户端离线写合并或端到端加密；不把权限审批、路径沙箱或 SSRF 预检宣传为操作系统级隔离或完整网络隔离；不把历史浏览器/模拟器验收当成当前证明。

## 可观察行为契约

### 1. HTTP 服务、鉴权与请求边界

[`src/server.ts`](../../src/server.ts) 的 `startServer()` 默认绑定 `127.0.0.1:4318`；`serve` 可通过 `--port` / `--host` 或 `POCKETAGENT_PORT` / `POCKETAGENT_HOST` 覆盖。未配置 `POCKETAGENT_TOKEN` 时不校验口令；一旦配置，仅 `/health`、静态页面与图标/manifest 在鉴权前响应，其余接口要求口令。普通 API 接受 `Authorization: Bearer <token>` 或 `?token=<token>`（浏览器 `EventSource`/导航无法自定义头）；节点路由更严格，只接受请求头，见 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md)。鉴权失败返回 401 `未授权：需要 Authorization: Bearer <token>`。

| 方法与路径 | 鉴权 | 当前行为 |
| --- | --- | --- |
| `GET /`、`/index.html`、`GET /assets/*`、`/icon.svg`、`/app.webmanifest` | 否 | 从 `apps/web/dist` 托管构建后的 Web 外壳与静态资源；未构建时首页返回 503 提示 |
| `GET /health` | 否 | `{ ok: true, threads, mode }`；`mode` 是 planner 模式（`off`/`heuristic`/`llm`），只证明 Node HTTP 存活，不代表模型、隧道或节点健康 |
| `POST /ingest` | 是 | 投递用户输入，202 受理；`llm` 形态返回 `{ ok, threadId, mode: "llm", accepted: true }`，`program` 形态返回 `{ ok, threadId, plan: { goals, from }, tasks }` |
| `POST /webhook/:thread`、`POST /webhook` | 是 | 与 `/ingest` 同一处理器；路径段优先作为会话名，接受纯文本或 JSON（含 `{issue:{title,body}}` 嵌套） |
| `POST /retry` | 是 | 按 `interrupted` 列表的 1 起始序号或任务 id 重跑；202 返回新任务摘要；空参数 400；找不到 404 |
| `GET /events` | 是 | SSE 状态流：响应头 `text/event-stream`，首帧 2KB 注释垫片 + `retry: 3000`，每 15s 发 `: ping` 心跳 |
| `GET /tasks`、`GET /threads`、`GET /sync` | 是 | 任务/中断列表、活跃会话与模型绑定、聚合快照；字段见下文 |
| `GET /sessions`、`GET /sessions/:thread`、`POST /sessions/:thread/archive`、`POST /sessions/:thread/rename`、`GET /sessions/:thread/export`、`DELETE /sessions/:thread` | 是 | 会话列表/摘要/归档/重命名/删除与 Markdown 导出；重命名会迁移消息、模型绑定与归档状态 |
| `GET /notifications?since=&kinds=` | 是 | 低功耗增量通知流（内存环形缓冲最多 100 条；种类 `reminder`/`proactive`/`approval`/`reply`）；返回 `serverTime` 与 `items` |
| `GET /approvals`、`POST /approvals/:id` | 是 | 待批票据与最近记录；回填 `allow`/`always`/`deny`，见第 2 节 |
| `POST /tasks/:id/cancel`、`POST /tasks/:id/steer` | 是 | 取消任务；steer 需要非空 `note`，优先 `guideTask`（下一步注入），否则 `steerTask`（立即注入）；成功 200 / 不存在 404 |
| `GET /models`、`POST /model`、`GET /usage`、`/providers*`、`/memories*`、`/persona`、`/vaults*`、`/mcp*`、`/fs/dirs`、`/schedules*`、`/todos*`、`/goals*`、`/logs*`、`/briefing`、`/proactive` | 是 | 模型与记忆、知识库/MCP 热管理、个人事务与主动管家接口；状态与语义分别归 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)、[SPEC-0004](SPEC-0004-proactive-butler-and-external-integrations.md)，本文只覆盖客户端接入与工具边界 |
| `GET /connection`、`POST /connection/tunnel`、`POST /connection/tunnel/config` | 是 | 连接信息、Quick 启停与固定域名配置；语义归 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md) |
| `GET/POST /nodes*` | 是（仅请求头） | 端云节点通道；语义归 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md) |
| `POST /upload-doc` | 是 | 上传 base64 文档并提取正文；语义见第 4 节 |

**`/ingest` 与 `/webhook` 的输入归一。** `extractPayload(raw, contentType)` 对非 JSON 请求直接取 trim 后正文；对 JSON 依次取 `text`、`message`、`content`、`body`、`title` 中第一个非空字符串，只有图片时使用固定提示“请查看并分析这张图片”，否则尝试一层嵌套对象的 `title`/`body`（如 GitHub issue）。会话名优先级为 webhook 路径段 → 查询参数 `thread` → body 的 `thread`/`threadId`/`channel` → `defaultThread` → `default`。`meta` 归一：`sender`（`sender` 对象取 `login`，或 `user`/`from`）、`channel`（`source`，否则用会话名）、`groupName`、`bot`（布尔；或 sender 以 `[bot]` 结尾）、`mention`。来源系统的原始消息 id 由 `messageId` → `deliveryId` → `id` 归一为 `triggerId`，用于幂等。空文本返回 400 `没有可执行的内容（需要 text / message / body 字段）`。

**请求体上限（以当前源码为准）。** 通用 `readBody()` 上限为 **10,000,000 字节**（为截图/图片 Base64 放宽），不是迁移前 `docs/IMPLEMENTATION.md` 所写的 1MB。`/upload-doc` 对超限映射 413；`/connection/tunnel/config` 另按读取后的字符串长度 `> 65_536` 返回 413；其余入口读取超限时由最外层错误处理返回 500 与 `请求体超过 10MB`。`/upload-doc` 的单文档 8MB 限制是解码后的字节数，超限返回 400。

**`/tasks`、`/threads`、`/sync` 的字段。**
- `GET /tasks` 返回 `{ tasks, interrupted }`；`tasks` 为 `id`、`threadId`、`originThreadId`、`goal`、`status`、`result`、`modelTier`、`modelUsed`、`updatedAt`。它直接映射 `router.listTasks()`，**当前不过滤 `hidden` 任务**；`/sync` 的 `tasks` 才过滤 `hidden`。`interrupted` 是 `router.listInterrupted()`。
- `GET /threads` 返回 `{ threads, threadModels }`；`threads` 是当前有 `running`/`queued` 非子任务会话的线程名（`router.listThreads()`），不代表全部历史会话。
- `GET /sync?thread=<name>`（默认 `default`）返回 `threadId`、`busy`、`thinkingDetail`、`streaming`、`threadModels`、`archivedThreads`、`messages`、`tasks`（`id`、`threadId`、`originThreadId`、`goal`、`status`、`modelUsed`、`updatedAt`，过滤 `hidden`）与 `pendingApprovals`。它是客户端断线/SSE 被缓冲后的对账快照，不含消息游标或事件回放。
- `GET /events` 推送的事件类型来自 `router.onTaskChange`、`onReplyMessage`、`onActivity` 与审批/主动通知：`task`、`reply`（可带 `reasoning`）、`thinking`、`stream_delta`（`content` 与 `reasoning`）、`thread_model`、`session_archived`、`session_renamed`、`session_deleted`、`approval_requested`、`approval_resolved`、`proactive`。SSE 连接本身没有历史回放或 `Last-Event-ID` 续传；重连后靠 `/sync`、`/sessions`、`/tasks` 对齐。

**`/retry` 语义。** 请求体可为 JSON `{ index }` 或 `{ id }`，也可直接传序号字符串；空则 400。`router.retry(index, opts.runOptions ?? {})` 从 `interrupted` 取出对应任务，创建一个沿用原 `goal`、`threadId` 与 `modelTier` 的新任务（新 id），把它从 `interrupted` 移除并触发调度；不原地复用旧任务记录。`serve` 启动时把本进程工具、权限管理器、`toolContext` 与 `maxSteps` 作为 `runOptions` 传给 `startServer`，因此 `/retry` 重跑的任务仍有工具与 `ask` 审批通道（`--deny-ask` 时 ask 直接拒绝）。`/retry` 与重发 `/ingest` 的区别是“接着上次干”而不是新请求；这一区分属于 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md) 的失败/恢复边界。

**静态外壳与前端入口。** 共享 Web UI 的当前源码入口是 `apps/web`：`apps/web/src/index.tsx` 挂载 SolidJS `App.tsx`，后者把 `apps/web/src/legacy/app.html`、`controller.js`、`legacy.css` 作为冻结的界面与控制器原样加载。迁移前文档中的 `src/web-ui.ts` 已不存在，不应按它改功能；`GET /` 托管的是 `npm run build` 生成的 `apps/web/dist`（构建失败时首页 503）。

### 2. 工具权限、远程审批与审计

**三态与当前默认值。** [`src/permissions.ts`](../../src/permissions.ts) 的 `PermissionManager` 按工具名取策略，未配置的工具默认 `ask`。[`src/config.ts`](../../src/config.ts) 的 `DEFAULT_CONFIG.permissions` 当前为：
- `allow`：`read_file`、`list_dir`、`update_memory`、`memory_search`、`memory_upsert`、`memory_forget`、`schedule_create`、`schedule_list`、`schedule_cancel`、`todo_manage`、`goal_manage`、`quick_log`、`web_search`、`web_fetch`、`vault_list`、`vault_search`、`vault_read`、`mac_vault_search`、`mac_vault_read`、`load_skill`。
- `ask`：`write_file`、`edit_file`、`run_shell`、`vault_write`、`macos_calendar`、`macos_reminders`。
- `deny`：没有内置默认 deny 项；用户可在 `config.json` 把任意工具设为 `deny`。MCP 工具按服务 `trust` 默认 `ask`（可显式 `allow`），并通过 `McpHub.defaultPermissions()` 合并；`config.permissions` 中同名项可覆盖。
- 迁移前 `docs/IMPLEMENTATION.md` 把默认允许概括为“只有 read_file/list_dir/update_memory”，这是较早的快照；当前源码的默认允许面更宽，见上表。

**判定顺序。** `check(req, ctx)` 先看运行上下文的 `AbortSignal`：任务已中止时直接拒绝并记录“任务已中止”，既不再询问审批，也不执行本可 `allow` 的工具；审批等待期间同样监听该信号，任务取消后立即按拒绝返回 `任务已中止，未执行该操作`，哪怕审批端稍后点了允许也不再执行、不写入 `always`。随后看策略是否为 `deny`（拒绝并记录“策略禁止”）；再对 `run_shell` 执行危险命令黑名单 `screenCommand()`，**黑名单先于 allow/审批**，命中即拒绝并回灌原因（`rm -rf` 类递归/强制删除、`mkfs`、`dd … of=/dev/`、`sudo`/`doas`、`shutdown`/`reboot`/`halt`/`poweroff`、fork 炸弹、`chmod 777 /`、重定向覆盖 `/dev/sd*`、`curl … | sh`）；随后命中 `allow` 或本会话 `always` 放行；否则进入审批。未装配审批回调的实例直接拒绝并返回 `当前环境无法弹出审批，已拒绝`，绝不放行；CLI 在非 TTY 输入下由审批处理器返回拒绝，Mac 节点在非 TTY 下同样由 `askLocally` 返回拒绝，`serve --deny-ask` 则由审批回调直接返回拒绝。审批返回 `allow` 仅本次放行；`always` 把工具名加入**内存态** `sessionAllow`（不落盘、进程重启失效）；其他回答一律拒绝并回灌 `用户拒绝执行该操作`。`write_file`、`edit_file`、`read_file`、`list_dir` 与 `run_shell` 的 `cwd` 都经 `resolveInsideWorkspace()`：解析 `..` 与绝对路径、对已存在目标与父目录做 `realpath` 比较，越界或符号链接逃逸抛错拒绝；`run_shell` 的命令工作目录固定在工作区内。这是应用层路径护栏，不是操作系统沙箱；被批准的命令本身仍拥有当前用户权限。

**审计。** 每次判定向 `<状态目录>/audit.jsonl` 追加一行 JSON：`at`、`tool`、`summary`、`args`（超过 500 字符截断为 `_truncated` 或 `…`）、`decision`、`reason`、`ms`；由 Agent 调用时还带可选 `taskId`、`threadId`，用于归属审批与排查。审计写入失败被吞掉，不影响主流程；也不保证落盘成功。

**两条审批通道。**
- **CLI 本机审批。** `pocketagent` 终端入口用 `readline` 询问 `y` 本次允许 / `a` 本会话总是允许 / `n` 拒绝（`?` 查看参数）；非 TTY 输入（管道/脚本）无法交互，审批处理器直接返回拒绝。
- **远程异步审批 [`ApprovalBroker`](../../src/approvals.ts)。** `serve` 默认创建 `ApprovalBroker` 并以 `(req, ctx) => approvals.request(req, ctx)` 作为 `PermissionManager` 的审批回调（`--deny-ask` 时改为一律 `deny`）。Agent 从执行上下文传入 `taskId`、`threadId` 与任务 `AbortSignal`：`ask` 工具调用生成 `apr_*` 票据并挂起 Worker，票据记录 `taskId`/`threadId` 供客户端把授权卡归到正确会话，`/notifications` 的 `approval` 项使用真实 `threadId`。票据经 SSE 推送 `approval_requested` 授权卡片、经 `/sync` 的 `pendingApprovals` 与 `/notifications` 的 `approval` 项供移动端发现。客户端调用 `POST /approvals/:id` 回填 `allow`/`always`/`deny`，挂起调用立即继续；`always` 仍由 `PermissionManager` 转成本会话放行。`GET /approvals` 返回 `pending` 与最近 15 条 `recent`。超时（默认 5 分钟）自动把票据标为 `expired`、决定记为 `deny`、`closedBy: "timeout"` 并释放 Promise；任务被取消（`/cancel`、Watchdog 或中止信号）时票据立即按 `expired`/`deny`/`closedBy: "cancelled"` 结算并广播 `approval_resolved`，之后迟到的 `allow` 返回 404 且不再执行；服务关闭时 `closeAll()` 把所有未决票据按 `expired`/`deny`/`closedBy: "shutdown"` 结束。已过期/已处理/已取消的票据再回填返回 404；非法的 `decision` 值返回 400；未接入审批中心的实例返回 400。票据只在内存中，不跨重启保留；`pruneOld()` 在票据超过 100 条时清理最旧的非 pending 项。

**同一道闸门覆盖 Router。** 调度层自己的 `run_shell` 也先过 `permissions.check()`（黑名单、审批、审计与 Worker 一致），再以 `owner: "router"` 起后台作业；被拒时返回“已被拒绝…不要重复调用，换个方式”。它另外拒绝明显的长等待命令（`sleep ≥5s`、`watch`、`tail -f`、`until`），预算收窄到 30s；这些行为归 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md)。同一次工具调用（工具名 + 参数完全相同）最多真执行 3 次的 `MAX_IDENTICAL_CALLS = 3` 在 `agent.ts` 中实现，也归该规格。`ToolRegistry` 同时服务于 Worker、Router 与 MCP 等动态工具注入，新增工具必须接入同一 `PermissionManager`，不能以“工具是只读的”为由绕过。

### 3. 客户端：共享 Web、macOS 与 Android 的能力与边界

**共享 Web（[`apps/web`](../../apps/web)）。** 这是当前唯一的 Web 前端源码入口，SolidJS 只做生命周期宿主，实际 DOM/控制器仍是 [`apps/web/src/legacy/`](../../apps/web/src/legacy) 中的冻结单页（[`App.tsx`](../../apps/web/src/App.tsx)、[`controller.js`](../../apps/web/src/legacy/controller.js)、[`app.html`](../../apps/web/src/legacy/app.html)、[`legacy.css`](../../apps/web/src/legacy/legacy.css)）：
- 连接与鉴权：优先读 URL `?token=` 并写入 `localStorage` 的 `pa_token`；`api()` 用 `Authorization: Bearer`，`EventSource('/events?token=…')` 用查询参数。连接地址、口令、当前会话存于浏览器本地存储；这是客户端本地状态，不属于服务端凭据存储。
- 实时与对账：消费 `/events` 的 `stream_delta`（内容与推理增量）、`thinking`、`reply`、`task`、会话归档/重命名/删除、`thread_model`、`approval_*` 等事件；同时以约 450ms 的节拍轮询 `GET /sync?thread=` 拉齐状态、草稿流与待批票据，SSE 被公网反代缓冲时仍能收敛。
- 会话与消息：多会话并发、历史消息、`reasoning` 折叠块（`💭 深度思考过程`）持久化展示、任务条与取消/纠偏、删除/导出、会话归档抽屉与恢复、新建/重命名/物理删除（带内置确认框）。
- 审批与配置：远程审批卡片（本次允许/总是允许/拒绝）；模型角色与会话模型切换、提供商与 API Key 热配置与连通性测试、个人画像/记忆检索/演进历史/重建语义索引、知识库与 MCP 挂载管理、主动管家设置、固定域名隧道设置、文档上传与 Android 分享文档接收、语音输入（Web Speech API）与朗读（`speechSynthesis`）、通知同步。
- UI 红线：Web 源码中不使用原生 `alert`/`prompt`/`confirm`（使用内置 `uiPrompt`/`uiAlert`/`uiConfirm`）；所有 `<select>` 当前带 `select-sm` 并由 `upgradeAllSelects()` 增强；`375×812` 手机视口必须无横向溢出。这些是客户端改动必须保持的契约；本轮迁移未启动真实浏览器复跑，历史四视口回归见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。

**macOS 桌面壳（[`apps/macos`](../../apps/macos)）。** 原生 Swift（AppKit + WKWebView + Carbon 热键 + UserNotifications，[`main.swift`](../../apps/macos/Sources/main.swift)），不是 Electron：
- 菜单栏常驻（AppKit `NSStatusItem`）与菜单项；`⌥Space` 呼出 Spotlight 式悬浮输入条，`⌘⇧Space`（及菜单）打开完整主窗口；支持框选截屏提问、粘贴/选择截图、从菜单直达简报/管家/画像页。
- 内置守护进程托管：应用启动后解析 Node 与 `dist/cli.js`（或打包后 `backend/dist/cli.js`），以 `serve --port` 拉起本地后端，加载 `~/.pocketagent` 的配置，退出时回收子进程；应用不需要用户手工先开终端。
- 开机自启写 `~/Library/LaunchAgents/com.mcuking.pocketagent.plist` 并支持 `--hidden` 静默启动；“手机局域网连接”把监听从 `127.0.0.1` 切到 `0.0.0.0` 并生成随机访问口令，供同一服务被手机接入。
- 原生通知：页面向 `window.webkit.messageHandlers.pocketNative` 发送 `notify` 消息时，壳用 `UNUserNotificationCenter` 弹横幅；窗口非前台或应用非活跃时也会提示。
- 历史阶段记录（迁移前 `docs/ROADMAP.md` P12/P18）：`PocketAgent.app` 实装冒烟、真实按键与通知为当时实测，**非本轮执行**；本轮未在 macOS 真机重跑桌面壳。真实 Apple 日历/提醒写入依赖 `macos-tools.ts` 的 `osascript -l JavaScript`（15s 超时）并按 `ask` 策略由本机/远程审批，未在本轮做真实授权验收。

**Android 移动壳（[`apps/android`](../../apps/android)）。** Kotlin/JAVA 原生 `WebView` 壳，`versionCode 15`、`versionName 0.8.0`、`minSdk 26`、`targetSdk 36`（[`apps/android/app/build.gradle.kts`](../../apps/android/app/build.gradle.kts) 当前源码，主逻辑见 [`MainActivity.java`](../../apps/android/app/src/main/java/com/mcuking/pocketagent/MainActivity.java)）：
- 连接面板：输入/粘贴服务地址与口令（支持含 `?token=` 的整段文本与多行口令提取），校验 `/connection` 后加载目标页；口令保存在私有 `SharedPreferences`；401 时取消重连并显示“访问口令（Token）不匹配”的设置面板（不继续用旧缓存重试）。
- 输入与分享：[`AndroidManifest.xml`](../../apps/android/app/src/main/AndroidManifest.xml) 声明 `ACTION_SEND` 的 `text/*`、`image/*` 与 PDF/Word/Excel/PPT MIME；文本/链接进入输入框，图片经 `ContentResolver` 读取、按 EXIF 方向摆正并缩至长边 ≤1600px、JPEG 质量 82 后以 Base64 注入待发图片栏；文档按原始字节读入（上限 8MB）后交给 Web 侧 `POST /upload-doc` 提取正文。`ACTION_VIEW` 支持 `pocketagent://connect` 深链。
- 弱网缓存壳：真实页面 `onPageFinished` 后约 1.5s 取顶层 HTML 写入 `pocketagent_prefs`（键 `cached_html_snapshot` 与 `cached_html_url`，`WEB_CACHE_REVISION=2`）；从发起连接起 2.5s 仍未就绪或主文档 HTTP/网络错误时，若有与目标同 scheme+authority 的可用快照，则去脚本、注入“弱网缓存页面 · 正在重连服务器…”横幅作为只读壳展示，并每 3s 重试真实页面；真实页面成功接替才清壳与更新快照。缓存壳是只读展示，不是离线可写或离线发送。
- 后台与系统能力：[`PocketKeepAliveService`](../../apps/android/app/src/main/java/com/mcuking/pocketagent/PocketKeepAliveService.java) 以前台服务（`dataSync`、低优先级静默通道 + 高优先级锁屏通知通道）每 12s 增量拉取 `GET /notifications?since=`，在锁屏/后台时对提醒、审批、回复弹高优先级通知；`RecognizerIntent` 语音输入与 `TextToSpeech` 朗读经 `PocketAndroid` 桥提供，`WebView` 文件选择器（`onShowFileChooser` 调 `ACTION_GET_CONTENT`）与系统相册/相机选择由原生壳承接，通知与系统分享分别经 `PocketAndroid.postNotification`/`shareText` 与 `__onAndroidShare*` 回调桥接。Web 页通过这些 JS 接口调用原生能力。
- 历史验收与已知缺口：迁移前 `docs/ROADMAP.md` 记录四视口无头 Chrome 回归 124 PASS / 0 FAIL、重建 APK 在 `emulator-5554` 上经真实 `ACTION_SEND` 分享 PNG 并以 OCR/像素采样确认缩略图呈现；这些是**历史证据，非本轮执行**。真机 Gradle 构建与系统分享、PDF/Word/多图/其他冷热分享分支、EXIF 5/7 镜像方向完整性、`/events` 401 噪声、`cached_html_url` 仍带 token、`rootStatus:401`/`dropAll` 离线冷启重试/503/无缓存 `dropRoot`/URL-token 不匹配不展示旧缓存、Android DOM 几何与真实坐标点按、完整发送回复等仍未验收或未闭环，统一登记在 [IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)。

**两端共享协议边界。** 客户端都只是 `src/server.ts` 的消费者：不直接访问 `~/.pocketagent`，不绕过 `/ingest`、`/approvals` 或工具权限；`?token=` 只用于无法设置请求头的浏览器场景（`EventSource`、`<img>`/下载链接），节点通道与代码调用使用 `Authorization` 头。macOS 壳的 `notify` 与 Android 的 `PocketAndroid` 是可选增强，不是状态同步的替代品。

### 4. 文档、知识库、网络、技能与 MCP 工具

**文档提取（[`src/doc-reader.ts`](../../src/doc-reader.ts)）。** `RICH_DOC_EXTS = .docx/.xlsx/.pptx/.pdf`；`readDocumentAsText(filePath)` 被 `read_file`、`vault_search`、`vault_read` 与 `/upload-doc` 共用，带按 `(mtimeMs, size)` 校验的 LRU 缓存（最多 64 项）。
- `.docx`：用 `node:zlib` 解析 ZIP 中央目录，读取 `word/document.xml`，还原段落与表格文本。
- `.xlsx`：解析 `xl/sharedStrings.xml` 与 `xl/worksheets/sheet*.xml` 为 Markdown 表格；`.pptx`：按页提取 `ppt/slides/slide*.xml` 正文。
- `.pdf`：macOS 优先通过 `osascript` 调系统 `Quartz.PDFDocument`；不可用/失败时回退纯 TypeScript 的 `FlateDecode` + `ToUnicode` CMap 流解析。PDF 双引擎的字体与版面覆盖没有在全部样本上验证；解析失败会向上抛错，不会把二进制当正文返回。

**`POST /upload-doc`（P22）。** 请求 JSON `{ filename, base64 }`；校验 `filename` 非空、扩展名属于 `RICH_DOC_EXTS`；base64 解码后为空返回 400、超过 8MB（8,388,608 字节）返回 400 `单文档大小超过 8MB 上限`；请求体本身超过 `readBody` 的 10MB 上限映射 413；非法 JSON/缺字段/不支持扩展名 400。服务端在 `os.tmpdir()` 下创建唯一 `pa-upload-*` 目录写临时文件，读取后无论成功与否在 `finally` 中 `fs.rmSync` 递归强删；成功 200 返回 `{ ok, filename, ext, size, text, chars }`，解析异常 500。临时目录清理不保证在进程被强杀时发生。

**知识库挂载（[`src/vaults.ts`](../../src/vaults.ts)）。** 配置中的多个本地目录以名称挂载，访问模式 `readonly`（默认）或 `readwrite`。`resolveFile()` 复用 `resolveInsideWorkspace()` 拦截 `..`、越界绝对路径与符号链接逃逸；`readonly` 挂载拒绝写入。`search()` 按文件名与正文检索，词元以空白切分，大小写不敏感，最多 50 条（默认 15）；遍历深度上限 8，跳过 `.git`、`node_modules`、`.obsidian`、`.trash`、`dist`、`build` 及指向挂载根外的符号链接，单文件大小上限为富文档 20,000,000 字节、文本 1,500,000 字节；单文件最多返回一条代表性命中。`readNote()` 默认 400 行、最多 2000 行，支持 `offset` 续读并提示总行数。`vault_write` 默认 `ask` 且只在 `readwrite` 挂载写入。云端 `serve` 只注册四个代理工具中的 `mac_vault_search`/`mac_vault_read` 到 Mac 本机节点，见 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md)。

**联网工具（[`src/web-tools.ts`](../../src/web-tools.ts)）。** `web_fetch` 只接受 `http(s)`，先检查初始主机名不是本机/内网字面量（`isPrivateOrLoopbackHost`），再以 `redirect: "follow"` 拉取，检查最终 `res.url` 主机名同样不是内网，超时 15s，原始正文最多取 500,000 字符，清洗后 `maxChars` 默认 12,000（夹在 500–40,000）；HTML 净化成标题 + 正文 Markdown。`web_search` 按配置/环境变量在 Tavily、Brave、SearXNG 中选择，否则回退 DuckDuckGo HTML，各请求默认 12s。需要强调：这是**基于 URL 主机名的预检**，不固定解析后的连接 IP，也不覆盖所有特殊地址段与 DNS rebinding；它不等于网络隔离。主动管家外推使用的 `network-safety.ts` 更严格（解析域名、拒绝私网/回环/链路本地/组播、NAT64/6to4/Teredo、`manual` 重定向），但同样只是预检，归 [SPEC-0004](SPEC-0004-proactive-butler-and-external-integrations.md) 与 [ADR-0007](../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)。

**技能包（[`src/skills.ts`](../../src/skills.ts)）。** `~/.pocketagent/skills/` 下的 `*.md` 或 `<name>/SKILL.md` 被读取为个人技能，解析可选 YAML front matter 的 `name`/`description`，正文由 `load_skill` 工具按名加载；列表与摘要会进入系统提示以便模型按需选择。技能正文是模型指令层内容，不是程序约束；不能绕过权限或沙箱。

**MCP（[`src/mcp.ts`](../../src/mcp.ts)）。** `McpHub` 支持两种传输：`stdio` 启动本地子进程、以换行分隔 JSON-RPC 通信；`http`（Streamable HTTP）向端点 POST JSON-RPC，兼容 `application/json` 与 `text/event-stream` 两种响应。连接执行 `initialize` → `notifications/initialized` → `tools/list`，单次请求默认超时 30s；发现的工具以 `mcp__<server>__<tool>` 命名转为 `ToolSpec`，注册进 `ToolRegistry`，默认权限 `ask`（服务配置 `trust` 可设 `allow`/`deny`）。启动时单个服务连接失败只告警跳过，不阻断其它服务；`/mcp` 的增删/启停会同步注册/注销工具与权限，并持久化配置。MCP 工具与内置工具走同一 `PermissionManager`；外部服务返回内容属不可信输入，不能直接提升权限或改写系统策略。

**个人事务与原生工具。** [`personal-tools.ts`](../../src/personal-tools.ts) 提供 `schedule_create/list/cancel`、`todo_manage`、`goal_manage`、`quick_log`、`web_search`、`web_fetch`、`vault_list/search/read/write`、`load_skill`；[`todos.ts`](../../src/todos.ts) 提供 SQLite 待办/目标/日志存储；[`macos-tools.ts`](../../src/macos-tools.ts) 提供 `macos_reminders` 与 `macos_calendar`（JXA `osascript`，单次 15s 超时，默认 `ask`）。云端 `serve` 的 `ToolRegistry` 不注册真实 macOS 原生实现：四个本机工具以代理形式注册（另可动态接入 MCP 工具），真实执行只在 Mac 节点，见 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md)。

### 5. P22 分享、待发预览与缓存壳（当前源码，部分未验收）

- Android 系统分享到 Web 待发栏的通路与缓存壳以当前源码为准（见第 3 节）：`MainActivity` 用 `pendingSharedImageMime`/`pendingSharedDocBase64`、`pendingShareLock` 等工作线程到主线程的待派发状态处理热分享竞态；Web 控制器提供 `__onAndroidShareText`、`__onAndroidShareImage`（推入 `state.pendingImages` 并显示待发预览）与 `__onAndroidShareDocument`（调 `POST /upload-doc` 提取正文后填入输入框）。**当前源码的一处缺口：** 原生侧在图片解码/压缩失败、文档读失败或超 8MB 时设置 `pendingSharedError`，并通过带存在性保护的 `window.__onAndroidShareError(...)` 派发；但当前 `apps/web/src/legacy/controller.js` 未定义 `__onAndroidShareError`（迁移前 `docs/ROADMAP.md` 所述 `native.ts`/`registerToast` 修复不在当前树中），因此这些原生分享错误在现行 Web 控制器中不会显示为 toast，只会在原生侧被消费。该缺口列入 [IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)，以当前源码与验收为准。
- 历史四视口浏览器回归（[`scripts/mobile-share-browser.mjs`](../../scripts/mobile-share-browser.mjs)，真实 `startServer` + 隔离临时状态 + 无头 Chrome CDP）与模拟器实测属于**历史证据**（迁移前 `docs/ROADMAP.md`、`docs/IMPLEMENTATION.md` P22 节；本轮未重跑），数字与调试副本结论见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。当前源码中仍存在、或尚未重验的分支（如 `cached_html_url` 保存带 token 的 URL、`/events` 401 噪声、`rootStatus:401`、`dropAll` 离线冷启重试、503、无缓存 `dropRoot`、URL-token 不匹配时不展示旧缓存、真机 DOM 几何与坐标点按、完整发送回复）列入 [IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)，不因历史通过而视为已验收。

## 失败、并发与恢复语义

- **鉴权失败关闭。** `POCKETAGENT_TOKEN` 配置后，缺失/错误 Bearer 与 `?token=` 的普通 API 返回 401；节点通道未配置口令返回 503 `NODE_AUTH_NOT_CONFIGURED`、错误口令返回 401 `NODE_UNAUTHORIZED`（见 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md)）。静态页面、`/health` 故意公开；`/health` 的成功不代表模型、隧道或节点可用。
- **审批不阻塞全局，但只对原调用生效。** 一张挂起的 `ask` 票据只挂起发起它的 Worker/工具调用；其它会话、事件与工具继续推进。`POST /approvals/:id` 只能兑现仍 pending 的票据，重复/过期/已取消回填 404；`always` 只影响同一 `PermissionManager` 实例的后续同名工具调用；进程重启或 `serve` 重新拉起后票据与 `sessionAllow` 都消失。审批超时后以 deny 恢复原调用，不会执行被拒动作。任务中止信号到达时未决票据立即撤销（`closedBy: "cancelled"`），审批等待不再占满 5 分钟；`PermissionManager` 在审批返回后、执行前再次核对中止信号，保证取消后不产生工具副作用。`closeAll()` 在关闭时释放挂起 Promise 并移除 abort 监听；若进程被强杀，票据只在内存中，进程内任务状态依赖既有的任务/会话恢复边界（[SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)）。
- **同步双轨的一致性边界。** SSE 只做实时增量；连接断开、代理缓冲或客户端休眠会漏事件，客户端必须靠 `/sync`（以及 `/sessions`、`/tasks`）重新对齐。`/sync` 是单次快照，不是订阅，也没有游标分页或跨请求事务一致性；`messages` 来自会话存储，`streaming`/`thinkingDetail` 是进程内实时态，`/notifications` 是内存环形缓冲（最多 100 条，重启清空，不保证送达）。服务端关闭时先结束所有 SSE 客户端，`/events` 的断线不会自动补发。
- **服务关闭与在途请求。** `serve` 收尾顺序为 `server.close()` → `approvals.closeAll()` → `butler.stop()` → 调度器停止 → `mcpHub.closeAll()` → `memoryExtractor.flush()`，`finally` 中停止隧道、关闭 SQLite 与打印“已停止”。`server.close()` 先结束节点 SSE 与客户端 SSE，`server.close()` 停止接收新连接并回收空闲 keep-alive；若 250ms 内仍有不配合的套接字则 `server.closeAllConnections()` 强制回收。因此极慢的普通 HTTP 请求在服务明确关闭时也可能被截断，不保证优雅排空全部在途业务。
- **工具执行并发与恢复。** 多个 Worker/会话可并发调用工具；`PermissionManager` 的审批与审计按调用独立，但 `always` 的 `sessionAllow` 是实例级共享状态；`audit.jsonl` 追加写、无事务与轮转保证。文件工具与知识库先做路径解析再执行，存在典型的检查-使用窗口，不是防恶意本地进程篡改的 OS 沙箱。`run_shell` 的后台作业、超时、取消与结果回传归 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md)；同会话串行与唯一入口归 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)。
- **数据与提示注入边界。** `web_fetch`/MCP/文档内容/技能正文都是不可信输入，可能携带指令；程序护栏不因提示词内容而放宽权限、沙箱或外发限制。`output-safety.ts` 等输出过滤只覆盖已实现模式，不能宣称消除所有提示注入或数据外泄。
- **未提供的能力。** 当前没有 WebSocket、没有跨重启的审批票据、没有完整事件日志/审计回放、没有多实例共享的会话/审批/通知总线；`GET /notifications` 与 `/events` 是单进程内存态。RouterSession 待处理事件的跨重启重放与有界去重见 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md#event-inbox-contract)（`EVENT-INBOX-01`），主动外推的持久 Outbox 与重试见 [SPEC-0004](SPEC-0004-proactive-butler-and-external-integrations.md#outbox-contract)（`OUTBOX-01`），二者都不提供跨进程锁或 exactly-once。`/retry` 把本进程 `runOptions` 传给新任务；`serve` 正常启动时 `Router` 的 `agentDefaults` 仍会在任务执行时合并，因此重跑任务具备工具与权限。若嵌入方构造 `Router` 时既未提供 `agentDefaults` 又未传 `runOptions`，重跑任务不会凭空获得工具/权限。客户端离线时的待发队列、写冲突合并、真机推送可靠投递均未实现。

## 实现、验收映射与差距

<a id="guardrail-contract"></a>

### 双轨同步与权限护栏：稳定条款与回归映射

以下条款 ID 在本规格内保持稳定；提交说明与评审可引用 `SPEC-0005/SYNC-02` 或 `SPEC-0005/PERM-03`。定向复核见 [VER-0005](../issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md)，全量迁移基线见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)。

| 条款 ID | 条件与可观察结果（有效契约） | 实现入口 | 测试定位与实现 / 验证差距 |
| --- | --- | --- | --- |
| **SYNC-01** | 配置 `POCKETAGENT_TOKEN` 后，除静态外壳与 `GET /health` 外，普通 HTTP/SSE 接口必须校验 Bearer 头或 `?token=`，未授权返回 401 且不产生业务副作用；`/health` 只表征 Node HTTP 存活。 | [`src/server.ts`](../../src/server.ts) 的 `startServer` 鉴权分支与 `/health` | [`test/server.test.ts`](../../test/server.test.ts)：`设了口令后缺 Authorization 一律 401`、`/health 不受口令限制，便于探活`；[`test/server-p20.test.ts`](../../test/server-p20.test.ts)。**验证边界**：回环 HTTP 验证；节点通道 `/nodes*` 禁止 `?token=`，另见 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md)。 |
| **SYNC-02** | 流式增量（内容与 `reasoning`）、会话变更、任务状态与待批票据必须同时由 `GET /events`（SSE）实时推送并可由 `GET /sync?thread=` 快照拉齐，回复收尾后 `busy` 归零且不同会话互不串台。 | [`src/server.ts`](../../src/server.ts) 的 `/events`、`/sync`；[`src/router.ts`](../../src/router.ts) 的流式/活动广播；[`apps/web/src/legacy/controller.js`](../../apps/web/src/legacy/controller.js) | [`test/server.test.ts`](../../test/server.test.ts)：`/events 用 SSE 推送任务状态变化`；[`test/client-p12.test.ts`](../../test/client-p12.test.ts)：`直接对话回复结束后 /sync 的 busy 立即归零，绝不残留正在思考 loading`、`P13：双端实时增量流式吐字与 reasoning 深度思考过程流转、归零及落盘`、`两个不同会话同时积压消息时按会话分组处理，回复互不串台`。**验证差距**：进程内 HTTP/SSE 实测，未覆盖真实公网隧道缓冲、弱网切换与真实浏览器渲染。 |
| **PERM-01** | 文件读写/列目录、工作目录与挂载知识库必须解析 `..`、绝对路径与 `realpath`，越出工作区或挂载根目录（含符号链接逃逸）及 `readonly` 挂载写入一律拒绝。 | [`src/config.ts`](../../src/config.ts) 的 `resolveInsideWorkspace`；[`src/tools.ts`](../../src/tools.ts)；[`src/vaults.ts`](../../src/vaults.ts) 的 `VaultManager` | [`test/agent.test.ts`](../../test/agent.test.ts)（路径沙箱与符号链接逃逸用例）；[`test/life-work-p10.test.ts`](../../test/life-work-p10.test.ts)：`VaultManager 只读保护、路径越界拦截，以及 SkillRegistry 加载与 SSRF 防护`；[`test/node-bridge-p21.test.ts`](../../test/node-bridge-p21.test.ts)。**边界**：应用层路径护栏（存在检查到执行的竞态窗口），不是 OS 级进程沙箱。 |
| **PERM-02** | `PermissionManager.check()` 对 `run_shell` 的高危命令黑名单（`screenCommand`）先于 `allow` 与审批拦截；Worker 与 Router 自身工具调用走同一权限闸门，每次判定追加 `audit.jsonl`。 | [`src/permissions.ts`](../../src/permissions.ts) 的 `PermissionManager`、`screenCommand`；[`src/router-session.ts`](../../src/router-session.ts) 的 `runLocalTool` | [`test/agent.test.ts`](../../test/agent.test.ts)（权限三态、无审批通道拒绝、高危命令拦截用例）。**边界**：黑名单基于命令文本规则，不能替代受限容器；审计写入失败静默忽略。 |
| **PERM-03** | `ask` 级工具在无审批通道、用户拒绝、超时、任务取消或服务关闭时一律按失败关闭（`deny`）处理；接入 `ApprovalBroker` 时挂起原调用并经 SSE/`/sync` 暴露带 `taskId`/`threadId` 归属的票据，`POST /approvals/:id` 兑现后继续执行；任务中止后未决票据立即撤销，迟到的 `allow` 不兑现、不执行，取消后的工具调用不再询问审批或产生副作用。 | [`src/permissions.ts`](../../src/permissions.ts) 的 `PermissionManager.check`、`raceWithAbort`；[`src/approvals.ts`](../../src/approvals.ts) 的 `ApprovalBroker`；[`src/agent.ts`](../../src/agent.ts) 的 `executeToolCall`；[`src/server.ts`](../../src/server.ts) 的 `/approvals*` | [`test/client-p12.test.ts`](../../test/client-p12.test.ts)：`Worker 触发 ask 级写文件工具时挂起等待，远端客户端 POST /approvals/:id 放行后继续执行完毕`；[`test/agent.test.ts`](../../test/agent.test.ts)（无审批回调默认拒绝）；[`test/approval-hardening.test.ts`](../../test/approval-hardening.test.ts)：`票据携带 taskId/threadId；中止信号让等待立即按拒绝结束且迟到 allow 失效`、`请求前已中止的任务不生成审批票据`、`超时与 closeAll 都会清理监听并标记结束原因；重复结算无副作用`、`PermissionManager 在中止后不再询问审批，审批期间中止则按失败关闭并审计`、`取消正在等审批的 Worker 任务：审批立即撤销、迟到 allow 不落盘、任务失败而非继续执行`。**验证边界**：进程内回环与假模型验证取消/超时/关闭语义；真机跨网点击审批、真实 5 分钟等待与跨重启票据未在本轮重跑。 |

### 模块回归锚点一览

| 证据锚点 | 覆盖范围与能说明什么 | 不能说明什么 |
| --- | --- | --- |
| [`test/server.test.ts`](../../test/server.test.ts) | HTTP 入口：`/health`、`/ingest` 202 与 `plan`、webhook 会话与字段归一、空内容 400、Bearer 401 与 `/health` 豁免、`/tasks`、未知路径 404、`/retry` 正反例、`/events` SSE | 不证明真实浏览器渲染、公网反代 SSE、远程审批跨端交互 |
| [`test/client-p12.test.ts`](../../test/client-p12.test.ts) | `ApprovalBroker` 挂起→`POST /approvals/:id` 放行→继续执行；`/sync` busy 归零；多会话隔离；会话归档/重命名/删除；P13 流式与 reasoning 流转/落盘；P14 提供商密钥 0600 与脱敏/热生效；Router 本地 `run_shell` 回调归属 | 端到端 HTTP/进程内测试，不是真实 macOS/Android 设备或真实浏览器；该文件只走正常放行路径，超时/关闭/取消语义由 `test/approval-hardening.test.ts` 覆盖 |
| [`test/approval-hardening.test.ts`](../../test/approval-hardening.test.ts) | 票据 `taskId`/`threadId` 归属；中止信号与 `closeAll()`/超时结算及监听清理；取消在等审批的 Worker 任务后迟到 `allow` 不执行、不落盘；中止后不再询问审批 | 进程内假模型与真实 `ApprovalBroker`/`PermissionManager`；不证明真机跨网审批、真实 5 分钟计时或跨重启票据保留 |
| [`test/agent.test.ts`](../../test/agent.test.ts) | ReAct 循环、步数/等待/`run_shell` 后台化、重复调用与输出截断（权限与工具循环细节以该文件为准） | 不证明所有权限默认值或真实审批交互 |
| [`test/core.test.ts`](../../test/core.test.ts) | EventBus 过滤、记忆命名空间、Router+Worker 最小闭环、活跃会话上限 | 不覆盖 HTTP/SSE 与 MCP/知识库 |
| [`test/life-work-p10.test.ts`](../../test/life-work-p10.test.ts) | 提醒规则与落盘、待办/目标/随手记、`VaultManager` 只读与越界、`SkillRegistry`、SSRF 防护、stdio+HTTP MCP 与 `/todos` 等接口 | 不证明真实外网、真实 MCP 服务兼容性或真实文件系统攻击面全覆盖 |
| [`test/tier1-p15-p17.test.ts`](../../test/tier1-p15-p17.test.ts) | docx/xlsx/pptx/pdf 解析与 Vault 检索；HTTP 挂载/解绑知识库、热插拔 MCP、会话 Markdown 导出 | 不证明任意复杂 Office/PDF 样本、真实浏览器下载行为或所有字体 |
| [`test/p22-upload-doc.test.ts`](../../test/p22-upload-doc.test.ts) | `/upload-doc` 解析 docx/xlsx、拒绝不支持类型与超大文件、临时目录无残留 | 不证明 Android 真机分享、PDF/Word 全分支、缓存失效链路或真实坐标点按 |
| [`test/router-session.test.ts`](../../test/router-session.test.ts)、[`test/spec-governance.test.ts`](../../test/spec-governance.test.ts) | 常驻会话与治理校验器的相应回归 | 与本文多端/工具契约无直接等价关系，不用于替代设备验收 |

- **历史证据（非本轮执行）。** 迁移前 `docs/ROADMAP.md` 记录 P12 双端与 `/Applications/PocketAgent.app` 冒烟、P13–P18 的浏览器/模拟器验收、P22 四视口 124 PASS/0 FAIL 与模拟器缩略图像素采样；这些数字、环境与日期只属于当时记录，汇总见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。本轮迁移实际运行了全量 `pnpm test`（含 `test/server.test.ts`、`test/client-p12.test.ts`、`test/agent.test.ts`、`test/life-work-p10.test.ts`、`test/tier1-p15-p17.test.ts`、`test/p22-upload-doc.test.ts` 等，总计数见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)）；没有运行真实浏览器、Android 模拟器或真机，本 SPEC 的浏览器/设备行为依据仍是 `src/`、`apps/`、`test/` 与历史证据。
- **明确未验收。** 真实浏览器下的 `375×812` 无横向溢出与交互、真实 macOS `osascript` 日历/提醒授权、Android 真机 Gradle 构建与系统分享、缓存失效全部分支、EXIF 5/7 镜像方向、Android DOM 几何/坐标点按、公网隧道下 SSE 与 `/sync` 的真实移动网络行为、真实 MCP 外部服务与真实知识库大规模检索；相关缺口见 [IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)、[IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md) 与 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。
- **改动契约。** 改变权限默认值/判定顺序、审批超时或票据语义、路径/知识库沙箱、请求体上限、SSE 与 `/sync` 之一被删除或降级、或客户端入口迁移时，须同步更新本 SPEC、相关 ADR 与真实环境验证；不要只改其中一端。
