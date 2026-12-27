# AGENTS.md

本文件约定在本仓库工作的编码 Agent 必须遵守的提交信息与协作流程。

## Commit message 规范

所有提交的标题行统一使用以下格式：

```text
<type>(<module>): <description>
```

- `<type>`：必填，英文小写，表示改动类型。使用 `feat`（新功能）、`fix`（缺陷修复）、`docs`（文档）、`refactor`（重构）、`test`（测试）、`perf`（性能优化）、`chore`（构建、依赖、发布等杂项）、`style`（格式）、`ci`（持续集成）、`revert`（回滚）。
- `<module>`：必填，写在英文半角括号 `()` 中，表示本次改动的主要模块，使用英文小写名称，多个单词用连字符 `-` 连接。例如 `cli`、`agent`、`router`、`tools`、`server`、`proactive`、`memory`、`web`、`ui`、`android`、`macos`、`apps`、`docs`。每次提交只写一个主要模块；跨模块改动应尽量拆分为多个提交，确实无法拆分时填写主要模块。禁止使用阶段编号（如 `p13`、`p21`）、版本号、中文或拼音缩写充当模块名。
- `<description>`：必填，写在英文半角冒号 `:` 和一个空格之后，必须使用英文，简洁说明本次改动。描述以小写字母开头（专有名词、缩写保留原有大小写），推荐使用祈使句（如 `add`、`fix`、`remove`、`refactor`），结尾不加句号。不要在标题末尾附加 `(v0.5.1)`、`(P12)` 这类版本或阶段标记，版本由 Git tag 记录，阶段背景写在正文中。

正确示例：

```text
feat(router): add task planning with dependency guards
fix(web): repair tunnel toggle in settings view
docs(readme): add step-by-step local quickstart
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
