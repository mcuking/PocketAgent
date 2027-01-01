# AGENTS.md — PocketAgent 项目宪法

PocketAgent 是本地优先的个人助理：常驻协调者理解意图、分派隔离的执行者完成任务，在用户授权下使用工具、记忆与主动提醒，并通过 CLI、Web 与原生薄壳触达用户。本文件只保留工作入口、必须规则、工程红线与交付政策；**记录流程的唯一权威是 [spec/README.md](spec/README.md)**，记录目录见 [INDEX.md](spec/INDEX.md)，模块地图见 [架构蓝图](spec/architecture/overview.md)。提交信息格式与提交、推送纪律是本宪法的组成部分，不是另附的可选建议。

## 必须规则

- **先读再改**：按 [任务导航](spec/README.md#task-navigation) 定位现行契约，再读相关源码、测试和配置；编辑已有文件前先读取。只读与任务相关的材料，不吞下全部历史。
- **事实、契约与差距分开**：源码和真实执行说明现在怎样，`current` SPEC 规定必须怎样；发现差距要修复代码或明确提出需求变更，不按缺陷现状降低要求。测试文件存在、计划或历史通过都不是本轮验收。
- **一个事实一个权威去处**：行为归 SPEC，模块地图归蓝图，长期取舍归 ADR，未知归 Idea，有界缺陷根因归 Incident，独立验收证据归 Verification。按 [风险分级表](spec/README.md) 选择最小交付；普通功能与局部修复沿用原 SPEC，单测结果可记在提交说明或 PR，不强制新建 VER。
- **改动与证据相称**：修 Bug 先复现，新能力明确可证伪验收；完成最小改动与相称校验，保留失败、未执行和未覆盖范围。源码/行为改动常规门槛为 `pnpm typecheck` 与 `pnpm test`；调度相关改动另须在构建 `dist` 后运行 `node scripts/batch-probe.mjs`；只改文档或规格工具时运行 `pnpm spec:test`（若改工具）、`pnpm spec:check` 与 `git diff --check`，不假称跑过无关产品测试。
- **上下文体系与依赖保持极简**：记录体系只使用原生 Markdown、Git 与 Node 内置模块（详见 [维护与校验](spec/README.md#validation)）；生产运行时依赖保持仅 `zod`，优先使用 Node.js 原生模块，新增运行时依赖或常驻基础设施必须解决真实问题并有淘汰备选的 ADR。

## 工程红线

- **密钥隔离与权限失败关闭**：API Key、Bearer Token、隧道 Token、个人本机路径只属于运行期状态（`~/.pocketagent`），严禁进入 Git、文档示例或发布包。工具执行必须经过 `PermissionManager` 权限护栏、危险命令黑名单与路径沙箱；需要确认的操作在拒绝、超时或无审批通道时一律按失败关闭处理，不因换入口或换模型绕过，具体要求见 [PERM-01～03](spec/specs/SPEC-0005-clients-sync-and-tools.md#guardrail-contract)。
- **程序护栏强制一致性，不指望模型自觉**：准入强度、事件幂等、同会话唯一入口串行（`runTask`）、跨会话隔离并行、步数/时间/输出预算由代码强制，提示词只负责表达意图；投机任务只读边界已由只读工具白名单与审批拒绝包装程序强制；模型自评或未由代码强制的边界（如 `instruction` 规则）必须如实标注差距，见 [INTAKE-01～03 / SERIAL-01～02 / DRAFT-01](spec/specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract) 与 [ADR-0003](spec/decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)。
- **双轨状态同步不可偏废**：只要有流式输出或任务/会话状态变更，必须同时维护 SSE 实时推送与 `GET /sync` 轮询快照，不能假设公网反代永远保持长连接；外推通知是独立通道，不替代同步契约，见 [SYNC-01～02](spec/specs/SPEC-0005-clients-sync-and-tools.md#guardrail-contract)。
- **客户端入口与交互禁令**：共享 Web UI 的当前源码入口是 `apps/web`，不要按已移除的历史文件改功能。客户端禁止原生 `alert`、`prompt`、`confirm` 与裸露的原生 `<select>`，沿用内置弹窗与选择器组件；`375×812` 手机视口必须无横向溢出。客户端改动须重编对应端并完成真实浏览器/模拟器验证，发布包须扫描确认无敏感信息残留。
- **证据分层与真实环境边界**：离线单测、回环 HTTP、依赖注入与假模型探针不能冒充真实云主机/Docker/Cloudflare、Mac 原生 `osascript`、真机或第三方收件端送达验收；云端仅保留本机能力代理、出站网络检查仅为预检等边界须如实保留，见 [ADR-0006](spec/decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md) 与 [ADR-0007](spec/decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)。
- **测试隔离与保护工作现场**：测试使用临时目录与测试注入隔离，绝不读写宿主机真实 `~/.pocketagent` 或污染线上服务；已有开发/常驻服务不擅自重启或换端口；不暂存、提交、覆盖或清理无关脏文件、运行期 `.env`、数据库或构建产物，禁止 `git add -A`。

## Commit message 规范

所有提交的标题行统一使用以下格式：

```text
<type>(<module>): <description>
```

- `<type>`：必填，英文小写，表示改动类型。使用 `feat`（新功能）、`fix`（缺陷修复）、`docs`（文档）、`refactor`（重构）、`test`（测试）、`perf`（性能优化）、`chore`（构建、依赖、发布等杂项）、`style`（格式）、`ci`（持续集成）、`revert`（回滚）。
- `<module>`：必填，写在英文半角括号 `()` 中，表示本次改动的主要模块，使用英文小写名称，多个单词用连字符 `-` 连接。例如 `cli`、`agent`、`router`、`tools`、`server`、`proactive`、`memory`、`web`、`ui`、`android`、`macos`、`apps`、`spec`、`docs`。每次提交只写一个主要模块；跨模块改动应尽量拆分为多个提交，确实无法拆分时填写主要模块。禁止使用阶段编号（如 `p13`、`p21`）、版本号、中文或拼音缩写充当模块名。
- `<description>`：必填，写在英文半角冒号 `:` 和一个空格之后，必须使用英文，简洁说明本次改动。描述以小写字母开头（专有名词、缩写保留原有大小写），推荐使用祈使句（如 `add`、`fix`、`remove`、`refactor`），结尾不加句号。不要在标题末尾附加 `(v0.5.1)`、`(P12)` 这类版本或阶段标记，版本由 Git tag 记录，阶段背景写在正文中。

正确示例：

```text
feat(router): add task planning with dependency guards
fix(web): repair tunnel toggle in settings view
refactor(spec): streamline workflow and strengthen validation
```

错误示例：

```text
feat: add settings page                      # 缺少 (module)
feat(cli): 新增交互式命令行                    # 描述不是英文
feat(p13,p14): add delta streaming           # 括号里是阶段编号，不是模块
feat(router,ui): add session archiving       # 一次写了多个模块
feat(web): Add settings page (v0.9.0).       # 首字母大写、带结尾句号、附带版本后缀
```

标题行必须严格符合上述格式。正文可选，与标题之间空一行，用于说明改动动机、主要实现、影响范围和验证结果，建议同样使用英文。

## 开发完成后立即提交并推送

- 每完成一个功能（或一个可独立交付的修复、文档改动）并通过相关验证后，必须立即提交并推送到 `origin`，不要把已完成的工作长期留在未提交的工作区，也不要只提交到本地而不推送。除非用户明确要求暂不提交或暂不推送，否则该要求默认生效。
- 提交前先检查 `git status` 和 `git diff`，只暂存本次相关的文件；按改动范围运行相关测试和类型检查（如 `pnpm test`、`pnpm typecheck`），不要提交导致测试失败的代码。
- 提交信息必须遵守上面的 Commit message 规范，例如：

  ```bash
  git add <本次改动的文件>
  git commit -m "feat(router): add dependency guards to task planning"
  git push
  ```

- 推送后确认远端分支已更新。若推送失败（网络、认证、远端有新提交等），必须解决后重试，不能忽略失败或只留下本地提交。
- 不要提交 `.env`、访问令牌、密钥等敏感信息，也不要提交与本次改动无关的构建产物。
- 未经用户明确要求，不要改写已经推送的提交历史或执行强制推送；若用户要求统一修改历史提交信息，改写后要同步更新指向这些提交的 tag，并确认远端分支和 tag 均已更新。
