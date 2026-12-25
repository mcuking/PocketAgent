# PocketAgent 后续演进待办与 AI 开发交接指南（TODO）

> **文档目的**：供后续接手本仓库的开发者或 AI 编程智能体（Claude Code / Cursor / Codex 等）在 **3 分钟内掌握全局上下文、工程红线与后续每个模块的精确实施规格**，实现零上下文损耗的平滑接力。

---

## 一、接手必读：当前项目基线与工程红线

### 1.1 当前已完成基线（截至 `v0.8.0`）
- **测试基线**：`26` 个测试文件、**`238` 条自动化单测全部通过**（`pnpm typecheck && pnpm test` 离线零外网依赖即可 100% 跑通）。
- **已上线核心能力（P0–P18）**：
  - **内核层（P0–P7）**：`Router` 事件协调器 + `RouterSession` 常驻调度（微任务批处理、同 `threadId` 严格隔离防串台、`originThreadId` UI 归属追踪）、`ReActWorker` 并发池、`JobManager` 全双工后台命令、`GuidanceQueue` 中途纠偏热注入、模型化 `Watchdog` 死循环判官、`Intake` 准入与投机草稿、按体积幂等内联上下文压缩。
  - **模型层（P8、P14）**：零 SDK 原生 `fetch` 适配 `openai-completions`、`openai-responses`、`anthropic-messages` 三大协议；五角色槽位（`fast`/`smart`/`reasoning`/`vision`/`local`）+ 主备容灾链 + 界面可视化增删改测提供商与 API Key 热生效。
  - **记忆层（P9）**：基于 Node 22 内置 `node:sqlite` 的三层个人记忆库（`L1 persona` 常驻画像、`L2 episodic` 情景时间轴、`L3 semantic` 人物与偏好网），支持 Turn 级异步无感提炼、纠偏转长期规则、`superseded_by` 习惯演化链、`FTS5` 双字分词 BM25 + 128 维本地特征哈希向量混合检索。
  - **工具与文档层（P10、P15、P16）**：持久化日程提醒（Cron/自然语言/离线补报）、待办/长期目标/随手记（`todos.db`）、联网搜索阅读、零外部依赖直读 `.docx`/`.xlsx`/`.pptx`/`.pdf`（`src/doc-reader.ts`）、界面可视化挂载目录（含跨端文件夹浏览器）与热插拔标准 `stdio`/`HTTP` MCP 服务。
  - **主动管家与双端原生壳（P11–P13、P17–P18）**：早晚简报与夜间免打扰；双端逐字流式输出（`SSE stream_delta` + `/sync` 双通道）与「💭 深度思考过程」折叠落盘；会话新建/重命名/归档/删除/导出 Markdown；语音输入与 TTS 朗读；macOS 原生菜单栏常驻、`⌥Space` Spotlight 悬浮条、框选截屏提问、`LaunchAgent` 静默开机自启；Android 原生锁屏后台守护推送（`PocketKeepAliveService`）与系统级「发给 PocketAgent」分享面板。

### 1.2 切换个人环境 / 更换 API Key 操作说明（零代码改动）
1. 启动应用后进入 **「⚡ 模型与连接」** → **「🔑 模型提供商与 API Key」**；
2. 点击旧的临时企业网关右侧 **「删除」**；
3. 点击 **「+ 配置 Key」**，点选顶部预设模板（如 `DeepSeek 官方`、`Anthropic Claude`、`OpenAI 官方`、`硅基流动` 或 `本地 Ollama`），粘贴个人 API Key，点击 **「⚡ 测试连通性」** 验证通过后，勾选「同时设为默认主力模型」并点击 **「保存并立即生效」**。

### 1.3 核心代码地图（修改前先定位）

| 模块领域 | 核心文件路径 | 职责说明 |
| :--- | :--- | :--- |
| **调度中枢** | `src/router.ts` · `src/router-session.ts` | 会话隔离、任务派发、流式草稿状态、会话重命名/归档/删除 |
| **执行循环** | `src/agent.ts` · `src/worker.ts` · `src/jobs.ts` | ReAct 工具循环、权限拦截、长耗时 Shell 后台全双工 |
| **模型协议** | `src/llm.ts` · `src/models.ts` | 三大 LLM 协议流式/非流式解析、`ModelHub` 角色路由与容灾 |
| **个人记忆** | `src/memory-store.ts` · `src/memory-extractor.ts` | SQLite 三层记忆存储、FTS5+向量混合检索、Turn 后异步提炼 |
| **办公与知识库** | `src/doc-reader.ts` · `src/vaults.ts` · `src/mcp.ts` | `.docx/.xlsx/.pptx/.pdf` 提取、多目录沙箱挂载、MCP 客户端 |
| **日程与管家** | `src/scheduler.ts` · `src/todos.ts` · `src/proactive.ts` | 持久化提醒、GTD 待办/目标/记账、早晚简报与免打扰门控 |
| **HTTP 与前端** | `src/serve.ts` · `src/server.ts` · `src/web-ui.ts` | 守护入口、REST/SSE/Sync/Notifications 接口、双端响应式单页 UI |
| **公网穿透** | `src/tunnel.ts` | `cloudflared` 托管、`/ready` 边缘连接探针与断线 30s 自动自愈 |
| **原生双端壳** | `apps/macos/Sources/main.swift`<br/>`apps/android/.../MainActivity.java`<br/>`apps/android/.../PocketKeepAliveService.java` | macOS AppKit/WKWebView/Spotlight 悬浮条/LaunchAgent；<br/>Android 原生配网、前台保活锁屏推送、语音/TTS/系统分享桥接 |

### 1.4 接手 AI 必须遵守的 6 条工程铁律
1. **保持极简依赖**：当前生产 `dependencies` 仅保留 `zod`。优先使用 Node.js 22+ 原生模块（`node:sqlite`、`node:zlib`、`fetch`、`node:http`），严禁随意引入几十 MB 的重型第三方包导致 `PocketAgent.app` 膨胀或跨平台编译失败。
2. **严禁泄露隐私与密钥**：任何 API Key、Bearer Token、个人目录路径只允许写入运行期 `~/.pocketagent/.env`（权限 `0600`）或 `~/.pocketagent/config.json`，**严禁硬编码进 `src/`、`test/` 或打包进 `dist/*.zip` / `dist/*.apk`**。每次打包后必须扫描产物确认零敏感词。
3. **前端弹窗与选择器规范**：在 `src/web-ui.ts` 中，**严禁使用浏览器原生 `window.prompt()`、`window.alert()`、`window.confirm()` 以及裸露的原生 `<select>`**（macOS `WKWebView` 默认静默拦截原生弹窗，Android `WebView` 原生 `<select>` 会弹出超大字体白色系统框）。一律使用内置的 `uiPrompt()`、`uiAlert()`、`uiConfirm()` 以及自动升级的 `.select-sm`（`upgradeAllSelects()`）。
4. **双端网络双轨兼容**：免费 Cloudflare 隧道等反代可能缓冲长连接 SSE。凡是涉及对话状态或流式进度的改动，必须同时维护 **SSE 实时推送** 与 **`GET /sync` 轮询快照**，确保 5G 外网与本机回环体验一致。
5. **移动端布局底线**：任何 UI 改动必须在 `375×812` 手机视口下验证 `document.documentElement.scrollWidth === 375`（零横向溢出），顶栏控件必须按当前激活的 Tab（`state.view`）显隐隔离。
6. **验证与文档同步**：每次改动必须跑通 `pnpm typecheck` 与 `pnpm test`，补充离线可跑的单元测试（用临时目录隔离，不污染宿主机 `~/.pocketagent`），并在完成后同步更新本文件 `TODO.md` 与 `docs/ROADMAP.md`。

---

## 二、后续待开发功能详细规格（P19 – P23，迈向 `v1.0`）

以下任务按推荐开发顺序排列，每项均可独立闭环交付：

---

### [ ] P19：接入真实神经网络 Embedding 语义向量模型与一键重索引

- **解决痛点**：
  当前 `src/memory-store.ts` 的 `computeLocalEmbedding()` 采用零依赖的 `128` 维本地字符 N-gram 特征哈希向量，能处理拼写变形与词序颠倒，但无法识别**零字面重合的跨词语义关联**（例如记忆存了 `"肠胃炎忌辛辣"`，用户问 `"今晚能吃重庆红油火锅吗"` 时余弦相似度为 `0`）。
- **涉及文件**：
  - `src/llm.ts` · `src/models.ts` · `src/memory-store.ts` · `src/server.ts` · `src/web-ui.ts` · `test/persona-memory.test.ts`
- **具体实施步骤**：
  1. **协议层（`src/llm.ts`）**：新增 `EmbeddingProvider` 接口与 `OpenAIEmbeddingsClient`（原生 `fetch` 调用 `POST {baseUrl}/embeddings`，请求体 `{ model, input: string[] }`，兼容 OpenAI `text-embedding-3-small`、硅基流动 `BAAI/bge-m3`、通义千问及本地 Ollama `/v1/embeddings`，返回 L2 归一化后的 `Float32Array[]`）。
  2. **模型中枢（`src/models.ts`）**：在 `MODEL_ROLES` 中扩展可选角色 `"embedding"`（注意：未显式配置 `"embedding"` 槽位时**不要**回退到 `smart` 聊天模型！应返回 `null` 表示使用本地哈希兜底）。暴露 `hub.embed(texts: string[]): Promise<{ vectors: Float32Array[]; model: string } | null>`。
  3. **记忆存储与维度防混（`src/memory-store.ts`）**：
     - 在 `memory_meta` 表记录当前索引使用的向量标识 `embedding_spec`（默认 `"local-hash-128"`）与维度 `embedding_dims`；
     - `upsert()` / `search()` 支持可选异步向量生成器（或后台异步补算向量）：当配置了真实 Embedding 模型且维度与库内一致时，用神经网络向量算余弦相似度；当网络异常、未配 Embedding 或某行向量维度与当前查询向量长度不一致（`rowVec.length !== qVec.length`）时，**自动安全退化用 `computeLocalEmbedding()` 现场计算，绝不因换模型导致检索报错或乱码**；
     - 新增 `reindexEmbeddings(embedBatch: (texts: string[]) => Promise<Float32Array[]>, specName: string): Promise<{ updated: number }>` 方法，按每批 32 条扫描 `memories` 表重算并覆盖 `embedding` 列，更新 `memory_meta`。
  4. **接口与界面（`src/server.ts` + `src/web-ui.ts`）**：
     - 新增 `POST /memories/reindex` 接口触发全库向量重算并返回更新条数与当前向量引擎名；
     - 在「🧠 懂我的画像」卡片右上角显示当前向量模式标签（`本地哈希 128d` 或 `神经语义 bge-m3`）及 **「🔄 重建语义索引」** 按钮。
- **验收标准**：
  - 用本地 Mock HTTP `/embeddings` 服务编写单测：构造“忌辛辣”与“红油火锅”同向高维向量，验证零字面重合下 `search()` 精准召回；验证切换 Embedding 模型前后维度不等时的安全降级与 `reindex` 全量对齐。

---

### [ ] P20：固定公网域名（Named Tunnel Token）与 Docker 7×24h 云端常驻部署

- **解决痛点**：
  1. 当前免费 Quick Tunnel（`*.trycloudflare.com`）在进程重启或隧道重建后会更换随机子域名，需要手机重新粘贴一次地址；
  2. 部署在个人笔记本上时，合盖休眠期间外网无法访问。
- **涉及文件**：
  - `src/tunnel.ts` · `src/config.ts` · `src/server.ts` · `src/web-ui.ts` · 新增 `Dockerfile`、`docker-compose.yml`、`.dockerignore`
- **具体实施步骤**：
  1. **支持 Cloudflare 固定域名隧道（`src/tunnel.ts`）**：
     - 检测环境变量 `CLOUDFLARE_TUNNEL_TOKEN`（及配置项 `publicDomain`，如 `https://pa.example.com`）；
     - 当存在 `CLOUDFLARE_TUNNEL_TOKEN` 时，`cloudflared` 改为执行：`cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:0 run --token <TOKEN>`，继续复用现有的 `/ready` 边缘连接探针与断线自愈守护，`publicUrl` 固定返回用户配置的 `publicDomain`；
     - 未配置 Token 时保持现有零配置随机 Quick Tunnel 行为不变。
  2. **界面可视化配置固定隧道（`src/server.ts` + `src/web-ui.ts`）**：
     - `POST /connection/tunnel-config`：支持在「⚡ 模型与连接」填入固定域名与 `CLOUDFLARE_TUNNEL_TOKEN`（同样以 `0600` 权限写入 `~/.pocketagent/.env`，接口仅回显 `已配置固定隧道 Token (••••xxxx)` 掩码），保存后热重启隧道立即生效。
  3. **一键容器化常驻部署（`Dockerfile` + `docker-compose.yml`）**：
     - 基于 `node:22-bookworm-slim` 编写轻量多阶段构建镜像（编译 `dist/`，暴露 `4318` 端口，`ENV POCKETAGENT_HOME=/data/.pocketagent`）；
     - `docker-compose.yml` 挂载命名数据卷 `./pocketagent-data:/data/.pocketagent`，配置 `restart: unless-stopped` 与 `wget/curl http://127.0.0.1:4318/health` 健康检查。
- **验收标准**：
  - 单测覆盖固定 Token 模式命令行参数构造、掩码脱敏与健康探针；本地构建镜像（或语法校验）确保容器重启后会话、记忆 `memory.db` 与待办 `todos.db` 100% 持久化保留。

---

### [ ] P21：端云协同执行节点协议（Cloud Brain + Local Mac Node）

- **解决痛点**：
  将大脑部署到 7×24h 云服务器（P20）后，手机随时秒连不断线；但当用户说 *“帮我看一下 Mac 桌面上那份合同 PDF”* 或 *“加一条提醒到我的苹果提醒事项”* 时，云端容器无法访问家里的 Mac。需要让 Mac 开盖在线时自动作为「本地执行节点」挂载回云端大脑。
- **涉及文件**：
  - 新增 `src/node-bridge.ts` · 修改 `src/server.ts`、`src/cli.ts`、`src/tools.ts`
- **具体实施步骤**：
  1. **云端节点注册中心（`NodeBridgeHub` in `src/node-bridge.ts`）**：
     - 在 `server.ts` 增加受同一 `Bearer Token` 保护的节点长连接通道：
       - `GET /nodes/stream?nodeId=macbook`（SSE 下行派发工具调用请求 `{ callId, tool, args }`）；
       - `POST /nodes/result`（节点上行回传执行结果 `{ callId, ok, output }`）；
       - `POST /nodes/register`（节点上报本机专有工具清单，如 `macos_calendar`、`macos_reminders`、`mac_vault_search`、`mac_vault_read`）。
  2. **Mac 端轻量连接命令（`pocketagent node --connect https://pa.example.com --token ...`）**：
     - Mac 无需暴露任何公网端口，开机主动出站连接云端 `/nodes/stream`，断网指数退避自动重连；
     - 收到下行工具调用时，在本地 `PermissionManager` 与沙箱保护下执行并回传结果。
  3. **离线优雅降级**：
     - 当 Mac 合盖离线时，云端的日常对话、长期记忆、待办日程、联网搜索 100% 照常工作；若模型尝试调用 `mac_*` 端侧工具，立即返回清晰提示 `"你的 Mac 节点当前处于离线/合盖状态，请开盖后再读取本机文件"`。
- **验收标准**：
  - 在单测中同一进程启动一个 Cloud Server 实例与一个 Node Client 实例，验证云端 Worker 调用远端节点工具拿到本地文件结果、以及节点断开后毫秒级返回离线提示不卡死。

---

### [ ] P22：Android 端富媒体系统分享（图片/PDF/Word 直投）与静态壳离线缓存

- **解决痛点**：
  当前 Android 系统分享（`ACTION_SEND`）已支持纯文本与网页链接（`text/*`）；日常在微信收到一张发票/账单截图或一份 PDF/Word 合同点「用其他应用打开 / 分享」时，希望能直接丢进 PocketAgent 识图记账或总结内容。
- **涉及文件**：
  - `apps/android/app/src/main/AndroidManifest.xml` · `apps/android/app/src/main/java/com/mcuking/pocketagent/MainActivity.java` · `src/server.ts` · `src/web-ui.ts`
- **具体实施步骤**：
  1. **支持分享图片（`image/*`）**：
     - `AndroidManifest.xml` 增加 `ACTION_SEND` `image/*` 过滤器；
     - `MainActivity` 通过 `getContentResolver().openInputStream(streamUri)` 读取图片流（大图自动按最大边 `1600px` 压缩防 OOM），转为 Base64 注入前端 `state.pendingImages`，打开即呈现在输入框预览栏。
  2. **支持上传解析办公文档（`POST /upload-doc`）**：
     - `server.ts` 增加 `POST /upload-doc`（接收文件名与 Base64 二进制，落入临时文件后调用现成的 `src/doc-reader.ts` 提取全文立即删除临时文件，返回提取出的纯文本片段）；
     - 手机或桌面端对话框支持直接拖拽/选择 `.pdf`、`.docx`、`.xlsx` 附件随消息提问。
  3. **弱网秒开体验**：
     - `MainActivity` 成功加载一次服务端首页 HTML 后缓存一份本地快照；弱网启动超 2.5s 未响应时先展示缓存壳与离线提示条，后台连通后无感刷新同步。
- **验收标准**：
  - 单测验证 `POST /upload-doc` 上传 `.docx`/`.xlsx`/`.pdf` 提取并返回结构化正文且临时文件零残留；Android 模拟器通过 `adb` 发送 `image/png` 分享 Intent 验证图片自动挂载进待发栏。

---

### [ ] P23：主动式管家外部信息源订阅（RSS / ICS 日历只读同步）与多渠道 Webhook 推送

- **解决痛点**：
  让每日早间简报除了汇总内部待办与目标外，还能合并用户的外部工作/个人日历（ICS 订阅链接）和关注的技术博客/资讯源（RSS/Atom），并支持将重要提醒同步推送到飞书/企微/Bark（iOS）/Telegram。
- **涉及文件**：
  - `src/proactive.ts` · `src/config.ts` · `src/server.ts` · `src/web-ui.ts`
- **具体实施步骤**：
  1. **轻量 ICS 与 RSS 只读拉取器**：零外部依赖解析标准 `.ics`（`BEGIN:VEVENT`、`DTSTART`、`SUMMARY`）与 RSS/Atom XML（`<item>`/`<entry>`），在 `ProactiveButler.generateBriefing("morning")` 时并发拉取（单源 4 秒超时，失败静默跳过不阻塞早报）。
  2. **通用外部推送通道（Outbound Notifier）**：支持在设置页配置可选推送 Webhook（内置 iOS **Bark** `https://api.day.app/<key>/...`、**飞书/企微自定义机器人 Webhook**、**Telegram Bot** 模板），当 `AttentionGate` 放行主动通知或定时提醒时同步推送。
- **验收标准**：
  - 使用本地 Mock HTTP ICS/RSS 源与 Mock Webhook 接收器编写单测，验证早报包含今日外部日程且在免打扰时段内不误触发外部 Webhook。

---

## 三、开发、测试与打包发版常用命令速查

```bash
# 1. 类型检查与全量离线自动化单测（提交前必跑，约 2.5 秒跑完）
npm run typecheck
npm test

# 2. 调度并发与批处理分摊回归探针（改动 router / router-session 后必跑）
node scripts/batch-probe.mjs

# 3. 编译并安装本机 macOS 桌面应用 (/Applications/PocketAgent.app) 及发布包
bash apps/macos/build-macos-app.sh --install
bash apps/macos/build-macos-app.sh

# 4. 编译并签名 Android 客户端安装包 (dist/PocketAgent-vX.Y.Z-android.apk)
bash apps/android/build-android-apk.sh

# 5. 发版前隐私与密钥零残留扫描（必须输出为空！）
AUDIT_DIR="$(mktemp -d)" && ditto -x -k dist/PocketAgent-*-macos-arm64.zip "$AUDIT_DIR"
grep -rnEi '(sk-[a-zA-Z0-9]{16,}|pa_[a-f0-9]{10,}|/Users/[^/]+/)' "$AUDIT_DIR" || echo "CLEAN_OK"
rm -rf "$AUDIT_DIR"
```
