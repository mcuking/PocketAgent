# PocketAgent

**简体中文** | [English](README.en.md) · [🌐 产品网站](https://mcuking.github.io/PocketAgent/) · [📦 下载桌面端与手机端安装包 (GitHub Releases)](https://github.com/mcuking/PocketAgent/releases)

基于 **Super-agent 模式**打造的**懂你的全场景随身个人助理**：由一个常驻的 **Router** 协调多个并发隔离的 **Worker**，内置**多大模型分层路由中枢**、**三层 SQLite 个人记忆与习惯演化引擎**、**生活与工作全能工具箱（持久化日程、待办目标、随手记、本地多知识库、联网检索、标准 MCP）** 与 **早晚主动管家**，并提供原生 **macOS 桌面端（`PocketAgent.app`）** 与 **Android 移动端（`PocketAgent.apk`）**。

---

## 为什么做 PocketAgent？

传统单会话聊天 Agent 受制于四个瓶颈：
- **同步阻塞** —— 一次只能干一件事，跑一条慢命令或查多份资料就会把整个对话框卡死；
- **上下文污染** —— 工作与生活多件事堆在同一个会话里互相干扰；
- **被动失忆** —— 重启或超长截断后就忘了你的沟通风格、日常习惯与身边同事背景；
- **困在终端** —— 出门在外无法在手机上查看任务进度、拍照提问或远程点击授权审批。

PocketAgent 把 **Super-agent 内核（P0–P7）** 与 **懂我的全场景个人助理（P8–P12）** 落成一套零臃肿依赖（运行时仅依赖 `zod` + Node.js 22 内置能力）的完整系统。

---

## 产品截图

| Web 对话首页 | 对话：日程与提醒 | 「懂我的画像」记忆库 |
| :---: | :---: | :---: |
| ![Web 对话首页](docs/assets/screenshots/01-chat-home.png) | ![对话：创建日程与出发提醒](docs/assets/screenshots/02-conversation.png) | ![三层个人记忆与演化/遗忘](docs/assets/screenshots/03-persona.png) |

| 移动端对话（窄屏自适应） | iOS 模拟器实机运行 | 模型与连接设置 |
| :---: | :---: | :---: |
| ![移动端对话](docs/assets/screenshots/05-mobile-chat.png) | ![iOS 模拟器实机运行](docs/assets/screenshots/06-ios-chat.png) | ![模型与连接设置](docs/assets/screenshots/04-settings.png) |

---

## 系统架构全景（Detailed Architecture）

PocketAgent 采用 **「多端薄壳 + 常驻双层并发调度内核 + 分层多模型中枢 + SQLite 三层个人记忆 + 主动式管家」** 的七层解耦架构。

### Always-on 架构总览（当前实现 · 五原语视角）

![PocketAgent Always-on 架构总览](spec/architecture/pocketagent-always-on.png)

> 按 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) 的 **Event Inbox / Timers / Memory / Permissions / Outbox** 五原语视角，依据当前源码实现绘制：Run 由事件与定时唤醒，先落盘再执行；记忆跨 Run 注入；工具调用统一过权限闸门；主动外推经持久发件箱投递。**deferred 检查点恢复** 与 **Run Memory 文件层** 均已落地：`serve` 下 `ask` 级工具挂起为持久票据并保存 ReAct 检查点，结束本轮 Run、释放 Worker，审批结果作为事件回到持久 Inbox 后确定性恢复同一任务/会话；跨 Run 记忆以 `run-memory/` 下的 `instructions.md`、`reported.md`、`progress/<thread>.md` 与 `index.md` 每轮注入并自动记录。边界（至少一次而非恰好一次、无跨进程锁、`JobManager` 不跨重启、真实环境未验收等）见 [ADR-0008](spec/decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)、[ADR-0009](spec/decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)、[ADR-0010](spec/decisions/ADR-0010-run-memory-markdown-file-layer.md)、[SPEC-0001](spec/specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 与[架构蓝图](spec/architecture/overview.md)。可编辑矢量源：[SVG](spec/architecture/pocketagent-always-on.svg)。

以下三张详细架构图分别从 **静态模块拓扑**、**动态全双工执行时序** 与 **记忆演化及持久化存储** 三个维度完整呈现当前代码实现。

### 1. 七层全模块静态拓扑与数据流架构图

```mermaid
flowchart TB
    %% ==================== 1. 多端接入与跨网穿透层 ====================
    subgraph L1_Clients ["1. 多端交互与跨网穿透层 (Omnichannel & Edge Tunnel)"]
        direction LR
        CLI["交互式终端 CLI<br/>src/cli.ts<br/>REPL · 续行 · 终端内联审批"]
        MacApp["macOS 原生桌面端<br/>apps/macos/Sources/main.swift<br/>Swift AppKit · WKWebView<br/>菜单栏常驻 · ⌥Space 全局热键<br/>系统通知 · 守护进程托管"]
        AndroidApp["Android 原生移动端<br/>apps/android/.../MainActivity.java<br/>原生全屏连接页 · 剪贴板智能配网<br/>相机/相册识图上传 · 原生通知通道"]
        ExtHook["外部事件源<br/>Webhook / CI / 脚本回调"]
        Tunnel["Cloudflare 反向安全隧道<br/>src/tunnel.ts (QuickTunnelManager)<br/>出站 QUIC/HTTP2 穿透 NAT 与公司隔离<br/>tunnel.json 跨重启持久化复用"]
        Server["HTTP / SSE / Sync 统一网关<br/>src/server.ts · src/serve.ts · apps/web/src/legacy<br/>Bearer 口令鉴权 · 2KB 垫片无缓冲 SSE<br/>GET /sync 聚合状态同步 · 共享前端界面"]
    end

    %% ==================== 2. 准入闸、账本与事件总线层 ====================
    subgraph L2_Intake ["2. 准入授权闸、引用账本与两级事件分发层 (Intake & EventBus)"]
        direction LR
        Inbox["有界消息引用账本<br/>src/inbox.ts<br/>triggerId 幂等键 · replyTo 引用链追溯<br/>被挤出消息显式报 gap 断链"]
        IntakeGate["程序层零成本准入闸<br/>src/intake.ts<br/>explicit / inferred / none 三档强度<br/>off/observe/auto 策略 · Mandate 凭据快照<br/>policyVersion 指纹与续做复核"]
        EventBus["两级过滤事件总线<br/>src/events.ts<br/>Fast Path: 活跃会话订阅直通 Worker<br/>Slow Path: 无订阅事件唤醒 Router<br/>ObservedEvent 观测环防总调度失明"]
        Speculative["投机执行草稿箱<br/>src/speculative.ts (DraftStore)<br/>仅对 readOnly 规则后台预跑<br/>adopt_draft 转正 / drop_draft 连带中止"]
    end

    %% ==================== 3. 常驻协调与上下文调度层 ====================
    subgraph L3_Router ["3. 常驻 Router 协调中枢层 (Persistent Coordinator)"]
        direction LR
        RouterCore["Router 调度内核<br/>src/router.ts<br/>同会话 Promise 链严格串行<br/>跨会话并发隔离 (上限默认 5)<br/>originThreadId 子任务结果回流<br/>orphanJobs 孤儿后台作业接管"]
        RouterSession["常驻 LLM 调度会话<br/>src/router-session.ts<br/>积压事件自动合并批处理 renderBatch<br/>注入时间/信道现场提醒 renderReminder<br/>trunkOnly 落盘只留对话主干"]
        Planner["两级任务拆分器 (program 模式)<br/>src/planner.ts<br/>启发式并列切分 + LLM 兜底<br/>顺序词与指代依赖硬拦截防盲拆"]
        Compactor["按体积上下文压缩器<br/>src/context.ts (Inline & Spill)<br/>超 24k 字符压成 ≤300 字幂等内联摘要<br/>保留最近 12 条原文 · 失败退化安全截断"]
    end

    %% ==================== 4. 隔离执行、全双工异步与模型化监督层 ====================
    subgraph L4_Workers ["4. 隔离 Worker 池、全双工异步作业与模型化监督层 (Execution & Supervision)"]
        direction LR
        WorkerPool["并发隔离执行池<br/>src/worker.ts · src/agent.ts<br/>ReActWorker w1..wN 独立上下文<br/>步数闸门 · 重复失败调用满 3 次硬拦截<br/>流式文本与思考流增量透传"]
        JobMgr["全双工后台作业底座<br/>src/jobs.ts (JobManager)<br/>run_shell 秒回 Started + job_id<br/>按归属谓词 waitNext 非轮询等待<br/>reapBackground 30 分钟收尾兜底"]
        TraceStage["留痕、纠偏与阶段推导<br/>src/trace.ts · guidance.ts · stage.ts<br/>区分真进展与原地死循环<br/>guideTask 抢在下一步决策前注入纠偏<br/>实时推导 waitingFor 阶段视图"]
        Watchdog["独立模型判官监督器<br/>src/watchdog.ts · watchdog-judge.ts<br/>每 5s 巡检 · 2m 无实质进展唤醒判官会话<br/>裁决 continue / steer / abort<br/>10m 硬超时强制兜底"]
    end

    %% ==================== 5. 主动式管家与触发引擎层 ====================
    subgraph L5_Proactive ["5. 主动式个人管家与环境触发层 (Proactive Butler & Triggers)"]
        direction LR
        Butler["主动式管家引擎<br/>src/proactive.ts (ProactiveButler)<br/>08:30 早间简报 · 21:30 晚间复盘<br/>长期目标按 checkEveryDays 自动心跳巡检"]
        AttnGate["注意力保护闸门<br/>src/proactive.ts (AttentionGate)<br/>23:00-08:00 跨零点免打扰静默入盒<br/>隔夜积压合并入早报 · 同源 5m 冷却限频"]
        SchedWatch["持久化定时器与文件监听<br/>src/scheduler.ts · src/watcher.ts<br/>支持工作日/每周/每月/5 段 Cron<br/>20 天分段延时防 32 位溢出 · 离线错过补报<br/>fs.watch 400ms 去抖文件变更触发"]
    end

    %% ==================== 6. 安全护栏、远程审批与全场景工具层 ====================
    subgraph L6_Tools ["6. 三态权限护栏、远程审批中心与生活/工作工具生态层 (Guardrails & Tooling)"]
        direction LR
        PermMgr["安全沙箱与权限护栏<br/>src/permissions.ts · src/config.ts<br/>realpath 路径与符号链接防逃逸沙箱<br/>rm -rf / sudo 等高危命令黑名单直拒<br/>allow / ask / deny 三态与会话放行"]
        ApprovalBroker["异步远程授权中心<br/>src/approvals.ts (ApprovalBroker)<br/>非终端挂起 ask 级敏感操作生成票据<br/>推送双端授权卡片 · 5m 超时自动拒绝"]
        PersonalTools["个人生活与工作工具集<br/>src/personal-tools.ts · todos.ts<br/>日程排程 · GTD 待办 · 长期目标 · 随手记账<br/>src/macos-tools.ts 系统日历与提醒 JXA 桥接"]
        KnowledgeWeb["多知识库、联网与 MCP 生态<br/>src/vaults.ts (只读/读写多目录白名单挂载)<br/>src/web-tools.ts (SSRF 拦截 + HTML 净化提取)<br/>src/skills.ts (按需加载个人 SOP 技能包)<br/>src/mcp.ts (零依赖 stdio + HTTP MCP 客户端)"]
    end

    %% ==================== 7. 多模型中枢与三层记忆存储层 ====================
    subgraph L7_Infra ["7. 多提供商大模型中枢与本地持久化状态底座 (ModelHub & Storage)"]
        direction LR
        ModelHub["多协议分层模型中枢<br/>src/models.ts · src/llm.ts<br/>原生适配 OpenAI / Responses / Anthropic<br/>支持图片多模态与 reasoning 思考流<br/>fast / smart / reasoning / vision / local 五档<br/>主备模型链自动容灾降级 + Token 账单"]
        MemEngine["三层个人记忆与无感提炼引擎<br/>src/memory-store.ts · memory-extractor.ts<br/>内置 node:sqlite (WAL 并发安全)<br/>L1 核心画像 + L2 情景时间轴 + L3 人物偏好<br/>中英双字 FTS5 + 128 维局部向量混合检索<br/>superseded_by 演化链 · 对话/纠偏自动提炼"]
        StateDisk["本地状态目录 ~/.pocketagent/ 与远端后端<br/>src/state.ts · tasks.ts · sessions.ts<br/>memory.db · todos.db · schedules.json<br/>tasks.json 崩溃恢复快照 · sessions/*.json<br/>audit.jsonl 审计日志 · config.json"]
    end

    %% ==================== 核心连接关系 ====================
    AndroidApp ==>|"5G / 隔离 Wi-Fi HTTPS"| Tunnel
    Tunnel ==>|"127.0.0.1:4318"| Server
    MacApp ==>|"本地守护 / WKWebView"| Server
    ExtHook -->|"POST /webhook/:thread"| Server
    CLI ==>|"直连内核"| RouterCore
    Server ==>|"POST /ingest · GET /sync · SSE"| RouterCore

    RouterCore --> Inbox
    RouterCore --> IntakeGate
    IntakeGate -->|"放行并签发 Mandate"| EventBus
    IntakeGate -.->|"readOnly 候选预跑"| Speculative
    EventBus ==>|"Fast Path 直投在跑会话"| WorkerPool
    EventBus ==>|"Slow Path 入队批处理"| RouterSession

    RouterSession <-->|"一句话小事直调本地工具"| PersonalTools
    RouterSession ==>|"dispatch_worker (带 modelTier & originThreadId)"| RouterCore
    RouterCore -->|"program 模式"| Planner
    RouterCore --> Compactor
    RouterCore ==>|"同会话串行 · 跨会话并行"| WorkerPool

    WorkerPool --> PermMgr
    PermMgr <-->|"ask 挂起等待远端决策"| ApprovalBroker
    ApprovalBroker -.->|"SSE / /sync 推送授权卡片"| Server
    PermMgr ==>|"放行执行"| PersonalTools
    PermMgr ==>|"放行执行"| KnowledgeWeb
    WorkerPool <-->|"异步命令 start / waitNext"| JobMgr
    WorkerPool --> TraceStage
    Watchdog -.->|"巡检留痕 · 注入 steer 或 abort"| WorkerPool
    Watchdog -.->|"独立判官会话"| ModelHub

    SchedWatch -->|"timer / watch 事件"| AttnGate
    Butler -->|"早晚简报 · 目标心跳"| AttnGate
    AttnGate -->|"非免打扰时段放行"| RouterCore

    RouterSession ==>|"fast 槽位"| ModelHub
    Compactor -->|"fast 槽位"| ModelHub
    WorkerPool ==>|"按档位解析 smart / reasoning / vision"| ModelHub

    RouterCore <-->|"动态注入画像与召回记忆"| MemEngine
    RouterCore -.->|"对话完成 / steer 异步提炼"| MemEngine
    MemEngine <--> StateDisk
    PersonalTools <--> StateDisk
    RouterCore <-->|"任务快照与会话落盘"| StateDisk
    PermMgr -->|"写入审计记录"| StateDisk
```

---

### 2. 核心全双工执行、远程审批与无感记忆沉淀时序图

下面这张时序图展示一条典型复杂请求（例如你在手机端发出需要写文件或跑耗时命令的任务）在系统内部的**真实全链路生命周期**：

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户 (Android / macOS)
    participant Edge as 服务端与穿透隧道 (server / tunnel)
    participant Gate as 准入闸与账本 (intake / inbox)
    participant RSession as 常驻 RouterSession (fast 模型)
    participant RCore as Router 调度内核 (router.ts)
    participant Worker as 隔离 ReActWorker (smart / reasoning)
    participant Guard as 权限与作业底座 (ApprovalBroker / Jobs)
    participant Dog as 模型判官 Watchdog (watchdog-judge)
    participant Mem as 三层记忆与提炼器 (memory-store / extractor)

    User->>Edge: POST /ingest (文本或截图 Base64, Bearer Token)
    Edge->>RCore: router.post(AgentEvent)
    Edge-->>User: 立即返回 202 Accepted (前台零阻塞, 标记 busy=true)

    RCore->>Gate: 记入 Inbox 账本 + gate() 校验权限与 triggerId 幂等
    Gate-->>RCore: 签发 Mandate 授权凭据快照
    RCore->>Mem: buildContextNotes(query) 读取 L1 核心画像 + 混合检索 L2/L3
    Mem-->>RSession: 注入精炼个人背景与技能目录

    RSession->>RSession: 合并积压事件 (renderBatch) + 调 fast 模型判断意图
    RSession-->>User: 先回一句安抚 ("好，我去处理，结果出来告诉你")
    RSession->>RCore: dispatch_worker(goal, threadId="th_1", modelTier="reasoning", originThreadId="default")

    RCore->>Worker: 分配空闲 Worker (同会话串行锁 · 跨会话并发)
    loop 异步全双工 ReAct 循环 (agent.ts)
        Worker->>Worker: 调 reasoning 模型决策下一步工具
        alt 触发 ask 级敏感工具 (如 write_file / vault_write / MCP)
            Worker->>Guard: permissions.check() 请求授权
            Guard-->>User: 挂起 Worker，经 SSE 与 GET /sync 推送「远程审批卡片」
            User->>Edge: POST /approvals/:id (点击「本次允许」)
            Edge->>Guard: approvals.decide("allow") 唤醒挂起 Promise
            Guard-->>Worker: 放行并写入 audit.jsonl 审计日志
        else 触发耗时命令 (run_shell)
            Worker->>Guard: jobs.start() 启动后台子进程
            Guard-->>Worker: 立即返回 Started + job_id (不卡死事件循环)
            Worker->>Guard: waitNext(predicate) 仅监听归属自身的作业完成事件
        end

        par 独立外部监督闭环
            Dog->>RCore: 每 5s 检查 lastProgressAt (区分真进展与死循环重试)
            opt 超过 2 分钟无实质进展
                Dog->>Dog: 独立模型会话核实留痕，裁决 continue / steer / abort
                Dog->>Worker: 若跑偏则通过 GuidanceQueue 抢在下一步前注入 steer 纠偏
            end
        end
    end

    Worker-->>RCore: 任务完成 (status="done")，释放 Worker
    RCore->>RSession: 投递 callback 事件 (沿 originThreadId 指回用户原会话 "default")
    RSession->>RSession: 提炼关键结论与数字生成最终答复
    RSession-->>User: 交付最终结果并立即将原会话 busy 归零 (Loading 消失)

    par 后台无感记忆闭环 (零前台延迟)
        RCore-->>Mem: scheduleExchange() 异步调 fast 模型扫描本轮对话
        Mem->>Mem: 提取新偏好/人物关系写入 memory.db；若习惯改变则置旧记录 superseded_by=newId
    end
```

---

### 3. 「懂我」的三层个人记忆演化与 `~/.pocketagent` 存储拓扑图

所有个人状态均与代码工作区物理隔离，统一持久化在 `~/.pocketagent/` 下（换项目不丢记忆，备份只需拷走一个文件夹）：

```mermaid
flowchart LR
    subgraph Inputs ["记忆输入源 (三路汇入)"]
        ChatTurn["日常自然对话<br/>(无需手敲“请记住”)"]
        SteerAct["中途打断纠偏 (/steer)<br/>自动区分临时修改与长期习惯"]
        ExplicitTool["显式工具与命令写入<br/>memory_upsert / /memory add"]
    end

    subgraph Extractor ["后台无感提炼层 (src/memory-extractor.ts)"]
        FastFilter["程序层噪音快筛<br/>过滤纯寒暄与短口令"]
        FastLLM["fast 轻量模型提炼<br/>附带已有相近 key 列表对齐"]
    end

    subgraph SQLiteMem ["SQLite 混合记忆引擎 (~/.pocketagent/memory.db)"]
        direction TB
        L1["L1 核心画像层 (layer = persona)<br/>identity · routine · style · boundary · focus<br/>精炼 ≤800 字，每轮对话常驻注入"]
        L2["L2 情景时间轴 (layer = episodic)<br/>decision · event · commitment<br/>携带 happened_at 与来源 threadId 可溯源"]
        L3["L3 人物与偏好网 (layer = semantic)<br/>person/姓名 · preference · project 约定<br/>支持 project > role > global 三层作用域覆盖"]
        Chain["习惯演化链机制 (superseded_by)<br/>旧：早上喝冰美式 (superseded_by = mem_2)<br/>新：改喝热燕麦拿铁 (superseded_by = NULL)<br/>日常召回只取最新态，/memory history 可查全链"]
        HybridIdx["双路混合检索引擎<br/>① 中英双字切分 FTS5 全文索引 (BM25)<br/>② 128 维局部特征哈希向量余弦相似度<br/>③ 时间衰减 + 访问频次 + 作用域加成"]
    end

    subgraph OtherFiles ["~/.pocketagent/ 其余持久化资产"]
        direction TB
        TodosDB["todos.db (SQLite)<br/>todos 待办表 · goals 长期目标表<br/>quick_logs 随手记账/健康表"]
        SchedJSON["schedules.json (原子写)<br/>单次与周期提醒 · 启动自动补报离线错过项"]
        TasksJSON["tasks.json / StateBackend<br/>运行中任务快照 · kill -9 重启可 /retry"]
        SessDir["sessions/*.json<br/>各会话历史主干与 UI 跨端聊天记录"]
        ConfigEnv["config.json · .env · skills/*.md<br/>多模型槽位 · 知识库白名单 · MCP · 审计日志 audit.jsonl"]
    end

    ChatTurn --> FastFilter --> FastLLM
    SteerAct --> FastLLM
    FastLLM -->|"复用旧 key 自动触发演进"| Chain
    ExplicitTool --> Chain
    Chain --> L1
    Chain --> L2
    Chain --> L3
    L1 <--> HybridIdx
    L2 <--> HybridIdx
    L3 <--> HybridIdx
```

### 六大核心亮点

1. **同会话严格串行、跨会话真正并发**：常驻 `Router`（`llm` 模式）自动批处理积压事件，一句话小事当场办妥，复杂多步任务派给后台独立 `ReActWorker` 并行推进，结果通过 `originThreadId` 精准汇总回提问会话。
2. **与厂商解耦的多模型分层路由（`ModelHub`）**：原生 `fetch` 适配 `openai-completions`、`openai-responses`、`anthropic-messages` 三大协议（支持多模态图片与思考流 `reasoning`），按 `fast` / `smart` / `reasoning` / `vision` / `local` 五个角色槽位自动选模，支持 `[主模型, 备选模型]` 429/5xx/断连无感容灾切换。
3. **无感沉淀、100% 透明可控的三层个人记忆**：基于内置 `node:sqlite`（中英双字 FTS5 全文索引 + 本地特征向量相似度 + 时间衰减），日常闲聊后由后台轻量 `fast` 模型自动提炼画像与人物关系；习惯改变时自动触发 `superseded_by` 演化链归档旧习惯；你的每次中途纠偏（`steer`）自动沉淀为长期偏好；所有记忆均可查看演变历史或一键彻底遗忘。
4. **覆盖生活与工作的完整手脚**：内置持久化自然语言排程（支持 `工作日 9:00`、`每周五 16:30`、`每月 15号`、5 段 Cron，重启不丢且离线错过自动补报）、GTD 待办与长期目标、随手记账/健康汇总、带内网 SSRF 防护的联网搜索与网页净化提取、多本地笔记库白名单挂载（Vault Mounts）、Markdown 个人技能包（Skills）以及标准 `stdio` / `Streamable HTTP` **MCP 客户端**。
5. **有分寸的主动式管家**：支持每日早间简报、晚间轻复盘与跨周长期目标巡检心跳；内置 `AttentionGate` 免打扰时段（默认 `23:00–08:00`），深夜非紧急通知静默归入收件箱，次日随早报合并送达。P23 增加只读 ICS/RSS 外部信息源、Bark/飞书/企微/Telegram 推送、定时提醒与设置页脱敏管理；真实公网源与第三方收件端尚未验收。
6. **超轻量自有四端薄壳 + 公网安全穿透**：
   - **macOS 桌面端**：原生 Swift（`AppKit` + `WKWebView` + `Carbon` 全局热键），外壳二进制仅 ~150KB，菜单栏常驻、`⌥ + Space` 随手唤起、粘贴剪贴板截图直传视觉模型、联动系统日历与提醒事项；
   - **Android 移动端**：原生轻量安装包（~25KB），支持一键剪贴板粘贴配网、拍照识图上传、系统通知与**远程权限审批卡片**（电脑端跑任务遇到敏感操作，手机上点一下「允许」即刻放行）；
   - **iOS 移动端**（新增）：UIKit + `WKWebView` 薄壳（[`apps/ios`](apps/ios/README.md)），智能剪贴板配网、口令 401 回配置页、原生错误重试覆盖层；仓库提供模拟器一键构建脚本，真机签名与上架需自有证书；
   - **Windows 桌面端**（新增）：.NET 8 + `WebView2` 薄壳（[`apps/windows`](apps/windows/README.md)），深色原生配置窗、智能粘贴配网、单实例与错误重试面板；仓库提供 `dotnet publish` 单文件 exe 构建脚本。

### 常驻运行时加固（Always-on 治理）

围绕 7×24 常驻运行，以下能力全部由**程序强制**而非模型自觉（行为契约见 [SPEC-0001](spec/specs/SPEC-0001-intake-routing-and-session-serial-execution.md)～[SPEC-0005](spec/specs/SPEC-0005-clients-sync-and-tools.md)，取舍见 [ADR-0008](spec/decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)～[ADR-0012](spec/decisions/ADR-0012-intra-run-tool-output-compaction.md)）：

1. **延迟审批检查点恢复**：`serve` 下 `ask` 级工具挂起为持久票据并保存完整 ReAct 检查点，任务转 `blocked` 后**立即释放 Worker**；审批结果经持久事件恢复同一任务，已完成调用不重放，恢复前重新复核策略与黑名单。
2. **跨 Run 记忆文件层**：`run-memory/` 下 `instructions.md`、`progress/<thread>.md`、`reported.md`、`index.md` 每轮自动注入、任务结束自动记录，人类可读可手改，避免重复汇报。
3. **权限按会话隔离**：「本会话总是允许」按 `threadId` 键控，work 的授权不放行 life 的同名工具；重命名迁移、删会话自动回收。
4. **投机草稿只读隔离**：后台预跑草稿只挂只读工具白名单、`ask` 一律立即拒绝，成功不污染会话历史，采用才转正落盘，超期与容量淘汰自动中止关联任务。
5. **会话主干物理隔离**：调度主干按 `router__<threadId>` 拆分，跨话题摘要互不串味，删除会话可彻底剥离。
6. **双入口 Watchdog 监督**：CLI 与 `serve` 均启用模型判官，卡死任务有界取证后裁决 continue/steer/abort，硬超时强制兜底；判官走无交互权限副本，绝不弹审批打扰用户。
7. **内存有界与快速取消**：任务/轨迹/作业表自动淘汰封顶，POSIX 进程组整体清理；`AbortSignal` 贯穿作业等待与网络请求，人为叫停与系统中止分开标记，失败任务可按 ID `/retry` 重跑。
8. **长任务循环内折叠**：`runAgent` 每轮调模型前原地折叠早期超长工具输出（保留头尾），严守 `tool_call_id` 协议配对，小窗口模型不爆上下文。
9. **Worker 上下文注入与步骤轨迹**：派单时自动带来源会话近期对话背景；`GET /sync` 为运行中任务附带 `recentSteps` 轻量步骤摘要，客户端可见执行进度。
10. **准入配置面与 MCP 自愈**：`config.intake` 与 `GET/POST /intake` 在线调整准入策略（坏规则 400 拒绝）；MCP `Mcp-Session-Id` 失效自动重握手（仅重试一次）。

---

## 下载与快速安装

### 方式一：直接下载安装包（推荐日常使用）

前往 **[GitHub Releases](https://github.com/mcuking/PocketAgent/releases)** 下载最新版本：

- **macOS 桌面端（macOS 13+）**：下载与你芯片匹配的安装包——`PocketAgent-v0.9.0-macos-x64.zip`（Intel）或 `PocketAgent-v0.9.0-macos-arm64.zip`（Apple Silicon，若 Release 未附则可 `pnpm app:mac` 自行构建，包名随构建机器架构），解压后将 `PocketAgent.app` 拖入 `/Applications`（需本机已安装 Node.js >= 22）。首次若提示未识别开发者，右键图标选择「打开」或在终端执行 `xattr -cr /Applications/PocketAgent.app`。
- **Android 手机端（Android 8.0+）**：下载 `PocketAgent-v0.9.0-android.apk`（versionCode 16，apksigner 签名验证通过）安装到手机。打开 Mac 端左侧 **「⚡ 模型与连接」**，点击开启公网 HTTPS 穿透并复制完整连接链接，在手机 App 点击 **「📋 从剪贴板智能粘贴地址与口令」** 即可跨 5G / 公司隔离 Wi-Fi 秒连。
- **iOS 手机端（iOS 16+）**：下载 `PocketAgent-v0.9.0-ios-simulator.zip`（arm64 模拟器构建，已在 Xcode 26.3 实机编译通过），解压后在已启动的 iOS 模拟器上执行 `xcrun simctl install booted PocketAgent-v0.9.0-ios-simulator.app` 即可运行；因 Apple 签名限制真机调试/分发需自行用 Xcode 配置证书，仓库同时提供一键构建脚本 `bash apps/ios/build-ios-sim.sh`（详见 [`apps/ios`](apps/ios/README.md)）。
- **Windows 桌面端（Windows 10/11）**：以源码形式提供 [`apps/windows`](apps/windows/README.md) 薄壳：安装 .NET 8 SDK 后 `powershell apps/windows/build-windows.ps1` 产出单文件 exe（WebView2 Runtime 在 Win11 已内置）。

### 方式二：从源码构建运行

```bash
git clone https://github.com/mcuking/PocketAgent.git
cd PocketAgent
pnpm install

# 1. 进入交互式终端对话
pnpm start

# 2. 启动 HTTP 服务与 Web 伴侣界面（默认 http://127.0.0.1:4318）
pnpm serve

# 3. 一键编译并安装本机 macOS 桌面应用 (/Applications/PocketAgent.app)
pnpm app:mac:install

# 4. 一键编译并签名生成 Android 安装包 (dist/PocketAgent-v0.9.0-android.apk，需本机 Android SDK)
pnpm app:android

# 5. 构建 iOS 模拟器应用 (dist/PocketAgent-v0.9.0-ios-simulator.app，需 macOS + Xcode)
bash apps/ios/build-ios-sim.sh

# 6. 在 Windows 上构建单文件 exe（需 .NET 8 SDK）
powershell apps/windows/build-windows.ps1
```

### 固定域名 Named Tunnel 与 Docker 常驻部署（P20，源码已实现，真实部署待验收）

除了默认 Quick Tunnel 临时地址，也可以在 **⚡ 模型与连接 → 固定域名隧道（Named Tunnel）** 保存自己的 Cloudflare 固定域名与 Tunnel Token，服务会尝试热应用到同一个 `cloudflared` 进程配置；也可用仓库内 `Dockerfile` / `docker-compose.yml` 部署到 Linux 云主机。默认只发布到宿主 `127.0.0.1:4318`，持久化状态全部落在专用卷 `/data/.pocketagent`。**当前仅源码、离线定向测试与静态配置检查完成，未实际构建镜像或连接真实 Cloudflare。**

```bash
install -d -m 700 pocketagent-data
# 先将随机生成的 POCKETAGENT_TOKEN 写入 pocketagent-data/.env（权限 0600），不要提交真实密钥。
# 在 Cloudflare 侧创建 Named Tunnel、配置固定域名与 origin http://127.0.0.1:4318 后：
docker compose up -d --build
```

- **两套凭据缺一不可**：`CLOUDFLARE_TUNNEL_TOKEN` 只让 `cloudflared` 连接隧道，公网访问还必须设置随机 `POCKETAGENT_TOKEN`。Token 不会在状态/界面回显明文，但仍会出现在本机 `cloudflared` 进程参数中；访问口令可能出现在启动日志的登录链接中，请保护终端和备份。
- **配置与恢复**：设置页留空 Token 保存会保留原值，**清除 Token** 会删除 Token 并尝试停止 Named；`publicDomain` / Token 等配置写入状态目录（`config.json` 与 `.env`），配置已保存但热重启失败时返回 `saved: true`，重启服务后可重新读取。两个文件不是跨文件原子事务，强杀或回滚失败可能残留 `config.json.rollback.tmp` 或令配置不一致，变更前请停止写入并备份。
- **Docker/常驻边界**：入口以 root 启动时会对专用状态目录递归 `chown` 到 UID/GID 10001，再用 gosu 降权运行；只能挂载专用卷，不要指向 `/`、系统/家目录或混用目录，不会完全规范化 `..`/符号链接，SELinux、只读卷及非 root 启动等未验证。`restart: unless-stopped`、`init: true`、30 秒 grace 依赖 Docker 守护进程持续运行，不保证桌面主机或手机常驻；`/health` 只反映 Node HTTP 存活，不代表隧道或模型就绪。
- **构建与凭据字符限制**：默认下载 cloudflared `latest`，无 checksum/签名校验，生产应固定 `CLOUDFLARED_VERSION` 并增加校验。Node 加载 `.env` 时可能截断含 `#` 或整值外层成对引号的值（影响访问口令、模型 Key 等）；Cloudflare Token 由服务直接读取，整值外层成对引号也可能导致首次生效值与重启读回值不一致，请使用控制台原始 Token、勿加引号。

完整步骤、备份迁移、双文件回滚与未验证清单见 **[SPEC-0006：固定域名隧道、Docker 部署与端云节点](spec/specs/SPEC-0006-tunnel-docker-and-cloud-node.md)**；`/health` 免鉴权，其他保护接口沿用访问口令。

### 端云协同：Cloud Brain + Mac 本机执行节点（P21，源码与回环自动化验证完成）

云端可以只跑聊天、记忆、待办与联网工具，把本机专属的四项能力留给家里 Mac：`macos_calendar`、`macos_reminders`、`mac_vault_search`、`mac_vault_read`。Mac 主动出站连接云端，**不需要公网 IP、入站端口映射或路由器转发**；云端 `serve` 只注册同名远程代理，本机真正执行时仍经过 Mac 的真实 `PermissionManager` 与知识库白名单沙箱。

```bash
# 云端：按 P20 配置同一访问口令并启动服务（示例为已构建的 CLI）
POCKETAGENT_TOKEN=pa_your_secret_token node dist/cli.js serve

# Mac：在独立终端启动出站节点；口令文件建议仅当前用户可读，下面示例用环境变量
POCKETAGENT_TOKEN=pa_your_secret_token node dist/cli.js node --connect https://pa.example.com

# 也可以从文件读取口令（实现会去 BOM 与首尾空白，但不强制检查文件权限）
node dist/cli.js node --connect https://pa.example.com --token-file ~/.pocketagent/node-token
```

- **口令与 argv**：节点接口只接受与云端 API 相同的 `Authorization: Bearer` 请求头，不接受 URL 查询串；云端未配置口令时节点通道禁用。`--token <值>` 虽受支持，但会出现在本机进程 argv 中；生产更推荐 `POCKETAGENT_TOKEN` 或 `--token-file`，并自行 `chmod 600` 保护文件。状态、错误与连接 URL 不回显口令。
- **离线降级**：Mac 离线/合盖或中途断线时，云端对话、记忆、待办、日程与联网搜索不依赖节点；只有调用四项本机工具会立即返回 `Mac 本地节点当前离线/合盖，请开盖后再读取本机文件`。日历/提醒默认仍为 `ask`，非交互 TTY 没有审批时会安全拒绝；知识库搜索/读取默认 `allow`，但不允许越过挂载根目录或只读限制。
- **重连与验证边界**：断网后按约 500ms 起步、封顶 30 秒的带抖动指数退避重连，稳定在线 5 秒才清零失败计数。自动化测试已在**同一进程通过真实回环 HTTP** 验证注册、SSE 下发、结果回传、权限拒绝、沙箱逃逸拦截与毫秒级离线提示；**真实 Cloudflare/Docker/家用 Mac 原生验收尚未执行**，真实 `osascript`、公网长连接和合盖休眠未实测。机制、上限与未验证清单见 [SPEC-0006：固定域名隧道、Docker 部署与端云节点](spec/specs/SPEC-0006-tunnel-docker-and-cloud-node.md) 与待验证 [IDEA-0002](spec/issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)。

---

## 配置多大模型与个人知识库

所有配置与数据默认存放在 `~/.pocketagent/`（与代码工作区彻底分离，换项目不丢记忆）。

### 1. 环境变量快速配置（`~/.pocketagent/.env` 或项目 `.env`）

```bash
DEEPSEEK_API_KEY=sk-xxxx
ANTHROPIC_API_KEY=sk-ant-xxxx
# 可选：开启远程访问鉴权口令与自动公网穿透
POCKETAGENT_HOST=0.0.0.0
POCKETAGENT_TOKEN=pa_your_secret_token
POCKETAGENT_TUNNEL=1
```

### 2. 多模型分层路由、知识库挂载与 MCP 配置（`~/.pocketagent/config.json`）

更换大模型厂商或自建网关只需修改配置文件，业务代码零改动：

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
      "vision": ["claude/claude-sonnet-4-5"],
      "local": "ollama/qwen2.5:7b"
    }
  },
  "vaults": [
    { "name": "notes", "path": "~/Documents/Obsidian", "mode": "readonly", "description": "个人笔记库" }
  ],
  "proactive": {
    "quietHours": { "start": "23:00", "end": "08:00" },
    "morningBriefingTime": "08:30",
    "eveningReviewTime": "21:30"
  }
}
```

---

## 内置工具与权限护栏

每次敏感操作均经过三道护栏：**路径与符号链接沙箱** + **高危命令黑名单（`rm -rf /`、`sudo` 等直接拦截）** + **三态权限（`allow` / `ask` / `deny`）与 `~/.pocketagent/audit.jsonl` 审计日志**。

| 工具类别 | 工具名称 | 作用说明 | 默认权限 |
| :--- | :--- | :--- | :--- |
| **个人记忆** | `memory_search` / `memory_upsert` / `memory_forget` | 混合检索、演进更新或彻底擦除三层个人记忆 | `allow` |
| **日程排程** | `schedule_create` / `schedule_list` / `schedule_cancel` | 创建/查询/取消持久化提醒（支持工作日、每周、每月、Cron） | `allow` |
| **个人事务** | `todo_manage` / `goal_manage` / `quick_log` | 管理 GTD 待办、长期目标进度、随手记账/健康统计 | `allow` |
| **联网感知** | `web_search` / `web_fetch` | 联网检索与网页正文 Markdown 净化提取（内置内网 SSRF 拦截） | `allow` |
| **个人知识库** | `vault_list` / `vault_search` / `vault_read` / `vault_write` | 检索或归档挂载的本地笔记目录（`vault_write` 需读写模式且审批） | `allow` / `ask` |
| **技能模板** | `load_skill` | 按需加载 `~/.pocketagent/skills/*.md` 个人标准工作流 | `allow` |
| **macOS 联动** | `macos_calendar` / `macos_reminders` | 原生读写 macOS 系统日历与提醒事项（iCloud 同步） | `ask` |
| **工作区与命令** | `read_file` / `list_dir` / `write_file` / `edit_file` / `run_shell` | 工作区文件读写与全双工后台异步命令执行（配套 `job_output` / `stop_job`） | 读 `allow` / 写与命令 `ask` |
| **MCP 生态** | `mcp__<server>__<tool>` | 自动挂载任意标准 `stdio` 或 `Streamable HTTP` MCP 服务工具 | `ask`（可按服务设 `trust`） |

---

## 交互终端命令一览

| 命令 | 说明 |
| :--- | :--- |
| `/new [名字]` / `/use <名字>` / `/threads` | 新建、切换或查看并发会话 |
| `/sessions` / `/resume <名字>` | 查看磁盘历史会话、重启后恢复接着聊 |
| `/models [refresh]` / `/model [参数]` / `/usage` | 查看模型目录、切换会话/槽位模型、查看 Token 与容灾账单 |
| `/persona` / `/memory [search\|history\|add\|forget]` | 查看「它眼中的你（L1 核心画像）」、搜索记忆、查看习惯演变链或擦除隐私 |
| `/todos` / `/goals` / `/log` | 查看与管理待办清单、长期目标进度、随手记账与健康记录 |
| `/briefing` / `/review` / `/quiet` | 立即生成早间简报/晚间复盘，查看或设置夜间免打扰时段 |
| `/remind <时间> <内容>` / `/reminders` / `/unremind` | 设定、查看或取消持久化提醒 |
| `/vaults` / `/mcp` / `/perm` | 查看已挂载知识库与技能包、MCP 服务及当前权限表 |
| `/tasks` / `/steer <序号> <指示>` / `/cancel` / `/retry` | 查看任务阶段、中途纠偏、中止或重跑崩溃中断任务 |
| `/intake` / `/drafts` / `/adopt` / `/drop` | 查看事件准入台账、管理投机执行草稿 |

---

## 目录结构与深入文档

```text
src/
  router.ts / router-session.ts  # 常驻协调中枢与 LLM 调度会话（批处理、订阅直通、originThread 追踪）
  worker.ts / agent.ts / jobs.ts # 隔离 ReActWorker 与全双工后台异步作业循环
  llm.ts / models.ts             # 三大协议原生适配（OpenAI / Responses / Anthropic）与分层容灾 ModelHub
  memory-store.ts / memory-extractor.ts # SQLite 三层个人记忆库（FTS5+向量混合检索、演化链、无感提炼）
  scheduler.ts / todos.ts        # 持久化日程排程器（Cron/工作日/离线补报）与待办/目标/随手记存储
  proactive.ts / proactive-reminders.ts / proactive-admin.ts # 主动式管家（早晚简报、目标心跳、定时提醒、免打扰/冷却、脱敏设置校验）
  feed-sources.ts / outbound-notifier.ts / network-safety.ts # ICS/RSS 有界拉取、四通道 Webhook 推送与出站安全预检
  doc-reader.ts / web-tools.ts / vaults.ts / skills.ts / mcp.ts / macos-tools.ts # Office/PDF 直读、联网、多知识库、技能包、MCP、macOS 桥接
  approvals.ts / tunnel.ts / server.ts / serve.ts # 远程审批票据、Cloudflare 隧道、HTTP/SSE/Sync 服务与双端共享前端托管
  intake.ts / watchdog.ts / watchdog-judge.ts / permissions.ts   # 准入凭据、模型巡检判官与权限护栏
apps/
  web/      # 共享 Web UI 的当前源码入口（原生弹窗/选择器契约、SSE 实时推送与 GET /sync 快照）
  macos/    # 原生 Swift 桌面端（菜单栏常驻、⌥Space Spotlight 悬浮条、截屏提问、LaunchAgent 开机自启与打包脚本）
  android/  # 原生 Android 客户端（配网面板、锁屏后台守护推送、系统级分享接收、语音/TTS 桥接与一键 APK 签名脚本）
  ios/      # iOS 薄壳（UIKit + WKWebView：智能剪贴板配网、401 回配置页、原生错误重试覆盖层与模拟器构建脚本）
  windows/  # Windows 薄壳（.NET 8 + WebView2：深色配置窗、智能粘贴、单实例与错误重试面板、dotnet publish 单文件 exe 脚本）
spec/
  README.md          # 工程上下文与记录流程唯一权威：任务导航、风险分级、条款演进与校验
  INDEX.md           # 由 pnpm spec:index 确定性生成的只读全量索引
  architecture/overview.md  # 当前架构地图、职责边界、不变量、已知缺口与验证矩阵
  specs/             # SPEC-NNNN-kebab-slug.md 按领域维护的行为契约与条款映射
  decisions/         # ADR-NNNN-kebab-slug.md 架构决定
  issues/ideas|incidents|verifications/ # 独立 IDEA / INC / VER 记录
  _templates/        # 五类空白骨架，不计入索引
scripts/spec.mjs / spec.test.mjs # 零第三方依赖的规格索引生成、只读校验器与内置测试回归
test/                # 离线自动化回归（含治理校验器测试；不代表真实外网/真机验收）
```

当前 `docs/` 是托管在 GitHub Pages 的产品展示静态站（自包含单页，无构建步骤），线上地址 <https://mcuking.github.io/PocketAgent/>；迁移前的 `docs/` 五篇长文只在 Git 历史 `b7d102c` 中查阅。

## 工程治理与规格

本仓库采用 **规格锚定（Spec-Anchored）** 工程方式：从 [任务导航](spec/README.md#task-navigation) 定位有效契约、模块与测试，把目标要求、实现差距与执行证据分开记录。

- [AGENTS.md](AGENTS.md)：必须规则、工程红线与提交推送纪律；记录流程唯一权威见 [工程上下文指南](spec/README.md)，自动生成的目录见 [spec/INDEX.md](spec/INDEX.md)。
- [系统架构蓝图](spec/architecture/overview.md)：七大职责域、运行流、不变量与已知缺口；按业务域维护的行为契约见 [SPEC-0001…SPEC-0006](spec/specs/)（其中核心条款映射见 [SPEC-0001#serial-contract](spec/specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract) 与 [SPEC-0005#guardrail-contract](spec/specs/SPEC-0005-clients-sync-and-tools.md#guardrail-contract)）。
- 架构决定见 [spec/decisions/](spec/decisions/)；有界缺陷闭环见 [INC-0001](spec/issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)；验证按版本、环境与范围阅读：[工作流、校验器与核心条款复核 VER-0005](spec/issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md)、[迁移全量基线 VER-0002](spec/issues/verifications/VER-0002-spec-model-migration-and-regression.md)，以及历史记录 [VER-0001](spec/issues/verifications/VER-0001-spec-anchored-governance-baseline.md)、[VER-0003](spec/issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)、[VER-0004](spec/issues/verifications/VER-0004-batch-probe-historical-evidence.md)。

```bash
pnpm spec:index                  # 校验成功后确定性重写 spec/INDEX.md
pnpm spec:check                  # 只读校验记录、引用、链接与索引新鲜度
pnpm spec:test                   # 使用 Node 内置测试运行器验证校验器正反例（零依赖）
git diff --check                 # 空白与冲突标记检查
```

## 开发与验收基线

```bash
pnpm typecheck                  # TypeScript 严格类型检查
pnpm test                       # 运行全量离线测试
pnpm build:core && node scripts/batch-probe.mjs  # 验证单会话零重叠串行、Worker 池满载并发与批处理分摊曲线
```

验证结果只对各自记录声明的提交、环境与范围成立：最新规格工作流、跨 Node 版本校验器与核心条款复核见 [VER-0005](spec/issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md)，迁移全量离线基线见 [VER-0002](spec/issues/verifications/VER-0002-spec-model-migration-and-regression.md)；结构校验与离线单测不等于真实云端、浏览器、真机或第三方收件端验收。
