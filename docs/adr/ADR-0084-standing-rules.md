---
schemaVersion: archcontext.adr/v1
title: 长期免确认规则（Standing Rules）：仅 owner 可增删，Bot 只能提议
decidedAt: 2026-12-12
appliesTo:
  - capability.sdk.sdk-root
---

# ADR-0084：长期免确认规则（Standing Rules）

> **待按 Rust 版修改**（2026-12-24，[ADR-0094](ADR-0094-align-with-rust.md) 第 2 节）：决策 2，长期免确认规则认什么。改完之前本文仍是现状。

追踪 [#3049](https://github.com/aimpact-inc/byok-sdk/issues/3049)（第 7 项「同类只批一次」）。

## 决策

同类确认动作的长期免确认规则按对象复用或建立单一真相源，不建平行系统：

1. **工具审批复用现有按工具权限规则（#2856）**：桌面 Host 的 `permissions.json` 与 `Settings › Permissions` 已按工具保存 `allow / ask / deny`。在待审批的工具卡片上选择 `activity.approve({ taskId, approvalId, always: true })` 时，Host 先核验该待审批条目确为 Host MCP 网关发出的非高风险工具审批，批准本次调用后通过同一串行写入器为该工具写入 `allow` 规则；高风险工具及非 Host MCP 审批 fail closed，不新增平行规则表。
2. **`confirmable_action` 卡片由桌面 Host 持有长期规则**：数据结构为 `StandingRule { id, botId: string | null, action, createdAt }`（`botId: null` 表示对全部 Bot 生效，`action` 为 `confirmable_action.action` 名称），存于桌面 Host SQLite `standing_rules` 表（折入 schema 17，不升版本），按 `(botId, action)` 与 `(NULL, action)` 分别唯一。
3. **增删仅走 owner 桥接路径**：桌面桥接提供 `rules.list()`、`rules.add({ botId, action })`、`rules.remove({ id })`（折入 bridge 31，不升版本，归入桌面本地 `settings.permissions` 权限域），并在待确认卡片上提供 `thread.decideCard({ cardId, decision: 'confirmed', always: true })`，确认该卡片同时为 `(该 Bot, 该 action)` 写入长期规则。删除规则只影响之后的新卡片，不修改任何已确认卡片的历史记录。
4. **K8 入账同步匹配与确认来源记录**：K8 `BotOptions.matchStandingRule(botId, action)` 在 `confirmable_action`（含 watch 卡片）入账的同一事务内同步查询桌面 Host 规则；命中时卡片直接置为 `confirmed`，不发 owner 确认提示，也不产生 `needs_you` 信箱汇报，并在 K8 `Card` 上记录 `confirmedBy: 'rule'` 与 `confirmedRuleId`（owner 手动确认记录 `confirmedBy: 'owner'`）。不在桌面 Host 维护卡片确认来源的侧表。
5. **Bot 仅能提议，不能自建规则**：`bot-turn-outcome.v4` 折入可选字段 `propose_rule: { action, reason (<=200) }`（不升合约版本），仅在 executor 工作线程有 `confirmable_action` 分支时提供；面向模型的说明要求仅在 owner 至少两次确认同类操作后才提议。K8 将 `propose_rule` 转为待 owner 确认的 `propose_rule` 卡片，**永不**调用 `matchStandingRule`；只有 owner 确认该卡片后，Host connector 才为发起 Bot 写入 `(owner.botId, action)` 规则。

## 不变量与下游约束

- **保护的不变量**：Bot 不可自行扩大自身权限。如果允许 Bot 直接写入长期规则，或允许长期规则自动确认 `propose_rule`，一次失控执行或 prompt injection 就能永久绕过后续人工确认。
- **约束**：Host 不得将 `rules.add` / `rules.remove` 暴露给 Bot（MCP 工具、widget/page 路由或 Turn action）；`action === 'propose_rule'` 永远禁止进入 `confirmable_action` 列表、禁止被写入 `standing_rules`、禁止配合 `always: true` 使用；`propose_rule` 卡片确认后只能写入该发起 Bot 的定向规则，不能写入 `botId: null` 全局规则。
- **下游如何在约束内完成同一工作**：Bot 在工作线程观察到 owner 至少两次手动确认同一 `confirmable_action` 后，通过 `propose_rule` 提交提议与理由，由 owner 在卡片上一次性确认建规；若 owner 希望规则覆盖全部 Bot，则在 `Settings › Permissions` 经 owner 桥接调用 `rules.add({ botId: null, action })`。

## 发布与存储

本次并入 0.53.0 既有格式升级：`bot-turn-outcome.v4`、K8 ledger 11、托管存储 10、switch export 6、桌面 Host store schema 17、bridge 31 均不再次升版，遵循 start-fresh 规则（ADR-057 D9），不写数据迁移。
