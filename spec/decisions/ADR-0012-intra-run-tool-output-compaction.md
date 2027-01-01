---
id: ADR-0012
type: adr
title: 长 ReAct 循环内原地折叠早期超长工具输出
status: accepted
date: 2026-12-30
summary: 在 runAgent 主循环每轮模型调用前，按 48,000 字符预算对早期超长 role:"tool" 消息原地缩短 content（保留最近 2 个活跃助手轮、逐条折叠、降到 80% 即停），严格保持消息条数与 tool_call_id 配对不变，以兼容 OpenAI/Anthropic 协议与 ADR-0009 延迟审批检查点恢复；代价是折叠后旧工具输出只剩头尾片段，模型需要细节时须按偏移量重新读取。
related: [SPEC-0002, SPEC-0003, ADR-0009]
---

# ADR-0012：长 ReAct 循环内原地折叠早期超长工具输出

> 本决定由 IDEA-0005 施工单 P2-2 落地沉淀，针对长任务循环内 `tool` 输出累积爆小窗口模型上下文的问题作出长期取舍；不虚构历史评审记录，日期取决定落地日。

## 背景、驱动因素与边界

[SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md) 的 ReAct 循环只有「单次」工具输出截断（`MAX_TOOL_OUTPUT = 8000`，`job_output` 单段最多 20,000 字），而单次运行（Run）的循环没有总预算：`src/agent.ts` 的 `runAgent()` 每轮把工具结果以 `role: "tool"` 消息持续压入 `messages`，一个连续调用 8 次工具、每次输出 8,000 字符的任务会累积约 6.4 万字符，再叠加系统提示、历史与助手消息，长任务中途很容易超出小窗口（fast/本地）模型的上下文上限，表现为 API 直接报错或模型遗忘早期已确认的事实。

[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md) 的 `compactHistory()` 解决的是**跨任务**的会话历史压缩（摘要、按体积判断、重写早期对话），作用于任务开始之前；它不覆盖「同一次 Run 的循环内」这一段累积。循环内若等任务结束再压缩，爆窗口早已发生。

已经成立、本决定不改变或只做扩充的边界：

- **跨任务压缩机制不动。** `compactHistory()` 的阈值、摘要幂等与失败降级路径原样保留；本决定只在 `runAgent()` 循环内增加一道独立的体积闸门，两者作用时机与对象互不重叠。
- **ADR-0009 延迟审批检查点继续整体有效。** `DeferredResumeState.messages` 保存的是「截止挂起时刻」的完整模型上下文，恢复时不重拼 system/history/goal。本决定只原地缩短 `role: "tool"` 消息的 `content` 字符串：消息条数、`assistant.tool_calls` 与 `tool.tool_call_id` 的一一对应绝不被删除或改写，因此检查点里已折叠的消息在恢复后仍是合法的 OpenAI/Anthropic 协议序列，挂起与恢复路径的既有行为不变。
- **失败关闭不削弱。** 折叠是纯本地字符串改写，不产生审批票据、不调用模型、不触碰权限闸门；`MAX_TOOL_OUTPUT` 单次截断照旧先生效。
- **零新增依赖。** 体积估算复用 `src/context.ts` 的 `estimateChars()`，不引入分词器或新运行时依赖。

## 备选方案及取舍

### 备选 A：保持现状，只靠单次 8,000 字截断

零改动；但长任务循环内累积无上限，小窗口模型在第八、九轮后必爆，属于已核实的结构性缺口（IDEA-0005 第 3 类第 45 条），不能当作默认。淘汰。

### 备选 B：循环内直接删除最早的 tool 消息或整条摘要

删除消息会破坏 `assistant.tool_calls` 与 `tool.tool_call_id` 的一一配对，OpenAI 与 Anthropic 接口立即返回 HTTP 400 协议错误；且延迟审批检查点（`DeferredResumeState.messages`）若包含被删的引用，恢复时会直接崩溃。用模型做循环内摘要则引入额外模型调用与失败路径，违背「压缩失败绝不让任务挂掉」的既有取舍。淘汰。

### 备选 C：原地缩短早期超长 tool 消息 content（选中）

只改写旧 `role: "tool"` 对象的 `content` 字符串，保留头尾片段与明确的折叠标记；消息条数、顺序与 `tool_call_id` 配对原样保持，协议与检查点恢复天然兼容。折叠标记告知模型「原长与按偏移量重读」的出口（`job_output` 的 `offset`/`limit`、`read_file` 分段等），信息可再获取而非彻底丢失。

## 决定

1. **触发与阈值。** `runAgent()` 主循环在每轮调用 `llm.streamChat` / `llm.chat` 之前调用纯函数 `compactIntraRunToolOutputs(messages, maxChars, keepRecentAssistantTurns)`：用 `estimateChars(messages)` 粗估总字符，未超过 `maxChars`（默认 `48_000`）直接返回 0 不动手。
2. **保护区。** 找出所有带 `tool_calls?.length` 的 `assistant` 消息下标，最后 `keepRecentAssistantTurns` 轮（默认 2 轮）及其后的全部消息属于「近期活跃轮」，完全不动——最近两轮的工具结果是模型当前决策的直接依据，折叠它们等于打断正在进行的推理。
3. **逐条折叠。** 从最早的消息向后扫描保护区之前的 `role === "tool"` 消息：仅当 `typeof m.content === "string" && m.content.length > 1200` 且尚未带折叠标记（`【早期工具输出已折叠`）时，保留头 400 字与尾 300 字，原地替换为 ``【早期工具输出已折叠（原长 ${原长} 字符，需要细节请按偏移量重新读取）】\n${head}\n…\n${tail}``；每折叠一条重新判断总字符，降到 `maxChars * 0.8` 以下即停止，避免一次把上下文压得过狠。
4. **防呆红线。** 严禁删除 `messages` 数组中的任何元素；严禁删除或修改 `assistant.tool_calls` 或 `tool.tool_call_id`；只允许修改旧 `role: "tool"` 对象的 `content` 字符串。任何破坏配对的改动都会同时击穿模型 API 协议与 ADR-0009 检查点恢复。
5. **可配置。** `AgentRunOptions` 增加可选 `intraRunMaxChars?: number`（默认 `48_000`）与 `keepRecentToolRounds?: number`（默认 `2`），供不同窗口规模的模型或测试场景覆盖。

## 后果

### 正面与获得的能力

- 长任务循环内上下文体积有界：超过 48,000 字符预算后，早期超长工具输出被自动折叠到 80% 水位线以下，小窗口模型不再因累积输出而爆窗。
- 协议与恢复零风险：消息条数与 `tool_call_id` 配对不变，OpenAI/Anthropic 接口不报错；延迟审批检查点保存与恢复的都是合法消息序列，折叠可安全发生在挂起之前或之后。
- 信息可找回：折叠标记保留原长并指引「按偏移量重新读取」，配合 `job_output`/`read_file` 的分段读取能力，模型需要细节时可再取，不是永久丢失。
- 零模型调用、零新增依赖：纯字符串改写，失败面最小；`intraRunMaxChars` 与 `keepRecentToolRounds` 可按模型窗口调整。

### 负面、成本与残余风险

- **折叠是有损的。** 被折叠的旧工具输出只剩头 400 字与尾 300 字，若模型后续需要中段细节而未按指引重新读取，结论质量可能下降；这是用「可找回性」换「体积有界」的代价，不保证模型一定会重读。
- **估算是字符级而非 token 级。** 沿用 `estimateChars()` 的保守粗估（中文约 1 token/字、英文约 4 字符/token），不同模型分词器下实际 token 占用有偏差；48,000 是按小窗口模型取的保守值，不是精确上限。
- **不解决跨任务历史膨胀。** 循环内折叠只管当前 Run 的 `messages`；会话历史的跨任务压缩仍归 `compactHistory()`，两者阈值独立调整。
- **对小于 1,200 字的短输出不动手。** 大量中等长度（如每条 1,000 字）的工具结果累积也可能超预算，本决定不为它们折叠；需要时调低 `intraRunMaxChars` 触发更早干预。

## 落地状态、迁移与复审触发条件

已落地：`src/agent.ts`（`compactIntraRunToolOutputs()` 纯函数、`AgentRunOptions.intraRunMaxChars`/`keepRecentToolRounds`、主循环每轮模型调用前触发）；`test/agent.test.ts` 新增连续 8 轮 7,500 字工具输出的折叠与 `tool_call_id` 配对完整性用例；`test/deferred-approval.test.ts` 新增折叠后触发 ask 延迟审批挂起并恢复、上下文与配对完好的用例。

迁移：纯增量行为，无存量状态迁移；默认阈值对所有既有调用方生效，可通过 `AgentRunOptions` 显式覆盖。回滚：把 `intraRunMaxChars` 设为极大值即等价关闭，消息序列不受历史折叠影响（已折叠的 content 留在内存与检查点里，是可读文本，不阻塞任何路径）。

复审触发条件：接入真实小窗口模型后 48,000 阈值被证明偏高或偏低时；出现模型因折叠丢失关键中段信息且不会按偏移量重读的事故时；需要按 token 精确计量或分模型阈值时；大量中等长度输出成为主要膨胀来源时。

## 证据与验证边界

- 源码锚点：`src/agent.ts`（`compactIntraRunToolOutputs`、`runAgent` 主循环）、`src/context.ts`（`estimateChars`）。
- 回归：`test/agent.test.ts`（连续 8 轮 7,500 字输出：早期 tool 消息被折叠在预算内、最近 2 轮未动、`tool_call_id` 配对完整）；`test/deferred-approval.test.ts`（折叠发生后 ask 挂起并恢复，检查点上下文与配对完好）。均为临时目录、假 LLM 与依赖注入，不触碰真实 `~/.pocketagent`。
- 未验收：真实小窗口模型在 48,000 字符阈值下的实际上下文表现、真实模型按折叠标记重新读取细节的稳定性、不同分词器下字符估算与 token 占用的偏差。

## 取代关系与追加勘误

无整体取代。本决定与 [ADR-0009](ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 的检查点机制兼容（只原地改写 `role: "tool"` 消息的 `content`，不动配对结构），并扩充 [SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md) 的循环内体积闸门与 [SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md) 的上下文压缩体系描述，不改变它们既有条款。
