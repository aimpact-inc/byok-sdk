---
schemaVersion: archcontext.adr/v1
title: "核心包不内置 Bot 产品形态，Agent 是核心包的单位"
decidedAt: 2026-11-03
appliesTo:
  - capability.sdk.sdk-root
  - module.sdk.bot-collaboration
  - module.sdk.host
---
# ADR-046：核心包不内置 Bot 产品形态，Agent 是核心包的单位

> **来源**：owner 2026-11-03 批准。依据是 owner 与 advisor 对两种 Bot 形态的讨论：多 Bot，以及单 Bot + Channel。PR：[#1354](https://github.com/Ancienttwo/byok-sdk/pull/1354)。
> **修订**：2026-11-11（[#1837](https://github.com/Ancienttwo/byok-sdk/issues/1837)，PR：[#1850](https://github.com/Ancienttwo/byok-sdk/pull/1850)）：明确 D4 边界为核心包不认识 Bot 状态，K8 作为独立协作包随同发布。
> **修订**：修订 2026-12-07（[#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856)）：明确一个 Bot 仍对应一个 Agent home、一份 persona、一份记忆和一个 writer；该 Bot 的执行者线程以 `memory-reader` 身份运行，可按线程选择不同的 runtime 和模型。
> **关联**：[ADR-038](../adr/ADR-0038-bot-platform.md)（Bot 平台与协作）、[ADR-039](ADR-0039-bot-mode-product-prd.md)（Bot 模式产品方案）、[ADR-057](ADR-0057-bot-threads.md)（K8 Bot 线程）、[ADR-064](ADR-0064-model-profiles-and-provider-selection.md)（模型档案与 provider 选择）、[ADR-083](ADR-0083-remove-cross-bot-delegate.md)（移除跨 Bot `delegate`）。
> **修订**（2026-12-29，[ADR-0094](ADR-0094-align-with-rust.md) 第 1 节第 7 条）：D4 的依赖已按 Rust 版改完，Bot 协作包只依赖 `host`、`store`、`kernel` 和 `wire`。

## 1. 背景

市场上的 Bot 产品有两种常见形态：一种是多 profile 的独立 Bot，一种是单 Bot 带 Channel/Group 模式。本文只按形态边界讨论核心包与协作包的职责划分。

下游产品的多身份需求各有侧重：

- **AiphaBee**：多 Bot 加协作。每个 Bot 有自己的职责、性格、记忆与多个并行线程（#1319、#1321；群聊与跨 Bot 委派演进见 [ADR-0080](./ADR-0080-remove-rooms.md)、[ADR-0083](./ADR-0083-remove-cross-bot-delegate.md)）。
- **私聊多 Agent Host**：多 Agent 私聊。每个对话绑定一个独立 Agent，没有群，也没有 channel。

单 Bot + Channel 目前没有下游在用。同时，在多 Bot 形态里，同一个 Bot 常常需要在多个并行线程中按任务复杂度选用不同的 runtime 和模型，但不应为了换模型而拆成多个 Bot、导致性格与记忆分裂。

## 2. 决定

**D1. 核心包不内置产品形态。** 多 Bot 和单 Bot + Channel 都由 Host 用同一组核心原语组合出来。

**D2. SDK 的单位是 Agent，即 `agentRef` 加它的 home。**

- 执行调度按租户、设备和 Agent 分开处理：K4 对每个 Agent 只串行放行最早的 writer，同时放行全部 `memory-reader` Attempt（`fifoHeads`，见 `packages/server/src/execution-core/transitions.ts`）。
- 每个 Agent 的 home 是按 `agentId` 命名的目录（`AgentHomeManager`，见 `packages/client/src/agent-home.ts`）；同一个 home 同一时刻最多只有一个 writer。
- persona 是投影进 home 的文件，长期记忆（`MEMORY.md`、`notes/`）属于 home。
- **同一 Agent home 下的不同执行可以使用不同的 runtime 和模型。** 在 K8 1:1 映射下，一个 Bot 对应一个 Agent——一个 home、一份 persona、一份记忆和一个 writer（协调者 `main`、dream 与 persona 投影）；该 Bot 的执行者线程作为 `memory-reader` 并行运行，共享这份 home 记忆，同时可按线程独立选择不同的 runtime 和模型（[ADR-057](./ADR-0057-bot-threads.md)、[ADR-064](./ADR-0064-model-profiles-and-provider-selection.md)）。
  - **保护的不变量与下游做法**：单 writer 限制保护 `MEMORY.md`、`notes/` 与 `.git` 不被并发写坏。执行者线程需要沉淀进长期记忆的内容写入回报，由唯一的日常 writer（`main`）调用 `memory_save` 或由 dream 统一写入。
- 每次执行的上下文由 Host 提供。

**D3. 产品身份到 Agent 的映射归 Host。** 用户看到的 Bot 只存在于 Host 与协作包里。

| 形态 | 一个身份对几个 Agent | 说明 |
| --- | --- | --- |
| 多 Bot（含并行线程） | 1:1 | 每个 Bot 一个 home、一个 writer；线程以同一 home 的 `memory-reader` 运行，按线程选 runtime 与模型 |
| 单 Bot + Channel | 1:N | 每个会话一个 Agent，同一份 persona 投影到每个 home |
| 混合 | 两种映射并存 | 由 Host 按业务边界组合 |

**D4. 核心包不认识 Bot 的状态，也不认识线程。**

- 除 Bot 协作包（`@byok-sdk/bot-collaboration`）以外，核心包不放 Bot、线程、群、团队的状态和规则，包括账本、线程并发、发言仲裁和团队快照；没有 Bot 的产品只装核心包即可使用。
- `@byok-sdk/protocol` 的 `bot-turn-outcome` 与模型档案只提供无状态的数据结构与校验规则，不持有团队或线程状态。
- K8（D5 的 1:1 参考实现）作为独立包随同一个 train 发布，依赖 `protocol`、`server`、`client`，核心包不依赖它；它的状态写在 Host 自己的存储里（D3）。依赖方向由 `check:release-graph` 检查强制执行。
- **保护的不变量与下游做法**：这条限制保护 D1——核心原语（Agent、home、单 writer 队列、`memory-reader` Attempt）保持产品形态中立，不固化任何一种 Bot 或线程模型。下游需要 1:1 多 Bot 与并行线程协作时直接安装 K8 包；需要 1:N 或自定义形态时，只装核心包并在 Host 存储中维护自己的会话与状态。

**D4 补充（2026-12-12，[ADR-0088 D1](ADR-0088-sdk-capability-extensions.md#d1-核心保证工作能完成)）。** 同一边界也适用于行业扩展。核心调度需要知道这次任务要求哪些能力、当前设备能否执行，具体产品负责将 Bot 选择、账号和业务条件转换成任务要求。下游可以直接用 Agent 完成一次任务，也可以用 K8 组织 Bot。接入新工具时，优先复用工具集和 Skill 的逻辑 ID，避免每个供应商都要求设备协议、协调器和所有适配器一起升级。

**D5. K8 是 1:1 映射的参考实现，不加模式开关。**

- 线程以 `memory-reader` 身份运行并按线程选 runtime 和模型，是 K8 1:1 参考实现的统一执行方式，不存在「有无线程」或「1:1 与 1:N 切换」的模式开关。
- **保护的不变量与下游做法**：这条限制保护「一个状态机只有一套语义，规则不按模式分叉」的不变量。下游若要 1:1 多 Bot 与线程协作，直接使用 K8；若要 1:N 映射，按 D6 在 K8 之外基于核心包独立组合。

**D6. 1:N 的参考实现，等有下游开 issue 再做。** issue 要写清楚三件事：channel 里有哪些人，Bot 跨 channel 要记住什么，预期并发多少。参考实现从那个下游的真实接入里提炼，就像 K8 是从 AiphaBee 的接入里提炼出来的。

## 3. 后果

- 下游现在就能用核心包实现任一种形态，不必等 SDK 内置。
- 在 1:1 形态下，一个 Bot 需要同时用多个 runtime 或模型处理多件事时，不需要拆出多个 Agent 或分裂记忆；写记忆仍收口到唯一的 writer（协调者 `main`）和 dream，单 writer 不变量不被破坏。只有声明 `readerResourceFolders: true`、`capabilities.resume: true` 且 `!capabilities.durableLane` 的 adapter（非 durable Pi、Claude Code、Codex、agy）能作为执行者线程运行（[ADR-057](./ADR-0057-bot-threads.md) D4、[ADR-064](./ADR-0064-model-profiles-and-provider-selection.md) D4）。
- Bot、线程、群与团队的状态和规则落在 K8 包或 Host 中，不放进核心包。核心包不 import K8 包，由 `check:release-graph` 保证。
- 走 1:N 形态时还要处理下面这些问题，到时在对应的 issue 里定：
  1. **home 回收。** 会话多、寿命短，home 会越积越多。归档 Bot 目前不会删它的 home，回收规则需随保留策略一并确定。
  2. **跨会话的共享记忆。** 由 Host 放进每一轮的上下文；SDK 不加跨 Agent 的记忆。
  3. **persona 更新。** 每次更新要投影 N 次，成本随会话数线性增长。
  4. **设备并发。** 设备上能同时跑的任务数不随 Agent 数线性扩张，受设备并发预算约束（K8 默认 `DEVICE_CONCURRENCY = 16`，其中 1 槽预留给 `main`，用户可在 Settings 调整，见 [ADR-057](./ADR-0057-bot-threads.md) D3）。
  5. **发言规则和权限。** 沿用 K8 的做法：mention 模式、`memberMentions`、principal 校验。

## 4. 不采用的方案

- **SDK 核心包内置多种产品形态让下游选。** 没有真实消费者的第二套参考实现只能靠猜测，维护面和测试矩阵都会翻倍。
- **在 K8 里加模式开关。** 理由见 D5，每条规则都会按模式分叉。
- **把「一个 Bot 对一个 Agent」或线程概念写进核心包（例如让 K4 按 Bot 或按线程排队）。** 会挡住 1:N 形态，也会把协作层状态耦合进执行核心；单线程单活与 Bot 并发由 K8 维护即可。
- **为每个 runtime 或每个线程建独立 Agent（借 1:N 实现多模型并行）。** 会让同一个 Bot 的记忆按 home 分裂、persona 反复投影并带来 home 回收负担；用同一 home 下的 `memory-reader` 线程即可按线程切换 runtime 和模型，同时保持「一个 Bot 一份记忆」。
