# nsh-dev-ui 被动叶子组件目录扩充与 Host/NSH 双端装配规格（提案）

- **Schema Version**：archcontext.adr/v1
- **状态：待评审，未裁定。** 供 Phase A1/A2 评审。沿用 [PRD v1.0.2](2026-12-20-vertical-plugin-creator-mode-prd.md) 的叶子边界和[清单提案](2026-12-20-plugin-manifest-loader-proposal.md)的 Host 授权规则。本次补充历史兼容、语义校验与双端验收。第二轮修订：组件改为按两个试点插件选定的候选，dev-ui 不承诺数值核验，ReviewChecklist 与 AuditScore 改为单字段表达状态与得分，Schema 上限收紧到资源预算以内。评审通过后迁入 `docs/adr/`。
- **权威文本与编号**：本文件是本提案的唯一权威文本。Google Docs 中的对应文档题为 ADR-0093，只作参考，二者冲突时以本文为准，修订只在本仓库进行。评审期间不占用 ADR 编号，裁定后迁入 `docs/adr/` 时再分配。与 [#3161](https://github.com/aimpact-inc/byok-sdk/issues/3161) 的关系见 PRD 文首。
- **适用范围**：component.desktop.nsh-app、component.desktop.host、capability.desktop.desktop-bot-app
- 基线为 byok-sdk@a4ee89f、nsh-dev-ui@0.7.0 与 [ADR-0089](../adr/ADR-0089-gen-ui-rust-core-and-native-renderer.md) D2/D4。PRD v1.0.2 §4.1 提供 Phase A 清单样例。

## 1. 背景与源码盘点结论

PRD v1.0 已拍板将对话式 Creator Mode 前移至 Phase A（零 byok-shell Rust 子视图改动），依靠 GenUiDomainUiPlugin + TsxLeafCatalogImplementation 承载垂直插件视图。经逐文件扫描 aimpact-inc/nsh-dev-ui@0.7.0 全量 34 个顶层模块（55 个核心导出 + 56 个 `dev-ui/extended` 导出），确认：

1. **现状缺口**：[src/catalog.tsx](https://github.com/aimpact-inc/nsh-dev-ui/blob/main/src/catalog.tsx) 与 [src/catalog.json](https://github.com/aimpact-inc/nsh-dev-ui/blob/main/src/catalog.json)（`catalogId: "aimpact-inc/nsh-dev-ui/dev/v1"`）当前仅导出了 `CodeSample` 1 个组件。
2. **现成可复用的无状态组件充足**：`trace.tsx`、`activity.tsx`、`output.tsx`、`content.tsx`、`extended/edit.tsx`、`review.tsx`、`data.tsx`、`extended/controls.tsx` 与 `extended/work.tsx` 中已具备完整覆盖 PRD §5.1 候选方向的纯 TSX 组件，且模块顶层存在 **0 处可变单例**。
3. **被动表面红线（Passive-Only Invariant）**：`src/catalog.tsx` 明确规定 `"Only passive content belongs in model-produced surfaces"`，且 `<GenUiSurface>` 渲染期不替 TSX 叶子组件做 Schema 校验——每个叶子渲染器必须在运行时自行做严格 Props 类型断言，非法数据通过同步 `throw new Error(...)` 触发宿主单块级 `renderFallback`，绝不引起整页崩溃，也绝不从模型 JSON 接收任何 `Action`、`onApprove`、`onChange` 等可执行回调或密码输入框（遵守 [ADR-0053](../adr/ADR-0053-chat-dynamic-widgets.md) I1）。

## 2. 现有 111 组件向 dev-ui/catalog 的精确映射与裁剪矩阵

保留 aimpact-inc/nsh-dev-ui/dev/v1 作为目录标识。除已有 CodeSample 外，下表 10 个新增组件均为候选：A1 只实现两个试点插件实际用到的组件，功能重叠的组件（TraceSummary 与 ExecutionSteps、AnnotatedFiles 与 CodeDiff）先只选一个，其余按需进入后续批次。模型只提供展示数据。组件本地状态仅用于阅读，如展开、折叠与切换文件。

| 候选优先级 | Catalog 组件名 | 复用的 nsh-dev-ui 真实源码与函数 | 剥离的回调与裁剪约束 | 典型垂直插件场景 |
|---|---|---|---|---|
| 基线 | CodeSample | src/content.tsx -> CodeBlock | 保持现有 sourceCode + codeLanguage 与宿主注入 copy 能力 | 规则片段、SQL/公式示例 |
| P0 | TraceSummary | src/trace.tsx -> TraceView | 不传 onInspect（仅保留父 Span 本地折叠信号 open）；树深固定上限 2 层防递归栈溢出 | Agent 多步调用耗时、RAG 检索链路审计 |
| P0 | ExecutionSteps | src/activity.tsx -> StepTimeline | 不传 onStep（退化为无 role="button" 的纯状态列表）；复用 10 种标准 RunState | 研发运维 SOP 执行轨迹、核验流水线进度 |
| P0 | TerminalLog | src/output.tsx -> TerminalStream | 剥离顶层 controls 与 CommandOutput.actions；本地 moreLabel / lessLabel 由宿主按语言注入 | 测试输出、脚本批处理日志、对账回执流 |
| P0 | CodeDiff | src/content.tsx -> FileChange + DiffViewer | 复用原生 nsh/base DiffView；强制 height 夹紧在 120..480 px 区间防撑爆消息流 | 代码补丁审阅、法务合同条款修订比对 |
| P0 | AnnotatedFiles | src/extended/edit.tsx -> CodeViewer | 不传 onSelect 外部回调（保留本地切换文件 Chip 与点击行查看 note 批注的纯阅读信号） | 财报附注逐行批注、合规风险点定位 |
| P0 | ReviewChecklist | src/review.tsx -> PlanReview | 不传 edit 与 actions（强制走只读分支，永不渲染 Input 文本框） | 财务三表勾稽检查单、投研合规准出项 |
| P0 | MetricCards | src/data.tsx -> StatCards | 不传 periods: Action[]；保留 stats 数值、delta、trend 与 48px 内联 LineChart 趋势线 | 非金融通用运营指标、风控阈值看板 |
| P0 | AuditScore | src/data.tsx -> HealthScore | 不传 next: Action；保留 Canvas 环形评分与本地点击展开 factors 薄弱项诊断 | 合同健康度评分、供应商风险综合评级 |
| P1 | StageProgress | src/extended/controls.tsx -> Progress | 不传 action: Action；保留阶段总进度条与多维配额 meters（含 warnAt 告警色切换） | 批量任务进度、配额与阈值水位监控 |
| P1 | StructuredDetails | src/extended/work.tsx -> DetailsPanel | 不传 copy: ButtonAction 与 DetailRow.select；仅保留分组折叠、value 文本与 Badge 标签组 | 案件/项目档案卡、标的要素结构化摘要 |

### 后续编辑器与永久保留给宿主的界面

以下现有组件因持有复杂双向编辑会话、自由画布手势或宿主专属安全审批语义，禁止暴露给 GenUI A2UI 目录：

- **宿主安全专属（永不下放给模型或第三方插件假冒）**：`PermissionGate`（`src/review.tsx`）、`ApprovalQueue`（`src/runs.tsx`）、`SignIn` / `PaymentForm`（`src/extended/account.tsx`）。
- **双向有状态编辑器与自由画布（留待 Phase B 子 AppView .nshpkg 按证据解锁）**：`Workflow` / `Whiteboard` / `Diagram`（`src/board.tsx`）、`WorkflowEditor` / `WhiteboardTemplate`（`src/templates.tsx`）、`AutomationCanvas`（`src/extended/canvas.tsx`）、`RichTextEditor` / `DraftReview` / `RewriteToolbar`（`src/extended/edit.tsx`）、`TaskTable` / `AccountTable`（`src/extended/work.tsx`）。

## 3. 双端装配与五项交付要求

每个叶子组件须有同源 Schema、跨字段语义校验、渲染时守卫、单块降级和测试夹具。Host 先校验，NSH 在渲染前复核。两端使用相同样例与错误路径，流式内容在完整块到达后判定。

### 3.1 nsh-dev-ui 侧（dev-ui@0.8.0 升级接口）

扩展 `src/catalog.tsx` 的 `DevCatalogOptions`，将所有界面固定文案（如展开日志、行号标签、最弱项标签）交由宿主按 `RoleLocale` 本地化注入，不在模型 JSON 中混入 UI 按钮文案：

```ts
import type { TsxLeafCatalogImplementation } from "nsh-gen-ui";
import type { CopyAction } from "./conversation.tsx";

export const DEV_CATALOG_ID = "aimpact-inc/nsh-dev-ui/dev/v1" as const;

export interface DevCatalogLabels {
  readonly sampleLabel: string;
  readonly moreLinesLabel: string;
  readonly lessLinesLabel: string;
  readonly linePrefixLabel: string;
  readonly unchangedLineLabel: string;
  readonly weakestFactorLabel: string;
}

export interface DevCatalogOptions extends DevCatalogLabels {
  readonly copy?: CopyAction;
}

export declare function devCatalog(options: DevCatalogOptions): TsxLeafCatalogImplementation;
```

### 3.2 byok-sdk Host 侧（src/host/genui/dev-assembly.ts）

1. Host 从同一份目录定义生成注册数据，供 render_widget、dynamic_report.v2 和 Creator 离线自省使用。拆分组件 Schema 时保留根 $defs 和引用上下文。先根据 component 分派，再校验对应子 Schema，禁止将整个目录当作 Props 校验器。校验失败返回组件名、JSON Pointer 和原因，不复制原始内容。
2. dev-ui 组件不承诺数值核验：MetricCards 的 value 是展示字符串，无法与快照数值可靠比对，因此 MetricCards 和 AuditScore 只显示数据来源说明（插件结果标注“来源：插件”），不显示已核验标识。需要核验的数值改用 fin-ui 快照组件，由 Host 按清单提案 D3 绑定同任务 snapshotRef。模拟预演必须标示为样例，不能进入正式证据链。

### 3.3 byok-sdk NSH 桌面端（nsh-app/src/features/conversation/genui/dev-assembly.tsx）

新增独立可选装配模块 `dev-assembly.tsx`（与 `finance-assembly.tsx` 并列，通过 `registerGenUiDomainPlugin` 挂载）：

- **bodyHeight(component) 高度预算**：对 `TerminalLog`、`CodeDiff`、`AnnotatedFiles`、`TraceSummary` 返回受控滚动容器高度类（如 `"h-64"` / `"h-72"`），避免长日志撑爆对话消息卡片；
- **renderFallback(payload, locale) 单块优雅降级**：当模型生成的某个字段缺失或超出运行时守卫导致叶子渲染器抛错时，渲染带组件标题与本地化降级提示（`t("genui.blockDegraded")`）的静态卡片，不影响会话内其他消息与右侧 `Inspector.tsx`；
- MetricCards、AuditScore、ReviewChecklist 和 ExecutionSteps 使用同一份已校验数据生成 DataTableModel。详情、CSV 和打印保留来源、单位与降级说明。缺失证据不得在导出时变为已核验。

### 3.4 跨字段校验与资源预算

- StageProgress 要求 0 ≤ step \< steps.length，当前值介于 0 与当前步骤的 total 之间，各 meter 的 value 和 warnAt 不得超过 max。TraceSummary 要求整棵树 ID 唯一、最多两层，子区间位于父区间内。ExecutionSteps 和 StructuredDetails 在各列表内检查 ID 唯一。
- AuditScore 的分项得分写成 score 对象，points 与 maximum 必须同时出现，且 0 ≤ points ≤ maximum。MetricCards 的 values 可省略，单个指标只显示数值；提供时至少两个有限数值，每个指标 ID 唯一。ReviewChecklist 每项只有一个 status（pending、working、retrying、done、skipped、failed），不再出现互相冲突的勾选状态。
- AnnotatedFiles 的文件 ID 唯一。TerminalLog、AnnotatedFiles 和 CodeDiff 在渲染前按整个组件累计 UTF-8 字节数。建议初始上限为每块 512 KiB，超过时仅显示摘要并说明原因。Schema 上限按此预算收紧：TerminalLog 最多 8 条、每条 100 行、每行 512 字符；AnnotatedFiles 最多 4 个文件、每个 200 行，代码与批注各 256 字符，纯 ASCII 内容的理论最大值约 400 KiB。多字节文本仍可能超出，由字节预算拒绝并返回超出的字节数，供模型缩减后重试。CodeDiff 的高度范围为 120–480 px，越界输入由 Host 拒绝，渲染层另作防御性夹紧。

### 3.5 旧卡片与目录版本

- 0.7.0 的 CodeSample 没有限制 sourceCode 最大长度。新输入执行附录的 65,536 字符上限。读取既有成果时按持久化的目录修订或生成版本识别，超限降级为有长度提示的纯文本摘要，原始成果保持不变。未知组件、缺失目录或已卸载插件也走单块降级，不执行遗留动作。
- 保持 v1 的条件是已有成果可读，旧调用方仍能构造目录。新增标签由宿主包装层补齐本地化默认值。改变既有字段含义或无法安全降级时发布新目录主版本，并给出迁移夹具。

## 4. 无头验收与回归夹具要求

1. 每个进入批次的组件均需通过合法最小值、上下界、非法类型、跨字段冲突、单块回退和重复挂载清理测试。共享夹具逐条比较 Host 预检、NSH 运行时及导出结果。校验失败时相邻卡片和 Inspector 保持可用。
2. 必测反例包括仅有一步却传 step=2、重复 Span ID、子区间溢出、分项得分超过满分、未知的 status 值、只有一个点的 values、总字节预算超限、dev-ui 卡片带已核验标识。CodeSample 覆盖 65,536 与 65,537 字符，区分新建拒绝与历史降级。
3. 发布前在有、无 dev-ui 的构建中验证可选装配。运行硬化无头 nsh test 与 Gate P4，核对 capabilities.expected.json 无新增权限。记录三个平台的渲染、导出和旧成果回读结果。
4. nsh-dev-ui CI 增加无状态检查：扫描 src/ 各模块顶层的 signal、computed、context、Map、Set 与可变 let 单例，发现即失败。PRD 8.1 的人工审计结论由这条检查持续维护，Phase B 按需打包依赖它。

## 5. 附录：dev-ui.catalog.json（Draft 2020-12 权威定义）

组件顶层属性若与 gen-ui 标准目录同名，必须沿用标准目录的 schema，否则 gen-ui 的 `checkPropNames` 拒绝整份目录。因此顶层的 `title` 与 `label` 只要求 `minLength: 1`，不再设 128 字符上限；嵌套在 `$defs` 内的同名字段不受此约束。dev-ui 0.8.0（aimpact-inc/nsh-dev-ui#21）已按此发布 StructuredDetails。TerminalLog.entries 以及 StageProgress 的 state、value、message 与标准目录同名但 schema 不同，这些组件上线前须改名。

```json
{
"$schema": "https://json-schema.org/draft/2020-12/schema",
"protocolVersion": "1.0",
"catalogId": "aimpact-inc/nsh-dev-ui/dev/v1",
"title": "Developer, audit, and workflow passive leaf surfaces",
"components": {
"CodeSample": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "CodeSample" },
"sourceCode": { "type": "string", "minLength": 1, "maxLength": 65536 },
"codeLanguage": { "type": "string", "minLength": 1, "maxLength": 64 }
},
"required": ["component", "sourceCode"]
},
"TraceSummary": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "TraceSummary" },
"title": { "type": "string", "minLength": 1 },
"slowAfterSeconds": { "type": "number", "minimum": 0.1, "maximum": 300 },
"spans": { "type": "array", "minItems": 1, "maxItems": 64, "items": { "$ref": "#/$defs/TraceSpan" } }
},
"required": ["component", "title", "spans"]
},
"ExecutionSteps": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "ExecutionSteps" },
"label": { "type": "string", "minLength": 1 },
"steps": { "type": "array", "minItems": 1, "maxItems": 32, "items": { "$ref": "#/$defs/StepItem" } }
},
"required": ["component", "label", "steps"]
},
"TerminalLog": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "TerminalLog" },
"cwd": { "type": "string", "minLength": 1, "maxLength": 256 },
"tail": { "type": "integer", "minimum": 1, "maximum": 50, "default": 6 },
"status": { "$ref": "#/$defs/StatusBadge" },
"entries": { "type": "array", "minItems": 1, "maxItems": 8, "items": { "$ref": "#/$defs/TerminalEntry" } }
},
"required": ["component", "cwd", "entries"]
},
"CodeDiff": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "CodeDiff" },
"path": { "type": "string", "minLength": 1, "maxLength": 256 },
"added": { "type": "integer", "minimum": 0 },
"removed": { "type": "integer", "minimum": 0 },
"before": { "type": "string", "maxLength": 65536 },
"after": { "type": "string", "maxLength": 65536 },
"language": { "type": "string", "minLength": 1, "maxLength": 64 },
"layout": { "type": "string", "enum": ["unified", "split"], "default": "unified" },
"height": { "type": "integer", "minimum": 120, "maximum": 480, "default": 220 }
},
"required": ["component", "before", "after"]
},
"AnnotatedFiles": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "AnnotatedFiles" },
"files": { "type": "array", "minItems": 1, "maxItems": 4, "items": { "$ref": "#/$defs/AnnotatedCodeFile" } }
},
"required": ["component", "files"]
},
"ReviewChecklist": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "ReviewChecklist" },
"title": { "type": "string", "minLength": 1 },
"phase": { "type": "string", "enum": ["review", "running", "done"], "default": "done" },
"note": { "type": "string", "maxLength": 512 },
"items": { "type": "array", "minItems": 1, "maxItems": 32, "items": { "$ref": "#/$defs/ChecklistItem" } }
},
"required": ["component", "title", "items"]
},
"MetricCards": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "MetricCards" },
"compare": { "type": "string", "maxLength": 128 },
"stats": { "type": "array", "minItems": 1, "maxItems": 8, "items": { "$ref": "#/$defs/StatCardItem" } }
},
"required": ["component", "stats"]
},
"AuditScore": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "AuditScore" },
"score": { "type": "number", "minimum": 0, "maximum": 100 },
"label": { "type": "string", "minLength": 1 },
"change": { "type": "string", "maxLength": 64 },
"verdict": { "type": "string", "maxLength": 256 },
"factors": { "type": "array", "minItems": 1, "maxItems": 16, "items": { "$ref": "#/$defs/ScoreFactorItem" } }
},
"required": ["component", "score", "label", "factors"]
},
"StageProgress": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "StageProgress" },
"title": { "type": "string", "minLength": 1 },
"state": { "type": "string", "enum": ["indeterminate", "running", "paused", "error", "complete"] },
"step": { "type": "integer", "minimum": 0, "maximum": 31 },
"value": { "type": "number", "minimum": 0 },
"message": { "type": "string", "maxLength": 256 },
"steps": {
"type": "array",
"minItems": 1,
"maxItems": 32,
"items": {
"type": "object",
"additionalProperties": false,
"required": ["label", "total"],
"properties": {
"label": { "type": "string", "minLength": 1, "maxLength": 128 },
"total": { "type": "number", "exclusiveMinimum": 0 },
"unit": { "type": "string", "maxLength": 32 }
}
}
},
"meters": {
"type": "array",
"maxItems": 8,
"items": {
"type": "object",
"additionalProperties": false,
"required": ["label", "value", "max"],
"properties": {
"label": { "type": "string", "minLength": 1, "maxLength": 128 },
"value": { "type": "number", "minimum": 0 },
"max": { "type": "number", "exclusiveMinimum": 0 },
"warnAt": { "type": "number", "minimum": 0 },
"note": { "type": "string", "maxLength": 128 }
}
}
}
},
"required": ["component", "title", "state", "steps", "step", "value"]
},
"StructuredDetails": {
"type": "object",
"additionalProperties": false,
"properties": {
"component": { "const": "StructuredDetails" },
"title": { "type": "string", "minLength": 1 },
"kind": { "type": "string", "maxLength": 64 },
"sections": {
"type": "array",
"minItems": 1,
"maxItems": 12,
"items": {
"type": "object",
"additionalProperties": false,
"required": ["id", "label", "rows"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"label": { "type": "string", "minLength": 1, "maxLength": 128 },
"collapsed": { "type": "boolean" },
"rows": {
"type": "array",
"minItems": 1,
"maxItems": 32,
"items": {
"type": "object",
"additionalProperties": false,
"required": ["id", "label"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"label": { "type": "string", "minLength": 1, "maxLength": 128 },
"detail": { "type": "string", "maxLength": 256 },
"value": { "type": "string", "maxLength": 256 },
"tags": { "type": "array", "maxItems": 8, "items": { "type": "string", "minLength": 1, "maxLength": 48 } }
}
}
}
}
}
}
},
"required": ["component", "title", "sections"]
}
},
"$defs": {
"RunState": {
"type": "string",
"enum": ["idle", "thinking", "reading", "paused", "retrying", "queued", "working", "waiting", "completed", "failed"]
},
"StatusBadge": {
"type": "object",
"additionalProperties": false,
"required": ["state", "label"],
"properties": {
"state": { "$ref": "#/$defs/RunState" },
"label": { "type": "string", "minLength": 1, "maxLength": 64 },
"meta": { "type": "string", "maxLength": 64 }
}
},
"StepItem": {
"type": "object",
"additionalProperties": false,
"required": ["id", "title", "status"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"title": { "type": "string", "minLength": 1, "maxLength": 256 },
"detail": { "type": "string", "maxLength": 512 },
"status": { "$ref": "#/$defs/StatusBadge" }
}
},
"TraceSpanChild": {
"type": "object",
"additionalProperties": false,
"required": ["id", "label", "start", "duration", "kind"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"label": { "type": "string", "minLength": 1, "maxLength": 128 },
"detail": { "type": "string", "maxLength": 256 },
"start": { "type": "number", "minimum": 0 },
"duration": { "type": "number", "minimum": 0 },
"kind": { "type": "string", "enum": ["model", "tool", "app", "agent", "retrieval"] },
"tokens": { "type": "integer", "minimum": 0 },
"failed": { "type": "boolean" },
"retry": { "type": "boolean" }
}
},
"TraceSpan": {
"type": "object",
"additionalProperties": false,
"required": ["id", "label", "start", "duration", "kind"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"label": { "type": "string", "minLength": 1, "maxLength": 128 },
"detail": { "type": "string", "maxLength": 256 },
"start": { "type": "number", "minimum": 0 },
"duration": { "type": "number", "minimum": 0 },
"kind": { "type": "string", "enum": ["model", "tool", "app", "agent", "retrieval"] },
"tokens": { "type": "integer", "minimum": 0 },
"failed": { "type": "boolean" },
"retry": { "type": "boolean" },
"children": { "type": "array", "maxItems": 32, "items": { "$ref": "#/$defs/TraceSpanChild" } }
}
},
"TerminalLine": {
"oneOf": [
{ "type": "string", "maxLength": 512 },
{
"type": "object",
"additionalProperties": false,
"required": ["text", "tone"],
"properties": {
"text": { "type": "string", "maxLength": 512 },
"tone": { "type": "string", "enum": ["ok", "warning", "error"] }
}
}
]
},
"TerminalEntry": {
"oneOf": [
{
"type": "object",
"additionalProperties": false,
"required": ["id", "command", "status", "lines"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"command": { "type": "string", "minLength": 1, "maxLength": 256 },
"status": { "$ref": "#/$defs/StatusBadge" },
"exitCode": { "type": "integer" },
"lines": { "type": "array", "maxItems": 100, "items": { "$ref": "#/$defs/TerminalLine" } }
}
},
{
"type": "object",
"additionalProperties": false,
"required": ["id", "kind", "label"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"kind": { "type": "string", "enum": ["note", "edit"] },
"label": { "type": "string", "minLength": 1, "maxLength": 128 },
"detail": { "type": "string", "maxLength": 256 }
}
}
]
},
"AnnotatedCodeFile": {
"type": "object",
"additionalProperties": false,
"required": ["id", "label", "lines"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"label": { "type": "string", "minLength": 1, "maxLength": 256 },
"detail": { "type": "string", "maxLength": 256 },
"lines": {
"type": "array",
"minItems": 1,
"maxItems": 200,
"items": {
"type": "object",
"additionalProperties": false,
"required": ["code"],
"properties": {
"code": { "type": "string", "maxLength": 256 },
"changed": { "type": "boolean" },
"note": { "type": "string", "maxLength": 256 }
}
}
}
}
},
"ChecklistItem": {
"type": "object",
"additionalProperties": false,
"required": ["id", "title", "status"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"title": { "type": "string", "minLength": 1, "maxLength": 256 },
"status": { "type": "string", "enum": ["pending", "working", "retrying", "done", "skipped", "failed"] },
"detail": { "type": "string", "maxLength": 512 }
}
},
"StatCardItem": {
"type": "object",
"additionalProperties": false,
"required": ["id", "label", "value"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"label": { "type": "string", "minLength": 1, "maxLength": 128 },
"detail": { "type": "string", "maxLength": 128 },
"value": { "type": "string", "minLength": 1, "maxLength": 64 },
"delta": { "type": "string", "maxLength": 64 },
"trend": { "type": "string", "enum": ["up", "down"] },
"values": { "type": "array", "minItems": 2, "maxItems": 64, "items": { "type": "number" } }
}
},
"ScoreFactorItem": {
"type": "object",
"additionalProperties": false,
"required": ["id", "label"],
"properties": {
"id": { "type": "string", "minLength": 1, "maxLength": 64 },
"label": { "type": "string", "minLength": 1, "maxLength": 128 },
"detail": { "type": "string", "maxLength": 256 },
"figure": { "type": "string", "maxLength": 64 },
"score": {
"type": "object",
"additionalProperties": false,
"required": ["points", "maximum"],
"properties": {
"points": { "type": "number", "minimum": 0 },
"maximum": { "type": "number", "exclusiveMinimum": 0 }
}
},
"onTrack": { "type": "boolean" }
}
}
}
}
```
