---
id: SPEC-NNNN
type: spec
title: 一句话描述可观察行为
status: draft
date: YYYY-MM-DD
summary: 用一句话说明契约的范围和关键边界。
related: []
---

# SPEC-NNNN：一句话描述可观察行为

> 复制到 `spec/specs/` 并改名为 `SPEC-NNNN-kebab-slug.md`。`draft` 可写已明确但待实现的目标，`current` 表示约定生效，不表示全部实现或测试通过。普通功能演进更新原 SPEC；新领域或整体替代才新编号，规则见 [指南](../README.md)。

## 范围与目标用户结果

说明谁在什么场景得到什么结果；列出非目标、依赖的前置条件。模块地图链接到架构蓝图，不在这里复述实现。

## 可观察行为契约

给条款稳定 ID，写清触发条件、输入、状态变化、输出、错误与不保证事项；不复制实现。兼容演进保留 ID，新增条款用新 ID，退役 ID 不复用。

| 条款 ID | 条件与输入 | 必须的可观察结果与边界 |
| --- | --- | --- |
| `DOMAIN-01` | 待填 | 待填 |

## 失败、并发与恢复语义

明确回滚、重试副作用、冲突保留内容与恢复要求；当前尚未实现或验证的部分放在下表，不因缺陷降低要求。

## 实现、验收映射与差距

| 条款 ID | 实现入口 | 测试与验证入口 | 实现差距 / 验证边界 |
| --- | --- | --- | --- |
| `DOMAIN-01` | 填已有源码的 Markdown 相对链接与符号 | 填已有测试的 Markdown 相对链接、测试名及命令；实际运行链接 VER 或交付说明 | 分列待实现、未执行及测试不能证明的范围 |

映射示例见 [SERIAL-01～02](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract) 与 [SYNC-01～02 / PERM-01～03](../specs/SPEC-0005-clients-sync-and-tools.md#guardrail-contract)。文件链接须按记录落盘位置调整；测试存在不代表执行通过。没有测试时如实写缺口，不引用未来文件。

## 演进与关联

写明要求变化和兼容影响，链接相关 ADR/Incident/Idea。若整体替代旧 SPEC，在新旧正文互链，旧文标 `superseded` 并保留历史；不使用 ADR 专属替代字段。新领域可与既有 `current` 规格并存。
