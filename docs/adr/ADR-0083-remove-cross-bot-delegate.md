---
schemaVersion: archcontext.adr/v1
title: 移除跨 Bot delegate，以单线程 continue_thread 取代自委派续跑
decidedAt: 2026-12-12
appliesTo:
  - capability.sdk.sdk-root
  - module.sdk.bot-collaboration
  - module.sdk.protocol
---

# ADR-0083：移除跨 Bot `delegate`，以 `continue_thread` 取代自委派续跑

追踪 [#3049](https://github.com/aimpact-inc/byok-sdk/issues/3049)（第 11 项，研究见 [`docs/researches/2026-12-12-cross-bot-delegate-removal.md`](../researches/2026-12-12-cross-bot-delegate-removal.md) 方案 b1）。本决定废止并移除原 `ADR-0041`（K8b Cross-Bot 委派），同步修订 [ADR-057](./ADR-0057-bot-threads.md)、[ADR-064](./ADR-0064-model-profiles-and-provider-selection.md) 与 [ADR-0080](./ADR-0080-remove-rooms.md)。

## 决策

1. **移除跨 Bot 委派与取消动作。**
   - `bot-turn-outcome.v4` 删除 `delegate`、`cancel_delegation` 片段、限额与类型（`DelegateAction`、`CancelDelegationAction`、`botTurnOutcomeFragments.delegate` / `cancelDelegation`）。
   - K8（`@byok-sdk/bot-collaboration`）删除整套委派状态机、fan-in 合并回报（`batches`、`bot_request`、`bot_reply`）、回复对账器（`checkReply`、`replyCheckDue`、`ReplyCheck`、`ReplyReadback`、`BOT_REPLY_MAX_BYTES`）、委派计时器（`DelegationTimers`、`cancelGraceMs`、`uncertainAfterMs`）、跨设备在线状态观测（`waiting_device`、`observeDevices`）、`hop` 字段与跳数上限、委派专用指令预留（`REPLY_REQUEST_MAX_BYTES`、`OPEN_DELEGATIONS_MAX_BYTES` 以及桌面端为此叠加的 `HOST_INSTRUCTION_ALLOWANCE_BYTES`）、`ThreadOrigin` 的 `'delegation'`、`ThreadStatusReason` 的 `'delegation'`、`WouldDoAction` 的 `'delegate'`，以及 `BotCollaboration.cancelDelegation` / `abandonDelegation`、`DelegationError`、`DelegationCancelResult`、`delegationThreadId` 与相关测试向量（`settlementVectors`、`replyVectors`、`deviceVectors`）。
   - 托管示例（`examples/hosted-bot-collaboration` 与 `examples/hosted-bot-collaboration-worker`）同步删除 `delegation` / `batch` 实体表项、`HostedReplyChecker`、`HostedDeviceObserver`、`HostedPassPorts.{replies, devices}`、`HostedCommandEntry.{cancelDelegation, abandonDelegation}` 与相关存储方法。
   - 桌面端 Host（`examples/desktop-bot-app`）删除 `ThreadReason` 的 `'delegation'`、`ThreadSummary.from`、`PromptItem['origin']` 的 `'bot_request'`、`SuggestionView` 的 `'delegate'`、`d<id>` 委派线程卡与 `HOST_INSTRUCTION_ALLOWANCE_BYTES`，并将 `deep-research` 技能切换到 `continue_thread`。

2. **新增单线程自续跑动作 `continue_thread`。**
   - `bot-turn-outcome.v4` 新增可选片段 `continue_thread: { request: string }`（封闭对象，`request` 非空白且不超过 `continueThreadRequestMaxLength = 1_000` 码点，类型 `ContinueThreadAction`，构造器 `botTurnOutcomeFragments.continueThread()`）。
   - **仅执行者线程可用**：协调者 `main` Turn 与 `watch` 命中 Turn 的 schema 不提供 `continue_thread`，应用阶段同样拒绝协调者 `main` Turn、已关闭线程（`thread_closed`）上的 `continue_thread`。
   - **沿用既有上限**：应用 `continue_thread` 在同一线程、同一 root 下创建 `source: 'continuation'` 的新 Turn（id 为 `hash([taskId, 'continue_thread'])`），严格执行每线程上限 `THREAD_CONTINUATION_LIMIT = 4`、每 root 上限 `ROOT_CONTINUATION_LIMIT = 16`，以及用户可调的每 root 时长/费用/token 预算（`BotOptions.rootBudget` / `setRootBudget`，每 root 覆盖见 [ADR-0085](./ADR-0085-topic-budget.md)；默认只有 `DEFAULT_ROOT_MAX_DURATION_MS = 2h` 时长上限，费用与 token 不设上限；任一项超限时以 `budget_exhausted` 拒绝）。
   - **保留并归位共享原语**：每 root 预算模块迁入 `rules/budget.ts`，通用 Turn 与 Host intent 取消仲裁迁入 `rules/cancel.ts`，指令帧元数据上限重命名为 `FRAME_META_MAX_BYTES`，指令边界与 `minimumInstructionBytes` 迁入 `rules/context.ts`；删去 39,360 字节委派预留后，`DEFAULT_INSTRUCTION_MAX_BYTES`（64 KiB）直接满足桌面端基础指令空间。

3. **无兼容路径、并入 0.53.0 既有格式号。**
   - 所有改动并入尚未发布的 0.53.0 既有版本，不再递增格式号：`bot-turn-outcome.v4`、`K8_FORMAT = 11`、托管存储 `STORE_VERSION = 10`、`SWITCH_EXPORT_VERSION = 6`、桌面 Host 存储 schema 17、bridge 31。不写迁移器，不保留旧委派行兼容读取，按起新库规则（ADR-057 D11）直接新建。

## 原因

1. 群组已改为桌面 Host 的 BBS 模型（[ADR-0080](./ADR-0080-remove-rooms.md)），跨 Bot 协作由用户在帖子中 `@` 或由 Bot 在回帖中 `@名字` 触发 Host 经 `BotCollaboration.forward` 转发给目标 Bot 的 `main` 完成，状态对用户完全透明。
2. 跨 Bot `delegate` 状态机同时维护委派生命周期、fan-in 合并、异步回复对账、cancel grace / uncertain 计时器、跨设备在线观测与近 38 KiB 指令预留，引入大量复杂度，且跨 Bot 协调与桌面 BBS 模型语义重叠。
3. 唯一仍需保留的能力是无原生子代理时执行者线程在单线程内分多轮推进长任务，最小且自洽的契约即单对象 `continue_thread: { request }`。

## 对下游的限制、保护的不变量与合规做法

| 限制 | 保护的不变量 | 下游如何在此限制内完成同样的事 |
| --- | --- | --- |
| SDK 与 `bot-turn-outcome.v4` 不再提供跨 Bot `delegate`、`cancel_delegation` 及委派状态机 | 每个 Bot 只拥有并管理自己的线程与单一权威状态，跨 Bot 协作不产生隐藏的跨账本/跨线程异步状态机与隐式指令预算挤占 | 跨 Bot 协作在 Host 层通过群组 BBS（`@名字` 触发 `BotCollaboration.forward` 投递到目标 Bot 的 `main`，见 [ADR-0080](./ADR-0080-remove-rooms.md)）或由 owner 显式转发消息完成；单 Bot 内多任务分工用 `main` 的 `open_thread` / `message_thread` / `forward_to_thread` |
| `continue_thread` 仅限非关闭的执行者线程（非 `main`、非 `watch` 命中），且受每线程 4 次、每 root 16 次与 `rootBudget` 上限约束 | 协调者 `main` 保持单轮快速响应、不自行长跑占槽；执行者线程续跑次数与时长/费用/token 有界，不会无限自循环 | 需要多轮推进的长任务先由 `main` 调用 `open_thread` 派出执行者线程，执行者线程内发送简短确认后调用 `continue_thread: { request }` 继续；需要调整时长、费用或 token 上限时通过 `BotOptions.rootBudget` / `setRootBudget` 配置，单个 root 用 `setRootLimit` |
| 0.53.0 既有格式不迁移旧委派行、不提供兼容读取或弃用别名 | 状态布局、导出摘要与契约校验保持单一事实来源，无双路径漂移 | 下游 Host（包括 AiphaBee）按 [docs/releases/host-upgrade-0.53.0.md](../releases/host-upgrade-0.53.0.md) 移除旧 `delegate` / `cancel_delegation` 接线、改用 `continue_thread`，并以新账本与新存储启动 |
