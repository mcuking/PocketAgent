---
id: ADR-0011
type: adr
title: RouterSession 按会话拆分调度主干并在 serve 下改用非阻塞本地工具护栏
status: accepted
date: 2026-12-30
summary: 把常驻调度会话的单一 router 主干文件按会话拆分为 router__<threadId>，default 会话一次性兼容迁移旧 router 文件，删除/重命名会话同步清理；serve 下调度层本地工具改为 nonBlockingAsk 无副作用预判，ask 级工具直接回引导文案派给 Worker，不再走 5 分钟阻塞审批，也绝不产生孤儿 deferred 票据。代价是磁盘会话文件增多、旧单主干文件不再更新。
related: [ADR-0009, SPEC-0001, SPEC-0005]
---

# ADR-0011：RouterSession 按会话拆分调度主干并在 serve 下改用非阻塞本地工具护栏

> 本决定由 IDEA-0005 施工单 P2-1 落地沉淀，针对本轮观察到的两个真实运维缺陷（跨话题主干串味、serve 调度层审批队头阻塞）作出长期取舍；不虚构历史评审记录，日期取决定落地日。

## 背景、驱动因素与边界

[ADR-0009](ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 之后，Worker 的 `ask` 级工具在 `serve` 下挂起为 deferred 票据并保存 ReAct 检查点，不再占住 Worker；但常驻调度会话（`RouterSession`）自身仍有两个未解决的形态问题：

1. **单一主干文件跨话题串味。** `RouterSession` 把全部会话（`#work`、`#life`、`default`）的主干历史写进同一个 `router.json` 会话文件。模型在 `#life` 的批次里能看到 `#work` 的问答；`compactHistory` 摘要也把不同话题压在一起，摘要互相污染；用户删除 `#work` 会话时，它在调度主干里的问答无法单独剥离——主干是全量共享的，只能整份保留。
2. **调度层本地工具的 5 分钟队头阻塞。** ADR-0009 第 12 条让 `RouterSession` 的本地工具显式传 `approvalMode: "blocking"` 走 `blockingApproval`（`serve` 配的是 `ApprovalBroker.request()`）。一张票据最长挂 5 分钟；`RouterSession` 是全局唯一事件队列的唯一消费者，它一阻塞，这期间进来的所有会话事件全部排队，违背“审批等待期间其它会话仍可推进”的 always-on 目标。

已经成立、本决定不改变或只做扩充的边界：

- **ADR-0009 继续整体有效。** 本决定不取代 ADR-0009，只扩充其第 12 条中“调度层本地工具”这一小段：Worker 的 deferred 挂起/检查点/审批事件恢复路径原样保留；CLI 的终端阻塞审批、旧 `request()` 语义、`--deny-ask` 失败关闭均不变。
- **失败关闭不削弱。** `serve` 下 nonBlockingAsk 对 ask 级工具是直接拒绝执行并回引导文案，不是放行；`deny` 策略照旧拒绝；危险命令黑名单与 `always` 已放行的会话桶照旧生效。没有任何路径绕过 `PermissionManager`。
- **本地文件、单进程、零新增依赖。** 主干拆分沿用 `SessionStore` 既有接口，不引入新存储、新格式或新运行时依赖。
- **调度主干不是用户会话。** `router__*` 文件是内部调度状态，不进 Web/移动端会话侧栏（`GET /sessions` 继续过滤），不承诺给用户直接浏览。

## 备选方案及取舍

### 备选 A：保持单一 `router` 主干 + 阻塞审批

零改动；但跨话题串味随会话增多越来越严重，删除会话永远剥不干净；`serve` 下任意一次调度层 ask 都把全局队列堵到 5 分钟超时。这两个问题已在本轮实跑中观察到，不能再当作默认。淘汰。

### 备选 B：主干按会话逻辑切分但仍写同一文件（按 thread 字段过滤）

可以避免 `compactHistory` 跨话题摘要，但单文件仍混存全部会话内容，删除会话仍需重写整份文件且容易丢数据；文件体积也只增不减，违背“一个会话一个 JSON 文件”的既有存储形态。淘汰。

### 备选 C：按会话拆分 `router__<threadId>` 主干 + serve 下 nonBlockingAsk 引导（选中）

- 主干文件按会话物理隔离：`#work` 与 `#life` 的调度历史与 `compactHistory` 摘要互不污染，删除/重命名会话可同步物理清理；
- `default` 会话一次性读取迁移旧 `router` 文件，旧文件保留不删，升级无数据丢失；
- `serve` 下调度层本地工具改为无副作用预判：ask 级工具不调任何审批钩子、不产生孤儿票据，直接回引导文案让模型 `dispatch_worker` 派给后台 Worker 发起授权并执行——授权路径复用 ADR-0009 已验证的 deferred 检查点机制，而不是再造一套。

## 决定

1. **按会话拆分调度主干。** `RouterSession` 的单一 `private messages` 改为 `private trunks = new Map<string, ChatMessage[]>()`；新增 `trunkKey(targetThread?)`：`threadId !== "router"` 的自定义会话沿用自身键（兼容单测）；默认部署下 `"default"` 会话用 `router__default`，其余会话用 `router__<targetThread>`。`loadMessages(query, targetThread)` 与 `runBatch` 末尾的 `sessions.save(...)` 均按 `trunkKey(targetThread)` 读写，内存缓存与磁盘文件都按会话隔离。
2. **default 会话兼容迁移。** `router__default` 在磁盘不存在、但存在历史遗留 `router` 文件时，一次性读出旧主干迁移到 `router__default`（迁移检测每进程只做一次）；旧 `router` 文件保留不删、不再更新，列表过滤继续忽略它。
3. **删除/重命名联动。** 新增 `RouterSession.deleteThreadTrunk(threadId)` 与 `renameThreadTrunk(from, to)`，由 `Router.deleteSession()` / `Router.renameSession()` 同步调用：删除会话物理清除对应调度主干文件，重命名会话把主干迁到新键。
4. **内部主干不进侧栏。** `Router.listSessionSummaries()` 在既有 `threadId === "router"` 过滤之外，增加 `threadId.startsWith("router__")` 过滤；内部调度主干绝不出现在 `GET /sessions` 与 Web/移动端会话列表。
5. **serve 下 nonBlockingAsk。** `RouterSessionDeps.tools` 增加可选 `nonBlockingAsk?: boolean`；`serve` 经 `RouterOptions.routerNonBlockingAsk` 置 `true`，CLI 保持 `false`（终端原地 y/n 审批不受影响）。为 `true` 时 `runLocalTool()` 不传 `approvalMode: "blocking"`，改为无副作用预判：`deny` 策略直接回拒绝；策略既非 `allow` 又不在 `listSessionAllowed(threadId)` 内的 ask 级工具，**不调用任何审批钩子**（`serve` 的主钩子是 `approvals.defer()`，一调就会产生一张没有检查点可挂起的孤儿 pending 票据），直接返回固定引导文案“需要用户授权：调度层不直接阻塞等待审批，请调用 dispatch_worker 将该操作派给后台 Worker 发起授权并执行”。`allow` 策略或本会话已放行的工具仍经 `PermissionManager.check()` 过闸（该路径不触发审批钩子），危险命令黑名单照旧拦截。

## 后果

### 正面与获得的能力

- `#work` / `#life` / `default` 的调度主干物理隔离，跨话题串味与摘要污染消除；删除会话能真正剥离其在调度层的历史，重命名会话历史跟随。
- `serve` 下调度层不再被单次审批阻塞 5 分钟：ask 级工具调用立即返回引导文案，全局事件队列持续推进；授权统一走 Worker 的 deferred 路径（有检查点、可恢复、审批事件回持久 Inbox），没有第二套语义。
- CLI 行为零变化；旧部署升级时 `default` 主干自动迁移，无手工步骤；不新增运行时依赖。

### 负面、成本与残余风险

- **磁盘会话文件增多。** 每个有调度交互的会话多一个 `router__<threadId>` 文件；文件只写不重读全目录（default 迁移检测每进程一次 `list()`），增长量级与会话数一致，可接受。
- **旧 `router` 文件成为只读遗留。** 升级后它不再更新也不被读取（迁移后走新键），靠过滤保证不出现在侧栏；清理需手工删除，本决定不提供自动清理。
- **引导依赖模型配合。** nonBlockingAsk 只保证“不产生孤儿票据、不阻塞”，模型是否按引导改派 `dispatch_worker` 不被程序保证（与 DISPATCH-01 的既有边界一致：程序兜底事实，不保证模型采纳提示）。
- **`always` 放行桶按会话记账。** 调度层 ask 工具在 serve 下不再询问，也就不再新增 `sessionAllow`；已有放行仍生效，跨重启清空边界不变。
- **多进程写同一状态目录仍是 last-writer-wins**（沿用 ADR-0005/ADR-0008 边界），本决定不引入跨进程锁。

## 落地状态、迁移与复审触发条件

已落地：`src/router-session.ts`（`trunks`/`trunkKey`/default 一次性迁移/`deleteThreadTrunk`/`renameThreadTrunk`/`nonBlockingAsk` 预判）；`src/router.ts`（`listSessionSummaries` 过滤 `router__`、`deleteSession`/`renameSession` 联动、`RouterOptions.routerNonBlockingAsk` 透传）；`src/serve.ts`（`routerNonBlockingAsk: true`）；`test/router-session.test.ts` 新增按会话隔离、迁移、联动、侧栏过滤与 nonBlockingAsk 用例。

迁移：`router__default` 不存在而旧 `router` 存在时自动一次性迁移；其余会话无历史文件可迁，从空主干开始。回滚：恢复单主干实现即可，已拆分的 `router__*` 文件被忽略（可保留或手工删除），旧 `router` 文件未被修改。

复审触发条件：调度主干需要跨进程合并或检索时；`router__*` 文件增长需要自动清理策略时；真实模型频繁无视 nonBlockingAsk 引导、需要程序级自动转派时；CLI 也需要非阻塞审批形态时。

## 证据与验证边界

- 源码锚点：`src/router-session.ts`（`trunkKey`、`loadMessages`、`runBatch`、`deleteThreadTrunk`、`renameThreadTrunk`、`runLocalTool`）、`src/router.ts`（`listSessionSummaries`、`deleteSession`、`renameSession`、`ensureRouterSession`）、`src/serve.ts`（`routerNonBlockingAsk`）。
- 回归：`test/router-session.test.ts` 覆盖按会话独立读写与摘要隔离、旧 `router` 迁移、删除/重命名联动、`listSessionSummaries` 不含 `router__` 前缀、nonBlockingAsk 返回引导文案且不产生 pending 票据；`test/run-inbox.test.ts` 主干键断言同步更新。均为临时目录、假 LLM 与注入权限，不触碰真实 `~/.pocketagent`。
- 未验收：真实模型按引导改派 Worker 的稳定性、真实长运行下 `router__*` 文件增长与手工清理实践、真实多端并发删除/重命名会话的时序。

## 取代关系与追加勘误

无整体取代。本决定扩充 [ADR-0009](ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 第 12 条的调度层审批策略（serve 下由阻塞改为非阻塞引导），ADR-0009 其余决定（Worker deferred 挂起、检查点、审批事件恢复）继续有效；与 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 的主干落盘条款、[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md) 的权限护栏条款保持一致并同步更新。
