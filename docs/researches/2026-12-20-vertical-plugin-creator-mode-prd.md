# BYOK SDK 垂直场景插件体系与 Creator Mode 产品需求文档 (PRD)

版本 v1.0.2　第二轮修订：分期、凭据、夹具与升级授权（基线 byok-sdk@a4ee89f、dev-ui@0.7.0、NSH@0.10.1）

**日期**：2026-12-20

**关联项目**：[aimpact-inc](https://github.com/aimpact-inc)（`byok-sdk` v0.56.0+、`nsh-design`、`gen-ui`、`fin-ui`、`nsh-dev-ui`、`officers`、`AiphaBee`）

第 8 节 v1.0 架构决议已批准。本次校正 Phase A 清单与目录契约，细化预演、撤权和验收条件。[清单提案](2026-12-20-plugin-manifest-loader-proposal.md)、[叶子目录提案](2026-12-20-dev-ui-leaf-catalog-proposal.md) 与 [Runner 提案](2026-12-20-plugin-script-runner-proposal.md) 以仓库文本为准，三端正式包尚待验证。v1.0.2 把 Phase A 拆为 A1、A2、A3：A2 交付不运行插件脚本的 Creator（http 工具集、Skill、A2UI 与夹具预演），插件脚本在 A3 按平台验收后开放。本版同时补充凭据位置、只读强制、派生 ID 预算、试点指标与升级授权规则，接口细节见清单提案的第二、三轮修订。本文与上述提案冲突时按提案修订。三份提案在 Google Docs 中分别题为 ADR-0092、ADR-0093 与 ADR-0094；评审期间不占用 ADR 编号，裁定后迁入 `docs/adr/` 时再分配。

本文件是 PRD v1.0.2 的唯一权威文本。Google Docs 中的同名文档只作参考，二者冲突时以本文为准，修订只在本仓库进行。

**与 #3161 的关系。** 本 PRD 与三份提案是 [#3161](https://github.com/aimpact-inc/byok-sdk/issues/3161) 延后目标的前期设计，不改变该路线图本季度的范围，也不在 [13 周计划](../sdk-refactor-13-weeks.zh-CN.md) 内排期，任何阶段开工前都须由 owner 在 #3161 的后续 issue 中排期。各阶段与 #3161 延后项的对应如下：
- A1、A2 只安装声明式内容（http 工具集、Skill、A2UI 视图、插槽绑定与定时任务），不运行插件代码。但运行期加载 A2UI 视图与插槽绑定，超出了 #3161 所说“配置重载限于 `reloadMcpToolsets` 与 Skills 快照”的范围。
- A3 运行插件脚本，正是延后的“运行期热加载任意第三方代码”。
- Phase C 的社区索引对应延后的“公开插件市场”。

## 1. 背景与产品目标

### 1.1 核心意图

BYOK SDK 正在从"多运行时任务派发与 Agent 执行底座"演进为"完整的 Agent 应用基础设施"（Phase 2 架构演进）。当前下游产品（跟随 `v0.56.0` 基线后，`AiphaBee` 在 `UPSTREAM.json` 中 `src/host/` 开头的产品差异路径已收敛至 6 处含测试，且桌面参考应用已在 `examples/desktop-bot-app/extensions/host.ts` 通过 `DesktopHostExtensions` 抽离了行情与 `fin-ui` 扩展，详见 [ADR-0088](../adr/ADR-0088-sdk-capability-extensions.md) 与 [二期演进方案](../researches/2026-12-19-host-evolution.md)）接入行业连接器、金融 Skill 与专属界面仍需侵入或复制宿主装配层代码；终端垂直行业用户（投研分析师、财务审计、法务、研发运维）也缺乏低门槛的自扩展机制。

本 PRD 旨在对标并超越 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/en/reference/) 的插件架构与 [Creator Mode](https://deepseek-harness.github.io/deepseek-harness/en/develop/practice/dynamic-cordis)，为 BYOK SDK 建立一套**标准化的垂直场景插件接口与对话式插件创造模式（BYOK Creator Mode）**：

- **标准开放契约**：提供统一的插件包目录规范、能力清单（Manifest）与宿主通信协议，使内部团队与下游第三方开发者能用同一套标准构建垂直行业插件（涵盖工具、领域知识 SOP、定时工作流与持久化写操作）。
- **原生融入 NSH UI/UX**：依托宿主基于 Native Shell（NSH）构建的跨平台界面底座以及官方预置组件包矩阵（`nsh-design`、[gen-ui](https://docs.rs/gen-ui-core/latest/gen_ui_core/)、[fin-ui](https://docs.rs/fin-ui/latest/fin_ui/)、`nsh-dev-ui` 及 `excelrs-nsh` / `wordrs-nsh` / `pdfrs-nsh`），让垂直插件无需自建独立前端工程即可无缝嵌入宿主的侧边栏、会话头、输入框、消息流卡片与右侧分栏工作区。
- **Creator Mode 声明式首发与双轨渐进闭环**：首期（Phase A）即交付终端用户可用的对话式 Creator Mode——通过自然语言描述场景，Agent 自动自省宿主插槽、Host Schema 与预置组件目录，生成声明式清单、Skill、受管逻辑运行时 MCP 脚本与 A2UI 视图，完成静态校验与当前会话隔离预演、可改可撤（A2 先交付不运行插件脚本的版本，连接 http 工具集并用夹具预演；受管脚本在 A3 按平台验收后开放）；二期（Phase B）再按真实业务证据解锁自定义 TSX 经 [nsh_bundler](https://docs.rs/nsh-bundler) 编译、无头 `nsh test` 冒烟验收与签名 `.nshpkg` 子视图挂载。

### 1.2 核心设计原则

- **固定安全与账本内核，插件化业务外延**：线协议（`protocol`）、设备身份验签、`HostLedger` 增量账本（R1）、外部写操作持久化恢复状态机（R6）以及逻辑 `toolsetId` 安全边界保持为不可被插件篡改的固定内核。
- **预置厚底座 + 轻量动态插件**：重型计算与高频渲染组件（`nsh/base`、`nsh-design`、`gen-ui`、`fin-ui`、`*-nsh` 办公编辑器）作为原生 Rust `nshm` 随宿主预编译分发；动态插件仅承载声明式 A2UI JSON 或轻量 TSX 字节码（`.nshpkg`）与独立 MCP 工具子进程。
- **跨运行时中立**：Creator Mode 与插件消费层不绑定单一模型或单一 Agent CLI，兼容 `Pi`、`Claude Code`、`Codex`、`Antigravity (agy)` 与 `DeepSeek Harness (dsh)` 等全部已接入运行时。
- **严守 ADR-0088 D5 双宿主边界**：Personal Host（用户本地桌面 / 自管 VPS）与 SaaS Host（多租户云端）共享插件逻辑契约与视图投影协议，但各自独立持有凭证、账本与执行权限。Phase A 中 SaaS Host 只接入 http 工具集与 A2UI 视图，不运行插件脚本；stdio 工具集只在 Personal Host 桌面端运行。

### 1.3 非目标（Non-Goals）

- **不把底层内核改成全动态插件树**：不模仿 Cordis 允许插件动态替换 `HostLedger`、认证链路或底层任务状态机。
- **不允许动态 `.nshpkg` 注入原生二进制代码**：遵循 [NSH nshpkg 规范](https://nsh.dev/docs/nshpkg)，动态插件包严禁携带动态库（`.dylib` / `.dll` / `.so`）或未随宿主编译的 Rust 代码。
- **不在 YAML 配置中支持动态脚本求值**：拒绝引入类似 Cordis `!!js` 的配置层动态表达式，所有配置清单必须是可静态做 Schema 校验的纯 JSON/YAML。

## 2. DeepSeek Harness 对标分析与架构取舍

### 2.1 DeepSeek Harness (DSH) 值得吸收的四项机制

- **Bundle（分发层）与 Profile（运行实例）分离**：插件发布为自包含 Bundle，用户运行态为有序叠加的 Profile，支持版本范围门禁（`engines`）与按层覆盖。
- **三角色能力接缝（Capability Seam）**：将可替换能力拆分为抽象契约定义（Definition）、执行提供方（Provider）与模型侧消费方（Consumer），解耦底层环境与上层工具。
- **语义化 UI Slot 定址模型**：参考 [DSH Web Client Slots](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/slots)，按作用域（`root` / `session`）与基数（`single` / `list` / `keyed`）划分工作台挂载点，且强制 UI 组件不直接持有后端服务上下文，仅接收纯数据 Props 与受控回调。
- **Creator Mode"自省 → 生成 → 热挂载"闭环**：通过内置插件开发 Skill + 只读运行时自省工具（`cordis_inspect` / `runtimeSlots`）+ 受控插件管理器（`plugin_manager`），消除大模型盲写代码的 API 幻觉。

### 2.2 DSH 的工程痛点与 BYOK + NSH 的破局方案

| 对比维度 | DeepSeek Harness (Cordis + Web React) | BYOK SDK + NSH 架构方案 |
|---|---|---|
| **前端插件构建与稳定性** | 插件需自行打包浏览器 React `client.js`；社区实测存在缺 `process` 白屏、平台单例重复打包、HMR `style` 标签泄漏等构建故障，LLM 手写几百行裸前端耗时长且返工率高。 | **双轨原生渲染**：80% 卡片/表单直接走 Rust `gen-ui`（A2UI v1.0）零编译渲染；20% 自定义面板由内置 [nsh_bundler](https://docs.rs/nsh-bundler)（纯 Rust rolldown + Oxc，零 Node 打包依赖）毫秒级编译为 `.nshpkg`。 |
| **UI 自动化验收能力** | 无内置无头 UI 测试环节，插件装入浏览器后需靠人工肉眼排错。 | 挂载前自动运行无头 `nsh test`，在后台模拟挂载、点击与渲染树断言，报错在 Agent 内部循环自修复。 |
| **运行时安全隔离** | Creator 生成的后端插件直接运行在宿主 Node 主进程内，无沙盒边界；修改直接写入共享 Profile。 | **后端工具跑独立受限 MCP 子进程**（Host 仅传逻辑 `toolsetId`，配合文件/出网域名门禁、零宿主凭据默认继承与进程资源回收）；前端 Phase A 走零新增权限的声明式 A2UI/叶子目录，Phase B 自定义 **`.nshpkg`** 跑独立视图级 QuickJS VM，受内存/CPU 时间片与 [NSH Capabilities](https://nsh.dev/docs/sandbox-and-capabilities) 双重硬门控；支持当前会话隔离热预演。 |
| **外部写操作可靠性** | `ctx.effect()` 仅能回滚内存监听器与注册表，无法处理外部 API 崩溃丢回执。 | 插件外部写操作直接声明接入 BYOK R6 **持久化外部操作恢复状态机**（`attemptMarker` + `readback` 回读对齐）。 |

## 3. 整体系统架构

BYOK 垂直插件体系横跨三个严格解耦的平面，并贯彻「第三方插件仅声明需求，最终绑定、效果分类与授权由 Host 裁决」的安全不变量（依据 [ADR-0081](../adr/ADR-0081-connected-user-toolsets.md#registry-and-execution) 与 [ADR-0088 D6](../adr/ADR-0088-sdk-capability-extensions.md#d6-声明授权和执行分开)）：

- **Host 控制面（Personal Host / SaaS Host）**：
  - 通过独立的 **Manifest Loader + Schema + Policy** 解析与校验 `byok.plugin.json`：负责全局命名空间、字段白名单、相对路径越界、依赖拓扑（硬依赖缺失 Fail-Closed，软依赖局部优雅降级）及跨插件冲突校验；绝不向第三方插件直接开放 `allowWithoutAsking` 或 `decision: 'allow'` 等受信任产品级免审策略；
  - **Skill 注册与快照校验**：统一通过 `DaemonConfig.skills` 注册插件 Skill、通过 `requiredSkills` 按任务选择 Skill，复用现有内容快照与哈希校验机制（`agentSkillPaths` 已于 v0.49.0 移除，参见 [SDK 当前规格](../spec.md#host-extension-seams-without-a-plugin-api-1846)），并将摘要目录按作用域注入 R7 ContextPack（仅注 `name` + `description`，正文按需加载）；
  - 托管插件所需的凭证元数据（Secret Store 引用句柄）、Routine 定时触发器、R6 外部写入恢复契约，并通过 Host 侧状态折叠与视图投影（`examples/desktop-bot-app/src/host/conversation/view.ts`、`src/host/threads/project.ts`、`@aimpact-inc/gen-ui-host`）经由 NDJSON Bridge（`examples/desktop-bot-app/src/bridge/bridge-contract.json`，`schemaVersion: 3`、`bridgeVersion: 35`）同步至 `nsh-app/src/store.ts`。
- **Daemon 执行面（本地设备 / 自管 VPS 节点）**：
  - 依据 Host 授权将逻辑 `toolsetId` 与逻辑运行时（如默认内置 `byok-node` Runner、按需探测启用的 Python `uv` 或 Remote MCP）装配为受管 MCP 执行实例，统一接入既有 **MCP Hub 与 ServerPool**（R4）；对不可信插件脚本强制执行文件访问限制、出网域名白名单、默认零宿主环境变量/凭据继承、禁止未批准子进程及原生扩展、资源配额与取消回收；
  - 将激活插件的能力投影到目标编码运行时（对 Pi 走内建受控会话；对 Claude / Codex 走会话级 MCP 网关与受管 Skill 快照；对 DSH 运行时自动生成 `--patch` YAML 覆盖层）；
  - 在 Phase B 动态 UI 扩展中，为本地 Creator 会话提供受沙盒约束的 `nsh check`、`nsh_bundler`、`nsh test` 与本机 `.nshpkg` 构建签名工具链。
- **NSH 表现面（Desktop / Mobile / Web 统一外壳）**：
  - 维护 7 类标准 UI Slot 注册表；
  - **Tier 1（Phase A 首发）**：声明式视图通过 `gen-ui`（A2UI v1.0）+ `GenUiDomainUiPlugin` 叶子目录分发器直接调用 `nsh-design`、`fin-ui`、`dev-ui` 及 `*-nsh` 编辑器；
  - **Tier 2（Phase B 按证据解锁）**：动态 TSX 插件视图通过嵌入式沙盒 `AppView`（`inline_root: true`）挂载经过验签的 `.nshpkg`，经 `HostChannel` 与宿主进行受控 JSON 消息通信。

## 4. 标准垂直插件包契约（ByokVerticalPlugin）

无论是用户在 Creator Mode 对话生成的插件，还是通过 `.byokpkg` 源码归档包分发的第三方插件，均采用完全同构的目录标准：

```text
cn-equity-research/
├── byok.plugin.json        # 插件主清单（静态 JSON Schema + Policy 强校验，无动态脚本）
├── skills/                 # 垂直领域知识与 SOP（经 DaemonConfig.skills 注册并做哈希快照）
│   └── statement-audit/
│       └── SKILL.md        # 标准便携 Agent Skill，只含纯文本
├── tools/                  # 可选，A3 起开放：受管 MCP 服务（默认宿主内置 byok-node 执行 .mjs，可选 Python uv 等）
│   └── server.mjs
├── fixtures/               # 预演夹具（格式见下文）
│   ├── tools/equity-data/compute_dcf_valuation.json
│   └── network/equity-data.json
└── ui/                     # 前端融合层（Phase A 首发轨 A；Phase B 按证据解锁轨 B）
    ├── surfaces.a2ui.json  # 轨 A（Phase A 零编译首发）：基于 gen-ui A2UI v1.0 与预置叶子目录的声明式视图
    └── panel/              # 轨 B（Phase B 动态 TSX 扩展）：NSH TSX 面板源码，由接收端/本机编译为 .nshpkg
        ├── nsh.json
        ├── Panel.tsx
        └── Panel.test.tsx  # 供无头 nsh test 自动验收的冒烟用例
```

`fixtures/` 存放预演夹具，分两种格式：`fixtures/tools/<toolset>/<tool>.json` 是该工具的若干组输入与结果，会话预演按输入匹配回放，不启动插件脚本，A2 即可使用；`fixtures/network/<toolset>.json` 记录可信代理的请求与响应，只在 A3 由 Runner 离线回放。夹具只放合成或脱敏数据，不得含密钥，Stage 3 校验其格式、引用的工具，以及工具级夹具的输入是否符合清单中该操作的 inputSchema。`skills/` 只允许纯文本文件，需要计算的步骤写成工具集操作。

清单使用逻辑运行时与相对路径。Host 根据本机能力和用户授权组装启动参数。每个操作同时声明工具的描述与 inputSchema，预演和运行都以清单中的定义为准，Host 不启动脚本也能把工具提供给模型。下例为 official-index 插件，遵循[清单提案](2026-12-20-plugin-manifest-loader-proposal.md)附录，展示同任务估值证据、可选 Excel 页签、按任务选择的 Skill 和需要确认的研究笔记发布。估值卡片使用 fin-ui 快照组件，经官方审核写入快照绑定后才生效；Creator 在本机生成的插件改用 dev-ui 的 MetricCards 等组件展示同类结果，并标注“来源：插件”。研究笔记服务地址仅为示意。运行前仍须提供对应文件、账号和工具。

### 4.1 Phase A　财报核验与估值工作台清单

```json
{
  "schemaVersion": "1.0",
  "id": "com.aimpact.ext.cn-equity-research",
  "name": "A股财报核验与估值工作台",
  "version": "0.1.0",
  "engines": {
    "byok": ">=0.57.0 <1.0.0",
    "nshRuntime": ">=0.10.1"
  },
  "requires": [
    "secretStore",
    "mcpHub",
    "runtime.byokNode",
    "skillSelection",
    "routines",
    "genUi"
  ],
  "optionalRequires": [
    "officeEditors.excel"
  ],
  "secrets": [
    {
      "key": "TUSHARE_TOKEN",
      "title": "财报与行情数据源 Token",
      "required": true
    }
  ],
  "toolsets": [
    {
      "id": "equity-data",
      "transport": "stdio",
      "runtime": "byok-node",
      "entry": "./tools/server.mjs",
      "permissions": {
        "network": {
          "hosts": [
            "api.tushare.pro"
          ]
        }
      },
      "credentials": [
        {
          "secret": "TUSHARE_TOKEN",
          "host": "api.tushare.pro",
          "placement": { "in": "json-body", "pointer": "/token" }
        }
      ]
    },
    {
      "id": "research-notes",
      "transport": "http",
      "url": "https://notes.example.com/mcp",
      "auth": { "kind": "oauth-dcr" }
    }
  ],
  "skills": [
    {
      "id": "statement-audit",
      "path": "./skills/statement-audit/SKILL.md"
    }
  ],
  "routines": [
    {
      "id": "daily-filing-scan",
      "schedule": {
        "minute": 0,
        "hour": 18,
        "daysOfWeek": ["mon", "tue", "wed", "thu", "fri"],
        "tz": "Asia/Shanghai"
      },
      "prompt": "扫描自选池今日新披露财报并生成三表勾稽摘要",
      "title": "工作日财报扫描",
      "requiredSkills": [
        "statement-audit"
      ]
    }
  ],
  "ui": {
    "activationWizard": true,
    "slots": [
      {
        "id": "dcf-card",
        "slot": "chat.toolview",
        "mode": "a2ui",
        "whenOperation": "compute-dcf",
        "catalogId": "aimpact-inc/fin-ui/finance/v1",
        "component": "ValuationSensitivity",
        "propsPointer": "/widgetSpec"
      },
      {
        "slot": "workspace.panel",
        "whenArtifactMime": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "mode": "builtin",
        "widget": "officers/excelrs-nsh",
        "id": "excel-viewer"
      }
    ]
  },
  "operations": [
    {
      "id": "compute-dcf",
      "toolset": "equity-data",
      "tool": "compute_dcf_valuation",
      "description": "用财报数据计算一只 A 股的 DCF 估值与折现率敏感性表",
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["tsCode"],
        "properties": {
          "tsCode": { "type": "string", "minLength": 9, "maxLength": 9, "description": "股票代码，如 600519.SH" },
          "years": { "type": "integer", "minimum": 3, "maximum": 10 },
          "discountRate": { "type": "number", "minimum": 0.01, "maximum": 0.3 }
        }
      },
      "effect": "read",
      "snapshotSource": true,
      "requests": [
        { "host": "api.tushare.pro", "methods": ["POST"], "pathPrefix": "/" }
      ]
    },
    {
      "id": "verify-note",
      "toolset": "research-notes",
      "tool": "verify_published_note",
      "description": "按 noteId 读取已发布的研究笔记，用于核对发布结果",
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["noteId"],
        "properties": {
          "noteId": { "type": "string", "minLength": 1, "maxLength": 64 }
        }
      },
      "effect": "read"
    },
    {
      "id": "publish-note",
      "toolset": "research-notes",
      "tool": "publish_research_note",
      "description": "发布一篇研究笔记；noteId 用作幂等键",
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["noteId", "title", "body"],
        "properties": {
          "noteId": { "type": "string", "minLength": 1, "maxLength": 64 },
          "title": { "type": "string", "minLength": 1, "maxLength": 128 },
          "body": { "type": "string", "minLength": 1, "maxLength": 20000 }
        }
      },
      "effect": "write",
      "confirmable": {
        "title": "发布研究笔记",
        "risk": "high",
        "recovery": "read-back",
        "idempotencyKeyField": "noteId",
        "readbackOperationId": "verify-note"
      }
    }
  ]
}
```

### 4.2 Phase B　独立的动态面板示例

以下最小清单单独打包。Phase A 导入时须返回 phase_b_dynamic_ui_disabled，不能静默删除面板后安装。两个样例分别纳入 Schema 校验、引用检查和 Phase 门禁测试。

```json
{
  "schemaVersion": "1.0",
  "id": "com.aimpact.ext.equity-panel",
  "name": "估值工作台扩展面板",
  "version": "0.1.0",
  "engines": {
    "byok": ">=0.57.0 <1.0.0",
    "nshRuntime": ">=0.10.1"
  },
  "requires": [
    "dynamicNshpkgUi"
  ],
  "ui": {
    "slots": [
      {
        "id": "equity-workbench",
        "slot": "workspace.panel",
        "title": "估值监控分栏",
        "mode": "nshpkg",
        "entry": "./ui/panel/Panel.tsx",
        "entryView": "Panel",
        "capabilities": {
          "host": [
            "byok.slot.readState",
            "byok.slot.dispatchIntent"
          ]
        }
      }
    ]
  }
}
```

## 5. NSH 前端融合架构与五层组件矩阵（已对齐源码）

### 5.1 五层预置组件矩阵与真实包名、版本及无状态核验

经核对 [aimpact-inc/nsh-dev-ui](https://github.com/aimpact-inc/nsh-dev-ui) 与 [aimpact-inc/byok-sdk](https://github.com/aimpact-inc/byok-sdk) 主分支源码：

- 桌面宿主通过 `examples/desktop-bot-app/scripts/nsh-pin.json` 锁定 **NSH CLI `0.10.1`**（commit `b799cb0`），桌面 NSH 应用位于 `examples/desktop-bot-app/nsh-app/`（App ID `io.byok-sdk.byok-desktop-bots`），通过 `ext/byok-nsh-adapter`（导出 `#[module] pub struct ByokShell`）连接 UI 无关的 Rust 监管外壳 `examples/desktop-bot-app/native/byok-shell`。
- **`aimpact-inc/nsh-dev-ui` 的真实 NSH 模块名与导入前缀为 `dev-ui`（当前版本 `0.7.0`）**：`nsh.json` 导出了 `dev-ui`（`./src/index.ts`，55 个核心组件模块）、`dev-ui/extended`（`./src/extended.ts`，56 个扩展控件，合计覆盖 111 个 DesignMe 组件目录）、`dev-ui/templates`（`<WorkflowEditor />` 与 `<WhiteboardTemplate />`）、`dev-ui/themes` 以及 **`dev-ui/catalog`（`./src/catalog.tsx`）**；其 `src/lib.rs` 仅含文档宏以支持 `nsh add dev-ui` 分发，本体为 100% 纯 TSX。
- **`dev-ui` 无状态源码审计结论（已通过）**：对 `aimpact-inc/nsh-dev-ui/src/` 下全部 34 个顶层模块（`activity.tsx`、`board.tsx`、`conversation.tsx`、`review.tsx`、`tools.tsx`、`trace.tsx`、`workspace.tsx` 等）执行静态扫描，确认 **模块顶层作用域存在 0 处全局 `signal`、`computed`、`context`、`Map`/`Set` 或可变 `let` 单例**（所有交互态如 `SampleCopyButton` 均封装在组件函数闭包内并注册 `cleanup()`），可安全按需 Tree-shake 编入任意独立 QuickJS VM。

| 层级 | 真实包名与版本 | 形态与仓内落点 | 职责边界与现存接口 |
|---|---|---|---|
| **L0 原语、外壳与设计系统** | `nsh` / `nsh/base` (`0.10.1`) + `nsh-design` (`^0.5.0` / `0.5.1`) + `byok-nsh-adapter` | Rust `nshm`（编译进宿主二进制） | `nsh-app/App.tsx` 使用 `ResizablePanelGroup` / `ResizablePanel` 组织三栏工作台；`nsh-design` 提供主题 Token 与基础控件；`ByokShell` 提供进程级 `HostSupervisor` 监管与 NDJSON Bridge 通道。插件包内占 0 字节。 |
| **L1 单权威 A2UI 混合渲染引擎** | `nsh-gen-ui` (`^0.6.0`) + `@aimpact-inc/gen-ui-host` | Rust 核心 (`gen-ui-core`) + NSH 混合渲染 (`HybridCatalogRegistry`) + Host WASM/TS 校验 | 遵循 [ADR-0089](../adr/ADR-0089-gen-ui-rust-core-and-native-renderer.md)：`nsh-app/src/features/conversation/genui/renderer.tsx` 默认仅注册 `aimpact-inc/gen-ui/standard/v1` 与 `aimpact-inc/byok/data/v1`，外置 Rust `ReaderStateStore`；领域 UI 通过 `domain-plugin.ts` 的 `GenUiDomainUiPlugin`（`registerGenUiDomainPlugin`）挂载 TSX 叶子组件（`TsxLeafCatalogImplementation`）。 |
| **L2 研发与工作流组件包** | `dev-ui` (`0.7.0`，仓库 `aimpact-inc/nsh-dev-ui`) | **纯 TSX `nshm`** | `dev-ui/catalog` 已原生导出 `devCatalog(): TsxLeafCatalogImplementation`（`catalogId: "aimpact-inc/nsh-dev-ui/dev/v1"`），可直接包装为 `GenUiDomainUiPlugin` 注册进 `renderer.tsx`；同时全量 111 类无状态 TSX 组件作为 Creator 编译 `.nshpkg` 的官方源码范本与按需打包库。 |
| **L3 垂直金融与办公套件** | `fin-ui` (`^0.9.0`) + `@aimpact-inc/fin-ui-spec` + `officers` (`excelrs-nsh` / `wordrs-nsh` / `pdfrs-nsh`) | Rust `nshm` + Host Spec 校验层 | 金融组件通过唯一可选装配点 `src/host/genui/finance-assembly.ts`（Host 侧 `ReportExtensions` / `FINANCE_WIDGET_ASSEMBLY`）与 `nsh-app/src/features/conversation/genui/finance-assembly.tsx`（前端 `GenUiDomainUiPlugin`）接入；无金融构建时零加载。 |
| **L4 动态自定义插件视图** | 垂直插件 `.nshpkg` | QuickJS 字节码签名包（子 `AppView` 沙盒） | 仅打包插件胶水 TSX 与 Tree-shake 后的 `dev-ui` 无状态组件；所有 `nsh`、`nsh/base`、`nsh-design`、`fin-ui`、`nsh-gen-ui` 导入均保留为外部原生绑定。 |

dev-ui@0.7.0 目前只提供 CodeSample。叶子目录提案列出 10 个候选被动叶子组件，A1 只实现两个试点插件实际用到的组件，其余按需求进入后续批次。每个组件都要交付 Schema、跨字段语义校验、运行时守卫、单块降级和测试夹具。历史卡片兼容、导出与证据要求见[叶子目录提案](2026-12-20-dev-ui-leaf-catalog-proposal.md)。

| 优先级 | 组件扩充方向 | 典型垂直场景 |
|---|---|---|
| **A1 候选（按试点选定）** | 执行日志、Trace、步骤状态 | Agent 工作流、研发运维 |
| **A1 候选（按试点选定）** | Diff、变更摘要、审阅结果 | 代码审查、法务合同审计 |
| **A1 候选（按试点选定）** | 指标摘要、告警、检查结果 | 投研监控、财务核验 |
| **后续候选（按需）** | 阶段进度、结构化详情 | 项目管理、SOP 跟踪 |
| **Phase B（动态子视图）** | Workflow Editor、Whiteboard、有状态编辑器 | 高交互自由画布与专属工作台 |

### 5.2 标准 UI 插槽与 `nsh-app` 现有源码的 1:1 挂载映射

不再新建平行 UI 框架，7 类标准 Slot 直接映射到 `examples/desktop-bot-app/nsh-app/src/` 现有组件树与 Bridge 方法：

| Slot Key | Scope / 基数 | `nsh-app` 真实挂载文件落点 | 现有可复用机制与交互回流 |
|---|---|---|---|
| **`plugin.settings`** | `root` · `keyed` | `src/features/settings/SettingsScreen.tsx`（`SETTINGS_NAV`）及 `src/features/conversation/BotConnectorsPanel.tsx` / `BotSettingsPane.tsx` | 复用 `settings.toolsets`、`settings.skills`、`bot.connectors`、`extension.dryRun` Bridge 方法，由 `nsh-gen-ui` 标准表单渲染配置与授权状态（遵守 ADR-0053 I1：模型生成表单禁收密码，密钥输入仅走 Host 自有设置页）。 |
| **`session.header.actions`** | `session` · `list` | `src/features/shell/ColumnHeader.tsx` 与 `src/features/conversation/ConversationScreen.tsx` | 在会话栏头部注入声明式动作按钮与状态胶囊，点击经 `thread.act`（幂等 `actionKey`）回传 Host。 |
| **`composer.toolbar`** | `session` · `list` | `src/features/conversation/Composer.tsx`、`ComposerTools.tsx`、`BotToolsPanel.tsx`、`BotSkillsPicker.tsx` | 复用现有 16 槽位产品/用户 Toolset 开关与 Skill 选择器，扩展垂直插件的上下文筛选控件。 |
| **`chat.toolview`** | `session` · `keyed` | `src/features/conversation/Transcript.tsx`、`WorkCard.tsx` 与 `genui/WidgetCard.tsx` / `renderer.tsx` | 直接复用 `render_widget` / `dynamic_report.v2` 链路：插件注册 `GenUiDomainUiPlugin`（`TsxLeafCatalogImplementation` + `renderFallback`），数据走 Host `snapshotRef` 核实，交互走 `thread.act` 与 `thread.retryReportBlock`。 |
| **`workspace.panel`** | `session` · `keyed` | `src/features/shell/Inspector.tsx`（挂于 `App.tsx` 右侧 `ResizablePanel`） | 现有 `Inspector.tsx` 已维护 `InspectorTab`、`DocTab`、`WidgetDetailPane`（`genui/Details.tsx`）、`EffectPreview` 与 `BrowserPane` 页签体系；新增 `PluginPanelTab` 即可并排承载 `*-nsh` 办公工作区或子 `AppView` `.nshpkg` 面板。 |
| **`sidebar.nav`** | `root` · `list` | `src/features/shell/ShellSidebar.tsx`（`BrandPageRows` / `GroupList` 同级区） | 在现有 `BrandPages.tsx`（静态品牌扩展页）机制旁增加插件一级工作台导航行，主区切换至插件视图。 |
| **`shell.overlay`** | `root` · `list` | `nsh-app/App.tsx` 顶层浮层锚点与 `nsh/base` `ToastManager`（参考 `src/ui/overlays.fixture.tsx`） | 承载跨会话常驻轻量浮窗或状态提醒条。 |

### 5.3 安全红线与挂载模式裁决（Tier 1 首发，Tier 2 按证据门控启动）

核对 `examples/desktop-bot-app/nsh-app/nsh.json` 与 `capabilities.expected.json`（Gate P4 门禁）：主界面 `nsh-app` 运行在 `Policy::harden` 下，仅持有 D2 最小签名能力集（`application`、`https` `openUrl`、`notifications`、`clipboard`、`speech` 及空 `hosts` 的受控 `webview`），**永久禁止 `process`、`fs`、`network`、`host`**。因此插件 UI 严格采用分级与分期承载：

**Tier 1（Phase A 首发唯一动态 UI 路径）：`GenUiDomainUiPlugin` + `TsxLeafCatalogImplementation` / A2UI Surface**。复用现有 [domain-plugin.ts](../../examples/desktop-bot-app/nsh-app/src/features/conversation/genui/domain-plugin.ts)（已支持领域目录注册、卸载与组件降级）与 [renderer.tsx](../../examples/desktop-bot-app/nsh-app/src/features/conversation/genui/renderer.tsx) 混合目录装配，完全运行在现有 D2 零新增权限门禁内，零 `byok-shell` Rust 层改动即可支撑 Phase A Creator Mode 完整上线。

**Tier 2（Phase B 按证据启动）：由 Rust `byok-shell` 托管独立子 `AppView`（`inline_root: true`）加载签名 `.nshpkg`**（坚决不使用同 VM 且不可热卸载的 `nsh/extensions`）。Tier 2 必须同时满足三项门禁方可启动：

1. macOS、Windows、Linux 三端正式 NSH 宿主稳定；
2. 至少 **两个真实垂直场景** 证明声明式 A2UI + 叶子组件方案无法满足交互需求；
3. 子 `AppView` 的权限交集（`set_granted_capabilities`）、资源限制（`Limits`）、焦点切换、销毁回收与异常隔离通过三端原型验证。

**同进程安全评审边界**：ADR-0052 D2 已明确 QuickJS 与 Rust Shell 处于同一个 OS 进程；独立 QuickJS VM 能提供 JS 状态与能力隔离，但引入第三方动态 TSX 执行前仍必须完成独立的架构安全评审。

## 6. Creator Mode 双轨流水线设计（声明式首发流水线 + 动态 TSX 扩展流水线）

为确保普通用户在 Phase A 就能通过对话创建可用、可预演、可一键撤销的垂直插件，Creator Mode 拆分为**声明式流水线（Phase A2 首发）**与**动态 TSX `.nshpkg` 流水线（Phase B 扩展）**，共享同一套只读自省入口与会话级预演模型。

### 6.1 公共前置 Step 1：宿主只读自省（`byok_creator_inspect` MCP）

Creator Agent 生成或修改插件前，统一调用内置只读 MCP 自省探针消除接口幻觉：

- `list_ui_slots()`：读取 7 类插槽的输入数据结构、挂载约束与动作回流签名；
- `search_nsh_catalog({ query })`：实时检索宿主导出的 `@aimpact-inc/fin-ui-spec`、`@aimpact-inc/gen-ui-host` 标准目录、`dev-ui/catalog` 扩充叶子组件的 Host JSON Schema（Phase B 同时暴露 `dev-ui` 111 个 TSX 组件 Props 签名）；
- `inspect_runtime_capabilities()`：探测当前宿主可用的逻辑运行时（内置 `byok-node`、本机是否具备 Python `uv` 等），并调用 `@byok-sdk/protocol/extension-preview` 的 `inspectOperation` 执行离线能力与授权阻塞预检（对齐 Bridge `extension.dryRun`）。
- `describe_tool_runtime()`：A3 起返回工具脚本可用的接口：`createTools(context)` 的类型定义、单文件 ESM 打包要求与体积上限、context 提供的 `fetch`、`pluginData`、取消信号与日志、各项限额与示例，以及调用被拒时的错误说明，供 Agent 自行修正脚本。

### 6.2 轨 A（Phase A2 首发）：声明式 Creator 闭环流水线（零 `.nshpkg` 编译依赖）

1. **产物生成**：在隔离工作区 `$BYOK_HOME/creator-staging/<session_id>/<plugin_id>/` 生成 `byok.plugin.json`、`skills/*/SKILL.md`、A3 起生成的受管 MCP 脚本（默认 `runtime: "byok-node"` + `./tools/server.mjs`）、`fixtures/` 预演夹具及 `ui/surfaces.a2ui.json`；A2 只引用已有 http 工具集，不生成脚本；
2. **静态检查门禁**：依次运行 Manifest Schema + Policy 命名空间/路径/跨插件冲突校验、`DaemonConfig.skills` 快照哈希计算、`@aimpact-inc/gen-ui-host` Surface 与叶子 Props 静态校验、夹具格式校验，以及 A3 起的受限 MCP 脚本语法与声明权限静态核对；诊断报错直接回传 Agent 闭环修复；
3. 会话预演只挂载当前会话的草稿快照。默认回放 fixtures/ 夹具，禁用真实网络、密钥、外部写入与定时触发。用户可临时批准指定来源的只读查询。授权绑定会话、草稿谱系、能力集摘要、工具和到期时间：只改代码或文案时沿用，能力扩大、关闭预演或到期即失效。A3 之前及未通过验收的平台只做静态检查与夹具预演，不启动插件脚本。
4. 安装卡片逐项用一句话说明后果，例如“会读取 Tushare 数据”“工作日 18:00 自动运行”“发布笔记前每次先问你”；版本差异、目录、域名与插槽折叠在详情中，错误码只写入日志。定时任务的提示词原样展示，运行时只能使用本插件的工具集和已批准的 Bot。安装许可、Bot 选择和写入确认分别记录。确认后以同一内容快照原子切换 Profile。失败保留旧版本，丢弃预演须回收进程和临时文件。
5. 停用时拒绝新任务，正常升级允许已受理任务完成。只改代码且能力集不扩大、作者不变的升级沿用原授权，不再询问；新增网站、密钥、写操作或作者换钥时重新确认。撤权立即关闭相关连接并取消在途调用。写入结果未知时交原 Host 按原账号与目标对账，禁止自动重发。卸载后历史成果可用标准文本或表格查看，用户决定是否保留私有数据。

### 6.3 轨 B（Phase B 扩展）Step B1：动态 TSX 受控构建目录（Workspace Staging）

当垂直场景确需有状态自定义面板时，在 `$BYOK_HOME/creator-staging/<session_id>/<plugin_id>/ui/panel/` 合成标准 NSH 工程（无需访问外网 npm）：

- **`nsh.json`**：写入 `local.creator.<plugin_id>`、`entry: "Panel.tsx"`、最小 `capabilities` 声明，并将 `"dev-ui"` 指向宿主随包携带的只读源码目录 `<HOST_RESOURCES>/nshms/nsh-dev-ui`；
- **`.nsh/types/` 同步**：直接链接宿主编译期固化的 `.nsh/types`（`nsh`、`nsh/base`、`nsh-design`、`fin-ui`、`nsh-gen-ui`）与 `theme.json` Token，保证类型系统与宿主二进制严格一致。

### 6.4 轨 B Step B2：静态类型检查与 `nsh_bundler` 打包

- 执行 `nsh check` 校验 `Panel.tsx` 与 `Panel.test.tsx`；
- 调用 `nsh_bundler::bundle_async(&BundleOptions)`：**原生外部化** `nsh`、`nsh/base`、`nsh-design`、`fin-ui`、`nsh-gen-ui`（命中 `BundleOptions::ui_sets`，0 字节进包）；**按需 Tree-shake 打包** `dev-ui`（0.7.0）无状态 TSX 组件，输出单文件 ES Module 源码及匹配当前宿主 `BYTECODE_VERSION` 的可选 QuickJS 字节码。

### 6.5 轨 B Step B3：无头 `nsh test` 自动化冒烟验收

挂载前强制运行 `Panel.test.tsx`（5 秒硬超时）：在开启 Release 级 `Hardening`（禁 `eval` / `Function`、冻结原型链）的 `nsh_testing::Headless` 中挂载宿主同构 `ui_sets` 与 Mock `HostChannel` Fixture，拦截首帧渲染抛错、非法样式 Token 或交互崩溃，失败回传 Agent 自动迭代（最多 3 轮）。

### 6.6 轨 B Step B4：作者信任与本机 Creator 证书签名

1. **本机 Creator 信任域**：宿主在系统密钥链维护本机专属 `local.creator.*` Root → Release Ed25519 证书链（`nsh_package::certify`），仅注入本机开发/本地构建 `TrustStore`，绝不混入官方宿主更新根证书；
2. **外部导入 `.byokpkg` 的本地重签规则**：导入团队/社区的 `.byokpkg` 源码包时，先校验作者签名并完成 TOFU 指纹确认与权限审批，再在本机编译并以本机密钥重签为 `.nshpkg` 执行缓存——**本机重签仅证明执行产物经本机构建，包元数据必须完整保留原作者身份公钥指纹与原始源码摘要**；
3. **字节码兼容与源码回退机制**：依据 NSH v0.10.1 实现（[nsh-package/src/lib.rs](https://github.com/longbridge/nsh/blob/v0.10.1/crates/nsh-package/src/lib.rs#L62-L68)、[package.rs](https://github.com/longbridge/nsh/blob/v0.10.1/crates/nsh-package/src/package.rs#L821-L840)、[Bundle::from_package](https://github.com/longbridge/nsh/blob/v0.10.1/crates/nsh-engine/src/lib.rs#L844-L864)），`.nshpkg` 始终携带 Bundle JS 源码且字节码为可选项；当宿主升级导致 `BYTECODE_VERSION` 变化时，引擎自动忽略旧字节码并回退执行包内 JS 源码（也可由宿主后台基于 `.byokpkg` 源码静默重编刷新字节码缓存）。

### 6.7 轨 B Step B5：延迟接受 `build` 的会话级预演与 `HostChannel` 双向桥接

- **避免 `load_package` 过早锁定 `build` 阻断回滚**：NSH 的 [nsh_engine::load_package](https://github.com/longbridge/nsh/blob/v0.10.1/crates/nsh-engine/src/lib.rs#L909-L947) 会立即将候选包的 `build` 号记入已接受状态，一旦预演失败将因防回滚单调校验阻断旧版本恢复。因此必须采用**验签与接受分离**的六步预演状态机：

```text
verify_package()（仅验签解包，不推进已接受 build 水位）
    ↓
会话级隔离预演（仅在当前会话挂载独立子 AppView，限制堆内存/调用时间片与最小 Capabilities）
    ↓
首帧渲染、交互实测与健康检查
    ↓
用户确认安装与权限审批
    ↓
accept_package()（正式推进已接受 build 水位）
    ↓
写入个人 Profile 持久化激活（若预演失败或用户取消，直接丢弃候选包，无损继续使用原版本）
```

- **HostChannel 标准桥接协议**：宿主通过 `view.host().send("byok.slot.state", projectedJson)` 单向下发视图投影快照；子视图通过 `await host.call("byok.slot.dispatchIntent", { intent, payload })` 上报受控动作意图，所有写操作统一收口至 `thread.act` 幂等 `actionKey`、`HostConfirmableActionDeclaration` 审批流与 HostLedger / R6 状态机。

## 7. 分阶段实施路线图（Creator 闭环前移至 Phase A）

依托 `main` 分支现有扩展地基（`packages/client/src/host-extensions.ts`、`packages/protocol/src/extension-preview.ts`、`examples/desktop-bot-app/extensions/`、`nsh-app/src/features/conversation/genui/`），将实施路线细化为 **A1 → A2 → A3 → B → C** 五个阶段，确保 **Phase A2 即向用户交付不运行插件脚本的 Creator Mode**，插件脚本在 A3 按平台开放，不把三端受限执行和跨平台动态 TSX 子视图作为 Creator 首发的前置阻塞项：

| 阶段 | 交付范围与核心模块落点 | 准出验收与启动门禁 |
|---|---|---|
| **Phase A1：声明式插件底座与叶子目录扩充** | 1. Manifest 与授权层：定义 byok.plugin.json Schema，实现独立 Manifest Loader + Policy（全局命名空间、白名单、路径、依赖、跨插件冲突及宿主强制授权边界，不向第三方开放免审策略）。 2. Skill 与 http 工具集：打通 DaemonConfig.skills / requiredSkills 快照校验与纯文本 Skill 校验；接入 http 工具集、凭据位置声明与只读请求范围，受限 Runner 移至 A3。 3. GenUI 叶子扩充与声明式 Slot：在 nsh-dev-ui 扩充两个试点插件用到的候选叶子组件（从执行日志/Trace、Diff/审阅、指标/告警中选定，配齐 Schema、语义校验、运行时守卫、回退与夹具），接入 nsh-app 7 类声明式插槽。 | Manifest Loader 五个阶段、派生 ID 预算、凭据声明与 Skill 纯文本规则均有正反夹具测试；两个试点插件的清单与夹具通过校验。通过 check:api-surface 与 Gate P4 D2，保持主壳权限集不变。 |
| **Phase A2：用户可用的声明式 Creator Mode 闭环** | 交付只读自省、受控草稿管理、静态诊断、会话预演、版本差异、批准安装和一键丢弃。验收覆盖两个并发会话隔离、能力扩大后旧预演失效、只改代码时沿用授权、安装失败恢复旧版、卸载后历史可读。升级按 CompositionGeneration 排空在途任务后切换版本。以两个试点插件（投研与一个非金融场景）验收，统计从对话到可预演的成功率、预演到安装的转化率和安装 7 天后仍在使用的比例，这些数据同时作为 Phase B 门禁证据。 | **里程碑交付**：普通终端用户无需安装任何外部工具链，即可通过对话创建、预演、修改、安装与卸载包含 http 工具集 + Skill + A2UI 视图的垂直插件；两个试点的三项指标达到 A2 启动时约定的门槛。 |
| **Phase A3：受管脚本按平台开放** | 1. 受限执行：按 [Runner 提案](2026-12-20-plugin-script-runner-proposal.md) 实现插件脚本运行时（单文件 ESM，context 提供经可信代理的 fetch、pluginData、取消信号与日志，进程实例不跨任务、Bot 或账号复用）。 2. 引擎选型：用同一组验收用例比较 Node SEA 加系统沙盒与能力安全的 JS 引擎（QuickJS 或 Wasm）。 3. Creator 开放脚本生成：`describe_tool_runtime()` 与 `fixtures/network` 夹具回放。 4. Node TS 和 Python uv 分别验证运行时及隔离能力后才开放。 | 在 macOS、Windows、Linux 正式安装包上，移除全局工具链后验证 .mjs 启动、资源边界、撤权回收与异常退出。每个平台分别留证、分别开放。原型设固定期限，A3 启动时写入本表；到期没有证据的平台关闭脚本执行，按 A2 的无脚本 Creator 发布。 Proposed deadline, pending the owner's decision: 2027-01-31 ([A3 Linux evidence](2026-12-20-plugin-runner-a3-linux-evidence.md)). |
| **Phase B：动态 TSX、nsh_bundler、签名 .nshpkg 与独立子 AppView** | 1. **本地构建与无头测试**：集成 Workspace Staging、`nsh check`、`nsh_bundler`（Tree-shake `dev-ui`、外置原生模块）、5 秒硬化无头 `nsh test` 与 `local.creator.*` 证书构建。 2. **子视图沙盒与延迟提交预演**：在 `native/byok-shell` 与 `Inspector.tsx` / `ShellSidebar.tsx` 支持独立子 `AppView`（`inline_root: true`），落地 `verify_package()` → 会话预演 → `accept_package()` 流程。 | **三重启动前置条件**：(1) 三端正式 NSH 宿主稳定；(2) ≥2 个真实垂直场景证明声明式方案无法满足；(3) 子 `AppView` 权限/资源限制/焦点/销毁/异常隔离原型通过 + 同 OS 进程 QuickJS 独立架构安全评审通过。 |
| **Phase C：团队分享、社区索引、多端消费与升级治理** | 1. **.byokpkg 分发与信任治理**：交付源码优先 `.byokpkg` 打包/验签工具、作者签名 TOFU 指纹确认、作者换钥/权限扩大重审机制及官方社区静态索引（S7）。 2. **多端投影**：支持桌面与移动端（[ADR-0079](../adr/ADR-0079-mobile-remote-control.md)）消费同一视图投影。 | 独立第三方开发者不读 SDK 内部源码即可发布跨端垂直插件；升级新增权限或作者换钥强制重新确认；回退版本不重放已结算 R6 外部写入。 |

## 8. 已拍板的架构决议（Architecture Decisions）

经交叉核对 [byok-sdk 最新 main（a4ee89f）](https://github.com/aimpact-inc/byok-sdk/tree/a4ee89f7b893ed97dacdd1e7838309025472b566)、`nsh-dev-ui@0.7.0` 与 `longbridge/nsh@0.10.1` 源码，原全部开放问题均已拍板关闭，确立为插件体系长期遵循的五项架构决议：

### 8.1 ADR-D0：`dev-ui` 无状态审计与双路复用决议（已核验关闭）

决议：aimpact-inc/nsh-dev-ui（NSH 包名 dev-ui@0.7.0）全仓 34 个顶层模块确认零模块级可变全局状态。Phase A 优先基于 src/catalog.tsx（TsxLeafCatalogImplementation）扩充按试点选定的被动/受控候选叶子组件并配齐 Schema、语义校验、运行时守卫、错误回退与测试夹具；Phase B 允许由 nsh_bundler 按需 Tree-shake 编入独立子 AppView .nshpkg。

### 8.2 ADR-D1：插件清单与 Host 扩展边界（双层隔离长期不变量）

**决议**：确立「编译期受信任产品宿主」与「运行期第三方 / Creator 插件」的双层严格隔离架构不变量：

- **受信任产品宿主（编译期）**：仅一方宿主（如 `desktop-bot-app`、`AiphaBee`）可以使用 `DesktopHostExtensions`（`runArgvRole()`、`createExtensions()` 及完整 `HostCompositionExtensions`）。
- **第三方 / Creator 插件（运行期）**：唯一合法入口为纯数据 `byok.plugin.json`，经独立的 **Manifest Loader + Schema + Policy** 转化为受控 Host 声明、MCP 工具绑定、Skill 注册与 UI Slot 声明，严禁注入进程内回调或 `runArgvRole`。

**三条强制实现边界**：

1. **独立 Manifest 安全校验**：[host-extensions.ts](https://github.com/aimpact-inc/byok-sdk/blob/a4ee89f7b893ed97dacdd1e7838309025472b566/packages/client/src/host-extensions.ts#L140-L222) 中的 `validateHostCompositionExtensions` 目前仅校验三个声明数组且保留前缀检查仅覆盖 `confirmableActions`，不可单独承担插件安全校验；Manifest Loader 必须独立执行全局命名空间、字段白名单、路径越界、依赖拓扑与跨插件冲突校验。
2. **第三方插件不自动获得产品级免审权限**：`HostCompositionExtensions` 的 `productToolsets` 与 `mcpToolRules` 含有 `allowWithoutAsking`、`decision: 'allow'` 等受信任宿主策略字段；依据 [ADR-0081](../adr/ADR-0081-connected-user-toolsets.md#registry-and-execution) 与 [ADR-0088 D6](../adr/ADR-0088-sdk-capability-extensions.md#d6-声明授权和执行分开)，第三方插件只能声明能力需求，最终绑定、效果分类与授权统一由 Host 决定。
3. **Skill 接入接口对齐现行规格**：废弃已于 v0.49.0 移除的 `agentSkillPaths`，统一通过 `DaemonConfig.skills` 注册 Skill、`requiredSkills` 按任务选择 Skill，并复用现有内容快照与哈希校验机制（参见 [SDK 当前规格](../spec.md#host-extension-seams-without-a-plugin-api-1846)）。

### 8.3 ADR-D2：宿主内置 Node Runner + 可选外部运行时（不绑定特定 Node 主版本）

**决议**：采用逻辑运行时声明（`runtime: "byok-node"` + `entry: "./tools/server.mjs"` + 独立 `permissions`），由宿主负责生成实际可执行参数与受限环境。注意最新 [bundle-host.mjs](https://github.com/aimpact-inc/byok-sdk/blob/a4ee89f7b893ed97dacdd1e7838309025472b566/examples/desktop-bot-app/scripts/package/bundle-host.mjs#L1-L12) 构建 SEA 已要求官方 Node **≥25.5**（`--build-sea`），与 SDK 包级 `engines.node >=24.22.3` 属于两个独立约束，因此**插件协议严禁写死特定 Node 版本号**。

**正式运行时矩阵**：

| 运行时标识 | 产品定位 | 首期策略 |
|---|---|---|
| **内置 Node .mjs（byok-node）** | Creator 默认模板 | **A3 按平台开放**，目标零外部工具链安装 |
| **内置 Node .ts** | 类型安全模板 | 验证类型擦除及 SEA 模块加载兼容性后开放 |
| **Python uv** | 量化、科学计算、数据分析 | `byok_creator_inspect` 探测到本机环境与依赖后开放 |
| **Bun / 其他本地 CLI** | 高级开发者自管扩展 | 非首期依赖 |
| **Remote MCP** | 云端业务服务 | 直接复用现有连接与用户授权体系 |

**不可信脚本强制安全门禁**：独立 Node 子进程本身不构成不可信代码沙箱。正式开放任意第三方/生成脚本前必须落地并验真：(1) 文件访问范围与出网域名白名单可实际强制执行；(2) 默认零继承宿主环境变量、凭据及内部上下文；(3) 禁止未经批准的子进程派生与原生二进制扩展；(4) 支持资源配额、任务取消与进程回收；(5) `serveMcpOverStdio` 需配齐专门的受限运行时装配与模块解析，并在 macOS/Windows/Linux 三端正式安装包（无全局 Node 环境）通过端到端验收（「零工具链安装」为产品目标，「100% 开箱即用」以三端实机验收结果为准）。

**执行引擎在 A3 定型**：Node SEA 子进程加系统沙盒，与能力安全的 JS 引擎（QuickJS 或 Wasm，脚本只能看到注入的 `context`）两条路线用同一组验收用例比较，按三端隔离强度、兼容性与包体积决定；若选后者，运行时标识改为 `byok-js`。插件脚本打包为单文件 ESM（建议不超过 1 MiB），不读 `node_modules` 与环境变量，外部访问只经 `context` 提供的 `fetch`。

### 8.4 ADR-D3：UI 两阶段交付路线（Creator 闭环前移至 Phase A，动态 TSX 按证据解锁）

**决议**：Phase A 依托 [domain-plugin.ts](../../examples/desktop-bot-app/nsh-app/src/features/conversation/genui/domain-plugin.ts) 与 [renderer.tsx](../../examples/desktop-bot-app/nsh-app/src/features/conversation/genui/renderer.tsx) 扩充 `dev-ui` 叶子目录（按试点选定候选组件），并在 **Phase A2 直接交付用户可用的声明式 Creator Mode**；Phase B 动态 TSX + `nsh_bundler` + 子 `AppView` 必须同时满足三端宿主稳定、≥2 个真实垂直场景证据、子 `AppView` 隔离原型验证及同 OS 进程 QuickJS 独立架构安全评审后方可启动。

### 8.5 ADR-D4：源码优先分发（`.byokpkg`）、三类产品信任域与延迟接受 `build` 机制

**决议**：

1. **源码优先 `.byokpkg` 分发与 `.nshpkg` 字节码回退事实**：跨设备/团队统一采用 `.byokpkg` 归档承载 Manifest、Skill、MCP、A2UI、TSX 源码与作者签名（便于二次编辑与跨宿主重编）。同时明确 NSH v0.10.1 底层事实：`.nshpkg` 始终携带 Bundle 源码且字节码可选（[nsh-package/src/lib.rs](https://github.com/longbridge/nsh/blob/v0.10.1/crates/nsh-package/src/lib.rs#L62-L68)），`BYTECODE_VERSION` 不匹配时 [package.rs](https://github.com/longbridge/nsh/blob/v0.10.1/crates/nsh-package/src/package.rs#L821-L840) 与 [Bundle::from_package](https://github.com/longbridge/nsh/blob/v0.10.1/crates/nsh-engine/src/lib.rs#L844-L864) 会直接忽略旧字节码并回退执行包内 JS 源码，不会因字节码版本升级而全部失效。
2. **三种产品信任域（底层统一复用 NSH Root → Release 两级证书结构）**：

| 产品信任域 | 签名与信任建立方式 | 适用范围 |
|---|---|---|
| **本机 Creator** | 本机独立 Root → Release 证书，严格限定 `local.creator.*` | 本机 Phase B 动态 UI 预演与安装 |
| **团队及个人分享** | 作者签名 `.byokpkg` + TOFU 公钥指纹确认 + 权限审批（Phase B 落地时由本机编译重签执行缓存） | 用户显式导入安装的插件 |
| **官方社区索引** | 官方自动化测试审核与发布签名，完整保留原作者身份元数据 | 官方索引与受信任发行渠道 |

**四条信任与授权铁律**：(a) 本机重签仅证明执行产物经本机构建，必须保留原作者身份与源码摘要；(b) 作者换钥或升级时请求权限扩大，强制触发用户重新确认；(c) 官方社区签名仅背书包完整性与基础审核，**绝不自动授予**网络、凭据、定时任务或外部写操作权限；(d) Phase A 纯声明式插件无需生成 `.nshpkg`，本机编译签名仅适用于 Phase B 自定义 TSX 面板。

3. **预演延迟接受 `build` 规范**：规避 [load_package](https://github.com/longbridge/nsh/blob/v0.10.1/crates/nsh-engine/src/lib.rs#L909-L947) 立即推进已接受 `build` 导致预演失败无法回滚的问题，强制执行 `verify_package()` → 会话级隔离预演 → 首帧/交互/健康检查 → 用户确认 → `accept_package()` → 持久化激活。

核验范围为 byok-sdk@a4ee89f、nsh-dev-ui@0.7.0 与 longbridge/nsh@0.10.1 的静态实现与清单样例。三端受限执行和子 AppView 隔离分别由 Phase A3 与 Phase B 实机验收。
