# PocketAgent 规格站使用说明

这里是 PocketAgent 的伴生工程记录站，也是人与编码 Agent 共享的公共黑板。它把“为什么这样决定、试过哪些方向、哪里出过问题、这次到底验证了什么”写在仓库里，让知识能跨会话、跨接手人、跨模型保留下来，并随代码一起演进。

## 唯一真源与边界

- **唯一真源是 Git 管理的 Markdown。** 规格、模板、校验器、测试和代码在同一仓库、同一次 review、同一个交付中演进；没有额外的站点服务、数据库、同步任务或外部 tracker。
- **公共黑板，不是某个 Agent 的记忆。** 聊天记录、上下文压缩和进程内状态都不是团队资产。下一位维护者只读仓库，就应能找回目标、约束、取舍和证据。
- **[INDEX.md](INDEX.md) 是派生产物，只读不手改。** 它由 `pnpm spec:index` 从记录与 front matter 确定性生成，由 `pnpm spec:check` 做严格比对；索引漂移时重新生成，而不是手工修表。
- **规格与 `docs/` 分工不同。** [公开 README](../README.md)、[源码导读](../docs/IMPLEMENTATION.md) 和路线/历史验收文档继续面向使用者与维护者；`spec/` 记录当前架构锚点、决策、缺陷与本次可追溯的验证。历史通过数字仍是历史，不能自动当作今天的事实。
- **可校验的结构不等于正确的内容。** 工具检查格式、状态、关系、链接和索引一致性；它不能证明决策合理、实测记录真实或测试覆盖充分。这些仍要靠实跑、证据审阅和人工 review。

## 从哪里开始：四类记录与蓝图

| 载体 | 回答什么问题 | 什么时候写 | 入口 |
| --- | --- | --- | --- |
| 项目宪法 | 什么不能妥协、怎样协作与交付 | 长期原则与工作契约变化时 | [AGENTS.md](../AGENTS.md) |
| 架构蓝图 | 系统现在怎样组成、靠什么不变量运行、如何验证 | 结构、边界、入口或不变量变化时原地更新 | [BLUEPRINT.md](architecture/BLUEPRINT.md) |
| IDEA — 想法与探索 | 哪个方向值得做，已知什么、未知什么、代价与风险是什么 | 可行性研究、头脑风暴、尚不值得拍板的开放问题 | [idea 模板](templates/idea.md) |
| ADR — 架构决策 | 在哪些约束下选了什么，淘汰了哪些备选及原因，后果和回访条件是什么 | 依赖、公开契约、安全/一致性边界或长期维护成本上的严肃取舍 | [adr 模板](templates/adr.md) |
| BUG — 缺陷与修复 | 看到了什么现象，根因证据是什么，怎样修、怎样回归、还留什么 | 可观察的缺陷、回归、线上问题，尤其需要跨会话闭环的 | [bug 模板](templates/bug.md) |
| TEST — 验证与证据 | 验收标准是什么，实际跑了什么，结果与未覆盖边界是什么 | 需要完整计划/报告的专项验证，或作为一次交付的证据锚点 | [test 模板](templates/test.md) |

不要为凑数造记录：拼写、格式、无行为影响的微小修正直接做完并验证。反过来，非平凡任务在动手前就应有承载载体；一个主题一条记录，先检索已有 IDEA/ADR/BUG/TEST，必要时关联或追加，而不是复制一份重复叙事。

当前真实记录从[自动索引](INDEX.md)进入，例如[治理决策 ADR-0001](issues/adr/ADR-0001-adopt-spec-anchored-governance.md)和[治理验证 TEST-0001](issues/test/TEST-0001-verify-spec-anchored-governance.md)。

## 状态、关闭与回写

| 类型 | 合法状态 | 流转要点 |
| --- | --- | --- |
| IDEA | `open`、`parked`、`promoted`、`rejected` | 推进到实际产出时用 `promoted`，并保留非空 `related`；搁置、放弃要说明原因。 |
| ADR | `proposed`、`accepted`、`rejected`、`superseded`、`deprecated` | 只有实测验收后可把本次提议标为 `accepted`；被新 ADR 取代时旧记录标 `superseded` 并填 `superseded_by`，新记录填 `supersedes`，旧文保留。未采纳为 `rejected`，不再适用且无继任者才用 `deprecated`。 |
| BUG | `open`、`investigating`、`fixing`、`verifying`、`closed`、`wontfix` | 根因讲清、修复落地并有真实回归证据才可 `closed`；`wontfix` 要写不修理由与影响。 |
| TEST | `planned`、`passed`、`failed`、`blocked` | 计划态写“未执行”；只有实际运行并满足验收标准才可 `passed`。失败与修复重跑保留历史，不删旧证据。 |

阶段结束至少回写三件事：

1. **设计变化**：结构、边界或不变量变了就更新蓝图；已接受决策被推翻时新增 ADR，不静默改旧决策的实质内容。
2. **真实验证**：写清日期、环境/基线、实际命令、退出码、输出与计数、偏差/重试和未覆盖范围。证据只写进真实报告，不把计划写成结果，不预写未来提交的 hash。
3. **未完成与风险**：失败、跳过、超时、未运行分别记录；遗留、回访条件或后续工作进关联 Issue/TEST，不留在聊天里。

## Agent 接力与日常流程

1. 先读[项目宪法](../AGENTS.md)，再读[蓝图](architecture/BLUEPRINT.md)的相关部分，以及 INDEX 中已接受的 ADR；`proposed` 尚未生效，`superseded` 只作历史。
2. 核实当前源码、测试和文档，区分设计意图、源码存在、本次实测与历史实测；发现冲突按宪法的权威顺序处理。
3. 找到或新建承载记录。写清目标、范围、约束、备选和可判定的验收标准，再改代码。
4. 小步实现，只改任务相关范围；设计或约束变化时同步更新记录，而非只在对话里解释。
5. 实跑相关门禁，保留真实结果；失败就修复并重跑，不通过削弱校验或隐藏失败来“变绿”。
6. 回写日期、状态、证据和遗留，`pnpm spec:index` 后 `pnpm spec:check`。
7. 审阅 diff、链接与状态，与代码一起提交并推送，让决策与实现不会脱节。

新增或更新记录：

1. 从对应模板复制到 `spec/issues/<idea|adr|bug|test>/<ID>-<kebab-slug>.md`，用该类型下一个未使用的四位编号；英文小写 slug 只用数字、字母与单个连字符。ID 永不复用。
2. 填写受控 front matter：公共必填 `id/type/title/status/created/updated/related`；日期是真实存在的 `YYYY-MM-DD` 且 `updated >= created`；ADR 另有 `supersedes` 与 `superseded_by`。只支持约定标量与行内数组，格式见[模板](templates/adr.md)。
3. 填完所有必填 H2 栏目。每条记录恰有一个 `# <ID>: <主题>` 形式的 H1；必需章节不能只有空白、注释或更深级标题。模板本身不算记录。
4. `related` 必须双向：A 列 B，B 也列 A；跨类型同理。ADR 取代链必须对称且无环，只有 `accepted` 或 `superseded` 的 ADR 能指向旧决策；已 `superseded` 必须指向继任者，未失效的旧 ADR 不得带 `superseded_by`。
5. 运行 `pnpm spec:index` 重建[索引](INDEX.md)，再运行 `pnpm spec:check`。提交前检查 `AGENTS.md` 与 `spec/` 中的本地链接。

## 本地校验命令

校验器是零第三方依赖的 Node ESM 脚本 [scripts/spec.mjs](../scripts/spec.mjs)，入口声明在 [package.json](../package.json)：

```bash
pnpm spec:index                  # 全量校验成功后，确定性重写 spec/INDEX.md
pnpm spec:check                  # 只读全量校验；要求 INDEX 已存在且与生成结果逐字节一致
node scripts/spec.mjs check --root /path/to/another/repo
node scripts/spec.mjs index --root /path/to/another/repo
pnpm exec vitest run test/spec-governance.test.ts  # 校验器自身的回归测试（临时目录夹具）
pnpm typecheck                   # TypeScript 严格类型检查
pnpm test                        # 全量离线自动化测试
git diff --check                 # 空白与冲突标记检查
```

`index` 在任何校验错误时以非零退出且绝不改写旧索引；`check` 失败会列出 `相对路径: 原因`。校验范围包括必需文件、记录路径/身份/front matter/状态/正文结构、双向关联与 ADR 替代链、`AGENTS.md` 与 `spec/` 的本地 Markdown 链接，以及索引新鲜度。模板不按记录校验，也不扫描其中示例链接。

链接扫描会跳过成对 fenced code 与 inline code 中的示例；外部 URL、协议相对地址与纯锚点不检查可用性，也不验证外链或锚点。本地文件/目录目标必须存在、编码合法且不越出仓库根。静态校验不能证明语义正确、证据充分或决策质量，人工 review 仍不可省略。

## 边界与演进

项目继续坚持极简依赖与本地优先：不引入站点生成框架、数据库或调度器，不新增运行时依赖。若未来确需改变治理边界，应新增 ADR，写清真实问题、备选与淘汰原因，而不是悄悄绕过校验或把文档移到外部服务。验证范围与当前未验收能力以[蓝图](architecture/BLUEPRINT.md)的验证矩阵和对应 TEST 为准。
