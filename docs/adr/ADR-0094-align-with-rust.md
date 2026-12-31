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
7. Bot 协作的规则也以 Rust 版为准（owner 2026-12-29 的决定，记录在 [#3612](https://github.com/aimpact-inc/byok-sdk/issues/3612#issuecomment-8184724612)）。`packages/bot-collaboration` 是 `byok-bot-collaboration` 的移植，建在 `Runs` 上；以前的规则、账本和它们的存储格式都已删除。两边用同一份 813 条录制的用例，TS 版答得不一样的每一条都写在 `packages/bot-collaboration/src/__tests__/rule-cases.test.ts` 里，带理由。TS 版自己保留的行为见第 6 节。

不受第 2、3 条影响：

- wire v9 的帧和 HTTP golden 仍以本仓为准，Bot 协作里和 wire 上限冲突的地方也按 wire。密封内容 v2 的测试向量由 [byok-rust 生成](https://github.com/aimpact-inc/byok-rust/blob/518e0832/crates/byok-wire/examples/sealed_vectors.rs)，本仓整份引用，见 [ADR-0092 第 1 节第 4 条](ADR-0092-rust-rewrite-first-then-refactor.md)。

## 2. 按 Rust 版改的决定

下面是方向，不是现状。代码改完之前，TS 版仍按“现在”一列运行。改动按 ADR-0092 的顺序做，改完一项就更新原来的 ADR，并从表里删掉。

| 本仓 ADR | 问题 | 现在 | 改成 | 依据 |
| --- | --- | --- | --- | --- |

这几条在 `byok-rust` 有决定，本仓以前没有 ADR，也照它改：

| 决定 | 现在 | 依据 |
| --- | --- | --- |
| 时间由调用方给，等待用时长表示 | Host 的 `Runs` 已经这样做：改变状态的步骤由调用方给时间，等待、重试和保留期是时长。`App` 用组装时给的时钟。设备端还有很多代码自己读系统时间 | [ADR-0009](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0009-runs-and-queue.md) |
| 技能和 MCP 网关的机制归 SDK，领域内容归插件 | 机制已经在 SDK；`@byok-sdk/protocol` 已移除，报告布局移至 `examples/desktop-bot-app/src/reports/layout/`；设备端仅剩 `DeviceEngineOptions.resolveOfferOptions` 中的 `cloudflareCli` | [ADR-0006](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0006-sdk-and-product-boundary.md) |

已完成并从上表移除的条目（[#3524](https://github.com/aimpact-inc/byok-sdk/issues/3524)）：
- 纯状态核单次提交与统一按行存储（`decideAttempt` / `decideRun` / `decideHeadApproval` + SQLite/Postgres `runs`/`requests`/`queues`/`extension_rows`/`extension_places`，`run.json` 与 `attempt.json` 全量一致）。
- [ADR-0049](ADR-0049-host-owned-bot-dreaming.md) D2（做梦默认关闭）、[ADR-0057](ADR-0057-bot-threads.md)（Bot 线程与回合规则 1–6、14–18 与按行存储）、[ADR-0058](ADR-0058-external-effect-tools.md) D2（24h 批准启动期限、`Unknown -> Later` / `find` 与 24h `not_found_out`）、[ADR-0084](ADR-0084-standing-rules.md)（长期规则按 `(owner, scope, action, actionDigest, target)` 存于 Bot 行存储，单次提交 `propose_rule` 与 `ApproveAlways`）。

已完成并从上表移除的条目（[#3611](https://github.com/aimpact-inc/byok-sdk/issues/3611)）：
- Host 只剩一套：`App` 和 `Runs`，单进程用 `openEmbeddedHost`。`createByokServer`、`createByokCloud`、执行核心和它的账本都已删除。[ADR-0035](ADR-0035-public-package-topology.md) 决定 1（`server` 并入 `host`，Node 部分在 `@byok-sdk/host/node`）和 [ADR-0038](ADR-0038-bot-platform.md) 决定 11（按设备给的 `retryable` 重试）随之完成。

已完成并从上表移除的条目（[#3610](https://github.com/aimpact-inc/byok-sdk/issues/3610)）：
- [ADR-0026](ADR-0026-domain-model-and-authority.md) §ADR-026：设备端公开 API（`openDevice`、`OpenedDevice`、`DeviceStatus.installation`、`McpToolCallContext.attempt`、`DeviceEngineOptions.resolveOfferOptions({ attempt })`、`whenTaskSettled`、`readTaskMcpObservations`、`waitForTaskMcpObservations`、`requestToolAuthorization`）已改用 `InstallationId` 和 `AttemptId`（wire v9 报文字段与 `EmbeddedPairingServer` 宿主机契约保留既有字段名）。
- [ADR-0064](ADR-0064-model-profiles-and-provider-selection.md) D2：逻辑模型档案已归产品/Host 拥有（`@byok-sdk/protocol` 已在 [#3613](https://github.com/aimpact-inc/byok-sdk/pull/3613) 拆包中移除，桌面端放在 `examples/desktop-bot-app/src/host/keys/model-profiles.ts`）。

0.58.0 发版前对齐（[#3526](https://github.com/aimpact-inc/byok-sdk/issues/3526)）：
- [#3649](https://github.com/aimpact-inc/byok-sdk/pull/3649)（`ecdae89d0`）`AccessToken`（`@byok-sdk/store` / `@byok-sdk/host`）：移除 `TokenSigner`、`AccessTokenClaims` 和 `createHmacTokenSigner`，改为随机不透明令牌（仅存 SHA-256 哈希和 `expires_at`），与 `byok-rust@63597647` 对齐。
- [#3650](https://github.com/aimpact-inc/byok-sdk/pull/3650)（`b0baeb8d8`）`Schedule`、`AgentMessageInput`、`AgentMessage`、`Work`、`readRequest`、`Follower.preparation` 和 Unicode `\p{White_Space}` trim（`@byok-sdk/host` / `@byok-sdk/wire/internal` / `@byok-sdk/bot-collaboration`）：`checkRoutineSchedule` / `nextRoutineOccurrence` 移入 `@byok-sdk/wire/internal`，`Schedule.next` 超范围返回 `null`、`Schedule.local` 返回 `'an unknown time'`；`AgentMessageInput` 改为带类型的 `{ tenant, installation, run, attempt, payload }` 并移除 `context` / `Work.messageContext` / `RunRequest` / `AgentMessage.decidedAt`；`readRequest` 直接返回 `TaskOfferPayload`。

盯盘已于 [#3525](https://github.com/aimpact-inc/byok-sdk/issues/3525) 完整移出 `bot-collaboration` 和 `protocol`，成为产品组装的可插拔插件（合约在 `@byok-sdk/watch-worker/contract`，Host 侧规则、独立 `watch.sqlite` 存储与崩溃安全命中确认桥在 `@byok-sdk/watch-worker/host`）。核心只有通用的 `trigger` 命令；命中以 `outside` 权限送到主线程 `main`，主线程可以回复和提问，用户回答之后才开始做事，[ADR-0059](ADR-0059-watch-triggers.md) D7 和 [ADR-0063](ADR-0063-watch-source-channel-decoupling.md) D4.2 已同步修订。这个插件是产品组装的扩展包，不是只能装技能和 MCP server 的 Agent Plugins 文件夹。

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
- 按行存储改了 SQLite 和 Postgres 的表结构。Host 只打开这一版自己建的库，旧库不转换也不改动，设备要重新配对（owner 2026-12-28 的决定，记录在 [#3611](https://github.com/aimpact-inc/byok-sdk/issues/3611)）。
- 桌面端 0.57 的数据在第一次启动时转换一次，owner 已经批准（2026-12-29，[#3612](https://github.com/aimpact-inc/byok-sdk/issues/3612#issuecomment-8188893632)）。Bot 和它的记忆、报告、页面、频道、连接、AI 账号和配对的手机留下；聊天、线程、例行任务和“一直允许”不带过来，原文件留在磁盘上。前提是退回 0.57 仍然可用，由 CI 证明。

## 6. Bot 协作里 TS 版保留的行为

- **做梦会整理记忆文件。** Rust 版的一晚只写一份报告。开关、钟点和时区按 Bot 设置，这一点来自 Rust 版。没有新回合的一晚跳过；还没有设备接手的一晚让位给用户的消息、回答、转发和清空上下文。
- **消息里的图片进入 offer。** Rust 版会挡住这样的回合。
- **关闭例行任务的线程时，在同一次提交里检查这个例行任务。**
