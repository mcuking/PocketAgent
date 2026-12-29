---
id: INC-0002
type: incident
title: Router 声称已派出 Worker 但未调用工具，任务从未创建
status: resolved
date: 2026-12-29
summary: qwen3.8-flash 两度在 Router 回复中声称已派出/已重派 Worker，却未发起 dispatch_worker，任务从未创建；已加程序校验、纠偏重试与诚实兜底及回归，真实模型部署复验未做。
related: [SPEC-0001, ADR-0003]
---

# INC-0002：Router 声称已派出 Worker 但未调用工具，任务从未创建

> 真实运行期观察 + 源码/回归闭环记录。原始运行期日志、会话快照与网关请求记录未入库，下文只引用排查时观测到的事实与字段值；不包含用户原话、密钥或本机绝对路径。

## 影响与症状

- 2026-12-25 19:48:06 与 2026-12-26 22:34:40，Router 两次在面向用户的回复中声称已经派活：第一次是「我已经换档重新派了，等结果出来发你」，第二次是「已派出，任务 `task_1798295694621_903r`（reasoning 档，会话 life）。跑完我把方案发你」。两次实际上都没有创建任务，Worker 从未接到任务，用户一直等待不存在的任务结果。
- 第二次（2026-12-26 22:34）即用户报告「worker 接到任务后还是没有返回结果」的那次。违反 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 的 `DISPATCH-01`（未落地派活声明不得当事实展示）与 Router「说话纪律」中「派完不等于交付」「只有还在跑、没有新信息时才保持安静」的事实前提。
- 影响面是单次会话中的回复与派发：真实的已创建任务、Worker 执行与既有历史未被破坏；但用户会为不存在的工作空等，且会话历史会留下虚假的「已派出」记录。

## 环境与最小复现

- 实际运行环境：macOS 桌面端常驻 PocketAgent 后端，进程启动于 2026-12-26 22:28:14，事件发生时未重启；模型槽位 `fast=codemaker/qwen3.8-flash`、`smart=codemaker/qwen3.8-max`、`reasoning=codemaker/gpt-6.3-astra`；网关协议为 `openai-responses`（本地 CodeMaker Hub 代理转发 `/v1/responses`）。
- 2026-12-26 22:34 的事实时序（本机运行期记录）：
  - 22:34:35.496 用户事件进入 Router 队列并触发一轮模型调用；
  - 22:34:35 网关收到 `POST /v1/responses model=qwen3.8-flash`，22:34:40 完成；`sse=true`，usage 为 `input_tokens=15550, output_tokens=223, reasoning_tokens=97`；
  - 22:34:40.383 助手消息写入 `ui__life.json`（`at=1798295680383`），文本已包含 `task_1798295694621_903r`；
  - `task_1798295694621_903r` 内置时间戳对应 22:34:54.621，比该消息写入时间晚 **14.238 秒**；
  - `tasks.json` 的 mtime 仍是 2026-12-25 19:53:29（上一次真实任务 `task_1798199609907_rb5t` 创建时刻），内容 `[]`；`GET /tasks` 返回 `{"tasks":[],"interrupted":[]}`；
  - 22:34:40–22:34:43 的第二次 `qwen3.8-flash` 调用 input 1230 tokens、请求首段是「已有相关记忆」的记忆提炼提示，属于回复后的记忆提炼，不是 Router 收到工具结果后的二次决策；
  - 进程 `/usage` 只有 `qwen3.8-flash` 2 次调用，`gpt-6.3-astra` 0 次；守护日志在 22:34:40 之后只有定时简报，没有任务创建、回调、Worker 模型错误或派发日志。
- 原始上游响应核对：网关本地请求记录保存的该次 `response_body` 中，`response.completed.response.output` 只有 `reasoning` 与 `message` 两个 item，`function_call` 数量为 0；SSE 事件只含 `output_text`/`reasoning` 增量与对应 `output_item.added/done`。同次 `request_body` 含 29 个工具（包含 `dispatch_worker`）且 `tool_choice: auto`。因此不是客户端丢弃了模型发出的工具调用，而是模型根本没有发出。
- 同类前例：2026-12-25 19:48:06 网关记录同样显示 Router 请求的工具表完整、文本输出含「已经换档重新派了」，但响应中零个 `function_call`，任务表之后也没有新任务；用户 19:53 追问后，Router 调 `list_tasks` 才发现「重派没真正落地」，随后才实际调用 `dispatch_worker`（创建 `task_1798199609907_rb5t`）。该任务后因当时另一个模型映射问题失败，与本次「从未创建」的缺陷不同。
- 离线最小复现：假模型首轮返回 `已派出，任务 task_1798295694621_903r…` 且 `toolCalls: []`；修复前 `runBatch` 会直接把它交给 `deps.reply()` 并结束本轮，不会产生任何任务。修复后的两个新回归用例覆盖了「拦截→纠偏重试→真实派出」与「反复不派→程序诚实提示」两条路径。

## 排查假设 → 根因证据

- **假设 A：任务已创建，Worker 卡住、失败或模型不可用。** 排除：任务表与任务快照均无新任务；无 `gpt-6.3-astra` 调用记录；无 Worker 日志/回调；且任务 id 时间戳晚于回复写入 14 秒，真实 `createTask` 在 `dispatch_worker` 执行时生成，不可能出现在它之前的文本中。此前 `claude-sonnet-5-5` 不在支持列表的映射问题已由模型配置切换处理，属于另一次独立故障。
- **假设 B：模型发出了 `function_call`，但流式解析或网关转发把它丢了。** 排除：网关保存的上游原始响应 `output` 中零个 `function_call`，SSE 事件也只有 reasoning/message 项；若 Router 发出过工具调用，进入工具循环后还会出现第二次模型调用，但 `/usage` 的第二次 `qwen3.8-flash` 调用已由记忆提炼请求（非 SSE、首段为记忆提示）解释。
- **假设 C（根因）：`RouterSession.runBatch` 把模型文本直接当回复，没有用程序事实校验「已派出」声明。** 模型（`qwen3.8-flash`）在长上下文与历史失败叙述影响下，自行编造了近似 `task_<事件时间戳>_<随机>` 的任务 id，并连续写出「已派出」的完成态叙述；由于没有调用工具，程序里没有任何 `dispatched` 记录，但旧逻辑仍原样入库并展示。2026-12-25 19:48:06 已发生过一次同类输出，当时只在下一轮靠 `list_tasks` 偶然发现，没有形成回归保护，12-26 再次出现。
- **引入与范围**：不是本轮新引入；`runBatch` 自「说话即回复」设计起就没有回复事实校验。只影响 Router 对用户的文字确认与派发；不影响已创建任务本身的执行、同会话串行与 Worker 池。真实模型行为是触发条件，缺少程序护栏是能逃逸到用户的机制根因。

## 最小修复与回归保护

- 修复位置：[`src/router-session.ts`](../../../src/router-session.ts) 新增纯函数 `claimsUnlandedDispatch()`，并在 `runBatch` 中改为先执行本步工具调用（`dispatch_worker` 成功后才写 `dispatched`），再校验模型文本：
  - 引用真实形态 `task_<时间戳>_<随机>` 但不在任务表/本轮 `dispatched`，且没有明确说没找到 → 判定为未落地声明；
  - 本轮无真实派活、同会话也无 `running`/`queued` 活跃任务可指代，却声称「已派出」「已经在后台查」「换档重新派了」「任务在跑」等 → 判定为未落地声明；
  - 命中时 **不调用 `deps.reply()`**，丢弃该文本（不进入 `spoken`、不进入 `messages` 的主干、不落盘），向模型消息追加 `system` 纠偏提示 `DISPATCH_CLAIM_REPAIR` 要求重说；最多修复 2 次且受 `routerMaxSteps` 限制；重试用尽由程序发送 `⚠️ 调度校验…` 诚实提示，并带上真实 `dispatched` id（若已有真实任务落地）。
  - `ROUTER_PROMPT` 同步补一句：只有真正发起并成功执行 `dispatch_worker`、拿到工具返回的 `taskId` 后，才能声称已派出，禁止编造 taskId 或替工具宣布结果。
- 回归保护：[`test/router-session.test.ts`](../../../test/router-session.test.ts) 新增 4 个用例——两类真实失败文本识别、真派发/将来意愿/否定/疑问不误伤、拦截后纠偏重试真实派出、反复不派时程序诚实兜底；既有「dispatch_worker 回填 taskId」「派活说明文字保留」「llm 形态派活→回调→统一汇报」用例继续通过，保证真实派发路径不受影响。
- 本轮实际运行（2026-12-29，Asia/Shanghai，仓库工作区）：`pnpm exec vitest run test/router-session.test.ts` 16/16 通过；`pnpm typecheck` 退出 0；`pnpm test` 38 个测试文件，397 通过、2 跳过（共 399）；重编 `dist` 后 `node scripts/batch-probe.mjs` 退出 0——A 单会话 8 条 191ms `同会话重叠=false 按序=true`、B 24 条 371ms `并发峰值=3/3`、C 60 条 121ms `丢弃=0`、D 批处理分摊 N≥4 稳定 2 次。这些是离线假模型与类型检查证据，不是真实模型复验。

## 关闭条件、结论与残余风险

| 预先界定的关闭条件 | 对应版本/环境的回归证据 | 实际结果 |
| --- | --- | --- |
| 根因可核查：真实失败响应零 `function_call`、任务表为空，旧 `runBatch` 无事实校验 | 本机运行期网关/任务/会话/日志观测；[`src/router-session.ts`](../../../src/router-session.ts) 的 `claimsUnlandedDispatch`、`runBatch` | 通过（真实运行期观测，原始运行期文件未入库） |
| 未落地派活声明不再展示给用户，能纠偏重试或由程序诚实兜底 | [`test/router-session.test.ts`](../../../test/router-session.test.ts) 新增 4 个用例，定向 16/16、全量 397 通过 / 2 跳过 | 通过（假模型脚本） |
| 修复后的构建部署到常驻服务，并用真实模型端到端复验一次派发 | 未执行：未重启/重装常驻服务，也未用真实模型重放 | 未执行 |

- **结论**：根因、最小修复与假模型回归成立，状态记为 `resolved` 而非 `closed`；真实模型是否会在纠偏提示后改调工具、以及部署后的端到端行为尚未复验。用户报告时运行中的后端仍是 2026-12-26 启动的旧构建，修复在下次构建/重启后才生效。
- **残余风险**：流式增量 `stream_delta` 在拦截前可能已短暂显示在草稿气泡中，最终正式回复与落盘轨迹为校验后的结果；若模型在修复重试中继续不调用工具，用户会收到诚实校验提示而非真实结果，需要重试或换更可靠的模型；本护栏只覆盖「已派活/任务不存在」声明，不覆盖「已保存记忆」「已启动后台命令」等其他替工具宣布结果的措辞；`qwen3.8-flash` 的工具调用可靠性问题本身未由本修复改变，频发时应考虑调整 Router 模型槽位或上游模型。
- **数据影响**：不存在的 `task_1798295694621_903r` 无法也不需要取消；已有会话记录里旧的虚假「已派出」文本未被改写，但任务表/`GET /tasks` 中没有它，修复后也不会再产生同类虚假记录。

## 时间线（只追加）

| 时间 | 有证据的节点 |
| --- | --- |
| 2026-12-25 19:48:06 | 首次观测同类缺陷：Router 文本称「已经换档重新派了」，上游响应无 `function_call`，未创建任务。 |
| 2026-12-25 19:53:24–29 | 用户追问后，Router 先 `list_tasks` 确认「重派没真正落地」，再真实调用 `dispatch_worker` 创建 `task_1798199609907_rb5t`；该任务随后因另一个 `claude-sonnet-5-5` 模型映射问题失败。 |
| 2026-12-26 22:28:14 | 后端以 `fast=qwen3.8-flash / smart=qwen3.8-max / reasoning=gpt-6.3-astra` 配置重启，进程持续运行。 |
| 2026-12-26 22:34:35–40 | 用户要求调 Worker 调研路线；Router 单次 `qwen3.8-flash` 回复编造 `task_1798295694621_903r` 并称已派出；上游响应零 `function_call`，任务从未创建，用户等待无结果。 |
| 2026-12-29 | 排查确认根因，增加 `DISPATCH-01` 程序校验、纠偏重试与诚实兜底及回归测试；记录 `resolved`，真实部署复验待做。 |
