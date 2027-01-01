---
id: SPEC-0003
type: spec
title: 上下文压缩、个人记忆、模型路由与持久化
status: current
date: 2026-12-29
summary: 按体积压缩、三层个人记忆与检索、跨 Run 记忆 Markdown 文件层、模型分层与容灾、任务/会话原子快照、延迟审批检查点/票据文件及可选状态后端边界。
related: [ADR-0005, ADR-0008, ADR-0009, ADR-0010, IDEA-0001, IDEA-0003, VER-0003]
---

# SPEC-0003：上下文压缩、个人记忆、模型路由与持久化

本文规定会话连续性、个人记忆、模型路由与运行期持久化的现行行为契约：上下文体积控制、三层个人记忆与演化链、跨 Run 记忆 Markdown 文件层、按职责模型路由与容灾、任务/会话原子快照、延迟审批检查点/票据与可选状态后端。`current` 表示约定有效，不表示全部外部环境已验收；源码与实际运行用来检验实现是否满足约定，发现差距应修复代码或明确变更要求，不按缺陷现状降低契约；同域演进原地更新本规格。系统全局地图见[架构蓝图](../architecture/overview.md)，状态后端取舍见 [ADR-0005](../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)，延迟审批与 Run Memory 的长期取舍见 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 与 [ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)，历史阶段验收与未验收边界见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。

## 范围与目标用户结果

- 长会话不爆上下文窗口：早期约定以摘要形态保留，压缩可重复而不会越滚越长，压缩失败也不会把任务搞挂。
- 跨会话记得用户的画像、经历与偏好，同时项目约定不污染其他项目；记忆可查、可改、可擦除、可追溯演化。
- 换模型供应商只改配置；按职责选模；上游瞬时故障可切备选；能查看模型、切换槽位与 Token 用量。
- 进程退出或被杀后，未完成任务以 `interrupted` 保留、会话可恢复；可选用远端状态后端承载任务快照，但不变成分布式系统；延迟审批挂起/已决定的任务由持久检查点与票据恢复（[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)），挂起/审批事件/恢复仍至少一次。
- 跨多次 Run 接续时，长期指令、当前任务进度与已报告摘要以人类可读的 Markdown 文件保存在状态目录 `run-memory/`，每轮注入并自动记录（[ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)）。

非目标：不承诺跨进程/多实例的锁、事务或一致查询；不把历史与记忆搬到远端；不验收真实模型/embedding 供应商的召回质量、计费与配额；不提供多租户或生产级高可用。Run Memory 不做语义检索、不加密、不做完整 DLP，指令只是模型指令层而非程序护栏；不保证模型一定遵守或一定不重复告知。延伸问题记录在 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 与 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)。

## 可观察行为契约

### 1. 上下文压缩：按字符体积判断，先压后留

`src/context.ts` 的 `compactHistory(history, llm, budget)` 与 `DEFAULT_BUDGET` 是唯一压缩实现：

| 项 | 当前值 | 说明 |
| --- | --- | --- |
| `maxChars` | 24,000 | 内联上下文总字符上限；按字符而非精确 token |
| `keepRecent` | 12 | 压缩时要保留的最近原始消息条数 |
| `summaryMaxChars` | 300 | 摘要提示词要求的上限 |
| 保留段自砍线 | `maxChars * 0.7` | `keep` 自身超过该线时继续从最旧端砍，直到只剩 1 条 |

- **体积估算**：`estimateChars()` 累计 `content.length`，图片按每条 1,000 字符计，`tool_calls` 按 JSON 长度计。
- **未超预算**：原样返回且 `compacted: false`，一次模型都不调（绝大多数轮次走这条）。
- **超预算**：先用 `isSummaryMessage()`（判断 `content` 是否以固定前缀 `【早期对话摘要（自动压缩，当作已发生的事实）】` 开头）摘出旧摘要，再排除摘要取最近 `keepRecent` 条为 `keep`、其余为 `older`。若去掉摘要后的消息数不超过 `keepRecent`、或 `older` 为空、或转录为空，则不改写。
- **压缩输入**：旧摘要正文（若有）与 `older` 的转录合并；`renderTranscript()` 只渲染 `user`/`assistant`，每条压平空白并截到 400 字符。摘要指令要求保留四类信息——用户目标与明确偏好/约束、已得结论与关键数据/确认事实、未完成待办与下一步、用户纠正过的错误；允许丢弃客套、被推翻的中间尝试和与结论无关的过程细节。
- **成功结果**：返回 `[摘要头, ...keep]`；摘要头是 `role: "user"`、内容为固定前缀换行加模型摘要。`compacted: true`、`summarized: true`、`dropped` 为被移出的原始条数。因固定前缀被识别，下次压缩会把旧摘要与新段落合并重写，**摘要恒为一条**，不会层层累积。
- **失败退化**：模型抛错或返回空摘要时返回 `keep`（`compacted: true`、`summarized: false`），`dropped` 计入 `older` 与被丢弃的旧摘要；这是保守截断，任务继续而不因压缩失败挂掉。此降级路径**不会**保留旧摘要内容，只是少丢最近若干条。
- **Router 接线**：`src/router.ts` 的 `compactThread(threadId, persist)` 用 `fastLLM()` 调用压缩；仅当确实 `compacted` 时更新内存历史、在非 hidden 任务上调用 `sessions.save()` 回写磁盘，并通过 `onCompact(threadId, { dropped, summarized })` 通知调用方（CLI 打印灰字提示）。`runTask` 在任务开始前调用 `compactThread(task.threadId, !task.hidden)`；传入 `contextBudget: false` 可关闭压缩。任务完成时写入完整历史、不按条数截断，体积控制留给下一次压缩。隐藏子任务会话不落盘，避免污染 `/sessions` 列表。
- **作用边界**：`compactHistory()` 管的是**跨任务**的会话历史（任务开始之前）；单次 Run 的 ReAct 循环内工具输出累积由 `src/agent.ts` 的循环内折叠负责（`compactIntraRunToolOutputs`，默认 48,000 字符预算、保留最近 2 个活跃助手轮、降到 80% 即停，只原地缩短旧 `role: "tool"` 消息的 `content`、绝不删除消息或破坏 `tool_call_id` 配对，见 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 第 1.2 节与 [ADR-0012](../decisions/ADR-0012-intra-run-tool-output-compaction.md)）。两者阈值与触发时机独立，互不调借用对方实现，共用 `estimateChars()` 的字符级粗估。

### 2. 个人记忆：作用域分层与 SQLite 三层库

**作用域视图**（`src/memory.ts` 的 `ScopedMemory`）：逻辑命名空间按 `scopedNamespaces()` 展开为 `project:<name>/<ns>` → `role:<name>/<ns>` → `<ns>`（近的在前）。规则是：写只写最具体一层；读从近到远返回第一个有值项；`all()` 合并三层，同 key 近的覆盖远的。Router 在事件带字符串 `meta.project` 时调用 `setScope(threadId, { project })` 登记并沿用到该会话后续轮次；未登记即全局，**不凭会话名猜项目**（`scopeFor()` 返回已登记作用域或空对象）。`src/memory.ts` 顶部注释仍写「角色 → 项目 → 全局」，与实际代码顺序相反，本文以 `scopedNamespaces()` 与 `test/memory-scope.test.ts` 为准。

**持久化引擎**（`src/memory-store.ts` 的 `PersonalMemoryStore`）：CLI 与 serve 都在状态目录打开 `memory.db`（`node:sqlite`，WAL、`synchronous=NORMAL`），表为 `memories`、`memories_fts`（FTS5）与 `memory_meta`。旧版 `memory/<ns>.json` 不再是现行读写路径：首次启动 `importLegacyJsonDir()` 把旧 JSON 迁入，成功后写 `legacy_json_migrated=1` 标记，之后幂等跳过；单个损坏文件不影响其他文件。旧全局 `user` 命名空间映射为 `persona`，其余映射为 `semantic`，来源记为 `legacy`。

**三层模型**：L1 `persona` 核心画像（身份背景、作息、沟通与输出风格、禁忌、阶段主线）；L2 `episodic` 情景时间轴（经历、决定、复盘、承诺，带发生时间与来源会话）；L3 `semantic` 实体与关系（人物档案、长期偏好、项目约定）。`upsert()` 以 `(layer, scope, key)` 为逻辑键：正文未变时仅刷新时间、置信度与标签并重建 FTS；正文变化时插入新记录并把旧记录标为 `superseded_by = 新 id`，形成可追溯演化链。默认 `list`/`search` 只见 `superseded_by IS NULL` 的生效态；`historyOf()` 可回溯演化链；`forget()` 按 id 或 key 擦除（连同演化链）；`stats()` 统计各层生效条数。

**检索与注入**：`search()` 无查询词时退化为 `list`；有查询时混合 FTS5 BM25（`tokenizeForSearch()` 为中英混合分词：英文/数字连续词，中文双字 bigram 与单字，查询侧去停用词）、向量余弦、时间衰减（`1/(1+ageDays/45)`）、置信度、作用域加成与直接命中加成；`fts = 0` 且 `vecSim < 0.16` 且无直接命中的候选被过滤；同 key 只取最高分并累加 `access_count`；默认 `limit` 夹在 1–50。`buildContextNotes(query, scope, budget)` 先注入 L1 画像（`personaMaxChars` 默认 800 字符预算），再按查询动态召回 L2/L3 非画像条目（`recallLimit` 默认 8；无查询时取最近 4 条），带固定小节标题；无相关记忆不硬塞。

**模型工具与用户入口**：`src/tools.ts` 提供 `memory_search`、`memory_upsert`、`memory_forget`，以及沿用 `remember`/`recall` 回调的 `update_memory`；`memory_search`/`memory_upsert`/`memory_forget` 的默认权限为 `allow`（见 `DEFAULT_CONFIG.permissions`）。CLI 提供 `/persona`、`/memory`（按层列出、`search`、`history`、`add`、`forget`）；HTTP 提供 `GET /persona`、`GET /memories`（`q`/`layer`/`category`/`includeSuperseded`/`limit`/`history`）、`POST /memories`、`DELETE /memories/:id` 与 `POST /memories/forget`。Web 的画像页展示各层统计与「重建语义索引」入口（`apps/web/src/legacy/controller.js`）。

**异步提炼与纠偏**（`src/memory-extractor.ts`）：`MemoryExtractor` 在每轮对话后（`scheduleExchange`）与用户 `steer` 纠偏时（`scheduleSteer`）异步调用 `fast` 模型提炼候选；`shouldAttemptExtraction()` 对过短、斜杠命令与寒暄做程序层快筛；`parseExtractedJson()` 只接受 `persona`/`episodic`/`semantic` 且 key、content 非空的候选，再经 `commitCandidates()` 校验并 `upsert`（`source` 为 `implicit`/`steer`）。提炼结果只是候选，落库仍由程序解析、白名单层与 upsert 规则决定，不把模型输出直接当事实（与 [ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 的「程序护栏、模型只做语义判断」一致）；CLI/serve 退出前 `flush()` 等待在途提炼。模型不可用（如 mock 形态）时不创建提炼器。

**P19 可选远程 embedding**：`MODEL_ROLES` 之外单列 `embedding` 槽位；`ModelHub.embed()` 在未配置该槽位时返回 `null`（**不回退 `smart`**），配置后按主备链调用 `OpenAIEmbeddingsClient`（`POST {baseUrl}/embeddings`，批量、L2 归一化、按 32 条切批）。`PersonalMemoryStore` 通过 `setQueryEmbedder()` 接收查询向量来源，`memory_meta` 记录 `embedding_spec`（默认 `local-hash-128`）与 `embedding_dims`（默认 128）。`primeQueryVector(query)` 预取远程查询向量并按查询字符串缓存在容量封顶（32 项、淘汰最早写入项）的 `primedQueryVectors` Map 中，并发查询各自按键写入互不覆盖；失败或空结果只移除该查询自身的旧缓存项，绝不清空其他查询的缓存。`search()` 与 `buildContextNotes()` 接受显式 `queryVector` 参数——Router、`memory_search` 工具与 `GET /memories` 均先 prime 再显式传递，免共享状态依赖；未传时按查询字符串命中缓存、再降级 `computeLocalEmbedding()`。检索时若某行向量的维度与查询向量不一致或缺失，对该行现场用 `computeLocalEmbedding()` 重算降级，不抛错；远程不可用同样回退本地哈希。`reindexEmbeddings(embedBatch, specName)` 按 32 条一批重算全表 `embedding` 列并更新 spec/dims；远程返回 `null` 或条数不符时抛错，不写半截批次。`POST /memories/reindex` 在未配置 `embedding` 槽位时返回 400 并提示配置方式；`GET /memories/embedding-status` 返回当前 `spec`、`dims`、`remoteConfigured` 与 `remoteSpec`。

### 3. 跨 Run 记忆文件层（Run Memory）

`src/run-memory.ts` 的 `RunMemoryStore` 在 `<stateDir>/run-memory/` 下维护四类人类可读的 UTF-8 Markdown 文件，用来把“无法重新查到”的信息带过多次 Run：用户长期指令、已报告摘要、每会话任务进度与自动索引。它独立于 `memory.db` 三层个人记忆、`sessions/` 会话历史与 `tasks.json`；不参与 persona/自动提炼，也不改变权限、准入门槛或预算。长期取舍见 [ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)。

**文件与格式。**

- `instructions.md`：`# 用户指令 · 每次 Run 必须遵守`，每行 `- [ins_N] 文本`；不存时间/来源。`addInstruction()` 折叠空白、剥掉误输入的前导列表符号，空文本拒绝，单条按码点最多 500 字符、最多 50 条；规范化后完全重复不重复写入并返回已有 id；新 id 取现有 `ins_N` 最大序号加一。`removeInstruction()` 按 id → 规范化文本 → 1 起始序号匹配。解析兼容手写 `- 文本`、`*`/`+` 列表、自定义 `[id]`、无标题列表与 `>` 引用行；缺 id 自动补 `ins_N` 并避开显式 id。指令不参与 persona/自动提炼，也不自动写入 `memory.db`。
- `reported.md`：`# 已报告清单 · 避免重复告知`，按 `## <threadId>` 分节，每行 `- YYYY-MM-DD HH:mm · [kind] 文本`；兼容无时间/无 kind 手写条目（无时间视为最旧）。`recordReported(threadId, text, meta)` 折叠空白、按码点截到 200 字符、空文本忽略；与同一 thread 上一条记录完全相同则跳过；每 thread 保留最近 30 条、全局最多 300 条（按 `at` 淘汰最旧，等时按写入顺序）；kind 归一化并限 24 字符；文本以 `[` 开头且无 kind 时写入转义 `\[`。`listReported(threadId?, limit?)` 按时间升序（等时保持记录顺序），`limit` 取最近 N 条但仍升序返回。时间只保存到分钟（本地时间字符串，无时区/秒），无时间手写条目 `at = 0` 视为最旧。
- `progress/<thread>.md`：`# 任务进度 · <threadId>`；元数据行 `- 更新时间`、`- 当前目标`、`- 状态`、`- 任务 ID`、`- 模型档位`、`- 来源会话`、`- 结果摘要`、`- 自动下一步`；小节 `## 已完成`、`## 下一步`（手动）、`## 备注`、`## 历史任务`（旧→新，最多 5 条）。`recordTask(task)`：同一 task id 幂等合并（不新增历史；goal/result 仅在提供时更新，空 result 清除结果摘要；modelTier/originThreadId 仅在提供时更新）；新 task id 把旧“当前任务”快照移入历史（同 id 去重）并成为当前任务；`done`/`failed` 仍保留为当前任务（带结果摘要）直到下一个任务到来；隐藏子任务不记录。`updateProgress(threadId, patch)` 只覆盖显式字段：`goal`/`status`/`summary` 设置或空串清除；`done`/`next`/`notes` 为替换语义（传 `[]` 清空，省略保持）；`next` 只维护手动下一步。`recordTask` 永不覆盖手动维护的 done/next/notes；自动下一步由 status 实时推导（running → 继续执行当前任务；queued → 等待调度；blocked/waiting/approval → 等待用户审批/确认；failed/error → 说明原因并调整重试），读取时不采信文件里的旧值，展示时排在手写 next 之前。
- `index.md`：自动生成概览（更新时间、指令条数、进度会话数及最多 20 个会话的状态/更新时间/目标/下一步、已报告会话/条数及最多 20 个会话），不重复正文；每次成功的指令/进度/已报告写入后 `rebuildIndex()` 刷新，也可显式调用；索引不参与注入判定，不作为数据源。
- 进度文件名：简单安全 id（`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` 且不以 `.` 结尾、不含 `..`）直接用 `<threadId>.md`；其它 id 清洗为 `[A-Za-z0-9._-]`、前导点转 `_`、截 48 字符并加 8 位 SHA-1 内容哈希后缀；`progressFilePath()` 二次校验解析结果仍在 `progress/` 内。threadId 折叠空白、空值归 `default`、最多 120 字符。

**上限与裁剪。** 进度字段：goal/result 各 300 字、status 32 字、taskId 80 字、modelTier 32 字、originThreadId 64 字；done 最多 12 条×160 字、手动 next 最多 8 条×160 字、notes 最多 8 条×240 字；历史任务每项 goal 120 字/result 180 字/status 24 字，最多 5 条；列表去重并截断。整份进度文件压到 UTF-8 不超过 `MAX_PROGRESS_BYTES = 8 KiB`：每次从当前字节占用最大的列表丢一条（历史/已完成/备注丢最旧、下一步丢末尾），最后才对元数据做极端兜底截短。

**读盘、原子写与权限。** 全部同步 `fs`、无内存缓存、每次现读盘。读 ENOENT 视为空；其他读失败、非法 UTF-8、含 NUL、结构无法识别（非空文件无任何可识别标记）降级为空段并记 `lastError`，绝不抛错阻断 Run。写入：同目录唯一临时文件（`${file}.${pid}.${random}.tmp`，`wx`、0600）→ fsync → chmod 0600 → rename → 再 chmod 0600；目录 `mkdirSync(..., { recursive: true, mode: 0o700 })`（仅新建时）；失败清理临时文件、不动原文件并抛错，由公开方法捕获记 `lastError`；成功写入后 `lastError` 清空，`lastBackupPath` 记录最近备份。坏文件不立即覆盖，下一次写入前先改名备份为 `<file>.corrupt`（已有备份则用 `<file>.corrupt.<clock>` 或再加序号，不覆盖旧备份）；备份失败则放弃本次写入、原始内容保留。非 POSIX 文件系统 chmod 失败不阻断落盘。单文件写入原子，不是跨文件事务；无跨进程锁，同一状态目录多进程写为 last-writer-wins。

**脱敏与隐私。** 所有落盘的指令/已报告/进度文本先过 `normalizeInline()`：去控制字符、折叠空白、trim，并用启发式模式替换 `sk-…`、`ghp_/gho_/ghu_/ghs_/ghr_…`、`xox[abprs]-…`、`AKIA/ASIA…`、`Bearer <token>`、`api_key/access_token/secret/password/passwd/token` 赋值、`/Users/…`、`/home/…`、`/root/…`、`C:\Users\…` 为 `[凭据已脱敏]`/`[本机路径已脱敏]`；错误信息把 `rootDir` 替换为 `<run-memory>`。这是轻量启发式，不是完整密钥扫描或 DLP；不保证拦截所有凭据形态，也可能误伤正常文本；文件不加密，`.corrupt` 备份保留原始内容；不保存凭据是使用约定。

**每轮注入 `buildContext(threadId?, opts?)`。** 固定顺序：`【用户指令 · 每次运行必须遵守】` → `【跨 Run 索引】` → `【当前会话任务进度】` → `【已报告清单 · 避免重复告知】`；默认总字符预算 `RUN_MEMORY_CONTEXT_BUDGET = 2800`（含标题与换行，`budgetChars` 可覆盖并夹在 40–20 000）。优先级与裁剪：指令最高，按完整条目纳入、绝不截断指令正文，放不下的剩余条数给省略说明；当前进度只取当前 thread 且有实质内容时渲染，存在已报告条目时最多占“指令之后剩余预算”的 55%（`min(avail, max(120, floor(avail*0.55)))`）；已报告只注入当前 thread 最近 8 条、每条预览 ≤120 字，带固定引言“以下内容已告知用户；除非用户追问或信息有更新，不要原样重复发送：”，从新到旧尽量塞入、输出保持正序；索引最低优先级，用剩余预算选择最完整候选，放不下就省略。空存储/无任何内容返回 `[]`，不产生空标题；只注入当前 thread 的进度与已报告，不按 query 猜 thread、不跨会话注入正文（`query` 当前仅预留）；`threadId` 省略时只可能返回不含正文的索引统计；任何读取/解析/渲染异常降级为空段或 `[]` 并记 `lastError`；`joinedLength > budget` 时保险返回 `[]`。

**Router/CLI/serve 接线。** `RouterOptions.runMemory` 可选；`Router.resolveNotes(query, threadId)` 在 `notesProvider` 存在时取 provider 结果，否则取 `memoryStore.buildContextNotes(query, scope)` 与技能目录，然后总是追加 `runMemory.buildContext(threadId, { query })`（try/catch，失败不影响调度）；`RouterSession` 每批经 `deps.notes(query, threadId)` 注入系统消息；Worker 任务在 `runTaskExclusive` 把 `resolveNotes(task.goal, task.threadId)` 放进 `runOpts.notes`。CLI 另用 `buildNotes(query, threadId)`（`memoryStore.buildContextNotes` + `runMemory.buildContext`）供 `plan()` 与手动重跑。CLI 与 `serve` 都在 `<stateDir>/run-memory` 构造 store，传给 `Router` 与 `ToolContext.runMemory`，并 `toolRegistry.registerAll(runMemoryTools)`；`ROUTER_PROMPT` 增加 `run_memory` 说明。文件不存在视为空，首次写入自动建目录。

**双层长期指令去重。** instructions.md 的「用户指令」与 `memory.db` L1 persona 的「用户核心画像」都可能注入同一句沟通规则，造成两节重复。两侧各有一道程序防线：① 提炼侧——`MemoryExtractorOptions.listInstructions`（可选，CLI/`serve` 接入 `() => runMemory.listInstructions().map((i) => i.text)`）把已有 run_memory 指令列表附进提炼提示，要求模型对已被 instructions.md 覆盖的沟通规则输出 `[]`，不再重复写入 L1 persona；读取失败降级为无列表，不阻断提炼。② 注入侧——`Router.resolveNotes()` 在 `memoryStore` 与 `runMemory` 同时存在时，以 `runMemory.listInstructions()` 的规范化文本集合（折叠空白、剥前导列表符号，与指令写入规范化同形）为过滤条件，把「用户核心画像」小节中规范化后完全相同的条目剔除；小节被剔空时连标题一起省略。注入侧只按精确匹配过滤，不做模糊去重；指令读取失败时不过滤，保持原有注入行为。

**自动记录钩子。** `Router.emit(task)` 对非 `hidden` 任务每次状态广播调用 `runMemory.recordTask({ id, threadId, goal, status, result, updatedAt, modelTier?, originThreadId? })`（同 id 幂等）；`Router.emitReply(threadId, text, reasoning?)` 在终态回复统一出口调用 `runMemory.recordReported(threadId, text, { kind: "reply", at })`。两处都用 try/catch 吞掉失败，不阻断状态广播、持久化或用户收到回复，只记 `lastError`。`onError` 的错误提示也经 `emitReply`，会以 `kind: "reply"` 摘要进入 `reported.md`；`recordReported` 只表示“助理层面已发出”，不是用户已读回执。隐藏任务不记录（投机任务在 hidden 期间不记录；被 adopt 转正后的 `emit` 会按普通任务记一次进度，但 adopt 不补发 `emitReply`）；个人记忆提炼不进入本层。

**`run_memory` 工具。** 单工具多动作：`instructions_list`、`instruction_add`、`instruction_remove`、`progress_get`、`progress_update`、`reported_list`、`reported_add`；`threadId` 只从 `ToolContext.threadId` 取（schema 不暴露，忽略模型传入的 `threadId`），空值归 `default`。`instructions_list` 默认最多 50 条；`reported_list` 默认 10、最大 30；`progress_update` 接受 `goal`/`status`/`summary`/`done`/`next`/`notes` 至少一项并校验类型；`instruction_remove` 接受 id 或 text。主要输出经 `boundedToolOutput()` 压到 2000 字符（超长截断并标注），参数校验错误直接返回明确短中文错误文本，不抛异常；`ctx.runMemory` 未注入返回“跨 Run 记忆未接入”。`runMemoryTools` 不放进 `ALL_TOOLS`，只由 CLI/`serve` 显式 `registerAll(runMemoryTools)` 接入；工具仍走 `PermissionManager`（默认 `DEFAULT_CONFIG.permissions.run_memory = "allow"`，可改 `ask`/`deny`）与审计。`index.ts` 导出 `RunMemoryStore` 与 `runMemoryTools`。

**边界与未覆盖。** 无跨进程锁/版本比较/合并（last-writer-wins）；钩子写入 best-effort，磁盘失败可能丢一次更新；数据文件与 `index.md` 之间非原子，崩溃窗口会让索引短暂过期；手改兼容仅限可识别结构，重写会规范化并丢弃注释/自定义标题/未知字段，无法识别的非空文件备份为 `.corrupt` 后按空处理；时间分钟精度、无时区；脱敏启发式、不加密；指令仅为模型指令层，不改变权限/预算/准入，不保证模型遵守；`reported.md` 不是送达/已读回执；真实模型、真实多进程并发与崩溃/断电环境未验收。详见 [ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)。

### 4. 模型路由：ModelHub、角色槽位与容灾

- **Provider 与协议**：`src/llm.ts` 用原生 `fetch` 实现 `openai-completions`（`/chat/completions`）、`openai-responses`（`/responses`）、`anthropic-messages`（`/messages`），支持多模态图片内容块与 `reasoning` 流式回调；`src/models.ts` 的 `ModelHub` 合并 `config.json` 的 `models.providers`/`models.roles` 与从 `DEEPSEEK_API_KEY`/`OPENAI_API_KEY`/`ANTHROPIC_API_KEY` 推导的环境配置，密钥用 `apiKey` 或 `apiKeyEnv` 引用，不写进仓库。
- **角色**：`fast`、`smart`、`reasoning`、`vision`、`local`，另有独立的 `embedding`。槽位可写单个 `<provider>/<model>` 或主备链数组。未显式配置的非 `smart` 角色在 `resolveChainForRole()` 中回退到 `smart` 链；`smart` 未配置且存在默认 provider 时取首个模型兜底；完全没有可用密钥时使用显式 `MockFallbackLLM` 以便离线启动与单测，不伪装成真实模型。
- **动态发现**：`ModelHub.discoverModels()` 请求各 provider 的 `GET /models` 并与本地配置元数据合并；远端不支持或超时则温和降级到本地列表，不阻断交互。
- **容灾**：只在上游瞬时故障时切到链中下一个模型——HTTP 404/408/409/429/5xx、部分可重试的 400 诊断（如模型不可用/容量耗尽），以及网络类错误、超时与 `AbortError`；调用方主动 abort 不重试。明确指模型标识无效的 400 立即 fail-fast，不拿备选掩盖配置错误；流式路径只在尚未开始吐字前允许切换。每次切换递增 `fallbacksFromHere` 并触发 `onFallback`。Router、任务事件与 `/sync` 记录**实际尝试**的模型（`lastAttemptedModel`），不把链首模型记成执行者。
- **用量**：按 `provider/model` 统计 `calls`、`errors`、`fallbacksFromHere`、输入/输出/总 Token 与平均延迟；`getUsage()` 汇总 `totalCalls`/`totalErrors`/`totalFallbacks` 与 `byModel`。Token 来自供应商响应的 `usage`，缺失不虚构；用量只用于本进程内观测，不是账单对账。
- **入口**：CLI `/models`（`refresh` 触发远端目录）、`/model`（查看、绑定当前会话、切换角色槽位、`reset`）、`/usage`；HTTP `GET /models`（`refresh=1`/`provider`）、`POST /model`（带 `thread` 绑会话，或带 `role`+`model` 改全局槽位并保存配置）、`GET /usage`；以及 P14 的 `/providers` 管理接口（细节见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)）。Router 的常驻调度、摘要压缩、拆单与记忆提炼等使用 `forRole("fast")` 视图，任务按 `modelTier` 选档；切换模型不改变权限、预算与工具边界。

### 5. 持久化：任务快照、会话文件与可选状态后端

**任务快照**（`src/tasks.ts`）：`FileTaskStore` 在每次任务状态变化时以 `.tmp` + `rename` 原子写 `tasks.json`，只保留 `queued`/`running`/`interrupted` 的任务；`loadInterrupted()` 把读到的任务一律映射为 `interrupted`，文件损坏或不存在时返回空数组；未处理的 `interrupted` 项会持续留在后续快照中，不会被下一次 `save()` 写没；`clear()` 删除文件。CLI 启动时播报未完成任务，`/retry <序号>` 或 `POST /retry` 按序重跑（细节见 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)）。快照只存恢复所需的最小字段，不含对话全文。

**会话文件**（`src/sessions.ts`）：`FileSessionStore` 一会话一文件 `sessions/<thread>.json`，只保留 `role` 为 `user`/`assistant` 且 `content` 为字符串的消息对象（工具中间态不落盘；对象上的 `reasoning`、`at` 等附加字段随对象保留）；先写 `.tmp` 再 `rename`，写失败不影响当前会话继续使用；`load()` 对损坏或缺失文件返回空历史；`list()` 按更新时间倒序给出元信息；`remove()` 删除文件。Router 另以 `ui__<thread>` 为键把带 `reasoning`/`at` 的 UI 转录写入同一会话存储（`appendTranscript()`），因此深度思考内容随会话落盘、刷新或跨端后可经 `/sync` 与会话导出重新展示；模型上下文用的主干历史（`trunkOnly()`）仍只保留 user/assistant 文本。归档/重命名/删除等客户端会话生命周期由 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) 与 Router 的会话接口承担，`archived-sessions.json` 属该层。

**状态后端**（`src/state.ts`、`src/tasks.ts` 的 `StateTaskStore`，取舍见 [ADR-0005](../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)）：

- `StateBackend` 只有 `get`/`put`/`delete`/`list(prefix)` 四个动作。`FileBackend` 以不可逃逸的相对路径落盘并 `.tmp` + `rename`；`HttpBackend` 以 `GET/PUT/DELETE {baseUrl}/state?key=...` 与 `GET ?prefix=...`（返回 `{ keys }`）访问远端，可选 `POCKETAGENT_STATE_TOKEN` 作为 Bearer，默认 10 秒超时；`MemoryBackend` 仅进程内。
- `openBackend({ stateUrl, token, root })`：`POCKETAGENT_STATE_URL` 非空则 `HttpBackend`，否则 `FileBackend`。**不做自动发现**，也不从其他配置来源推断。
- CLI 与 serve 启动时都会调用 `openBackend()`；`FileBackend` 的构造会创建 `state/` 目录，但在 `stateBackend.kind === "file"` 时任务快照仍使用 `FileTaskStore(tasks.json)`，该本地后端对象不参与快照写入（`state/` 只是空目录）。仅当配置了远端 URL 才改用 `StateTaskStore`，并在构造 Router 之前 `await hydrate()`；远端 `tasks/snapshot.json`（key 固定为 `tasks/snapshot.json`）只在写回发生时出现。**当前只有任务快照走状态后端**；会话、个人记忆、日程、审计等仍直接读写本地状态目录。
- `StateTaskStore.save()` 同步更新内存快照并排一次后台刷写（write-behind）；`flush()` 可等待刷写完成，CLI 的 `/exit`/`/quit` 退出流程会 `await taskStore.flush()`，而 serve 停机、Ctrl+C 关闭与强杀路径未显式等待最后一次刷写；远端读失败视为无快照，远端写失败被吞掉并等待下一次状态变化重试；`loadInterrupted()` 返回内存中的最近快照并统一标记 `interrupted`；`clear()` 删除远端 key。

**当前运行期状态目录**（默认 `~/.pocketagent`，`POCKETAGENT_HOME` 可覆盖）以源码为准，主要包括：`config.json`、`.env`（0600）、`sessions/`、`archived-sessions.json`、`tasks.json`、`schedules.json`、`memory.db`（旧 `memory/*.json` 仅作为一次性迁移输入）、`todos.db`、`audit.jsonl`、`router-inbox.json`（持久 Run Inbox）、`outbox.json`（主动外推 Outbox）、`approvals.json`（仅 pending 的 deferred 审批票据；blocking 与已决定票据不落盘）、`deferred.json`（延迟审批 ReAct 检查点）、`run-memory/`（`instructions.md`、`reported.md`、`index.md`、`progress/<thread>.md`）、`tunnel.json`/`tunnel.log`、`state/`（仅本地状态后端路径）等；`config.json`/`.env`/隧道的写入语义见 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md)，外部集成设置见 [SPEC-0004](SPEC-0004-proactive-butler-and-external-integrations.md)；`router-inbox.json`/`outbox.json` 见 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md#event-inbox-contract) 与 [SPEC-0004](SPEC-0004-proactive-butler-and-external-integrations.md#outbox-contract)；`approvals.json`/`deferred.json` 的语义与恢复边界见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) `DEFER-01`、[SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 3.1 与 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)。运行期状态不得写回仓库；测试使用临时目录与注入隔离，不读写宿主机真实 `~/.pocketagent`。

## 失败、并发与恢复语义

- 压缩失败或空摘要降级为截断，不阻塞任务；降级路径丢弃旧摘要内容，且没有可用模型时只能截断。压缩结果先写内存再尝试落盘；落盘失败时本进程仍可继续，重启后按磁盘旧历史重新处理。
- `ScopedMemory` 只保证「就近覆盖」的读语义，不提供跨层删除或迁移；修改全局层不会清除项目层旧值。`PersonalMemoryStore` 的幂等刷新与演化链在同一 SQLite 连接内执行；`reindexEmbeddings()` 每批用事务提交，失败时已提交批次保留，而 `embedding_spec`/`embedding_dims` 仅在首批成功后更新，可能留下部分重算的过渡态，需重跑 reindex 收口。
- 模型容灾只覆盖配置链内的瞬时错误；所有备选失败时返回最后一次错误，不无限重试；不保证退款、配额或跨供应商账务一致。
- 快照的原子写只保单个文件不出现半截 JSON；`tasks.json`、`sessions/*.json`、`memory.db`、`schedules.json` 与 `config.json` 之间**没有跨文件事务**，进程在多次写入之间被杀可能让任务、会话与记忆处于不同步的时点。`approvals.json`、`deferred.json` 与 `run-memory/` 下各 Markdown 文件同样是单文件原子写（0600/0700、损坏备份、无跨进程锁），与任务/会话/记忆之间没有跨文件事务：例如检查点与票据分开落盘，崩溃窗口可能出现“票据在而检查点缺”或反之，由 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 3.1 的启动恢复按重放/孤儿/过期失败关闭处理；同一状态目录被两个进程同时写是 last-writer-wins。
- **Run Memory 的失败/并发边界。** 读写全部同步、无缓存、每次读盘；单进程内读-改-写靠 Node 单线程串行，但**没有跨进程锁/版本比较/合并**，多进程或用户手改与自动写入并发时可能丢失一次更新。`recordTask`/`recordReported`/`addInstruction`/`removeInstruction`/`updateProgress` 的写盘失败被吞掉并记入 `lastError`，不会回滚内存（也无内存缓存），后续读取仍以磁盘为准；钩子失败不影响任务/回复，但那次进度/已报告会缺失。数据文件写入成功后、`index.md` 重建前崩溃会让索引短暂过期；`index.md` 是派生文件。读取遇到非法 UTF-8/NUL/不可识别结构按空段降级并记 `lastError`，下一次写入前备份 `.corrupt`（备份失败则放弃写入）。时间只到分钟、无时区；脱敏为启发式、文件不加密；手改只兼容可识别结构，重写会规范化并丢弃未识别内容。指令注入只是模型指令层，不改变程序护栏，也不保证模型遵守或避免重复告知。
- `StateTaskStore` 是写回而非同步落库：崩在刷写前可能丢最后一次快照；多个实例同时写同一远端快照时后写覆盖先写，没有锁、版本比较或合并。`hydrate()` 必须先于 Router 构造完成，否则启动时看不到上次的活。远端状态后端不承载历史与记忆，也不提供查询、事务或分布式协调（[IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)）。
- 不宣称跨重启恢复一般正在执行中的任务：重启把残留的 `running`/`queued` 任务标为 `interrupted` 等人决定是否重跑，不自动续跑。**延迟审批是显式例外**：挂起为 `blocked` 的任务、已决定未恢复的任务由 `deferred.json` 检查点与 `approvals.json` 票据在启动时恢复同一任务（[SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 3.1、[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)）；恢复仍是至少一次，`JobManager` 作业表不落盘、跨重启的作业结果无法补投；恢复与普通任务一样不保证跨进程锁或恰好一次。

## 验收与未覆盖

- 可重跑回归（Vitest，离线、临时目录或内存注入）：`test/context.test.ts`（体积估算、固定前缀幂等、未超预算零模型调用、空摘要/抛错退化、保留段自砍）、`test/compact-live.test.ts`（真实模型压缩验收，未设置 `DEEPSEEK_API_KEY` 时自动跳过）、`test/memory-scope.test.ts`（项目→角色→全局顺序、只写最具体层、就近覆盖）、`test/persona-memory.test.ts`（30 条记忆召回、演化链与 `historyOf`/`forget`、旧 JSON 迁移、异步提炼与纠偏、工具/HTTP 闭环）、`test/p19-embeddings.test.ts`（协议、embedding 槽位不回退 `smart`、零字面重合召回、reindex、维度不等降级；使用本地 Mock `/embeddings`）、`test/models.test.ts`（三协议、503 降级与用量、Router 分槽位、HTTP 端点）、`test/model-routing-receipts.test.ts`（坏模型 400 fail-fast、真实尝试模型回执）、`test/state.test.ts`（文件/内存后端、key 逃逸、切换、远端 hydrate/flush）、`test/tasks.test.ts`（快照只留未完成、重启标 `interrupted`、损坏容错、中断项保留、retry/abort）、`test/run-inbox.test.ts`/`test/outbox.test.ts`（持久收件箱/发件箱，归 SPEC-0001/SPEC-0004）。
- 跨 Run 记忆与延迟审批文件回归：`test/run-memory.test.ts`（42 例，含 1 例按平台条件 `it.skipIf` 的只读目录写入失败用例）覆盖指令增删列/去重/上限/手改兼容、已报告记录/排序/裁剪/脱敏/手改、进度状态合并/历史/手动字段不被覆盖/上限与 8 KiB/路径穿越防护、`index.md`、`buildContext` 段顺序/预算/损坏降级/`.corrupt` 备份、`run_memory` 全部 action 与 schema/threadId 绑定/输出上限/权限拒绝、0600/0700 权限与临时文件清理；`test/run-memory-wiring.test.ts`（2 例）覆盖 program 每轮注入与自动落盘、llm 模式 RouterSession 注入/已报告/本地工具白名单；`test/deferred-approval.test.ts`（21 例）与 `test/deferred-liveness.test.ts`（1 例）覆盖 `approvals.json`/`deferred.json` 的持久化、损坏备份、跨重启/孤儿/过期恢复、权限复核、同会话串行与恢复不阻塞 RouterSession。本轮（2026-12-29）集成人实跑 `pnpm typecheck` 退出 0、`pnpm test` 45 文件 498 通过 / 2 跳过、`pnpm build:core` 退出 0、`node scripts/batch-probe.mjs` 退出 0（假模型探针）；本规格文档更新未重跑产品测试。
- 验证边界：上述测试以 Mock 模型、`MemoryBackend`/临时文件或回环 HTTP 为主，证明控制流与契约，不证明真实供应商质量、真实 embedding 召回效果或跨机器状态一致性。Run Memory 的 42 + 2 例使用临时目录、假 LLM/假模型与注入权限，不触碰真实 `~/.pocketagent`；不证明真实模型遵守指令/避免重复告知、真实多进程并发写、真实崩溃/断电/磁盘满/只读文件系统、Windows 下 0600/0700 与只读目录行为、所有凭据形态的脱敏覆盖。延迟审批的 21 + 1 例使用临时目录、假 LLM、注入时钟/短超时与回环 HTTP；不证明真实进程强杀/断电恢复、真实 5 分钟等待、真机跨网审批、真实长任务或 `JobManager` 跨重启恢复，测试中的“恰好执行一次”仅限构造场景。真实模型验收（真实网关多模型协同、真实多轮跨重启、真实模型自然语言排程等）只有历史记录，来源为迁移前 `docs/ROADMAP.md` 的 P2/P8/P9/P10 条目，属**历史证据，非本轮执行**，汇总见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。
- 未覆盖/待验证：真实远程状态后端服务与多实例并发写同一快照、断网/超时下的 `StateTaskStore` 行为与快照丢失窗口；端侧 daemon、状态全量远端化；真实 embedding 供应商（OpenAI、硅基流动 bge-m3、Ollama 等）的召回质量、维度切换、批量限额与费用；模型容灾在真实网关限流或长流式中断下的表现、计费对账与输出质量；`compact-live.test.ts` 依赖外部模型与密钥，常规离线运行会跳过，不应计为已执行。Run Memory 的真实环境同样未验收：真实模型是否遵守指令/避免重复告知、真实多进程并发写（无跨进程锁）、真实 `~/.pocketagent` 升级/回滚、手改实践与损坏恢复演练、时间精度/时区与脱敏边界；延迟审批的真实进程强杀/断电、真实长任务、真机审批与 `JobManager` 跨重启恢复未验收，恢复为至少一次；详见 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 与 [ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)。相关方向记录在 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 与 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)。
