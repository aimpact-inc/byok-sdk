---
schemaVersion: archcontext.adr/v1
title: "TS 版和 Rust 版长期并行，架构、API 和 ADR 以 Rust 版为准"
decidedAt: 2026-12-24
appliesTo:
  - capability.sdk.sdk-root
---

# ADR-0094：TS 版和 Rust 版长期并行，架构、API 和 ADR 以 Rust 版为准

> **来源**：owner 在 2026-12-24 的裁定，记录在 [aimpact-inc/byok-sdk#3497](https://github.com/aimpact-inc/byok-sdk/pull/3497)。
> **修订**：[ADR-0092](ADR-0092-rust-rewrite-first-then-refactor.md) §1 第 2、5 条和 §4，以及第 2 节表里的 ADR。
> **对应**：`byok-rust` 的 [ADR-0007](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0007-carry-results-back.md)。

## 1. 决定

1. TS 版和 Rust 版都长期维护，用户自己选。
2. 架构和公开 API 尽量对齐，以 Rust 版为准：包的边界、模块、名字、概念和接口的形状由 TS 版向 Rust 版靠。只有语言本身决定的写法可以不同，例如大小写、异步和联合类型。
3. ADR 也对齐。同一个问题两边只有一个决定，冲突时以 `byok-rust` 的 ADR 为准。只有一边才有的问题，由那一边自己决定。
4. Salesko 的协调端换成 Rust 版。

不受第 2、3 条影响：

- wire v9 仍以本仓的 golden 为准，两个版本读同一份字节。
- Bot 协作的规则仍按 ADR-0092 §1 第 5 条，以本仓的 `packages/bot-collaboration` 为依据，直到 owner 决定换过去。owner 已经定下以 Rust 版为准的那几条除外，见第 2 节。

## 2. 按 Rust 版改的决定

下面是方向，不是现状。代码改完之前，TS 版仍按“现在”一列运行。改动按 ADR-0092 的顺序做，改完一项就更新原来的 ADR，并从表里删掉。

| 本仓 ADR | 问题 | 现在 | 改成 | 依据 |
| --- | --- | --- | --- | --- |
| [ADR-0026](ADR-0026-domain-model-and-authority.md) §ADR-026 | Agent、Run、Attempt 和 Installation 的叫法 | 一次执行仍叫 `taskId`，一台设备的登记仍叫 `deviceId` | 公开 API 用 `RunId`、`AttemptId`、`InstallationId`。重试产生新的 Attempt，代码已经这样做；原文“禁止用新 `taskId` 表达重试”作废 | [ADR-0003](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0003-one-kernel-one-commit.md) |
| [ADR-0035](ADR-0035-public-package-topology.md) 决定 1 | `server` 要不要独立成包 | 独立，依赖 `cloud` | 和 `cloud` 合成 `host`，Node 监听放在子入口 | [ADR-0002](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0002-crate-topology.md) |
| [ADR-0038](ADR-0038-bot-platform.md) 决定 11 | 哪些拒绝会重试 | 只重试两个 busy 代码 | 按设备给的“可重试”标记 | [ADR-0009](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0009-runs-and-queue.md) |
| [ADR-0046](ADR-0046-bot-shape-agent-unit.md) D4 | Bot 协作包能依赖谁 | 依赖 `client`，`persona.ts` 和 `personal-host.ts` 用到它 | 只依赖 `host`、`store`、`kernel`、`wire` | [ADR-0008](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0008-bot-collaboration-crate.md) |
| [ADR-0049](ADR-0049-host-owned-bot-dreaming.md) D2 | 做梦的默认值 | 默认开启 | 默认关闭，由用户打开 | [ADR-0012](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0012-placement-of-remaining-features.md) |
| [ADR-0057](ADR-0057-bot-threads.md) 线程和回合 | 排队上限、消息合并、取消和停用、主线程续接、回报、重新排队 | 见 `packages/bot-collaboration/src/rules` | 规则 1 到 6、14、15、18。规则 17（外来内容只能提问）是否适用于盯盘回合另定，因为 Rust 版没有盯盘 | [Bot 规则“已定”](https://github.com/aimpact-inc/byok-rust/blob/main/docs/research/2026-12-23-bot-rules.md#已定) |
| [ADR-0058](ADR-0058-external-effect-tools.md) D2 | 动作超时后才查到的结果 | 不收，卡片停在“未知” | 收第一个查到的结果。批准后 24 小时没开始的动作不再执行 | [Bot 规则 7、13](https://github.com/aimpact-inc/byok-rust/blob/main/docs/research/2026-12-23-bot-rules.md#已定) |
| [ADR-0064](ADR-0064-model-profiles-and-provider-selection.md) D2 | 模型档案放在哪里 | `@byok-sdk/protocol` | 归产品，由 Host 提供 | [ADR-0006](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0006-sdk-and-product-boundary.md) |
| [ADR-0084](ADR-0084-standing-rules.md) 决策 2 | 长期免确认规则认什么 | Bot 和动作名 | 再加上动作的定义和账号，任一变了就要重新同意 | [Bot 规则 8、12](https://github.com/aimpact-inc/byok-rust/blob/main/docs/research/2026-12-23-bot-rules.md#已定) |

这几条在 `byok-rust` 有决定，本仓以前没有 ADR，也照它改：

| 决定 | 现在 | 依据 |
| --- | --- | --- |
| 执行的状态只由一个函数决定，一个决定一次提交 | 三份 `task-attempts.ts` 各判断一次；受理和终态分几次写 | [ADR-0003](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0003-one-kernel-one-commit.md) |
| Run 和它的 Attempt 在同一次提交里改变，按行存储 | 分开写；Host 账本一个租户一份 JSON | [ADR-0009](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0009-runs-and-queue.md) |
| 时间由调用方给，等待用时长表示 | 一部分代码自己读系统时间；等待期限是一个时刻 | [ADR-0009](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0009-runs-and-queue.md) |
| 技能和 MCP 网关的机制归 SDK，领域内容归插件 | 机制已经在 SDK；盯盘、报告布局和 `cloudflareCli` 还在协议包和设备端 | [ADR-0006](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0006-sdk-and-product-boundary.md) |

权限类的两条不在表里，由 owner 单独裁定：无人值守时怎样处理审批（[ADR-0037](ADR-0037-minimal-guardrails.md)），以及文件范围里能不能用硬链接（[ADR-0043](ADR-0043-explicit-file-scope.md)）。裁定之前本仓的决定不变。

## 3. 没有选

- **TS 版逐渐停用。** 两个版本各有用处。例如 TS 版能在 Cloudflare Workers 上经 Hyperdrive 用 Postgres，Rust 版的 [Postgres store](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0010-postgres-store.md) 不能经过按事务分配会话的代理。
- **只对齐包结构，名字和接口不变。** 用户在两个版本之间换的时候，要重新学一套概念。
- **把 Rust 版的 ADR 复制一份到本仓。** 同一个决定会有两份正文，改一次要改两处。所以这里只写链接和差别。

## 4. 代价

- TS 版的公开接口会有一次大的破坏性改动。
- 按行存储会改 SQLite 的表结构。现有的库怎样处理，另外批准。
