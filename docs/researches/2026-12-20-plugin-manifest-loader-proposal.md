# 垂直插件纯数据清单契约、独立 Manifest Loader 与宿主授权策略边界（提案）

- **Schema Version**：archcontext.adr/v1
- **状态：待评审的开放契约，未裁定。** Google Docs 中的对应文档题为 ADR-0092，记载 2026-12-20 批准了 Phase A1 基线。此后三轮修订都改动了基线契约，仓库中也没有裁定记录，因此全文按开放契约评审：
  - 实施勘误：ID、证据和快照约束，新增的接口与验收条件随 [Runner 提案](2026-12-20-plugin-script-runner-proposal.md) 评审；
  - 第二轮：派生 ID 预算、凭据位置、定时格式、只读强制、本机地址与 Skill 内容；
  - 第三轮（回应 PR 评审）：工具定义写入清单，每个操作声明 `description` 与 `inputSchema`（D3、§4）。
- **权威文本与编号**：本文件是本提案的唯一权威文本。Google Docs 只作参考，二者冲突时以本文为准，修订只在本仓库进行。评审期间不占用 ADR 编号，裁定后迁入 `docs/adr/` 时再分配。
- **与 #3161 的关系**：见 [PRD](2026-12-20-vertical-plugin-creator-mode-prd.md) 文首。本文是前期设计，不改变 [#3161](https://github.com/aimpact-inc/byok-sdk/issues/3161) 本季度的范围。
- **适用范围**：capability.sdk.sdk-root、component.sdk.protocol、component.sdk.client-execution、capability.desktop.desktop-bot-app、component.desktop.host、component.desktop.nsh-app
- 关联文档包括 [PRD v1.0.2](2026-12-20-vertical-plugin-creator-mode-prd.md) §4、[叶子目录提案](2026-12-20-dev-ui-leaf-catalog-proposal.md)及 [ADR-0052](../adr/ADR-0052-desktop-native-ui-nsh-mixed.md)、[0081](../adr/ADR-0081-connected-user-toolsets.md)、[0088](../adr/ADR-0088-sdk-capability-extensions.md)、[0089](../adr/ADR-0089-gen-ui-rust-core-and-native-renderer.md)、[0091](../adr/ADR-0091-fork-pages-and-prepared-conversations.md)。

## 1. 背景与要解决的工程问题

byok-sdk 主分支（v0.57.0 开发基线，校核 commit [a4ee89f](https://github.com/aimpact-inc/byok-sdk/tree/a4ee89f7b893ed97dacdd1e7838309025472b566)）已具备供**一方受信任产品宿主**在编译期组合能力的接缝：

- `@byok-sdk/client` 的 [packages/client/src/host-extensions.ts](https://github.com/aimpact-inc/byok-sdk/blob/a4ee89f7b893ed97dacdd1e7838309025472b566/packages/client/src/host-extensions.ts) 提供 `DesktopHostExtensions`（含进程内 `runArgvRole` 与 `createExtensions`）及 `HostCompositionExtensions` 六项声明数组；
- `@byok-sdk/protocol/extension-preview` 的 [packages/protocol/src/extension-preview.ts](https://github.com/aimpact-inc/byok-sdk/blob/a4ee89f7b893ed97dacdd1e7838309025472b566/packages/protocol/src/extension-preview.ts) 提供零运行时依赖的 `Operation`、`HostEvidence` 与 `inspectOperation`；
- `@byok-sdk/client` 提供 `DaemonConfig.skills: Record<SkillId, SkillSource>`（上限 `CONFIGURED_SKILLS_MAX_ITEMS = 64`）与字节锁定的 SHA-256 快照重载机制 `Daemon.reloadSkills(...)`，按任务经 `requiredSkills`（1–16 个 `SkillId`）投影（参见 [SDK 现行规格](../spec.md#host-extension-seams-without-a-plugin-api-1846)）；
- [domain-plugin.ts](../../examples/desktop-bot-app/nsh-app/src/features/conversation/genui/domain-plugin.ts) 提供 `GenUiDomainUiPlugin` 领域叶子目录注册与回退机制。

但上述一方接缝**不能直接暴露给运行期加载的第三方垂直插件或 Creator Mode 生成产物**，原因有三：

1. **校验覆盖不足**：`validateHostCompositionExtensions` 仅校验 `readOperations`、`reportDeclarations`、`confirmableActions` 三个数组，保留前缀拦截（`byok`、`host`、`system`、`watch`、`k8`、`rule`、`bot`、`remote`）仅作用于 `confirmableActions`，不处理路径安全、依赖拓扑或跨插件命名冲突。
2. **信任等级错位**：`HostCompositionExtensions` 中的 `productToolsets`（允许 `attachment: 'all_bots'`、`allowWithoutAsking: true`）与 `mcpToolRules`（允许 `decision: 'allow'`）属于编译期受信任产品策略；若允许外部清单直接填写，将违反 ADR-0081 与 ADR-0088 D6「插件只能声明需求，绑定、效果分类与授权由 Host 决定」的安全红线。
3. **打包运行时解耦**：[bundle-host.mjs](https://github.com/aimpact-inc/byok-sdk/blob/a4ee89f7b893ed97dacdd1e7838309025472b566/examples/desktop-bot-app/scripts/package/bundle-host.mjs#L1-L12) 构建桌面 SEA 要求官方 Node ≥25.5（`--build-sea`），而 SDK 包级 `engines.node` 为 `>=24.22.3`；外部清单既不能携带裸 `command: ["bun", "run", ...]`，也不能绑定特定 Node 主版本号。

本 ADR 定义 Phase A1 的 `byok.plugin.json` 纯数据契约、五阶段 Manifest Loader 校验流水线以及 Host Policy 授权映射接口，在不新增 `packages/*` 顶层包的前提下支撑 Phase A2 声明式 Creator Mode 闭环。

## 2. 核心架构决定

### D1. 双层扩展长期不变量与包职责切分

编译期一方产品扩展与运行期插件严格分层，保持现有包拓扑不变：

| 层级 | 适用主体 | 入口契约与包落点 | 允许的能力边界 |
|---|---|---|---|
| 编译期宿主扩展 | desktop-bot-app、AiphaBee 等一方打包宿主 | DesktopHostExtensions（@byok-sdk/client，extensions/host.ts） | 允许 runArgvRole、createExtensions、productToolsets、BrandUi.pages、productMethods |
| 协议层插件契约 | Personal Host、SaaS Host、Creator 自省与离线预检共用 | ByokPluginManifest + byok.plugin.schema.json（@byok-sdk/protocol/plugin-manifest） | 零 I/O 校验结构、保留前缀及内部引用，返回声明。Host 补齐实际绑定后构造 Operation[]。 |
| 宿主加载与策略层 | 运行期导入的第三方 .byokpkg 与本机 Creator 插件 | parsePluginManifest + compilePluginProfile（@byok-sdk/client 或 personal-host） | 真实路径隔离、SKILL.md 内容快照、受限 byok-node Runner 装配、用户连接工具集注册与强制授权裁剪 |

### D2. 全局命名空间规约与跨插件防冲突规则

Manifest Loader 在准入阶段强制实施全局命名空间派生（Canonical Namespacing）：

1. **plugin.id 格式与保留域拦截**：
   - 必须为 2–8 段小写点分标识（正则 `/^[a-z0-9]+(?:[_-][a-z0-9]+)*(?:\.[a-z0-9]+(?:[_-][a-z0-9]+)*){1,7}$/u`，长度 3..48）。
   - 首段命中保留前缀（`byok`、`host`、`system`、`watch`、`k8`、`rule`、`bot`、`remote`）一律在 Schema 与 Loader 双重拒绝（错误码 `manifest_namespace_reserved`）。
   - `local.creator.*` 命名空间仅当 `PluginTrustContext.domain === 'local-creator'` 时放行；外部导入的 `.byokpkg` 或官方索引包使用 `local.*` 一律拒绝（错误码 `manifest_trust_domain_mismatch`）。
   - 官方厂商前缀（如 com.aimpact.\*）只对 official-index 放行，其他信任域使用时返回 manifest_trust_domain_mismatch。首次安装把 plugin.id 绑定作者公钥指纹，同一 ID 换钥按 needs_reapproval 处理，其他作者不能借同名覆盖已装插件。
2. **派生 extensionId 与子资源唯一键**：局部 ID 只允许 [a-z0-9]+(?:[_-][a-z0-9]+)\*，长度不超过 32，不含点号，派生键因此能唯一还原为插件与局部 ID。插件 ID 不超过 48 时，Skill 与写操作的派生键最长为 81 字符，低于 128；工具集键与报告类型另用摘要前缀，工具集键最长 43 字符。Stage 1 即按下表预算报告 manifest_invalid_derived_id。

| 插件内局部声明 | 宿主全局派生键格式 | 长度上限与冲突裁决 |
|---|---|---|
| toolsets[].id | p-\<插件 ID 的 SHA-256 前 8 位>-\<toolset.id>，作为 toolsetId 与 serverName 的共同值 | 派生后 ≤43 字符，须同时通过 ToolsetIdSchema 与守护进程的 MCP 服务器名规则 GRANTABLE_MCP_SERVER_NAME。禁止截断。摘要相同或与保留表、其他来源重名即拒绝。 |
| skills[].id | \<plugin.id>.\<skill.id>（写入 DaemonConfig.skills 的 SkillId） | \<= 128；计入全局 CONFIGURED_SKILLS_MAX_ITEMS = 64 配额 |
| operations[].id（读） | HostReadOperationDeclaration { extensionId: plugin.id, operationId: op.id } | 键 \<plugin.id>/\<op.id> 全局唯一；同一 (server, tool) 禁止重复绑定 |
| operations[].id（写） | HostConfirmableActionDeclaration { extensionId: plugin.id, id: op.id, action: "\<plugin.id>/\<op.id>" } | action \<= 128；强制进入确认卡与 R6 恢复链路 |
| reports[].kind | p.\<插件 ID 的 SHA-256 前 8 位>.\<report.kind>，report.kind 不超过 32 且不含点号，派生后再检查 REPORT_KIND | 匹配 /^[a-z][a-z0-9_.-]{0,63}$/u；摘要或类型重名拒绝加载，界面按 Host 保存的映射显示插件名 |
| ui.slots[].id | \<plugin.id>/\<slot.id> | 触发键由 Slot、作用域和已解析的操作或 MIME 组成。按 Profile 显式优先级选取，同级冲突拒绝并报告双方。 |

工具集键同时是 MCP 服务器名，会拼入模型可见的工具名 `mcp__<server>__<tool>`，守护进程只授予匹配 `/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u` 的服务器名，不含点号，所以工具集键不用点分插件 ID，而用与报告类型相同的摘要前缀。

### D3. 权限降权投影：第三方插件永不获得产品级免审特权

Manifest Loader 编译 `byok.plugin.json` 时，不生成 HostCompositionExtensions.productToolsets，也不信任任何来自插件的免审标记：

1. **工具集归属（对齐 ADR-0081）**：
   - 插件工具集进入用户连接注册表。toolsetId 是协议逻辑键，桌面解析器要求 serverName === toolsetId。两者与插件内局部 id 分开，版本升级保留逻辑键。connectionId 由 Host 按产品、Profile、作者、版本、内容摘要、工具集、运行时与授权修订绑定，使用 64 位小写十六进制不透明值。任务只携带逻辑 ID。
   - 初始状态固定为 `attachment: 'selectable'`、默认不自动挂载到已有 Bot，必须经用户在安装审批卡或 Bot 工具面板显式勾选后，才通过任务级 loopback MCP 网关暴露给该 Bot。
   - 候选版本不得复用旧连接。仅内容或版本变化、能力集不扩大且作者不变时，Host 沿用原授权签发新连接；作者、连接目标或密钥绑定变化，或请求范围扩大，先进入 needs_reapproval。用户确认后签发新连接，失败保持旧版本。正常升级排空旧任务，显式撤权立即取消旧连接与在途调用。
2. **MCP 工具效果分类与默认写保护（对齐 tool-authorization.ts）**：
   - 工具定义只来自清单。每个操作声明 `description` 与 `inputSchema`，这就是该工具的已批准定义，随内容摘要固化，不在运行时采集。网关只向模型投影清单中的定义，并按声明的 `inputSchema` 校验实参；未声明的工具不投影给任务。
     - stdio：脚本只提供按工具名索引的处理器，引导程序按快照应答 tools/list。处理器与声明的操作不一致即为 `tool_drift`，实例不接受调用（Runner 提案 D3）。
     - http：连接时远端 tools/list 必须包含每个声明的工具，缺少即阻断该绑定并要求重新核验。远端多出的工具不投影，远端返回的描述不转发给模型。网关先按声明的 `inputSchema` 校验实参再转发，远端输入定义的变化因此不能扩大已批准的输入范围。
     - 修改描述或 `inputSchema` 会产生新的内容摘要，能力集不变，沿用授权。
     - 静态自省与工具级夹具预演因此都不需要启动脚本或连接远端。
   - effect: 'read' 是作者申请。Host 根据已审查的工具定义、实际账号、目标和执行环境独立分类。只有通过核验才生成 access: 'read'，不写免审决策。无法核实时保持写保护，未满足写入契约则阻断该操作。安装、选择 Bot 和逐次授权分别核对。只读调用只获得只读能力：不签发 pluginData 写句柄，网络代理只放行该操作 requests 声明的主机、方法与路径前缀；未声明时只放行工具集主机上的 GET 与 HEAD。以 POST 查询的接口标为作者声明只读，默认询问，用户可在工具面板逐个改为允许。
   - 写操作必须有 confirmable，映射为 write 或 high-risk，强制 ask。Host 在派发前持久化操作标识和尝试记录。read-back 必须引用已核验的只读操作，复用原账号、目标与幂等键。回执缺失时先回读，仍未知则转人工核对，禁止自动重发。confirm 仅支持人工核对。停用或卸载后保留待核对记录，不能恢复已撤销权限。
3. snapshotSource 仅申请成为证据源。Host 独立审查来源、只读分类和授权范围后，才为已获准的插槽生成 SnapshotSource。展示时匹配任务、账号、工具、输入、快照与数值。snapshotRef 只证明结果出处，不能保证第三方数据真实。缺证据时降级，禁止展示已核验标识。local-creator 与 peer-tofu 插件不生成 SnapshotSource，结果只标注插件来源。official-index 插件须由官方审核记录写入 reviewedSnapshotBindings 后才生效。fin-ui 金融组件全部绑定快照，因此前两类插件不能绑定金融目录组件，同类展示改用 dev-ui 组件。
4. 密钥只能通过 Host 设置页托管。stdio 工具集用 credentials 声明每个密钥附加到哪个获准主机及请求中的位置：header（名称与可选前缀）、query（参数名）或 json-body（JSON Pointer）。每个 secret 均须存在于 secrets[]，主机须在 permissions.network.hosts 内。子进程不继承宿主环境，也拿不到密钥明文，可信代理只在与声明匹配的已批准请求上填入凭据。需要在脚本内读取真实环境变量的程序保持阻塞。HTTP bearer-secret 必须引用已声明密钥，其他认证方式禁止 secretKey。
5. transport: 'http' 的 localhost 与 127.0.0.1 地址只对 local-creator 放行。其他信任域指向本机地址时返回 manifest_trust_domain_mismatch，防止插件借 URL 访问本机网关或其他本地服务。

### D4. Skill 接入与内容快照规则（对齐 DaemonConfig.skills 现行规格）

1. **路径与物理边界校验**：Loader 对 `skills[].path` 执行 `lstatSync` + `realpathSync`，确认目标位于 `pluginRoot` 真实目录树内，不存在逃逸软链或 Windows 保留设备名分段（CON、PRN、AUX、NUL、COM1..9、LPT1..9）。插件 Skill 只允许 SKILL.md 与 .md、.txt、.csv、.json 纯文本参考文件，拒绝可执行位、脚本扩展名与 shebang（错误码 skill_executable_forbidden）。编码运行时会用自身的命令工具执行 Skill 附带的脚本，绕过插件运行时的隔离，需要计算的步骤改为工具集操作。
2. **SKILL.md 纯内容红线校验**：解析 `SKILL.md` YAML frontmatter，**仅允许 `name`、`description` 与可选 `license` 三个字段**；凡出现 `executable`、`entrypoint`、`hook`、`environment`、`credential`、`allowed-tools` 等字段，在 Loader 阶段直接拒绝（错误码 `skill_frontmatter_forbidden_field`），并执行单文件与总字节数上限检查。frontmatter 白名单与大小上限直接复用 @byok-sdk/core 的 parseSkillFrontmatter、SKILL_FRONTMATTER_FIELDS 与 SKILL_PACK_\* 常量，不另行定义。
3. 编译时预检全局 64 个 Skill 配额和每任务 1–16 个 requiredSkills，未选择时省略字段。合并显式及默认选择后去重并解析为全局 ID。禁用 Skill 的通道不得静默丢弃要求。待全部校验成功才以 Daemon.reloadSkills 发布字节快照，失败保留原代次。

### D5. 逻辑运行时解析与 Phase A / Phase B 能力门控

1. stdio 只声明逻辑运行时和相对入口。Host 依据平台、架构、签名构建与隔离能力生成可用集合。byok-node 要求 verifiedPluginScriptRunner 和 runtime.byokNode 同时成立。TS 和 uv 必须分别通过同等级验证。缺少证明时阻断执行并报告 missing-runtime，不能回退到 PATH。远程 HTTP 沿用 ADR-0081。Phase A 只在 Personal Host 桌面端编译 stdio 工具集，生成的 Operation 一律为 location: 'device'。SaaS Host 在 Phase A 只接受 http 工具集，不启动插件脚本。
2. Phase A 禁止 mode: 'nshpkg' 与硬依赖 dynamicNshpkgUi，返回 phase_b_dynamic_ui_disabled。仅声明软依赖且无动态槽位时可降级。PRD §4.1 应在能力齐备的测试环境通过，§4.2 仅在 Phase B 放行。

## 3. TypeScript 核心接口规格

### 3.1 @byok-sdk/protocol/plugin-manifest（纯数据与零 I/O 校验层）

```ts
// Pure declarations. Host bindings are resolved after policy checks.
import type { RoutineScheduleFields } from './bot-turn-outcome.js';
import type { ResultSchema } from './result-schema.js';

export type PluginSchemaVersion = '1.0';
export type PluginLogicalRuntime = 'byok-node' | 'byok-node-ts' | 'uv-python';
export type PluginTrustDomain = 'local-creator' | 'peer-tofu' | 'official-index';

export type HostCapabilityDependency =
  | 'secretStore'
  | 'mcpHub'
  | 'skillSelection'
  | 'routines'
  | 'genUi'
  | 'dynamicNshpkgUi'
  | 'runtime.byokNode'
  | 'runtime.byokNodeTs'
  | 'runtime.uvPython'
  | 'officeEditors.excel'
  | 'officeEditors.word'
  | 'officeEditors.pdf';

export type PluginUiSlotName =
  | 'plugin.settings'
  | 'session.header.actions'
  | 'composer.toolbar'
  | 'chat.toolview'
  | 'workspace.panel'
  | 'sidebar.nav'
  | 'shell.overlay';

export type SupportedGenUiCatalogId =
  | 'aimpact-inc/gen-ui/standard/v1'
  | 'aimpact-inc/byok/data/v1'
  | 'aimpact-inc/fin-ui/finance/v1'
  | 'aimpact-inc/nsh-dev-ui/dev/v1';

export interface PluginStdioPermissions {
  readonly network?: { readonly hosts?: readonly string[] };
  readonly filesystem?: {
    readonly pluginData?: 'none' | 'read' | 'read-write';
    readonly taskWorkspace?: 'none' | 'read' | 'read-write';
  };
  readonly limits?: {
    readonly maxMemoryMb?: number;
    readonly callTimeoutMs?: number;
  };
}

export interface PluginCredentialBinding {
  readonly secret: string;
  readonly host: string;
  readonly placement:
    | { readonly in: 'header'; readonly name: string; readonly prefix?: string }
    | { readonly in: 'query'; readonly name: string }
    | { readonly in: 'json-body'; readonly pointer: string };
}

export interface PluginRequestShape {
  readonly host: string;
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[];
  readonly pathPrefix: string;
}

export type PluginToolsetDeclaration =
  | {
      readonly id: string;
      readonly label?: string;
      readonly transport: 'stdio';
      readonly runtime: PluginLogicalRuntime;
      readonly entry: string;
      readonly permissions?: PluginStdioPermissions;
      readonly credentials?: readonly PluginCredentialBinding[];
    }
  | {
      readonly id: string;
      readonly label?: string;
      readonly transport: 'http';
      readonly url: string;
      readonly auth: {
        readonly kind: 'none' | 'oauth-dcr' | 'bearer-secret';
        readonly secretKey?: string;
      };
    };

// Root must be type 'object'; same subset and 32 KiB cap as result-document schemas (checkResultSchema).
export type PluginToolInputSchema = ResultSchema;

export type PluginOperationDeclaration =
  | {
      readonly id: string;
      readonly toolset: string;
      readonly tool: string;
      readonly description: string;
      readonly inputSchema: PluginToolInputSchema;
      readonly effect: 'read';
      readonly label?: string;
      readonly scopeSummary?: string;
      readonly snapshotSource?: boolean;
      readonly requests?: readonly PluginRequestShape[];
    }
  | {
      readonly id: string;
      readonly toolset: string;
      readonly tool: string;
      readonly description: string;
      readonly inputSchema: PluginToolInputSchema;
      readonly effect: 'write';
      readonly confirmable: {
        readonly title: string;
        readonly risk: 'low' | 'medium' | 'high';
        readonly recovery: 'confirm' | 'read-back';
        readonly idempotencyKeyField?: string;
        readonly readbackOperationId?: string;
      };
    };

export interface PluginSkillDeclaration {
  readonly id: string;
  readonly path: string;
  readonly defaultForPluginRoutines?: boolean;
}

export interface PluginReportDeclaration {
  readonly kind: string;
  readonly catalogId: SupportedGenUiCatalogId;
  readonly component: string;
  readonly label?: string;
}

export interface PluginRoutineDeclaration {
  readonly id: string;
  readonly title: string;
  readonly schedule: RoutineScheduleFields;
  readonly prompt: string;
  readonly requiredSkills?: readonly string[];
}

export type PluginSlotBinding =
  | {
      readonly id: string;
      readonly slot: PluginUiSlotName;
      readonly title?: string;
      readonly mode: 'a2ui';
      readonly whenOperation?: string;
      readonly surfaceId?: string;
      readonly catalogId?: SupportedGenUiCatalogId;
      readonly component?: string;
      readonly propsPointer?: string;
    }
  | {
      readonly id: string;
      readonly slot: 'workspace.panel';
      readonly title?: string;
      readonly mode: 'builtin';
      readonly whenArtifactMime: string;
      readonly widget: 'officers/excelrs-nsh' | 'officers/wordrs-nsh' | 'officers/pdfrs-nsh';
    }
  | {
      readonly id: string;
      readonly slot: 'workspace.panel' | 'sidebar.nav';
      readonly title: string;
      readonly mode: 'nshpkg';
      readonly entry: string;
      readonly entryView: string;
      readonly capabilities?: {
        readonly host?: readonly ('byok.slot.readState' | 'byok.slot.dispatchIntent' | 'byok.artifact.open')[];
      };
    };

export interface ByokPluginManifest {
  readonly $schema?: string;
  readonly schemaVersion: PluginSchemaVersion;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: {
    readonly name: string;
    readonly url?: string;
    readonly publicKeyFingerprint?: string;
  };
  readonly engines: {
    readonly byok: string;
    readonly nshRuntime?: string;
  };
  readonly requires?: readonly HostCapabilityDependency[];
  readonly optionalRequires?: readonly HostCapabilityDependency[];
  readonly secrets?: readonly {
    readonly key: string;
    readonly title: string;
    readonly description?: string;
    readonly required?: boolean;
  }[];
  readonly toolsets?: readonly PluginToolsetDeclaration[];
  readonly operations?: readonly PluginOperationDeclaration[];
  readonly skills?: readonly PluginSkillDeclaration[];
  readonly reports?: readonly PluginReportDeclaration[];
  readonly routines?: readonly PluginRoutineDeclaration[];
  readonly ui?: {
    readonly activationWizard?: boolean;
    readonly surfacesPath?: string;
    readonly slots?: readonly PluginSlotBinding[];
  };
}

export type PluginManifestErrorCode =
  | 'manifest_invalid_schema'
  | 'manifest_prototype_polluted'
  | 'manifest_namespace_reserved'
  | 'manifest_trust_domain_mismatch'
  | 'manifest_duplicate_local_id'
  | 'manifest_unresolved_reference'
  | 'manifest_engine_incompatible'
  | 'manifest_missing_required_capability'
  | 'phase_b_dynamic_ui_disabled'
  | 'manifest_path_escape'
  | 'skill_frontmatter_forbidden_field'
  | 'skill_registry_capacity_exceeded'
  | 'genui_surface_invalid'
  | 'manifest_cross_plugin_conflict'
  | 'manifest_invalid_derived_id'
  | 'manifest_snapshot_mismatch'
  | 'manifest_invalid_tool_schema'
  | 'manifest_invalid_recovery'
  | 'manifest_runtime_unavailable'
  | 'manifest_approval_required'
  | 'manifest_reapproval_required'
  | 'skill_executable_forbidden';

export interface PluginManifestIssue {
  readonly code: PluginManifestErrorCode;
  readonly pointer: string;
  readonly detail: string;
}

export type ParsedPluginManifestResult =
  | {
      readonly ok: true;
      readonly manifest: Readonly<ByokPluginManifest>;
      readonly declaredOperations: readonly PluginOperationDeclaration[];
    }
  | {
      readonly ok: false;
      readonly issues: readonly PluginManifestIssue[];
    };

export declare function parsePluginManifest(
  raw: unknown,
  options: { readonly trustDomain: PluginTrustDomain },
): ParsedPluginManifestResult;
```

### 3.2 Host Manifest Loader 与 Policy 投影接口（@byok-sdk/client / personal-host）

```ts
import type {
  HostCompositionExtensions,
  HostConfirmableActionDeclaration,
  HostReadOperationDeclaration,
  HostReportDeclaration,
  SnapshotSource,
} from './host-extensions.js';
import type { HostMcpToolRule } from './tool-authorization.js';
import type { SkillSource } from './types.js';
import type { Operation } from '@byok-sdk/protocol/extension-preview';
import type {
  HostCapabilityDependency,
  PluginCredentialBinding,
  PluginManifestIssue,
  PluginSlotBinding,
  PluginStdioPermissions,
  PluginTrustDomain,
} from '@byok-sdk/protocol/plugin-manifest';

export interface HostPluginPolicy {
  readonly hostByokVersion: string;
  readonly nshRuntimeVersion?: string;
  readonly availableCapabilities: ReadonlySet<HostCapabilityDependency>;
  readonly verifiedPluginScriptRunner: boolean;
  readonly reviewedReadBindings: ReadonlySet<string>;
  readonly reviewedSnapshotBindings: ReadonlySet<string>;
  readonly enableDynamicNshpkgUi: boolean;
  readonly reservedHostSkillIds: ReadonlySet<string>;
  readonly reservedToolsetIds: ReadonlySet<string>;
  readonly reservedReportKinds: ReadonlySet<string>;
}

export interface PluginPreviewPolicy {
  readonly sessionId: string;
  readonly draftLineageId: string;
  readonly capabilityDigest: string; // survives code-only edits
  readonly contentDigest: string;
  readonly expiresAt: number; // Unix ms
  readonly approvedReadOperationIds: readonly string[];
  readonly approvedNetworkHosts: readonly string[];
  readonly approvedSecretRefs: readonly string[];
  readonly allowExternalWrites: false;
  readonly allowRoutines: false;
}

export interface UserPluginApprovalGrant {
  readonly pluginId: string;
  readonly approvedVersion: string;
  readonly approvedContentDigest: string;
  readonly approvedCapabilityDigest: string;
  readonly authorPublicKeyFingerprint?: string;
  readonly approvedNetworkHosts: readonly string[];
  readonly approvedSecretRefsByToolset: Readonly<Record<string, readonly string[]>>;
  readonly approvedSlotIds: readonly string[];
  readonly approvalRevision: string;
  readonly approvedFilesystem: {
    readonly pluginData: 'none' | 'read' | 'read-write';
    readonly taskWorkspace: 'none' | 'read' | 'read-write';
  };
  readonly approvedBotsByToolset: Readonly<Record<string, readonly string[]>>;
  readonly enabledRoutineIds: readonly string[];
}

export interface CompiledUserPluginToolset {
  readonly connectionId: string;
  readonly toolsetId: string;
  readonly canonicalServerId: string; // same value as toolsetId
  readonly contentDigest: string;
  readonly pluginId: string;
  readonly localToolsetId: string;
  readonly attachment: 'selectable';
  readonly launchSpec:
    | {
        readonly transport: 'stdio';
        readonly runtime: 'byok-node' | 'byok-node-ts' | 'uv-python';
        readonly immutableSnapshotId: string;
        readonly entryRelativePath: string;
        readonly sandboxPermissions: PluginStdioPermissions;
        readonly credentialBindings: readonly PluginCredentialBinding[]; // references only, never secret values
      }
    | {
        readonly transport: 'http';
        readonly url: string;
        readonly auth: { readonly kind: 'none' | 'oauth-dcr' | 'bearer-secret'; readonly secretKey?: string };
      };
}

export interface CompiledPluginProfile {
  readonly previewOperations: readonly Operation[];
  readonly hostDeclarations: Pick<
    HostCompositionExtensions,
    'snapshotSources' | 'mcpToolRules' | 'readOperations' | 'reportDeclarations' | 'confirmableActions'
  > & {
    readonly snapshotSources: readonly SnapshotSource[];
    readonly mcpToolRules: readonly HostMcpToolRule[];
    readonly readOperations: readonly HostReadOperationDeclaration[];
    readonly reportDeclarations: readonly HostReportDeclaration[];
    readonly confirmableActions: readonly HostConfirmableActionDeclaration[];
  };
  readonly connectedToolsets: readonly CompiledUserPluginToolset[];
  readonly daemonSkills: Readonly<Record<string, SkillSource>>;
  readonly activeUiSlots: readonly {
    readonly canonicalSlotBindingId: string;
    readonly pluginId: string;
    readonly binding: PluginSlotBinding;
  }[];
  readonly degradedNotices: readonly {
    readonly pluginId: string;
    readonly capability: HostCapabilityDependency;
    readonly skippedTarget: string;
  }[];
}

export interface PluginBundleInput {
  readonly pluginRootRealPath: string;
  readonly rawManifestJson: string;
  readonly contentDigest: string;
  readonly trustDomain: PluginTrustDomain;
  readonly approvalGrant?: UserPluginApprovalGrant;
}

export type PluginActivationStatus =
  | 'ready' | 'degraded' | 'needs_approval' | 'needs_reapproval'
  | 'blocked' | 'incompatible' | 'invalid';

export type CompilePluginProfileResult =
  | { readonly ok: true; readonly status: 'ready' | 'degraded';
      readonly profile: CompiledPluginProfile }
  | { readonly ok: false; readonly status: Exclude<PluginActivationStatus, 'ready' | 'degraded'>;
      readonly failedPluginId?: string; readonly issues: readonly PluginManifestIssue[] };

export declare function compilePluginProfile(
  bundles: readonly PluginBundleInput[],
  policy: HostPluginPolicy,
): CompilePluginProfileResult;

export declare function compileSessionPreview(
  bundle: PluginBundleInput,
  policy: HostPluginPolicy,
  preview: PluginPreviewPolicy,
): CompilePluginProfileResult;
```

## 4. 五阶段校验与编译流水线（Fail-Closed）

编译阶段不注册工具、不启动脚本、不读取凭据。parsePluginManifest 只返回作者声明。Host 解析实际位置、协议、凭据归属及恢复方式后，才构造 Operation 供 inspectOperation 预检。编译成功的 Profile 与原子发布分离。

1. Stage 1　解析 JSON，分别处理标量、数组与普通对象。拒绝非数据属性、非法原型、重复局部 ID、未知字段和未解析引用。校验工具、Secret、回读、Skill、Slot 与 Surface 之间的引用。read-back 不得自指或引用写操作。校验前缀、保留名与授权模式，保留可定位的 JSON Pointer。局部 ID 含点号或派生键超出预算时，在此阶段报告 manifest_invalid_derived_id。用 `@byok-sdk/protocol` 的 `checkResultSchema` 校验每个操作的 `inputSchema`：沿用结果文档 Schema 的受限子集与 32 KiB 上限，根必须为 `type: 'object'`，不合格时报告 manifest_invalid_tool_schema。写操作的 idempotencyKeyField 必须是其 `inputSchema` 的顶层必填属性，所引用回读操作的 `inputSchema` 也须以同名必填属性接收该键。
2. Stage 2　检查信任域、byok 与适用的 nshRuntime 版本范围、显式及隐含依赖、运行时证明与 Phase 门禁。硬依赖缺失时阻断。软依赖缺失只跳过关联贡献并返回 degradedNotices，禁止改用其他账号或运行时。
3. Stage 3　检查入口、Skill、Surface、夹具、导入模块与资源的真实路径和大小，将实际使用的全部字节固化到 Host 管理的不可变快照。按规范化路径顺序和带长度的文件内容计算摘要，核对输入 contentDigest。校验 Skill 文本、A2UI 及叶子语义。工具级夹具的输入须通过对应操作的 `inputSchema`。预演、授权和执行使用同一快照，启动前复核，变化即拒绝。
4. Stage 4　对所有派生键应用协议正则与长度限制，工具集键另须通过守护进程自己的 MCP 服务器名规则，否则报告 manifest_invalid_derived_id；逐一比对保留表和已安装项，两个插件 ID 的摘要前缀相同而工具集键重名时按跨插件冲突拒绝。禁止截断或通过覆盖消解冲突。检查 Skill 配额、重复工具绑定、报告类型和同优先级槽位。toolsetId 与 serverName 必须通过桌面连接解析器的相等性检查。
5. Stage 5　Host 将声明与本机策略、授权、Bot、任务及入口范围取交集。只读与证据源的审核集合分别按内容摘要、工具集、工具定义摘要和账号范围索引。validateHostCompositionExtensions 仅作最后断言。无授权返回 needs_approval，绑定变化返回 needs_reapproval，能力不足返回 blocked，版本不符返回 incompatible，结构与冲突错误返回 invalid。仅 ready 和 degraded 返回候选 Profile。
6. compileSessionPreview 只产生会话叠加层，忽略持久授权。默认使用夹具。临时许可由 Host 签发，绑定当前会话、草稿谱系、能力集摘要、获准操作、来源、密钥引用及截止时间，每次调用核对当前内容摘要。网络、文件、Secret、Bot 和插槽按每个工具集的声明与批准范围取交集，不得合并后跨工具集复用。每次调用重新核验。能力扩大、取消或超时销毁叠加层；只改代码时重建叠加层并沿用许可。安装须重新正式编译。
7. 发布时先准备完整候选代次，注册表、Skill、Slot、Routine 与连接同时切换。失败撤销候选并保持上一代可用。覆盖同名碰撞、摘要变化、预演过期、撤权、跨账号回读和发布中断的回归测试。

## 5. 附录：byok.plugin.schema.json（Draft 2020-12 权威定义）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://byok-sdk.io/schemas/byok.plugin.schema.json",
  "title": "ByokVerticalPluginManifest",
  "x-byok-schemaVersion": 1,
  "type": "object",
  "additionalProperties": false,
  "required": ["schemaVersion", "id", "name", "version", "engines"],
  "properties": {
    "$schema": { "type": "string" },
    "schemaVersion": { "const": "1.0" },
    "id": { "$ref": "#/$defs/PluginId" },
    "name": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^\\S(?:.*\\S)?$" },
    "version": { "$ref": "#/$defs/SemVer" },
    "description": { "type": "string", "minLength": 1, "maxLength": 512 },
    "author": {
      "type": "object",
      "additionalProperties": false,
      "required": ["name"],
      "properties": {
        "name": { "type": "string", "minLength": 1, "maxLength": 128 },
        "url": { "type": "string", "format": "uri", "pattern": "^https://" },
        "publicKeyFingerprint": { "type": "string", "pattern": "^ed25519:[0-9a-f]{64}$" }
      }
    },
    "engines": {
      "type": "object",
      "additionalProperties": false,
      "required": ["byok"],
      "properties": {
        "byok": { "$ref": "#/$defs/SemVerRange" },
        "nshRuntime": { "$ref": "#/$defs/SemVerRange" }
      }
    },
    "requires": { "type": "array", "uniqueItems": true, "maxItems": 16, "items": { "$ref": "#/$defs/HostCapabilityDependency" } },
    "optionalRequires": { "type": "array", "uniqueItems": true, "maxItems": 16, "items": { "$ref": "#/$defs/HostCapabilityDependency" } },
    "secrets": { "type": "array", "maxItems": 16, "items": { "$ref": "#/$defs/SecretDeclaration" } },
    "toolsets": { "type": "array", "maxItems": 8, "items": { "$ref": "#/$defs/ToolsetDeclaration" } },
    "operations": { "type": "array", "maxItems": 64, "items": { "$ref": "#/$defs/OperationDeclaration" } },
    "skills": { "type": "array", "maxItems": 16, "items": { "$ref": "#/$defs/SkillDeclaration" } },
    "reports": { "type": "array", "maxItems": 16, "items": { "$ref": "#/$defs/ReportDeclaration" } },
    "routines": { "type": "array", "maxItems": 8, "items": { "$ref": "#/$defs/RoutineDeclaration" } },
    "ui": { "$ref": "#/$defs/UiDeclaration" }
  },
  "$defs": {
    "LogicalId": { "type": "string", "minLength": 1, "maxLength": 32, "pattern": "^[a-z0-9]+(?:[_-][a-z0-9]+)*$" },
    "PluginId": {
      "type": "string",
      "minLength": 3,
      "maxLength": 48,
      "pattern": "^(?!(?:byok|host|system|watch|k8|rule|bot|remote)(?:[._-]|$))[a-z0-9]+(?:[_-][a-z0-9]+)*(?:\\.[a-z0-9]+(?:[_-][a-z0-9]+)*){1,7}$"
    },
    "SemVer": {
      "type": "string",
      "maxLength": 64,
      "pattern": "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$"
    },
    "SemVerRange": { "type": "string", "minLength": 1, "maxLength": 64, "pattern": "^[0-9A-Za-z.<>=~^* -]+$" },
    "SafeRelativePath": {
      "type": "string",
      "minLength": 3,
      "maxLength": 240,
      "pattern": "^\\./(?!(?:.*/)?(?:\\.|\\.\\.|CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:/|\\.|$))(?!.*//)(?!.*\\\\)[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$"
    },
    "HttpsHostPattern": {
      "type": "string",
      "minLength": 1,
      "maxLength": 253,
      "pattern": "^(?:\\*\\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
    },
    "EnvVarName": {
      "type": "string",
      "minLength": 1,
      "maxLength": 64,
      "pattern": "^(?!(?:PATH|HOME|USERPROFILE|NODE_OPTIONS|LD_PRELOAD|DYLD_[A-Z0-9_]*|BYOK_[A-Z0-9_]*)$)[A-Z][A-Z0-9_]*$"
    },
    "HostCapabilityDependency": {
      "type": "string",
      "enum": [
        "secretStore", "mcpHub", "skillSelection", "routines", "genUi", "dynamicNshpkgUi",
        "runtime.byokNode", "runtime.byokNodeTs", "runtime.uvPython",
        "officeEditors.excel", "officeEditors.word", "officeEditors.pdf"
      ]
    },
    "SecretDeclaration": {
      "type": "object",
      "additionalProperties": false,
      "required": ["key", "title"],
      "properties": {
        "key": { "$ref": "#/$defs/EnvVarName" },
        "title": { "type": "string", "minLength": 1, "maxLength": 128 },
        "description": { "type": "string", "maxLength": 256 },
        "required": { "type": "boolean", "default": true }
      }
    },
    "CredentialBinding": {
      "type": "object",
      "additionalProperties": false,
      "required": ["secret", "host", "placement"],
      "properties": {
        "secret": { "$ref": "#/$defs/EnvVarName" },
        "host": { "$ref": "#/$defs/HttpsHostPattern" },
        "placement": {
          "oneOf": [
            { "type": "object", "additionalProperties": false, "required": ["in", "name"], "properties": { "in": { "const": "header" }, "name": { "type": "string", "pattern": "^[A-Za-z0-9-]{1,64}$" }, "prefix": { "type": "string", "maxLength": 32 } } },
            { "type": "object", "additionalProperties": false, "required": ["in", "name"], "properties": { "in": { "const": "query" }, "name": { "type": "string", "pattern": "^[A-Za-z0-9_.-]{1,64}$" } } },
            { "type": "object", "additionalProperties": false, "required": ["in", "pointer"], "properties": { "in": { "const": "json-body" }, "pointer": { "type": "string", "maxLength": 128, "pattern": "^(?:/[A-Za-z0-9_.-]+)+$" } } }
          ]
        }
      }
    },
    "RequestShape": {
      "type": "object",
      "additionalProperties": false,
      "required": ["host", "methods", "pathPrefix"],
      "properties": {
        "host": { "$ref": "#/$defs/HttpsHostPattern" },
        "methods": { "type": "array", "minItems": 1, "uniqueItems": true, "items": { "enum": ["GET", "HEAD", "POST"] } },
        "pathPrefix": { "type": "string", "maxLength": 256, "pattern": "^/" }
      }
    },
    "RoutineSchedule": {
      "type": "object",
      "additionalProperties": false,
      "required": ["minute", "hour", "tz"],
      "properties": {
        "minute": { "type": "integer", "minimum": 0, "maximum": 59 },
        "hour": { "type": "integer", "minimum": 0, "maximum": 23 },
        "daysOfWeek": { "type": "array", "minItems": 1, "maxItems": 7, "uniqueItems": true, "items": { "enum": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] } },
        "dayOfMonth": { "type": "integer", "minimum": 1, "maximum": 31 },
        "month": { "type": "integer", "minimum": 1, "maximum": 12 },
        "tz": { "type": "string", "minLength": 1, "maxLength": 64 }
      },
      "not": { "required": ["daysOfWeek", "dayOfMonth"] },
      "dependentRequired": { "month": ["dayOfMonth"] }
    },
    "StdioPermissions": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "network": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "hosts": { "type": "array", "uniqueItems": true, "maxItems": 16, "items": { "$ref": "#/$defs/HttpsHostPattern" } }
          }
        },
        "filesystem": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "pluginData": { "type": "string", "enum": ["none", "read", "read-write"], "default": "none" },
            "taskWorkspace": { "type": "string", "enum": ["none", "read", "read-write"], "default": "none" }
          }
        },
        "limits": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "maxMemoryMb": { "type": "integer", "minimum": 32, "maximum": 1024, "default": 256 },
            "callTimeoutMs": { "type": "integer", "minimum": 1000, "maximum": 120000, "default": 30000 }
          }
        }
      }
    },
    "StdioToolsetDeclaration": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "transport", "runtime", "entry"],
      "properties": {
        "id": { "$ref": "#/$defs/LogicalId" },
        "label": { "type": "string", "minLength": 1, "maxLength": 128 },
        "transport": { "const": "stdio" },
        "runtime": { "type": "string", "enum": ["byok-node", "byok-node-ts", "uv-python"] },
        "entry": { "$ref": "#/$defs/SafeRelativePath" },
        "permissions": { "$ref": "#/$defs/StdioPermissions" },
        "credentials": { "type": "array", "maxItems": 16, "items": { "$ref": "#/$defs/CredentialBinding" } }
      },
      "allOf": [
        { "if": { "properties": { "runtime": { "const": "byok-node" } } }, "then": { "properties": { "entry": { "pattern": "\\.mjs$" } } } },
        { "if": { "properties": { "runtime": { "const": "byok-node-ts" } } }, "then": { "properties": { "entry": { "pattern": "\\.(?:ts|mts)$" } } } },
        { "if": { "properties": { "runtime": { "const": "uv-python" } } }, "then": { "properties": { "entry": { "pattern": "\\.py$" } } } }
      ]
    },
    "RemoteHttpToolsetDeclaration": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "transport", "url", "auth"],
      "properties": {
        "id": { "$ref": "#/$defs/LogicalId" },
        "label": { "type": "string", "minLength": 1, "maxLength": 128 },
        "transport": { "const": "http" },
        "url": {
          "type": "string",
          "maxLength": 512,
          "pattern": "^(?:https://[a-z0-9.-]+(?::\\d{1,5})?(?:/.*)?|http://(?:127\\.0\\.0\\.1|localhost):\\d{1,5}(?:/.*)?)$"
        },
        "auth": {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind"],
          "properties": {
            "kind": { "type": "string", "enum": ["none", "oauth-dcr", "bearer-secret"] },
            "secretKey": { "$ref": "#/$defs/EnvVarName" }
          },
          "if": { "properties": { "kind": { "const": "bearer-secret" } } },
          "then": { "required": ["secretKey"] }
        }
      }
    },
    "ToolsetDeclaration": {
      "oneOf": [{ "$ref": "#/$defs/StdioToolsetDeclaration" }, { "$ref": "#/$defs/RemoteHttpToolsetDeclaration" }]
    },
    "ReadOperationDeclaration": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "toolset", "tool", "description", "inputSchema", "effect"],
      "properties": {
        "id": { "$ref": "#/$defs/LogicalId" },
        "toolset": { "$ref": "#/$defs/LogicalId" },
        "tool": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[A-Za-z0-9_.-]+$" },
        "description": { "type": "string", "minLength": 1, "maxLength": 1024 },
        "inputSchema": { "$ref": "#/$defs/ToolInputSchema" },
        "effect": { "const": "read" },
        "label": { "type": "string", "minLength": 1, "maxLength": 128 },
        "scopeSummary": { "type": "string", "maxLength": 512 },
        "snapshotSource": { "type": "boolean", "default": false },
        "requests": { "type": "array", "maxItems": 8, "items": { "$ref": "#/$defs/RequestShape" } }
      }
    },
    "WriteOperationDeclaration": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "toolset", "tool", "description", "inputSchema", "effect", "confirmable"],
      "properties": {
        "id": { "$ref": "#/$defs/LogicalId" },
        "toolset": { "$ref": "#/$defs/LogicalId" },
        "tool": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[A-Za-z0-9_.-]+$" },
        "description": { "type": "string", "minLength": 1, "maxLength": 1024 },
        "inputSchema": { "$ref": "#/$defs/ToolInputSchema" },
        "effect": { "const": "write" },
        "confirmable": {
          "type": "object",
          "additionalProperties": false,
          "required": ["title", "risk", "recovery"],
          "properties": {
            "title": { "type": "string", "minLength": 1, "maxLength": 128 },
            "risk": { "type": "string", "enum": ["low", "medium", "high"] },
            "recovery": { "type": "string", "enum": ["confirm", "read-back"] },
            "idempotencyKeyField": { "type": "string", "minLength": 1, "maxLength": 64, "pattern": "^[A-Za-z_][A-Za-z0-9_]*$" },
            "readbackOperationId": { "$ref": "#/$defs/LogicalId" }
          },
          "if": { "properties": { "recovery": { "const": "read-back" } } },
          "then": { "required": ["idempotencyKeyField", "readbackOperationId"] }
        }
      }
    },
    "ToolInputSchema": {
      "description": "Root of an MCP tool input schema. Stage 1 checks the full document with checkResultSchema.",
      "type": "object",
      "required": ["type"],
      "properties": { "type": { "const": "object" } }
    },
    "OperationDeclaration": {
      "oneOf": [{ "$ref": "#/$defs/ReadOperationDeclaration" }, { "$ref": "#/$defs/WriteOperationDeclaration" }]
    },
    "SkillDeclaration": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "path"],
      "properties": {
        "id": { "$ref": "#/$defs/LogicalId" },
        "path": { "$ref": "#/$defs/SafeRelativePath" },
        "defaultForPluginRoutines": { "type": "boolean", "default": true }
      }
    },
    "ReportDeclaration": {
      "type": "object",
      "additionalProperties": false,
      "required": ["kind", "catalogId", "component"],
      "properties": {
        "kind": { "type": "string", "pattern": "^[a-z][a-z0-9_-]{0,31}$" },
        "catalogId": {
          "type": "string",
          "enum": [
            "aimpact-inc/gen-ui/standard/v1",
            "aimpact-inc/byok/data/v1",
            "aimpact-inc/fin-ui/finance/v1",
            "aimpact-inc/nsh-dev-ui/dev/v1"
          ]
        },
        "component": { "type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[A-Z][A-Za-z0-9]*$" },
        "label": { "type": "string", "minLength": 1, "maxLength": 128 }
      }
    },
    "RoutineDeclaration": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "title", "schedule", "prompt"],
      "properties": {
        "id": { "$ref": "#/$defs/LogicalId" },
        "title": { "type": "string", "minLength": 1, "maxLength": 128 },
        "schedule": { "$ref": "#/$defs/RoutineSchedule" },
        "prompt": { "type": "string", "minLength": 1, "maxLength": 4000 },
        "requiredSkills": { "type": "array", "uniqueItems": true, "maxItems": 16, "items": { "$ref": "#/$defs/LogicalId" } }
      }
    },
    "SlotName": {
      "type": "string",
      "enum": [
        "plugin.settings", "session.header.actions", "composer.toolbar",
        "chat.toolview", "workspace.panel", "sidebar.nav", "shell.overlay"
      ]
    },
    "A2UiSlotBinding": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "slot", "mode"],
      "properties": {
        "id": { "$ref": "#/$defs/LogicalId" },
        "slot": { "$ref": "#/$defs/SlotName" },
        "title": { "type": "string", "minLength": 1, "maxLength": 128 },
        "mode": { "const": "a2ui" },
        "whenOperation": { "$ref": "#/$defs/LogicalId" },
        "surfaceId": { "$ref": "#/$defs/LogicalId" },
        "catalogId": {
          "type": "string",
          "enum": [
            "aimpact-inc/gen-ui/standard/v1",
            "aimpact-inc/byok/data/v1",
            "aimpact-inc/fin-ui/finance/v1",
            "aimpact-inc/nsh-dev-ui/dev/v1"
          ]
        },
        "component": { "type": "string", "pattern": "^[A-Z][A-Za-z0-9]*$" },
        "propsPointer": { "type": "string", "maxLength": 128, "pattern": "^(?:/[A-Za-z0-9_.-]+)*$" }
      },
      "anyOf": [{ "required": ["surfaceId"] }, { "required": ["catalogId", "component"] }]
    },
    "BuiltinSlotBinding": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "slot", "mode", "widget", "whenArtifactMime"],
      "properties": {
        "id": { "$ref": "#/$defs/LogicalId" },
        "slot": { "const": "workspace.panel" },
        "title": { "type": "string", "minLength": 1, "maxLength": 128 },
        "mode": { "const": "builtin" },
        "whenArtifactMime": { "type": "string", "minLength": 3, "maxLength": 128, "pattern": "^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$" },
        "widget": { "type": "string", "enum": ["officers/excelrs-nsh", "officers/wordrs-nsh", "officers/pdfrs-nsh"] }
      }
    },
    "NshpkgSlotBinding": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "slot", "title", "mode", "entry", "entryView"],
      "properties": {
        "id": { "$ref": "#/$defs/LogicalId" },
        "slot": { "type": "string", "enum": ["workspace.panel", "sidebar.nav"] },
        "title": { "type": "string", "minLength": 1, "maxLength": 128 },
        "mode": { "const": "nshpkg" },
        "entry": { "$ref": "#/$defs/SafeRelativePath", "pattern": "\\.tsx$" },
        "entryView": { "type": "string", "pattern": "^[A-Z][A-Za-z0-9]*$" },
        "capabilities": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "host": {
              "type": "array",
              "uniqueItems": true,
              "items": { "type": "string", "enum": ["byok.slot.readState", "byok.slot.dispatchIntent", "byok.artifact.open"] }
            }
          }
        }
      }
    },
    "UiDeclaration": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "activationWizard": { "type": "boolean", "default": false },
        "surfacesPath": { "$ref": "#/$defs/SafeRelativePath", "pattern": "\\.a2ui\\.json$" },
        "slots": {
          "type": "array",
          "maxItems": 16,
          "items": {
            "oneOf": [
              { "$ref": "#/$defs/A2UiSlotBinding" },
              { "$ref": "#/$defs/BuiltinSlotBinding" },
              { "$ref": "#/$defs/NshpkgSlotBinding" }
            ]
          }
        }
      }
    }
  }
}
```
