---
id: SPEC-0003
type: spec
title: 上下文压缩、个人记忆、模型路由与持久化
status: current
date: 2026-12-27
summary: 按体积压缩、三层个人记忆与检索、模型分层与容灾、任务/会话原子快照及可选状态后端边界。
related: [ADR-0005, IDEA-0001, IDEA-0003, VER-0003]
---

# SPEC-0003：上下文压缩、个人记忆、模型路由与持久化

本文规定会话连续性、个人记忆、模型路由与运行期持久化的现行行为契约：上下文体积控制、三层个人记忆与演化链、按职责模型路由与容灾、任务/会话原子快照与可选状态后端。`current` 表示约定有效，不表示全部外部环境已验收；源码与实际运行用来检验实现是否满足约定，发现差距应修复代码或明确变更要求，不按缺陷现状降低契约；同域演进原地更新本规格。系统全局地图见[架构蓝图](../architecture/overview.md)，状态后端取舍见 [ADR-0005](../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)，历史阶段验收与未验收边界见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。

## 范围与目标用户结果

- 长会话不爆上下文窗口：早期约定以摘要形态保留，压缩可重复而不会越滚越长，压缩失败也不会把任务搞挂。
- 跨会话记得用户的画像、经历与偏好，同时项目约定不污染其他项目；记忆可查、可改、可擦除、可追溯演化。
- 换模型供应商只改配置；按职责选模；上游瞬时故障可切备选；能查看模型、切换槽位与 Token 用量。
- 进程退出或被杀后，未完成任务以 `interrupted` 保留、会话可恢复；可选用远端状态后端承载任务快照，但不变成分布式系统。

非目标：不承诺跨进程/多实例的锁、事务或一致查询；不把历史与记忆搬到远端；不验收真实模型/embedding 供应商的召回质量、计费与配额；不提供多租户或生产级高可用。延伸问题记录在 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 与 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)。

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

### 2. 个人记忆：作用域分层与 SQLite 三层库

**作用域视图**（`src/memory.ts` 的 `ScopedMemory`）：逻辑命名空间按 `scopedNamespaces()` 展开为 `project:<name>/<ns>` → `role:<name>/<ns>` → `<ns>`（近的在前）。规则是：写只写最具体一层；读从近到远返回第一个有值项；`all()` 合并三层，同 key 近的覆盖远的。Router 在事件带字符串 `meta.project` 时调用 `setScope(threadId, { project })` 登记并沿用到该会话后续轮次；未登记即全局，**不凭会话名猜项目**（`scopeFor()` 返回已登记作用域或空对象）。`src/memory.ts` 顶部注释仍写「角色 → 项目 → 全局」，与实际代码顺序相反，本文以 `scopedNamespaces()` 与 `test/memory-scope.test.ts` 为准。

**持久化引擎**（`src/memory-store.ts` 的 `PersonalMemoryStore`）：CLI 与 serve 都在状态目录打开 `memory.db`（`node:sqlite`，WAL、`synchronous=NORMAL`），表为 `memories`、`memories_fts`（FTS5）与 `memory_meta`。旧版 `memory/<ns>.json` 不再是现行读写路径：首次启动 `importLegacyJsonDir()` 把旧 JSON 迁入，成功后写 `legacy_json_migrated=1` 标记，之后幂等跳过；单个损坏文件不影响其他文件。旧全局 `user` 命名空间映射为 `persona`，其余映射为 `semantic`，来源记为 `legacy`。

**三层模型**：L1 `persona` 核心画像（身份背景、作息、沟通与输出风格、禁忌、阶段主线）；L2 `episodic` 情景时间轴（经历、决定、复盘、承诺，带发生时间与来源会话）；L3 `semantic` 实体与关系（人物档案、长期偏好、项目约定）。`upsert()` 以 `(layer, scope, key)` 为逻辑键：正文未变时仅刷新时间、置信度与标签并重建 FTS；正文变化时插入新记录并把旧记录标为 `superseded_by = 新 id`，形成可追溯演化链。默认 `list`/`search` 只见 `superseded_by IS NULL` 的生效态；`historyOf()` 可回溯演化链；`forget()` 按 id 或 key 擦除（连同演化链）；`stats()` 统计各层生效条数。

**检索与注入**：`search()` 无查询词时退化为 `list`；有查询时混合 FTS5 BM25（`tokenizeForSearch()` 为中英混合分词：英文/数字连续词，中文双字 bigram 与单字，查询侧去停用词）、向量余弦、时间衰减（`1/(1+ageDays/45)`）、置信度、作用域加成与直接命中加成；`fts = 0` 且 `vecSim < 0.16` 且无直接命中的候选被过滤；同 key 只取最高分并累加 `access_count`；默认 `limit` 夹在 1–50。`buildContextNotes(query, scope, budget)` 先注入 L1 画像（`personaMaxChars` 默认 800 字符预算），再按查询动态召回 L2/L3 非画像条目（`recallLimit` 默认 8；无查询时取最近 4 条），带固定小节标题；无相关记忆不硬塞。

**模型工具与用户入口**：`src/tools.ts` 提供 `memory_search`、`memory_upsert`、`memory_forget`，以及沿用 `remember`/`recall` 回调的 `update_memory`；`memory_search`/`memory_upsert`/`memory_forget` 的默认权限为 `allow`（见 `DEFAULT_CONFIG.permissions`）。CLI 提供 `/persona`、`/memory`（按层列出、`search`、`history`、`add`、`forget`）；HTTP 提供 `GET /persona`、`GET /memories`（`q`/`layer`/`category`/`includeSuperseded`/`limit`/`history`）、`POST /memories`、`DELETE /memories/:id` 与 `POST /memories/forget`。Web 的画像页展示各层统计与「重建语义索引」入口（`apps/web/src/legacy/controller.js`）。

**异步提炼与纠偏**（`src/memory-extractor.ts`）：`MemoryExtractor` 在每轮对话后（`scheduleExchange`）与用户 `steer` 纠偏时（`scheduleSteer`）异步调用 `fast` 模型提炼候选；`shouldAttemptExtraction()` 对过短、斜杠命令与寒暄做程序层快筛；`parseExtractedJson()` 只接受 `persona`/`episodic`/`semantic` 且 key、content 非空的候选，再经 `commitCandidates()` 校验并 `upsert`（`source` 为 `implicit`/`steer`）。提炼结果只是候选，落库仍由程序解析、白名单层与 upsert 规则决定，不把模型输出直接当事实（与 [ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 的「程序护栏、模型只做语义判断」一致）；CLI/serve 退出前 `flush()` 等待在途提炼。模型不可用（如 mock 形态）时不创建提炼器。

**P19 可选远程 embedding**：`MODEL_ROLES` 之外单列 `embedding` 槽位；`ModelHub.embed()` 在未配置该槽位时返回 `null`（**不回退 `smart`**），配置后按主备链调用 `OpenAIEmbeddingsClient`（`POST {baseUrl}/embeddings`，批量、L2 归一化、按 32 条切批）。`PersonalMemoryStore` 通过 `setQueryEmbedder()` 接收查询向量来源，`memory_meta` 记录 `embedding_spec`（默认 `local-hash-128`）与 `embedding_dims`（默认 128）。检索时若某行向量的维度与查询向量不一致或缺失，对该行现场用 `computeLocalEmbedding()` 重算降级，不抛错；远程不可用同样回退本地哈希。`reindexEmbeddings(embedBatch, specName)` 按 32 条一批重算全表 `embedding` 列并更新 spec/dims；远程返回 `null` 或条数不符时抛错，不写半截批次。`POST /memories/reindex` 在未配置 `embedding` 槽位时返回 400 并提示配置方式；`GET /memories/embedding-status` 返回当前 `spec`、`dims`、`remoteConfigured` 与 `remoteSpec`。

### 3. 模型路由：ModelHub、角色槽位与容灾

- **Provider 与协议**：`src/llm.ts` 用原生 `fetch` 实现 `openai-completions`（`/chat/completions`）、`openai-responses`（`/responses`）、`anthropic-messages`（`/messages`），支持多模态图片内容块与 `reasoning` 流式回调；`src/models.ts` 的 `ModelHub` 合并 `config.json` 的 `models.providers`/`models.roles` 与从 `DEEPSEEK_API_KEY`/`OPENAI_API_KEY`/`ANTHROPIC_API_KEY` 推导的环境配置，密钥用 `apiKey` 或 `apiKeyEnv` 引用，不写进仓库。
- **角色**：`fast`、`smart`、`reasoning`、`vision`、`local`，另有独立的 `embedding`。槽位可写单个 `<provider>/<model>` 或主备链数组。未显式配置的非 `smart` 角色在 `resolveChainForRole()` 中回退到 `smart` 链；`smart` 未配置且存在默认 provider 时取首个模型兜底；完全没有可用密钥时使用显式 `MockFallbackLLM` 以便离线启动与单测，不伪装成真实模型。
- **动态发现**：`ModelHub.discoverModels()` 请求各 provider 的 `GET /models` 并与本地配置元数据合并；远端不支持或超时则温和降级到本地列表，不阻断交互。
- **容灾**：只在上游瞬时故障时切到链中下一个模型——HTTP 404/408/409/429/5xx、部分可重试的 400 诊断（如模型不可用/容量耗尽），以及网络类错误、超时与 `AbortError`；调用方主动 abort 不重试。明确指模型标识无效的 400 立即 fail-fast，不拿备选掩盖配置错误；流式路径只在尚未开始吐字前允许切换。每次切换递增 `fallbacksFromHere` 并触发 `onFallback`。Router、任务事件与 `/sync` 记录**实际尝试**的模型（`lastAttemptedModel`），不把链首模型记成执行者。
- **用量**：按 `provider/model` 统计 `calls`、`errors`、`fallbacksFromHere`、输入/输出/总 Token 与平均延迟；`getUsage()` 汇总 `totalCalls`/`totalErrors`/`totalFallbacks` 与 `byModel`。Token 来自供应商响应的 `usage`，缺失不虚构；用量只用于本进程内观测，不是账单对账。
- **入口**：CLI `/models`（`refresh` 触发远端目录）、`/model`（查看、绑定当前会话、切换角色槽位、`reset`）、`/usage`；HTTP `GET /models`（`refresh=1`/`provider`）、`POST /model`（带 `thread` 绑会话，或带 `role`+`model` 改全局槽位并保存配置）、`GET /usage`；以及 P14 的 `/providers` 管理接口（细节见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)）。Router 的常驻调度、摘要压缩、拆单与记忆提炼等使用 `forRole("fast")` 视图，任务按 `modelTier` 选档；切换模型不改变权限、预算与工具边界。

### 4. 持久化：任务快照、会话文件与可选状态后端

**任务快照**（`src/tasks.ts`）：`FileTaskStore` 在每次任务状态变化时以 `.tmp` + `rename` 原子写 `tasks.json`，只保留 `queued`/`running`/`interrupted` 的任务；`loadInterrupted()` 把读到的任务一律映射为 `interrupted`，文件损坏或不存在时返回空数组；未处理的 `interrupted` 项会持续留在后续快照中，不会被下一次 `save()` 写没；`clear()` 删除文件。CLI 启动时播报未完成任务，`/retry <序号>` 或 `POST /retry` 按序重跑（细节见 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)）。快照只存恢复所需的最小字段，不含对话全文。

**会话文件**（`src/sessions.ts`）：`FileSessionStore` 一会话一文件 `sessions/<thread>.json`，只保留 `role` 为 `user`/`assistant` 且 `content` 为字符串的消息对象（工具中间态不落盘；对象上的 `reasoning`、`at` 等附加字段随对象保留）；先写 `.tmp` 再 `rename`，写失败不影响当前会话继续使用；`load()` 对损坏或缺失文件返回空历史；`list()` 按更新时间倒序给出元信息；`remove()` 删除文件。Router 另以 `ui__<thread>` 为键把带 `reasoning`/`at` 的 UI 转录写入同一会话存储（`appendTranscript()`），因此深度思考内容随会话落盘、刷新或跨端后可经 `/sync` 与会话导出重新展示；模型上下文用的主干历史（`trunkOnly()`）仍只保留 user/assistant 文本。归档/重命名/删除等客户端会话生命周期由 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) 与 Router 的会话接口承担，`archived-sessions.json` 属该层。

**状态后端**（`src/state.ts`、`src/tasks.ts` 的 `StateTaskStore`，取舍见 [ADR-0005](../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)）：

- `StateBackend` 只有 `get`/`put`/`delete`/`list(prefix)` 四个动作。`FileBackend` 以不可逃逸的相对路径落盘并 `.tmp` + `rename`；`HttpBackend` 以 `GET/PUT/DELETE {baseUrl}/state?key=...` 与 `GET ?prefix=...`（返回 `{ keys }`）访问远端，可选 `POCKETAGENT_STATE_TOKEN` 作为 Bearer，默认 10 秒超时；`MemoryBackend` 仅进程内。
- `openBackend({ stateUrl, token, root })`：`POCKETAGENT_STATE_URL` 非空则 `HttpBackend`，否则 `FileBackend`。**不做自动发现**，也不从其他配置来源推断。
- CLI 与 serve 启动时都会调用 `openBackend()`；`FileBackend` 的构造会创建 `state/` 目录，但在 `stateBackend.kind === "file"` 时任务快照仍使用 `FileTaskStore(tasks.json)`，该本地后端对象不参与快照写入（`state/` 只是空目录）。仅当配置了远端 URL 才改用 `StateTaskStore`，并在构造 Router 之前 `await hydrate()`；远端 `tasks/snapshot.json`（key 固定为 `tasks/snapshot.json`）只在写回发生时出现。**当前只有任务快照走状态后端**；会话、个人记忆、日程、审计等仍直接读写本地状态目录。
- `StateTaskStore.save()` 同步更新内存快照并排一次后台刷写（write-behind）；`flush()` 可等待刷写完成，CLI 的 `/exit`/`/quit` 退出流程会 `await taskStore.flush()`，而 serve 停机、Ctrl+C 关闭与强杀路径未显式等待最后一次刷写；远端读失败视为无快照，远端写失败被吞掉并等待下一次状态变化重试；`loadInterrupted()` 返回内存中的最近快照并统一标记 `interrupted`；`clear()` 删除远端 key。

**当前运行期状态目录**（默认 `~/.pocketagent`，`POCKETAGENT_HOME` 可覆盖）以源码为准，主要包括：`config.json`、`.env`（0600）、`sessions/`、`archived-sessions.json`、`tasks.json`、`schedules.json`、`memory.db`（旧 `memory/*.json` 仅作为一次性迁移输入）、`todos.db`、`audit.jsonl`、`tunnel.json`/`tunnel.log`、`state/`（仅本地状态后端路径）等；`config.json`/`.env`/隧道的写入语义见 [SPEC-0006](SPEC-0006-tunnel-docker-and-cloud-node.md)，外部集成设置见 [SPEC-0004](SPEC-0004-proactive-butler-and-external-integrations.md)。运行期状态不得写回仓库；测试使用临时目录与注入隔离，不读写宿主机真实 `~/.pocketagent`。

## 失败、并发与恢复语义

- 压缩失败或空摘要降级为截断，不阻塞任务；降级路径丢弃旧摘要内容，且没有可用模型时只能截断。压缩结果先写内存再尝试落盘；落盘失败时本进程仍可继续，重启后按磁盘旧历史重新处理。
- `ScopedMemory` 只保证「就近覆盖」的读语义，不提供跨层删除或迁移；修改全局层不会清除项目层旧值。`PersonalMemoryStore` 的幂等刷新与演化链在同一 SQLite 连接内执行；`reindexEmbeddings()` 每批用事务提交，失败时已提交批次保留，而 `embedding_spec`/`embedding_dims` 仅在首批成功后更新，可能留下部分重算的过渡态，需重跑 reindex 收口。
- 模型容灾只覆盖配置链内的瞬时错误；所有备选失败时返回最后一次错误，不无限重试；不保证退款、配额或跨供应商账务一致。
- 快照的原子写只保单个文件不出现半截 JSON；`tasks.json`、`sessions/*.json`、`memory.db`、`schedules.json` 与 `config.json` 之间**没有跨文件事务**，进程在多次写入之间被杀可能让任务、会话与记忆处于不同步的时点。
- `StateTaskStore` 是写回而非同步落库：崩在刷写前可能丢最后一次快照；多个实例同时写同一远端快照时后写覆盖先写，没有锁、版本比较或合并。`hydrate()` 必须先于 Router 构造完成，否则启动时看不到上次的活。远端状态后端不承载历史与记忆，也不提供查询、事务或分布式协调（[IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)）。
- 不宣称跨重启恢复正在执行中的任务：重启只把残留任务标为 `interrupted` 等人决定是否重跑，不自动续跑。

## 验收与未覆盖

- 可重跑回归（Vitest，离线、临时目录或内存注入）：`test/context.test.ts`（体积估算、固定前缀幂等、未超预算零模型调用、空摘要/抛错退化、保留段自砍）、`test/compact-live.test.ts`（真实模型压缩验收，未设置 `DEEPSEEK_API_KEY` 时自动跳过）、`test/memory-scope.test.ts`（项目→角色→全局顺序、只写最具体层、就近覆盖）、`test/persona-memory.test.ts`（30 条记忆召回、演化链与 `historyOf`/`forget`、旧 JSON 迁移、异步提炼与纠偏、工具/HTTP 闭环）、`test/p19-embeddings.test.ts`（协议、embedding 槽位不回退 `smart`、零字面重合召回、reindex、维度不等降级；使用本地 Mock `/embeddings`）、`test/models.test.ts`（三协议、503 降级与用量、Router 分槽位、HTTP 端点）、`test/model-routing-receipts.test.ts`（坏模型 400 fail-fast、真实尝试模型回执）、`test/state.test.ts`（文件/内存后端、key 逃逸、切换、远端 hydrate/flush）、`test/tasks.test.ts`（快照只留未完成、重启标 `interrupted`、损坏容错、中断项保留、retry/abort）。
- 验证边界：上述测试以 Mock 模型、`MemoryBackend`/临时文件或回环 HTTP 为主，证明控制流与契约，不证明真实供应商质量、真实 embedding 召回效果或跨机器状态一致性。真实模型验收（真实网关多模型协同、真实多轮跨重启、真实模型自然语言排程等）只有历史记录，来源为迁移前 `docs/ROADMAP.md` 的 P2/P8/P9/P10 条目，属**历史证据，非本轮执行**，汇总见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。
- 未覆盖/待验证：真实远程状态后端服务与多实例并发写同一快照、断网/超时下的 `StateTaskStore` 行为与快照丢失窗口；端侧 daemon、状态全量远端化；真实 embedding 供应商（OpenAI、硅基流动 bge-m3、Ollama 等）的召回质量、维度切换、批量限额与费用；模型容灾在真实网关限流或长流式中断下的表现、计费对账与输出质量；`compact-live.test.ts` 依赖外部模型与密钥，常规离线运行会跳过，不应计为已执行。相关方向记录在 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 与 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)。
