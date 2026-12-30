---
schemaVersion: archcontext.adr/v1
title: "先完成 Rust 版，再按它重构 TS 版"
decidedAt: 2026-12-23
appliesTo:
  - capability.sdk.sdk-root
---

# ADR-0092：先完成 Rust 版，再按它重构 TS 版

> **来源**：owner 在 2026-12-23 的裁定，记录在 [aimpact-inc/byok-sdk#3471](https://github.com/aimpact-inc/byok-sdk/pull/3471)。Rust 版的计划见 [aimpact-inc/byok-rust 的 plan.md](https://github.com/aimpact-inc/byok-rust/blob/main/docs/plan.md)，替换顺序见它的 [ADR-0001](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0001-new-repository-and-replacement-order.md)，带回本仓的做法见 [ADR-0007](https://github.com/aimpact-inc/byok-rust/blob/main/docs/adr/0007-carry-results-back.md)。
> **修订**：[产品方向](../product-direction.zh-CN.md) S7 “沿用 TypeScript Host” 的建议。它现在只描述 Rust 版通过下游验收之前的 TS 版。
> **被修订**：2026-12-24 由 [ADR-0094](ADR-0094-align-with-rust.md) 修订第 1 节第 2、4、5 条、第 4 节和第 5 节。两个版本都长期维护，公开 API 和 ADR 也以 Rust 版为准，Salesko 的协调端换成 Rust 版。
> **修订**（2026-12-29，[ADR-0094](ADR-0094-align-with-rust.md) 第 1 节第 7 条）：§1 第 5 条不再成立，Bot 协作的规则以 Rust 版为准。

## 1. 决定

1. SDK 用 Rust 在独立仓库 `byok-rust` 重写。先替换设备端，再替换协调端，最后接下游：先 Salesko 的 local agent，稳定后再接 AiphaBee 桌面。
2. 本仓的 TS 版不退役。Rust 版通过下游验收之前，它照常维护和发版，可以先做三件事：删掉没有下游在用的功能，加依赖检查，切开反向引用。状态规则、存储和包的重构等下游验收之后再做，一次一项，行为不变，[ADR-0094](ADR-0094-align-with-rust.md) 第 2 节列出的除外。最后一步是在本仓里重新整理包，边界、名字、职责、依赖方向和公开 API 对齐 Rust 版的 crate。
3. 两个版本之间只有 wire v9 这一个接触面。不共用数据库、store 目录或 Agent home，也不双写。
4. 每份数据只有一个来源。wire v9 的帧和 HTTP golden 以本仓为准，`byok-rust` 整份引用。密封内容 v2 的 [sealed-content-v2.json](https://github.com/aimpact-inc/byok-rust/blob/518e0832/crates/byok-wire/tests/golden/sealed-content-v2.json) 以 `byok-rust` 为准，本仓逐字节引用。状态规则以后由 `byok-rust` 的内核导出数据文件，本仓整份引用。
5. Salesko 的协调端换成 Rust 版，切换之前保留 TS 版。Bot 协作是 SDK 的核心功能，在 `byok-rust` 里做成独立的 crate，规则以本仓的 `packages/bot-collaboration` 为依据；行情和盯盘是产品功能，不移植。

## 2. 对本仓改动的要求

| 改动 | 要做什么 | 保护什么 |
| --- | --- | --- |
| 改 wire v9 的 payload 或 golden | 在 `byok-rust` 开 issue，附上提交 | 两边能读同一份字节 |
| 改任务的状态规则：`packages/protocol/src/task-state.ts`、`packages/cloud/src/inbound.ts`、三套 `task-attempts`、`task-runner/reducer*.ts` | 同上 | 重写依据的规则不过期 |
| 改 Bot 协作的规则：`packages/bot-collaboration/src/rules` | 同上 | 重写依据的规则不过期 |
| 升到 wire v10 | 先和 `byok-rust` 商定时间 | Rust 版过设备端里程碑之前换 major，是它的停止条件 |

其他改动照常，不需要等 Rust 版。

## 3. 用户的数据

下游切到 Rust 版时重新配对，新版不读旧账本。

- **AiphaBee 桌面**：现有数据都来自 owner 的测试账号，切换时不保留，聊天记录也不导入。如果切换前有了真实用户，要重新决定。
- **Salesko**：旧数据原样留在磁盘上，新版验证通过后再清理。

## 4. 没有选

- **两边同时重构**：规则还没经过下游验证就写两遍，每次修改要改两处。
- **另建一个 TS 仓库再搬代码**：本仓每天都在修缺陷和发版，搬的过程中每个修复都要做两遍，CI、发版和 issue 也要重建。
- **TS 版退役**：两个版本都长期维护，由用户选，见 [ADR-0094](ADR-0094-align-with-rust.md)。

## 5. 代价

两套实现会并存较长时间。TS 版的状态规则和存储要等 Rust 版验证之后才系统处理，期间修缺陷、删没人用的功能、切依赖。
