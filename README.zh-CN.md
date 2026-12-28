# BYOK SDK

让你的应用连接用户设备上已登录的编程 Agent。

[English](README.md) | 简体中文

`v0.57.1` · `Wire v9` · `Node.js >= 24.22.3` · [Apache-2.0 许可证](LICENSE)

## 概览

BYOK SDK 让 Host 应用可以配对设备、向本地编程 Agent 派发任务，并获取执行进度和结果。设备上的 `byok-agent` 守护进程使用用户已有的运行时登录。应用负责界面与用户授权，SDK 提供设备注册、经认证的任务派发和执行事件。

```text
Host 应用 ⇄ Server / Cloud 内核 ⇄ 本地守护进程（byok-agent）
                                        ⇅
                      Claude Code / Codex / Antigravity / Pi
```

## 快速开始

现有用户请先阅读 [Host 升级清单](docs/releases/host-upgrade-0.57.0.md)。

按部署方式选择要安装的包。想完整体验设备配对和任务派发，可以从[基础示例](examples/basic/README.md)开始。

### 自托管

`host` 是在共享协调内核之上的 Hono/HTTP 接口（`@byok-sdk/host/node`），`cli` 提供 `byok-agent` 守护进程 CLI、运行时适配器以及设备本地凭证托管。

```sh
npm install @byok-sdk/cli@0.57.1 @byok-sdk/host@0.57.1
```

同时安装 `@byok-sdk/device`、`@byok-sdk/kernel`、`@byok-sdk/platform`、`@byok-sdk/runtime`、`@byok-sdk/store`、`@byok-sdk/wire` 和 `@byok-sdk/worker`。

```ts
import { createByokServer } from '@byok-sdk/host/node';
```

### 托管 / Cloudflare

`host` 提供 Worker-safe 协调内核以及活动/审批时间线折叠，`store` 提供 Postgres 和 R2 数据层（在 Workers 上通过 Hyperdrive 使用 `@byok-sdk/store/postgres`，在 Node 上使用 `@byok-sdk/store/postgres/migrate`）。

```sh
npm install @byok-sdk/host@0.57.1 @byok-sdk/store@0.57.1
```

同时安装 `@byok-sdk/kernel` 和 `@byok-sdk/wire`。

按需安装扩展包（`@byok-sdk/cli` 无需 `@byok-sdk/bot-collaboration` 即可安装运行）。

```sh
npm install @byok-sdk/bot-collaboration@0.57.1
npm install @byok-sdk/watch-worker@0.57.1
npm install @byok-sdk/market-data@0.57.1
```

### 配对设备并派发任务

1. 启动基础示例，或在应用中使用 `@byok-sdk/host/node` 的 `createByokServer`，将 `server.hono` 挂载到 HTTP 应用中。通过 Host 中经过授权的路由调用 `server.pairing.createPairingCode({ productId })` 生成配对码。参见[Host 指南](packages/host/README.md)。
2. 在设备上，以运行守护进程的系统用户登录至少一个受支持的运行时。准备 `device.json`，填写 Host 的 `productName`、匹配的 `productId` 和 `serverUrl`，并为守护进程存储和 Agent 主目录使用私有的绝对路径。[CLI 配置指南](docs/device-setup.md#cli-path)提供了本地示例 `http://localhost:8787` 的完整配置。
3. 在安装了 `@byok-sdk/cli` 的项目目录中，将 `PAIRING_CODE` 替换为实际配对码后运行以下命令。如果 Host 已部署，请改用它的服务地址。

```sh
npm exec --no -- byok-agent config check --json --config device.json
npm exec --no -- byok-agent pair PAIRING_CODE --server http://localhost:8787 --config device.json
npm exec --no -- byok-agent start --config device.json
```

另开一个终端，运行 `npm exec --no -- byok-agent status --config device.json`。看到 `phase=running connection=open` 后，在示例界面选择设备和运行时，点击 **Dispatch** 派发任务。嵌入式守护进程 API 和诊断功能见 [CLI 指南](packages/cli/README.md)、[Device 指南](packages/device/README.md)与[设备配置](docs/device-setup.md#embedded-path)。

## 软件包

本次发布的 12 个公开包统一为 **0.57.1**。

| 软件包 | 用途 |
| --- | --- |
| [`@byok-sdk/kernel`](packages/kernel/README.md) | 零依赖品牌化标识类型、审批/尝试/运行规则与核心错误 |
| [`@byok-sdk/wire`](packages/wire/README.md) | 通信协议消息结构、编解码、HTTP 路由常量、加密证明与密封载荷 |
| [`@byok-sdk/platform`](packages/platform/README.md) | 操作系统钥匙串托管、进程组生命周期、后台服务封装与原生内存助手 |
| [`@byok-sdk/runtime`](packages/runtime/README.md) | 运行时适配器契约、模型服务商配置校验（`./provider-profile`）与工具授权 |
| [`@byok-sdk/store`](packages/store/README.md) | 租户优先存储接口、内存/SQLite 存储以及 Postgres/R2 存储与数据库迁移 |
| [`@byok-sdk/worker`](packages/worker/README.md) | 具体运行时适配器（Pi、Claude、Codex、OpenCode、Antigravity、Grok、DSH）与 Pi 运行时宿主 |
| [`@byok-sdk/device`](packages/device/README.md) | 设备守护进程、Agent 主目录、SQLite 日志/配置存储、Agent 记忆、断言客户端与 MCP 核心 |
| [`@byok-sdk/host`](packages/host/README.md) | Worker-safe 协调内核（`createByokCloud`）、Host 执行核心与 Node 环回服务端（`./node`） |
| [`@byok-sdk/cli`](packages/cli/README.md) | `byok-agent` 运维 CLI、SDK 辅助可执行程序、诊断、后台服务管理与 `./packaging` |
| [`@byok-sdk/bot-collaboration`](packages/bot-collaboration/README.md) | 多 Bot 协作（K8）线程、连续追问、例行任务和监控协调 |
| [`@byok-sdk/market-data`](packages/market-data/README.md) | 设备本地只读行情数据工具与金融快照 |
| [`@byok-sdk/watch-worker`](packages/watch-worker/README.md) | 在用户的 Cloudflare 账户中定时检查数值，并记录触发结果 |

停止发布的软件包及相关说明见 [`byok-sdk`](docs/releases/v0.21.0.md#packages-no-longer-published)、[`@byok-sdk/cloud-do`](docs/releases/host-upgrade-0.43.0.md#cloud-do-archived)和 [`@byok-sdk/implementation-identity`](docs/releases/v0.25.0-stable.md)。

## 部署组合

| 场景 | 组合方式 |
| --- | --- |
| 本地或嵌入式桌面（Topology L） | 在应用中嵌入 `@byok-sdk/host/node` 和 `@byok-sdk/device`/`@byok-sdk/worker`（或在设备侧运行 `@byok-sdk/cli`）。使用 `@byok-sdk/store/sqlite` 持久化状态，并通过经认证的 HTTP 长轮询通信。[桌面参考应用](examples/desktop-bot-app/README.md) |
| 多租户托管（Topology H） | 在 Node.js VPS 上搭配 `@byok-sdk/host` 与 `@byok-sdk/store/postgres`、`@byok-sdk/store/postgres/migrate` 接入 Postgres 和 R2。在 Cloudflare Workers 上，打包 `@byok-sdk/host`、`@byok-sdk/store/postgres` 和 `@byok-sdk/bot-collaboration`，通过 Hyperdrive 接入并关闭查询缓存。Host 负责身份验证和运维。[托管 Host 契约](docs/hosted-host-contract.md) |
| 多 Bot 协作（K8） | 执行 Bot 用 `continue_thread` 继续当前线程。跨 Bot 协作使用显式转发或话题板。本地桌面（Topology L）Host 还可接收用户 Cloudflare Worker 发来的监控触发结果。[Bot 协作](packages/bot-collaboration/README.md) |
| 设备本地凭证托管 | 使用 `@byok-sdk/runtime/provider-profile` 做配置校验、`@byok-sdk/device` 管理本地 SQLite 模型服务商配置与密钥，并通过 `@byok-sdk/cli`（`byok-pi-provider-launcher`）将凭证投影给 Pi。[Device 指南](packages/device/README.md) |

## 支持的运行时

未设置 `runtimeAllowlist` 时，守护进程默认启用 Claude Code、Codex、Antigravity 和 Pi，并按此顺序自动选择。要启用其他运行时，请将它和需要保留的默认运行时一起列入 `runtimeAllowlist`。

| 运行时 | ID | 默认最低版本 | 启用方式 |
| --- | --- | --- | --- |
| Claude Code | `claude` | `2.1.336` | 默认 |
| Codex | `codex` | `0.175.0` | 默认 |
| Antigravity CLI | `agy` | `1.6.1` | 默认 |
| Pi | `pi` | `1.9.1`（随 SDK 固定的版本） | 默认 |
| Grok | `grok` | `1.0.112` | 显式启用 |
| OpenCode | `opencode` | 1.x 为 `1.19.5`，2.x 为 `2.0.26`（CI 使用 `2.3.0` 验证 2.x） | 显式启用 |
| DSH | `dsh` | `0.2.2-rc.1` | 显式启用 |

从 0.51.0 起，Host 可以通过 `daemon.accounts` 在同一台设备上管理多个 Claude Code 或 Codex 登录。每个受管理的登录都有独立的运行时主目录，令牌由运行时保存。Host 可以向支持此能力的守护进程指定目标账户。参见[运行时账户升级说明](docs/releases/host-upgrade-0.51.0.md#runtime-accounts-2885)。

要接入自定义运行时，可以实现 `RuntimeAdapter` 接口并将适配器传给守护进程。参见[运行时契约](docs/runtime-contract.md)和[适配器能力](docs/adapter-capabilities.md)。

## 安全与 Agent 主目录

- **统一的 Agent 主目录。** Host 提供绝对路径 `hostStorageRoot` 和 `AgentRef`。SDK 推导出 `<hostStorageRoot>/agents/<agentId>`，将其作为任务工作目录，并限制为单写入者。[Host 本地存储布局](docs/host-local-storage-layout.md)
- **凭证隔离。** 守护进程把设备配对凭证放在操作系统凭证存储中。编程运行时自行管理登录，`@byok-sdk/device` 管理的可选模型服务商密钥也留在设备上。[安全模型](docs/security.md)
- **Sealed payload v1。** 启用后，可对指定的任务输入、输出或两者进行端到端加密。路由元数据、草稿、外发内容和记忆记录不在这些类别内。[密封载荷协议](docs/protocol.md#25-sealed-payload-v1-654-gated-addition)
- **最小安全约束。** SDK 负责约束任务派发和 Agent 主目录边界。无人值守的会话可能拥有较高的本地权限。沙箱和工具权限取决于所选运行时与 Host 配置。[最小安全约束](docs/adr/ADR-0037-minimal-guardrails.md)

## 示例与文档

| 示例 | 内容 |
| --- | --- |
| [基础示例](examples/basic/README.md) | 配对设备、派发任务并在浏览器中查看结果 |
| [桌面 Bot 应用](examples/desktop-bot-app/README.md) | 将本地 BYOK Host 嵌入桌面外壳 |
| [Host 执行核心](examples/host-execution-core/README.md) | 将 Host 执行核心与 SQLite、真实守护进程组合使用 |
| [托管 Bot 协作](examples/hosted-bot-collaboration/README.md) | 在 Node.js 和 Postgres 上运行托管多 Bot 协作（K8）参考实现 |
| [Workers 上的托管 Bot 协作](examples/hosted-bot-collaboration-worker/README.md) | 用 Wrangler 在本地运行 Worker 组合 |
| [外部 Bot MCP](examples/byok-mcp-server/README.md) | 组合 Host 侧授权及任务、例行任务、记忆工具 |
| [Codex 交互 Host](examples/codex-interaction-host/README.md) | 用离线 app-server 测试夹具演示原生交互 |
| [打包](examples/packaging/README.md) | 打包守护进程并验证外置 Pi sidecar 的边界 |
| [服务升级](examples/service-upgrade/README.md) | 安装、停止、启动和卸载后台守护进程 |

- [设备配置](docs/device-setup.md)与[诊断集成](docs/agent-diagnostics-integration.md)
- [托管 Host 契约](docs/hosted-host-contract.md)与[Host 执行核心](docs/host-execution-core.md)
- [SDK 规范](docs/spec.md)、[通信协议](docs/protocol.md)与[运行时契约](docs/runtime-contract.md)

## 发布状态

**0.57.1 已于 2026-12-24 发布**，是覆盖全部 10 个公开软件包的 PATCH。`@byok-sdk/bot-collaboration` 中的提问过期后，按默认答案继续的 Turn 沿用提问那一轮的 root、预算和权限。公开 API、Wire v9 与全部存储格式与 0.57.0 相同。[0.57.1 发布说明](docs/releases/v0.57.1.md)

**0.57.0 已于 2026-12-21 发布**，覆盖全部 10 个公开 `@byok-sdk/*` 软件包。Wire v9 与核心本地 SQLite 及托管 Postgres 存储结构与 0.56.0 保持兼容。`@byok-sdk/protocol` 将 `hydrogen` 替换为 `helium`（`xhigh`，`#3380`）；`@byok-sdk/bot-collaboration` 公开 `./personal-host`（`#3332`）、新增结算后压实与已结算 `schemas` 归档（`#3359`、`#3369`）并拆分 `./testing/host`（`#3381`）；`@byok-sdk/client` 新增各运行时独立适配器子路径、`0600` 私有文件设备凭据托管（`#3332`）、MCP 环回网关复用（`#3374`）并同步 OAR `0.155.2`；桌面参考应用同步升级至 **HostStore Schema 20**（`Start fresh`，`#3361`）与 **Bridge 35**。

- **兼容性与发布通道：** Wire v9（由 562 个信封和 46 个 HTTP golden 向量验证）及核心本地存储格式在 `v0.49.0–v0.57.0` 期间保持兼容。`latest` dist-tag 发布对齐的 SDK 正式版本，高频下游集成构建则通过预发布 dist-tag（`next`）分发。

[发布说明](docs/releases/v0.57.0.md) · [Host 升级清单](docs/releases/host-upgrade-0.57.0.md) · [变更日志](CHANGELOG.md) · [历史版本](docs/releases/README.md)

## 开发与问题反馈

请使用 **Node.js 24.22.3 或更高版本**和 **Bun 1.5.0**。

```sh
bun install --frozen-lockfile
bun run build
bun run typecheck
bun run test
bun run check:api-surface
bun run check:version-authority
bun run check:release-graph
```

如需运行数据层集成测试，请先用 `docker compose -f docker-compose.test.yml up -d --wait` 启动 [Docker 测试服务](docker-compose.test.yml)。所需服务不可用时，数据层测试会跳过。

如遇集成问题或有功能需求，请使用[下游集成问题模板](https://github.com/aimpact-inc/byok-sdk/issues/new?template=downstream-integration.yml)。

## 入口依赖与体积预算

[`api-surface/entries.json`](api-surface/entries.json) 记录公开导出、命令和私有导入的依赖策略与工作区静态依赖闭包体积预算。`bun run check:api-surface` 校验的完整生成表与策略说明见 [`docs/api-surface.md`](docs/api-surface.md)。
