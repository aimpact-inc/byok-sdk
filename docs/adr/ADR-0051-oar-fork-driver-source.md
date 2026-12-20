---
schemaVersion: archcontext.adr/v1
title: runtime 协议驱动来自 OAR fork，BYOK 改动是 fork 分支上的 commit 序列
decidedAt: 2026-11-11
appliesTo:
  - capability.sdk.sdk-root
  - component.sdk.client-execution
---

# ADR-051：OAR fork 作为 runtime 协议驱动的来源

> **来源**：parent issue [#1851](https://github.com/Ancienttwo/byok-sdk/issues/1851)（owner 2026-11-11 的决定和批准）；做法见 [#1852](https://github.com/Ancienttwo/byok-sdk/issues/1852) 和其上的 planner `decision` 评论。
> **例外的依据**：Pi 见 [#1855 的 decision 评论](https://github.com/Ancienttwo/byok-sdk/issues/1855#issuecomment-6799690796)；Hermes 见 [#1854](https://github.com/Ancienttwo/byok-sdk/issues/1854) 的第一条评论和 body。
> **关联**：`packages/client/vendor/oar/PROVENANCE.md`（改动清单、bump 流程）、`scripts/ci/oar-sync.mjs`。
> **修订（2026-12-16）**：在 `0.155.2` bump 中改为固定路径全量投影 `packages/client/vendor/oar/` 与单一 fail-closed 执行漏斗 `shared/byok-host.ts`（`runWithByokOarHost`），不再手工挑选脱水文件清单，也不在每个 runtime/reader 签名上透传注入参数。
> **修订（2026-12-21，[#3397](https://github.com/aimpact-inc/byok-sdk/issues/3397)）**：各 runtime 共用的进程表、终端、脱敏和查询期限工具归 SDK，fork 里的对应文件转接到 SDK 模块（D5）。fork 分支从此只在 SDK 的 vendor 目录里能编译。

本 ADR 随 #1852 合入；Claude 驱动的迁移（#1853）和 Hermes adapter 的封存（#1854）各自落地。

## 1. 背景

SDK 的 runtime 驱动有两种来源：Codex、Grok、OpenCode、Antigravity、dsh 取自 `packages/client/vendor/oar/` 里的 OAR 拷贝；Claude、Hermes、Pi 由 SDK 自己写。OAR 的拷贝是一份文件快照，22 个文件带 BYOK 改动，每次换上游版本都要从上游新字节开始把改动手工重套一遍。上游走得快（2026-10-01 是 0.10.2，钉住的 `45488e7` 是 0.94.0），而 owner 只能以 fork 的方式维护 OAR：上游不一定收 PR，但会修 issue。

## 2. 决定

### D1. 驱动来源

每个 runtime 的协议驱动（起进程、读写协议、把原生事件折成 session 记录）来自 OAR fork `Ancienttwo/oar`。SDK 的 adapter 只留 SDK 自己的东西：能力声明、到 SDK 记录的投影、凭证保管、隔离、工具授权。例外见 D4。

### D2. fork 的形状

- BYOK 改动写在 fork 的分支 `byok/<上游版本>` 上，分支从上游的 release commit 切出。一条不变量一个 commit，commit message 第一行写不变量，最后一行写上游去向。
- `packages/client/vendor/oar/` 是这个分支的全量源码投影（同步全部 `packages/oar/src/**`、`LICENSE`、`.github/runtime-versions.json`），固定路径不含 `<上游短 sha>`；`tsup` 构建时按可达 bridge closure 自动 tree-shake，未被引用的 OAR 文件不进入打包产物。
- 同步文件集合与 `source-manifest.json` 里的 hash、`commit`、`fork` 字段只由 `scripts/ci/oar-sync.mjs` 写。manifest 同时记上游 commit 和产出这些字节的 fork commit，并对任何未在 `delta` 登记的改动或新增文件 fail closed。
- 必需 CI 不联网：它按 manifest 的 hash 检查 vendor 字节。脚本输出等于 vendor 目录，是 bump 时由操作者跑的检查。
- 换上游版本时从新 tag 切出下一个 `byok/<上游版本>` 分支并重放改动；已发布的 `byok/*` 分支不 force-push。流程写在 `packages/client/vendor/oar/PROVENANCE.md` 的「Upgrade workflow」。

### D3. 改动的五类不变量、薄缝与减少改动的路

所有执行、环境、权限和观测不变量收口到单一 fail-closed 宿主边界 `shared/byok-host.ts`（`runWithByokOarHost`）：

1. **进程由调用方持有**：`shared/executable/{process,run,isolated,version,resolve,windows-shim}.ts`、`shared/login.ts` 与 `shared/acp/terminal.ts` 在 `runWithByokOarHost` 作用域外 fail closed，不带 `cross-spawn` / `which` / `jsonc-parser` 依赖，进程树归 SDK 的 process-tree authority（Win32 Job Object + POSIX 进程组）。上游 runtime 与 reader 保持上游签名，不逐文件穿透注入参数。
2. **环境变量只用显式传入的，不合并宿主环境**：`shared/environment.ts` 及显式默认 `process.env` 的入口一律以空对象起步，由 SDK 显式构造允许列表。
3. **权限请求没有放行的默认值**：`shared/acp/client-app.ts` 与 `shared/stream-json/permission.ts` 默认拒绝/取消，只有显式传入宿主 hook 才响应。
4. **每条 record 与凭证脱敏都经 SDK 边界**：`onRecord` / `onReady` / `explicitCredentials` 通过 `ByokOarHost` 接入；协议感知的凭证红线与 16 MiB 文本留存预算在共享层保护。
5. **由文本规则选出的 failure class 显式标记（`fromText`）**：SDK 把它当 `unknown` 发出，不误分类为结构化故障。

每处仍留在 fork 的文件改动须在 `source-manifest.json` 的 `delta` 字段注明保护的不变量；减少改动靠向上游提 issue 或复用上游新扩展点，上游满足后在下一次 bump 删除对应 commit。

### D4. 例外

- **OpenCode 使用公开 npm 包**。沿用 [#3390](https://github.com/aimpact-inc/byok-sdk/pull/3390) 验证的隔离会话和进程所有权。BYOK 在 ACP 转发层处理无人值守的权限请求与子任务边界，在会话层处理排队取消与原生错误证据。驱动和辅助进程随客户端一起安装。打包 Host 保留客户端及其依赖，按 [升级说明](../releases/host-upgrade-0.57.0.md#opencode-runtime) 提供 Node，无需维护 OpenCode fork。

- **Pi 和 pi-durable 留在 SDK**，没有退出条件。SDK 自己就是 Pi 的 host：把 Pi 当库嵌进自己的进程，在 `packages/client/src/bin/pi-rpc-host.ts` 装 extension；上游 OAR 的 pi 做的是同一层的事，没有调用方注入 extension 的口子，凭证从 Pi 的 agent dir 读，子进程环境从 `process.env` 起算，也没有 prepared lane。这个例外保护的不变量：provider key 只经一次性私有 IPC 进 host 的内存，子进程只看到显式环境；每次工具调用过 SDK 的授权 hook，文件范围和 subagent 闸门作为 SDK extension 装入；prepared 和 durable 两条 lane（按 execution 的副本、和 lease 绑定的写锁、重启预算）。
- **Hermes 不搬到 fork，runtime adapter 封存**（#1854）。删除前在 main 最后一个带 adapter 的 commit 上打 tag `archive/hermes-runtime-adapter`（2026-11-12 起只有 main 一条 lane）。重启条件：上游 OAR 提供 hermes runtime，或者有产品要用 Hermes runtime。恢复时从 tag 取代码，按本 ADR 的规则走 fork。

### D5. 共用工具归 SDK

用公开 npm 包的 runtime（OpenCode、Grok、Antigravity）和 Pi 也需要进程表、持有管道的关闭、ACP 终端宿主、凭证脱敏和查询期限。这些工具只有一份实现，在 `packages/client/src/runtime/`，是 SDK 的普通 TypeScript 模块：

- `process-table.ts`、`pipe-close.ts`、`query-deadline.ts`、`acp-terminal-host.ts`、`credential-redactor.ts`、`redact-text.ts`。它们不读 `runWithByokOarHost` 的作用域，调用方把 `spawnTerminal`、取消信号和显式凭证作为参数传入。
- fork 里的对应文件只做转接，从宿主作用域取出这些值再传给 SDK 模块。转接文件在 `source-manifest.json` 里照常登记 `delta`。
- OpenCode、Grok、Antigravity、Pi 和 ACP 终端的构建入口不含任何 `vendor/oar` 源码，由 `packages/client/scripts/check-adapters-entry.mjs` 在每次构建时检查。

`shared/byok-host.ts` 留在 fork，它是 SDK 和剩余 fork runtime 之间的边界，随最后一个 fork runtime 一起删除。

## 3. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| vendor 目录里清单列出的文件和 manifest 的 hash 不手改 | 一个改动只有一个编写处，vendor 字节能追到 fork 上的某个 commit | 在 fork 的 `byok/*` 分支上加或改 commit，再跑 `oar-sync.mjs` |
| fork 里新增的代码放新文件；上游文件只为 `source-manifest.json` 的 `delta` 列出的不变量而改，且进程/环境/权限隔离统一走 `shared/byok-host.ts` | 每处改动能单独 rebase、单独丢掉，bump 的冲突落在一条具体的不变量上，且不向每个 runtime/reader 散落注入参数 | 新行为写成新文件或通过 `runWithByokOarHost` 提供宿主能力，由 SDK adapter 组合上游的函数；确需改上游文件时，先在 `source-manifest.json` 登记 `delta` 不变量说明 |
| 共用工具只在 `packages/client/src/runtime/` 改，fork 里的转接文件不加规则 | 脱敏规则和进程归属只有一份，所有 runtime 同时得到同一个修正 | 改 SDK 模块；只对某个 fork runtime 成立的规则写在该 runtime 自己的文件里 |
| 已发布的 `byok/*` 分支不 force-push | 旧的 pin 仍能复现 | 修正写成新 commit，或在下一个 `byok/*` 分支里改 |
| 新 runtime 的驱动不在 SDK 里另写 | 驱动只有一个来源，换上游版本时一起 bump | 把上游的 runtime 选进 fork；上游没有的，先向上游提 issue，或者按 D4 的写法由 owner 定一个带不变量的例外 |
| 搬驱动不放宽凭证隔离和 approval 完整性，不改 `*_RUNTIME_CAPABILITIES` 的值和 runtime-contract 的断言 | 现有 Host 看到的行为和能力不变 | 保不住的能力作为 boundary question 回到 #1851 |

## 4. 不在本 ADR 内

- 把线上协议统一成 ACP：owner 放弃了这个方向，上游 OAR 自己对 Claude、Codex、Pi 也用原生通道。
- 能力声明里的「保证等级」：owner 还没有决定。
