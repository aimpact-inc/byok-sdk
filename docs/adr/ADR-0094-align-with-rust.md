---
schemaVersion: archcontext.adr/v1
title: "TS 版和 Rust 版长期并行，架构、API 和 ADR 以 Rust 版为准"
decidedAt: 2026-12-24
appliesTo:
  - capability.sdk.sdk-root
---

# ADR-0094：TS 版和 Rust 版长期并行，架构、API 和 ADR 以 Rust 版为准

> **来源**：owner 在 2026-12-24 的裁定，记录在 [aimpact-inc/byok-sdk#3497](https://github.com/aimpact-inc/byok-sdk/pull/3497)。
> **修订**：[ADR-0092](ADR-0092-rust-rewrite-first-then-refactor.md) §1 第 2、4、5 条、§4 和 §5，[ADR-0059](ADR-0059-watch-triggers.md) D7，[ADR-0063](ADR-0063-watch-source-channel-decoupling.md) D4.2，以及第 2 节表里的 ADR。
> **对应**：`byok-rust` 的 [ADR-0007](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0007-carry-results-back.md)。

## 1. 决定

1. TS 版和 Rust 版都长期维护，用户自己选。
2. 架构和公开 API 尽量对齐，以 Rust 版为准：包的边界、模块、名字、概念和接口的形状由 TS 版向 Rust 版靠。只有语言本身决定的写法可以不同，例如大小写、异步和联合类型。
3. ADR 也对齐。同一个问题两边只有一个决定，冲突时以 `byok-rust` 的 ADR 为准。只有一边才有的问题，由那一边自己决定。
4. Salesko 的协调端换成 Rust 版。
5. 对齐是为了清掉 TS 版的技术债，给长期维护打基础。没有下游在用、Rust 版也不做的功能先删，剩下的再重构，见第 3 节。
6. 盯盘是可插拔的插件。产品组装时装上才有，SDK 的核心不认识它。

不受第 2、3 条影响：

- wire v9 的帧和 HTTP golden 仍以本仓为准。密封内容 v2 的测试向量由 [byok-rust 生成](https://github.com/aimpact-inc/byok-rust/blob/518e0832/crates/byok-wire/examples/sealed_vectors.rs)，本仓整份引用，见 [ADR-0092 第 1 节第 4 条](ADR-0092-rust-rewrite-first-then-refactor.md)。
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
| [ADR-0057](ADR-0057-bot-threads.md) 线程和回合 | 排队上限、消息合并、取消和停用、主线程续接、回报、重新排队 | 见 `packages/bot-collaboration/src/rules` | 规则 1 到 6、14、15、18 | [Bot 规则“已定”](https://github.com/aimpact-inc/byok-rust/blob/main/docs/research/2026-12-23-bot-rules.md#已定) |
| [ADR-0058](ADR-0058-external-effect-tools.md) D2 | 动作超时后才查到的结果 | 不收，卡片停在“未知” | 收第一个查到的结果。批准后 24 小时没开始的动作不再执行 | [Bot 规则 7、13](https://github.com/aimpact-inc/byok-rust/blob/main/docs/research/2026-12-23-bot-rules.md#已定) |
| [ADR-0064](ADR-0064-model-profiles-and-provider-selection.md) D2 | 模型档案放在哪里 | `@byok-sdk/protocol` | 归产品，由 Host 提供 | [ADR-0006](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0006-sdk-and-product-boundary.md) |
| [ADR-0084](ADR-0084-standing-rules.md) 决策 2 | 长期免确认规则认什么 | Bot 和动作名 | 再加上动作的定义和账号，任一变了就要重新同意 | [Bot 规则 8、12](https://github.com/aimpact-inc/byok-rust/blob/main/docs/research/2026-12-23-bot-rules.md#已定) |

这几条在 `byok-rust` 有决定，本仓以前没有 ADR，也照它改：

| 决定 | 现在 | 依据 |
| --- | --- | --- |
| 执行的状态只由一个函数决定，一个决定一次提交 | 两份 `task-attempts.ts` 各判断一次；受理和终态分几次写 | [ADR-0003](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0003-one-kernel-one-commit.md) |
| Run 和它的 Attempt 在同一次提交里改变，按行存储 | 分开写；Host 账本一个租户一份 JSON | [ADR-0009](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0009-runs-and-queue.md) |
| 时间由调用方给，等待用时长表示 | 一部分代码自己读系统时间；等待期限是一个时刻 | [ADR-0009](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0009-runs-and-queue.md) |
| 技能和 MCP 网关的机制归 SDK，领域内容归插件 | 机制已经在 SDK；报告布局和 `cloudflareCli` 还在协议包和设备端 | [ADR-0006](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0006-sdk-and-product-boundary.md) |

盯盘已于 [#3525](https://github.com/aimpact-inc/byok-sdk/issues/3525) 完整移出 `bot-collaboration` 和 `protocol`，成为产品组装的可插拔插件（合约在 `@byok-sdk/watch-worker/contract`，Host 侧规则、独立 `watch.sqlite` 存储与崩溃安全命中确认桥在 `@byok-sdk/watch-worker/host`）。核心只留下通用的 `BotCollaboration.input(..., { threadId: mainThreadId(botId), authority: 'bot' })`；命中送到主线程 `main`，由主线程决定是否回复、提问或开线程，[ADR-0059](ADR-0059-watch-triggers.md) D7 和 [ADR-0063](ADR-0063-watch-source-channel-decoupling.md) D4.2 已同步修订。这个插件是产品组装的扩展包，不是只能装技能和 MCP server 的 Agent Plugins 文件夹。

以下两项权限决定由 owner 单独裁定。在此之前，TS 保留现有规则：

- 文件范围里能不能用硬链接，见 [ADR-0043](ADR-0043-explicit-file-scope.md)。
- 用户选了“一直允许”的 MCP 工具，在参数涉及命令或受保护路径时是否仍要询问，以及能否长期禁止单个工具。TS 保留这两项控制，暂不跟随 [Rust ADR-0013 第 5 条](https://github.com/aimpact-inc/byok-rust/blob/56c23532/docs/adr/0013-plugin-package.md)。

## 3. 先删的

只删 git 能还原的代码。数据表和已发布的迁移文件留到改表结构的时候一起处理。wire v9 的类型和 golden 不动：设备不再声明对应的能力，收到这类消息时照常处理后面的消息。

| 删什么 | 留下什么 |
| --- | --- |
| 按需查找工具（`exposure: 'search'` 和 `mcp/hub`） | MCP 网关 |
| Host 下发的技能包 | 本机技能库和它用的检查 |
| Host 发起的记忆修改和投影 | 做梦用的 `agentMemoryCommit` 和 agent 自己的记忆工具 |
| Host 下发加密的 provider key | `core` 里的封装和拆封 |
| 内存版 store 里和 SQLite、Postgres 重复的部分，以及 `storage: { kind: 'memory' }` | SQLite 和 Postgres 两套；SQLite 组装现在还靠内存的部件（配对码、nonce、在线状态等），到改表结构时再定 |
| 程序的升级和回滚：`upgrade apply`、`rollback`、`status` | `upgrade check`，AiphaBee 的更新脚本在用；`upgrade recover`，它收尾中断的同版本重装和 0.57 留下的升级；后台服务的安装和启停；版本标识 |

依据：[byok-rust 的 ADR-0012](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0012-placement-of-remaining-features.md) 和 [ADR-0003](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0003-one-kernel-one-commit.md) 第 6 条，以及 AiphaBee 和 Salesko 的产品代码里没有调用。npm 上有没有别人在用，查不到。

## 4. 没有选

- **TS 版逐渐停用。** 两个版本各有用处。例如 TS 版能在 Cloudflare Workers 上经 Hyperdrive 用 Postgres，Rust 版的 [Postgres store](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0010-postgres-store.md) 不能经过按事务分配会话的代理。
- **只对齐包结构，名字和接口不变。** 用户在两个版本之间换的时候，要重新学一套概念。
- **把 Rust 版的 ADR 复制一份到本仓。** 同一个决定会有两份正文，改一次要改两处。所以这里只写链接和差别。

## 5. 代价

- TS 版的公开接口会有一次大的破坏性改动。第 3 节的删除在它之前，随平常的版本发布。
- 按行存储会改 SQLite 的表结构。现有的库怎样处理，另外批准。
