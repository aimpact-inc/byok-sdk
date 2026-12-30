---
schemaVersion: archcontext.adr/v1
title: 长期免确认规则（Standing Rules）：仅 owner 可增删，Bot 只能提议
decidedAt: 2026-12-12
appliesTo:
  - capability.sdk.sdk-root
---

# ADR-0084：长期免确认规则（Standing Rules）

> **修订 2026-12-26（[#3524](https://github.com/aimpact-inc/byok-sdk/issues/3524) Step 4b，对齐 [ADR-0094](ADR-0094-align-with-rust.md) / `byok-rust` Bot 规则 8、9、12 与改进 #14、#15）**：长期免确认规则迁入 Bot 协作行存储（`extension_rows` 的 `k8.rule` / `bot.rule`），唯一键为 `(owner, scope, action, actionDigest, target)`（动作定义摘要或连接账号任一变化都必须重新征求 owner 同意）；`propose_rule` 批准与 `ApproveAlways`（`decide(cardId, 'confirmed', { always: true })`）均在单次提交内原子写入规则并结算卡片；移除桌面端 `HostStore.standing_rules` 重复表与外部 `standingRuleConnector`。
> **修订**（2026-12-29，[ADR-0094](ADR-0094-align-with-rust.md) 第 1 节第 7 条）：长期规则按 `(owner, scope, action, target)` 存放，记下批准时的 action 合约；`matchStandingRule` 已删除。

追踪 [#3049](https://github.com/aimpact-inc/byok-sdk/issues/3049)（第 7 项「同类只批一次」）与 [#3524](https://github.com/aimpact-inc/byok-sdk/issues/3524)。

## 决策

同类确认动作的长期免确认规则按对象复用或建立单一真相源，不建平行系统：

1. **工具审批复用现有按工具权限规则（#2856）**：桌面 Host 的 `permissions.json` 与 `Settings › Permissions` 已按工具保存 `allow / ask / deny`。在待审批的工具卡片上选择 `activity.approve({ taskId, approvalId, always: true })` 时，Host 先核验该待审批条目确为 Host MCP 网关发出的非高风险工具审批，批准本次调用后通过同一串行写入器为该工具写入 `allow` 规则；高风险工具及非 Host MCP 审批 fail closed，不新增平行规则表。
2. **`confirmable_action` 卡片的长期规则存于 Bot 协作行存储（#3524 修订）**：每条规则作为独立 `Rule` 行存于 Bot 行存储（`extension_rows`：`k8.rule` / `bot.rule`），键为 `(owner, scope, action, actionDigest, target)`，其中 `scope` 为 `{ scope: 'bot', botId }` 或 `{ scope: 'all' }`，`actionDigest` 为动作定义摘要（规则 8），`target` 为绑定连接账号 id 或无账号（规则 12）。动作定义或账号任一变化即不再匹配，必须重新征求 owner 同意。桌面 Host 不再在 `store.sqlite` 维护平行的 `standing_rules` 表。
3. **增删仅走 owner 路径且单次提交原子落地**：桌面桥接提供 `rules.list()`、`rules.add({ botId, action })`、`rules.remove({ id })`（直接读写 Bot 行存储 `standingRules()` / `allowRule()` / `revokeRule()` 并执行白名单校验），并在待确认卡片上提供 `thread.decideCard({ cardId, decision: 'confirmed', always: true })`，直接调用 `BotCollaboration.decide(cardId, 'confirmed', { always: true })`，在**同一次提交**内确认卡片并写入 `(owner, { scope: 'bot', botId }, action, actionDigest, target)` 长期规则（改进 #15）。删除/撤销规则只影响之后的新卡片，不修改任何已确认卡片的历史记录。
4. **K8 入账同步匹配与确认来源记录**：`confirmable_action` 入账的同一事务内按 `(owner, scope, action, actionDigest, target)` 同步匹配 Bot 行存储中的有效规则（Host 可通过 `BotOptions.matchStandingRule` 叠加产品动作白名单 fail-closed 过滤）；命中时卡片直接置为 `confirmed`，不发 owner 确认提示，也不产生 `needs_you` 信箱汇报，并在 K8 `Card` 上记录 `confirmedBy: 'rule'` 与 `confirmedRuleId`（owner 手动确认记录 `confirmedBy: 'owner'`）。不在桌面 Host 维护卡片确认来源的侧表。
5. **Bot 仅能提议，不能自建规则（改进 #14 单次提交）**：`bot-turn-outcome.v4` 保留可选字段 `propose_rule: { action, reason (<=200) }`，仅在 executor 工作线程有 `confirmable_action` 分支时提供；面向模型的说明要求仅在 owner 至少两次确认同类操作后才提议。K8 将 `propose_rule` 转为待 owner 确认的 `propose_rule` 卡片，**永不**调用规则匹配；当 owner 确认该卡片时，`BotCollaboration.decide(cardId, 'confirmed')` 在**同一次提交**内写入该发起 Bot 的定向 `Rule` 行、将卡片结算为 `succeeded` 并生成 `action_result` Turn，不再经过异步外部 connector。

## 不变量与下游约束

- **保护的不变量**：Bot 不可自行扩大自身权限；动作定义或连接账号变动后旧规则不得静默放行。如果允许 Bot 直接写入长期规则，或允许长期规则自动确认 `propose_rule`，一次失控执行或 prompt injection 就能永久绕过后续人工确认。
- **约束**：Host 不得将 `rules.add` / `rules.remove` 暴露给 Bot（MCP 工具、widget/page 路由或 Turn action）；`action === 'propose_rule'` 永远禁止进入 `confirmable_action` 列表、禁止被写入规则行、禁止配合 `always: true` 使用；`propose_rule` 卡片确认后只能写入该发起 Bot 的定向规则，不能写入 `scope: 'all'` 全局规则；产品白名单过滤在 `match` 与 `list` 均 fail closed。
- **下游如何在约束内完成同一工作**：Bot 在工作线程观察到 owner 至少两次手动确认同一 `confirmable_action` 后，通过 `propose_rule` 提交提议与理由，由 owner 在卡片上一次性确认建规；若 owner 希望规则覆盖全部 Bot，则在 `Settings › Permissions` 经 owner 桥接调用 `rules.add({ botId: null, action })`。

## 发布与存储

随 [#3524](https://github.com/aimpact-inc/byok-sdk/issues/3524) Step 4b 统一按行存储切入（`K4_FORMAT = 2`、`K8_FORMAT = 13`、托管 `STORE_VERSION = 12`），遵循空库切入规则，不写旧格式数据迁移。
