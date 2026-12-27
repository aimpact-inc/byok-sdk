---
schemaVersion: archcontext.adr/v1
title: 生成式 UI 改用 A2UI v1.0：开源 gen-ui 渲染包、Host 绑定 profile 与可插拔目录
decidedAt: 2026-12-09
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
  - module.sdk.protocol
---

# ADR-068：生成式 UI 改用 A2UI v1.0

> **被 [ADR-0095](./ADR-0095-web-sourced-figures.md) 修订 D3.3、D3.6 与 §4**（2026-12-27，[#3614](https://github.com/aimpact-inc/byok-sdk/pull/3614)，尚未实现）：可信来源增加 `web-evidence`，只用于独立目录 `aimpact-inc/fin-ui/finance-web/v1`。回显输入的工具仍不得登记。

> **[ADR-0090](./ADR-0090-one-answer-one-object.md) 补充 D2**（2026-12-15，[#3275](https://github.com/aimpact-inc/byok-sdk/issues/3275)）：`card` / `report` 两种准入呈现不变；准入之后对话里怎么摆（动作卡、行内、收进研报、本轮数据）由 Host 按 Turn 判定。

> **来源与追踪**：[#2968](https://github.com/aimpact-inc/byok-sdk/issues/2968)。评估与探针见 [A2UI 评估记录](../researches/2026-12-09-2968-a2ui-genui-evaluation.md)（[#2969](https://github.com/aimpact-inc/byok-sdk/pull/2969)，下称「评估」）。
> **承接与修订**：[ADR-052](./ADR-0052-desktop-native-ui-nsh-mixed.md) §4 的归属规则、[ADR-053](./ADR-0053-chat-dynamic-widgets.md)、[ADR-056](./ADR-0056-desktop-dynamic-reports.md)、[ADR-061](./ADR-0061-nsh-kline-chart.md) D5、[ADR-062](./ADR-0062-report-patches.md)。逐条处置见 §3。本 ADR 的 O2（校验与渲染层核心实现语言）与 §5 Rust 排除条目已由 [ADR-0089](./ADR-0089-gen-ui-rust-core-and-native-renderer.md) 修订。
> **签核记录**：Owner 于 2026-12-09 批准 §6 全部建议（O1–O4 均按「建议」列裁定），按 D9 分片实施。council 意见已并入本稿：
> - 第 1 轮（2026-12-09，carbon 与 astra）：修正重试路径、读取语义与无迁移器的依据；补 D3 的绑定漏洞、S0 的可观察门槛和 §3 的逐条处置。
> - 第 2 轮（2026-12-09，fable）：profile 声明改放进 A2UI 自己的扩展字段；来源认证改由应用提供 resolver；补无障碍文本、子路径、文字字段函数、模型通道允许清单、标的身份等漏洞；补 S0b 的门槛，并定下未知块的处理机制。
> - [#2970](https://github.com/aimpact-inc/byok-sdk/pull/2970) 上关于换修订时保留读者筛选的评论，写入 D2 与 D6。
> - 2026-12-10：S0b 未通过（[#2973](https://github.com/aimpact-inc/byok-sdk/issues/2973)，[S0b 模型面测量记录](../researches/2026-12-10-2968-s0b-model-surface.md)），按 D8 O1 改为 (b)。
>
> 本文对现有实现的陈述以 `main @ 2baa92121` 为基线，ADR 原文与代码不一致时以代码为准。

## 1. 背景

公版桌面应用的生成式 UI 用的是自己的契约：
- ADR-053 规定 `render_widget`，目录有 13 个 base 组件和 13 个 finance 组件（`examples/desktop-bot-app/src/widgets/spec.ts:191-249,325-476`）。
- ADR-056 与 ADR-062 规定多块研报的布局层 L1，以 `@byok-sdk/protocol/report-layout` 发布。AiphaBee 在三处消费它：云端 Worker（`/ask`、`BotConversationDO`）、Web 画布、基于公版的定制桌面版（ADR-062 D7）。
- 渲染层在 `nsh-app/src/features/conversation/{widgets,reports,finance}`，不含测试与夹具共 3,363 行，直接依赖 `store.ts`、`brand.config.ts`、`i18n.ts` 和应用的 `ui/`。

Owner 要把生成式 UI 做成可复用的 NSH 包并开源，给 Owner 自己的其他项目和外部开发者共用。
- **包的位置**：[aimpact-inc/gen-ui](https://github.com/aimpact-inc/gen-ui)，Apache-2.0，与 A2UI、NSH 的许可证一致。
- **已知的两个独立消费者**：公版桌面应用，和 AstroZi 的命理应用。AstroZi 的 NSH 组件 `@iching/ui`、`@iching/bazi-ui` 目前在 `astrozi-ai/bazi`，之后迁到 `astrozi-ai/mingli-ui` 与 `astrozi-ai/fengshui-ui`。
- **外部使用者**：开源后，使用者会带着自己的 Agent 和自己的目录来，不一定有我们的 Host，也不一定在意数字来源。

评估的结论（评估 §1–§7）：
- A2UI v1.0 的「一份协议、各平台原生渲染器、一致性测试套件、版本独立的目录」与 NSH 相符，A2UI 还没有 NSH 渲染器。
- A2UI 协议本身不能保证模型写的数字进不了数据组件：几乎所有值都可以填字面值，模型也能写数据模型（评估 §2）。这一保证要靠 Host 一侧的规则补上。
- `@a2ui/web_core` 0.17.0 在 `nsh test` 的加固环境下能处理 v1.0 消息，并按目录拒收字面值。它的 release 包有 331.5 KB，带 zod 3；公版与 AiphaBee 用 zod 4（评估 §3）。
- json-render 的价值主要在 JS 框架渲染器，NSH 用不上（评估 §4）。

## 2. 决定

### D1. 分层与原则

| 层 | 内容 | 权威 | 谁会用 |
|---|---|---|---|
| A2UI v1.0 | 协议、消息、目录格式、扩展字段 | 上游 a2ui-project，不分叉 | 所有人 |
| gen-ui 渲染层 | A2UI v1.0 的 NSH 渲染器与 gen-ui 标准目录 | gen-ui | 所有 NSH 使用者 |
| gen-ui Host 入口 | 严格的 v1.0 准入校验，可选的 Host 绑定 profile（D3） | gen-ui | 需要校验或数字来源保证的 Host |
| 领域目录 | 组件 schema 与 profile 声明、组件实现、快照校验 | 各领域仓库（D5） | 按需注册 |
| 应用 | 模型面工具、来源 resolver、可信来源、证据、禁词、存储、目录政策 | 各应用 | — |

原则：
- **在 A2UI 上扩展，不分叉。** 线路、消息和目录格式照 A2UI v1.0。我们需要的额外语义写在 A2UI 规定的扩展字段里（`ComponentDefinition.metadata.extensions`，`a2ui:specification/v1_0/json/catalog_definition.json:259`；`a2ui_protocol.md:1647`），键名带组织前缀，例如 `com_aimpact_genui`。合规的渲染器必须忽略不认识的扩展键，所以别的 A2UI 渲染器照样能读我们的目录。规则在两个消费者上验证后，向上游提扩展提案，届时只需改键名。
- **gen-ui 是通用的。** 渲染层完整支持 A2UI v1.0 的语义，包括双向绑定、函数和多目录 surface。gen-ui 不依赖 byok-sdk，也不内置金融、命理或 MCP 的概念。
- **限制属于应用。** D3 的 profile 由 Host 选择启用。数据从哪里来、哪些来源可信由应用决定。D4 的组件与函数排除是 byok-sdk 桌面版的目录政策，别的应用可以装不同的目录。
- **Host 是唯一的授权点。** 一个 surface 的每次创建或修改，都要先经 Host 的准入检查，再提交。

### D2. 线路：A2UI v1.0

- **一个条目一个 surface。** transcript 里的每个生成式 UI 条目对应一个 surface。Host 保存它的权威状态：组件表、绑定、块尝试和 `rev`。
- **两种呈现。** 条目带 Host 记录的 `presentation`：
  - `card`：今天的 widget。在 transcript 里内联，固定高度，有自己的上限与配额；
  - `report`：今天的研报。transcript 只放不超过 2 KiB 的摘要信封，打开后才读完整 surface；块按自然高度显示，可导出。
  - 两种呈现的上限、配额与允许的组件分开计算（ADR-053 D6，ADR-056 D5/D6）。
- **读取当前修订。**
  - 渲染层按 `(botId, itemKey)` 读条目。Host 返回当前已提交 `rev` 的完整快照：一条 `createSurface`，内联 `components` 与 `dataModel`（`a2ui:specification/v1_0/json/agent_to_renderer.json:38-45`）。今天的读取也只传 `botId` 与 `itemKey`，返回当前行（`examples/desktop-bot-app/nsh-app/src/store.ts:1370-1380`）。Host 不保留历史修订。
  - 渲染层只接受比它已挂载的 `rev` 更新的结果。比条目投影还旧的结果丢弃，等投影更新后再读，不立即重试，所以投影滞后时不会循环重读。
- **surface 的生命周期。**
  - 同一 `surfaceId` 再次 `createSurface` 是 `INTEGRITY_ERROR`（`a2ui_protocol.md:178`），所以 A2UI 层的 `surfaceId` 由条目 id 与 `rev` 组成，例如 `w12.r3`。
  - 同一 `rev` 再读一次时不重建 surface。条目卸载（离开视口被回收、关闭详情）时，gen-ui 发出 `deleteSurface`，再挂载时重新创建。
  - NSH 节点以 `(itemKey, componentId)` 为 key 原位更新，所以 K 线的缩放与十字线、标签页和焦点在换 `rev` 时都留着。固定高度的卡片在 `List` 里高度不变（ADR-053 D2）。
- **读者状态独立于 surface。**
  - 筛选、标签页、草稿这些读者状态，由 gen-ui 存在 surface 之外，以 `(botId, itemKey, 组件 id)` 为键，不随 `surfaceId` 消失。
  - 每次挂载新 `rev`，都按新快照重新校验：选项仍然存在就保留，被移除的才回到默认值。
  - 读者状态不回传 Host，也不跨条目共享。
  - 例：读者把筛选切到「季度」后，单块重试产生新 `rev`，画面与打印仍是季度；下一个 `rev` 移除了季度选项，才回到默认。
- **两类回传，两条路径。**
  - 用户提交（选择、表单、确认）走 `thread.act`，产生 Bot 输入。`actionKey` 的幂等与首次受理重放不变（`examples/desktop-bot-app/src/host/store/store.ts:603-626`）。
  - 单块重试走 `thread.retryReportBlock`。它是 Host 自己的动作，不调用模型，不产生 K8 输入，不占 Turn 配额（`examples/desktop-bot-app/src/bridge/domains/thread.ts:69`，`examples/desktop-bot-app/src/host/reports/service.ts:315-380`）。
  - Host 按已存组件的身份和目录声明的字段构造动作。渲染层 action context 里只有声明过的字段被采用。
  - 已受理动作（`acceptedActions`）可以在 `rev` 不变时变化，所以它沿用今天的条目投影，不放进按 `rev` 缓存的 surface。
- **不回传数据模型。** `sendDataModel` 固定为 false。渲染层的 A2UI `error` 消息只进诊断日志，不进模型上下文。
- **不做流式传输。** bridge 上不逐条传 `updateComponents`。

### D3. Host 绑定 profile

profile 要保证：带「已核实数据」外观的组件，显示的每个数字、单位、标签、标的身份和无障碍文本，都来自 Host 核实过的数据。今天这一点靠 `snapshotRef` 加 finance 组件的封闭 props 实现（`spec.ts:478-511`）。

profile 是 gen-ui Host 入口提供的可选规则集，byok-sdk 桌面版与 AiphaBee 启用它。它只依赖两样东西：目录里的声明，以及应用提供的 resolver。

#### D3.1 声明

- 声明写在 `catalog.json` 里 Host 绑定组件的 `metadata.extensions.com_aimpact_genui` 下，随目录发布，不另开文件。
- 声明内容：
  - 该组件是 Host 绑定组件；
  - 它唯一的数据 prop；
  - 可作为证据的快照字段；
  - 组件能否被引用（cite）；
  - 可选的 `asOf` 快照字段指针（D4 的「数据截至」）。
- 声明不写数据来源。MCP server 的 id 属于应用配置，不同运行时会显示成不同形式（`examples/desktop-bot-app/src/host/widgets/snapshot.ts:17-28`），公开目录写不出来；按名字列出的来源也可能被冒用。
- Host 的检查从声明生成。声明为 Host 绑定组件的，`catalog.json` 里必须满足下面几条，不满足就拒绝注册：
  - 恰好一个数据 prop，类型只有 `DataBinding`；
  - 没有数字字面值、`DynamicNumber` 或函数调用类型的 prop；
  - 其余 props 只有枚举、布尔、标识符数组、D3.5 管控的文字，或与 gen-ui 发布的 schema 一致的 `visibleWhen`（D6）。`visibleWhen` 只收字面的筛选键，不收绑定或函数调用。

#### D3.2 绑定与组件语法

Host 绑定组件有四组要求。
- **数据 prop 只收 `{"@path": string}`。**
  - 绑定对象只有这一个键（`a2ui:specification/v1_0/json/common_types.json:104-114`）。
  - 不带 `@` 的 `{path}` 一律拒绝：web_core 0.17.0 把它当作绑定，A2UI v1.0 把它当作字面值对象。
  - 不收函数调用，包括只读的格式化函数。格式化由组件实现完成。
- **路径正好是 `/bindings/<name>`。**
  - 不允许子路径：选哪一部分数据由绑定表里的 pointer 决定，在 Host 解析时就定好。这样模型没法把一个已核实的数字挪到另一个位置。
  - `<name>` 符合 `^[A-Za-z0-9_-]{1,64}$`。
  - 比较之前先解码 RFC 6901 的转义。
- **不能放在 `template` 子项里。** 模板子项的相对路径相对于容器的 `dataBinding` 解析，会跳出 `/bindings/<name>`。
- **无障碍属性。**
  - `@accessibility` 的 `label` 与 `description` 不收模型写的值：这两个字段每个组件都有，而且显式的 label 会覆盖推断出的文本（`common_types.json:15-39,58-60`，`a2ui_protocol.md:533`）。
  - 已核实组件的读屏文本由组件实现从快照生成。
  - `hidden` 只收字面布尔值。

#### D3.3 绑定来源

- **resolver 由应用提供。** 签名是：输入绑定表里的一条，输出 `{snapshotRoot, sourceId}`，或者拒绝。profile 只检查 resolver 的输出，不知道 MCP、task 或观测索引。
- **profile 的检查。** 一个绑定名，要满足下面三点才写入 `/bindings/<name>`：
  1. `snapshotRoot` 通过使用它的那个组件类型的封闭快照校验器（D5）。绑定项记下准入它的组件类型，之后换组件类型就要重新准入。
  2. `sourceId` 在应用的可信来源策略里。桌面 Host 在 [#2975](https://github.com/aimpact-inc/byok-sdk/issues/2975) 按 task 冻结的 `toolsetId`、服务器和工具名逐项匹配应用声明的 `snapshotSources`。通过后才交给 gen-ui 作为 `task-observation`。允许调用工具本身不能证明数据来源，单纯回显输入的工具不得登记。定制版在 Host 扩展里声明自己的受信数据生产者，和权限规则分开维护。
  3. `/bindings/<name>` 只存 `snapshotRoot`，不存原始工具结果。
- **byok-sdk 桌面版的 resolver。** ADR-053 D5 的规则全部移到这里，不进 profile：
  - `snapshotRef` 解析到恰好一个成功、在本 task 范围内的观测，重复调用时按 [ADR-053 D5](./ADR-0053-chat-dynamic-widgets.md) 用临时编号选择；
  - 单次 task 断言、`isError === false`、`exposure: "direct"`（#3502 已移除该设置，toolset 一律直接暴露）；
  - 提交前不让出执行；
  - 按 pointer 选值（今天由 `examples/desktop-bot-app/src/host/widgets/snapshot.ts:87-100` 与 `examples/desktop-bot-app/src/widgets/validate.ts:137-162` 完成）。
- **跨 Turn 编辑。** 已有绑定不重新解析，原样保留（ADR-062）。新绑定只在当前 Turn 解析。

#### D3.4 写入者与模型通道

- **模型通道用允许清单。**
  - 模型提交现有四个工具（`render_widget`、`compose_report`、`patch_report`、`read_report`）的参数；Host 把参数翻译成组件数组与绑定表，准入层只见翻译结果，所有 A2UI 消息都由 Host 构造。
  - 下面这些成员，只有应用的目录政策明确安装时才收，否则拒绝：
    - `updateDataModel` 与 `createSurface.dataModel`；
    - `callRendererFunction` 与 `agentFunctionResponse`（`agent_to_renderer.json:12-13,170-218`）；
    - 动作里的 `functionCall`（`common_types.json:336-346`）；
    - `@checks`（`common_types.json:289-301`）；
    - 组件实例的 `@metadata.extensions`（`common_types.json:61-70`）。
- **只有 Host 写 `/bindings/*` 与 `/status/*`。** gen-ui 启用 profile 时，这两棵子树在渲染层只读。
- **输入组件的绑定路径要在 `/ui/` 下。** 这一条由 Host 准入时检查，渲染层照 A2UI 的双向绑定语义写入（`a2ui_protocol.md:986-1009`），不另有一套路径规则。
- **组件级的 `@catalogId` 只能指向本条目已安装的目录。**
- **目录不声明从字面值写数据模型的函数**，例如 A2UI MCP 目录的 `updateDataModel`（`a2ui:catalogs/mcp/v1/catalog.json:176-194`）。

#### D3.5 文字字段

- **要检查的文字必须是 JSON 字符串。** `DynamicString` 允许 `@call` 和 `@path`（`common_types.json:156-169`），basic 目录还带 `formatString`、`formatNumber`、`formatCurrency`；检查器看到的会是一个对象。所以在 profile 下，要检查的文字 prop 只收字符串。`report` 呈现里不收任何函数调用。
- **所有模型写的文字都过检查。**
  - 范围：每个文字 prop（标题、标签、说明），包括筛选隐藏的分支。
  - 时机：创建与每次编辑。
  - 内容：都过禁词检查。
  - 在 `report` 呈现里，还要过叙述数字检查（`packages/protocol/src/report-layout-numbers.ts:186-217`）。今天的 `reportTexts`（`packages/protocol/src/report-layout.ts:561`）只覆盖布局与叙述元素，不覆盖 finance 组件的 `title`。
  - Host 绑定组件自己的文字，在两种呈现里都对照它自己的绑定做数字检查，所以写着「净利润 9,999 亿」的卡片标题会被拒（今天的 `title` 只是标签，`spec.ts:102-107`）。
- **标的身份来自快照。**
  - 今天单一标的的快照不带代码（例如 `spec.ts:343-367`），卡片在已核实的「数据截至」旁边显示模型写的 `props.code`（`examples/desktop-bot-app/nsh-app/src/features/conversation/widgets/catalog.ts:110-111`）。数字检查里的标的代码豁免也取自 `props.code`（`examples/desktop-bot-app/src/host/reports/defaults.ts:166-171`），模型写 `HK.9999` 就能让 9999 免检。
  - 改为 fin-ui 的快照带 `subject {code, name}`，由数据工具返回，`code` prop 删除。豁免只从已绑定的快照取。
- **模型写的标题按模型文字的外观显示。** 已核实数据组件上的单位、标签来自快照，或由组件实现生成。

#### D3.6 证据与呈现

- 叙述的数字证据只来自已挂载、被引用、状态为就绪的块，用它固定下来的数据（ADR-056 D3/D11）。引用与未引用的证据范围照旧。
- 模型填写的组件（表格、键值、指标卡等）照旧可以带模型写的数字，只能出现在 `card` 呈现里，不作证据，不做数据块（ADR-056 O4、O11）。`report` 呈现只收布局、叙述、提示框、筛选与 Host 绑定组件。

#### D3.7 块身份

- Host 绑定组件的 id、组件类型和绑定名一经提交就不可变（ADR-062 D6 的 `blockId`、`kind`、`binding` 不可变）。
- 要换数据就删掉旧组件，再加一个新 id 的组件。
- 块尝试、快照 digest 与证据都以绑定名为键。

### D4. 渲染包 gen-ui

- **形态。** gen-ui 是开源的 NSH 包，经 `nsh.json` 的 `github` 依赖引用，与 `fin-ui` 相同（`nsh-app/nsh.json:135-138`）。它不进 byok-sdk 的 `packages/*`（ADR-052 §4），也不依赖任何 `@byok-sdk/*` 包。
- **渲染层内容。**
  - A2UI v1.0 surface 状态：组件表、数据模型、路径解析、模板子项、双向绑定与函数。这部分的来源见 O2。
  - NSH 适配层：把解析好的节点交给目录实现，结构参照 A2UI Swift 渲染器（评估 §4）。
  - 目录注册 API。
  - 读者状态的保存与重新校验（D2）。
  - 块状态、重试与 `upgrade_required` 的外观。
  - profile 开关：`/bindings` 与 `/status` 只读。
- **标准目录。**
  - 内容：
    - 布局（列、行、卡片、标签页、列表）；
    - 带 `citations` 的叙述与提示框；
    - 表格、键值、指标卡、徽章、状态、进度、链接、选择、表单、确认；
    - 筛选（D6）；
    - `UpgradeRequired`（见下）；
    - A2UI basic 目录里的媒体与自由文本输入组件，作为可选组件提供。
  - ADR-056 D8 里与平台无关的视觉不变量放在标准目录：AI 解读外观的隔离、缺值留白并给读屏「无数值」、报告与块的「数据截至」、失败状态的弱化外观。
- **目录编写规则与测试套件。**
  - 领域目录的 Host 绑定组件自己画数据，标准目录管不到它们。所以 gen-ui 发布一份编写规则：缺值留白加读屏文本，「数据截至」取声明里的 `asOf` 指针，失败与降级用标准外观。
  - 同时发布一套测试，fin-ui 与命理目录在自己的 CI 里跑。
- **未知目录与组件。**
  - 渲染器启动时声明它支持的 `catalogId`。Host 读出条目时对照这份清单：
    - 整个条目或整份布局不认识时，返回信封级的 `upgrade_required`；
    - 单个领域块不认识时，Host 用标准目录的 `UpgradeRequired` 组件原位替换，渲染器收到的就是一个认识的组件（ADR-056 D10）。
  - 渲染器里遇到漏网的未知子组件，照上游要求不占布局并发出诊断（`a2ui:conformance/core/adapter_conformance.yaml:667-721`）。
- **一致性。**
  - 钉住上游 `a2ui-project/a2ui@5086aa3`。gen-ui 跑 `core/adapter_conformance.yaml`（22 个 `render_surface` 用例）与 `core/accessibility.yaml`。
  - 用上游的 `conformance/scripts/check_executed_cases.py` 记录执行的用例 id、断言、跳过与退出码。
  - 上游 `allowed_skips.yaml` 只列了 Dart harness 的键（`a2ui:conformance/allowed_skips.yaml:36-67`），gen-ui 按同一 schema 维护自己的跳过文件，只用上游列明的理由。
  - `axeCore` 需要 DOM，登记为不支持，保留原生的无障碍断言。
  - 校验类用例由 Host 入口的 harness 运行。
  - 开源发布时以这份执行记录声明一致性范围，不声称完整一致。
- **由应用注入。** i18n、品牌 token（经 `nsh.json` `"theme"`）、外链白名单源、导出钩子（D6）。
- **byok-sdk 桌面版的目录政策。** 这是应用的安装清单，不是 gen-ui 的限制。
  - ADR-053 D8 的 I1 规则只允许预设的选择与开关；ADR-052 D2 不允许模型控制的图片、SVG 与 `data:`。
  - 所以桌面版不安装：自由文本、数字、日期输入，`Slider`，`Image`、`Video`、`AudioPlayer`。
  - 按 ADR-053 D8「规格没有表达式、模板或代码成员」，桌面版也不安装任何目录函数，不允许模板子项和 `functionCall` 动作。
- **上游。** S1a 之后，把 gen-ui 作为 A2UI 的社区 NSH 渲染器登记。`com_aimpact_genui` 扩展在两个消费者上跑通后，向 a2ui-project 提扩展提案。

### D5. 目录

- **目录定义是准入、渲染与 profile 声明的唯一来源。**
  - 每个目录一份 A2UI `catalog_definition` JSON（`catalog.json`），它是 Host 准入校验、渲染层与 profile 声明的唯一来源。模型面工具 schema 是 byok-sdk 自己的契约，放在各自翻译器旁边；byok-sdk 的 CI 漂移检查证明每条工具夹具都能翻译成通过 gen-ui 准入的 surface，且工具 schema 里的每个组件类型都对应到一个目录组件。
  - `catalog.json` 表达不了快照的跨字段约束，例如日期单调、序列长度对齐、矩阵键覆盖（`spec.ts:131-189,273-476`）。所以每个 Host 绑定组件在领域包里配齐五样，以 TypeScript 发布：
    - 封闭快照校验器；
    - 状态推导（`ready`、`partial`、`empty`、`degraded`，今天在 `examples/desktop-bot-app/src/widgets/validate.ts:165-188`）；
    - 证据提取器；
    - 表格投影；
    - 可选的打印图表投影。
  - 组件 props 与绑定数据是两份不同的数据，各有一个来源。
- **归属。**
  - **gen-ui 标准目录**（D4）。
  - **fin-ui 金融目录**：今天的 13 个 finance 组件，包括 ADR-061 D5 收窄后的 K 线快照（OHLCV，叠加与指标由 Rust 计算），快照增加 `subject`（D3.5）。
  - **astrozi-ai 的命理目录**：在 `mingli-ui` 与 `fengshui-ui`。
  - **外部使用者的目录**：用同一套注册 API。
- **版本。** `catalogId` 是不透明字符串，带主版本号，例如 `aimpact-inc/gen-ui/standard/v1`。未知目录与组件按 D4 处理。
- **宿主绑定由声明判定。** D3.1 的声明取代 `ReportBlockRegistry.kindClass` 的手写分类（`examples/desktop-bot-app/src/host/reports/defaults.ts:38`）。`resolve` 与 `rerun` 仍由应用提供：前者就是 D3.3 的 resolver，后者负责重跑单块。gen-ui 只存 `snapshotRoot`，`RerunBlockContext` 也只带绑定名，所以 `resolve` 在固定快照时一并给出重跑所需的数据请求（桌面版是被引用 widget 那一版的 `snapshotRef`），Host 把它按 `blockId` 存在研报记录旁，重试时交给 `rerun`；它不进模型读取、`thread.report` 与渲染数据。公版 `rerun` 仍回 `unavailable`（Host 不自己调用数据工具），能自己取数的定制版用这份请求重跑；17 迁移来的研报没有请求，重试同样得到 `unavailable`。

### D6. 筛选、可见性与导出

- **筛选组件。**
  - A2UI v1.0 没有条件可见。标准目录提供 `FilterBar`，以及一个可选的通用 prop `visibleWhen: { filter, in }`，承接 ADR-056 D16（今天的定义在 `packages/protocol/src/report-layout.ts:119-127`）。
  - 用 prop 不用包装容器，所以不增加嵌套深度，也不破坏标签页与网格的子项类型检查（今天在 `report-layout.ts:468` 等处）。
- **跨目录约定。**
  - 目录不能 `$ref` 另一个目录（`a2ui_protocol.md:586-601`），所以要支持筛选的领域目录，需原样复制 gen-ui 发布的 `visibleWhen` schema。
  - Host 按名字识别它。gen-ui 的测试套件检查复制件与原版一致。
- **读者状态。** 筛选值是 D2 的读者状态，按 `(botId, itemKey, filterId)` 保存，每个新 `rev` 重新校验，不回传 Host，也不跨条目共享。
- **一条选择规则。** 校验、渲染与打印用同一条筛选规则。
  - 任何筛选组合下显示的容器都要有可见子元素（`filter_empty_container`），这条留作 Host 规则。
  - 编辑 `visibleWhen` 时整条替换。
- **导出。**
  - Data 页与 CSV（ADR-056 D17）覆盖全部块，包括被筛选隐藏的块；打印（D18）按读者当前的筛选。
  - 表格数据来自目录的表格投影，取代今天的 `blockTables`。数值保持数值，CSV 的公式防护保留。
  - 打印图表来自目录的打印投影。打印 HTML 的外壳与 CSP 留在应用。
  - `shell.saveFile` 与 `shell.print` 两个 bridge 方法不变。

### D7. Host store

- **schema 升版。** `SCHEMA_VERSION` 从预发布格式 17 升到 18，存 surface：组件表、绑定、呈现、`rev` 与块尝试。
- **一次性迁移器（[#2975 的迁移决定](https://github.com/aimpact-inc/byok-sdk/issues/2975#issuecomment-7642435307)取代原来的“不写迁移器”）。** schema 17 的 store 打开时迁到 18，迁移前的文件留作 `<store>.schema17`。没法如实迁移的 widget 变成 `UpgradeRequired` 占位，迁移后仍无法收下的研报连同它的保存回执一起丢掉，并记一行日志（研报 id 和原因代码）。低于 17 的 store 仍按 ADR-057 D11 打开即拒绝，提示新建 store 与 K8 账本，旧文件原样留着。
- **旧回执保护（[#3163](https://github.com/aimpact-inc/byok-sdk/issues/3163)）。** 早期 17 库若已有 Notion 或 CLI 保存映射但缺少 `rev` 列，预检和打开都拒绝转换，保留原库。猜测修订可能误报已保存，丢掉映射可能重复创建。空表或未提供这些表的早期格式可继续转换。
- **GA 前提。** 这一代价只在桌面版 GA 之前可以接受。如果 GA 早于 S4，要重新评估。
- **范围。** 本条只管桌面版的本地 store。AiphaBee 云端已存的研报怎么处置见 O4。

### D8. 前置门 S0 与证伪条件

S0 在 gen-ui 仓库内完成，在 gen-ui 的 CI 上跑 Node/Bun、`workerd` 与加固的 `nsh test`。它用两份已提交的目录夹具：
- 一份包装钉住版本的 `fin-ui` 组件；
- 一份包装 `astrozi-ai/bazi` 现有的 `PaipanGrid` 或 `FortuneTable`。

完整目录要到 S2/S5 才有，S0 不用等它们。下列各门都通过后才开始 S1。

| 门 | 通过的证据 |
|---|---|
| 运行环境 | Host 入口加载同一份 `catalog.json`，在 Node/Bun 与 `workerd` 下运行，后者不允许运行时生成代码。加固的 `nsh test` 挂载两个真实领域组件，在渲染结果里观察到预期的数值 |
| 绑定与写入者 | 同一组夹具在创建与更新时都拒收：字面值；不带 `@` 的 `{path}`；多余键；子路径；错误的绑定或组件类型；模板内的 Host 绑定组件；数据 prop 上的函数调用；文字 prop 上的 `@call`、`@path`；Host 绑定组件上模型写的 `@accessibility` 文本；允许清单之外的成员（D3.4）；模型写数据模型；不在可信策略里的来源。读者操作只改 `/ui`，已核实的值与 `rev` 不变 |
| 研报行为 | 引用只接受可用的固定证据。移除证据会让整次编辑被拒，即使剩下的文字已被隐藏。失败块能重试，不影响兄弟块，也不开 Turn。还要覆盖：`binding_unavailable`、尝试次数上限、过期的 `baseRev`、重试进行中块被删除或换掉。被拒的编辑不改变内容、`rev` 和配额 |
| 换修订与生命周期 | 在真实的 NSH `List` 里，视口内的条目换 `rev` 后下一行的 Y 坐标不变，标签页与焦点保留。筛选按 D2 的例子保留与回默认。同一 `rev` 再读不报错。卸载后再挂载不报错。比投影旧的结果不会引发循环重读 |
| 一致性与升级 | 按 D4 记录执行的用例与跳过。未知条目、未知布局、未知单块三种情况分别得到预期的 `upgrade_required` |

证伪条件有三种结果：
- 任何一份真实目录需要私有的线路方言，或者已核实的输出能被绑定数据以外的东西影响，或者引用、重试、`upgrade_required` 要改 A2UI 的语义才放得进去：停止切换，保留现有契约，在 #2968 记录原因。
- 某个校验库在某个运行环境加载失败：只否定这个库的放置（O2），不否定方向。
- AiphaBee 没准备好：只阻塞 S4。

### D9. 分片

| 分片 | 仓库 | 内容 | 前置 |
|---|---|---|---|
| S0 | gen-ui | D8 的各门 | O1–O3 裁定 |
| S1a | gen-ui | 渲染层、标准目录、目录编写规则与测试套件、一致性 harness，开源发布 | S0 |
| S1b | gen-ui | Host 入口：准入校验、profile、研报语义，以 npm 发布 | S0 |
| S2 | fin-ui | `catalog.json` 与声明、快照（含 `subject`）校验器、状态推导与投影 | S1a、S1b |
| S3 | byok-sdk | 真实模型检查，做法同 ADR-056 D14 | S1b。付费调用需 Owner 批准 |
| S4 | byok-sdk | 切换，一个工作包（见下） | S2、S3；AiphaBee 同一 train（O4） |
| S5 | astrozi-ai | 命理目录与 AstroZi 接入 | S1a；需要数字来源保证时加 S1b |

S4 的内容：
- 保留现有四个 Host 工具（`render_widget`、`compose_report`、`patch_report`、`read_report`），各配翻译器与错误码映射表并补 CI 漂移检查（D5）；接入 gen-ui 准入、桌面版 resolver 与存储（D7）；bridge 升版与 `bridge-contract.json`；nsh-app 改用 gen-ui。
- 数据工具返回 `subject`（D3.5）。
- `@byok-sdk/protocol/report-layout` 与 `./report-layout/testing` 保留，存放研报工具的参数 schema 与翻译器（与 AiphaBee 共用；`render_widget` 的 schema 与翻译器留在桌面 Host）；从中只迁出由 `aimpact-inc/gen-ui#6` 承接的部分（研报语义、数字比较器、黄金用例）。
- 删除前先迁走仍在用的规则（快照校验、动作检查、应用钩子、导出防护），再删 `src/widgets/` 里被取代的部分与旧渲染层。
- 同一工作包里更新：`api-surface/protocol.d.ts`（子路径保留，仅更新迁出研报语义后的导出）、`packages/client/upgrade-manifest.json`（`impact: "breaking"`）、`docs/spec.md`、受影响的夹具导入。版本按 0.x 规则升 minor（ADR-044）。
- 跑完整的必需检查，外加一次旧 store 的拒绝检查。

## 3. 对现有决定的处置

### ADR-052

| 决定 | 处置 |
|---|---|
| §4 前半条：UI 与渲染代码不进 `packages/*` | 不变 |
| §4 后半条：无 UI schema 有多个消费者时进 protocol 子路径 | 按 O3 修订 |
| D2：Shell 进程不解析模型控制的媒体 | 不变，由桌面版的目录政策落实（D4） |

### ADR-053

| 决定 | 处置 |
|---|---|
| D1 图表原语与 Data 表兜底 | 由目录实现采用；图表渲染出错时退到 Data 表的行为保留 |
| D2 transcript 位置、`rev`、固定高度 | 保留。位置与 `rev` 是 Host 规则；固定高度由 `card` 呈现与目录实现保证；换修订时高度不跳（D2） |
| D3 规格归属在应用内 | 准入与渲染规格移入目录（D5）；`render_widget` 的模型面参数 schema 与翻译器留在桌面 Host，由 CI 漂移检查对齐目录（D5、O1） |
| D4 bridge 动作 | 保留为 `thread.act`，由 A2UI `action` 映射；重试另走 `thread.retryReportBlock`（D2） |
| D5 `snapshotRef` 解析、单次 task 断言、提交前不让出执行、观测索引上限、`isError` 与 `exposure`（#3502 已移除）规则 | 全部保留，归入 byok-sdk 桌面版的 resolver；profile 只检查 resolver 的输出（D3.3） |
| D6 上限与错误码 | 上限数值与现有错误码均保留；上限按呈现分开为 Host 规则（`examples/desktop-bot-app/src/widgets/limits.ts:7-49`）；每个 gen-ui 准入错误码在翻译器旁的一张映射表里对应一个现有错误码，未映射的错误码视为 Host 缺陷并 fail-closed |
| D7.1 模型参数与工具结果 | 保留；Host 在准入前把工具参数翻译成组件数组与绑定表 |
| D7.2 状态与产生者（`partial`、`empty`、`degraded` 由 Host 判定） | 保留：状态推导随领域组件发布（D5），Host 写入 `/status/<componentId>` |
| D7.3 base 目录 | 移入 gen-ui 标准目录；每张卡片只有一个动作区 |
| D7.4 finance 目录、快照封闭校验、`asOf` 来自快照 | 移入 fin-ui；快照校验器随组件发布，快照增加 `subject`（D3.5、D5） |
| D7.5 交互：`actionKey` 重放、破坏性确认、`replaces` 规则 | 保留为 Host 与应用规则 |
| D7.6–D7.9 上限核对、开放问题、夹具、参考渲染器 | 上限并入 D6 行；夹具迁到目录仓库；其余为历史记录 |
| D8 安全边界（封闭对象、没有表达式模板或代码成员、I1、外链白名单、inert Markdown） | 保留：封闭 schema 由目录表达；I1、媒体、函数、模板子项与 `functionCall` 的排除由桌面版目录政策落实（D4）；外链白名单与 inert Markdown 由应用注入 |
| D9 与 Electron cutover 的顺序 | 已完成，无影响 |

### ADR-056

| 决定 | 处置 |
|---|---|
| D1 范围与角色 | 扩展点角色保留；块注册表的分类由 profile 声明取代（D5） |
| D2 L1 的位置 | `@byok-sdk/protocol/report-layout` 保留为研报工具参数 schema 与翻译器的位置（与 AiphaBee 共用）；研报语义、数字比较器与黄金用例迁入 gen-ui Host 入口（O3） |
| D3 `compose_report` 只带布局、同 Turn 引用 | 保留（含同 Turn 的 widget 引用）；Host 在准入前翻译；证据范围（引用与未引用）保留（D3.6） |
| D4 块身份、尝试与单块重试 | 保留为 Host 规则；块身份按 D3.7；重试走 `thread.retryReportBlock`；固定的快照 digest 保留 |
| D5 存储、摘要信封、`envelope: null` 降级卡片、`bot.library` 投影 | 存储随 D7 改；信封与降级卡片保留为 Host 投影 |
| D6 上限 | 体积与结构上限保留为 Host 规则（`packages/protocol/src/report-layout.ts:23-35`）。块仍引用本 Turn 的 widget，因此 `maxBlocks ≤ widgetsPerTurn` 仍成立（`examples/desktop-bot-app/src/widgets/limits.ts:4-5`），现行数值不变；快照内联进 surface 后，跨 bridge 的字节数在 S1b/S3 重新测量 |
| D7 bridge | S4 升 `BRIDGE_VERSION`（今天为 29，`examples/desktop-bot-app/src/bridge/protocol.ts:33`）；`thread.report` 与 `thread.retryReportBlock` 保留 |
| D8 nsh-app 渲染 | 渲染器取代为 gen-ui。视觉不变量移入标准目录，领域组件按目录编写规则实现并跑 gen-ui 的测试套件（D4）。宽度达 1100 pt 时用 Inspector、否则用 Sheet，`RestoreFocus`、文案规则（不出现 Host、BYOK 等）、三语系与键盘、读屏验收留在 nsh-app |
| D9 AI 解读语义 token | 保留：标准目录的叙述组件读取 `ai-narrative*` token |
| D10 兼容 | `upgrade_required` 仍是唯一回退；三种情况按 D4 处理，单块由 Host 原位替换 |
| D11 安全（含 `redactSecrets`） | 保留为应用的 Host 规则 |
| D12 四个扩展点 | 按 [#2975](https://github.com/Ancienttwo/byok-sdk/issues/2975) 修订为两个：块注册表（`resolve` 即 D3.3 的 resolver，`rerun` 保留）与存储出口；证据来源与禁词表移入 item 配置（fin-ui adapter 与 `checkText`），见 ADR-056 D12 |
| D13 上游未定项 | 并入 O4 |
| D14 分期与验收 | 由本 ADR 的 D8、D9 取代；真实模型检查的做法与基线沿用到 S3 |
| D15 关键指标条与估值敏感性 | 移入 fin-ui 目录 |
| D16 筛选与 `visibleWhen` | 移入标准目录、跨目录约定与 Host 规则（D6）；读者状态按 D2 |
| D17 CSV 导出 | 保留为应用功能；数据来自表格投影，公式防护保留（D6） |
| D18 打印导出 | 保留为应用功能；外壳与 CSP 留在应用，图表来自打印投影，按读者当前筛选（D6） |

### ADR-061

| 决定 | 处置 |
|---|---|
| D1–D4 `nsh-kline` | 不变 |
| D5 K 线快照收窄为 OHLCV | 保留在 fin-ui 目录的快照校验器里 |

### ADR-062

| 决定 | 处置 |
|---|---|
| D1 单一权威 | 保留：Host 准入是唯一授权点（D1） |
| D2 封闭操作集与路径文法 | 保留；Host 把每条 `patch_report` 操作翻译成组件与绑定编辑后送入准入 |
| D3 全有或全无、单一校验器、每次全量重校验（含未改动的文字） | 保留为 Host 规则 |
| D4 统一 `rev`、冲突时返回 `currentRev`、补丁与重试共用 `rev` | 保留；重试完成时块已被删除或换掉的结果，由 S0 研报门规定 |
| D5 上限与配额：每 Turn 补丁数、每份修订数、只计成功、不阻塞重试 | 保留为 Host 规则 |
| D6 物化存储、已有绑定与块身份不可变、`block_id_reused` 禁止 | 保留，按 D3.7；跨 Turn 保留的绑定不重新解析（D3.3） |
| D7 AiphaBee 需求（云端与桌面共用引擎、Web 画布、出口幂等再发布） | 共用引擎改为 gen-ui Host 入口（O3）；迁移时间与云端已存研报的处置见 O4 |
| D8 实施切片 | 已完成，无影响 |
| 跨 Turn 的读取与列表、模型读取不含原始快照、`visibleWhen` 整条编辑、共享黄金夹具 | 保留（跨 Turn 发现仍走 `read_report`）；黄金夹具迁到 Host 入口，桌面与 AiphaBee 共用 |

## 4. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| 启用 profile 的 Host：Host 只把组件数组与绑定表送进准入（由模型直接给出，或由应用的工具翻译）；Host 绑定组件只有一个数据 prop，路径正好是 `/bindings/<name>`；文字只收字符串 | 已核实数据组件上的数字、标签、标的与读屏文本都能追溯到 Host 核实过的数据 | 要展示模型写的数字，用模型填写组件，带「AI 解读」外观；要新的数据，让数据工具返回，再由 Host 绑定 |
| 组件 props 与 profile 声明只来自目录的 `catalog.json`；Host 绑定组件的快照校验器与状态推导随组件发布 | Host 准入与渲染层对同一个组件用同一份目录定义；应用的模型面工具 schema 归应用自己所有，通过翻译器与漂移检查与目录对齐 | 改组件就改目录并升目录版本（有翻译器的应用同步更新工具 schema 与翻译器并通过漂移检查）；领域组件放在自己的目录仓库，向 gen-ui 注册 |
| 目录不改 A2UI 的格式；额外语义只写在 A2UI 规定的 `metadata.extensions` 里，键名带组织前缀 | gen-ui 与任何 A2UI 渲染器、Agent 都能互通 | 需要新的语义时，加一个带前缀的扩展键或 Host 规则；两个消费者用过后向上游提案 |
| 数据来源与可信策略由应用提供，不写进目录 | 公开目录不绑定任何一家的服务名，来源也没法靠改名冒用 | 实现 `{snapshotRoot, sourceId}` resolver，并维护自己的可信来源策略 |
| 读者状态只在渲染层，不回传 Host | Host 保存的条目状态不随读者的操作变化 | 需要按筛选取不同数据时，开新 Turn 由模型重新组织 |
| gen-ui 不依赖 byok-sdk，也不内置领域概念 | 外部使用者不用带上我们的产品就能用 gen-ui | 领域规则（单位、标的代码、配额）放在领域目录或应用的 Host 里 |

## 5. 不在本 ADR 内

- bridge 上的流式渲染（D2 传快照）。
- AiphaBee 定制版的目录与扩展点实现。
- AstroZi 应用的接入细节。
- A2UI MCP 目录的 `McpApp` 组件：它是 iframe 里的 HTML，NSH 不渲染。MCP Apps 内容由 [ADR-0070](./ADR-0070-web-page-artifacts-mcp-apps.md) 的网页 Artifact 在默认浏览器中承接。
- gen-ui 的 Rust 核心与原生渲染器：已由 [ADR-0089](./ADR-0089-gen-ui-rust-core-and-native-renderer.md) 纳入并修订（原 2026-12-09 基线排除不再适用）。
- 不用 A2UI、直接抽出现有渲染层的方案：它是 D8 证伪后的退路，不是并行路线。

## 6. Owner 问题

裁定（2026-12-09；O1 于 2026-12-10 改定）：
- **O1**：采用 (b)（S0b 未通过，见 D8 与[研究记录](../researches/2026-12-10-2968-s0b-model-surface.md)）。
- **O2**：Host 准入采用 (c)，渲染层核心采用 (i)；(i) 若在 S1a 的体积与性能测量中不达标，改 (ii)（已由 [ADR-0089](./ADR-0089-gen-ui-rust-core-and-native-renderer.md) 修订为 Rust `gen-ui-core` + 原生 `gen-ui-nsh` + WASM `@aimpact-inc/gen-ui-host`）。
- **O3**：采用 (b)，ADR-052 §4 后半条按本条修订，S1 拆成 S1a 与 S1b。
- **O4**：S4 等 AiphaBee 同一 train，train 内含 `subject` 数据工具改动与云端已存研报的处置。

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| O1 | 模型面的形状 | (b) 保留现有四个工具（`render_widget`、`compose_report`、`patch_report`、`read_report`）的参数形状、结果与错误码，由 Host 翻译成 A2UI 组件数组与绑定表后送入 gen-ui 准入 | (b)：在 S0b 的目录投影 surface 上，codex 拒绝率远高于基线（见[研究记录](../researches/2026-12-10-2968-s0b-model-surface.md)），因此保留现有四个工具，线路与渲染层照旧采用 A2UI。代价是每套应用工具需要一个永久翻译器，并收敛为各自工具 schema 旁的一份实现（研报工具在 `@byok-sdk/protocol/report-layout`，`render_widget` 在桌面 Host），配合 CI 漂移检查与单一错误码映射表；跨 Turn 发现仍走 `read_report`，模型读取不含原始快照 |
| O2 | 校验与渲染层核心的来源 | Host 准入：(a) 钉住版本的 `@a2ui/web_core`；(c) gen-ui Host 入口自带严格的 v1.0 校验器。渲染层核心（surface 状态、路径解析、模板、函数）：(i) 引用 web_core 的核心模块；(ii) gen-ui 自写 | **Host 准入选 (c)**：D3.2 与 D3.4 的要求 web_core 都不做（它还接受不带 `@` 的 `{path}`，`a2ui:typescript/core/web_core/src/types/common-types.ts:48-56`），Host 怎样都要再写一遍；用 (a) 会有两个文法不同的校验器，还要让 AiphaBee Worker 带上 zod 3 与 `lit`。(c) 的做法：注册时检查目录只用一个受限的子集，校验器就是一个不生成代码的小解释器，在 Node/Bun、`workerd` 与 QuickJS 行为一致，逐字段返回 JSON Pointer 错误。没有 Host 的应用，渲染层也用这个校验器。对照用上游 `core/validator_v1_0.yaml`、`message_processor_v1_0.yaml`、`common_types.yaml`，CI 里再与钉住版本的 web_core 做差异测试。**渲染层核心默认选 (i)**：评估已证明它在加固环境下能跑，自写的工作量相当于 Swift 渲染器（约 3 万行）。S1a 测量 release 包的体积与性能，不达标才改 (ii)。council 意见：fable 与 carbon 建议 Host 准入用 (c)，astra 暂定 (a) |
| O3 | Host 规则代码放哪，ADR-052 §4 后半条怎么改 | (a) 新的 `@byok-sdk/protocol` 子路径，只给 byok-sdk 与 AiphaBee 用。(b) gen-ui 的 Host 入口，以 npm 发布 | (b)：AstroZi 与外部使用者都需要 D3；放进 `@byok-sdk/protocol` 会让 gen-ui 的使用者依赖 byok-sdk。Host 入口是单独的 npm 入口，不含 UI，要证明打包产物在 `workerd` 下不带 NSH、DOM 或 Node 专属依赖就能加载。入口里放通用部分：目录准入、绑定语法、写入者规则、研报的通用语义与比较器。resolver、可信来源、证据提取、禁词、存储、重跑留在各应用；金融单位与标的代码豁免放在 fin-ui。S1 拆成 S1a（渲染层）与 S1b（Host 入口），渲染层的公开 API 不用等研报语义。归属规则改为：跨产品的生成式 UI 契约由 gen-ui 发布；byok-sdk 产品内共享的无 UI schema 仍进 protocol 子路径。npm 包名待定 |
| O4 | AiphaBee 何时离开 L1 | — | 要求一个协调好的 train，覆盖云端 `/ask`、Web 画布、定制桌面版与 byok-sdk，并包含数据工具返回 `subject` 的改动（D3.5）。AiphaBee Owner 要同意：确切的包与目录版本、上线顺序、云端已存研报的处置。如果云端旧研报要保留，gen-ui 提供一个一次性的、由运维手动执行的转换器（`dynamic_report.v1` → surface），失败就停，在同一 train 里删除，不留长期兼容路径。AiphaBee 自己的 CI 要跑通两边共用的夹具。S0–S2 与 S5 不等它；它没准备好，L1 就继续服务，S4 延后 |

## 7. 已退役选项

- **O1 (a)（目录投影的模型面 surface 工具集）**：曾评估由模型直接提交 A2UI 组件数组与绑定表，并将 widget 与研报合并为从 `catalog.json` 投影出的四个 surface 工具（创建、按 `baseRev` 编辑、读取与列表），按组件 id 与绑定名编辑以避免长期翻译层。因 S0b 未通过而退役，改用 O1 (b)。
- **S0b 前置门**：S0b 门（`tools/list` 字节数、strict schema 与真实模型 smoke）于 2026-12-09/10 执行并收尾，codex 在两套投影面上的单次校验通过率分别为 0.45（44/97）与 0.53（43/81），均低于 ADR-056 D14 §13 基线 0.93，判定未通过并按原 D8 证伪规则将 O1 退回 (b)；详见 [S0b 模型面测量记录](../researches/2026-12-10-2968-s0b-model-surface.md) 与 [#2973](https://github.com/aimpact-inc/byok-sdk/issues/2973)。
