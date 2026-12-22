# PocketAgent

**简体中文** | [English](README.en.md) · [📦 下载桌面端与手机端安装包 (GitHub Releases)](https://github.com/mcuking/PocketAgent/releases)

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

## 整体架构

```text
┌───────────────────────────────────────────────────────────────────────────┐
│  多端入口层                                                                 │
│  交互式 CLI  │  macOS 原生桌面端 (菜单栏常驻 + ⌥Space)  │  Android 随身客户端 │
└─────────────────────────────────────┬─────────────────────────────────────┘
                                      │ HTTP / SSE / 聚合 /sync / HTTPS 安全穿透
                                      ▼
┌───────────────────────────────────────────────────────────────────────────┐
│  Super-agent 常驻协调与主动管家内核                                           │
│  准入闸 (Intake & Mandate) · 常驻 Router 会话 · 隔离并发 ReActWorker 池        │
│  模型判官 Watchdog · 异步作业 JobManager · 远程审批票据 ApprovalBroker         │
│  早间简报 / 晚间复盘 / 长期目标心跳 (ProactiveButler) · 夜间免打扰配额          │
└──────────┬──────────────────────────┼───────────────────────────┬─────────┘
           ▼                          ▼                           ▼
┌────────────────────┐   ┌─────────────────────────┐   ┌────────────────────┐
│ 多模型智能中枢       │   │ 「懂我」的三层个人记忆库   │   │ 生活与工作工具生态  │
│ (ModelHub)         │   │ (node:sqlite 混合检索)   │   │ (Personal + MCP)   │
│ • OpenAI / DeepSeek│   │ • L1 核心画像（常驻注入） │   │ • 持久化 Cron 提醒  │
│ • OpenAI Responses │   │ • L2 情景经历时间轴      │   │ • GTD 待办与长期目标│
│ • Anthropic Claude │   │ • L3 人物关系与偏好演化链 │   │ • 随手记账/健康统计 │
│ • Ollama 本地隐私   │   │ • 对话后无感提炼          │   │ • 多知识库挂载 & 联网│
│ • 五档分层+主备容灾  │   │ • Steer 纠偏自动转规则    │   │ • macOS 日历提醒/MCP│
└────────────────────┘   └─────────────────────────┘   └────────────────────┘
```

### 六大核心亮点

1. **同会话严格串行、跨会话真正并发**：常驻 `Router`（`llm` 模式）自动批处理积压事件，一句话小事当场办妥，复杂多步任务派给后台独立 `ReActWorker` 并行推进，结果通过 `originThreadId` 精准汇总回提问会话。
2. **与厂商解耦的多模型分层路由（`ModelHub`）**：原生 `fetch` 适配 `openai-completions`、`openai-responses`、`anthropic-messages` 三大协议（支持多模态图片与思考流 `reasoning`），按 `fast` / `smart` / `reasoning` / `vision` / `local` 五个角色槽位自动选模，支持 `[主模型, 备选模型]` 429/5xx/断连无感容灾切换。
3. **无感沉淀、100% 透明可控的三层个人记忆**：基于内置 `node:sqlite`（中英双字 FTS5 全文索引 + 本地特征向量相似度 + 时间衰减），日常闲聊后由后台轻量 `fast` 模型自动提炼画像与人物关系；习惯改变时自动触发 `superseded_by` 演化链归档旧习惯；你的每次中途纠偏（`steer`）自动沉淀为长期偏好；所有记忆均可查看演变历史或一键彻底遗忘。
4. **覆盖生活与工作的完整手脚**：内置持久化自然语言排程（支持 `工作日 9:00`、`每周五 16:30`、`每月 15号`、5 段 Cron，重启不丢且离线错过自动补报）、GTD 待办与长期目标、随手记账/健康汇总、带内网 SSRF 防护的联网搜索与网页净化提取、多本地笔记库白名单挂载（Vault Mounts）、Markdown 个人技能包（Skills）以及标准 `stdio` / `Streamable HTTP` **MCP 客户端**。
5. **有分寸的主动式管家**：支持每日早间简报、晚间轻复盘与跨周长期目标巡检心跳；内置 `AttentionGate` 免打扰时段（默认 `23:00–08:00`），深夜非紧急通知静默归入收件箱，次日随早报合并送达。
6. **超轻量自有双端 + 公网安全穿透**：
   - **macOS 桌面端**：原生 Swift（`AppKit` + `WKWebView` + `Carbon` 全局热键），外壳二进制仅 ~150KB，菜单栏常驻、`⌥ + Space` 随手唤起、粘贴剪贴板截图直传视觉模型、联动系统日历与提醒事项；
   - **Android 移动端**：原生轻量安装包（~25KB），支持一键剪贴板粘贴配网、拍照识图上传、系统通知与**远程权限审批卡片**（电脑端跑任务遇到敏感操作，手机上点一下「允许」即刻放行）。

---

## 下载与快速安装

### 方式一：直接下载安装包（推荐日常使用）

前往 **[GitHub Releases](https://github.com/mcuking/PocketAgent/releases)** 下载最新版本：

- **macOS 桌面端（Apple Silicon, macOS 13+）**：下载 `PocketAgent-v0.5.1-macos-arm64.zip`，解压后将 `PocketAgent.app` 拖入 `/Applications`（需本机已安装 Node.js >= 22）。首次若提示未识别开发者，右键图标选择「打开」或在终端执行 `xattr -cr /Applications/PocketAgent.app`。
- **Android 手机端（Android 8.0+）**：下载 `PocketAgent-v0.5.1-android.apk` 安装到手机。打开 Mac 端左侧 **「⚡ 模型与连接」**，点击开启公网 HTTPS 穿透并复制完整连接链接，在手机 App 点击 **「📋 从剪贴板智能粘贴地址与口令」** 即可跨 5G / 公司隔离 Wi-Fi 秒连。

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

# 4. 一键编译并签名生成 Android 安装包 (dist/PocketAgent-v0.5.1-android.apk)
pnpm app:android
```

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
  proactive.ts                   # 主动式管家（早晚简报、长期目标心跳、免打扰时段与冷却配额）
  web-tools.ts / vaults.ts / skills.ts / mcp.ts / macos-tools.ts # 联网、多知识库、技能包、MCP、macOS 桥接
  approvals.ts / tunnel.ts / server.ts / web-ui.ts # 远程审批票据、Cloudflare 隧道、HTTP/SSE/Sync 服务与双端共享 UI
  intake.ts / watchdog.ts / watchdog-judge.ts / permissions.ts   # 准入凭据、模型巡检判官与权限护栏
apps/
  macos/    # 原生 Swift 桌面端（菜单栏常驻、⌥Space 全局热键、守护托管、AppIcon 生成器与打包脚本）
  android/  # 原生 Android 客户端（全屏连接面板、剪贴板智能配网、拍照上传、系统通知与一键 APK 签名脚本）
docs/
  ROADMAP.md         # 第一阶段（P0–P7 内核）与第二阶段（P8–P12 全场景个人助理）完整演进记录
  IMPLEMENTATION.md  # 核心机制逐章源码导读
  ALIGNMENT.md       # 与两篇公开 Super-agent 架构文章的逐条对照与工程取舍
  BATCH.md           # 并发与批处理分摊实测数据（可由 scripts/batch-probe.mjs 复算）
test/                # 25 个测试文件 / 229 条自动化单测（离线 100% 可复现）
```

## 开发与验收基线

```bash
pnpm typecheck                  # TypeScript 严格类型检查
pnpm test                       # 运行全部 25 个测试文件（229 条单测）
node scripts/batch-probe.mjs    # 验证单会话零重叠串行、Worker 池满载并发与批处理分摊曲线
```
