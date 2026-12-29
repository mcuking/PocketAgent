---
id: ADR-0010
type: adr
title: 用状态目录内的 Markdown 文件层承载跨 Run 记忆
status: accepted
date: 2026-12-29
summary: 在状态目录 run-memory/ 下以 instructions.md、reported.md、progress/<thread>.md 与 index.md 承载跨 Run 指令、任务进度与已报告清单，每轮注入并自动记录；采用同步原子写、有界裁剪与轻量脱敏，不引入跨进程锁、数据库或语义检索，脱敏只是启发式。
related: [SPEC-0001, SPEC-0003, SPEC-0005, ADR-0005, ADR-0008, ADR-0009]
---

# ADR-0010：用状态目录内的 Markdown 文件层承载跨 Run 记忆

> 本决定参考 Anthropic 文章《Building always-on agents》的 memory 原语（每 run 指令文件、任务进度、已报告清单），结合 PocketAgent 的本地优先、零新增依赖、可手改与隐私约束，由本轮实现与验证沉淀，不是历史评审记录；日期取决定落地日。文章只是架构参照，不构成外部规范或验收证据。

## 背景、驱动因素与边界

PocketAgent 已有 SQLite 三层个人记忆（`memory.db`：`persona`/`episodic`/`semantic`）、会话历史（`sessions/`）与异步记忆提炼，但常驻助理在“连续多次 Run 接续同一件事”上仍缺三类明确信息：

1. **用户明确要求长期遵守的指令**混在 persona、自动提炼偏好与会话历史里，没有独立、每次 Run 必加载、可由用户直接手改的文件。
2. **任务进度**只在当前任务上下文或会话主干里；一个任务被审批、重启或跨会话后续接起时，新 Run 不知道当前目标、状态、结果摘要、已完成/下一步。
3. **已经告诉过用户什么**没有跨 Run 记录；后续 Run 容易重复推送同一简报、提醒或结论。

目标形态是文章里的 memory 文件原语：把“无法重新查到”的信息落成少量人类可读的 Markdown 文件，每轮注入上下文，任务状态与最终回复自动记录，模型可用工具维护指令与进度；不把整段聊天、可重新检索的资料或凭据写进去。

已经成立、本决定不改变或只做配套的边界：

- **不替代个人记忆。** `memory.db` 的三层记忆、作用域、演化链、FTS/向量检索与异步提炼保持原样；`instructions.md` 独立于 persona 与自动提炼偏好，不写回 `memory.db`，也不从 `memory.db` 自动生成。
- **不改会话/任务/审批持久化。** `sessions/`、`tasks.json`、`router-inbox.json`、`outbox.json`、`approvals.json`、`deferred.json` 的语义与归属不变；本层只新增 `run-memory/` 目录。
- **不是程序护栏。** 注入的指令是模型指令层内容，不改变权限、预算、准入、串行或沙箱；程序不能保证模型一定遵守或一定不重复告知（与 [ADR-0003](ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 的“程序护栏、模型只做语义判断”一致）。
- **本地文件、单进程。** 不做跨进程锁、数据库事务、多端同步、向量检索或加密；沿用 [ADR-0005](ADR-0005-local-first-state-backends-without-distributed-locks.md) 与 [ADR-0008](ADR-0008-durable-run-inbox-and-outbox-at-least-once.md) 的本地优先与损坏降级风格。
- **只落“无法重新查到”的摘要。** 不保存凭据、原始大段内容或可重新查询的细节；但仍会保存任务目标、结果摘要、回复摘要等可能敏感的业务文本，依赖状态目录权限与启发式脱敏，不是 DLP。

## 备选方案及取舍

### 备选 A：继续只用 `sessions/` 与 `memory.db`

零新增模块；但会话主干没有当前任务状态、指令清单与“已报告”的独立视图，跨 Run/跨会话接续只能靠模型从历史里猜；用户也无法直接编辑“以后都遵守”的指令。淘汰。

### 备选 B：扩展 `memory.db`（新增表或 layer）承载指令/进度/已报告

可复用事务、索引与查询，但需要 schema 迁移、查询接口与更多写入面；“每 run 必加载的指令/进度/已报告”更需要稳定、可读、可手改的文件形态，而不是混入个人记忆的演化链与检索排序；把短期任务进度塞进长期记忆也会污染记忆层语义。个人记忆仍保留 SQLite，这一层不选它。

### 备选 C：Markdown 文件加向量检索/外部队列

文件可读性最好，但为几十到几百条摘要引入 embedding、索引服务或外部存储，违背本地优先与极简依赖；`buildContext()` 的预算内注入已经满足“每轮必带关键摘要”。淘汰。

### 备选 D：状态目录内 Markdown 文件 + 同步原子写 + 有界裁剪 + 每轮注入（选中）

- 四类文件各司其职：`instructions.md`、`reported.md`、`progress/<thread>.md`、`index.md`；
- 全部 UTF-8 Markdown，宽松解析、可手改；写入走唯一临时文件 + 原子 rename、0600；损坏先备份 `.corrupt` 再降级；
- 无内存缓存，每次读盘，天然兼容手改与跨重启；
- 有界长度/条数/字节与注入预算，避免无限增长；
- 通过 `RunMemoryStore`、`run_memory` 工具与 Router/CLI/serve 的少量钩子接入，不反向依赖上层模块。

## 决定

1. **文件与目录。** 新增 `src/run-memory.ts` 的 `RunMemoryStore(rootDir)`；CLI 与 `serve` 在状态目录构造 `<stateDir>/run-memory`，路径为 `rootDir/instructions.md`、`rootDir/reported.md`、`rootDir/progress/<thread>.md`、`rootDir/index.md`。`progress` 文件名：简单安全 id（`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` 且不以 `.` 结尾、不含 `..`）直接用 `<threadId>.md`，其余 id 清洗为 `[A-Za-z0-9._-]`、前导点转 `_`、截 48 字符并加 8 位 SHA-1 内容哈希后缀；`progressFilePath()` 二次校验解析结果仍在 `progress/` 内。threadId 规范化折叠空白、空值归 `default`、最多 120 字符。
2. **`instructions.md`（用户长期指令）。** 人类可读格式：标题 `# 用户指令 · 每次 Run 必须遵守`、说明注释、每行 `- [ins_N] 文本`；不保存时间/来源。`addInstruction()` 折叠空白、剥掉误输入的前导列表符号；空文本拒绝；单条按码点最多 500 字符、最多 50 条；规范化文本完全重复时不重复写盘并返回已有 id；新 id 取现有 `ins_N` 最大序号加一。`removeInstruction()` 按 id → 规范化文本 → 1 起始序号匹配，找不到返回 `false`。解析兼容手写：`- 文本`、`*`/`+` 列表、自定义 `[id]`、无标题列表；缺 id 时按序补 `ins_N` 并避开显式 id；`>` 引用行与 `#` 标题忽略。指令不参与 persona/自动提炼。
3. **`reported.md`（已报告清单）。** 格式：标题 `# 已报告清单 · 避免重复告知`、说明注释，按 `## <threadId>` 分节，每行 `- YYYY-MM-DD HH:mm · [kind] 文本`；无时间/无 kind 的手写条目也兼容（无时间视为最旧）。`recordReported(threadId, text, meta)` 折叠空白、单条最多 200 字符（码点安全截断）、空文本忽略；与同一 thread 上一条记录完全相同则跳过；每 thread 保留最近 30 条、全局最多 300 条（按 `at` 淘汰最旧，等时按写入顺序）；kind 归一化并限 24 字符；文本以 `[` 开头且无 kind 时写入转义 `\[` 避免 round-trip 误读。`listReported(threadId?, limit?)` 按时间升序（等时保持记录顺序）；`limit` 取最近 N 条但仍升序返回。时间只保存到分钟（本地时间字符串），排序用解析后的毫秒，手改无时间条目 `at = 0`。
4. **`progress/<thread>.md`（任务进度）。** 结构：`# 任务进度 · <threadId>`；元数据行 `- 更新时间：YYYY-MM-DD HH:mm`、`- 当前目标`、`- 状态`、`- 任务 ID`、`- 模型档位`、`- 来源会话`、`- 结果摘要`、`- 自动下一步`；可选小节 `## 已完成`、`## 下一步`、`## 备注`、`## 历史任务`（旧→新，最多 5 条）。`recordTask()` 自动记录状态：同一个 task id 重复调用幂等合并（不新增历史；goal/result 仅在提供时更新，空 result 清除结果摘要；modelTier/originThreadId 仅在提供时更新）；新 task id 把旧“当前任务”快照移入历史（同 id 去重）并成为当前任务；`done`/`failed` 仍保留为当前任务（带结果摘要），直到下一个任务到来；隐藏子任务不记录。`updateProgress()` 只覆盖显式给出的字段：`goal`/`status`/`summary` 设置或空串清除，`done`/`next`/`notes` 为替换语义（传 `[]` 清空，省略保持），写 `summary` 与 `recordTask.result` 同一字段；`next` 只维护手写下一步。`recordTask` 永不覆盖手动维护的已完成/下一步/备注。自动下一步由 `status` 实时推导（running → 继续执行当前任务；queued → 等待调度；blocked/waiting/approval → 等待用户审批/确认；failed/error → 说明原因并调整重试），文件中写入的“自动下一步”读取时不被采信、每次重算，展示时排在手写 next 之前。
5. **上限、裁剪与 `index.md`。** 进度字段：goal/result 各 300 字、status 32 字、taskId 80 字、modelTier 32 字、originThreadId 64 字；done 最多 12 条×160 字、手动 next 最多 8 条×160 字、notes 最多 8 条×240 字；历史任务每项 goal 120 字/result 180 字/status 24 字，最多 5 条；列表去重并截断。整份进度文件压到 UTF-8 不超过 `MAX_PROGRESS_BYTES = 8 KiB`：每次从当前字节占用最大的列表丢掉一条（历史/已完成/备注丢最旧、下一步丢末尾），最后才对元数据做极端兜底截短。`index.md` 是自动生成概览：更新时间、指令条数、进度会话数（最多列 20 个，其余计数提示）与各会话状态/更新时间/目标/下一步、已报告会话数与条数（最多列 20 个会话），不重复正文；每次成功的指令/进度/已报告写入后 `rebuildIndex()` 刷新，也可显式调用；索引不参与注入判定，读取时只作为注入段候选，不把索引当数据源。
6. **读盘、损坏与原子写。** 全部同步 `fs`，无内存缓存，每次调用现读盘。读取：ENOENT 视为空；其他读失败、非法 UTF-8、含 NUL、结构无法识别（非空文件无任何可识别标记）都降级为空段并记 `lastError`，绝不抛错阻断 Run；坏文件不会立即被覆盖，而是在下一次写入前先改名备份为 `<file>.corrupt`（已有备份则用 `<file>.corrupt.<clock>` 或再加序号，不覆盖旧备份），备份失败则放弃本次写入、原始内容保留。写入：同目录唯一临时文件（`${file}.${pid}.${random}.tmp`，`wx`、0600）→ `fsync` → `chmod 0600` → `rename` → 再 `chmod 0600`；目录 `mkdirSync(..., { recursive: true, mode: 0o700 })`（仅新建时）；任何一步失败清理临时文件、不动原文件并抛错，由公开方法捕获记 `lastError`；非 POSIX 文件系统 chmod 失败不阻断落盘。成功写入后 `lastError` 清空，`lastBackupPath` 记录最近备份路径。
7. **脱敏与隐私。** 所有落盘的指令/已报告/进度文本先经过 `normalizeInline()`：去控制字符、折叠空白、trim，并用启发式模式替换明显凭据与本机用户路径：`sk-…`、`ghp_/gho_/ghu_/ghs_/ghr_…`、`xox[abprs]-…`、`AKIA/ASIA…`、`Bearer <token>`、`api_key/access_token/secret/password/passwd/token` 后跟 `:`/`=`/`：` 的取值，以及 `/Users/…`、`/home/…`、`/root/…`、`C:\Users\…`；替换为 `[凭据已脱敏]`/`[本机路径已脱敏]`。错误信息里把 `rootDir` 替换为 `<run-memory>`。这是轻量启发式，不是完整密钥扫描或 DLP；不保证拦截所有凭据形态，也可能误伤正常文本；文件不是加密存储，`.corrupt` 备份保留原始内容。运行期状态不得写回仓库。
8. **每轮注入 `buildContext(threadId?, opts?)`。** 返回若干段字符串，固定顺序为：`【用户指令 · 每次运行必须遵守】` → `【跨 Run 索引】` → `【当前会话任务进度】` → `【已报告清单 · 避免重复告知】`。默认总字符预算 `RUN_MEMORY_CONTEXT_BUDGET = 2800`（含标题与换行；`budgetChars` 可覆盖并夹在 40–20 000）。优先级与裁剪：指令最高，按完整条目纳入、绝不截断指令正文，放不下的剩余条数给省略说明；当前进度只取当前 thread 且有实质内容时渲染，在存在已报告条目时最多占“指令之后剩余预算”的 55%（`max(120, floor(avail*0.55))` 与 avail 取小），避免挤掉已报告；已报告只注入当前 thread 最近 8 条、每条预览 ≤120 字，带固定引言“以下内容已告知用户；除非用户追问或信息有更新，不要原样重复发送：”，从新到旧尽量塞入、输出保持正序；索引最低优先级，用剩余预算选择最完整的候选，放不下就省略。只有空存储/无任何内容时返回 `[]`，不产生空标题；只注入当前 thread 的进度与已报告，不按 query 猜 thread、不跨会话注入正文；`query` 当前仅预留；任何读取/解析/渲染异常降级为空段或 `[]` 并把原因记入 `lastError`；`joinedLength > budget` 时保险返回 `[]`。`threadId` 省略时只可能返回不含进度/已报告正文的索引统计。
9. **Router/CLI/serve 接线。** `RouterOptions.runMemory` 可选注入；`Router.resolveNotes(query, threadId)` 在 `notesProvider` 存在时取 provider 结果，否则取 `memoryStore.buildContextNotes(query, scope)` 与技能目录，**随后总是追加** `runMemory.buildContext(threadId, { query })`（放在 try/catch 中，失败不影响调度）；`RouterSession` 每批经 `deps.notes(query, threadId)` 调 `resolveNotes` 后拼入系统上下文；Worker 任务在 `runTaskExclusive` 中把 `resolveNotes(task.goal, task.threadId)` 放进 `runOpts.notes`。CLI 额外用 `buildNotes(query, threadId)`（`memoryStore.buildContextNotes` + `runMemory.buildContext`）供 `plan()` 与手动重跑；CLI/`serve` 都把 `runMemory` 传给 `Router` 与 `ToolContext.runMemory`，并 `toolRegistry.registerAll(runMemoryTools)`；`ROUTER_PROMPT` 增加 `run_memory` 的使用说明。CLI 与 serve 的 `ToolContext` 均带 `runMemory` 后，Worker 与 Router 本地工具才可调用 `run_memory`。
10. **自动记录钩子。** `Router.emit(task)` 在非 `hidden` 任务每次状态广播时调用 `runMemory.recordTask({ id, threadId, goal, status, result, updatedAt, modelTier?, originThreadId? })`（同 id 幂等）；`Router.emitReply(threadId, text, reasoning?)` 在终态回复统一出口调用 `runMemory.recordReported(threadId, text, { kind: "reply", at })`。两处都用 try/catch 吞掉记忆写入失败，不能阻断任务状态广播、持久化或用户收到回复；写入失败只体现在 `lastError`。运行期错误提示（例如 `onError` 的“模型请求失败”）也经 `emitReply`，因此会以 `kind: "reply"` 摘要进入 `reported.md`。`recordReported` 只代表“助理层面已发出”，不是用户已读回执。
11. **`run_memory` 工具。** 单工具多动作：`instructions_list`、`instruction_add`、`instruction_remove`、`progress_get`、`progress_update`、`reported_list`、`reported_add`；`threadId` 只从 `ToolContext.threadId` 取（schema 不暴露该参数，忽略模型传入的 `threadId`），空值归 `default`。`instructions_list` 默认最多 50 条；`reported_list` 默认 10 条、最大 30 条；`progress_update` 接受 `goal`/`status`/`summary`/`done`/`next`/`notes` 至少一项并做类型校验；`instruction_remove` 接受 id 或 text。主要工具输出经 `boundedToolOutput()` 压到 2000 字符（超长截断并标注），参数校验错误直接返回明确短中文错误文本，不抛异常；`ctx.runMemory` 未注入时返回“跨 Run 记忆未接入”。`runMemoryTools` **不放进 `ALL_TOOLS`**，只由 CLI/`serve` 显式 `registerAll(runMemoryTools)` 接入，避免未接线环境误暴露；工具调用仍走统一 `PermissionManager`（默认 `DEFAULT_CONFIG.permissions.run_memory = "allow"`，用户可改为 `ask`/`deny`）、危险命令与审计路径。
12. **作用域与兼容。** `RunMemoryStore` 不反向依赖 Router/CLI；没有 `run_memory` 工具或未注入 `runMemory` 时旧调用方行为不变（`resolveNotes` 只少一段跨 Run 记忆，`run_memory` 返回未接入）；`index.ts` 导出 `RunMemoryStore` 与 `runMemoryTools`。`lastError`/`lastBackupPath` 供日志、工具输出与测试观测，尚未接入统一状态 API。

## 后果

### 正面与获得的能力

- 多次 Run 之间可接续：每轮自动带上长期指令、当前会话进度与最近已报告摘要，任务跨审批/重启/后续接起时不必靠模型猜历史；任务状态与终态回复自动落盘，减少重复告知。
- 全部人类可读、可直接手改；无数据库 schema/迁移；文件不存在为空，新增目录不影响旧状态；删除目录可回滚该层。
- 注入有总预算与优先级，指令整条保留不切句；进度文件 ≤8 KiB、列表/条数/字符有硬上限，长期运行不会无限膨胀；`index.md` 提供总览而不重复正文。
- 写入是单文件原子替换、0600/0700，损坏先备份再降级；读失败不影响 Run；不新增运行时依赖，不引入常驻服务。
- `run_memory` 让模型可按用户明确要求维护指令、进度与已报告，且 threadId 由运行上下文绑定，不能跨会话乱写。

### 负面、成本与残余风险

- **无跨进程锁，last-writer-wins。** 单进程内同步读-改-写靠 Node 单线程串行，但同一状态目录被两个进程（例如两个 `serve` 或 CLI+serve）同时写会互相覆盖；用户手改与自动写入并发时也可能丢失一次更新。没有文件锁、版本比较、合并或事务；`recordTask`/`recordReported`/`addInstruction` 的读改写不是跨文件原子。
- **写入是 best-effort。** 钩子里的失败被吞掉，只在 `lastError` 可见，任务/回复继续；磁盘满、只读目录或多进程冲突时可能丢进度/已报告/指令更新，且没有重试队列。数据文件写入成功后、`index.md` 重建前崩溃会让索引短暂过期（下一次写入或显式 `rebuildIndex()` 修复）；`index.md` 本身是派生文件，不作为权威。
- **手改兼容有边界。** 解析容忍无 id/时间/kind、全角/半角冒号、星号列表与常见小节，但只识别约定结构；每次写入都会按规范格式重写，注释、自定义标题/未知字段/排版不会保留，未知行会被丢弃；非空但完全无法识别的文件被判损坏、备份为 `.corrupt` 后按空处理，用户手写内容需遵循约定或在备份中找回。手改文本同样受长度/条数/字节裁剪与脱敏替换影响。
- **时间精度与排序。** 落盘时间只有本地 `YYYY-MM-DD HH:mm`（分钟、无时区/秒），同一分钟内多条按写入顺序；跨时区/夏令时/手改无时间条目（`at=0` 视为最旧）可能影响“最近”排序与“已报告最近 8 条”的选择；时间只用于展示与排序，不是审计时间戳。`lastError` 与工具错误文本会把 `rootDir` 替换为 `<run-memory>`，但不保证脱敏其它路径。
- **脱敏只是启发式。** 只匹配已知前缀/赋值形态与本机用户目录；新凭据格式、编码/变形、其它系统路径可能漏过，也可能把正常文本误替换。不保存凭据是使用约定，不是强制 DLP；文件未加密，`.corrupt` 备份保留原始内容与原始权限（不额外收紧），需按状态目录整体保护。
- **指令不是程序护栏，已报告不是已读回执。** 注入的指令只影响模型提示，不改变权限/预算/准入；模型可能忽略指令或仍重复告知；`reported.md` 只记录经 `emitReply` 发出的终态回复摘要（含错误提示），不证明用户看到、理解或所有回复都经过该出口；`recordReported` 只与同 thread 上一条去重。隐藏任务不记录（投机任务在 hidden 期间也不记录；被 adopt 转正后 `emit` 会按普通任务记一次进度，但 adopt 不补发 `emitReply`）。
- **覆盖范围与增长。** 只跟踪非隐藏任务的 `emit` 状态与终态回复；常驻会话的思考过程、工具中间态、子任务中间结果、个人记忆演化不进入本层；`progress/` 每个 thread 一个文件且索引最多列 20 个会话，长期大量会话时索引不全但文件仍在；每轮注入有 2800 字符上限，超长指令/进度会被省略（工具可查全量），可能与其它 notes 共同占用模型上下文。
- **真实环境未验收。** 见下文“证据与验证边界”。

## 落地状态、迁移与复审触发条件

已落地：`src/run-memory.ts`（`RunMemoryStore`、`buildContext`、`recordTask`/`updateProgress`/`recordReported`/指令操作、`runMemoryTools`）；`src/tools.ts`（`ToolContext.runMemory`）；`src/router.ts`（`resolveNotes` 追加、`emit`/`emitReply` 钩子、`RouterOptions.runMemory`）；`src/router-session.ts`（`LOCAL_TOOL_NAMES` 加入 `run_memory` 与提示词说明）；`src/cli.ts`（状态目录构造、`buildNotes`、Router/`ToolContext` 注入、工具注册）；`src/serve.ts`（同前）；`src/config.ts`（`run_memory: "allow"`）；`src/index.ts`（导出）。

无存量迁移：`run-memory/` 不存在视为空；首次写入自动建目录；旧 `memory.db`/`sessions/`/`tasks.json` 不受影响。回滚：停止构造/注入 `runMemory` 与注册 `runMemoryTools` 即可，已有 Markdown 文件被忽略（可保留或删除），`instructions.md` 内容不会被自动写入任何其它存储；不会损坏既有记忆/会话。复审触发条件：需要跨进程/多端并发写或 exactly-once 记忆写入时；需要按语义检索/大规模历史时；脱敏漏拦或误伤影响使用时；时间精度/时区/排序成为问题时；需要把指令变成程序约束、或把“已报告”升级为真实送达/已读回执时；真实模型是否遵守指令/避免重复告知需要验收时。

## 证据与验证边界

- 源码锚点：`src/run-memory.ts`（`RunMemoryStore.addInstruction/removeInstruction/recordReported/recordTask/updateProgress/getProgress/listProgress/rebuildIndex/buildContext/sanitizeThreadId/progressFileName`、`runMemoryTool`/`runMemoryTools`）；`src/router.ts`（`resolveNotes`、`emit`、`emitReply`）；`src/router-session.ts`（`ROUTER_PROMPT`、`LOCAL_TOOL_NAMES`）；`src/cli.ts`/`src/serve.ts`（`RunMemoryStore` 与 `runMemoryTools` 接线、`buildNotes`）；`src/config.ts`（`run_memory: "allow"`）；`src/tools.ts`（`ToolContext.runMemory`）。
- 回归：`test/run-memory.test.ts`（42 例，含 1 例按平台条件 `it.skipIf` 的只读目录写入失败用例）覆盖指令增删列/去重/上限/手改兼容、独立于 persona 与时间、已报告记录/排序/裁剪/脱敏/手改、进度状态合并/历史/手动字段不被覆盖/上限与 8 KiB/路径穿越防护、`index.md`、`buildContext` 段顺序/预算/损坏降级/`.corrupt` 备份、`run_memory` 全部 action 与 schema/threadId 绑定/输出上限/权限拒绝、0600/0700 权限与临时文件清理；`test/run-memory-wiring.test.ts`（2 例）覆盖 program 模式每轮注入与自动落盘、llm 模式 RouterSession 注入与已报告、`run_memory` 在本地工具白名单内。均为临时目录、假 LLM/假模型与注入权限，不触碰真实 `~/.pocketagent`。
- 本轮集成验证记录（2026-12-29，集成人实跑，本 ADR 作者未独立重跑产品测试）：`pnpm typecheck` 退出 0；`pnpm test` 45 文件、498 通过 / 2 跳过；`pnpm build:core` 退出 0；`node scripts/batch-probe.mjs` 退出 0（假模型探针）。
- 未验收/不可由上述证据证明：真实模型是否遵守 `instructions.md`、是否真的避免重复告知；真实超长运行下的文件增长与用户手改实践；真实多进程并发写、崩溃/断电/磁盘满/只读文件系统；Windows 下 0600/0700 与只读目录行为（测试对非 Windows 分支有断言，条件用例会跳过）；真实 `~/.pocketagent` 上的升级/回滚演练；其它语言/编码文本与所有凭据形态的脱敏覆盖。临时目录单测证明控制流、文件格式与有界行为，不等于真实环境验收。

## 取代关系与追加勘误

无整体取代。本 ADR 落地 [ADR-0008](ADR-0008-durable-run-inbox-and-outbox-at-least-once.md) 中“不解决记忆进度、没有任务进度文件/独立指令文件/已报告清单”的边界，ADR-0008 的持久 Inbox/Outbox 决定继续有效；与 [ADR-0005](ADR-0005-local-first-state-backends-without-distributed-locks.md) 的本地文件、无分布式锁边界一致；与 [ADR-0009](ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 同期落地并在 CLI/`serve` 共用状态目录，但两者的持久化与恢复互不依赖。ADR-0008 原文保留，并在该文追加 2026-12-29 说明。
