---
schemaVersion: archcontext.adr/v1
title: runtime 协议驱动来自公开 npm 包 @botiverse/oar，BYOK 通过私有中继层持有子进程与隔离不变量
decidedAt: 2026-12-23
appliesTo:
  - capability.sdk.sdk-root
  - component.sdk.client-execution
---

# ADR-0092：runtime 协议驱动来自公开 npm 包 `@botiverse/oar`

> **来源**：[#3439](https://github.com/aimpact-inc/byok-sdk/issues/3439)。
> **取代**：已同提交删除的 `ADR-0051`（OAR fork 作为 runtime 协议驱动的来源）。
> **例外依据**：Pi 见 [#1855](https://github.com/Ancienttwo/byok-sdk/issues/1855#issuecomment-6799690796)；Hermes 封存见 [#1854](https://github.com/Ancienttwo/byok-sdk/issues/1854)。

## 1. 背景

在 `ADR-0051` 时期，SDK 在 client 包内维护了一份 `Ancienttwo/oar` fork 的全量 vendored 源码投影以及 `shared/byok-host.ts`（`runWithByokOarHost`）宿主漏斗。随着 OpenCode、Grok、Antigravity、DSH、Claude 与 Codex 全部迁至公开 npm 包 `@botiverse/oar`（当前钉在 `0.156.0`），vendored 拷贝已不再有任何产品调用方，继续保留只会制造第二套版本权威、同步脚本与维护负担。

## 2. 决定

### D1. 驱动来源：公开 npm 包 `@botiverse/oar`

Claude、Codex、DSH、Grok、Antigravity 与 OpenCode 的协议驱动和只读观测（模型列表、认证状态、账户额度）全部来自 `packages/client/package.json` 钉住的公开 npm 包 `@botiverse/oar`，通过私有子路径（`#byok-npm-*`）按需加载，避免 `@byok-sdk/client/adapters` 入口在导入期携带重型运行时依赖。仓库不再维护 OAR fork 拷贝、同步脚本或 manifest 投影。

版本权威只读已安装的 `@botiverse/oar` 包：`scripts/api-surface/check-version-authority.mjs` 读取包内 `assets/suggested-versions.json` 及各 runtime 导出的 `minVersion`，强制每个声明了 `minVersion` 的映射 runtime 满足 SDK `MINIMUM_*_VERSION >= runtime.minVersion`；不在 SDK 仓库里复制第二份上游版本清单。

### D2. 子进程所有权与隔离边界：BYOK 私有中继层

BYOK 不向 `@botiverse/oar` 注入 fork 补丁，而是通过私有中继与命令管道层（`packages/client/src/adapters/npm-child.ts`、`packages/client/src/adapters/npm-acp/transport.ts`、`packages/client/src/adapters/opencode/relay-entry.ts`、`packages/client/src/adapters/npm-reader.ts` 以及各 adapter 的 npm 驱动）持有子进程和隔离不变量：

1. **子进程与进程树归 SDK**：OAR 启动 SDK 提供的私有中继（普通 Node/Bun 宿主运行客户端内置中继脚本；Node SEA 或 Bun 独立可执行宿主通过 `BYOK_SDK_NPM_CHILD` 重入自身可执行文件）。中继经带随机 nonce 鉴权的私有管道（`openCommandPipe`）连回宿主，再由 SDK 通过 `packages/client/src/runtime/owned-line-process.ts` 与 `packages/client/src/adapters/process-tree.ts`（Win32 Job Object + POSIX 进程组）拉起、接管并回收真实 CLI 与 ACP 终端子进程。
2. **显式环境变量与凭证隔离**：所有真实 CLI 与终端子进程只接收 SDK 显式构造的环境，不继承未过滤的宿主环境；敏感凭证和输出按共享脱敏规则处理，记录留存受 16 MiB 预算约束。
3. **权限与故障分类不变量**：无人值守场景下 ACP/流式权限请求默认拒绝或取消，只响应显式传入的宿主回调；来自通用错误文本规则的故障分类一律折叠为 `unknown`，只有结构化运行时证据才映射为具体 `RuntimeFailureClass`。

该设计保护的不变量：runtime 协议驱动保持单一上游权威，不再出现 fork rebase 漂移与双份代码分叉，同时子进程归属、凭证与环境隔离、审批完整性和故障分类语义全部收口在 SDK 自己的中继与 adapter 边界，不依赖上游私有改动。

### D3. 下游需要 runtime 改动时的路径

当下游 Host 或 SDK 需要改变某个 runtime 的协议行为、新增能力或修复上游驱动缺陷时：

1. **优先上游**：先向 `@botiverse/oar` 提 issue 或 PR，待上游发版后在 `packages/client/package.json` 升级依赖版本并通过 `scripts/api-surface/check-oar-npm.test.mjs`、`check:version-authority` 与 loopback runtime contract 验证。
2. **在 SDK adapter / 中继层包装**：如果需求属于 BYOK 专属语义、进程隔离、事件投影、配置裁剪或临时防御包装，且可通过中继管道、启动参数、ACP/JSON-RPC 拦截或投影层完成，则实现在 `packages/client/src/adapters/`，不重新引入 OAR fork。
3. **无法由上游或包装满足时**：只有当 runtime 必须在 SDK 进程内嵌入且上游不存在对应扩展边界时，才允许按 D4 写法由 owner 通过新 ADR 批准带明确不变量的例外。

### D4. 例外（沿用自 ADR-0051）

- **Pi 与 `pi-durable` 留在 SDK**，无退出条件。SDK 本身就是 Pi 的宿主：把 Pi 作为库嵌入进程，在 `packages/client/src/bin/pi-rpc-host.ts` 装载 SDK extension；上游 OAR 的 pi 位于同一层，没有调用方注入 extension 的边界，凭证从 Pi agent dir 读取，子进程环境从 `process.env` 起算，也不具备 prepared / durable lane。此例外保护的不变量：provider key 只经一次性私有 IPC 进入宿主内存，子进程只见显式环境；每次工具调用经过 SDK 授权 hook，文件范围和 subagent 闸门作为 SDK extension 装载；prepared 与 durable 两条 lane（按 execution 隔离的副本、绑定 lease 的写锁、重启预算）。
- **Hermes 保持封存**（#1854），最后含 adapter 的提交已打 tag `archive/hermes-runtime-adapter`。重启条件：上游 `@botiverse/oar` 提供 hermes runtime，或有明确产品需求恢复 Hermes；恢复时从该 tag 取回 adapter 并遵循本 ADR（不再维护 OAR fork）。

### D5. 共用运行时工具归 SDK（沿用自 ADR-0051）

所有基于公开 npm `@botiverse/oar` 的 runtime 与 Pi 共用的进程表、管道关闭、查询期限、ACP 终端宿主、凭证脱敏和文本脱敏工具只有一份实现，位于 `packages/client/src/runtime/`：

- `process-table.ts`、`pipe-close.ts`、`query-deadline.ts`、`acp-terminal-host.ts`、`credential-redactor.ts`、`redact-text.ts`、`owned-line-process.ts`。
- 它们都是普通 TypeScript 模块，由调用方显式传入 `spawnTerminal`、取消信号与显式凭证，不存在隐藏的全局作用域。
- `@botiverse/oar` 的建议版本快照与解析函数通过 `packages/client/src/runtime/oar-suggested-versions.js` 直接转发自 `@botiverse/oar/suggested-versions`，并由 `scripts/api-surface/check-oar-npm.test.mjs` 守卫类型与导出一致性。

## 3. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| 不在 SDK 仓库中重新 vendor 或 fork OAR 源码 | runtime 驱动只有一个上游来源，依赖升级可复现且无手工重放漂移 | 先向 `@botiverse/oar` 提上游 issue/PR，或在 `packages/client/src/adapters/` 的 adapter / 私有中继层做包装 |
| 共用进程、终端、期限与脱敏规则只在 `packages/client/src/runtime/` 修改 | 脱敏规则与进程树归属全运行时统一，一处修正全部生效 | 修改 `packages/client/src/runtime/` 下的共享模块；仅对单一 runtime 成立的行为写在该 runtime 的 adapter 内 |
| 不在 SDK 内从零另写新 runtime 协议驱动 | 协议驱动随 `@botiverse/oar` 统一维护与升级 | 接入 `@botiverse/oar` 已有 runtime；上游尚未提供时先提上游 issue，或按 D4 由 owner 批准带不变量的 ADR 例外 |
| 升级 OAR 或新增 adapter 包装不得放宽凭证隔离、审批完整性、`*_RUNTIME_CAPABILITIES` 与 runtime-contract 断言 | 现有 Host 观察到的安全与能力契约不变 | 用 loopback runtime contract 与 `check-oar-npm.test.mjs` 验证；保不住的能力作为显式 boundary issue 上报 |

## 4. 不在本 ADR 内

- 把所有线上协议统一成 ACP：上游 OAR 对 Claude、Codex、DSH、Pi 仍保留原生协议通道。
- 能力声明里的「保证等级」：尚未定案。
