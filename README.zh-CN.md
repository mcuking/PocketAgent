# PocketAgent

[English](README.md) | **简体中文**

基于 **Super-agent 模式**的个人助理 Agent：一个常驻的 **Router** 协调多个隔离的 **Worker**，以事件驱动分发、异步 ReAct Loop、长短期记忆分离，实现跨会话保持上下文、多任务并发推进且互不干扰。

## 设计动机

单会话 Agent 受制于三个瓶颈：

- **同步阻塞** —— 一次只处理一件事，慢工具会让整个会话卡住；
- **上下文混乱** —— 多任务堆在同一会话里互相污染；
- **离线即停** —— 会话结束、设备离线，状态就丢了。

Super-agent 的定义是：**打破 Agent 与单次手动会话的绑定，成为一个能跨会话保持上下文、同时推进多项复杂任务且互不干扰的连续实体**。PocketAgent 把这个定义落成可运行的最小闭环。

## 架构

```
            ┌─────────────────────────────────────────────┐
            │                 Router（常驻）                │
            │  统一承接 · 全局协调 · 分派任务 · 会话上限    │
            └───────────────┬─────────────────────────────┘
                            │ 事件总线（两级 Filter）
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
   ┌─────────┐        ┌─────────┐        ┌─────────┐
   │ Worker 1│        │ Worker 2│        │ Worker N│   （隔离、并发）
   └─────────┘        └─────────┘        └─────────┘
        │  异步工具（start / stop）
        ▼
   长期记忆 · 工作记忆 · Watchdog（监督）
```

### 按 Super-agent 拆解的五层

对应原文档「前端交互与控制 → 事件分发 → 路由调度与任务执行 → 长短期工作记忆 → 主动触发与运行环境」的拆解顺序：

1. **前端交互与控制** —— 一切入口收敛到 `Router.ingest()`，不绑定任何单次会话。
2. **事件分发** —— 进门先过 `src/intake.ts` 的准入闸：谁说的、有没有 @、是不是 bot、该会话是否已有在办的活，纯规则零成本判出 `explicit` / `inferred` / `none`，并留一份 `Mandate`（谁、凭什么、按哪条规则放行）。过了闸的事件再由 `EventBus` 两级 Filter（程序层快路径 + 语义层慢路径）路由到所属 Thread。
3. **路由调度与任务执行** —— `Router` 有两种形态。`llm`（默认）是一个常驻模型会话，读一批事件后自己决定：直接回答、派 `dispatch_worker`、还是给在跑的任务 `steer_task`；用户只听到它一个声音。`program` 则纯按 `threadId` 分派，用词表判拆分，不调模型。两者共用同一套 Worker 池；多个 `ReActWorker` 并发、互不干扰。同一会话严格串行（串行放在唯一执行入口上，不是某条路径各写一遍），不同会话并发到 Worker 数为止。
4. **长短期记忆** —— `LongTermMemory` 存跨会话稳定事实，按 项目 → 角色 → 全局 分三层（写只写最具体那层，读从近到远），换个项目自然看不到上一个项目的约定；`WorkingMemory` 存 thread 内临时状态，会话收敛即清理。
5. **主动触发与运行环境** —— `Watchdog` 监督任务进展：2 分钟没进展时先请一个独立模型会话判断「在推进 / 方向偏了 / 卡死」，偏了就注入一句具体纠正，真卡死才中止；10 分钟硬中止兜底，不交给模型。任务快照让崩溃后能接着干；定时器与文件监听可主动触发新事件。

## 五项产品特性如何体现

| 特性 | 实现 |
|---|---|
| **统一性** | 一个常驻 Router 承接所有入口（终端 / HTTP / webhook），无 per-session 绑定 |
| **连续性** | 长期记忆跨会话存续；会话内超长时自动压成摘要，不会聊着聊着失忆或爆窗口 |
| **机动性** | 异步工具（`start`/`stop`）解耦前台响应与后台执行；`serve` 模式让手机/脚本也能投任务 |
| **统筹性** | 多任务并行推进、互不干扰，活跃会话上限（默认 5，对应「人只能同时跟进 3~5 个会话」） |
| **主动性** | Watchdog 主动盯进度，定时器/回调可自动触发新事件；群聊/CI 事件先过准入闸，值得动手的才叫模型 |
| **可解释性** | 每个任务都带 `Mandate` 授权凭据（谁、凭什么是它、按哪条规则），`/intake` 能查每条事件被收下或挡下的原因 |

## 快速开始

### 1. 克隆仓库

```bash
git clone https://github.com/mcuking/PocketAgent.git
cd PocketAgent
```

### 2. 安装依赖

```bash
pnpm install
```

> 首次 install 若卡在 esbuild 的构建脚本，执行一次 `pnpm approve-builds esbuild`。仓库里的 `pnpm-workspace.yaml` 已记录允许项，通常不会遇到。

> 没装 pnpm：`npm i -g pnpm`（或用 `corepack enable pnpm`）。

### 3. 跑起来

**最简单：一条命令进入对话终端**

```bash
pnpm start
```

会先编译，然后进入一个常驻的交互界面：

```
  PocketAgent · Super-agent 个人助理
  模型：DeepSeek-V4-1-Flash @ http://127.0.0.1:61057/v1
  直接输入问题回车；/help 查看命令

default › 帮我总结一下今天要做的事
```

输入问题回车即可，回复会**流式逐字打印**。配了 `.env` 用真实 DeepSeek；没配则自动降级为模拟模型，界面照样可用。

**它真的能干活**：Agent 手上有读写文件、执行命令、记事的工具，每次有风险的操作都会先向你申请授权。

```
default › 在工作区建个 notes/todo.md，写三条今天的待办

需要授权 write_file
  写入文件 notes/todo.md（86 字符）
  [y] 本次允许   [a] 本会话总是允许   [n] 拒绝   [?] 查看参数
  > a

  ⎿ write_file 完成（1 行）
default › 已创建 notes/todo.md，三条待办分别是……
```

| 工具 | 作用 | 默认权限 |
|---|---|---|
| `read_file` | 读工作区文件 | allow |
| `list_dir` | 列目录 | allow |
| `memory_search` / `memory_upsert` / `memory_forget` | 混合检索、演进更新或擦除三层个人记忆（L1 画像 / L2 经历 / L3 人物与偏好） | allow |
| `schedule_create` / `schedule_list` / `schedule_cancel` | 创建/查看/取消持久化定时提醒（支持工作日、每周、每月、Cron，重启不丢） | allow |
| `todo_manage` / `goal_manage` / `quick_log` | 管理个人待办、长期目标与生活随手记（记账/运动健康/闪念汇总） | allow |
| `web_search` / `web_fetch` | 联网搜索与网页正文净化提取（内置本机/内网 SSRF 拦截） | allow |
| `vault_list` / `vault_search` / `vault_read` / `vault_write` | 跨已挂载的本地个人知识库检索与读写（`vault_write` 默认 `ask` 且受只读保护） | allow / ask |
| `load_skill` | 按需加载 `~/.pocketagent/skills/` 下的个人工作流模板 | allow |
| `mcp__<server>__<tool>` | 外部标准 MCP 服务工具（支持 `stdio` 与 `HTTP`） | ask（可配） |
| `update_memory` | 写入长期记忆（兼容旧接口） | allow |
| `write_file` | 写文件 | ask |
| `edit_file` | 精确替换 | ask |
| `run_shell` | 执行命令 | ask |
| `list_jobs` / `job_output` / `stop_job` | 管理后台作业（`run_shell` 起的是异步作业） | allow |

`run_shell` 是**后台作业**：调用立刻返回 `Started` 与 job id，命令在后台跑、输出持续累积。这期间模型还能继续读文件或先跟你说一句，命令结束会有「后台作业结果」消息回到会话，再用 `job_output` 取全文。跑太久或不想要了，`stop_job` 掐掉。

三道护栏：**路径沙箱**（文件与命令都锁在工作区内，`..` 和符号链接逃逸会被拒）、**命令黑名单**（`rm -rf`、`sudo`、`shutdown` 等直接拒绝，不进审批）、**审计日志**（每次调用落 `~/.pocketagent/audit.jsonl`）。权限策略在 `~/.pocketagent/config.json` 里改，`/perm` 可随时查看。

**输入体验**

| 操作 | 效果 |
|---|---|
| `↑` / `↓` | 翻历史，跨进程保留（存 `~/.pocketagent/history`） |
| 行尾 `\` | 续行，写多行内容时用 |
| `Ctrl+C` | 清空当前行；空行连按两次退出 |
| `Tab` | 命令与路径补全（由 readline 提供） |

**会话命令**

| 命令 | 说明 |
|---|---|
| `/new [名字]` | 新建会话并切换 |
| `/use <名字>` | 切换会话（带走该会话的历史上下文） |
| `/threads` | 列出当前会话及状态 |
| `/sessions` | 列出磁盘上的历史会话（重启后也能看到） |
| `/resume <名字>` | 恢复某个历史会话，接着上次聊 |
| `/planner [模式]` | 查看或切换任务拆分：`off` / `heuristic` / `llm`（仅 `program` 形态） |
| `/router [模式]` | 查看或切换分发形态：`llm`（常驻模型调度）/ `program`（程序分发） |
| `/models [refresh]` | 查看角色槽位与已注册模型（`refresh` 拉取远端模型列表） |
| `/model [参数]` | 查看或切换当前会话绑定模型 / 全局角色槽位 |
| `/usage` | 查看模型调用次数、Token 消耗与容灾统计 |
| `/persona` | 查看助理眼中的「你」（L1 核心画像与三层记忆统计） |
| `/memory [子命令]` | 管理个人记忆（`search` 检索 / `history` 看习惯演变 / `add` 手动添加 / `forget` 彻底擦除） |
| `/todos` / `/goals` / `/log` | 查看或管理个人待办、长期目标与随手记账/健康记录 |
| `/vaults` / `/mcp` | 查看已挂载的个人本地知识库、技能包与外部 MCP 服务 |
| `/perm` | 查看当前权限策略 |
| `/remind 10m 开会` | 定时提醒（`10m` / `2h` / `13:30` / `明天 9:00` / `每天 9:00`） |
| `/reminders` | 列出待触发的提醒（带序号） |
| `/unremind 2` | 按序号取消提醒 |
| `/watch <路径>` | 文件或目录变化时主动提示 |
| `/watches` / `/unwatch 1` | 查看 / 取消正在监听的路径 |
| `/help` | 帮助 |
| `/tasks` | 查看任务列表（含上次崩溃未跑完的） |
| `/retry 1` | 重跑中断的任务 |
| `/cancel [序号]` | 中止正在跑的任务 |
| `/steer <序号> <一句话>` | 立即纠正正在跑的任务，下一步就生效 |
| `/intake` | 查看最近的事件准入判定：哪条被收下、哪条被挡下、依据是什么 |
| `/drafts` | 查看「猜着先做一遍」的草稿（含状态与过期时间） |
| `/adopt <草稿id>` | 采用草稿：结果转正并接进会话 |
| `/drop <草稿id>` | 丢弃草稿（连带中止还在跑的那个任务） |
| `/exit` | 退出（会等未完成任务收尾） |

**崩了也不丢活**：正在跑的任务会不断写快照到 `~/.pocketagent/tasks.json`，进程被杀后重启会先说一声：

```
⚠ 上次有 1 个任务没跑完：
   1. [default] 统计 src 下 ts 文件数
  /retry <序号> 重跑，/tasks 查看全部
```

`/retry 1` 接着干，`/cancel` 随时中止。没重跑的中断项会一直留在快照里，不会因为退了一次就无声消失。

**聊久了不会失忆，也不会爆窗口**：上下文按体积（默认 24000 字符）判断，超了就请模型把早已聊完的那段压成摘要内联回来，最近的原文照旧保留：

```
notice 的早期对话共 68 条已压成摘要，上下文继续可用
```

压完的历史立刻落盘，重启不会重复摘一遍；摘要恒为一条（下次压缩时连同旧摘要一起重写），不会越滚越长。模型不可用时退化成保守截断，绝不让压缩把任务搞挂。

多会话是这套架构的核心：在一个会话里提问后立刻 `/new` 切走，原会话的 Worker 仍在后台推进，跑完会提示 `↩ [会话名] 已完成，/use <名> 查看`，互不干扰。

**一句话里有多件事**：`llm` 形态下由常驻会话自己决定——它会派两个 `dispatch_worker`（不同 `threadId`，并行）或派一个（有先后依赖）。`program` 形态用词表判：像「查一下明天天气，另外帮我写个周报模板」会拆成两个任务并发跑，结果按序号聚合回同一条回答：

```
default › 帮我看看 README.md 第一行是什么，另外看看 docs 目录下有哪些文件
⚡ 拆成 2 个任务并发执行（规则切分）
   1. 帮我看看 README.md 第一行是什么
   2. 看看 docs 目录下有哪些文件
```

而「统计 src 下有多少个 ts 文件，然后把结果整理成一段话」不会拆——后一句依赖前一句的结果，拆给两个 Worker 只会让后一个重做一遍。词表规则：含「然后 / 接着 / 先…再…」或后一句引用「结果 / 上述 / 刚才」时一律当单任务。`/planner llm` 会让模型参与判断（仍受同一套独立性检查约束），`off` 则完全不分拆。

**常驻会话怎么不越跑越慢**：Router 自己的历史只留主干（用户说了什么、它说了什么），工具往返全部丢弃；要找回某次派活的细节用 `read_task` 按 id 取。上一轮推理期间到达的事件会积压成一批，下一轮合并成一条消息注入——这就是批处理，`batch` 大小可在 `onTurn` 回调里看到。

**订阅直通不丢全局状态**：某会话已有任务在跑、用户又往同会话补话时，程序直接把事件投给订阅该 Thread 的 Worker（可多对多），不唤醒 Router——省一次模型调用。但事件同时进 Router 的观测环，下一轮它会看到「已投给 N 个 Worker」的概要，要原文用 `read_events`。只直通不告知，等于让总调度变成瞎子。

**Router 也能干小事**：`read_file` / `list_dir` / `run_shell` 挂在 Router 上，只用于「看一眼就够」的事（确认文件在不在、瞥一行版本号）；需要多步、要写文件、要试错的一律派 Worker——它被打断的代价比 Worker 高。

**主动性**：`/remind 15s 起来喝口水` 之后可以直接去干别的，到点它会自己出声，不需要你再问：

```
default › /remind 15s 起来喝口水
  ⏰ 已排定 11:41（15 秒后）：起来喝口水
default › ⏰ [default] 提醒：起来喝口水
```

`/remind 每天 9:00 看板` 是重复提醒，触发后自动排下一天，不用每天重新交代。

另一条主动通道是 `/watch src/cli.ts`：文件被改动会主动出声，适合「等构建产物出来」「等别人改完这个文件」类场景，`/watches` 可查列表。

后台还有一个 Watchdog 每 5 秒巡检一次。任务超过 2 分钟没有进展时，它不会急着报警，而是先让一个独立会话去核实：看任务做了什么、产物在不在、是不是在等一个真跑很久的命令。在推进就不打扰你；方向偏了就注入一句具体纠正（「改用 pnpm 而不是 npm」），下一步就生效；真的卡死才中止。10 分钟硬中止是兜底，不交给模型判断。你觉得它跑偏了也可以自己来：`/steer 1 改用 pnpm` 立刻把这句话送到它下一步的决策里，不用先取消再重说一遍。

**其他命令**

```bash
pnpm typecheck        # 类型检查
pnpm test             # 204 个单测（事件/记忆/Router/工具/权限/沙箱/定时/规划/会话/监听/恢复/压缩/HTTP/调度会话/全双工与作业/准入闸与授权/模型化巡检）
pnpm build            # 只编译到 dist/
pnpm demo             # 无人交互的 mock 闭环（不读 .env，不花钱）
```

`node dist/demo.js` 的期望输出：

```
task1: done => mock-task 已完成（模拟结果）
task2: done => mock-task 已完成（模拟结果）
活跃任务数: 2
```

> 这就是「最小可跑闭环」：Router → 分派 → 两个 Worker 并发 → 结果回填。无需任何 API key。

### 环境要求

- Node.js >= 20（实测 v22.19.0 通过）
- pnpm 12

> demo 用 mock LLM，无需 API key 即可跑通最小闭环。

## 换个入口：`pocketagent serve`

终端只是其中一个入口。同一套 Router/Worker/记忆/权限也能被 HTTP 驱动，不必为每个客户端重写 Agent 逻辑：

```bash
POCKETAGENT_TOKEN=换个口令 pnpm exec pocketagent serve --port 4318
```

```bash
# 投递一句话，立即返回 taskId，不等它跑完
curl -X POST localhost:4318/ingest \
  -H "Authorization: Bearer 换个口令" -H "content-type: application/json" \
  -d '{"text":"统计 src 下 ts 文件数","thread":"work"}'
# → 202 {"ok":true,"threadId":"work","plan":{...},"tasks":[{...}]}

# 订阅任务状态（SSE，一条 data: 一帧）
curl -N "localhost:4318/events?token=换个口令"

# 外部事件直接落进某个会话（IM / CI / 脚本）
curl -X POST localhost:4318/webhook/ci -d "构建失败了，帮我看看"
```

| 接口 | 用途 |
| --- | --- |
| `POST /ingest` | 投递任务；可用 `thread` / `threadId` / `channel` 指定会话 |
| `POST /webhook/:thread` | 外部事件入口，纯文本或 JSON 都收（认 `text`/`message`/`body`/`title`，也认 `{issue:{title,body}}` 这类嵌套） |
| `POST /retry` | `{"index":1}` 重跑上次没跑完的任务（无人值守下的 `/retry`） |
| `GET /events` | SSE 任务状态流，带 15s 心跳 |
| `GET /tasks` | 任务列表 + 上次中断待恢复的 |
| `GET /models` | 模型槽位与提供商目录（`?refresh=1` 动态拉取远端模型列表） |
| `POST /model` | 切换角色槽位（`{role, model}`）或会话固定模型（`{thread, model}`） |
| `GET /usage` | 累计调用次数、Token 消耗与主备容灾统计 |
| `GET /persona` | 查看 L1 核心画像与三层记忆统计 |
| `GET /memories` | 查看或混合检索个人记忆（`?q=关键词&layer=...` 或 `?history=key`） |
| `POST /memories` / `DELETE /memories/:id` | 新增/演进或彻底擦除个人记忆 |
| `GET /todos` / `/goals` / `/logs` / `/schedules` | 个人待办、长期目标、随手记与持久化提醒 CRUD |
| `GET /briefing` / `GET,POST /proactive` | 生成早间简报/晚间复盘、配置免打扰时段 |
| `GET /approvals` / `POST /approvals/:id` | 远程查看与批准/拒绝挂起的敏感工具调用 |
| `GET /sessions` / `GET /sessions/:thread` | 跨端同步多会话列表与完整消息历史 |
| `GET /health` | 探活，不受口令限制 |

两处刻意的取舍：

- **远程交互审批与超时兜底**：`serve` 模式下触发 `ask` 级工具会挂起并通过 SSE 向在线的桌面端/手机端推送授权卡片（5 分钟未响应自动拒绝）；若为纯无人值守脚本可传 `--deny-ask` 立即拒绝。
- **只做 SSE 不做 WebSocket**：这里只有服务端单向推送状态的需求，SSE 是 Node 内置能力；真需要双向再加，不为了「看起来完整」手写握手与分帧。

## macOS 原生桌面端与 Android 移动端

### 1. macOS 桌面端（`apps/macos`）

基于原生 Swift（AppKit + WKWebView + Carbon 热键 + 系统通知）打包，无 Electron 臃肿体积，一键构建并安装到 `/Applications/PocketAgent.app`：

```bash
pnpm app:mac:install
```

- **全局呼出**：任意界面按 `⌥ + Space`（Option + Space）呼出或收起主窗口；
- **菜单栏常驻**：点左上角关闭（或 `⌘W`）隐藏到顶部菜单栏，后台并发任务、早晚简报与定时提醒继续运行；
- **多模态截图与原生联动**：输入框支持直接 `⌘V` 粘贴剪贴板截图，内置 `macos_calendar` 与 `macos_reminders` 可读写系统日历与提醒事项。

### 2. Android 移动端（`apps/android`）

使用 Android Studio 打开 `apps/android` 构建安装到手机，电脑端运行 `POCKETAGENT_TOKEN=口令 pnpm serve -- --host 0.0.0.0` 后，在局域网或 Tailscale 下填入地址即可共享同一套常驻助理内核、随时拍照上传识图并远程点击审批卡片。

## 接入多大模型与分层路由

`src/llm.ts` 与 `src/models.ts` 原生适配三大协议（零第三方 SDK）：
- `openai-completions`（`/chat/completions`：DeepSeek、OpenAI、OpenRouter、Qwen、Ollama 等）
- `openai-responses`（`/responses`：OpenAI Responses API 及聚合网关）
- `anthropic-messages`（`/messages`：Anthropic Claude 原生接口）

### 方式一：最简环境变量（单模型快速起步）

配置三个环境变量（见 `.env.example`）：

```bash
DEEPSEEK_API_KEY=sk-xxxx          # 或任意 OpenAI 兼容网关的 token
DEEPSEEK_BASE_URL=https://api.deepseek.com/v1
DEEPSEEK_MODEL=deepseek-chat
```

**`pnpm demo:real` 会自动加载项目根目录的 `.env`**（`node --env-file-if-exists=.env`），所以把上面三行写进 `.env` 后直接跑即可，不必每次 `export`。`.env` 已在 `.gitignore` 中，不会进版本库。

若使用 ClawHive 内置的本地模型代理（`http://127.0.0.1:61057/v1`，模型如 `DeepSeek-V4-1-Flash`），可一键生成 `.env`：

```bash
bash scripts/sync-proxy-env.sh   # 需在 ClawHive 环境中执行，读 CLAWHIVE_APP_PROXY_TOKEN
```

> 本地代理只在 ClawHive 应用运行期间可用；若应用重启后 token 失效，重跑一次上面的脚本即可。

然后跑真实闭环（两个会话并发、各自独立产出）：

```bash
pnpm build && pnpm demo:real
```

### 方式二：在 `~/.pocketagent/config.json` 配置多提供商与角色分层（推荐）

更换厂商或网关只需修改配置文件，业务代码零改动；支持主备模型数组自动容灾（429/5xx/超时无感切换）：

```json
{
  "models": {
    "defaultProvider": "deepseek",
    "providers": {
      "deepseek": {
        "protocol": "openai-completions",
        "baseUrl": "https://api.deepseek.com/v1",
        "apiKeyEnv": "DEEPSEEK_API_KEY"
      },
      "claude": {
        "protocol": "anthropic-messages",
        "baseUrl": "https://api.anthropic.com/v1",
        "apiKeyEnv": "ANTHROPIC_API_KEY"
      },
      "ollama": {
        "protocol": "openai-completions",
        "baseUrl": "http://127.0.0.1:11434/v1"
      }
    },
    "roles": {
      "fast": ["deepseek/deepseek-chat", "ollama/qwen2.5:7b"],
      "smart": ["claude/claude-sonnet-4-5", "deepseek/deepseek-chat"],
      "reasoning": ["deepseek/deepseek-reasoner", "claude/claude-sonnet-4-5"],
      "local": "ollama/qwen2.5:7b"
    }
  }
}
```

终端内可随时使用 `/models [refresh]` 查看目录、`/model` 热切换会话或槽位模型、`/usage` 查看 Token 统计。

代码里也可以直接构造：

```ts
import { Router, DeepSeekLLM, ReActWorker, InMemoryLongTerm, InMemoryWorking } from "pocketagent";

const llm = new DeepSeekLLM({
  apiKey: process.env.DEEPSEEK_API_KEY!, // 或 baseUrl 指向自建网关
  model: "deepseek-chat",
});

const router = new Router({
  llm,
  longTerm: new InMemoryLongTerm(),
  working: new InMemoryWorking(),
  workers: [new ReActWorker("w1"), new ReActWorker("w2")],
});

const task = await router.ask("整理今天的待办", "thread_1");
console.log(router.getTask(task.id));
```

## 目录结构

```
src/
  types.ts      # 共同类型语言（事件/任务/工具/授权凭据）
  intake.ts     # 准入闸：判强度、按 triggerId 去重、判定台账
  events.ts     # EventBus + 两级 Filter
  config.ts     # 配置、状态目录、路径沙箱
  permissions.ts# 权限三态 + 命令黑名单 + 审计
  router.ts     # 常驻路由中枢（并发调度 + 会话聚合）
  router-session.ts # 常驻模型调度会话（判意图 / 判归属 / 批处理 / 只留主干）
  planner.ts    # 任务拆分（启发式 + 可选模型规划，program 形态用）
  sessions.ts   # 会话落盘（~/.pocketagent/sessions/）
  context.ts    # 上下文压缩（超预算压成摘要内联，幂等）
  scheduler.ts  # 定时触发（主动性：一次性 + 每天重复）
  tasks.ts      # 任务快照（崩溃后标 interrupted，可重跑）
  watcher.ts    # 文件变化监听（主动性：等某件事发生）
  worker.ts     # 隔离 ReActWorker
  agent.ts      # ReAct 执行循环（工具调用与审批）
  memory.ts     # 长短期记忆（含文件持久化）
  llm.ts        # DeepSeek（OpenAI 兼容，支持 tool_calls 流式）
  tools.ts      # 工具注册表：文件/目录/命令/记忆
  watchdog.ts   # 监督循环
  watchdog-judge.ts # 监督判官（continue / steer / abort）
  trace.ts      # 任务进展留痕（区分「在动」与「在推进」）
  guidance.ts   # 中途纠偏（下一步生效的注入队列）
  jobs.ts       # 后台作业（run_shell 的异步底座）
  inbox.ts      # 消息账本（消息 id / 引用 / 断链显式说 gap）
  stage.ts      # 阶段视图（说清「卡在等谁」，不只报状态）
  speculative.ts# 草稿区（猜着做的活：采用才转正，没采用等于没发生）
  state.ts      # 状态后端（file / http / memory，为计算与状态分离留缝）
  server.ts     # HTTP 入口（POST /ingest、SSE /events、webhook）
  serve.ts      # `pocketagent serve`：无人值守模式
  cli.ts        # 交互式对话终端（pnpm start 入口）
  demo.ts       # 最小闭环演示（mock LLM）
  demo-real.ts  # 真实 DeepSeek 闭环演示
docs/
  ROADMAP.md    # 功能开发计划（P0~P7）
  IMPLEMENTATION.md # 实现原理（按章讲「为什么这么写」）
  ALIGNMENT.md      # 与两篇公开 Super-agent 文章的逐条对照（含未做项）
  BATCH.md          # 批处理实测数据（scripts/batch-probe.mjs 可复算）
test/
  core.test.ts  # 6 例：两级过滤 / 记忆 / Router+Worker 闭环
  intake.test.ts # 34 例：准入强度 / 幂等去重 / observe 只记不派 / 授权凭据 / 策略版本 / 续接边界 / 规则自检
  agent.test.ts # 15 例：路径沙箱 / 权限三态 / ReAct 工具循环
  scheduler.test.ts # 12 例：时间解析 / 定时触发 / 每日重复 / 取消
  planner.test.ts   # 17 例：任务拆分 / 并发与串行 / 会话落盘
  watcher.test.ts   # 4 例：文件监听 / 去抖 / 取消
  tasks.test.ts     # 11 例：任务快照 / 中断恢复 / 中止 / 收尾期作业 / Watchdog 硬超时
  duplex.test.ts    # 15 例（含 1 例需真实模型时跳过）：后台作业 / 前台不阻塞 / 订阅直通 / Router 动手能力 / 作业结果补投
  watchdog.test.ts  # 17 例：判官输出解析 / 进展留痕 / 立即注入 / 硬阈值兜底
  jobs.test.ts      # 4 例：等结果只等自己的作业 / 超时不牵连别人
  server.test.ts    # 11 例：HTTP 投递 / webhook / 口令 / 重跑 / SSE
  context.test.ts   # 12 例：体积估算 / 摘要幂等 / 失败退化 / Router 接入
  stage.test.ts     # 7 例：阶段判定 / 收尾期不让报「已完成」
  inbox.test.ts     # 7 例：消息账本 / 引用追溯 / 被挤出的显式 gap
  speculative.test.ts # 7 例：草稿转正 / 丢弃连带中止 / 超时过期
  memory-scope.test.ts # 5 例：项目>角色>全局 / 写只写最具体那层
  state.test.ts     # 6 例：状态后端 / key 不越界 / 远端快照恢复
  serial.test.ts    # 3 例：同会话零重叠 / 跨会话并发到 Worker 数 / 不双开
  router-session.test.ts # 12 例：常驻会话 / 策略段 / 现场信息 / 工具边界
  compact-live.test.ts  # 1 例真实模型压缩验收（无 key 时跳过）
```

## 技术栈

- TypeScript + Node.js（ESM，NodeNext）
- pnpm 12（`packageManager` 字段已锁定）
- DeepSeek API（OpenAI 兼容协议）
- vitest 单测

## 实现原理

每一项机制为什么这么写——Router 为什么「同会话串行、跨会话并行」、上下文为什么按体积而不是按条数压缩、`/retry` 为什么必须和 `/ingest` 分开——都在 [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) 里按章节讲清楚，正文直接引用文件名与函数名，可对着源码读。与两篇公开文章（DeepSeek Harness 的《Super-agent 设计探索》、腾讯技术工程的《Super Agent 到底「超级」在哪》）的逐条对照、以及我们没照做/还没做的地方，在 [docs/ALIGNMENT.md](docs/ALIGNMENT.md)。

## 设计说明

- **Worker 隔离**：每个 Worker 串行跑一条 ReAct Loop，多个 Worker 并发，天然隔离上下文、互不干扰。
- **同一会话串行、不同会话并行**：Router 只把任务发给空闲 Worker；同一 thread 里前一个任务没结束就不发下一个，否则两个任务会同时读写同一份历史，上下文互相污染。
- **拆任务先证独立性**：并行只在「确实互不相干」时才发生，顺序句和引用前文结果的句子一律不拆。宁可少拆，不可白干。
- **异步工具**：慢任务不阻塞前台，`start()` 受理后立即返回，`stop()` 时回填最终结果——这是「机动性」的关键。
- **存算分离**：Agent Loop 常驻，执行环境可留在原处（端侧 daemon 为后续扩展项，首版做云端最小闭环）。
