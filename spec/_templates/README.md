# 模板怎么用

这里的五份文件是空白骨架，不是有效记录，不参与编号、引用解析或索引。规则与状态门槛以 [工程上下文指南](../README.md) 和 [AGENTS.md](../../AGENTS.md) 为准，本页只说明复制流程。

1. 选类型：行为契约用 `SPEC.md`，长期取舍用 `ADR.md`，待验证的未知用 `IDEA.md`，已观察缺陷用 `INC.md`，实际执行的验证用 `VER.md`。
2. 在同类型已用编号上取下一个未使用编号（四位数）。ID 永不复用，即使旧记录已 `superseded`、`rejected` 或 `closed`。从模板复制到对应目录，命名为 `PREFIX-NNNN-kebab-slug.md`，替换全部 `NNNN`、占位标题和正文。
3. 只写校验器支持的简单头部：必填 `id/type/title/status/date/summary/related`，一行一个标量；数组写单行 `[ID, ID]` 或 `[]`。ADR 才可用 `supersedes`/`supersededBy`。未知字段会被拒绝，不写注释或多行数组。
4. 状态必须属于该类型的白名单。ADR 提案保持 `proposed`；生效后才改 `accepted`，被替代时旧文改 `superseded` 并回填双向字段，旧决定原文保留。Idea 没有真实推进保持 `inbox`。Verification 先写 `planned`，真实运行后回填结果，不能预写 `passed`。
5. ADR 的回溯建档要注明依现存源码、测试与文档重建，不编造会议或批准。Idea 写可证伪假设与隔离实验；Incident 才有已观察影响、根因与回归，不能用 Idea 冒充事故。
6. 证据用提交短哈希、仓库相对路径、符号或测试名，以及可重跑的命令。不写密钥、隐私、本机绝对路径、数据库、日志、fixture 或未跟踪交付物；历史数字不是本轮结果。正文中的本地链接指向仓库内真实存在的文件。
7. 新建或修改后运行 `pnpm spec:index`，再运行 `pnpm spec:check`。校验只检查结构、关系、链接目标与索引一致，不证明正文真实或测试已执行。
