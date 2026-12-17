# BYOK SDK 架构文档

> 状态：CURRENT；当前 source 已完成 WP3B Step 0–5，daemon transport 已收敛为
> HTTP long-poll-only。
> Version split: 发布、registry、tag/Release 与部署状态仍以实时系统为准；本文件只描述
> 当前 workspace 的架构边界。
> Verified against: 当前 checkout 的 source、public package surface 与 required docs checks
> Verification scope: CURRENT sections + package graph + completed-slice status
> Volatile workflow status: tasks/current.md（#390 后不再跟踪）; not duplicated here
> 面向对象：嵌入 BYOK 能力的 SaaS 开发者、SDK 维护者、安全审计与部署人员。
> 事实优先级：实际源码与 package public surface > `docs/protocol.md` / `docs/security.md` > `docs/spec.md` > 最终平台提案。RAFT 只作为受限参考，不是产品真相源。

## 0. 阅读约定与结论

本文刻意把四种状态分开，避免把规划画成现状：

| 标记 | 含义 |
| --- | --- |
| **已实现、已接线** | 当前源码存在，并位于真实 runtime path |
| **已实现、隔离** | 当前源码存在，但没有进入主 dispatch runtime path |
| **已实现、保留字段** | schema/API 已存在，但当前没有生产消费者 |
| **目标设计** | 只存在于最终平台提案，尚未成为 workspace package 或部署实现 |
| **RAFT 参考** | 从官方资料或静态拆解得到的外部实现事实；只用于设计对位 |

当前系统有两条安全模型完全不同的产品线：

- Agent dispatch plane：`@byok-sdk/protocol` + `@byok-sdk/server` + `@byok-sdk/client`。SaaS 只提出任务，本机 daemon 才是执行权威；这条链承诺 credential isolation。
- Provider key plane：`@byok-sdk/keys`。它主动保管 provider API key，并可通过独立 launcher 把 credential-blind projection 交给 Pi；dispatch 包仍不 import 它，组合发生在进程边界。

目标平台新增的 `@byok-sdk/core`、`@byok-sdk/cloud` 与 `@byok-sdk/cloud-dataplane` 已落地，把可组装契约、mailbox、board、truth record、多租户边界与 Postgres+R2 production composition 独立出来。`@byok-sdk/core` 于 2026-08-07（S2）成为 zod-only、protocol-free、Node-free workspace package；`@byok-sdk/cloud` 消费其 hosted contracts，S6-c 再让 `@byok-sdk/client` 消费同一个 proof canonicalizer 与 truth selector types，避免两份签名字节权威。`server`/`keys` 尚未接线到 core。S7-c 先将六个 dispatch package 与 `byok-sdk` namespace umbrella 发布为 `0.1.0`；随后 adapter-only security release 把同一七包 dispatch graph 推进到 `0.1.1`。`@byok-sdk/keys` 继续独立停在 `0.1.0`，不进入 umbrella 或 dispatch dependency graph。本文在第 12 节记录最终执行状态。

> Package identity note：registry releases `0.1.0`–`0.3.0` 使用历史名称
> `@byok-sdk/cloud-postgres` / `cloudPostgres`；当前源码已一次性切换为
> `@byok-sdk/cloud-dataplane` / `cloudDataplane`，不提供双名称 alias。

## 1. P1：全局架构地图

### 1.1 当前运行时系统边界

```mermaid
flowchart LR
  classDef actor fill:#374151,stroke:#d1d5db,stroke-width:2px,color:#fff
  classDef server fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef client fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef runtime fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff
  classDef store fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff
  classDef isolated fill:#4b5563,stroke:#d1d5db,stroke-width:2px,color:#fff

  Human(("产品用户")):::actor
  Dev(("SaaS 开发者")):::actor

  subgraph SaaS["宿主 SaaS / Node 后端"]
    direction TB
    App(["产品业务逻辑"]):::server
    Server(["@byok-sdk/server<br/>Hono + cloud kernel façade"]):::server
    Kernel[("@byok-sdk/cloud<br/>async coordination kernel")]:::store
    Embedded[("Embedded stores<br/>memory or atomic SQLite subset")]:::store
    App --> Server
    Server --> Kernel
    Server --> Embedded
  end

  subgraph Device["最终用户设备"]
    direction TB
    Agent(["@byok-sdk/client daemon<br/>byok-agent"]):::client
    IPC(["Unix socket / named pipe<br/>HMAC control channel"]):::client
    Runtime(["RuntimeAdapter"]):::runtime
    Pi(["pi CLI"]):::runtime
    PiLauncher(["byok-pi-provider-launcher<br/>credential custody"]):::isolated
    Claude(["Claude Code CLI"]):::runtime
    Codex(["Codex CLI"]):::runtime
    Workspace[("Agent home<br/>task cwd")]:::store
    Agent --> IPC
    Agent --> Runtime
    Runtime --> Pi
    Runtime -.->|"non-secret selection + stdio"| PiLauncher
    PiLauncher -->|"private projection + child env"| Pi
    Runtime --> Claude
    Runtime --> Codex
    Runtime --> Workspace
  end

  Provider(["Model Provider APIs"]):::runtime
  Keys(["@byok-sdk/keys<br/>已实现、隔离"]):::isolated

  Dev --> App
  Human --> Agent
  Server <-->|"pair/auth HTTP<br/>long-poll envelopes"| Agent
  Pi -->|"CLI 自有认证"| Provider
  Claude -->|"CLI 自有认证"| Provider
  Codex -->|"CLI 自有认证"| Provider
  Keys -->|"OS credential store"| PiLauncher
  Keys -->|"explicit direct clients"| Provider

  style SaaS fill:none,stroke:#60a5fa,stroke-width:2px,color:#60a5fa
  style Device fill:none,stroke:#a78bfa,stroke-width:2px,color:#a78bfa
```

真实入口与权威面：

| 边界 | 入口 | 权威或最终副作用 |
| --- | --- | --- |
| SaaS embed | `createByokServer(options)` | 生成 Hono app、long-poll/device HTTP surface、dispatch/task/device/event/stats façade API |
| 本机 library | `createDaemon()` / `createDaemonWithAdapters()` | 配对、连接、任务执行、observer、service lifecycle |
| 本机 CLI | `byok-agent` | pair/start/status/runtimes/tasks/unpair/approval/service commands |
| Wire contract | `@byok-sdk/protocol` public index | envelope、typed messages、HTTP schema、状态机、capability flags |
| Key custody | `ProviderRegistry` | profile 与 secret 分库存储，构造 OpenAI-compatible / Anthropic client |

### 1.2 Monorepo 与依赖图

仓库以 Bun 1.4.5 管理 workspace 与 lockfile，Node `>=24.22.3` 仍是 dispatch/runtime authority。当前有二十三个 workspace package：十个随同一 train 版本发布的 public npm manifest（包括 `@byok-sdk/bot-collaboration` 和 `@byok-sdk/keys`；support package `@byok-sdk/implementation-identity` 已按 ADR-037 退役，见 `check:release-graph` 的 `retiredPublicNames`）、十一个 private examples，以及两个只供测试使用的 private package：`@byok-sdk/conformance` 与只被 conformance 消费的 device simulator `@byok-sdk/testkit`。ADR-035 保留有独立 Node/Hono 部署职责的 `@byok-sdk/server`，并退出无独立能力的 `byok-sdk` umbrella：0.21.0 删除 `packages/sdk`，同一 release 把 `@byok-sdk/testkit` 转为 private，public artifacts 当时由 11 降为 9。`check:release-graph` 要求 `packages/` 下除这十个之外的 manifest 全部 private，并拒绝 `byok-sdk` 重新出现。npm registry tarball 仍由 isolated npm install + Node import smoke 验证；下图画当前 runtime、release 与 test-only edges，并选取两个示例。

```mermaid
flowchart LR
  classDef contract fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef runtime fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef key fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff
  classDef example fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff
  classDef dev fill:#374151,stroke:#d1d5db,stroke-width:2px,color:#fff

  Protocol(["@byok-sdk/protocol<br/>zod-only wire contract"]):::contract
  Server(["@byok-sdk/server<br/>embedded cloud façade"]):::runtime
  Client(["@byok-sdk/client<br/>local daemon + CLI"]):::runtime
  Keys(["@byok-sdk/keys<br/>provider credential plane"]):::key
  Core(["@byok-sdk/core<br/>zod-only composable contracts"]):::contract
  Cloud(["@byok-sdk/cloud<br/>stateless hosted surface + domain kernel"]):::runtime
  CloudPg(["@byok-sdk/cloud-dataplane<br/>Postgres + R2 composition"]):::runtime
  CloudDo(["@byok-sdk/cloud-do<br/>Cloudflare-only DO session host<br/>platform key only"]):::runtime
  BotCollaboration(["@byok-sdk/bot-collaboration<br/>Host Bot collaboration"]):::runtime
  Conformance(["@byok-sdk/conformance<br/>private test authority"]):::dev
  Testkit(["@byok-sdk/testkit<br/>private device simulator"]):::dev
  Basic(["examples/basic<br/>E2E SaaS demo"]):::example
  Packaging(["examples/packaging<br/>single-file probe"]):::example

  Server --> Protocol
  Server --> Cloud
  Server --> Core
  Keys --> Core
  Client --> Protocol
  Client --> Core
  Cloud --> Core
  Cloud --> Protocol
  CloudPg --> Cloud
  CloudPg --> Core
  BotCollaboration --> Client
  BotCollaboration --> Protocol
  BotCollaboration --> Server
  BotCollaboration -.->|"published type reference"| Core
  Conformance --> Cloud
  Conformance --> Core
  Conformance -.->|"devDependency"| Testkit
  Testkit --> Core
  Testkit --> Protocol
  Client -.->|"devDependency<br/>integration tests only"| Server
  CloudDo -.->|"devDependency<br/>type-compat tests only"| Keys
  CloudDo -.->|"devDependency<br/>tests import client source"| Client
  Basic --> Server
  Packaging --> Client

  style Keys stroke-dasharray:5 5
```

规模信号来自当前 TypeScript 源码：

| package | 生产 TS files / LOC | test files / LOC | 设计压力 |
| --- | ---: | ---: | --- |
| protocol | 11 / 1,389 | 9 / 2,246 | 小而冻结；跨端契约变化风险最高 |
| server | 16 / 4,926 | 26 / 6,638 | façade 只组合 cloud kernel、embedded stores 与 bounded live relay |
| client | 75 / 21,313 | 101 / 23,655 | 最大模块；runtime、IPC、service、transport 与 S6 local truth path 都在此包 |
| keys | 18 / 2,718 | 15 / 2,958 | 独立 key-custody 安全模型 |
| core | 23 / 3,467 | 5 / 1,019 | S2 契约层；InMemory 参考实现，consumer 是 `cloud` 与 `client`；共享 conformance 已移到独立 package |
| cloud | 42 / 5,045 | 10 / 3,003 | async domain kernel + stateless hosted surface；device/board/truth handlers + InMemory 组合，消费 `core` 与 `protocol` |
| cloud-dataplane | 22 / 6,309 | 14 / 3,533 | production Postgres + R2 composition；事务、quota、GC 与 reconciliation authority |
| cloud-do | 19 / 3,849 | 0 / 0（测试在包根 `test/`：34 files / 6,772 LOC） | 只在 Cloudflare workerd 运行的 Durable Object session host；只用平台 key；runtime 不依赖其他 workspace package；`@byok-sdk/keys` 与 `@byok-sdk/client` 只作为 test-only devDependency（ADR-036、ADR-038 决策 4） |
| conformance | 26 / 2,842 | 2 / 84 | private shared assertion authority；不得进入发布依赖树 |

统计口径：生产列排除 `*.test.ts`、`*.spec.ts` 与 `src/__tests__/` 整棵子树；test 列取 `src/*.test.ts`、`*.spec.ts` 与 `src/__tests__/` 下的全部 `.ts`，因此 `server` 的 test 列含 `src/__tests__/test-support.ts`、`client` 的含 `src/__tests__/fixtures/*.ts` 这类不含断言的测试支撑文件。各 package 的复算命令：

```bash
SDK_SRC=packages/server/src
find "$SDK_SRC" -type f -name '*.ts' ! -name '*.test.ts' ! -name '*.spec.ts' ! -path '*/__tests__/*' -print | sort
find "$SDK_SRC" -type f \( -name '*.test.ts' -o -name '*.spec.ts' -o -path '*/__tests__/*.ts' \) -print | sort -u
```

对两组结果分别执行 `wc -l` 得 file count，执行 `xargs wc -l` 取合计 LOC；替换 `SDK_SRC` 即可复算其余 package。

强依赖是 `server → cloud/core/protocol`、`client → protocol/core`、`keys → core`、`cloud → core/protocol`、`cloud-dataplane → cloud/core`；`cloud-do` 的 runtime 依赖只有 pinned pi-durable / pi-ai / chord，没有 workspace edge；弱依赖是 `client -dev→ server`、`cloud-do -dev→ keys`（结构类型兼容测试）、`cloud-do -dev→ client`（测试直接 import client 的 pi-durable storage 源码）与 production packages 对 private conformance 的 test-only edge。当前的依赖 invariant 清单：

- `core !→ protocol`、`core !→ node`：core 必须保持 protocol-free、Node-free，由包内 constraint test 执行（ADR-003）。
- `client → core`（S6-c 当前事实）：只消费 proof canonicalizer 与 truth selector contracts，不依赖 cloud implementation。
- `server → core`（当前事实）：server 运行时 import core 的 store 契约与 InMemory 实现（`packages/server/src/stores.ts`）。
- `keys → core`（当前事实）：keys 只 import core 的 provider provisioning 与 sealing 契约（如 `packages/keys/src/custody.ts`）；`check:release-graph` 要求 core 是 keys 唯一的 workspace 依赖，keys 不得到达 protocol。
- `cloud → core`、`cloud → protocol`（当前事实）：`packages/cloud/src/**` 真实 import 这两个包。
- `keys` 与 dispatch 三包之间的零边是安全 invariant，不是尚未整理的偶然状态。
- 任何 aligned train package `!→ keys`：keys 是 secret-plane package，必须由 consumer 显式单独安装。
- `conformance` 保持 private，且只能作为 test/dev dependency；发布 tarball 的 runtime graph 不得到达它。

### 1.3 交付与非运行时表面

| 位置 | 角色 | 当前状态 |
| --- | --- | --- |
| `examples/basic` | 嵌入 `@byok-sdk/server` 的 Hono demo + browser API/SSE UI | 已实现；可用 `BYOK_STORE=sqlite` 切换持久层 |
| `examples/packaging` | 单文件打包 probe | 已实现；只做 daemon status 与 Pi detection，不 pair/start/network |
| `examples/salesko-connector-broker` | private Salesko host glue；单向依赖 `@byok-sdk/keys`，通过 stdio MCP 接入 logical toolset | 已实现 desktop Google PKCE/loopback OAuth、OS refresh-token custody、真实 Gmail metadata adapter 与 fake-Google HTTP E2E；外部 Google verification/live consent 未自动化 |
| `templates/packaging/bun` | `bun build --compile` copy-out recipe | 已实现；含 build/smoke |
| `templates/packaging/sea` | Node SEA + esbuild / `node --build-sea` recipe | 已实现；含跨平台边界说明与 smoke |
| `templates/service` | launchd/systemd/WinSW reference recipes | 已实现；真正执行逻辑在 `packages/client/src/lifecycle/*` |
| `deploy/` | env/runbook/scripts/sql production composition surface | 已实现 Postgres migrations、R2 dataplane env（测试基底为 SeaweedFS）、迁移与 hosted/self-hosted/release-responsibility runbook；host deployment 仍由集成方负责 |
| `.github/workflows/ci.yml` | Node 24.22.3 基线 + Node 26 forward-compatibility build/typecheck/test；专项 smoke/audit | tarball pack/install 与 packageability job 使用 `.node-version` 基线；Linux/macOS/Windows 由各 job 的 OS matrix 决定 |

## 2. `@byok-sdk/protocol`：唯一 wire 契约

### 2.1 模块与公开功能

```mermaid
flowchart TB
  classDef core fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef schema fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef safety fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff

  Version(["version.ts<br/>PROTOCOL_VERSION / flags"]):::safety
  Messages(["messages.ts<br/>typed payload schemas"]):::schema
  Envelope(["envelope.ts<br/>direction-aware union"]):::schema
  Codec(["codec.ts<br/>parse / encode / decode / create"]):::core
  Events(["agent-event.ts<br/>8 known + unknown tolerance"]):::schema
  Blob(["blob.ts<br/>sha256 content address"]):::schema
  State(["task-state.ts<br/>7-state transitions"]):::safety
  HTTP(["http-api.ts<br/>pair/auth/blob/poll/post schemas"]):::schema
  Errors(["errors.ts<br/>typed parse failures"]):::core
  Index(["index.ts<br/>single public surface"]):::core

  Version --> Envelope
  Events --> Messages
  Blob --> Messages
  Messages --> Envelope
  Envelope --> Codec
  Errors --> Codec
  HTTP --> Index
  State --> Index
  Codec --> Index
  Version --> Index

  style Index stroke-width:3px
```

| 文件 | 主要 exports / 功能 |
| --- | --- |
| `version.ts` | `PROTOCOL_VERSION = 8`、`CAPABILITY_FLAGS` |
| `messages.ts` | runtime info、每个消息类型的 payload schema、direction type lists、`MESSAGE_PAYLOAD_SCHEMAS` 单一来源 |
| `envelope.ts` | discriminated union；所有 `task.*` 必须有 `task_id`，server→daemon 必须有 envelope `seq` |
| `codec.ts` | `parseMessage`、`decodeEnvelope`、`encodeEnvelope`、`createEnvelope` |
| `agent-event.ts` | 8 个已知 event、unknown wrapper、`isKnownAgentEvent`、`partitionAgentEvents` |
| `task-state.ts` | 7 态、合法转移表、`canTransition` |
| `blob.ts` | `sha256:<64hex>` 内容地址 |
| `http-api.ts` | pair/challenge/token/blob/events/messages DTO；消息 POST batch 上限 256 |
| `errors.ts` | parse、unknown type、validation 三类错误 |

### 2.2 消息类型

消息类型的唯一权威是 `packages/protocol/src/envelope.ts` 的 `EnvelopeSchema`（判别联合）；payload schema 在 `messages.ts` 的 `MESSAGE_PAYLOAD_SCHEMAS`。本节只写分组，不列数量，新增或删除类型以 `EnvelopeSchema` 为准。

| 分组 | 方向 | 内容 |
| --- | --- | --- |
| connection | daemon → server | `conn.hello`：每次连接先发的设备快照（runtimes、capabilities、cursor）。server 的 capabilities 随每次 long-poll 响应返回；`conn.ack` 已在 wire v4（#925）删除 |
| offer | server → daemon | 只有一个 `task.offer`，每个都绑定 Agent。必填的 `session` 区分 fresh（`{ mode: 'fresh' }`）与 resume（`{ mode: 'resume', sessionRef }`）；带 `preparation` 的是 prepared lane，带 `egressPolicy` 的是 egress offer。wire v4（#925）删除了 v3 runtime-only 的 `task.offer`、`task.offer_with_toolsets` 及其 sealed 类型，并把 v3 的四个 Agent offer 类型及其 sealed 类型合并成现在的 `task.offer`，沿用这个名字 |
| task control | server → daemon | `task.approve`、`task.reject`（必带 `approvalId`，只解决它指名的审批）、`task.cancel`、`task.steer` |
| Agent / device control | server → daemon | `agent.*` 的 egress ack、message disposition、content read、home projection、input preparation，`provider.provisioning.available`，`agent.memory.intent.available`，`e2ee.key_package.available` |
| task lifecycle | daemon → server | `task.claim`、`task.started`、`task.decline`、`task.await_approval`、`task.complete`、`task.fail`、`task.cancelled` |
| task data | daemon → server | `task.progress`、`task.artifact`、`task.approval_resolved`（baseline：daemon 本地解决的每个审批都上报；server 不从后续活动推断解决） |
| Agent data | daemon → server | `agent.egress.reliable`、`agent.message.draft`、`agent.message.publish`、`agent.content.receipt` |
| sealed（#654） | 两个方向 | sealed 是 payload 的分支，不是消息类型：`task.offer` 带 `sealing`、`task.steer` 和 7 个 daemon → server 类型（终态、进度、artifact 与审批）带 `sealed` 时走 sealed 分支。`SEALED_SPLIT_TABLE` 按明文类型做 key，是分支形状和门的唯一出处。prepared offer 不能 sealed。v3 的 `*_sealed` 类型已在 wire v4 删除 |

server → daemon 的类型都带 envelope `seq`，所有 `task.*` 都带 `task_id`（`envelope.ts`）。

`workspaceHint` 原是 v3 runtime-only `task.offer` 上无人消费的 reserved 字段（ADR-023），随那个类型在 wire v4 删除；v4 的 `task.offer` 没有这个字段，工作目录由 Agent home 决定。

Agent offer 的可选字段 `requiredToolsets` 只携带逻辑 id，是 gated wire
addition：server 与 hosted cloud 只把它发给声明 `toolset-selection` 的设备，
否则在建 task 之前拒绝。daemon 在 claim 前用本机
`mcpToolsets` 解析全部 id；缺失、server name 冲突或 runtime 不支持
都 fail-closed decline。三个 bundled runtime 都声明 `mcpToolsets`。Claude 以
task-scoped `--mcp-config` 加入这些 stdio server，用户自己的 MCP 配置也会加载
（ADR-037）。toolset control shape
不存在 command、env、header、token 或 cookie 字段；任意 instruction 文本不在此
保护之内，host 不得将凭证写入其中，connector 凭证仍由本地 broker 管理。

Host 的工具预批准只由本机 toolset server 的 `approveTools` 精确名单声明；
registry 定义期一次校验、排序并深冻结，名单进入 canonical digest。
`resolveMcpServers` 在同一次快照解析中复制 server 与授权。`approveTools` 是授权，
daemon 只把它投影给声明了本地 `RuntimeAdapterDescriptor.mcpToolApprovals` 的
runtime；它不参与准入，也不参与 runtime 选择。Codex 声明，其他 bundled runtime
不声明，它们处理该 server 的方式与没有 `approveTools` 的 server 完全相同。
`toolsets.reload` 不能放宽正在准入或运行的 attempt。
Codex 的同一 beforeOpen 投影处理 start/resume：固定 SDK helper 表与 Host
声明按 server 隔离，仅写精确工具的 `approval_mode: approve`，不写 wildcard、
server 默认批准或 `enabled_tools`。不增加 wire、tools/list 探测、status API，
不从 prompt、模型输出、用户 config/read 或 transcript 推导 Host 声明。
缺省没有额外 SDK 授权；用户原生配置保持原语义。nativeInteractions 只转发结构化问题，approvalPolicy 恒为 never。
这不是工具禁用名单或 filesystem sandbox；拼错名由 runtime 保持拒绝。

Connector 首次建立长期绑定时，可把 daemon 签发的 device assertion 作为一次性
exchange credential 交给 host。`@byok-sdk/core` 的高层 authenticator 负责 exact
issuer/product/audience、当前 row authority 与原子 JTI consumption；
`@byok-sdk/cloud` 只把 `DeviceDirectory.resolveByDeviceId()` 和 `CloudCrypto`
接到该契约；`@byok-sdk/cloud-dataplane` 的 Postgres replay authority 用唯一键
裁决并发。成功返回的 principal 完全来自 row。Assertion 不升级为 connector
cookie/token；长期 profile/session 与 OAuth refresh credential 仍由 connector host
及 OS credential store 持有。绑定 callback 失败时 JTI 已消耗，必须重新签发，
不允许 signature-only fallback 或 read-then-write replay check。

### 2.3 执行状态机

```mermaid
stateDiagram-v2
  [*] --> Offered: dispatch
  Offered --> Claimed: task.claim
  Offered --> Failed: task.decline
  Offered --> Cancelled: task.cancel
  Claimed --> Running: task.started
  Claimed --> Failed: task.fail
  Claimed --> Cancelled: task.cancelled
  Running --> AwaitApproval: task.await_approval
  Running --> Complete: task.complete
  Running --> Failed: task.fail
  Running --> Cancelled: task.cancelled
  AwaitApproval --> Running: approve or local resolution
  AwaitApproval --> Failed: reject or task.fail
  AwaitApproval --> Cancelled: task.cancelled
  Complete --> [*]
  Failed --> [*]
  Cancelled --> [*]
```

`Claimed` 与 `Running` 分离，防止“认领成功”掩盖 runtime 启动失败。`task.decline` 语义独立，但状态落到 `Offered → Failed`；`reason/retryable` 决定是否可以换设备重试。`Complete/Failed/Cancelled` 都是终态。

### 2.4 Freeze 与兼容边界

- 当前 wire 是 `v8`。0.45.0 是首个已发布的 v8 版本。显式投递使用 `harness` lane 并按设备公布的 inventory 验证选择项。v7 和 v8 端点互相拒绝，升级使用新的 store 和 ledger，并重新配对设备（[wire v8 迁移](../releases/host-upgrade-0.45.0.md#wire-v8-and-the-provider-store-cutover)）。
- 历史：0.44.1 是最后一个 v7 版本，0.43.0 是最后一个 v6 版本。#1572 把 `PROTOCOL_VERSION` 由 5 升到 6，runtime capability `isolation.userContext` 拆成按来源区分的 `userInstructions`、`userOutputStyle`、`userMemory`、`userSkills`、`userHookContext`，`userMcpServers` 与 `sessionPersistence` 不变，不留推导字段；其余 v5 形状不变。v6 端点拒绝 v5 对端，未处理的 v5 行挡住启动，本地 store 直接重建（[wire v6 迁移](../migrations/wire-v6-isolation-sources.md)）。0.40.0 是最后一个 v5 版本。#1290 把 4 升到 5（`durablePi` 改名 `durableLane`，[wire v5 迁移](../migrations/wire-v5-durable-lane.md)，0.33.0 是最后一个 v4 版本）；#925 把 3 升到 4（删除 `conn.ack`、runtime-only offer 及其 sealed 类型、`strict-agent-only` 与三个审批 capability flag，`approvalId` 成为必填，v3 写过的 store 不受支持，见[升级说明](../releases/925-wire-v4.md)）；K7（#468）把 2 升到 3（result-document 的 `schema` 成为必填）；ADR-037 把 1 升到 2（删除 offer 的 `PermissionPolicy`、runtime capability `permissionModes` 与 input-preparation `permissionMode`）。v2、v3、v4、v5 corpus 与 registry 只读。
- 规则只写在 [protocol.md "Freeze rule"](../protocol.md#freeze-rule)。每个 v8 变更走 version bump、gated addition、strip-safe addition 三条路之一。后两条在 `packages/protocol/src/wire-additions.ts` 的 `WIRE_ADDITIONS` 里声明，cloud admission 读同一张表。`compat.test.ts` 用最后一个 v7 版本 0.44.1（`byok-protocol-previous`）作 rejection oracle，它拒绝 v8 envelope。`golden/v8.releases.json` 登记了已发布的 0.45.0、0.45.1、0.46.0、0.46.1、0.47.0、0.47.1 和 0.48.0。`byok-protocol-v8-baseline` 把已发布的 `@byok-sdk/protocol@0.45.0` pin 为 Wire v8 decoder baseline（#2443、#2447），每个新的 gated addition 必须使用 0.45.0 不认识的 flag。
- observability unknown 可忽略；control/security unknown 必须 fail-closed。
- server 只接受当前 major（v8，`PROTOCOL_VERSION = 8`，`packages/protocol/src/version.ts`）。v7 envelope 被拒绝；没有 N-1 reader，所以 server 与 client 必须一起升级。

## 3. `@byok-sdk/server`：`@byok-sdk/cloud` domain kernel 的 self-hosted façade

### 3.1 组成与所有权

```mermaid
flowchart TB
  classDef api fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef core fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef store fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff
  classDef support fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff

  Factory(["createByokServer"]):::api
  Hono(["Hono HTTP routes<br/>auth, events, messages, blobs"]):::api
  Cloud(["@byok-sdk/cloud<br/>async domain kernel"]):::core
  Stores(["Cloud stores<br/>memory or atomic SQLite subset"]):::store
  Relay(["TaskEventRelay<br/>in-process wake-ups, server events"]):::support
  Snapshot(["server projections<br/>tasks, machines, results"]):::support

  Factory --> Hono
  Factory --> Cloud
  Factory --> Stores
  Factory --> Relay
  Hono --> Cloud
  Cloud --> Stores
  Cloud --> Snapshot
  Cloud --> Relay
```

`createByokServer()` is the embedded composition entrypoint. It returns the
Hono HTTP surface, async pairing/dispatch/task/device/blob/mailbox APIs, the
bounded in-process `events.subscribe()` relay, lifecycle controls, and
presence-based machine projections. The façade does not own a second pairing,
auth, task, cancellation, mailbox, or terminal state machine: those semantics
belong to `@byok-sdk/cloud` and its injected stores.

The default composition is in-memory. `BYOK_STORE=sqlite` selects the explicit
SQLite composition for durable interfaces sharing one database and
transaction coordinator: device directory, request receipts, task attempts,
cancellation, mailbox, object manifests, blob metadata/grants, blob bytes, and bounded approval timelines.
Pairing and authentication share the device directory. Request receipts use a
tenant/key primary key and atomic first-write-wins INSERT; immutable rows have
no deletion/TTL path and outlive mailbox retention. Disk capacity is the first
scaling limit; deleting receipts is not an admission strategy. Unredeemed pairing
codes, nonces, presence and other ports remain in-memory.

Schema v6 persists the bounded approval timeline through the existing approvals
port. Requests and decisions retain their absolute expiry and revision across
reopen. The SQLite transaction coordinator serializes conditional host resolution
against the exact pending source/revision; readers project from this one store.
New files create the table atomically. Existing v6 files must have valid approval
authority; older schema versions fail closed without migration or mutation.
Operators preserve old files and explicitly choose a new state path/enrollment.
See `packages/server/README.md`.
SQLite restores durable records, not process-owned promises, subscriptions or
provider processes. The façade accepts a pre-persisted caller taskId with an
explicit deviceId. `tasks.offer` projects `cloud.readTaskOffer` from immutable
receipt authority; existing `tasks.get` includes the canonical terminal result;
`tasks.cancel` calls kernel cancellation and projects the host notification.
No recovered process handle, management HTTP route or consumer ACK authority is
introduced. Host binding precedes enqueue; a dispatch conflict is accepted only
after exact readback, never by error-code inference alone. Postgres generic receipt retention remains a separate gap.

### 3.2 HTTP and kernel responsibilities

| Module | Current responsibility |
| --- | --- |
| `index.ts` | Self-hosted façade, Hono routes, cloud-kernel composition, async public API |
| `@byok-sdk/cloud` | Pairing/auth, capability admission, offer reservation, inbound ownership, cancellation, terminal authority, blobs, presence and mailbox handlers |
| `stores.ts` / `stores/sqlite/` | Explicit memory or six-interface atomic SQLite composition |
| `relay.ts` / `event-queue.ts` | Post-commit, content-free wake-ups for task readers and the bounded `events.subscribe()` feed; not durable audit history |
| `task-events.ts` | `tasks.events` read-time projection of task state, approval timeline and the durable activity log, with a resumable cursor (#1113) |
| `snapshot.ts` | Task result/snapshot and device-plus-presence projections |
| `rate-limiter.ts` | Per-device inbound budget at the embedded edge |

The Hono layer is a self-hosted HTTP façade over the same cloud domain kernel
used by hosted compositions. Device ingress and egress use authenticated
long-poll endpoints: `GET /byok/events` reads the durable mailbox after a
cursor, while `POST /byok/messages` carries the first `conn.hello` snapshot and
all daemon-to-server envelopes through the single inbound gate. No embedded
transport-specific state machine remains beside the kernel.

Held event polls use a required `MailboxWake` port. The tenant facade emits
post-commit hints for append and cancellation and binds `watch` to the
principal's tenant. The handler subscribes before reading, then waits for hints
or the port's fallback interval (5 seconds by default), closing on every exit.
Mailbox reads, delivery watermarks and client acknowledgement remain the only
authorities; handlers carry no cross-request subscription state. Memory/SQLite
compositions use an in-process wake. Postgres Hosts compose an in-process wake
too: migration 0024's outbox trigger emits hints, but the SDK ships no listener
for them, so a write from another process reaches a hold within the fallback
interval. Workers compose a per-invocation wake and choose the fallback latency. At 10x device load the
remaining pressure point is fallback reads and notification fan-out, rather
than a 250 ms read loop per idle hold.

### 3.3 Current boundaries

- Pairing and token operations are out-of-band HTTP calls. A device's only
  daemon transport is long-poll; there is no alternate transport mode or
  recovery probe to reconcile.
- `conn.hello` is a bounded session snapshot submitted as the first message on
  the authenticated long-poll session. Presence is a lossy TTL hint, not an
  execution, authorization, or connection-liveness authority.
- `tasks.get()` and `tasks.list()` are asynchronous readbacks from
  `TaskAttemptStore`; `list()` is bounded keyset pagination. The façade keeps
  host-owned dispatch input outside the cloud snapshot rather than rebuilding a
  second execution read model.
- `machines.list()` joins durable device rows with unexpired presence hints.
  Its `connected` projection is true exactly while the core hint is unexpired. The reference TTL remains
  `longPollHoldMs + 15_000`; hello, accepted envelopes, polling and heartbeats
  renew that one lease. Dispatch requires an explicit registered target and
  never consults presence.
- `events.subscribe()` is an in-process live stream fed after cloud commits. It
  is intentionally not a cross-process replay or audit stream; durable mailbox
  and task readbacks remain the recovery authorities. Dispatch provisions the
  relay before mailbox publication. `tasks.events` and `TaskHandle.result()`
  read the stores and treat a relay wake only as a reason to read again, so
  relay timing is not a liveness authority.
- Claim-time runtime capabilities are persisted on the attempt and are the
  sole input to task-level `steer` admission. Connection or presence
  observations cannot authorize a task control.
- Daemon inbound dedup marks an envelope complete only after its lifecycle
  writes converge. Activity append is exact-idempotent by source envelope;
  terminal retries validate the first receipt and resume task/board projection;
  unknown terminals allocate no receipt or dedup-completed fact. Agent-bound
  dedup and reliable egress keys include exact `(tenant, device, AgentRef)`;
  device-level facts such as `conn.hello` use a separate non-Agent keyspace and
  commit their capability snapshot before the completed-envelope marker.
- Offer and host-decision identities bind tenant, task, device and exact
  AgentRef. A host decision names one `approvalId`; the server never infers a
  resolution from later task activity, and a local resolution reaches it only
  as `task.approval_resolved`. Tenant and device identity never imply one Profile: a tenant
  has many devices and agents, one device may host many active AgentPlacements,
  and the current separate placement contract limits each agent to at most one
  active placement.

## 4. `@byok-sdk/client`：本机 daemon、CLI 与 runtime boundary

### 4.1 分层地图

```mermaid
flowchart TB
  classDef cli fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef daemon fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef adapter fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff
  classDef local fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff
  classDef utility fill:#374151,stroke:#d1d5db,stroke-width:2px,color:#fff

  subgraph Entry["Public entrypoints"]
    direction LR
    API(["index.ts<br/>library surface"]):::cli
    AgentCLI(["byok-agent CLI"]):::cli
  end

  subgraph Core["Daemon orchestration"]
    direction TB
    Create(["create-daemon.ts"]):::daemon
    Auth(["AuthManager"]):::daemon
    Conn(["ConnectionManager"]):::daemon
    Runner(["TaskRunner"]):::daemon
    Observer(["DaemonObserver"]):::daemon
    Control(["control server + protocol"]):::daemon
    Approval(["ApprovalRegistry"]):::daemon
    Batch(["ProgressBatcher"]):::daemon
  end

  subgraph Runtime["Runtime adapters"]
    direction LR
    Pi(["PiAdapter<br/>RPC session"]):::adapter
    Claude(["ClaudeAdapter<br/>stream-json + control_request"]):::adapter
    Codex(["CodexAdapter<br/>app-server + OAR kernel"]):::adapter
    Grok(["GrokAdapter<br/>ACP via OAR Grok profile<br/>Host-injected"]):::adapter
  end

  subgraph Local["Local state and OS integration"]
    direction LR
    Stores[("device / cursor / session stores")]:::local
    IPC[("Unix socket / named pipe")]:::local
    Service(["launchd / systemd / WinSW"]):::local
    Secure(["secure dir + atomic write"]):::utility
  end

  API --> Create
  AgentCLI --> Create
  AgentCLI --> Service
  Create --> Auth
  Create --> Conn
  Create --> Runner
  Create --> Observer
  Create --> Control
  Runner --> Approval
  Runner --> Batch
  Runner --> Pi
  Runner --> Claude
  Runner --> Codex
  Runner --> Grok
  Auth --> Stores
  Conn --> Stores
  Control --> IPC
  Stores --> Secure

  style Entry fill:none,stroke:#60a5fa,stroke-width:2px,color:#60a5fa
  style Core fill:none,stroke:#a78bfa,stroke-width:2px,color:#a78bfa
  style Runtime fill:none,stroke:#2dd4bf,stroke-width:2px,color:#2dd4bf
  style Local fill:none,stroke:#fb923c,stroke-width:2px,color:#fb923c
```

`createDaemon()` 只内置 Pi、Claude 与 Codex 三个 adapter（`create-daemon.ts` 的 `ALL_RUNTIME_IDS` 与 `buildAdapter`），再按 `runtimeAllowlist` 过滤。`GrokAdapter` 从 package 导出，由 Host 构造后经 `createDaemonWithAdapters(config, adapters)` 注入；`grok` 不是 frozen wire runtime id，task 以 custom-harness identity（`harnessId`）路由到它。

### 4.2 Public surface 与 CLI

Library exports 分成六组：

| 组 | 主要 public API |
| --- | --- |
| daemon | `createDaemon`、`createDaemonWithAdapters`、`Daemon*`、credential-blind `readDeviceEnrollmentStatus` / `readDeviceEnrollmentIdentity` / `DeviceEnrollment*`、按 operation allowlist 限定的 `createStoredDeviceProofSigner`（不外泄私钥）、`BlobClient`；`AuthManager`、secret-bearing local record/store、`StoredDeviceProofSigner` 均为 package-internal |
| adapter contract | `RuntimeAdapter`、`RuntimeAdapterDescriptor`、`PreparedRuntimeOperation`、`RuntimeOperationManifest`、`RuntimeOperationStartInput`、`Session`、`RuntimeCapabilities`、`RuntimeExecutionFailure` 及其 closed phase/retry types、`RuntimeDisposalFailure` 及 stage、`PolicyUnsupportedError` |
| bundled adapters | `PiAdapter`、`ClaudeAdapter`、`CodexAdapter` 与 `GrokAdapter`（后者是 custom harness，Host 显式加入）与 options |
| observability | `DaemonObserver`、event/task projection types |
| OS integration | service lifecycle factories/generators、`ensureSecureDir`、Windows DACL error |

0.4.0 的 adapter seam 只有一条：adapter 把静态事实放在 frozen
`descriptor`，并为每个 offer 执行无副作用 `prepare()`；它只会 reject 或
返回一次 `PreparedRuntimeOperation`。`TaskRunner` 在 claim 前封存
credential-free `RuntimeOperationManifest`，然后将同一份 authority 用于
admission、claim capability、环境筛选、runtime/lane/provider/model 与
operation start。`prepare()` 不得 spawn、创建临时文件、分配或修改 workspace/
session，也不得读取 credential value；旧 direct `start()` contract 不保留。

post-admission failure 也只有一条 authority seam：prepared operation 的
`start()` 或已发布 `Session.events` 以 frozen `RuntimeExecutionFailure` 终止，
并显式携带 `phase: start|run` 与 `retry: retryable|non-retryable`。
provider adapter 负责把 native terminal frame、session identity、spawn/exit/
transport 事实翻译到这组 closed vocabulary；`TaskRunner` 只做 exhaustive
wire projection，不读 message、stderr 或 `AgentEvent.error` 猜 retryability。
untyped throw、wrong-phase failure、或 iterator 无 `turn_end` 直接 clean end
一律变成 stable non-retryable adapter-contract violation。`AgentEvent.error`
只保留 diagnostic 职责；teardown/close failure 属独立 lifecycle，不能覆盖已
成立的 semantic terminal result。root 与 adapter-only 两个 public ESM entry
虽分别 bundle，此 failure authority 用 versioned global-symbol brand 加 closed
field validation 跨 entry 识别，不依赖会分裂 constructor identity 的
`instanceof`。

`Session.close()` 是 bounded ownership receipt：POSIX bundled runtime 以
独立 process group 启动并按 group TERM→KILL，Windows 用 `taskkill /T /F`；
只有 root stdio close、process tree 不再存在且 task-scoped cleanup 完成后才
resolve。`TaskRunner` 先冻结一次 semantic terminal，但在 close 成功前继续
持有 active entry 与 Agent home writer lease。typed disposal rejection 只进入本机
`runtime-disposal-failed` observer/audit，不重写 wire terminal；后续 shutdown
可重试同一 ownership barrier。

`byok-agent` 命令面：

| 类别 | 命令 |
| --- | --- |
| identity/runtime | `pair`、`unpair`、`status`、`runtimes` |
| task/operator | `tasks`、`approvals`、`approve`、`reject` |
| daemon | `start` |
| OS service | `install`、`uninstall`、`service-start`、`service-stop`、`service-status` |

`@byok-sdk/client` 的 runtime dependencies 是 `@byok-sdk/protocol` 与
`@byok-sdk/core`；core 只提供 frozen proof bytes 与 truth contract types，client
不依赖 `@byok-sdk/cloud`。daemon 的远端双向通道固定为 authenticated long-poll
HTTP；没有另一套 socket transport dependency。Pi、Claude Code、Codex 均依赖
用户本机独立安装且已登录的 CLI；client 不再安装 Node-22-only Pi optional
dependency。`@byok-sdk/client/adapters` 提供不引入 daemon transport 的
adapter-only build/import surface。

### 4.3 Daemon 模块清单

| 模块族 | 职责 |
| --- | --- |
| `create-daemon.ts` | config validation、adapter build/detect、stores、TaskRunner/ConnectionManager/control server 组装、统一 shutdown |
| `auth-manager.ts` / `device-keys.ts` / `http-client.ts` | pair、challenge/token renew、Ed25519 key、401 revocation |
| `connection-manager.ts` | 单一 client outbox、long-poll ack/cursor、chunking、shutdown drain |
| `long-poll-transport.ts` | authenticated HTTP poll/post、cursor retry/backoff 与 cancellation |
| `task-runner.ts` | offer admission、runtime selection、workspace、Session event pump、approval/cancel/steer、resource limits |
| `../runtime/environment.ts` | runtime env（#1095，从 `daemon/` 移入 `runtime/`，adapters 不再逆层导入）：各 adapter 按 `RuntimeEnvironmentPolicy` 构造；默认基底是登录 shell 快照（封闭种子 + 固定 PATH，不读 daemon `process.env`），`pass` 从实时环境取名，失败即拒绝；移除 `CLAUDECODE` 与 `BYOK_*`，`NO_PROXY` 补 loopback；durable Pi tool shell、prepared Pi lane 使用窄 allowlist |
| `progress-batcher.ts` | normalized `AgentEvent` 批次与 task-level sequence |
| `approvals.ts` | bounded pending approval registry、first resolution wins |
| `control-server.ts` / `control-protocol.ts` | HMAC mutual auth、local RPC、endpoint/token derivation |
| `observer.ts` | local task/connection/runtime event projection；为 CLI follow 提供数据 |
| `store.ts` / `cursor-store.ts` / `agent-session-handoff-store.ts` | device identity/token、redelivery cursor、Agent session handoff |
| `blob-client.ts` | signed URL 方式上传/下载 instruction/artifact |
| `capabilities-client.ts` / `presence-publisher.ts` | 读取并校验 hosted capability declaration（ADR-010，fail-closed）；仅在声明含 `presence.hints` 时发 `online` 心跳，停机停发（见 §12.3 daemon presence producer） |
| `device-proof-signer.ts` | 显式 tenant/product/key proof |
| `url.ts` | HTTP URL normalization；remote plaintext 默认拒绝 |
| `util/*` | bounded async queue、atomic write、POSIX mode / Windows DACL hardening |

### 4.4 Runtime adapter capability matrix

| 能力 | Pi | Claude | Codex |
| --- | --- | --- | --- |
| session model | 长驻 RPC | 长驻 stream-json process | 长驻 app-server，thread/start 或 thread/resume |
| resume | yes | yes | yes |
| mid-turn steer | yes | no，未实现 | yes，turn/steer；真实消费未验证 |
| launch permission（ADR-037） | 预信任 session cwd；继承 agentDir、extensions、skills | `--dangerously-skip-permissions`；继承 `~/.claude` | `approvalPolicy: never`；sandbox 由 `codexSandbox` 决定（默认 `danger-full-access`，`inherit` 时 `config.toml` 生效） |
| confirm/approval | no | no；native-interaction opt-in 是独立的本地 seam | no；native-interaction opt-in 是独立的本地 seam |
| task-scoped host MCP toolsets | yes，daemon 观测 `tools/list` 后注册 | yes，task `--mcp-config`；用户 MCP 配置同时加载 | yes，`thread/start` config 的 `mcp_servers`；用户 `config.toml` 同时生效 |
| usage event | provider counters + estimate context | provider counters + modelUsage window | cumulative cost deltas + last context |

上表只列 `createDaemon()` 内置的三个 adapter。Host 注入的 adapter 在 frozen descriptor 中声明 capability：`GrokAdapter` 为 steer no、resume yes、MCP toolsets yes（ACP `mcpServers`），以 `grok agent --always-approve` 运行；它的 confirm/approval 是 no。逐项证据与 qualification 状态见 [`docs/adapter-capabilities.md`](../adapter-capabilities.md)。

SDK 不再向 adapter 下发 permission policy（ADR-037）。各 runtime 的 guardrail 由用户自己的 agent 配置决定。adapter 仍然拒绝它无法执行的 offer 字段（例如 `limits.maxTokens`），不丢弃，也不近似。

原先已确认的 capability honesty gap（`approvalInteractive` 对所有 adapter 硬编码 `false`）**已收口**：client `RuntimeCapabilities` 的 `approvalInteractive` 是 required 字段，由各 adapter frozen descriptor 自己声明（当前三家均为 `false`，Claude confirm 已删除），wire `RuntimeInfo.capabilities` 从 descriptor 纯 passthrough，`create-daemon.ts` 里那张硬编码表已删除。`approvalInteractive` 来自同一 descriptor snapshot。原先 reserved、无人 advertise 的 connection flag `interactive-approval` 已在 wire v4 删除。

#### 三层 capability 模型

capability 至少要分三层才能表达准确。三层现在都已接线：

| 层 | 语义 | 消费者 | 状态 |
| --- | --- | --- | --- |
| device capabilities | 这台设备装了哪些 adapter | 连接握手、派工前的设备筛选 | 已实现、已接线 |
| runtime capabilities | 某个 adapter 支持哪些操作（steer、resume、MCP toolsets 等） | 派工时的 runtime 选择 | 已实现、已接线（S0 起为 adapter 实际能力，不再硬编码） |
| task capabilities | 本 task 的 claimed runtime 落定后，还剩哪些操作可执行 | `task.steer` 等 task 级控制面 | 已实现、已接线（claim 时快照 + steer gate） |

connection-level 的“至少一个 adapter 支持 steer”不能代表任意 running task 支持 steer，所以第三层不读任何连接级数据，而读 claim 时落在 task record 上的 `claimedRuntimeCapabilities` 快照（§3.3），其唯一来源是 `task.claim.capabilities`。gate 的输入必须与它裁决的对象同生命周期：claim 正是建立 task↔runtime 绑定的那条消息；long-poll 重连也不会改写该快照。快照而非实时查询同样是刻意的：设备重连换了一套 adapter，也不能追溯改变一个 running task 的可 steer 性。

### 4.5 启动与关闭

```mermaid
flowchart LR
  classDef stage fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef gate fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff
  classDef done fill:#047857,stroke:#a7f3d0,stroke-width:2px,color:#fff

  Config(["validate config + URL"]):::gate
  Secure(["secure storeDir"]):::gate
  Local(["load identity / stores"]):::stage
  Control(["start control socket"]):::stage
  Detect(["detect allowed runtimes"]):::stage
  Runner(["create TaskRunner"]):::stage
  Connect(["ConnectionManager.start"]):::stage
  Open(["conn.hello accepted → open"]):::done

  Config --> Secure --> Local --> Control --> Detect --> Runner --> Connect -.-> Open
```

`ConnectionManager.start` 只读回 cursor 并启动重连循环，`start()` 不等 server 回应。循环每一轮先单独发一个 `conn.hello`，server 接受后连接状态变为 `open`（`onStateChange`），被拒绝则 daemon 以 `handshake_rejected` 停止。wire v4 没有 `conn.ack`。

统一 graceful shutdown 顺序是：停止接收新 offer → 发布每个 active task 的单一 terminal → 等待 quiescent runtime disposal（成功后才释放 task/Agent home ownership）→ bounded drain outbox → stop connection/auth → close control socket。disposal rejection 保持 mutation barrier 未闭合并阻止 daemon-owner lease 提前释放。取消、shutdown RPC 与 library `stop()` 共用同一条序列，避免三套不同清理语义。

## 5. Local control plane 与 approval

### 5.1 Control socket 信任边界

Unix 使用 domain socket，Windows 使用 named pipe。client/server 各自对对方 nonce 做带 domain label 的 HMAC，shared token 只存在 `<storeDir>/control.token`，不在 socket 上明文传输。RPC 在 mutual auth 完成前结构上不可达。

RPC 面据实是 6 个方法（`packages/client/src/daemon/create-daemon.ts:979-1038`）：

| 类型 | 方法 |
| --- | --- |
| unary | `status`、`approvals.list`、`approvals.resolve`、`approvals.request`、`shutdown` |
| stream | `tasks.subscribe` |

没有独立的 `unpair` 方法，`bin/commands/unpair.ts` 复用 `shutdown` RPC 再清理本地身份。POSIX 依赖 0700/0600；Windows 通过 `icacls` 设置 restrictive DACL，失败抛 `SecureDirHardeningError`，不会继续写入未保护的 device/control secrets。

### 5.2 审批通道与 Claude interrupt

审批只有一个入口、一个解决点。入口是 `TaskRunner.requestApproval`：daemon 只给
声明 `approvalInteractive: true` 的 adapter 传 `approvalChannel`，session 调
`approvalChannel.request(summary)` 等 `{ approved, reason? }`，再自己恢复或停下
runtime；control 协议的 `approvals.request` 走同一个方法。解决点是 daemon 的审批
登记表：wire `task.approve`/`task.reject`、本地 `Daemon.approve`/`reject`、CLI
`approvals.resolve`、超时、任务收尾与驱逐都在这里解决，保留 approvalId 匹配、超时
拒绝与 first-resolution-wins。`Session` 没有审批方法，`AgentEvent` 也不承载审批。
三家 bundled adapter 都声明 `approvalInteractive: false`，拿不到这个通道。

Claude interrupt 通过 stream-json `control_request` 发出；transport 按
request_id 匹配 ACK，不依赖事件消费者。成功 ACK 保留会话，1 秒内未确认则
走既有 owned-process disposal。实际 result 仍是回合事实，TaskRunner 继续
拥有取消后的 product terminal 权威。

## 6. Local Git checkpoint workspace（wire v4 已删除）

wire v4（#925）执行了 ADR-034 的 gitWorkspace 一项：每个 offer 都在 SDK 拥有的 Agent home 里运行，Git workspace 模式与 `workspaceRoot/<taskId>` 目录一并删除。`DaemonConfig.gitWorkspace` 与 `DaemonConfig.workspaceRoot` 作为未知字段被拒（`unknown_field`），`DaemonOverrides.gitWorkspace` 抛 `TypeError`；`byok-agent workspaces`、`git-workspace` daemon event 与 audit record、doctor 的 `workspace` 检查都已删除。旧 daemon 留下的 `<storeDir>/git-workspaces.json` 与 task 目录保持原样，由 operator 手动处理。

## 7. `@byok-sdk/keys`：独立 provider credential plane

### 7.1 架构与模块

```mermaid
flowchart LR
  classDef registry fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef profile fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef secret fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff
  classDef transport fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff

  Registry(["ProviderRegistry"]):::registry
  Profile(["ModelProviderProfile<br/>zod validation"]):::profile
  ProfileStore(["ProviderProfileStore"]):::profile
  ProfileMem[("InMemory profiles")]:::profile
  ProfileSql[("SQLite profiles")]:::profile
  SecretStore(["SecretStore"]):::secret
  SecretMem[("InMemory secret")]:::secret
  Keychain[("macOS Keychain")]:::secret
  WinCred[("Windows Credential Manager")]:::secret
  Scoped(["EnvelopeScopedSecretStore<br/>account_id + workspace_id scope"]):::secret
  Headers(["providerHeaders<br/>requiredProviderSecret"]):::transport
  OpenAI(["OpenAiCompatibleChatClient"]):::transport
  Anthropic(["AnthropicMessagesClient"]):::transport
  Guard(["URL / timeout / size / HTTP guards"]):::transport
  Provider(["Provider API"]):::transport

  Registry --> Profile
  Registry --> ProfileStore
  Registry --> SecretStore
  ProfileStore --> ProfileMem
  ProfileStore --> ProfileSql
  SecretStore --> SecretMem
  SecretStore --> Keychain
  SecretStore --> WinCred
  Scoped --> SecretStore
  Registry --> Headers
  Headers --> OpenAI
  Headers --> Anthropic
  OpenAI --> Guard
  Anthropic --> Guard
  Guard --> Provider
```

| 模块 | 已实现功能 |
| --- | --- |
| `provider-profile.ts` | provider kind、adapter、auth mode 组合验证（跨字段规则是纯函数 `providerProfileRouteIssues`）；custom URL normalization；不依赖 Node |
| `provider-profile-binding.ts` | 从 runtime-relevant non-secret record 派生 exact revision/hash binding（`node:crypto`） |
| `model-route.ts` | `@byok-sdk/keys/model-route`：浏览器可加载的 Pi model route 选项、联动、字段错误码、secret 复用判断和提交载荷 |
| `registry.ts` | configure/remove/status/resolve；profile 与 secret 的唯一汇合点 |
| `secret-store.ts` | generic async port、memory store、secret name/value validation |
| `secret-value.ts` | 两个 OS backend 共用的 secret 形状规则和 2560 字节上限，不依赖 Node |
| `macos-keychain.ts` / `windows-credential-manager.ts` | OS-native secret persistence |
| `secret-scope.ts` | `SecretScope = { account_id, workspace_id }`（`packages/keys/src/secret-scope.ts:12-15`）；`secretScopeId()` 把两者 sha256 成不泄露租户标识的 namespace，`EnvelopeScopedSecretStore` 按该 id 分区。scope 里没有 tenant/product 维度 |
| `profile-store.ts` / `sqlite-profile-store.ts` | non-secret profile memory/SQLite persistence |
| `headers.ts` | bearer / x-api-key / none；缺 secret fail-closed |
| `openai-client.ts` / `anthropic-client.ts` | direct provider transports |
| `pi-provider-projection.ts` / `pi-provider-launcher-core.ts` / `bin/pi-provider-launcher.ts` | credential-blind Pi `models.json` projection；独立进程只读 profile DB、按 auth mode 读取 keychain、注入 Pi child env、继承 RPC stdio、退出清理 |
| `http.ts` / `url.ts` | 15s timeout、2MiB response cap、HTTP error classification、loopback/private-host guards |
| `errors.ts` | stable key-management error taxonomy |

### 7.2 数据流与隔离

`ProviderRegistry.configure()` 的顺序是先写 secret，再验证 secret 已存在，最后写 profile；status 只暴露 `secret_configured` boolean，不返回 secret。`resolve()` 只对 enabled、valid、secret-complete 的 profile 构造 transport。

`@byok-sdk/keys` 不是 daemon 进程内的 runtime credential source，且仍没有任何 `client/server/protocol` import edge。BYOK Pi 的组合点是显式配置的 launcher executable：`byok-profile` offer 只传 opaque profile ref、exact revision/hash、model、required capabilities 与非秘密路径；launcher 在 claim 前只读验证，spawn 前再次验证后才读取 profile/keychain、生成 process-scoped projection 并启动 Pi。这个进程边界保留 dependency graph 的零边，也让 dispatch 进程无法取得 key value。

### 7.3 Shared Node implementation measurement（已删除）

ADR-037 删除了 implementation measurement 与 attestation。`@byok-sdk/implementation-identity` 已退役，后续 train 不再发布它。SDK 不再对 runtime 或 tool 可执行文件做测量、reverify 或 pre-spawn assertion。Pi 从已安装的 SDK package 启动，或通过 `sdkHelperHost` 重新进入单文件产品。keys 仍拥有 OS custody 与持有 credential 的 child process。

## 8. P2：端到端数据流

### 8.1 Pairing、renewal 与连接握手

```mermaid
sequenceDiagram
  autonumber
  participant App as SaaS embedder
  participant Server as server façade
  participant D as Local daemon
  participant Cloud as cloud kernel

  App->>Server: createPairingCode
  Server->>Cloud: mint tenant/product-bound code
  Cloud-->>Server: single-use code plus expiry
  D->>D: generate Ed25519 keypair
  D->>Cloud: POST /byok/pair with code and public key
  Cloud-->>D: deviceId, tenantId and access token
  opt renewal: before the token expires, or after a 401
    D->>Cloud: POST /byok/challenge with deviceId
    Cloud-->>D: single-use nonce
    D->>D: sign domain-separated nonce with private key
    D->>Cloud: POST /byok/token with signature
    Cloud-->>D: new access token
  end
  D->>Cloud: POST /byok/messages with a lone conn.hello snapshot
  Cloud->>Cloud: verify bearer, product, device and protocol
  Cloud-->>D: outcome, capabilities and ingress limits
  D->>Cloud: GET /byok/events?cursor=N
  Cloud-->>D: capabilities and task envelopes after cursor
```

配对本身就签发 access token（`packages/cloud/src/handlers/auth.ts` 的 pair handler 直接 `mintAccessToken`）；challenge/token 只用于续期：daemon 在 token 到期前主动续期，收到 401 时立即续期（`packages/client/src/daemon/auth-manager.ts`）。每次连接先用单独一次 `POST /byok/messages` 发 `conn.hello`，它的应答带回 server capabilities 与 activity ingress 限额；`conn.hello` 被拒绝时 daemon 停机（`handshake_rejected`）。之后才开始 long-poll 与 outbox drain（`connection-manager.ts`）。

认证错误路径：无效/过期 pairing code、nonce replay、签名不符、token claims 不符都拒绝。device revoke 后 challenge/token/authed HTTP 与 long-poll 返回 401；daemon 清理本地身份并进入 `revoked`，不会无限重试。

### 8.2 Dispatch 到 terminal result

```mermaid
sequenceDiagram
  autonumber
  participant App as SaaS product
  participant Server as server façade
  participant Cloud as cloud kernel
  participant Store as TaskAttemptStore
  participant CM as ConnectionManager
  participant J as Local journal
  participant TR as TaskRunner
  participant AD as RuntimeAdapter
  participant Proc as Runtime process

  App->>Server: dispatch input
  Server->>Cloud: reserve offer and mailbox row
  Cloud->>Store: create Offered attempt
  Note over CM,Cloud: conn.hello was accepted first (§8.1)
  CM->>Cloud: GET /byok/events?cursor=N, held while the mailbox is empty
  Cloud-->>CM: page of events, task.offer_* with device seq
  CM->>J: append inbound envelope bytes
  CM->>TR: handle envelope FIFO
  TR->>TR: dedup, limits, frozen descriptor, toolset preflight
  TR->>AD: prepare offer with frozen descriptor (no side effects)
  alt pre-claim incompatibility
    TR->>J: record task.decline before the ack
    TR-->>Cloud: POST /byok/messages task.decline
    Cloud->>Store: Offered to Failed
  else accepted
    TR->>TR: seal credential-free operation manifest
    TR-->>Cloud: POST /byok/messages task.claim with manifest runtime/capabilities
    Cloud->>Store: Offered to Claimed
    TR->>AD: start prepared operation with manifest + runtime resources
    AD->>Proc: spawn official CLI
    TR-->>Cloud: task.started
    Cloud->>Store: Claimed to Running
    TR-->>CM: handler resolves once the task is registered
    CM->>Cloud: next GET carries the saved cursor and acks the offer row
    loop Session events AsyncIterable
      Proc-->>AD: runtime-specific frames
      AD-->>TR: normalized AgentEvent
      TR-->>Cloud: batched task.progress
    end
    alt turn_end
      TR->>J: record terminal bytes as pending
      TR-->>Cloud: task.complete
      Cloud->>Store: Running to Complete
    else typed runtime execution failure
      AD-->>TR: RuntimeExecutionFailure phase/retry
      TR->>J: record terminal bytes as pending
      TR-->>Cloud: task.fail
      Cloud->>Store: non-terminal to Failed
    else cancel
      TR->>J: record terminal bytes as pending
      TR-->>Cloud: task.cancelled
      Cloud->>Store: non-terminal to Cancelled
    end
    TR->>AD: Session.close() after the terminal is sent
    Cloud-->>CM: per-envelope outcome of the terminal POST
    CM->>J: confirm or reject the terminal
    Server-->>App: TaskHandle events and result readback
  end
```

offer 不是推送：daemon 用 held `GET /byok/events` 拉取，offer 是应答中一页 events 的一项。每个 daemon 都打开本机 journal（`SqliteLocalTaskJournal`）：inbound envelope 先写进 journal，handler 才继续；handler resolve 后 cursor 才保存，下一次 GET 带上它，才算 ack 这条 mailbox row（`create-daemon.ts` 的 `onEnvelope`、`connection-manager.ts`）。offer handler 在任务注册后就 resolve，不等终态。终态先以 pending 写进 journal 再发送，cloud 的 per-envelope outcome 回来后确认或标记拒绝；daemon 重启时，已认领但没有终态的任务由 journal 恢复为不可重试的 `task.fail`（`daemon_interrupted`）。终态发出后，`TaskRunner` 等待 `Session.close()` 的 receipt 与终态的 journal 提交，再释放 task 的本地 ownership（`task-runner.ts` 的 `settleSemanticTerminal` 与 `finishOnce`）。

关键 ownership 变化：SaaS 通过 server façade 创建 task；cloud kernel 持有
durable attempt、mailbox 与 terminal authority；TaskRunner 决定是否能安全执行；
adapter 只拿 sealed manifest 与 daemon-owned workspace；runtime process 产生原始
事件；adapter 同时拥有 native event normalization 与 execution-failure
classification；TaskRunner 只把显式 retry disposition 投影到既有 `task.fail` wire；
cloud 只接受 owner device 的 daemon→server envelopes。

### 8.3 Long-poll redelivery

```mermaid
flowchart LR
  classDef primary fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef store fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff
  classDef gate fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff

  Outbox[("Client single outbox")]:::store
  Poll(["GET /events<br/>POST /messages per-envelope outcomes"]):::primary
  Cloud(["Same cloud-kernel inbound gate"]):::gate
  Cursor[("Persisted task-envelope cursor")]:::store
  Dedup[("Completed-envelope dedup<br/>plus resumable semantic writes")]:::store

  Outbox --> Poll --> Cloud
  Cloud --> Dedup
  Cloud -->|"server-to-daemon task seq"| Cursor
  Cursor -.->|"next poll query"| Poll
```

long-poll 是唯一的完整双向 transport：`GET /byok/events` 读取 mailbox，
`POST /byok/messages` 发送 `conn.hello` 与 daemon→server envelopes。cursor 只在
handler 成功且同一 cursor 已成功落盘后才对下一次 GET 可见；save 失败或未完成时
wire acknowledgement 保持旧值。v3 的 POST 200 为每个 envelope 返回一条
`outcomes`（`accepted`、`duplicate` 或带 reason 的 `rejected`，
`MessagesSendResponseSchema`），`accepted/rejected` 计数只作核对；client 按 id
逐条结算，不再做 binary isolation。被拒绝的 envelope 不再重发；没有应答或应答不可用
时，outbox 保留原样的整批，按原字节重发，由 cloud dedup 收敛
（`connection-manager.ts` 的 `drainOutbox`）。一页 events 中无法解析的可执行消息
（未知类型或校验失败）会停住游标，不跳过：cursor 不越过它的 seq，transport 进入
stalled backoff（`long-poll-transport.ts`，#137）；malformed page 也不推进 cursor。
后续重放依靠 TaskRunner、journal 与 cloud kernel 的 idempotency。旧版本曾有第二种 socket
transport 及其互斥/接管规则；该规则已随 WP3B Step 4b 删除，本段不再定义任何
alternate transport mode。

## 9. 安全边界与资源治理

```mermaid
flowchart TB
  classDef trust fill:#047857,stroke:#a7f3d0,stroke-width:2px,color:#fff
  classDef untrusted fill:#b91c1c,stroke:#fecaca,stroke-width:2px,color:#fff
  classDef gate fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef local fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff

  SaaS(["SaaS proposer<br/>potentially malicious"]):::untrusted
  Wire(["TLS gate + bearer auth<br/>schema + ownership + rate limit"]):::gate
  Daemon(["Local daemon<br/>execution authority"]):::trust
  Policy(["YOLO launch<br/>user agent config applies (ADR-037)"]):::gate
  Runtime(["Official runtime CLI<br/>same OS user privilege"]):::untrusted
  Control(["HMAC local control socket"]):::local
  Store[("0700/0600 or Windows DACL<br/>device key, token, ledgers")]:::local
  Env(["login-shell snapshot + pass<br/>CLAUDECODE + BYOK_* removed"]):::gate
  Workspace(["daemon-owned directory<br/>convention, not sandbox"]):::untrusted

  SaaS --> Wire --> Daemon
  Daemon --> Policy --> Runtime
  Daemon --> Env --> Runtime
  Daemon --> Control
  Daemon --> Store
  Runtime --> Workspace
  Control --> Store
```

| 控制 | 保证 | 不保证 |
| --- | --- | --- |
| device auth | pairing single-use、Ed25519 nonce proof、bearer claims、revoke | 同一 OS user 读取本地 `device.json` |
| transport gate | remote plaintext 默认拒绝；HTTPS 默认路径（本地开发可用 loopback HTTP） | SDK 自己提供 TLS termination |
| agent guardrail | YOLO launch；用户 agent 自身配置（sandbox、deny rules、MCP、extensions）生效；Codex sandbox 由 `codexSandbox` 选择；Host 每任务选择 `auto`/`all`：`auto` 在执行前对高风险工具调用请求用户授权（Pi 普通 RPC、Claude），`all` 只提醒；普通 Pi RPC Agent task 可排除用户资源 | 文件路径或 network 限制；kernel-level sandbox；词法分类器识别不了间接命令 |
| runtime credentials | subscription login store 与 BYOK key 都不由 dispatch daemon 读取；authoritative BYOK 走独立 launcher | 同一 OS user 无法调试/观察 launcher 或 Pi child process |
| control socket | mutual HMAC、endpoint permission/DACL、method pre-auth unreachable | 同一 user 且能读 token 的恶意进程 |
| audit/observer | 只记录 task id、event type、tool/runtime name、counts/sizes | 保存完整 tool input/output 作为审计证据 |
| resource limits | max duration、max output bytes、bounded queues/collections、shutdown deadlines | cgroup/rlimit；恶意 child 一定会响应 interrupt |
| workspace | SDK 组合的 Agent home、单写者 lease | runtime 无法访问 Agent home 之外的路径 |

`limits.maxTokens` 当前不能由任一 bundled adapter 精确执行，因此必须在 pre-claim fail-closed，而不是估算。Agent home 是 cwd convention，不应被 UI 描述成 sandbox。

工具授权只有两种模式，由 `DaemonConfig.toolAuthorization` 在 claim 前按任务决定，所有
runtime 共用（契约见 `docs/spec.md` 的 Tool authorization 一节）。`auto` 的门由 daemon
构造并放进 `RuntimeOperationStartInput.toolAuthorization`，高风险调用走任务唯一的
approval 路径；adapter 只负责在执行前调用它（Pi 经 digest 绑定的 v8 launch 中的
loopback 地址，Claude 经 `initialize` 注册的 SDK `PreToolUse` 回调）。没有
`toolAuthorizationAuto` 的 runtime 在 claim 前被拒绝。`all` 不向 adapter 传任何东西，
daemon 从规范化的 `tool_use` 事件流发出 `tool-reminder`。`agentUserContext: excluded`
仍为 Pi resource loader 使用新建 SDK 目录和内存 settings，`ModelRuntime` 单独使用原
Pi 的 auth/models store；它只隔离上下文，不删除工具。

### 9.1 Credential isolation 的具体承诺

dispatch daemon 当前的 credential 边界由六条构成，前五条是已实现行为，第六条是 CI 层的实证（§10 第 6 层的 `strace` audit）：

- dispatch daemon 不读取 model provider key；BYOK key 只由独立 launcher 读取；
- 不读取 runtime 自己的 login store；
- 不把 host/server token 注入 runtime 子进程；
- 不 import `@byok-sdk/keys`（package graph 的零边，§1.2）；
- task environment 是用户登录 shell 的快照，只移除 `CLAUDECODE` 与 `BYOK_*`（ADR-037 D2/D3，#1095）；Host 写进 `process.env` 的变量只在列入 `pass` 时进入。用户 shell 导出的 provider key 会原样传给 Claude/Codex child；这不是 SDK 读取或保管 key。BYOK launcher 为 Pi child 重建窄环境；
- credential-isolation audit 是 release gate，不是可选检查。

**当前 BYOK 设计**：不引入 loopback credential proxy。每次 dispatch 启动一个无 listener 的 custody launcher；projection 目录私有且 process-scoped，Pi child env 从封闭 platform/proxy baseline 加唯一 resolved key 重建，不继承 launcher 的 ambient secrets；key 只在 launcher 内存与 Pi child env 中短暂存在，缺 profile/model/keychain/key 任一条件都在 Pi 网络请求前 fail closed。默认承诺仍是“dispatch daemon 不持有任何 runtime credential”。

### 9.2 Permission bypass：SUPERSEDED（ADR-037）

本节原先拒绝 runtime bypass / yolo flag。[ADR-037](../adr/ADR-0037-minimal-guardrails.md) 于 2026-10-07 取代了它。Session 现在在用户指定的 workspace 中以 YOLO 运行。用户 agent 自己的 guardrail 与配置生效。SDK 只保留它拥有、而 agent 看不到的不变量（见 ADR-037 Consequences）。

### 9.3 更新链的信任根（目标设计，宿主产品责任）

SDK 不自带 updater（§10）。宿主产品自建 updater 时，最低要求是：

- manifest 由离线或独立的 signing key 签名；
- binary hash 被该签名 manifest 覆盖；
- channel 与 pinned version policy；
- atomic swap 加 rollback；
- 平台 codesign / notarization 验证；
- anti-downgrade policy；
- audit log；
- staging quarantine；
- updater base URL 本身不能成为唯一信任根。

最后一条是拒绝 hash-only updater trust 的理由（§13）：upgrade manifest 与 binary 同源时，manifest 里的 sha256 只能证明"下载完整"，不能证明"来源可信"，二者必须来自不同的信任根。

## 10. 打包、服务与验证面

```mermaid
flowchart LR
  classDef source fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef package fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef service fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff
  classDef verify fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff

  Client(["@byok-sdk/client dist"]):::source
  Bun(["Bun compiled executable recipe"]):::package
  SEA(["Node SEA recipe"]):::package
  Product(["Host product launcher<br/>signing + distribution + update"]):::package
  Launchd(["launchd user agent"]):::service
  Systemd(["systemd user service"]):::service
  WinSW(["WinSW / SCM service"]):::service
  CI(["CI matrix + smoke + audit"]):::verify

  Client --> Bun --> Product
  Client --> SEA --> Product
  Product --> Launchd
  Product --> Systemd
  Product --> WinSW
  Bun --> CI
  SEA --> CI
  Launchd --> CI
  Systemd --> CI
  WinSW --> CI
```

SDK 只交付 npm library 与 reference recipes。host product 拥有 binary signing、notarization、download hosting、installer、release channel 与 auto-update。service lifecycle 直接委托 OS supervisor；SDK 不在 daemon 内再造 supervisor。

CI 验证层次：

1. Node 24.22.3 基线与 Node 26 forward-compatibility leg：build → typecheck → test；build 必须先跑，因为 workspace exports 指向 `dist`。
2. Windows client tests（job `windows-client`）：特殊字符路径下的 secure-dir，diagnostics、support-bundle、daemon-auth、daemon 停止流程，Agent-home 文件写入崩溃测试。
3. Bun/SEA packageability smoke。
4. WinSW real service install/start/stop/uninstall smoke。
5. macOS/Linux/Windows control socket smoke。
6. Ubuntu `strace` credential-isolation audit。

## 11. 缺口帐本

优先级记号用 `Pri-0`/`Pri-1`，**刻意不复用 `P0-P5`**——后者在本文中专指 §12.8 定义的交付阶段编号，两套记号撞名会制造歧义。`Pri-0` = 阻塞其所在阶段的入口闸；`Pri-1` = 该阶段内必须收口但不阻塞进入。交付落点列的 `S0-S7` 见 §12.8 的 S↔P crosswalk。

### 11.1 当前源码缺口（已实证）

| ID | 缺口 | 架构影响 | 证据 | 当前正确表述 / 修复原则 | 优先级 | 落点 |
| --- | --- | --- | --- | --- | --- | --- |
| GAP-001 | `approvalInteractive=false` 硬编码 | wire capability 与 Claude confirm 实际能力不一致 | §4.4 | **已修复（S0）**：修复形状是 adapter-generated `RuntimeInfo`——`approvalInteractive` 成为 client `RuntimeCapabilities` 的 required 字段并由各 adapter 声明（当前三家均 `false`），`create-daemon.ts` 的硬编码表删除；reserved connection flag `interactive-approval` 已在 wire v4（#925）删除 | 已收口 | S0（已交付） |
| GAP-002 | task-level steer 未按 claimed runtime gate | Claude/Codex 收到 steer 会 throw，并可能 stall cursor | §3.3 | **已修复（S0）**：修复形状是 claimed-runtime snapshot gate——claim 时把所选 runtime 的 capabilities 快照写入 task record，`steerTask()` 在构造 envelope 前按快照拒绝并抛 typed `SteerRejectedError` / `steer_unsupported_runtime`（快照缺失 fail-closed）；client 侧把 unsupported inbound steer 记为非重试性错误并 ack，cursor 不冻结 | 已收口 | S0（已交付） |
| GAP-003 | `workspaceHint` 无消费者 | schema 与 public functionality 不一致 | §2.2 | **已决策（S0）**：维持 reserved（ADR-023），禁止声称工作区选择能力。wire v4（#925）随 `task.offer` 删除该字段 | 已收口 | S0（已交付）；字段删除于 #925 |
| GAP-004 | nonce 签名无 domain separation | 同一把 device 私钥未来要签第二种消息时，缺域分隔就打开跨协议签名重用的口子 | 原证据：`auth.ts` 发裸 `randomBytes(24)`，`http.ts` 直接 `verifyEd25519Signature(pubkey, nonce, sig)`，无前缀 | **已修复（S1）**：修复形状是单一域常数 `NONCE_SIGNING_DOMAIN = 'byok-nonce-v1\n'`（`auth.ts`），server 侧只有 `verifyNonceSignature` 一个 nonce 签名检查点、前缀在函数内部施加，client `device-keys.ts` 的 `signNonce` 签同一字面量；裸签名 401，无双模、无 flag、无过渡窗口，两端同批交付 | 已收口 | S1（已交付） |
| GAP-005 | `DeviceRecord` 无 structural tenant 绑定 | 设备身份不带租户维度，隔离只能靠 handler 自觉补条件 | 原证据：`auth.ts` 的 `DeviceRecord` 只有 `deviceId/deviceName/devicePublicKey/revoked` | **已修复（S1）**：修复形状是 required tenant——`DeviceRecord` 增加 required `tenantId`/`productId`（无 optional、无默认值），值只来自 server 铸造的 pairing claims；tenant-owned 公开面按 `(tenantId, deviceId)` 复合键且 tenant-first（`get`/`revoke` 均带 tenantId）。cloud 的 `DeviceDirectory.resolveByDeviceId(deviceId)` 是 challenge/token 两条 pre-tenant auth route 的窄端口，不进入 tenant facade；server package 入口不导出 naked lookup | 已收口 | S1（已交付） |
| GAP-007 | **已收口（S4A/S4B）**：`deploy/sql` forward-only migrations、Postgres+R2 composition、compose substrate 与 hosted env/runbook 已落地 | 平台设计已有 real Postgres+MinIO 实证 | §12.7 | 保留 SQL order/checksum、hard env 与 deploy runbook gate | 已收口 | S4 |
| GAP-010 | reconnect 缺确定性种子 | fleet 同时重连时退避不可复现，也无法按设备错峰 | S7-a 已新增 `daemon/deterministic-jitter.ts`，以 product/device identity、domain 与 sequence 派生稳定 delay；`deterministic-jitter.test.ts` 覆盖 domain separation、bounds、fleet peak 与真实 long-poll retry 接线 | **已收口（S7-a）**：automatic long-poll reconnect/upload/maintenance 使用 domain-separated deterministic jitter；operator immediate retry 不加 jitter | 已收口 | S7 |

GAP-001/002/003 在 S0 已收口，GAP-004/005 在 S1 已收口，GAP-007 在 S4A/S4B 已收口，GAP-010 在 S7-a 已收口；这些行保留在表内是为了留下修复轨迹，不再是待办。

以下两条列在缺口表里是历史记法，实为**已公开的设计约束**，不是待关闭的缺陷：

| 条目 | 架构影响 | 当前正确表述 |
| --- | --- | --- |
| `@byok-sdk/keys` 零主链 import | key custody 与 dispatch 通过 executable process boundary 组合 | keys 不是 daemon 进程内 secret source；零 import edge 仍是安全 invariant，launcher 只接收 non-secret selection（§1.2、§7.2、§14.3） |
| embedded SQLite 不恢复 in-flight | record persistence 不等于 runtime recovery | 只承诺 task/blob record 跨重启，不承诺 live handle/session；应作为 self-hosted 的公开契约而非隐藏实现细节 |

### 11.2 目标平台缺口与收口轨迹

| ID | 缺口 | 优先级 | 落点 |
| --- | --- | --- | --- |
| GAP-006 | **已收口（S3b，2026-08-08）**：hosted mailbox 的无状态 device 面与 InMemory 组合（S3a，既有 daemon long-poll 零改动跑通）＋本机 durable journal（S3b，`SqliteLocalTaskJournal` 与 append-then-ack 顺序）合并闭环；journal 现在是每个 daemon 的唯一模式，不再是 hosted 开关（#924） | Pri-0（平台线） | S3a + S3b |
| GAP-008 | **已收口（S5）**：board / presence / activity 与 SSE/poll reconciliation 已实现 | Pri-1 | S5 |
| GAP-009 | **已收口（S6-a/S6-b/S6-c + S7 RC）**：device proof row authority/verifier、proof-only truth routes、Postgres atomic commit、daemon signer 与 selector/fetch/rehash/filter 均已实现；独立 security acceptance 与 RC gate 已通过 | 已收口 | S6/S7 |
| GAP-011 | **已收口（S7-a/S7-b）**：deterministic health/crash authority、read-only doctor、evidence-preserving quarantine 与 bounded/redacted support bundle 已实现 | Pri-1 | S7 |
| GAP-012 | **已收口（K4/K4.1）**：AiphaBee 已切到 registry `@byok-sdk/keys@0.1.0`，golden expectations unchanged，PR #7 merge `390307a` | 已收口 | K4/K4.1 |
| GAP-013 | **已裁定并收口（K4/K4.1）**：platform-selecting secret-store factory 与 data-scope manifest 归 host；narrative `testConnection()` 留在 AiphaBee adapter，不扩 generic registry API | 已收口 | K4/K4.1 |
| GAP-014 | **已收口（S7-b）**：hosted/self-hosted operations 与 host-owned signing/channel/updater/rollback responsibility runbook 已实现 | Pri-1 | S7 |
| GAP-015 | **已收口（S3b，2026-08-08）**：`SqliteLocalTaskJournal` 为本机 journal 的 canonical 实现，每个 daemon 都打开它（#924；S3b 时只在 hosted 模式开启）（单库 `daemon.db`、八表、`BEGIN IMMEDIATE`）、`LocalStoragePolicy` 水位状态机与型别级 never-delete 的分类 GC 均已落地 | Pri-0（平台可靠性） | S3b |
| GAP-016 | **已收口（S4A/S4B）**：Postgres + R2 entitlement/usage/reservation/quota/GC 与 reconciliation 已实现 | Pri-0（hosted storage） | S4A/S4B |

## 12. 平台架构（S0–S7 与 release/registry closeout 已落地）

本节沿用 `ARCHITECTURE-PROPOSAL-byok-platform.md`（#390 后不再跟踪）的 final 裁定并记录执行状态。`@byok-sdk/core`（S2）已实现并被 cloud/client 消费；`@byok-sdk/cloud` 已具无状态 device surface、board/presence/activity、S6 proof verifier 与 proof-only truth routes；`@byok-sdk/cloud-dataplane` 已具 Postgres+R2 数据面、quota/GC 与 atomic truth authority；S6-c 已在 client 侧落 proof signer、manifest selector、selected fetch/rehash/filter 与 proof-bound write。S7-a/S7-b 已交付 fleet health、doctor/quarantine/support bundle 与 operations runbook；S7-c 已交付 public identity、umbrella、跨平台 packageability 与 `v0.1.0` registry release，随后 adapter-only security closeout 已发布同一七包 dispatch graph 的 `v0.1.1` tag/Release。`@byok-sdk/keys` 当时独立为 `0.1.0`，wire 当时是冻结的 v1。wire v2 由 ADR-037 落地，v3 由 K7 落地，当前 wire 是 v4（#925，`PROTOCOL_VERSION = 4`）；`byok-sdk` umbrella 已于 0.21.0 按 ADR-035 退役。

### 12.1 目标 package graph

```mermaid
flowchart TB
  classDef existing fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef planned fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef isolated fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff
  classDef deploy fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff

  Protocol(["@byok-sdk/protocol<br/>existing, wire v4"]):::existing
  Core(["@byok-sdk/core<br/>implemented, consumed by cloud<br/>zod-only, protocol-free, Node-free"]):::existing
  Cloud(["@byok-sdk/cloud<br/>stateless device + board + truth surface<br/>InMemory composition"]):::existing
  CloudPg(["@byok-sdk/cloud-dataplane<br/>Postgres + R2 production composition"]):::existing
  Client(["@byok-sdk/client<br/>existing local authority"]):::existing
  Server(["@byok-sdk/server<br/>self-hosted cloud façade"]):::existing
  Conformance(["@byok-sdk/conformance<br/>private test authority"]):::planned
  Keys(["@byok-sdk/keys<br/>existing isolated key plane"]):::isolated
  Node(["Node/VPS composition<br/>Postgres + S3 兼容对象存储<br/>优化与主测试目标（ADR-038）"]):::deploy
  Workers(["Workers composition<br/>runtime entry，Hyperdrive + R2<br/>继续支持（ADR-038）"]):::deploy

  Cloud --> Core
  Cloud --> Protocol
  CloudPg --> Cloud
  CloudPg --> Core
  Client --> Core
  Client --> Protocol
  Server --> Cloud
  Server --> Core
  Server --> Protocol
  Keys -->|"P5: TruthStore contract"| Core
  Node --> CloudPg
  Workers -->|"cloud-dataplane/runtime"| CloudPg
  Conformance --> Cloud
  Conformance --> Core
```

`Core` 节点是实线：该 package 已于 2026-08-07（S2）落地，protocol-free、Node-free（tsup `platform: 'neutral'`）、runtime 依赖只有 `zod`。`Cloud` 节点也是实线：S3a 落 stateless frozen device surface，S5 落 board/presence/activity，S6-a/S6-b 落 proof/truth；durable local journal 由 S3b 落在 client。`Server → Cloud/Core`、`CloudPostgres → Cloud/Core`、`Cloud → Core/Protocol` 与 `Client → Core/Protocol` 都是真实 import edge；client 的 core edge只用于 canonical proof bytes 与 truth contracts。S7-c 曾以 `byok-sdk` umbrella 的六条 release distribution edge 聚合 dispatch packages；该 umbrella 已于 0.21.0 按 ADR-035 退役，图中不再画它。`keys → core` 已由 post-RC P5 独立计划落地，且 package graph 明确禁止它继续穿透到 protocol。

关键 invariant：`core` 必须 protocol-free，才能让现有 `keys → core` 不产生 `keys → protocol` 的间接依赖（S2 已把这条约束落成包内可执行的 constraint test）。`@byok-sdk/server` 是 `@byok-sdk/cloud` domain kernel 的 self-hosted façade；`@byok-sdk/cloud` 同时提供 hosted HTTP surface 与可复用 kernel。主生产 composition 已裁定为 **Postgres + R2**（§12.7），D1 只保留为可选 compatibility adapter，不承担主线的容量、计费与 GC 语义。ADR-038 决策 3 进一步定了部署目标：VPS（Node + Postgres + S3 兼容对象存储）是优化与主测试目标，Workers composition（`@byok-sdk/cloud-dataplane/runtime`，Hyperdrive + R2）继续支持；新端口先做 Node 实现。当前源码没有 D1 adapter（`packages/cloud-dataplane/README.md` 的 Deployment compositions）。

### 12.2 `@byok-sdk/core` 与 `@byok-sdk/cloud` 职责与状态

core 各行已于 S2（2026-08-07）落地为 `@byok-sdk/core` 的契约 + InMemory 参考实现；cloud device handlers 与 InMemory composition 已于 S3a（2026-08-07）落地，cloud 其余各行仍是目标设计。

| 目标模块 | 责任 | 状态 |
| --- | --- | --- |
| core `attestation.ts` | `DeviceProofEnvelopeV1`、canonical bytes、注入式 verify | **已实现（S2）** |
| core `tenant.ts` | `TenantId`、device/control-plane principal | **已实现（S2）** |
| core `board.ts` | 5-state board、合法转移、claim conflict snapshot | **已实现（S2）** |
| core `quota.ts` | tenant storage entitlement、usage、reservation、retention policy 与稳定 quota 错误码 | **已实现（S2）** |
| core store ports | Truth/Mailbox/Board/Presence/Blob/Quota/StorageUsage async contracts；首参数永远是 tenant | **已实现（S2）**；tenant-scoped store 组装留给 S3 |
| cloud device handlers | pair/challenge/token 与 frozen events/messages/blob HTTP surface，外加 hosted-only `GET /byok/capabilities` | **已实现（S3a）**：九条 device 路由无状态重现，既有 daemon 零改动跑通 long-poll |
| cloud board handlers | list/incremental、SSE、claim/unclaim/status CAS | **已实现（S5）**：device bearer 只写非 `done` 协调态 |
| cloud truth handlers | immutable terminal、profile/memory records、rev CAS、object refs | **已实现（S6-b）**：proof-only routes + Postgres atomic authority；client local path 于 S6-c 实现 |
| cloud storage handlers | storage entitlement/usage/reservation 的执行面；reservation → presign → finalize/abort | **已实现（S4A/S4B）**：daemon 声明 hash authority；HEAD 只观测 existence/size/type（ADR-024） |
| cloud cleanup workers | retention、tombstone、orphan GC 与 Postgres/R2 reconciliation | 当前实现（S4B-c） |
| cloud hints | device presence TTL、task activity tail + explicit dropped count | **已实现（S5）**：store-authoritative minimum interval、ProgressBatcher-shaped bounded batch、cumulative producer/capacity dropped |
| compositions | InMemory、Postgres + R2（主生产）、self-hosted server contract suites；可选 D1 adapter 另跑同一套件 | core 侧 InMemory composition 与参数化 conformance 套件**已实现（S2）**；cloud 侧 InMemory composition 与 tenant facade **已实现（S3a/S5）**；Postgres core/cloud ports 与 R2 主生产 adapter **已实现（S4A/S4B）**；Workers runtime entry（Hyperdrive + R2）由 `worker-smoke/` fixture 覆盖；D1 仍是 optional post-RC，当前未实现 |

### 12.3 三套状态词汇 + 一套 truth concurrency model

Wire execution state、board coordination state、presence level 是三套独立状态词汇，不得复用命名；truth record 不是第四个状态机，而是一致性/版本模型（immutable hash + rev CAS）。四者的命名与权威面都必须分开：

```mermaid
stateDiagram-v2
  [*] --> todo
  todo --> in_progress: claim
  todo --> closed: abandon
  in_progress --> todo: unclaim
  in_progress --> in_review: terminal record received
  in_progress --> closed: abandon
  in_review --> in_progress: reject review
  in_review --> done: accept review
  in_review --> closed: abandon
  done --> [*]
  closed --> [*]
```

| vocabulary | 值 | 权威 | 语义 |
| --- | --- | --- | --- |
| wire execution | `Offered/Claimed/Running/AwaitApproval/Complete/Failed/Cancelled` | local execution path；frozen protocol | 一次运行尝试 |
| board coordination | `todo/in_progress/in_review/done/closed` | cloud SQL | 人与多 device 的离散协作生命周期 |
| presence | `online/thinking/working/error/offline` | TTL hint，无持久权威 | device 当前在线/活动提示 |
| truth record | `kind + record_key + rev + immutable hash` | cloud truth store，内容由 device 签名或 revision CAS 保护 | terminal / profile / memory 事实 |

`AwaitApproval` 是执行中暂停；`in_review` 是执行结束后人工验收。二者不能互相触发。`Running` 不得由 presence 推断；`done` 不代表某个 runtime process 仍存活。`closed` 在 final proposal 中暂取“终止未验收”，RAFT 原义仍需标为 unverified。

三套状态词汇与 truth record 形状的 core 侧契约（board 5 态与合法转移、presence level、truth record 的 rev/hash 形状、以及它们与 wire execution 的隔离）连同 InMemory 参考实现已于 S2 落地（`@byok-sdk/core`），并由包内的 vocabulary-isolation 约束测试守住。board 的 Postgres 组合在 S4A 落地，S5 已补齐 hosted handler、SSE/轮询、terminal/progress 单向投影与提示限流；truth/proof endpoint 仍是 S6 目标。

#### wire execution 规则（当前已实现，此处只重申跨层约束）

- claim 与 start 分离；`decline` 保留 retryable 语义；terminal 不可逆。
- workspace 状态不得触发 wire transition。
- server 与 cloud 都不得依据 presence 合成 execution state。
- hosted mailbox 只运输 envelope，**不是** execution-state authority。

#### board coordination 规则（当前实现）

- assignee 与 status 分离，是两个字段而非一个枚举。
- claim 用 CAS；status update 必须带 `expectedStatus`。
- 冲突返回 holder / current snapshot，不做 silent last-write-wins。
- `closed` 暂定义为“终止、未验收”；未来若改为归档语义，用 `archived_at` 字段表达，**不新增第六个状态**。
- `task.complete` 可以把工作项推到 `in_review`，但不能自动变成 `done`——`done` 需要人工验收。
- host 必须显式提供 bounded `channel`/`title`；cloud 不从 instruction/result 派生 label。
- poll 与 SSE 共享 `BoardStore.list`；`board_seq` 是 per-tenant current-state cursor，不是完整事件历史。SSE 以 heartbeat 保活、以默认 120s（可由 `ByokCloudOptions` 注入）的 `reconcile` 信号要求 full poll，且每轮 query 返回后才 sleep。该数值是 BYOK 已测试的初始运营默认值，不是 RAFT production tuning 证据。

#### presence 与 activity 规则（当前实现）

presence 是设备级最近提示，activity 是 task 级有损尾部。两者共同的约束：

- 都带 TTL，过期即等于不存在；
- activity 必须显式携带 `dropped` 计数，把"有损"写进数据而不是假装流完整；
- 不签名、不进入 truth；
- 不用于授权、billing、终态判断或恢复；
- 写入频率必须 bounded；
- 可以独立从 SQL 迁往 KV/DO，不影响 truth 与 mailbox。
- presence minimum interval 在 store 内原子裁决，不依赖单 instance handler timer；activity 以 batch event count + UTF-8 byte ceiling 入场，capacity eviction 与 producer dropped 累加到同一计数。

#### daemon presence producer（当前实现）

`@byok-sdk/client` daemon 是第一方 presence producer，语义只有两条：**online 表示最近一个心跳周期内该设备发过 heartbeat；hint 过期即 absence，不是"值变旧了"**。因此停机不发布 `offline`——停止心跳本身就是离线信号，TTL 到期后 `list`/`read` 再也看不到这台设备，进程崩溃与优雅停机在读端表现一致。

- 是否发布由 declaration 决定（ADR-010）：daemon 连接就绪后读 `GET /byok/capabilities`，用 core 的 `CapabilityDeclarationSchema` 校验，只有声明里含 `presence.hints` 才启动 publisher。读不到、非 200、非 JSON 或 schema 不通过一律 fail-closed：publisher 不启动、`console.warn` 留降级记录、daemon 其余功能不受影响。没有 404 探测分支，也没有"默认按常见能力猜"的回退。
- declaration 在连接由未 settle（`connecting`/`closed`）重新回到 `ready` 时重读。long-poll
  没有 transport 接管边；部署可以在长跑 daemon 之下完成一次 rollout。新声明不再
  含 `presence.hints` 就停发（clean stop，之后重新宣称可以再起）；启动时读取失败
  也只在下一次重连自愈——除此之外没有任何定时重试。设备吊销导致的永久停止不被
  再发现复活。
- 心跳节奏必须满足 `minimumIntervalMs < intervalMs < ttlMs`，在 `DaemonConfig.presence` 构造时同步断言。默认 30s 心跳 / 90s TTL / 5s 最小间隔，与 cloud 侧默认和 §12.7.5 建议的 60–120s presence TTL 对齐；快于最小间隔会被 store 判为 `hint_rate_limited`，慢于 TTL 则设备在两次心跳之间闪断。
- 认证复用 daemon 唯一的 device token lifecycle：401 由 `authedFetch` 续签一次并重试一次；设备被吊销（`DeviceRevokedError`，或续签后仍 401）则永久停止 publisher 并记录，绝不 retry spin。其余失败（429/5xx/网络）只记录，下一拍照常重试。
- publisher 不读也不写任务状态，输入只有时钟——presence 永远不参与 execution/coordination 判断。

#### truth record 写入与冲突模型（目标设计）

| kind | 写入模型 | 冲突模型 |
| --- | --- | --- |
| `task.terminal` | 同一 task 第一份 immutable | 不同 hash → `409 terminal_conflict`，不覆写第一份事实 |
| `profile` | key 粒度 snapshot | `expectedRev` CAS |
| `memory` | key 粒度 snapshot | `expectedRev` CAS |
| future audit | append-only | `requestId` 幂等 |

cloud 可以按 tenant/kind/key/rev/hash 精确查找、排序与返回，但不能理解内容后做摘要、合并或相关性排序。

### 12.4 Cloud data categories

```mermaid
flowchart LR
  classDef local fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef durable fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef ephemeral fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff
  classDef object fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff

  Daemon(["Local daemon<br/>journal + runtime + context"]):::local
  Board[("SQL task board<br/>durable discrete state")]:::durable
  Mailbox[("SQL outbox<br/>cursor-acked disposable")]:::durable
  Truth[("SQL attested metadata<br/>immutable terminal + rev CAS")]:::durable
  Quota[("SQL quota / control<br/>entitlement + usage + reservation + manifest")]:::durable
  Object[("R2 tenant-scoped objects<br/>content by hash")]:::object
  Presence[("presence + activity TTL<br/>lossy, dropped explicit")]:::ephemeral

  Board -->|"claim creates offer"| Mailbox
  Mailbox -->|"poll v3 envelope"| Daemon
  Daemon -->|"ack only after durable local append"| Mailbox
  Daemon -->|"reserve bytes before durable write"| Quota
  Daemon -->|"signed terminal / profile / memory"| Truth
  Quota -->|"finalize committed manifest"| Object
  Truth --> Object
  Daemon -->|"bounded hints"| Presence
  Daemon -->|"discrete status POST"| Board
```

cloud 可以按 producer 给定的 tenant/channel/status/seq/hash 做精确匹配与排序，但不能做摘要、相关性、分类、memory merge 等语义推导。连续变化的 workspace、context、runtime session 与逐轮产物留在 local daemon。

quota/control 是第五类云端数据：它是 operational metadata，不是用户 truth，但它与 object bytes 之间没有跨系统 transaction，因此 durable write 必须走 §12.7.7 的 reservation/finalize，而不是假设 Postgres 与 R2 会一起成功。

### 12.5 目标 end-to-end path

```mermaid
sequenceDiagram
  autonumber
  participant SaaS as SaaS / board client
  participant Cloud as Stateless cloud handler
  participant Mail as MailboxStore
  participant D as Local daemon
  participant J as Durable local journal
  participant R as Runtime
  participant T as ReceiptStore plus TaskAttemptStore

  SaaS->>Cloud: claim or enqueue work
  Cloud->>Mail: append v3 task.offer_* bytes with tenant device seq
  D->>Cloud: poll after cursor
  Cloud->>Mail: read without ack
  Mail-->>D: task.offer_*
  D->>J: durable append local task record and bytes
  D->>Cloud: next cursor acknowledges prior mailbox rows
  D->>R: run local state machine and context filtering
  R-->>D: progress, artifacts, terminal
  D->>Cloud: bounded lossy hints
  D->>J: record terminal bytes as pending
  D->>Cloud: POST /byok/messages terminal envelope
  Cloud->>T: recordTerminal: first terminal receipt, then attempt status
  Cloud-->>D: per-envelope outcome
  T-->>SaaS: result readback
```

终态经 `POST /byok/messages` 进入 cloud 的 inbound gate，由 `recordTerminal`（`packages/cloud/src/inbound.ts`）写入：先记下 task 的第一份终态 receipt，再推进 attempt 状态；同一 task 之后的另一份终态不覆盖第一份。§12.6.4 的 proof-bound truth record 路由（client `writeTerminal`）是另一条独立的写入面，daemon 的 task loop 不调用它。

load-bearing 顺序是 durable local append 后才 ack mailbox。append 前 crash 由 redelivery 恢复；append 后 crash 由 local journal 恢复。cloud 不需要持有 Running record 才能保证任务不丢。

状态：S3 已全部闭环。S3a 证明这条路径的 in-memory 半程——host → cloud → mailbox → daemon → terminal receipt 在既有 daemon 零改动下跑通；S3b（2026-08-08）落地图中的 durable local append 与「append 后才 ack」的顺序（上一段那句 load-bearing），ack 挂在 journal commit 的 promise gate 上是结构性的而非流程约定，由十二点 crash + 磁盘压力矩阵证明。

### 12.6 身份、多租户与设备证明

#### 12.6.1 正规身份模型

| ID | 语义 | 权威来源 | 状态 |
| --- | --- | --- | --- |
| `tenant_id` | 宿主账户/组织，**唯一**安全隔离边界 | control plane 铸造 pairing code 时绑定 | 已实现（S1）：`PairingCodeClaims` / `DeviceRecord.tenantId` / token claims 三处均 required |
| `product_id` | 宿主产品 audience | pairing claims + device record | 已实现（S1）：required；`conn.hello.productId` 另按 device row 校验 |
| `device_id` | tenant/product 下的设备成员 | pair handler | 已实现（S1）：与 tenant 组成 registry 复合键 |
| `scope_id` | tenant 内的业务键空间 | 宿主语义；**不是**安全边界 | 目标设计 |
| `task_id` | board 与 wire attempt 的关联 id | host / board | 目标设计 |
| `key_id` / `key_epoch` | device signing key 的身份与轮换代次 | device registry | 目标设计（S6） |

设备不能在 `PairRequest` 里自报 tenant。pairing code 在服务端绑定 `{tenantId, productId}`，redeem 与 device insert 必须在同一个 transaction 内完成。S1 已把这些字段补进 `DeviceRecord`（required，无 optional 形态），参考实现的 in-memory registry 里 redeem 与 row write 是同一个同步步骤、由 pairing code 的单次使用语义保证排他；落库形态的事务边界随 P2 的 Postgres 实现一起兑现。

#### 12.6.2 结构性 tenant isolation：六层同时成立

```mermaid
flowchart LR
  classDef gate fill:#1e40af,stroke:#bfdbfe,stroke-width:2px,color:#fff
  classDef type fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef store fill:#9a3412,stroke:#fed7aa,stroke-width:2px,color:#fff

  Request(["Incoming request"]):::gate
  Auth(["Auth / proof middleware"]):::gate
  Principal(["DevicePrincipal 或 ControlPlanePrincipal"]):::type
  TenantId(["branded TenantId"]):::type
  Facade(["TenantStores facade"]):::type
  Store(["tenant-first store port"]):::store
  Data[("tenant-prefixed rows")]:::store

  Request --> Auth
  Auth --> Principal
  Principal --> TenantId
  TenantId --> Facade
  Facade --> Store
  Store --> Data
```

隔离不是一层措施，是六层必须同时成立：

1. **类型层**：`TenantId` 是 branded type，且只有唯一铸造点。
2. **API 层**：handler 只拿得到 tenant-closed facade，够不到裸 store。
3. **schema 层**：tenant-prefixed 复合键；**不存在**裸 device/task unique index。
4. **测试层**：路由库存量穷举，每条 route 都跑跨 tenant 矩阵。
5. **proof 层**：claims 只用于构造带 tenant 的 DB lookup，DB 里的 device row 才是权威。
6. **错误层**：unknown / wrong-tenant / revoked 统一返回 401 或 404，避免制造存在性 oracle。

第 5 层的关键在于把等值检查做成查找的构造性结果，而不是可漏写的第二步：`claims.tenantId` 是查找键而非可信输入，设备声称不属于它的租户就查无此行、直接 401。禁止"先按裸 `deviceId` 反查、再比对租户"——那条路既需要一个 schema 里已被封掉的裸索引，又把单步裁决拆成两步纪律。

#### 12.6.3 Device proof

```mermaid
sequenceDiagram
  autonumber
  participant D as Daemon
  participant C as Cloud
  participant R as ReceiptStore
  participant T as TruthStore

  D->>D: hash body 并构造 protected claims
  D->>C: request + proof + requestId
  C->>C: 按 tenant 前缀载入 device / key row
  C->>C: 校验 product、epoch、clock skew、body hash、签名
  C->>R: 查询 (tenant, device, requestId) receipt
  alt 首次受理
    C->>T: 单事务 receipt + truth + reference/accounting
    T-->>C: committed record + receipt
  else 完全相同的重放
    R-->>C: 返回原结果
  else requestId 复用但 body 不同
    R-->>C: 409 conflict
  end
  C-->>D: 稳定结果
```

canonical bytes 用 **RFC 8785（JCS，JSON Canonicalization Scheme）** 正规化 protected 段，再前置 domain 前缀后签名。选 JCS 而非自定义固定顺序拼接，理由是 protected 段有嵌套结构且要在 Node 与 Workers 两个 runtime 产生逐字节一致的结果，JCS 的边角成本低于自定义拼接的实现分歧风险。JCS canonicalizer、`byok-device-proof-v1\n` 前缀与 `DeviceProofEnvelopeV1` 的契约已于 S2 落地（`@byok-sdk/core`，dependency-free 实现，canonical bytes 由 `packages/core/src/__tests__/golden/device-proof-v1.canonical.json` 冻结）。S6-a 接入 Workers-safe verifier与 device row authority；S6-b 接入 record routes 与 Postgres atomic authority；S6-c 的 `StoredDeviceProofSigner` 直接消费同一个 `deviceProofSigningInput`，只补 Node Ed25519 私钥操作，不复制 canonicalizer。

三个 domain 前缀（取一致小写形式，与 `schema: 'byok-device-proof-v1'` 自洽；第一个已在 S1 落地并冻结，第二个的 canonical bytes 已在 S2 冻结且 verifier 于 S6-a 落地，第三个仍是目标设计、位元组形状待冻结）：

| 用途 | 前缀 | 状态 |
| --- | --- | --- |
| token renewal | `byok-nonce-v1\n` + nonce | **已实现（S1）**：两端同字面量（server `auth.ts` 的 `NONCE_SIGNING_DOMAIN`、client `device-keys.ts` 的 `signNonce`），无前缀签名 401 |
| HTTP device proof | `byok-device-proof-v1\n` + JCS(protected claims) | **已实现（S2/S6-a/S6-b/S6-c）**：DB row 是 tenant/product/key/epoch authority；daemon signer 要求显式 identity config并从本地 paired store 逐次取 key |
| record 级 attest | `byok-attest-v1\n` | 保留，若最终启用 |

上表首行的字节形状已在 S1 冻结并两端同批切换（breaking，恢复路径是 forced re-pair，见 `docs/protocol.md` §6.2 与 `docs/security.md`）；第二行的 canonical bytes 已由 S2 的 core golden 冻结；`byok-attest-v1\n` 仍是目标设计，最终字节序列以 golden fixture 冻结为准。

#### 12.6.4 真相层端点（S6-b 已实现 cloud/Postgres 面）

| 端点 | 用途 |
| --- | --- |
| `GET /byok/records?kind=&prefix=` | 回 manifest（key/rev/hash/size/label），**不回 body** |
| `GET /byok/records/:kind/:key` | 回 presigned object GET URL，或小 payload 直接 inline |
| `PUT /byok/records/:kind/:key` | proof 在专用 header，raw JSON body 被 hash/size 绑定；snapshot `expectedRev` CAS，不符回 409 |

三条路由归类为 `proof`，不接受 bearer-only fallback。capability 只有在 composition 同时供应 atomic `TruthCommitter` 与 content-hash keyed object download authority 时才可声明；标准 InMemory composition 默认不声明，避免把顺序拼接伪装成跨 store atomicity。Postgres production path 在一个 transaction 内完成 receipt、terminal/snapshot precondition、committed manifest 检查、object reference replacement/recount 与 inline logical accounting；同 tenant 同 hash 多 reference 只计一次。

S6-c client 先取得 metadata-only manifest，本地 `MemorySelector` 只返回 `(kind, recordKey)`；client 只 fetch 这些 key，并要求 GET metadata 与 selector 所见 manifest 完全一致，再对 inline/object bytes 验 byte size 与 SHA-256。object grant 只能访问 host 显式配置的 credential-free HTTP(S) origin，redirect 固定为 `manual`，未列入 allowlist 的 relative/absolute URL 在网络访问前拒绝。任何 list/get race、同 size 字节替换或 grant URL confusion 都在 local filter 之前 fail-closed。>1 MiB snapshot 只发 metric，不拒绝、不切 delta。filter 的泛型返回值是唯一对外 context，runtime prompt shape 继续由 host 决定。

`terminal` body 对 cloud 是 opaque bytes/object ref；client 提供 proof-bound `writeTerminal`，caller/journal 负责选择要提交的 v3 terminal 来源，cloud 不做第二套 envelope 语义解析，S6-c 也不猜现有 task loop 的 prompt/flush policy。client 将成功 receipt 的 primary 与 ordered snapshots 逐项绑定到请求的 selector、next revision、content hash 与 byte size，结构合法但属于另一请求的 response 不能冒充提交成功。相同 `requestId + bodyHash` 重送回原结果；同 `taskId` 不同 terminal hash 回 `409 terminal_conflict`，不覆写第一份真相。

#### 12.6.5 Key rotation

- 用现行有效 key 签名注册新 key；
- `keyEpoch + 1`；
- tenant / product / device 三者不变；
- 旧 epoch 立即失效，或进入一条明确写下的 grace policy；
- **不提供**更新 tenant 的 API；
- 重新 pair 产生的 membership 由新 code 的 claims 决定，不继承旧值。

#### 12.6.6 Composition contracts

- 所有 tenant-owned data method 第一参数是 required `TenantId`，没有裸 `taskId` lookup。唯一 naked device lookup 是 `DeviceDirectory.resolveByDeviceId(deviceId)`：它只服务 challenge/token 的 pre-tenant auth bootstrap，返回行后仍以行内 tenant/product 为 authority，且不进入 tenant facade。
- pairing code 由 server-side claim 绑定 tenant/product；device record 不允许“无 tenant”。
- terminal record immutable；同 task 不同 hash 返回 conflict，不覆盖第一份事实。
- board claim 用 SQL CAS；N 个并发 claim 只允许 1 个成功，其余返回 holder snapshot。
- status transition 带 `expectedStatus`；不允许 last-write-wins。
- per-tenant `board_seq` 单调，不能跨 tenant 推进。
- 同一 store contract suite 跑 InMemory、Postgres + R2（主生产）与 self-hosted server 三种 composition；可选 D1 adapter 若启用，用同一份套件另跑一次，断言零改动。部署上 VPS 是主测试目标，Workers 继续支持（ADR-038 决策 3）。
- `committedBytes + reservedBytes` 不得超过有效 entitlement；所有直接上传 R2 的 durable write 先经 reservation（§12.7.7）。

#### 12.6.7 Device、Agent、placement 与 runtime session

当前 BYOK 已实现 **multi-device + multi-runtime + durable local Agent home +
task/session execution**，但仍未实现 control-plane placement/fleet
lifecycle。下面四个概念不得互换：

| 概念 | Authority | 当前状态 |
| --- | --- | --- |
| `Device` | tenant/product 下已配对的物理机或 VM 执行宿主、device key、presence 与 runtime capability | **已实现** |
| `Agent` | `AgentRef { agentId, profileRevision }` 绑定 canonical local home、cwd、lease、session journal 与 egress policy；fleet lifecycle 仍属后续 | **本地持久化/执行已实现；fleet lifecycle 未实现** |
| `AgentPlacement` | control plane 对 `agentId → deviceId + generation + lease` 的唯一 assignment authority；observation 不得反向覆盖它 | **目标设计，未实现** |
| `RuntimeSession` | Device 上临时 runtime process/session；严格 Agent path 的 cwd、handoff 与 terminal cause 必须 exact-match canonical Agent home | **task 与 Agent execution path 已实现** |

未来 fleet slice 必须另设 `AgentObservation` 作为非权威运行态投影，并以
generation/lease 拒绝 stale lifecycle command。显式 placement 不可用时禁止
回退到 `pickFirstConnectedDevice()`；runtime discovery 也不得创建或迁移
Agent。当前 wire（Protocol v3）保持冻结，Agent lifecycle 只能进入新 control-plane/API
或明确批准的 versioned surface。完整裁定见 ADR-025。

Agent local/cloud projection 使用 additive capability 和 distinct wire
messages，不把 fleet placement 写进 task schema。`agent-egress-policy` 绑定
传输上限与 content-read surface；Agent 事件原样发给 Host（ADR-037 D4）；reliable Agent evidence 在本地 Agent
home fsync 后以 stable cursor 重试并由 exact ack 退休，latest-value activity
保持可替换（`error` 事件除外：同样过 egress 边界检查，但不参与折叠）。Workspace、transcript、artifact read 各自 capability-gated，内容
经 explicit root/MIME/size policy 与本地 audit 后只通过 authenticated BlobRef
投影；cloud 不成为 provider loop、runtime transcript 或 Agent-home mirror 的
authority。

Profile/Agent-home projection 是上述 egress/read projection 之外的 task-free
control lane。Cloud 复用 tenant-scoped immutable `RequestReceiptStore` 保存
desired/completion 两个事实，并用既有 exact-device mailbox 交付；不新增 task
row、projection table 或第二个 cursor authority。Client 在 TaskRunner 与 hosted
task journal 之前截获 `agent.home.projection`，以 SDK-owned Agent-home manager
完成 canonical path、lease、初始化/保留、revision/hash ordering 与 fsync，再经
authenticated completion PUT 获取 exact durable readback。只有该 readback
成功后 handler 才 resolve；首次 tracked control 预先持久化 cursor 0 基线，故
首次处理失败/崩溃也能在 restart 后重投。Host hook 只消费 opaque value 与
canonical cwd；Salesko Profile schema、`profile.json` 内容、删除/UI 状态及
credentials 均不进入 SDK authority。

#### 12.6.8 Fresh Agent egress 与 resume session authority（0.7.0 deadlock，upstream reopened）

已发布的 `0.7.0` strict egress path 把 `sessionRef` 放进
当时的 egress offer（`task.offer_for_agent_with_egress`）。这个要求对 exact resume 是正确的，但对
fresh execution 形成了可复现的 deadlock：runtime 只能在 `start()` 后 mint
真实 native session，client 又必须拒绝没有 Agent-home handoff 的伪造或
preseeded `sessionRef`，所以 fresh task 在启动前既没有合法 session，也不能
安全地产生一个。这个问题是 authority 顺序错误，不是允许 server 预留
session、以 task id 代替 session，或把 resume 缺失 silently fallback 成 fresh
的理由。

Datum authority 必须保持单一且可追溯：

| Datum | 唯一 authority | 约束 |
| --- | --- | --- |
| Fresh native session | 实际启动的 runtime adapter/session | runtime 在 fresh `start()` 后 mint；server、task id、client 不能预造 |
| Durable handoff | SDK-owned canonical Agent home `.byok/runtime-sessions/` | 记录 exact `AgentRef/profileRevision/runtime/cwd/sessionRef`，fsync 成功才算可消费 |
| Resume session | 既有 durable handoff | `session.mode: 'resume'` 要求 exact `sessionRef`，缺失、过期或 mismatch fail closed |
| Egress policy/capability | host 选择的 typed policy + device 的 durable declaration | server/cloud 只按 capability admission；不由 presence 或 runtime guess |
| Reliable event identity | public publisher 读取的 exact handoff + stable event/cursor | publisher 证明 Agent/task/session/runtime/cwd 后才 append/send；cloud receipt/ack 不 mint session |

修复当时保持 Protocol v1 frozen，加了一个独立的 fresh offer 类型。wire v4（#925）把这两个 fact 收进 `task.offer` 必填的 `session`：

- `session: { mode: 'fresh' }` 不带 `sessionRef`；目标设备必须持久声明
  `agent-egress-fresh-session`，没有声明的 daemon 不会收到它，收到也会 decline。
- `session: { mode: 'resume', sessionRef }` 是 exact-resume-only，要求原有
  `sessionRef` 和 handoff；任何缺失或错配都不能转成 fresh。

Fresh 的真实顺序是 `claim` 后以无 resume 参数启动 runtime，runtime mint
session，SDK 将 exact AgentRef/runtime/cwd/session handoff fsync 到 canonical
Agent home，随后才发送 `task.started` 并开放 reliable egress。因而 wire
execution（`Offered/Claimed/Running/...`）、runtime process/session、handoff
durability、以及 latest-value 与 reliable 两条 egress lane 是四套分离事实；
任何一套都不能由另一套反推。Public reliable publisher 每次重新读取并 exact
match handoff，要求 exact task，不能接受调用者自带的 invented session。

P1/P2/P3 已在本次 upstream reopen 对齐：P1 是 protocol additive message /
capability、client runtime+handoff、cloud/server durable admission 与
existing Agent-home spool；P2 是 fresh offer → runtime-issued session →
handoff fsync → started/reliable spool/ack，resume 仍走原 exact-match path；
P3 是 additive fresh message 而非修改 frozen resume 或增加 cloud reservation
table，10x 压力仍首先落在 per-Agent/tenant reliable backlog。

当前状态是 source/research/plan 已重新打开的 upstream candidate：`0.7.0`
本身的 registry/release 事实不被改写，fresh-session aligned RC **尚未发布**。
Rollback 仍限于隔离 branch 的 revert/delete；不包含 publish、merge、push、deploy、
production migration、secret change 或 Agent-home deletion。

#### 12.6.9 Per-Agent working memory 与 hosted redacted projection

Agent 长期 working memory 的唯一 authoring authority 是 canonical Agent home
内的 `MEMORY.md` 与 `notes/**/*.md`；路径只按 `agentId` 持久，
`profileRevision` 参与每次 task 授权精确匹配但不切换 home。SDK 不
摘要、merge 或 semantic-rank 这些文件。SDK 只在 fresh task 开头把有上限的
`MEMORY.md` 原样作为数据放在 instruction 前面，不读 `notes/`
（[ADR-048](../adr/ADR-0048-device-injects-resident-memory.md)）；startup
guidance 只约束 runtime 自行 recall/save，不成为第二份内容权威。

Strict Agent task 可获得 SDK-owned reserved stdio MCP：
`memory_recall` 与 `memory_save`。Daemon 从 active task 重建
tenant/device/task/session/runtime/exact `AgentRef` 与 canonical home，model 不能
传这些 identity/root。文件面仅允许 `MEMORY.md` 和经校验的
`notes/**/*.md`，用 sha256 revision CAS、atomic replace/delete、fsync
与 metadata-only local audit；路径逃逸、symlink、`.byok`、secret-like
名称与 stale revision 全部 fail closed。Ordinary task 不
注入该 MCP，hosted content-read 对 `MEMORY.md` 的 deny 保持不变。
Linux 保留 `/proc/self/fd` + `O_NOFOLLOW` 的 native descriptor backend。
macOS 可由 product host 显式提供 absolute-path、exact-version 的外部 Go
helper；daemon 以 bounded stdio protocol 绑定 leased Agent-home 的 dev/ino，
helper 用 `os.Root` 并逐层 pin/recheck directory/file identity。SDK 不搜 PATH、
不捆 binary、也不引入 `.node`/install script；helper timeout、death、malformed
response、identity mismatch 或 unsafe path 一律 fail closed。Windows source
虽可 cross-build，仍不 admission，必须先在真实 Windows runner 通过
junction/reparse/rename matrix。Phase 1 的本地文件 + startup guidance baseline
不受该 secure-fs gate 影响。

Unix root identity 的 dev/ino decimal wire 与 Node `fs.Stat` bigint 对齐：先按
libuv `uv_stat_t` 的 unsigned 64-bit field 归一化，再编码十进制。该转换覆盖
Darwin `dev_t` 在 Go `syscall.Stat_t` 中为 signed 32-bit、但经 libuv 写入
`uint64_t st_dev` 后由 Node 读出的高位值；helper 不接受负号或另一个 identity shape。

Hosted 能力 `agent.memory.projection` 是单向、可选、默认关的
redacted full-snapshot projection，不是 remote recall/import/restore 或
product-fact store。Local quiescence 在 runtime close 后、Agent-home writer lease
释放前捕获 native file-tool direct writes；只有 capability、opaque grant、
required redactor 和 transport port 四者齐备才开始 capture/audit/network。
Local outbox 是一个 atomic replace 的 bounded v2 state：只保存 redacted bytes、
per-epoch high-water 与 immutable pending mutation；必须先用 pending 自身原始的
task/session/runtime/grant binding 做 exact replay，drain 后才可为当前 task 分配
下一 source sequence。v2 state 的完整 JSON 上限是 1 MiB，只保留一个 current-epoch
high-water 与至多一个 pending；更高 writer epoch 会原子清除旧 pending 和旧 epoch
high-water，并从 sequence 1 开始，同 epoch reopen 不能重置 high-water。macOS helper
private wire 同步升为 v2：`replace` 只接受 strict raw-base64 `contentBase64`，decoded
content 仍受调用方上限约束，request/response JSON line 各有 2 MiB hard bound；旧 raw
`content` wire 不兼容且明确拒绝。Replay 返回 body-free `drained | pending` outcome；
initial drain 或 trailing publish 得到 `accepted:false` 时抛 typed pending error，保留
原 mutation，且不得继续 capture/audit 或分配下一 source sequence。

Cloud 再绑定 authenticated tenant/device/task/exact AgentRef/session/runtime/grant/
writer epoch；Postgres 以 `(tenantId, agentId)` 保存 bounded latest snapshot，用
gap-free sequence 和 immutable mutation receipt 实现 exact replay 幂等，仅计量
accepted redacted bytes。Authorizer 的 permit key 包含 tenant/device/task/exact
AgentRef/session/runtime/grant/writer epoch/policy revision：同 epoch 的历史 task/session
permit 必须共存，直到 mutation accepted、显式 revoke 或更高 epoch handoff；发放更高
epoch 会 retire 旧 epoch permits，较低 epoch grant 不得复活。Server-side erase 先
revoke grant，再删 head/receipt，
同时保留一个无正文的 minimum-writer-epoch fence 并返回 `nextWriterEpoch`；因此
stale local outbox 不能在空 head 上回灌被删除的 epoch，且整个 erase 不依赖
device online。Local metadata-only audit 是 bounded atomic tail，不是 replay 或
内容 authority。所有同一 canonical Agent home 的 audit writers（recall、save 与
quiescence snapshot）共用一个 process-local per-home queue；save mutation+audit
保持同一 critical section，recall/snapshot 只串行化 audit write，不把 source reads
整体单线程化。Source recall/replace/delete 已成功后，audit persistence failure 只返回
`agent_memory_audit_unavailable` warning，不能把已经完成的 read/save 伪装成失败。

这条轨道不复用 generic `truth.records` 作为 per-Agent working-memory
权威，不实现双向 sync、multi-device merge、RAG/search/history 或
compaction hook。本节只陈述 `codex/agent-memory-phase2` 的 source 与本地
验收状态；不代表 merge、publish、deploy 或 production migration 已完成。

### 12.7 数据与存储架构（云端面为目标设计；本机 journal 面已实现）

主生产 composition 固定为 **Postgres + R2**：Postgres 持有租户、mailbox、board、truth metadata、quota、usage、reservation 与 object manifest；R2 持有按 daemon 声明的 canonical hash 命名、且由 cloud 观测 size/content-type 的对象 bytes。Node API 与 R2 可以跨供应商组合——R2 只需要 S3-compatible 的 signing/client adapter，不要求 `@byok-sdk/cloud` 运行在 Workers。Postgres 是 quota reservation、usage 与 object manifest 的 transaction authority。D1 只保留为可选 contract adapter，不再影响主线的容量、计费或 GC 语义。ADR-038 决策 3 把 VPS（Node + Postgres + S3 兼容对象存储）定为优化与主测试目标，Workers（Hyperdrive + R2）继续支持。

#### 12.7.1 五类云端数据与一类本地连续态

| 类别 | 典型内容 | 存储 | 生命周期 |
| --- | --- | --- | --- |
| mailbox | server→daemon 的 frozen wire（v3）envelope | Postgres | ack 且过 retention 后删除 |
| board | title/channel/status/assignee/`board_seq` | Postgres | 长期，或宿主配置的 archive policy |
| truth | terminal/profile/memory 的 metadata、hash、rev、proof | Postgres + R2 | durable；只按显式删除或 retention policy 回收 |
| hints | presence/activity/dropped | TTL Postgres 或 KV | 分钟级 |
| quota/control | entitlement、usage、reservation、object manifest、GC tombstone | Postgres | durable operational metadata |
| 本地连续态 | journal / workspace / session / context | daemon 本机 SQLite + 文件系统 | 由本机生命周期管理 |

前五类可以上云，最后一类不上云——这是 §14.3 第 3 条不变量的存储侧表述。

#### 12.7.2 Durable local journal：SQLite 为生产 canonical（已实现 S3b）

**#399 source contract**：client 的 `daemon/retention/` 统一拥有 scratch、封闭类别表、用量与 sweeper。每个 daemon 在 store owner lease 和 owned-process reconciliation 后、capability publication 前执行启动清扫；默认每 15 分钟按既有 maintenance jitter 算法运行，pressure 每 5 分钟。等待 enrollment 的服务也运行文件维护，但不提前打开 journal writer。配置是 `DaemonConfig.storage`，budget 可选；无 budget 仍维护、测量并上报。

**#493 默认 scratch**：先用 canonical store 路径判断 `<store>/tmp` 是否满足 Unix socket 长度限制。超限时，macOS 使用 `/private/tmp/byok-scratch-<hash>`，Linux 使用 `/tmp/byok-scratch-<hash>`。hash 是 canonical store 路径的 SHA-256 前 16 个十六进制字符。未超限时保留 lexical `<storeDir>/tmp`，并检查其长度，以保持 retention 分类。显式 root 仍须通过路径检查。root 归属检查先于 `chmod`；拒绝其他用户拥有的 root 时不改变其权限。

水位按最坏优先求值：

| 状态 | 条件 | 行为 |
| --- | --- | --- |
| normal | 低于 soft watermark | 全部 expiring 类别；journal passive checkpoint + 最多 64 页 incremental vacuum 每小时 |
| pressure | 达到 80% budget，或低于 soft free minimum | 只清 SDK residue、daemon temp、到期 runtime、已终态且可锁定 replica、过期 input preparation、空闲 home 的 result 记录与过期 session ledger；compaction 每 5 分钟 |
| hard-pressure | 达到 90% budget，或低于 hard free minimum | 同上；新 offer retryable decline，仍允许 terminal/truth flush、导出与恢复 |
| emergency | ack-critical failure latch 或低于 reserve | 拒绝 ack；保留 recovery evidence；有效的 normal 水位测量才能解除 latch |

每轮先测量水位，再做到期 checkpoint，再按 registry 顺序清理。一次测量最多走 65 536 个条目，root 顺序为 store、scratch、skill、Agent home、workspace、Pi sessionDir。超限时停止：没走完的 root 下的类标 `truncated`，bytes/entries 为下界，完全没走到的类同时 `measured: false`。压力按下界 used bytes 与完整的 free bytes 计算，截断本身不 latch emergency、不让启动失败，无错误的截断测量也能解除 latch。I/O、root identity、journal usage、free space 出错仍 fail closed。启动 SDK secrets 清理是 publication 前置条件：删除数量/耗时上限若使扫描不完整，启动失败，不能带残留继续接受 offer。其他类别限制每轮 256 次删除、8192 次检查与 10 秒软期限，目录 cursor 跨轮 round-robin；阻塞的单次 OS I/O 不可抢占。stop 取消 timer，等待进行中的 pass，再关闭 journal。

`ExpiringClassId` 有 sweep；`ProtectedClassId` 只有 measure，不能表达删除。自动 journal prune 只查超过默认 30 天、已确认且无 recovery marker 的 task，事务再次验证后一起删除 envelope/transition/idempotency/terminal。旧 candidate/report APIs 与三张无生产者的 GC 表已删除，打开数据库时 drop。压力下不 prune journal，不清 reader/home/skill revision；`agent-result` 与 `session-ledger` 不在此列，压力下照常清过期条目，否则条目积压的设备在压力下排不空。

Agent content、`.byok` 权威记录、lease、terminal evidence、workspace、retired namespace、Host Pi sessionDir、当前 skill revision、quarantine 与 owned-process ledger 永不自动删除。例外是 `.byok/runs/`、`.byok/results/` 与 `.byok/runtime-sessions/` 下的 session ledger（`-task-` 终态证据除外）。session ledger 每次 append 都在 execution lease 下，home 空闲时按 mtime（最后一次 append）删超过 30 天（`ttlMs['session-ledger']`）的，不解析内容，不设条数上限，在 `EXPIRING_CLASS_IDS` 里排最后。result 记录只被持有该 home execution lease 的同一 live task 读，home 空闲时按 mtime 删超过 7 天（`ttlMs['agent-result']`）的，再删每 home 超过 256 条的最旧记录，损坏记录与崩溃残留 `.tmp` 一样按 mtime 删。home 维护拿同一 base lease 和 agents-root gate，每个 home 临界区最多 250ms 软期限；不生成 profile authority，不缩短 1 小时 home-temp mtime TTL。未知/非法 lease marker 拒绝该 home 并释放 gate。

status 的 storage 始终存在，含每类 bytes/entries/oldestAgeMs/protected/measured/truncated、measuredAt 与 lastSweep。physical 文件只计一次；confirmed-journal 行计 logical entries，bytes 为 0，DB footprint 属于 protected journal。测量失败保留上一次明确时间，不能把未知 scope 的 0 说成已测量。observer 只记录 closed class/trigger 和计数；support bundle 使用同一 projection，offline 显式 unmeasured。

#### 12.7.3 Mailbox read/ack 与 crash matrix

```mermaid
sequenceDiagram
  autonumber
  participant C as Cloud
  participant M as MailboxStore
  participant D as Daemon
  participant J as 本机 journal
  participant R as Runtime

  C->>M: append task.offer，带 tenant/device/seq
  D->>C: GET events after cursor
  C->>M: 只读取，不删除
  M-->>D: envelope batch
  D->>J: durable append 原始 envelope
  J-->>D: fsync/commit 成功
  D->>C: 下次 poll 的 cursor 即为 ack
  C->>M: 推进 ack，删除已过期行
  D->>R: admit 并执行
```

“领走即弃”是**游标推过即删**，不是**读到即删**。读到即删会直接打断已冻结的 at-least-once 语义：client 的整套 stall 机制建立在“未 ack 的 seq 会被反复重投”之上（§8.3）。删除的触发器是 client 下次带上来的 cursor，那才是它的持久化 ack。

对 offer 而言，“成功处理到可 ack”= wire bytes（当前 v4）与本机 task record 已在同一个**本机** transaction durable append，且工作已交给本机 scheduler；**不是**等 agent 跑到终态。cursor 不承担 running-state recovery。

| Crash 位置 | 结果 |
| --- | --- |
| local append 前 | mailbox 未 ack，重投 |
| append 后、ack 前 | 重投；journal 与 idempotency 去重 |
| ack 后、runtime 前 | journal 恢复并继续，或给出明确失败 |
| terminal 生成后、truth 写入前 | journal 保存 terminal hash，重试写入 |
| truth 写入后、本地标记前 | immutable/幂等写入返回原结果 |

#### 12.7.4 Postgres + R2 object storage

对象 key 必须 tenant-scoped，例如 `tenants/<tenant_id>/objects/sha256/<hex>`。同一 tenant 内按 daemon 声明的 canonical hash 去重并只计一次 committed bytes；禁止用全局跨租户 key，那会把 object existence 变成跨租户 oracle。这里的 hash authority 是通过认证的配对 daemon（ADR-024）：cloud 验证 principal/tenant、声明格式与签入的 size/type，但不读回 bytes 重算摘要。

- 上传前校验 daemon 声明的 size、canonical hash、content type 与 per-object 上限；
- `HEAD` 只观测对象存在性、byte size 与 content type，不观测或验证 SHA-256；
- `object_manifest.state = committed` 只表示 tenant-scoped 对象存在、observed size/type 与声明匹配且 manifest/accounting transaction 已提交，不表示 cloud 验证过摘要；
- truth transaction 只引用 `object_manifest.state = committed` 的对象；
- presigned capability 绑定 tenant-scoped resource、最大 size/type 与 expiry；reservation/resource 绑定由 authenticated cloud finalize authority 持有，不伪装成 R2 可校验的 metadata；
- object key 不承载 secret，也不承载可读的 instruction 标题；
- inline payload 只用于小对象，并计入 tenant logical usage；
- 任何声称下载内容完整性的 consumer 必须自行对 bytes 重算 SHA-256，并与 daemon 声明的摘要比较；
- R2 与 Postgres 之间没有跨系统 transaction，因此必须用 reservation/finalize/reconcile，不能假设原子写入。

#### 12.7.5 Retention

| 数据 | 建议默认 | 自动删除条件 |
| --- | --- | --- |
| mailbox | time-bounded window，按 tenant/device 配置 | 已 ack；未 ack 的过期项先进入 expired/dead-letter 状态，不静默丢失；dead letter 过期后保留 `mailboxDeadLetterRetentionMs`（默认 30 天）可查询，之后自动删除，但每个 device seq 最高的 dead letter 保留为 `recoverableFrom` floor |
| inbound dedup | 至少覆盖 mailbox 最大重投窗口 | expiry 到期 |
| request receipts | 至少覆盖 proof clock skew 加 client retry horizon | expiry 到期 |
| pairing/auth nonce | 10 分钟量级 | used 或 expired |
| presence | 60–120 秒 | TTL |
| activity tail | 5–15 分钟 | TTL |
| 本机 journal terminal | 可配置长期 | truth 已确认、无 recovery marker、且超过 retention |
| R2 orphan | 24 小时以上 grace period | 无 reference、无 active reservation、且走完 tombstone flow |
| board/truth 用户数据 | 宿主套餐或用户 policy | 只按显式 retention、用户删除或合规流程；不因为「满了」直接删 |

容量有界的 ring 与时间有界的 SQL retention 行为不同——前者按条数丢最旧，后者按时间过期。这个差异必须在 self-hosted 与 hosted 的 runbook 中明示，不能让运维以为两者可以互换。

#### 12.7.6 套餐 entitlement、quota 与计量边界

免费/付费、价格、购买流程与套餐名称属于宿主 SaaS。SDK **不硬编码 `free`/`pro`**，只消费宿主签发的数值 entitlement。下面两个 interface 的契约（含 `bigint` 与 entitlement version CAS）与 InMemory 参考已于 S2 落地（`@byok-sdk/core` 的 `quota.ts`）；Postgres/R2 的执行面仍是目标设计：

```ts
interface TenantStorageEntitlement {
  tenantId: TenantId;
  version: bigint;
  hardLimitBytes: bigint;
  maxObjectBytes: bigint;
  maxInlineBytes: bigint;
  mailboxLimitBytes: bigint;
  retentionPolicyId: string;
  downgradeGraceUntil?: string;
}

interface TenantStorageUsage {
  committedObjectBytes: bigint;
  committedInlineBytes: bigint;
  reservedBytes: bigint;
  objectCount: bigint;
  updatedAt: string;
}
```

mailbox bytes 不在 `TenantStorageUsage` 里。它只有一个权威：保留的 mailbox 行。用量由 `MailboxStore.readUsage(tenant)` 对租户的 `pending` 行求 `SUM(byteSize)`；`acked` 行与 dead-letter 窗口内的 `expired` 行仍保留，但不占配额，丢弃或回收死信也不释放配额（#1115）；`limited` 追加在插入行的同一个串行单元里检查 `mailboxLimitBytes`，超限返回 `storage_quota_exceeded`，没有 entitlement 返回 `storage_entitlement_missing`。只有任务的取消行（`cancellation`）豁免限额，但仍计入用量。删除行不做任何记账（#411）。

Host 侧的 offer 追加被拒时，attempt 已经先于追加打开（`offered`），设备还看不到它。cloud 抛 `TaskOfferAppendRefusedError`（code `task_offer_append_refused`），`taskId` 指向这个 attempt，`cause` 保留存储层原错误（如 `storage_quota_exceeded`）。Host 没传 `taskId` 时也能拿到 cloud 分配的 id：用同一 `taskId` 和同一 payload 重试，会收敛到同一个 offer 和同一个 message id；也可以直接 `cancelTask`，取消不受限额约束（#387）。

计量与展示的边界：

- 用户容量 = tenant-scoped R2 committed object bytes 加 Postgres inline payload bytes；
- 同 tenant 同 hash 多 reference 只计一次；跨 tenant 不共享计费对象；
- Postgres 的普通 metadata 不伪装成精确 byte billing，改用 record count、row size、mailbox bytes 与 rate limit 做平台保护；
- mailbox bytes 当前只是平台保护口径：mailbox append 路径不调用 `applyMailboxDelta`，`mailboxLimitBytes` 实际不生效。ADR-038 决策 2（超额存储是收费单位，存储用量只有一个权威）与 PRD K1（#411）计划把 mailbox 字节计入存储用量；这是计划项，尚未执行；
- `storage_entitlement.version` 单调，套餐升级/降级由 control plane 更新；
- SDK 返回 usage、limit、reserved 与 grace 状态，宿主 UI 决定如何显示与售卖。

Postgres 至少新增：`storage_entitlement`、`storage_usage`、`storage_reservation`、`object_manifest`、`object_reference`、`tenant_retention_policy`、`gc_cursor` / `cleanup_job`。

#### 12.7.7 Reservation/finalize：防止并发超卖

reservation/finalize 的 port 契约与无超卖语义由 `@byok-sdk/core` 的 `QuotaStore` 持有。S4B-b 已把 R2 presign、显式 finalize 与 Postgres manifest/accounting transaction 接进 device surface；S4B-c 已交付 host-owned retention/dead-letter/R2 GC 与 reconciliation composition。

所有直接上传 R2 的 durable write 走两阶段流程：

1. daemon 计算 canonical hash，并以 `Idempotency-Key` 作 reservation/request id 调用 `POST /byok/blobs`；
2. Postgres transaction 锁定 tenant entitlement，检查 `committed + reserved + expected <= hardLimit`，写入 `storage_reservation.reserved`；
3. cloud 先建立 `object_manifest.pending`，再从 reservation 声明签发绑定 tenant key 与 resource shape 的 R2 presigned PUT；reservation/resource 绑定由 cloud finalize authority 校验，不向 R2 注入无消费者的 query metadata；
4. daemon PUT bytes 后，以同一 `Idempotency-Key` 调用 `POST /byok/blobs/:id/finalize`；R2 adapter 做 `HEAD`，只观测存在性、byte size 与 content type；
5. Postgres 单一 data-modifying CTE 同时把 manifest 与 reservation 转为 committed，并更新 usage；在此之前 download route 对 pending manifest 一律 404，不隐式 finalize；
6. reservation 过期后由下一次 tenant admission 的 bounded reap 释放 reserved bytes；对象缺失/shape mismatch 则由 finalize 立即释放；已上传 bytes 成为 S4B-c GC 的 orphan candidate；
7. create collision fail-closed；finalize response lost 以同 key/path 重放，返回同一结果且不重复计量。

S4B 的首个实现提交必须删除 `StorageFinalizeInput.observedContentHash`：reservation/manifest 保存的是 daemon 声明的 hash，不能把它回填成“观测值”；finalize 的 storage observation 只包含 `observedByteSize` 与 `observedContentType`。`object_manifest` 保留 `pending`、`committed`、`delete_pending`、`deleted` 四态，`0003` 不增加 `hash_verified` 字段或验证态。

task admission 必须按 `limits.maxOutputBytes` 或产品给定预算预留 terminal/artifact 空间。无法预留时应在 runtime 启动前 decline，而不是任务跑完才发现结果存不下。少量 terminal failure metadata 使用独立且严格有界的 system reserve，保证「quota 已满」仍能留下可诊断终态。

稳定错误码：

| code | HTTP | 含义 |
| --- | ---: | --- |
| `storage_object_too_large` | 413 | 单对象超过限制 |
| `storage_quota_exceeded` | 507 | tenant 的 committed + reserved 将超过硬限额 |
| `storage_reservation_expired` | 409 | reservation 已过期或已终结 |
| `storage_integrity_mismatch` | 422 | declaration 冲突，或 R2 对象缺失 / observed size/type 与声明不符 |
| `storage_write_suspended` | 423 | 降级 grace 结束后仍超限，进入只读保护 |

#### 12.7.8 云端满额行为与清理逻辑

| 状态 | 行为 |
| --- | --- |
| <80% | 正常；后台 TTL/GC |
| 80–100% | 发出 tenant warning metric/event；继续写入，但 task admission 必须有 reservation |
| 达 hard limit | 拒绝新的 durable object/inline write；允许读、删、导出、usage 查询、套餐更新与已预留的提交 |
| 套餐降级后超限 | 进入配置的 grace；不删现有数据；grace 结束后阻止新写，直到用户删除或扩容 |

自动 cleanup 只回收：expired hints/nonces、分类表中的 request receipts（当前为空）、已 ack mailbox、超过 dead-letter 窗口的 mailbox 死信（每个 device seq 最高的一条除外）、expired reservation、R2 orphan，以及明确过期的 cache/temporary object。用户的 durable truth、board、memory、profile 与 terminal 不因为 quota 满而被自动删除。

R2 GC 使用 tombstone 加 reconcile：

1. Postgres 把 `ref_count = 0` 且超过 grace 的 manifest 标记为 `delete_pending`；
2. worker 删除 R2 object；
3. 成功后标记 `deleted` 并扣减 usage；
4. 任一步失败都可重试；reconciler 依据 tenant-scoped key、manifest、reservation、reference 与 grace 检查 Postgres/R2 是否漂移；
5. `HEAD` 可发现对象缺失与 observed size/type 漂移，但无法发现同 size/type 的字节替换；GC 不读回重算摘要，也不加入 checksum fallback；
6. 只靠 refcount 不够，周期性 reference scan 是第二道保护。

当前 retention 入口是 `ByokCloud.runMaintenance`，按固定十步调用各端口
的 tenant-first `collectExpired`；每步共享一个 limit，独立 commit，错误保留
`committed` counts 与 `failedRows` 后继续其他步骤；未知 remainder 不伪造。reference server 默认每 5 分钟 ±20% 调度一次，
`maintenance.runNow()` 加入正在运行的 pass；close 等待 pass 后释放 SQLite。
Host 调度同一 kernel 入口并显式读取已有 bigint retention policy。

receipt 的唯一分类表保护全部 11 个 SDK families 和未知 key；request class
为空。redeemed pairing code 是 completion fence 的入口，因此保留到 tenant
 erasure。quota 先 expire reserved，再按剩余 budget 清理过期的 expired/aborted rows；
committed rows 是 accounting/replay identity，不能被 TTL 清除。
mailbox 删 acked，再删超过 dead-letter 窗口的 expired（每个 device seq 最高的那条保留为
recovery floor，计入 `removed`），最后把 unacked 标 expired；quota 只计 pending，
`releasedBytes` 恒为 0，不读写 usage。
对象的 tombstone、retry、physical delete 和 settle 共享一个 distinct-object
budget；PG 在删除期间持有 manifest row lock，SQLite 同步 commit SQL 与 ledger
release，避免同 hash 重建或 reservation 插入观察到半完成状态。

Retention policy 由 Host 持有并直接传给 `runMaintenance`；`tenant_retention_policy` 表保留，由 Host 用 SQL 读写。
`PostgresCloudCleanup` 保留显式 dead-letter、`reconcileObjectStorage`
与 `rebuildObjectUsage` operator APIs；`runTenant` 和 `cleanup_job` writers 已移除，
历史 schema 保留到后续 forward migration。未追踪但 key 合法的 R2 object 先成为
`pending` witness 并重新等待 grace。完整 reports、crash/rollback/rebuild 流程见
`deploy/runbooks/cloud-cleanup.md`。

#### 12.7.9 储存控制面端点（目标设计）

| 端点 | 主体 | 用途 | 交付状态 |
| --- | --- | --- | --- |
| `GET /byok/storage/usage` | tenant principal | committed / reserved / limit / grace 状态 | 目标设计，未路由 |
| `PUT /byok/admin/storage-entitlements/:tenantId` | control plane | 写入版本化数值 entitlement；不含套餐价格逻辑 | 目标设计，host 目前直接调用 port |
| `POST /byok/blobs` + `Idempotency-Key` | device bearer | 原子预留预计 bytes、建立 pending manifest 并签发 reservation-bound upload capability | S4B-b 已交付 |
| `POST /byok/blobs/:id/finalize` + 同一 `Idempotency-Key` | device bearer | R2 `HEAD` 观测存在性与 size/type 后，原子提交 manifest/reservation/usage；不验证摘要 | S4B-b 已交付 |
| `POST /byok/storage/reservations/:id/abort` | device proof / control | 幂等释放 reservation；已上传对象进入 orphan grace | 目标设计，尚未路由；host 可直接调用既有 `QuotaStore.abortReservation` |
| object presign 端点 | device proof / control | reservation-bound 的 upload/download capability | metadata route 已交付；content 由 signed URL 承载 |

能力降级同样由 `/capabilities` 声明，不用 404/405/501 嗅探推断（附录 A 的 ADR-010）。

### 12.8 交付路线与 S↔P crosswalk（目标设计）

完整执行切片见 `plans/sprints/20260807-byok-platform-raft-aligned.sprint.md`（#390 后不再跟踪）。

**P 线编号锚点。** 本文有两套互不相干的 P 记号，按出现位置区分：**章节标题**里的 `P1/P2/P3`（仅 §1、§8、§14 三处）是尽职调查框架的三层——P1 架构地图、P2 数据流追踪、P3 设计裁定，与交付无关；**正文**里的 `P0-P5` 一律取 `ARCHITECTURE-PROPOSAL-byok-platform.md:33-34,690-698`（#390 后不再跟踪）的交付阶段语义，下表是这套记号的唯一定义处（§14.2 那格"P2 后再做 P3 board"属正文，按下表读）：

| 编号 | 语义 |
| --- | --- |
| T0 | 租户 breaking cut；先于 P 线任何数据落库 |
| P0 | 建 `@byok-sdk/core` 契约层，不改既有包；**已完成（S2，2026-08-07）**，交付含 InMemory 参考实现与 composition 参数化 conformance 套件 |
| P1 | `@byok-sdk/cloud`：无状态派工 handler + mailbox/journal/terminal 端到端 + store 的 in-memory 参考实现 |
| P2 | Postgres + R2 主生产实现，含 entitlement/usage/reservation/quota 与 GC；`deploy/sql/` migration |
| P3 | board 层：5 态 + claim CAS + `expectedStatus` CAS + `board_seq` 增量 + SSE/轮询双路径 + 两级提示；**已实现（S5）** |
| P4 | device proof + truth/memory：S6-a verifier/key/receipt、S6-b atomic truth routes、S6-c client signer/manifest selector/selected fetch/rehash/filter implementation 已交付；default-on 仍等独立 security acceptance；`signNonce` domain separation / GAP-004 已提前随 S1 交付 |
| P5 | `@byok-sdk/keys` 的 profile 持久化接上 core 的 `TruthStore`；**已实现（2026-08-17，独立 post-RC plan）**。完整 provider registry 是单一 versioned CAS snapshot；secret 留在本机 credential store，keys 依赖图不含 protocol |

K 线（`K2/K3/K4`）是 key 管理线，独立闭环，不阻塞 P 线。

**S↔P crosswalk。** sprint 档用 `S0-S7` 切分执行，与上述 P 阶段的对应关系：

| Sprint | 内容 | 对应 P 线 |
| --- | --- | --- |
| S0 | 架构与当前缺口收口（GAP-001/002/003） | 先于 P0，不属任何 P 阶段 |
| S1 | Tenant identity cut | T0 |
| S2 | `@byok-sdk/core` contracts（已完成 2026-08-07） | P0 |
| S3 | Cloud mailbox + 本机 SQLite journal（含磁盘水位与安全 cleanup）（已完成 2026-08-08：S3a + S3b） | P1 |
| S4 | Postgres + R2 composition、quota/reservation 与 cloud GC | P2 |
| S5 | Board + presence + SSE/poll（已实现；PR gate 见 sprint ledger） | P3 |
| S6 | Device proof + memory | P4 |
| S7 | operations/release RC + keys dependency boundary + npm distribution（S7-a/S7-b/S7-c 与 `v0.1.0` release 已完成；后续 adapter-only `v0.1.1` security release 亦已完成） | 不对应 P5；P5 后续以独立 plan 完成 |
| 并行 | K4/K4.1 aip swap | K 线，不阻塞 P0/P1 |
| — | P5：keys profile → `TruthStore` | 已完成（独立于 S0-S7） |

```mermaid
flowchart LR
  classDef stage fill:#5b21b6,stroke:#ddd6fe,stroke-width:2px,color:#fff
  classDef parallel fill:#0f766e,stroke:#99f6e4,stroke-width:2px,color:#fff
  classDef deferred fill:#4b5563,stroke:#d1d5db,stroke-width:2px,color:#fff,stroke-dasharray:5 5

  S0(["S0 缺口收口"]):::stage
  S1(["S1 Tenant cut / T0"]):::stage
  S2(["S2 core / P0"]):::stage
  S3(["S3 mailbox + SQLite journal / P1"]):::stage
  S4(["S4 Postgres + R2 + quota / P2"]):::stage
  S5(["S5 board + presence / P3"]):::stage
  S6(["S6 device proof + memory / P4"]):::stage
  S7(["S7 operations / release"]):::stage
  K4(["K4/K4.1 aip swap"]):::parallel
  P5(["P5 keys profile → TruthStore<br/>completed 2026-08-17"]):::stage

  S0 --> S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7
  K4 -.->|"umbrella RC parity only"| S7
  K4 -->|"prerequisite satisfied"| P5
  S4 -->|"TruthStore production composition"| P5
```

两个 RC 验证 profile 分开定义，但 npm distribution 不把两种安全模型压进同一个 dependency graph：

| RC profile | 范围 | 门禁 |
| --- | --- | --- |
| Dispatch Platform RC | 六个 dispatch packages（`protocol`、`server`、`client`、`cloud`、`core`、`cloud-dataplane`）与 `byok-sdk` namespace umbrella（umbrella 已于 0.21.0 按 ADR-035 退役，`check:release-graph` 拒绝它重新出现） | S7 operations/release、full compositions、packageability、registry readback；umbrella runtime graph 不得到达 keys（umbrella 退役前的门禁） |
| BYOK product-suite RC | Dispatch Platform RC + 独立 `@byok-sdk/keys` 的 K4/K4.1 host integration | 追加 K4 golden parity 与 keys graph invariant；这是 product-suite 验证集合，不表示（已退役的）`byok-sdk` npm umbrella 依赖或导出 keys |

排序原则：

- K4 是独立跨仓库闭环；S7-c 只消费它的 parity 证据，不改变 keys 的独立安装与安全边界；
- tenant cut 必须在任何 hosted durable data 落库前完成；
- core 在 cloud 之前；
- mailbox/journal 在 board 之前；
- Postgres + R2 与 quota/reservation 在 board CAS 之前；
- device proof 在 truth/memory 的生产写入之前；
- 已知的 capability honesty 缺口（GAP-001/002）不拖到平台完成之后才修——S0 已先于任何平台线工作收口；
- 每个 sprint 都要有独立的 rollback 与 evidence。

### 12.9 Skill pack 分发通道（`skills.pack`，Phase 1 已实现）

SaaS 侧策划的声明式内容（agentskills.io 兼容的 `SKILL.md` + 静态资源）经 hosted HTTP 下发到已配对 device。拆解证据见 `docs/researches/2026-08-12_hermes-buzz-extraction-assessment.md` §3（#390 后不再跟踪）。

**wire 边界。** 走 hosted HTTP + ADR-010 声明，不进 frozen wire envelope（交付时为 v1，当前为 v3），不新增 `MESSAGE_TYPES`——技能包是 device 读到声明后主动拉取的内容，不是 server 推进 task 流的消息。`packages/protocol` 零 diff 是本次交付的硬验收。

| 路由 | class | 职责 |
| --- | --- | --- |
| `GET /byok/skill-packs` | device bearer | 本 tenant 的 manifest 列表 |
| `GET /byok/skill-packs/:name/files/:path` | device bearer | 单文件内容；`:path` 是单段 percent-encoded 值，handler 不做任何路径归一化 |

两条路由与 `blobs.contentproxy` 同形：**声明了却没供 `SkillPackStore`，`createByokCloud` 构造期即失败**（`capability_over_declared`）；供了却没声明也构造失败（`capability_port_undeclared`，#1096）。`fullCapabilityDeclaration()` 默认不含 `skills.pack`（与 `truth.records` 一样是 composition-bound），否则既有 in-memory 部署会全部构造失败。device 面只有读，没有 publish 路由：device bearer 授权的写会让同 tenant 任一设备向其余设备投内容，发布是 host control-plane 直接调 port 的动作。

**凭证隔离。** `SkillPackManifestSchema` 是 `strictObject`，`SKILL_PACK_FORBIDDEN_FIELDS`（exec/command/entrypoint/env/credential/hooks/allowed-tools 等）另给具名拒绝；`SKILL.md` frontmatter 只认 `name` 与 `description`，其余键一律拒绝而非忽略。格式本身表达不出可执行语义，下游宿主也就不必判断要不要执行——这是 §9.1 凭证隔离铁律在第二处的落点，由 `packages/core/src/__tests__/skill-pack.test.ts` 从正反两侧钉死。

**每条限制都有求值点。** buzz 教训（同研究 §5.1）是「定义了但不求值」的装饰性约束，所以：

| 限制 | 求值点 | 拒绝理由名 |
| --- | --- | --- |
| 路径安全（拒 `..`、绝对路径、盘符、UNC、dotfile、空段） | `isSkillPackPathSafe` 的 allowlist 文法（非 blocklist），落盘前另有 `resolveInside` 复核 | `path-unsafe` / `store_unsafe` |
| 单文件与整包字节上限 | `checkSkillPackFileContent` 按**实测**字节判而非 manifest 自称，client 侧另累计整包实测字节 | `file-over-cap` / `pack-over-cap` |
| 逐文件 sha256 | client 用 `node:crypto` 重算后比对 | `hash-mismatch` |
| 包级 content hash | `skillPackContentHashInput` 是唯一 canonical 字节形，两端各自 hash 后比对 | `manifest_invalid` |
| frontmatter | `parseSkillFrontmatter` 的封闭双键文法，不用通用 YAML 引擎 | `skill_pack_frontmatter_invalid` |
| capability | `installSkillPacks` 在**发请求之前**做 `hasCapability` 判定 | `capability_unavailable` |

任一失败拒装整包，无部分安装，无降级路径。

**device 侧存储。** `<dataDir>/skill-packs/<name>/<content-hash>/` content-addressed 落盘，`lock.json` 最后写（记 `content_hash`/`source`/`installed_at`/`files`），所以未完成的安装不会覆盖上一个可用版本，内容未变的重装是 no-op。审计走该目录下独立的 `audit.jsonl`（install/rejected 各一行，0600），刻意不复用 `daemon/audit-log.ts` 的 `DaemonEvent` 流——那是 task 生命周期的读模型，技能安装不属于任何 task。

**K4 判例。** vendor CLI 技能目录布局是 host policy。SDK 用 `installSkillPacks()` 填充自有 store，Host 用 `DaemonConfig.skills` 注册内容，再用 `requiredSkills` 为任务选择。Daemon 在 claim 前按 snapshot 中的长度和 SHA-256 重新验证，并复制到任务的 scratch 目录。Pi RPC 在该次启动中加载这些目录。

**port 契约的过渡形状。** `SkillPackStore` 已进 `CORE_PORT_INTERFACES`/`CORE_PORT_METHODS`，因而受 tenant-first + async 的源码扫描约束；但**尚未**进 `CORE_STORE_NAMES`/`CoreStores`：Postgres 实现属 Phase 2，Phase 1 就把它列入 composition 契约会要求所有既有 composition 同 slice 实现。这个差集由 `CORE_NON_COMPOSITION_PORT_NAMES` 显式记名，Phase 2 落地后该常量归空。

### 12.10 Bot 平台（计划中，ADR-038）

**状态：计划中，未实现。** [ADR-038](../adr/ADR-0038-bot-platform.md) 与 [PRD](../researches/2026-10-13_bot-platform-prd.md) 定义 BYOK Bot 平台的方向，本节只做指引，不描述现状：

- Bot 的三种触发来源（用户输入、routine、其他 Bot）共用 Host 执行核心；执行核心以 `@byok-sdk/server/execution-core` 发布（ADR-038 2026-10-29 修订，#1106），在 Host 进程内运行，队列策略仍归 Host，SDK 不为它新增服务端 authority。
- Bot 协作由 Host 编排一次次 fresh execution（ADR-036 D1 的方案 A）；Local TeamWorkspace 不作为 Bot 协作底座。
- routine 时钟在设备上（K2 wake 队列），hosted 真相层不计时；不计量执行，超额存储是收费单位。
- SDK 侧计划重构：K5 `executions.submit`、K6 typed busy decline、K7 `submit_result` 结构化 outcome（wire major 升到 3，先排空再一起升级）。

## 13. RAFT 受限参考

完整静态证据与版本拓扑放在 `docs/researches/raft-architecture-reference.md`，本机动态边界与归因校正放在 `docs/researches/2026-08-10_research-raft-cli-dynamic-report.md`（两者 #390 后不再跟踪）。SDK 架构只保留决策映射：

| RAFT 模式 | BYOK 决定 | 原因 |
| --- | --- | --- |
| agent-facing CLI + injected env/API context | **评估，不直接替换** | runtime-neutral callback 能解决 Pi/Codex approval gap，但会改变 frozen wire/control architecture |
| board 5 态、assignee/status 分离 | **采纳词汇与分权威** | client shape 可参考；BYOK 的 transition、CAS 与 conflict snapshot 由本仓库 contract/tests 自证 |
| SSE + periodic reconciliation + poll path | **采纳，改成 capability declaration** | 不使用 404/405/501 status sniffing heuristic |
| presence/activity + dropped count | **采纳** | 把高频有损信号与 durable truth 分开 |
| local agent shortcut API | **采纳能力，复用 control socket** | 现有 Unix socket/named pipe 边界比新增 loopback HTTP 更一致 |
| daemon/runtime driver unification | **参考 adapter shape** | BYOK 已有 RuntimeAdapter；无需搬入 RAFT 产品 workspace 语义 |
| credential proxy | **deferred** | BYOK dispatch plane 当前不持有 runtime credentials；引入会改变 credential-isolation claim |
| computer supervisor/updater 独立层 | **宿主产品责任 / deferred** | SDK 既定边界是 OS supervisor + host-owned release/update |
| hash-only updater trust | **拒绝照抄** | upgrade manifest 与 binary 同源不能形成独立签名信任根 |
| runtime bypass/yolo flags | **采纳**（ADR-037） | 用户 agent 自身 guardrail 生效；无人值守 session 中的审批 gate 只会挂起 |

三处 authority 必须写清，否则这张表会把外部证据的强度说高：

- **五个 activity 值存在于 RAFT，但 `presence` authority 属于 BYOK。** hash-matched bundle 定义 `AGENT_ACTIVITIES = online/thinking/working/error/offline`；RAFT 将其称为 agent activity。BYOK 自己拥有 device-level `presence` 抽象、TTL/non-authoritative 语义，以及它与 task activity、wire execution、billing、recovery 的隔离。共享词汇不构成 authority transfer。
- **board 转移在 RAFT 侧是 `[unverified]`。** `raft-architecture-reference.md:1068`（#390 后不再跟踪）原文明确：状态转移的约束在 server 侧 `[unverified]`，其转移图是依 status 语义绘制的合理路径，不是从实作提取的转移表。因此 §12.3 采纳的是 5 态**词汇与分权威**，不是一份已验证的转移表；`closed` 的原义同样仍标 unverified。
- **assignment capability 不等于 BYOK invariant。** RAFT client 的 `task create --assignee` 支持 create-time assignment，而 `task claim` 仍代表 current-agent self-claim。BYOK 当前保持 authenticated device-derived claim 与 host-only review acceptance；是否新增 host assignment 必须另立 product contract，不能由外部 CLI surface 推导。

RAFT 是带自家 cloud/workspace 的完整产品；BYOK 是供宿主产品组合的 SDK。可参考其填满的 operational semantics，不能把产品所有权边界一起搬进 SDK。

## 14. P3：设计理由、10x 与不变量

### 14.1 为什么当前形状存在

- `protocol` 小而冻结：让 Node server 与本机 daemon 共享一份 schema，不把 transport implementation 混入 contract。
- `@byok-sdk/cloud` kernel 集中 durable coordination；self-hosted server 只保留 façade、store composition 与 bounded live relay，避免形成第二权威。
- `client` 较大：它必须跨越 CLI process、local persistence、IPC、OS service 与三种 runtime 的真实差异；这些边界共享同一个 device authority。
- `keys` 独立：key custodian 与 credential-isolated dispatcher 是相反安全承诺，package graph 必须阻止误耦合。
- OS supervisor 而非 in-process supervisor：SDK 不拥有宿主机器的 release/update policy。

### 14.2 10x 时先失败的地方

| 压力 | 最先失败处 | 已有/目标缓解 |
| --- | --- | --- |
| 单节点更多 devices/tasks | embedded store、mailbox poller 与 per-task live relay | embedded 模式承认单 owner；hosted composition 使用 mailbox/store ports |
| fleet reconnect | backoff cohort 仍可能聚簇重试 | **已实现（S7-a）**：`productId + deviceId` 稳定 seed，按 reconnect/upload/maintenance domain 分离的 ±20% deterministic jitter；10,000-device production-function simulation 对 bucket peak 设硬界 |
| high-frequency UI hints | presence/activity SQL write amplification | bounded batch + TTL + dropped；必要时可单独换 KV/DO adapter |
| board concurrency | per-tenant `board_seq` 与 claim hot rows | SQL CAS、索引、contract suite；P2 后再做 P3 board |
| large memory | snapshot >1MiB 与 rev CAS conflict | 当前 key-granular snapshot；阈值触发 delta-chain deferred |
| many runtime kinds | closed `RuntimeIdSchema` 与 adapter-specific capability truth | 新 runtime id 是 protocol change；per-task capability honesty 已在 S0 修完（§3.3、§4.4），新 adapter 接入时按同一形状声明能力 |
| 本机磁盘增长 | journal / WAL / workspace / cache 填满磁盘 | **已实现（S3b）**：有界 WAL checkpoint/incremental vacuum、型别级 never-delete 的分类 GC、水位状态机、hard-pressure admission decline（§12.7.2.1） |
| tenant storage 增长 | 并发上传超卖、降级后超限、R2 orphan | **目标设计**：Postgres 作 reservation/usage authority、grace/只读、tombstone reconciler（§12.7.7、§12.7.8） |

### 14.3 可靠性、恢复与并发（S7-a 部分已实现）

#### 14.3.1 At-least-once 的完整链条

- server/cloud 可以重投；
- client cursor 只在 handler 成功、且本机 journal 已 durable 之后才推进；每个 daemon 都有 journal；
- envelope id dedup 与语义幂等两者同时存在，不能只留一个；
- terminal 与 truth 写入必须幂等；
- long-poll 的 inbound 与 outbound 都共用同一个 cloud-kernel gate；
- 单一 long-poll lifecycle 不得产生两个并行 owner。

#### 14.3.2 Reconnect：封顶指数退避与确定性 jitter

automatic retry 的节奏只有一个 authority，`packages/client/src/daemon/deterministic-jitter.ts`：

- seed 固定为已加载的 `productId + deviceId`；身份不存在就不构造 retry authority，不生成随机 fallback；
- reconnect 与 upload 的第 n 次重试（失败后从 0 计，成功即归零）等待 `backoffCeilingMs(n, base) = base × 2^min(n, 5)`，再乘 domain-separated SHA-256 stream 给出的 ±20% 确定性系数；jitter 在封顶之后施加，所以停在上限的整个 fleet 仍然错开。默认 base 2 s，上限 64 s；
- maintenance 是周期调度而非重试，只用 `deterministicJitterMs` 的 ±20% 系数，不随序号增长；
- 任一路由的非 2xx 响应带合法 `Retry-After`（delta-seconds 或 IMF-fixdate，上限 1 小时）时，下一次握手至少等这么久；
- `TerminalCommitQueue` 的自动重试同样走 `backoffCeilingMs`（base 1 s，上限 32 s），任一 commit 成功或 daemon 重新启动后归零；它不加 fleet jitter，每台设备第一次失败的时刻取决于自己的任务；
- automatic long-poll reconnect/failure/stall、outbox upload retry 与 storage maintenance 共用该 authority；显式 `connect({auto:false})` 不延迟；
- 10,000-device fleet simulation 直接调用 production function 并约束 peak bucket；同 seed/domain/sequence 重算逐字一致；
- revoked device 进入终态，不进入无限 reconnect；manual probe 也不接管 automatic scheduler；
- HTTP retryability 的细分仍沿用既有 transport 行为，不由 jitter authority 改写；若未来收窄到特定 5xx/network timeout，必须以独立行为契约落地，不能只改本节文字。

#### 14.3.3 Health、doctor 与 quarantine

公开 `diagnoseDevice` 复用现有 collector 并支持宿主 adapters；内部 DI 不外露。新增 `repairDeviceEnrollmentMetadata` / CLI `--repair restore-enrollment-metadata` 在明确确认、准确 expected tenant/device、offline 检查及同一 store lease 下，从现有 OS authority 修复缺失或有效但过期的 device metadata；这是 pairing 之外唯一写 projection 的路径，startup 不再自愈（#1094，缺失或不一致报 `device_store_not_bound`）。拒绝 malformed/legacy/mismatch/missing authority；不续期、不写凭证、不重跑任务。`--fix` 仍只隔离 health，两个动作不可混用。契约及下游流程见 `docs/spec.md` 与 `docs/agent-diagnostics-integration.md`。


S7-a 落 operational health/crash authority；S7-b 已把它与 runtime/control/journal/workspace/quarantine 汇成 operator diagnostics：

- daemon health 是独立于 transport/presence 的 `healthy/degraded/recovering` read model；默认 60s sliding window、3 failures degraded；
- automatic reconnect/upload/maintenance outcome 进入同一 bounded failure window；状态文件只保存时间、类别、run marker 与 bounded crash history，不保存 prompt、secret、token 或错误正文；
- start 写入 atomic+fsync run marker（temp file 先同步再 atomic rename；POSIX 随后同步 published target + parent directory；Windows 随后以 writable handle 同步 published target，因为 Node/libuv 不提供 directory flush），clean shutdown 在完整 teardown 后清除；下次启动只把遗留 marker 记为 unclean crash，clean stop 不计 crash；
- corrupt health JSON/shape 作为 typed `unavailable` 投影到 daemon/control/CLI status，原文件不删除、不覆写、不伪造 healthy；
- `byok-agent doctor` 默认只读，汇总 config protocol、bounded runtime detection、authenticated control reachability、health、workspace accessibility 与 bounded quarantine inventory；health 的 daemon loader 与 doctor 共用 closed、pathname-bound、1 MiB bounded read authority，超限只报 unavailable、不得冒充 confirmed corruption；POSIX additionally uses no-follow/non-blocking flags，Windows 则在读取任何 byte 前以 pre-open `lstat` 和 post-open handle/path identity binding 拒绝 static/raced reparse point；SQLite `quick_check` 只对复制到 OS temp 的 bounded DB/WAL/SHM snapshot 执行，绝不直接打开 store 内数据库，因此 report-only 不会创建 `-wal`/`-shm` sidecar；snapshot 期间源 identity/size/mtime/ctime 漂移则诚实报告 unavailable；`--json` 只改变渲染，不改变 authority；
- malformed/corrupt health state 在 ordinary status/doctor 下保持 byte-identical；read/open/permission/oversize/race failure 单独投影为 `unavailable`，不得冒充 confirmed corruption；configured `storeDir` 在 daemon/CLI/diagnostics 入口一次性解析为 absolute path，后续 cwd-pinned publication 不得重新解释相对路径；pair/start/auth renewal/unpair cleanup 到完整 writer teardown 受同一 cross-process store mutation lease 约束，process-local lifecycle queue 串行 pair/start/stop/control shutdown/unpair，pair/renewal 另由同一 credential mutation queue 串行；journal 的 DB open、PRAGMA、schema、corruption quarantine 与 pressure engine 必须在 `start()` 成功取得 lease 后才构造，owned journal/maintenance 完整停止并 close 后才能释放 lease；failed start、并发 stop 或 late writer barrier 未闭合时继续 fail-closed 持有；`device.json` 的读/移除使用 bounded pathname-bound handle 与同 inode hard-link guard；owner/reclaim 只接受 bounded pathname-bound v2 record 中完整的 PID、process-start identity 与 kernel-owned loopback liveness port，不接受 bare PID/missing-token compatibility authority，并可在 grace 后回收 malformed stale reclaim；self start identity 只由 Node process lifetime 计算，不依赖 `ps`/PowerShell，foreign PID 是否仍是 owner 由 PID-liveness 与该 lease 独占 listener 共同裁定，因此 PID reuse 不会永久阻塞 recovery；ordinary quarantine inventory 先 pin real directory inode，再以最多 200 entries / 128 MiB cumulative reads 的 hard bounds 验证 pathname-bound manifest 与 evidence，health evidence 必须重算匹配 size/SHA-256，journal evidence 必须与 manifest 内同目录 files binding 匹配，invalid/unbound/symlink state 报 `unavailable`；只有 operator 明确给出 `doctor --fix --yes`、成功取得同一 lease，且由 pathname-bound handle 重新确认 bounded JSON/shape corruption 时才可搬进 quarantine；fix 以 cwd-pinned checked quarantine directory inode 同步复核 source 的 inode/size/mtime/ctime、复制 bounded bytes 到独立 evidence inode、按该 copy 计算 digest、exclusive 发布 source path/reason/size/digest manifest，最后才移除未漂移的 source name；pre-unlink failure 回滚 publication，crash 最坏保留 source 与 valid evidence duplicate，不创建伪造 healthy replacement；
- stale owner/reclaim 的 check-remove-publish 另受 canonical-realpath-derived kernel-exclusive loopback mutex 串行，symlink/junction alias 必须落到同一 mutex，消除两个 reclaimer 互删 marker/owner 的 TOCTOU；listener 以 canonical hash 自证 identity，同 store hash 立即拒绝，不同且格式有效的 BYOK store identity 才可进入下一个 deterministic candidate；无 identity 且持续不响应的 listener（可能是 event-loop starvation 下的同 store holder）保持 fail-closed，只有明确关闭/reset 的 foreign listener 可跳过。因此未知的本机 listener collision 可能拒绝本次启动但绝不放进第二 writer；20,000-port deterministic window 与 32 candidates 只降低 availability collision，不把安全判定交给概率。owner record 仍使用独立 random liveness listener裁定 PID reuse。`device.json`、`control.token` 与 audit tail 都在任何 byte 读取前后完成 bounded pathname/handle identity binding；`control.token` 超限、FIFO、symlink 或 race 统一投影为 offline/unavailable，不得阻塞 doctor/support-bundle。POSIX evidence/manifest link 后先 fsync quarantine directory，才 unlink source 并 fsync source parent；Windows 保留 file fsync + ordered link/unlink，因为 Node/libuv 没有 directory flush surface；
- corrupt journal 继续由既有 `JournalCorruptError` 路径 quarantine；doctor 只做 read-only detection，不提供 rebuild、plain-file fallback 或自动清理；
- `byok-agent support-bundle --output <new-path>` 以 exclusive atomic publish 写 bounded JSON，POSIX 为 0600；Windows 先对同 filesystem 的空 private directory 施加 restrictive inherited DACL，敏感 bytes 只在该目录内产生，再对 inode 复核 DACL并 hard-link 到目标名；已存在路径拒绝覆盖；它复用同一 typed collector，不另造诊断真相；
- security-sensitive 的修复不静默降级；
- 进程重启仍归 OS supervisor，daemon 不再造第二层 supervisor（§10）。

#### 14.3.4 并发控制一览

| 场景 | 机制 |
| --- | --- |
| board claim | SQL CAS，失败返回 holder snapshot |
| board status | `expectedStatus` CAS |
| memory / profile | `expectedRev` CAS |
| terminal | 第一份 immutable hash 胜出 |
| request replay | `(tenant, device, requestId)` receipt |
| inbound envelope | `(tenant, device, envelopeId)` unique |
| 本机 workspace | one-writer lease |
| lifecycle 命令 | mutation lock |
| key rotation | epoch CAS |

### 14.4 必须保持的不变量

1. protocol freeze 按 [protocol.md "Freeze rule"](../protocol.md#freeze-rule) 的三条路执行，由 `compat.test.ts` 对已发布 decoder 机检；`golden/v3.envelopes.ndjson` 与 `golden/v3.http.ndjson` 只追加，已发布前缀由 `golden/v3.releases.json` 钉住；v2 corpus 只读，只作负向 oracle。breaking shape 必须升 major（ADR-037 的 v1 → v2、K7 的 v2 → v3 都是例子）。
2. `keys` 与 dispatch/platform dependency graph 保持所规定的零边。
3. unknown observability 可忽略；unknown control/security fail-closed。
4. device/server/task ownership 每次 crossing 都验证，不靠调用者自律。
5. mailbox read 不等于 ack；local durable append 后才推进 cursor。（已实现 S3b）
6. terminal truth immutable；TTL hint 不能覆盖 truth。
7. memory conflict 不由 cloud 语义 merge。
8. board claim/status 使用 CAS；不做 silent last-write-wins。
9. workspace state 不驱动 protocol task transition。
10. runtime adapter 拒绝它无法执行的 offer 字段，不丢弃也不近似；offer 不再携带 permission policy（ADR-037）。
11. 每个 daemon 的 mailbox ack authority 都是本机 SQLite journal（或同等 contract），不能退回未证明 durable 的普通文件，也没有不带 journal 的模式。（S3b 实现；#924 起对每个 daemon 生效，不降级）
12. `committedBytes + reservedBytes` 不得超过有效 entitlement；所有直接上传先做 reservation。
13. quota 满只拒绝新的 durable write，不自动删除用户 durable truth。
14. R2 删除必须经过 Postgres tombstone / grace / reconcile，不能先删 bytes 再猜引用。

第 12–14 条仍是**目标设计**不变量：它们约束的是 §12.7 尚未落地的 hosted storage 面（Postgres + R2），不是当前 embedded runtime 的既有承诺。第 5 与第 11 条已随 S3b 从目标设计转为已实现，由 crash/压力矩阵与构造期 typed error 执行。

## 15. 可观测性与审计（目标设计）

当前 observer 只做本机 task/connection/runtime 投影（§4.3），下面是平台面成型后的目标形状。

### 15.1 三种数据，边界不可混

| 类型 | 目的 | 允许内容 |
| --- | --- | --- |
| operational metrics | 容量与健康 | counts、latency、queue depth、reconnect、drop |
| structured audit | 安全与操作事实 | actor、tenant、device、operation、resource、result、hash |
| debug trace | 本机诊断 | bounded events；默认不含 prompt、tool body 或 secret |

三者的保留期、访问权限与脱敏要求都不同，合并成一条日志流会让最宽松的那条策略拉平其余两条。

### 15.2 必备指标

- connected devices
- mailbox oldest age / depth
- poll latency / batch size
- cursor lag
- redelivery count
- dedup hits
- task admission decline reasons
- task terminal outcomes
- approval wait time
- runtime spawn / exit
- outbox drain duration
- 本机 journal fsync latency
- 本机 store bytes、free bytes、SQLite WAL bytes、compaction/GC duration
- tenant storage 的 committed / reserved / limit bytes
- storage reservation 的 success / expiry / quota rejection
- R2 orphan、`delete_pending` 与 reconcile drift 计数
- truth conflict rate
- board CAS conflict rate
- presence/activity writes 与 dropped
- provider key resolve errors
- quarantine events
- updater verification outcome（宿主产品侧）

### 15.3 隐私约束

- 不记录 provider secret；
- 不记录 bearer 或 control token；
- 默认不记录完整 prompt / tool input / output；
- path 默认脱敏；
- object 与 payload 只记录 hash、size、content type；
- tenant 维度的 metrics 避免高基数、形似 secret 的 label；
- support bundle 生成前先做逐字段 closed allowlist projection，并在 artifact 内列出 omitted/transformed class：server host/path/query、local paths、control/provider credential、task/prompt/tool/approval body、runtime version/raw identifiers 与 raw audit/quarantine contents 不进入 bundle；product/device/runtime/quarantine filename 只留 SHA-256，audit kind 必须属于 `DaemonEvent` closed set 后才保留 bounded kind/timestamp。

这组约束与 §9 审计控制表的“只记录 task id、event type、tool/runtime name、counts/sizes”是同一条线：审计要能证明发生过什么，但不以保存 tool input/output 原文为代价。

## 16. 事实来源与验证面

主要 authoritative surfaces：

| 主题 | 来源 |
| --- | --- |
| product truth（当前有限范围） | `docs/spec.md` |
| wire/state/auth/transport | `packages/protocol/src/*`、`docs/protocol.md` |
| current runtime behavior | `packages/server/src/*`、`packages/client/src/*`、tests |
| security posture | `docs/security.md`、`docs/security-review-m5-pilot-entry.md` |
| key plane | `packages/keys/src/index.ts`、registry/stores/transports/tests |
| target platform | `ARCHITECTURE-PROPOSAL-byok-platform.md`（#390 后不再跟踪） |
| RAFT reference | `docs/researches/raft-architecture-reference.md`（#390 后不再跟踪） |
| delivery proof | `.github/workflows/ci.yml`、`templates/*` smoke scripts |

文档验证要求：抽取并渲染每个 Mermaid fence；随后运行仓库必需检查：

```bash
bun run build
bun run typecheck
bun run test
repo-harness run check-task-workflow --strict
```

### 16.1 Tenant isolation 入口闸 I1-I9（目标设计）

hosted cloud 骨架（P1）合入前，下列九条全绿才算隔离真正落地；其中 I2/I5/I8/I9 随 T0 先行。这份清单与 `docs/researches/tenant-isolation-decision.md:235-243`（#390 后不再跟踪）逐条对应，不作改写：

| # | 测试 | 断言 | 落点 |
| --- | --- | --- | --- |
| I1 | 路由分类闭合 + 已覆盖资源的跨租户矩阵 | route registry 双向闭合，存在未分类或只登记未挂载的路由即失败；现有 route-level cross-tenant matrix 实打 mailbox、inbound messages 与 blob URL，tenant B 只能命中自己的 keyspace。board/records/presence/activity 仍由 tenant facade、handler/store tests 与 conformance 覆盖，尚未全部并入同一 route-level matrix，不得称“每种资源穷举” | `@byok-sdk/cloud` route-inventory + isolation tests；**部分落地**，route-level 全资源矩阵仍是后续测试扩展面 |
| I2 | pairing 跨租户 | A 的 code 兑换 → 设备落 A 且仅 A；code 二次兑换 401；过期 401；无 claims 无法 mint（类型层拒 + runtime zod 拒） | `@byok-sdk/server` pairing 测试 |
| I3 | proof 租户不符 | 合法签名 + `claims.tenantId = B`（设备属 A）→ 401；签后篡改 tenantId → 签名败；requestId 重放 → 幂等原结果或 409；skew > 60s → 拒 | core/cloud proof 测试 |
| I4 | store conformance 跨租户不变式 | 每个 store port 方法：T1 写入、以 T2 读 → empty/undefined；port 不存在可变更 `tenant_id` 的方法；InMemory 与 SQL 后端跑同一份套件 | store conformance suite |
| I5 | bearer 交叉验证 | token `claims.tenantId` 与 registry 行不符 → 401；registry 为权威 | `@byok-sdk/server` auth 测试 |
| I6 | `board_seq` 隔离 | 并发双租户写入下，A 的 SSE/轮询流永不出现 B 的行；per-tenant 序列互不推进 | cloud board 测试（P3 并入矩阵） |
| I7 | 铸造点受控 | `@byok-sdk/core` 只允许 `tenant.ts` 铸造；`@byok-sdk/cloud-dataplane` 只允许 row→record 的 `stores/` 边界铸造；cloud 的 pre-tenant device lookup 是显式 auth 例外。各包用自己的 source scan/type tests 守住边界 | package-local guards（不是单一 repo-wide scanner） |
| I8 | golden 零漂 | `git diff --exit-code packages/protocol/src/__tests__/golden/` 加 compat 与 freeze-guard 全绿——机检证明 pairing 绑定未碰 DTO | 既有机检 |
| I9 | `productId` 等值 | `conn.hello.productId` 与 device 行不符 → 拒连 | `@byok-sdk/server` hub 测试 |

### 16.2 平台线附加验证面（目标设计）

涉及 SQL 时追加 `bun run check:deploy-sql`；涉及协议时追加 `git diff --exit-code packages/protocol/src/__tests__/golden/`。涉及本架构文档时另需检查：canonical 文档唯一、无 dangling file reference、状态标记（已实现/目标设计/RAFT 参考）前后一致。

---

## 附录 A：ADR 帐本（目标设计）

下表是平台线已作出的架构裁定。状态列的 `Accepted` 指裁定已定，不指实现已落地——落地进度看 §11 缺口帐本与 §12.8 路线；`Deferred` 的触发条件写在同一行，没有触发条件的不列为 Deferred。表中不出现阶段编号，避免与 §12.8 的 P0-P5 锚点产生第二套语义。

| ADR | 决定 | 状态 |
| --- | --- | --- |
| ADR-001 | 双产品面、双安全模型（dispatch plane 与 key plane） | Accepted |
| ADR-002 | protocol v1 冻结，新能力一律走 wire 外的 HTTP 面 | Superseded by ADR-034（v1 本身仍冻结；wire v2 实际经 ADR-037 落地） |
| ADR-003 | `@byok-sdk/core` 保持 protocol-free 且 Node-free | Accepted |
| ADR-004 | `@byok-sdk/server` 留作 self-hosted，不演化为 hosted Hub | Superseded by ADR-032 |
| ADR-005 | mailbox ack 之前必须先完成本机 durable append | Accepted |
| ADR-006 | board / wire / presence 分词并分权威 | Accepted |
| ADR-007 | tenant-first 结构性隔离（§12.6.2 六层） | Accepted |
| ADR-008 | terminal immutable；memory/profile 用 revision CAS | Accepted |
| ADR-009 | cloud 不做语义推导（摘要、合并、相关性排序） | Accepted |
| ADR-010 | 能力用 `/capabilities` 声明，不做 status code 嗅探 | Accepted |
| ADR-011 | runtime policy 必须精确表达，否则 fail-closed | Superseded by ADR-037（offer 不再携带 permission policy） |
| ADR-012 | key plane 与 dispatch/platform 之间保持零依赖边 | Accepted |
| ADR-013 | credential proxy | Deferred，仅在出现 managed agent credential 需求时触发（§9.1） |
| ADR-014 | updater 与 supervisor 归宿主产品所有 | Accepted |
| ADR-015 | runtime permission bypass / yolo flag | Superseded by ADR-037（2026-10-07：全部 runtime 以 YOLO 运行，用户 agent 自身 guardrail 生效） |
| ADR-016 | memory delta chain | Deferred，snapshot > 1 MiB 或 CAS 冲突率偏高时触发 |
| ADR-017 | `TaskStore` 改 async | Deferred，self-hosted 需要远端 async SQL 时触发 |
| ADR-018 | live / cold migration | Deferred，出现跨设备 workspace 迁移需求时触发 |
| ADR-019 | hosted production 的本机 journal 以 SQLite 为 canonical；大对象留文件系统 | Accepted |
| ADR-020 | 主生产云端 storage composition 为 Postgres + R2；D1 降为可选 adapter | Accepted；部署目标见 ADR-038 决策 3（VPS 为优化与主测试目标，Workers 的 Hyperdrive + R2 继续支持）；D1 adapter 当前未实现 |
| ADR-021 | 套餐与计费归宿主所有；SDK 只执行版本化数值 entitlement、reservation 与 usage | Accepted；ADR-038 决策 1、2 补充：不计量执行，超出 entitlement 的存储是收费单位 |
| ADR-022 | quota 满不自动删除 durable user truth；先拒绝新写，并保留删除/导出/扩容路径 | Accepted |
| ADR-023 | `workspaceHint` 维持 reserved，接线需另立 ADR 与明确 resolver 设计 | Accepted；字段随 `task.offer` 在 wire v4（#925）删除 |
| ADR-024 | R2 object 的 canonical SHA-256 以通过认证的 daemon 声明为权威；cloud `HEAD` 只观测存在性与 size/type | Accepted |
| ADR-025 | Device、Agent、placement 与 runtime session 分权；fleet 不得复用 runtime/task identity | Accepted；仅由明确 multi-Agent 产品 slice 触发实现 |
| ADR-026 | 领域词汇冻结为 Tenant / Computer / Installation / Agent / Session / Run / Attempt / Workspace / ResultContext；`deviceId` 语义即 Installation，Computer 留宿主侧 | Accepted（详见 `../adr/ADR-0026-domain-model-and-authority.md`） |
| ADR-027 | 一事实一权威矩阵（SaaS 与 Local Agent 两列），ambient device selection 标 legacy | Accepted（详见 `../adr/ADR-0026-domain-model-and-authority.md`） |
| ADR-028 | native session locator 永不上云；`sessionId` 由 SDK 铸造；云端 Session 不存运行时中间态 | Accepted（详见 `../adr/ADR-0026-domain-model-and-authority.md`）；fresh/resume 合并由 wire v4（#925）落地为 `task.offer` 的 `session.mode: fresh\|resume`（原文写 `create`） |
| ADR-029 | Attempt 由 store 原子铸造 `{attemptId, leaseEpoch}`；每次权威副作用校验当前 Attempt，旧 epoch 只进 audit | Accepted（详见 `../adr/ADR-0026-domain-model-and-authority.md`） |
| ADR-030 | capability 收敛为一个 FeatureRegistry + Deployment / Installation / Runtime 三个独立 authority，准入取交集 | Accepted（详见 `../adr/ADR-0026-domain-model-and-authority.md`） |
| ADR-031 | AgentHome / SessionState / Workspace 三分；mutable Workspace 单写者、同 Session Run 串行；backend 只有 plain-directory 与 git-worktree | Accepted（详见 `../adr/ADR-0026-domain-model-and-authority.md`）；ADR-037 保留 Agent-home 单写者 lease，cwd = 用户指定 workspace 或 Agent home；v2 `workspaceRef` 未实现（protocol 无此字段） |
| ADR-032 | `@byok-sdk/server` 折叠为 cloud domain kernel 的 embedded façade，删除独立协调状态机与旧 transport | Accepted，Supersedes ADR-004（详见 `../adr/ADR-0026-domain-model-and-authority.md`） |
| ADR-033 | `local-first-v1` 为默认数据 policy profile，contentful 进 `shared-observability-v1`；结果事务权威是 `SessionResultCommitter` | Accepted（详见 `../adr/ADR-0026-domain-model-and-authority.md`） |
| ADR-034 | legacy `task.offer*` / `strictAgentOnly` / 旧 gitWorkspace authority / ambient 选设备在一次 v2 cutover 中删除，无双读双写 | Accepted，Supersedes ADR-002（详见 `../adr/ADR-0026-domain-model-and-authority.md`）；legacy offer、`strictAgentOnly`、gitWorkspace authority 的删除与 fresh/resume 两种 offer 的合并由 wire v4（#925）执行 |
| ADR-035 | 保留 `@byok-sdk/server` 的 self-hosted Node/Hono deployment boundary；无独立能力的 `byok-sdk` umbrella 在另行批准的 breaking cutover 中退出，public artifacts 由 10 降为 9 | Accepted；implemented in 0.21.0（umbrella 删除，同 release `@byok-sdk/testkit` 转 private，public artifacts 实际由 11 降为 9；详见 `../adr/ADR-0035-public-package-topology.md`） |
| ADR-036 | 云端 Generic Agent：Bot 模式每次唤醒 = 新执行（方案 A）；云端模型 key 只由平台持有、BYOK 永远只在本地（每请求 key / 信封加密托管作废）；云端不支持官方 CLI / Keychain / 本地文件 / stdio MCP；云端工具 / 作业调用基于 Durable Objects；byok-sdk 拥有云端 backend，Aiphabee 为首个消费方；Aiphabee chat Workflow 直接替换（无并行 / flag / shadow）；DO 同时承载工具与长作业且保持最简；云端只读数据工具与 skill 加载器 `replay:'safe'`（冻结清单），本地全 unsafe | Accepted（2026-10-03，decided by Aimpact）；`@byok-sdk/cloud-do` 自 0.24.0 起发布，其余切片的落地情况本表未核实；D7 对真相层的约束由 ADR-038 修订（详见 `../adr/ADR-0036-cloud-generic-agent.md`） |
| ADR-037 | 最小 guardrail：删除 `PermissionPolicy`（protocol v2）、MCP readonly/grants、strict MCP、env allowlist 与 key 剥离、egress sanitizer、trusted launch cwd、attestation 与 custody；session 在用户指定 workspace 中以 YOLO 运行，继承用户 agent 配置；SDK 只保留自有不变量 | Accepted（owner 2026-10-07）；implemented in slices 1–5（详见 `../adr/ADR-0037-minimal-guardrails.md`） |
| ADR-038 | BYOK Bot 平台——成本模型、部署目标、routine 时钟与 Bot 协作：不计量执行，超额存储是收费单位；真相层 VPS 优先、Workers 继续支持；cloud-do 只在 Cloudflare；routine 时钟在设备（K2 wake 队列），hosted 真相层不计时；Bot 的三种触发来源（用户输入、routine、其他 Bot）共用 Host 执行核心；Bot 协作由 Host 编排 fresh execution，Local TeamWorkspace 不作为 Bot 协作底座；SDK 重构 K5 `executions.submit`、K6 typed busy decline、K7 `submit_result` 结构化 outcome（wire v3） | 决策 1、2、3、5 Accepted（owner，2026-10-13）；4、6–13 Proposed，PR 合并即视为 owner 接受；实现未开始（详见 [`../adr/ADR-0038-bot-platform.md`](../adr/ADR-0038-bot-platform.md)，PRD [`2026-10-13_bot-platform-prd.md`](../researches/2026-10-13_bot-platform-prd.md)） |

帐本状态注记（2026-10-13 核对，基线 `b597b93e`）：

- wire v2 随 ADR-037 落地（`PROTOCOL_VERSION = 2`，`packages/protocol/src/version.ts`）；ADR-034 设想的那次 cutover 没有发生。2026-10-16 注：K7（#468）随后把 wire 升到 v3（`PROTOCOL_VERSION = 3`）。
- 2026-10-27 注：wire v4（#925，`PROTOCOL_VERSION = 4`）执行了 ADR-034 的 offer 删除项：`task.offer`、`task.offer_with_toolsets` 及其 sealed 类型从 protocol 删除，每个 offer 都绑定 Agent；`strict-agent-only` flag 删除，`DaemonConfig.strictAgentOnly` 抛 `DaemonConfigFieldRemovedError`；`ByokServer.dispatch` 只接受 `AgentResumeDispatchInput`。同一 cut 删除了 pre-M5 审批路径（`approvalId` 必填、`task.approval_resolved` 成为 baseline、server 不再推断隐式解决）。
- 同一 cut 执行了 ADR-034 的 Git workspace authority 一项：Git workspace 模式、`SessionWorkspaceStore` 与 `DaemonConfig.workspaceRoot` 删除，`gitWorkspace` 与 `workspaceRoot` 抛 `DaemonConfigFieldRemovedError`。
- 同一 cut 的第二阶段执行了 ADR-034 的「fresh/resume 两种 offer 的分裂」一项：v3 的四个 Agent offer 类型及其三个 sealed 类型合并成一个 `task.offer`，fresh/resume 由必填的 `session`（`SessionSelectionSchema`）表达，取值按 #925 owner 决定 O1 用 `fresh|resume`，不用 ADR-028 原文的 `create`；prepared 由 `preparation` 字段表达。其余 8 个 `*_sealed` 类型并回各自的明文类型，sealed 成为 payload 分支（offer 的判别字段是 `sealing`，其余是 `sealed`）。`EnvelopeSchema` 从 47 个分支收到 28 个。两个阶段一起在 0.31.0 发布，中间不发版。
- ADR-029/030/033 看不到对应实现：`FeatureRegistry`、`SessionResultCommitter`、`local-first-v1`、`leaseEpoch` 在 `packages/` 源码中没有命中。ADR-028 的 `session.mode` 由上一条落地。
- `Accepted` 不等于已实现。是否继续执行这些删除与实现，由 owner 决定。

- Completed workstream evidence: `tasks/workstreams/root/20260904-sdk-root.md`（#390 后不再跟踪）

- `tasks/workstreams/root/20260905-sdk-root.md`（#390 后不再跟踪）


## Local Codex team notification binding

`client/src/bin/commands/team-relay.ts` is the foreground operator entrypoint;
`bin/team-codex-relay.ts` owns Codex binding validation and native queue transport.
`bin/team-notification-relay.ts` owns shared process-local notification watermarks
and bounded attempts. It uses the existing authenticated
control client, not TaskRunner or cloud dispatch. `create-daemon.ts` exposes
`team_notifications.snapshot`; `LocalTeamWorkspace.notificationSnapshot` validates
the same member grant and returns metadata without writing delivered/ack state.
The durable path remains Team MCP → control socket → TeamWorkspace → fsync.
The notification path is snapshot → exact Codex endpoint/thread queue → native
Team MCP read/post/ack. The operator configures the same member grant in each
session; tmux has no delivery role. Existing public workspace exports gain the
additive snapshot method; native process/home lifecycle and other harness bindings
are outside this slice. Queue errors stop with unknown delivery and no retry;
restart watermarks are explicit operator input, not a second receipt authority.
Local TeamWorkspace is local-only operator coordination (`docs/spec.md` "Local
TeamWorkspace"); it is not a Bot collaboration path. Planned Bot collaboration is
Host-orchestrated fresh executions (ADR-038 decision 8).


The owned Pi lane enters through `bin/commands/team-pi-relay.ts` and
`bin/team-pi-session.ts`. The latter owns exact native session identity, GUI request
inventory, RPC deadlines and process disposal. `adapters/pi/team-interaction-extension.ts`
is first-loaded native input/provider admission authority, observing Pi 0.85.1
coalesced public UI spans and projecting revisions through setStatus RPC. The host
never infers per-ID expiry or changes TeamWorkspace receipts. `PiRpcClient` adds
an explicit hold policy; unattended callers retain native-dialog cancellation.
JSONL GUI controls are operator-owned, separate from model-controlled MCP tools.
Budget stops admission then drains Pi to agent_settled; no TaskRunner/cloud cutover.


### Recurring first-message observation

Cloud and embedded server discover the single existing agent_message_admission
row using authenticated tenant and frozen task/device/AgentRef. The required
TaskAttemptStore read is implemented by memory, PostgreSQL and SQLite; the
Cloud decoder validates frozen message binding and exact receipt once for both
control-plane compositions. Hosts can recover pending/held/refused without a
prior accepted body or a reliable observer notification. Received payload stays
untrusted; Host acceptance remains the sole transcript writer. This is a read
boundary over existing storage, with no wire/session/home ownership change.

## Official Pi preparation and identity (0.22.0 draft)

The daemon owns source/scope admission and the observed MCP tool surface. Its
lazy compiler entry calls official pi-ai streamSimple with real baseUrl, placeholder
key and a terminating capture fetch; no Session or local prompt renderer is created.
The Host supplies the complete systemPrompt. Envelope v4 binds the captured body D,
with P(D)=D and residual=[]. Wire and record v7 refuse older shapes.

The owned prepared host constructs the public AgentSession and one inline extension.
context_with_system injects request-local history; registerProvider routes streaming
through an at-most-once fetch with first-request byte equality. Both retry layers are
off. Subsequent tool rounds use their actual context; usage and overflow validation
precede message egress. Sentinel history never enters SessionManager or the artifact.

A single checked official provenance record supplies the native identity and the
release/registry guards. Tarball integrity, signed provenance and exact versions of
the direct pins replace fork markers. The installed closure is read, not hash-gated:
the indirect Pi packages take the newest release their upstream caret ranges admit.
ADR-037 removed launch attestation: Pi starts from the installed SDK package, or re-enters a single-file
product through `sdkHelperHost`. M5 provider C measurements remain a separate gate.
