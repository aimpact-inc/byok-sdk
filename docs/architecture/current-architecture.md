# 当前功能架构

源码基线：`671309da6cc78bebb21b660180620c431a3dc512`（2026-10-28）。
本页是手写视图，记录源码核对的结果，不是产品运行或性能测量。ArchContext 不投影它；`diagrams/architecture.*` 与 `modules/sdk/sdk-root.md` 的生成区保留各自的投影版本。
[分层视图](layered-architecture.md)与[进程与命名空间视图](process-namespace-topology.md)是同一基线的审查视图：它们给出逐条证据、完整时序图和 Remarks，本页只保留结论与权威归属。两页之后的修订以各自的文件历史为准。

事实优先级：源码 > `docs/spec.md` > 本页 > [`sdk-architecture.md`](sdk-architecture.md)。

> **之后的变化**：本页写在 Host 合并之前。`createByokServer`、`createByokCloud`、`packages/server`、`packages/cloud`、mailbox 正文和 mailbox wake 已由 `App` 和 `Runs` 取代（[#3611](https://github.com/aimpact-inc/byok-sdk/issues/3611)），现状见 [Host 指南](../host-execution-core.md)。

## 功能域

下面 9 个功能域是跨 package 的逻辑视图，不改名、不移动代码。package 名省略 `@byok-sdk/` 前缀。

| 功能域 | 职责与权威 | 源码入口 |
| --- | --- | --- |
| 契约 | wire v6 消息、codec、HTTP 路径常量；tenant、store ports、device proof、sealed payload。两者都是叶子 package | `packages/protocol/src/version.ts`、`codec.ts`、`http-api.ts`；`packages/core/src/stores.ts` |
| 协调内核与终态权威 | 认证、路由登记、设备上行闸门、mailbox、attempt 与终态裁决。不持有进程状态，事实全部在注入的 stores 里 | `packages/cloud/src/cloud.ts#createByokCloud`、`inbound.ts`、`router/registry.ts` |
| Host 组合与部署 | Topology L 内嵌组合（SQLite 或 memory）；Topology H 的 Postgres + R2 与 mailbox wake；任务时间线折叠 | `packages/server/src/index.ts#createByokServer`；`packages/cloud-dataplane/src/runtime.ts`；`packages/cloud/src/timeline-fold/timeline.ts` |
| 设备接入与会话 | 配对、token 续期、单会话 long-poll、cursor 落盘即 ack、outbox、SQLite journal | `packages/client/src/daemon/auth-manager.ts`、`connection-manager.ts`、`journal/` |
| 执行与 runtime 适配 | offer 准入、Agent home 预留、manifest 封存、claim / started、事件泵、终态；每个 runtime 一个 adapter；进程组所有权 | `packages/client/src/daemon/task-runner/`；`packages/client/src/adapters/`；`adapters/process-tree.ts` |
| 审批与工具授权 | 唯一审批入口与待审批登记表；`auto` 模式的本地闸门；cloud 侧由审批 timeline 尾部折叠出当前槽 | `packages/client/src/daemon/approvals.ts`、`tool-authorization.ts`、`tool-authorization-ipc.ts`；`packages/cloud/src/approval-control.ts` |
| Agent home 与本地存储 | `storeDir` 下的设备状态、执行 scratch 与保留；Host 给出 `hostStorageRoot`，SDK 拼出并校验 `agents/<agentId>/` | `packages/client/src/agent-home.ts`、`daemon/store.ts`、`daemon/retention/` |
| 凭据托管 | 设备私钥与 bearer token 在 OS 凭据库；provider key 由 keys 托管，Pi 经 launcher 取用 | `packages/client/src/daemon/device-credential-store.ts`；`packages/keys/src/registry.ts`、`custody.ts` |
| 安装、服务与诊断 | `byok-agent` 子命令、服务定义（launchd、systemd user、WinSW）、登录 shell 环境捕获、`doctor` 与 `support-bundle` | `packages/client/src/bin/byok-agent.ts`、`lifecycle/`、`diagnostics/` |

```mermaid
flowchart TB
  classDef host fill:#1e40af,stroke:#bfdbfe,color:#fff
  classDef kernel fill:#5b21b6,stroke:#ddd6fe,color:#fff
  classDef contract fill:#0f766e,stroke:#99f6e4,color:#fff
  classDef device fill:#9a3412,stroke:#fed7aa,color:#fff
  classDef side fill:#4b5563,stroke:#d1d5db,color:#fff,stroke-dasharray:4 3

  Compose(["Host 组合与部署"]):::host
  Kernel(["协调内核与终态权威"]):::kernel
  Contract(["契约"]):::contract
  Session(["设备接入与会话"]):::device
  Exec(["执行与 runtime 适配"]):::device
  Approve(["审批与工具授权"]):::device
  Home(["Agent home 与本地存储"]):::device
  Install(["安装、服务与诊断"]):::device
  Keys(["凭据托管"]):::side

  Compose --> Kernel
  Kernel --> Contract
  Session --> Contract
  Session <-.->|"HTTPS long-poll"| Kernel
  Session --> Exec
  Exec --> Approve
  Exec --> Home
  Install --> Session
  Exec -.-> Keys
  Session -.-> Keys
```

箭头表示消费方与被依赖的职责，不新增模型关系。设备侧与 Host 侧之间只有 HTTPS long-poll 一条通道。

## 运行时时序

完整的四张时序图在[分层视图 §4](layered-architecture.md#4-时序图)。这里只记各条路径的权威和不变量。

### 配对与建连

`/byok/pair` 直接返回 accessToken；challenge 与 token 只用于续期和 401 之后的重新认证。每次重连先单独 POST 一条 `conn.hello`，被接受后才开始轮询和发送 outbox。cloud 把 hello 当作幂等的能力快照，不检查先后。

### 派工到终态

wire v4 只有一种 offer：`task.offer`，每个 offer 都绑定 Agent，`session` 区分新执行（`executions.submit`）与续接（`dispatch`）。

```mermaid
sequenceDiagram
  participant H as Host
  participant K as cloud kernel
  participant D as daemon
  participant R as runtime 进程组
  H->>K: submit 或 dispatch
  K->>K: attempt offered，mailbox 追加
  K-->>D: long-poll 返回 task.offer
  D->>D: journal fsync，准入
  D->>K: task.claim，然后 task.started
  D->>R: spawn，独立进程组
  Note over D,K: handler 返回后 cursor 落盘，下一次 GET 才 ack
  R-->>D: 事件
  D->>K: task.progress 批次
  D->>K: 终态
  K->>K: first-terminal-wins，cancellation 标记优先
  D->>R: Session.close，整组 TERM 后 KILL
```

不变量：

- cursor 只在 handler 成功返回并落盘后前进；handler 失败时 mailbox 重投同一行。
- offer handler 在 `task.started` 发出后就返回，ack 发生在执行期间，不等任务结束。
- 终态以第一条设备终态为准；`Session.close()` 在 wire 终态之后执行，只挡本地释放。

### 审批与 `auto` 工具授权

`auto` 还是 `all` 由设备本地的 Host resolver 决定，不来自 offer。CLI 路径设不了 resolver，所以总是 `all`。`auto` 需要执行前的闸门：runtime 未声明 `toolAuthorizationAuto`，或 offer 是 prepared 时，在 claim 前 decline。runtime 的 `approvalChannel` 与闸门都进入同一个 `TaskRunner.requestApproval`，每个 task 同时至多派发一个待审批。审批是 Host 控制面的方法，不是 HTTP 路由；设备上的本地裁决（`Daemon.approve`、控制通道、超时、任务结束）不区分审批种类（R-T2）。

### 投递唤醒

server 与进程内组合用进程内 wake；常驻 Node + Postgres 用 `LISTEN byok_mailbox_wake`（需要 session 模式连接）；Worker 没有 LISTEN，按兜底间隔（默认 5 秒）重读。

## 存储与进程拓扑

| 面 | 共享范围与生命周期 | 权威 / 写入方 |
| --- | --- | --- |
| cloud stores（attempts、mailbox、receipts、审批 timeline） | 每个 tenant；随部署 | cloud kernel，经 Host 注入的 ports（memory、SQLite 或 Postgres） |
| 能力声明与 HTTP 路由 | 每个 `createByokCloud` 实例 | Host 传入的声明与 ports；声明了但缺 port 时构造失败 |
| 配置（CLI 路径的 JSON 或内嵌路径的 `DaemonConfig`） | 每个产品安装 | Host |
| `storeDir`（默认 `~/.byok/<productId>`） | 每个 productId，同用户的 daemon 与 CLI 共用，`mutex.sock` 保证单 daemon | SDK |
| `hostStorageRoot/agents/<agentId>/` | 每个 Agent，跨任务持久 | 根由 Host 给出；路径由 SDK 拼接并校验；`.byok/` 是 SDK 保留区 |
| 执行 scratch `tmp/exec/<token>/` | 每次执行；`sdk/` 释放即删，`runtime/` 由 retention 清理 | SDK |
| 设备私钥与 bearer token | 每个 productId，OS 凭据库 | SDK |
| provider key | OS 凭据库，`com.byok.keys.scope.…` | keys |
| runtime 登录目录（`~/.claude`、`CODEX_HOME` 等） | 用户自己的 agent 配置，原样继承 | 用户 |
| daemon 进程 | 长驻；服务管理器或 Host 进程托管 | Host 选择 CLI 服务或内嵌 |
| runtime 进程组 | 每任务；`detached` 成组，POSIX 记入 `owned-processes/` 台账 | daemon |
| 控制通道与工具授权闸门 | 同一 OS 用户；HMAC 或 token 只防跨用户（R-T2） | daemon |

SDK 不创建内核 namespace、bind mount、chroot 或容器；需要 OS 级隔离时由 Host 自己包一层。

### 下游集成路径

两条路径共用同一个 daemon，差别在谁组装配置、谁托管进程。2026-10-29 对两个下游的核对：

| | 内嵌路径 | CLI 路径 |
| --- | --- | --- |
| 入口 | Host 进程内调用 `createDaemonWithAdapters`（Topology L 时再加 `createByokServer`） | `byok-agent start --config <abs>`，由服务管理器托管 |
| 配置 | 代码组装 `DaemonConfig`，自己提供 `localAgentRelease`；可以传 `toolAuthorization` resolver，可以自己构造 adapter 并设隔离选项 | JSON 文件；CLI 只校验 `productName`、`productId`、`serverUrl`，`localAgentRelease` 由发行版固定、不许填写；`toolAuthorization` 与 adapter 隔离选项写不进配置（R-T5） |
| 服务与升级 | Host 自己负责 | `byok-agent install` 生成服务定义；没有升级机制，日志不轮转（R-T6） |
| 下游自己写的部分 | 服务注册、payload 切换与回滚、adapter 构造、目录布局、K4 副本、打包脚本 | 服务与更新、`CODEX_HOME` 隔离 |
| 例子 | AiphaBee（0.30.2） | 独立 CLI 下游（旧版） |

owner 2026-10-29 定了「收回 SDK 优先」：「下游自己写的部分」里，除下载源、发布渠道、签名和界面外，都由 SDK 收回。清单与对应 issue 见 [#1093](https://github.com/Ancienttwo/byok-sdk/issues/1093)。

## 重构跟进与验证范围

审查视图的 Remarks 已立项，由 [#1093](https://github.com/Ancienttwo/byok-sdk/issues/1093) 跟踪。2026-10-29 的 v2 依据 RAFT 复核、从历史 issue 整理出的 92 条下游问题，以及 owner 定的「收回 SDK 优先」，新增 6 个子 issue，之后数据流复核加了 #1113，薄弱环节审计又加了 #1117–#1124（另有三个 P0 bug #1114–#1116 单独修复），仍分 3 个阶段：

| 阶段 | issue | 内容 | Remarks |
| --- | --- | --- | --- |
| P0 → P1 | [#1094](https://github.com/Ancienttwo/byok-sdk/issues/1094) | 下游指引、配置 schema、`config check`（含生效值）、布局 helper；P1 加 CLI 的 `runtimes` 配置块与静态 `toolAuthorization` | R-T5、R-T3 |
| P0 | [#1102](https://github.com/Ancienttwo/byok-sdk/issues/1102) | Host 可见变更清单、CI 门禁、store 兼容预检；PATCH 不含破坏性变化 | R-T6 |
| P0 | [#1101](https://github.com/Ancienttwo/byok-sdk/issues/1101) | 工具授权的批准只认 Host | R-T2 |
| P0 → P1 | [#1095](https://github.com/Ancienttwo/byok-sdk/issues/1095) | 闸门 token 改用文件传递；环境策略落到 adapter 层 | R-T1、R-T2、R-T4 |
| P0 → P1 | [#1103](https://github.com/Ancienttwo/byok-sdk/issues/1103) | runtime 契约套件、版本策略与能力矩阵 | R-T3 |
| P1 | [#1061](https://github.com/Ancienttwo/byok-sdk/issues/1061) | 公开 `toolAuthorizationAuto`，resolver 输入带 `autoSupported` | R-T3 |
| P1 | [#1097](https://github.com/Ancienttwo/byok-sdk/issues/1097) | 服务、升级与运维收进 SDK | R-T6 |
| P1 | [#1096](https://github.com/Ancienttwo/byok-sdk/issues/1096) | 能力声明与 ports 双向一致 | R-L3 |
| P1 | [#1104](https://github.com/Ancienttwo/byok-sdk/issues/1104) | 分发清单、打包 helper、打包一致性 lane | — |
| P1 | [#1106](https://github.com/Ancienttwo/byok-sdk/issues/1106) | K4 收进 SDK | — |
| P2 | [#1098](https://github.com/Ancienttwo/byok-sdk/issues/1098) | 依赖方向检查 | R-L4、R-L5 |
| P2 | [#1099](https://github.com/Ancienttwo/byok-sdk/issues/1099) | client 目录分层；TaskRunner 抽成纯 reducer | R-L1 |
| P2 | [#1100](https://github.com/Ancienttwo/byok-sdk/issues/1100) | cloud 组合点收尾 | R-L2 |
| P2 | [#1105](https://github.com/Ancienttwo/byok-sdk/issues/1105) | retention 上界与 soak | — |
| P2 | [#1113](https://github.com/Ancienttwo/byok-sdk/issues/1113) | 任务进度与结果的单一读取路径，排在 #1045 的设计之后 | — |
| P1 | [#1117](https://github.com/Ancienttwo/byok-sdk/issues/1117) | 认证健壮性：钥匙串命令超时，401 先确认再判定吊销 | — |
| P1 | [#1118](https://github.com/Ancienttwo/byok-sdk/issues/1118) | 退避与限流 | — |
| P1 | [#1119](https://github.com/Ancienttwo/byok-sdk/issues/1119) | 吊销与重新配对后的任务收尾 | — |
| P1 | [#1121](https://github.com/Ancienttwo/byok-sdk/issues/1121) | 上报队列与设备资源 | — |
| P1 | [#1122](https://github.com/Ancienttwo/byok-sdk/issues/1122) | 供应链与发版 | — |
| P1 | [#1124](https://github.com/Ancienttwo/byok-sdk/issues/1124) | 失败原因里的 runtime stderr 限长与脱敏 | — |
| P2 | [#1120](https://github.com/Ancienttwo/byok-sdk/issues/1120) | Host 侧保留与 LISTEN 半开检测 | — |
| P2 | [#1123](https://github.com/Ancienttwo/byok-sdk/issues/1123) | 测试覆盖 | — |

本页与两页审查视图只改文档，不改源码、模型 YAML 或生成区。验证范围：

- 三页的全部 Mermaid 图用 Mermaid CLI 本地渲染通过。
- 审查视图的 `path:line`、规模与依赖边计数由一次独立复核对照基线源码核对，修正已并入。2026-10-29 又按 AST 口径重算了 client 与 cloud 的目录边，公开入口发出的边不计，结果见分层视图 §3.1、R-L1 与 R-L2。
- 本地运行了 `check:version-authority` 与 `scripts/ci` 的测试；本环境连不上 npm registry，装不了依赖。PR 的 CI 按改动范围判定只改了文档，运行了 workflow 与 selector 契约、version authority 和选中的 registry 契约；build、typecheck、test 与 `check:api-surface` 因为没有代码改动，按设计跳过。
