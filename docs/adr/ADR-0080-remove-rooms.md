---
schemaVersion: archcontext.adr/v1
title: 封存群聊引擎，群组改由 Host 基于线程呈现
decidedAt: 2026-12-11
appliesTo:
  - capability.sdk.sdk-root
---

# ADR-0080：封存群聊引擎

追踪 [#3048](https://github.com/aimpact-inc/byok-sdk/issues/3048)。

## 决策

SDK 删除群聊引擎的席位、轮次、发言、外部群聊模式及相关存储和投影。Outcome v4 删除 `speech`、`room_call`、`create_room` 和 `update_room`。Main Bot 在 owner 权限的 `main` Turn 仍可写 `team_note`（跨 Bot 委派及 `cancel_delegation` 已由 [ADR-0083](./ADR-0083-remove-cross-bot-delegate.md) 移除）。IM 的已验证群消息记为 `group_unsupported`，只写审计。

后续由桌面 Host 提供 BBS 群组视图。Host 保存群组、帖子及帖子与 root 的对应关系。发帖后 Host 把整帖作为 owner 输入投进被 @ 的 Bot 的 `main`，开一个新 root；没有 @ 时交给 Main Bot。`main` 只拆解和调度，用 `open_thread` 派出自己的工作线程，不直接执行。回帖取自这些 root 下的 `main` 回复和线程。Bot 在帖子回复里写 `@名字` 呼叫另一个 Bot；桌面 Host 用现有的 owner 转发（`BotCollaboration.forward`，ADR-057）把这条回复转进被呼叫 Bot 的 `main`，被呼叫的 Bot 按 `bot` 权限读到它。每条 owner 帖子之后最多呼叫 2 次。SDK 不为此改动。K8 的输入和账本只处理线程与信箱，不持有群组或帖子。

同时删除 client daemon 的本地 TeamWorkspace，以及 `byok-agent team`、Codex/Pi relay 和专用 Team MCP helper。

## 原因

信箱和线程已能覆盖 Bot 间的工作分派、回复和跟进。用户只需理解帖子归谁处理，不必再理解席位、抢话窗口和发言轮次。

## 发布与封存

本次并入 0.53.0 的升级。Outcome 保持 `bot-turn-outcome.v4`，K8 格式保持 11，托管存储保持 10，switch export 保持 6。桌面 Host 库由独立 PR 升至 schema 16。各 Host 以新存储启动，不迁移旧数据。原实现完整封存在 [`archive/rooms`](https://github.com/aimpact-inc/byok-sdk/tree/archive/rooms)，指向 `61381e2de`。
