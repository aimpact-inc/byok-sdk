---
schemaVersion: archcontext.adr/v1
title: BYOK Bots 桌面多块动态研报：上游布局层 L1、compose_report 只带布局、块身份与单块重试、四个扩展点
decidedAt: 2026-12-04
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
  - module.sdk.protocol
---

# ADR-056：桌面多块动态研报

> **被 [ADR-0095](./ADR-0095-web-sourced-figures.md) 修订 D3、D8、D12、O4、O11 与 §3**（2026-12-27，[#3614](https://github.com/aimpact-inc/byok-sdk/pull/3614)，尚未实现）：研报数据块从「宿主绑定」一类变为「已核实」与「网页来源」两类，后者始终带标记。base 组件仍不能做数据块，也不是证据。

> **修订 2026-12-14（0.54.0，[#3214](https://github.com/aimpact-inc/byok-sdk/pull/3214) / [#3216](https://github.com/aimpact-inc/byok-sdk/pull/3216)）**：L1（`@byok-sdk/protocol/report-layout`）升级为 `dynamic_report.v2`，将核心通用目录 `aimpact-inc/byok/data/v1` 与可选金融扩展 `fin-ui` 解耦（无金融构建不再加载 `fin-ui`）；原延后至 [#2722](https://github.com/Ancienttwo/byok-sdk/issues/2722) 的真实模型检查已在 [ADR-0068](./ADR-0068-gen-ui-a2ui.md) S3 完成并归档于 [`docs/researches/2026-12-12-2968-s3-real-model-checks.md`](../researches/2026-12-12-2968-s3-real-model-checks.md)。

> **被 [ADR-0090](./ADR-0090-one-answer-one-object.md) 修订 O5 与 D8 的摘要卡**（2026-12-15，[#3275](https://github.com/aimpact-inc/byok-sdk/issues/3275)）：被引用的 widget 不再留在对话里，收进研报；研报在对话里是回复之后的一枚芯片，按下在右侧面板打开。研报的存储、引用与准入规则不变。

> **被 [ADR-068](./ADR-0068-gen-ui-a2ui.md) 部分取代**：D2、D14 被取代，D8 的渲染器换成 gen-ui（视觉不变量移入标准目录）；D3 随 ADR-068 O1 重定；D4、D5、D6、D11 保留为 Host 规则，单块重试仍走 `thread.retryReportBlock`；D15、D16 移入目录（D16 的穷举检查留作 Host 规则）；D12 已按 [#2975](https://github.com/Ancienttwo/byok-sdk/issues/2975) 修订为块注册表与存储出口两个扩展点，证据与文字检查移入 gen-ui 的 item 配置。逐条处置见 ADR-068 §3。

> **来源与追踪**：[#2704](https://github.com/Ancienttwo/byok-sdk/issues/2704) 的 D13（多块研报，RFC v3），总 issue [#2694](https://github.com/Ancienttwo/byok-sdk/issues/2694)。AiphaBee 答复的摘要见 [#2704 评论](https://github.com/Ancienttwo/byok-sdk/issues/2704#issuecomment-7399539745)；AiphaBee 的执行版是 Ancienttwo/aiphabee#2448（`docs/plans/dynamic-report-genui.md`，`main @ 2075fd1`）。证据整理在 [研报调研记录](../researches/2026-12-04-d13-dynamic-reports-aiphabee.md)（下称「调研」）。
> **承接**：[ADR-053](./ADR-0053-chat-dynamic-widgets.md)（widget 契约：`render_widget` host toolset、`snapshotRef`、`w<id>` 加 `rev`、固定高度、D6 上限、D8 安全、`upgrade_required`），[`nsh-app/src/ui/README.md`](../../examples/desktop-bot-app/nsh-app/src/ui/README.md)（shadcn/ui 单一组件与语义 token 规范，#2782 取代原 ADR-054），[ADR-052](./ADR-0052-desktop-native-ui-nsh-mixed.md) D2（能力集）与 D6（UI 层规范）。
> **部分修订**：D4「`rev` 自然有界、不另设 `rev` 上限」与 §3「需要更新数据时开新 Turn 重新组成新研报」已被 [ADR-062](./ADR-0062-report-patches.md)（跨 Turn `patch_report` 与 `WIDGET_LIMITS.revsPerReport = 100`）修订。
> **Owner 决定**：2026-12-04 Owner 同意 AiphaBee 的更正（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2704#issuecomment-7399706040)），并裁定 L1 放在 `@byok-sdk/protocol` 的 `./report-layout` 子路径，要求「使用最干净最统一的方式，不要硬兼容」「文档可以修正」。据此本 ADR 同时就地修正了 ADR-053 D3 与 ADR-052 §4（见两文末的 2026-12-04 修订）。同日 Owner 接受 §5 O2–O11 的全部建议（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2704#issuecomment-7400089625)），据此 ADR-053 的 D6 失败码与 D7.2–D7.4 缺失值一并就地修正（见 ADR-053 文末的第二条 2026-12-04 修订）。
> **交付与权威边界**：L1、Host 与 nsh-app 由切片 1–3 交付，切片 4 的真实模型检查已完成（D14），§5 已全部裁定。codex 与真实 Anthropic 模型的运行按 Owner 决定延后到 [#2722](https://github.com/Ancienttwo/byok-sdk/issues/2722)。L1 的 schema、上限、规则与错误码以 `@byok-sdk/protocol/report-layout` 为准，本 ADR 引用它们的名字与当前值，不另立权威。

## 1. 背景

ADR-053 让模型在对话里放单个 widget。D13 要的是多块研报或看板：模型给出章节、多栏、标签页，加上带引用的解读文字，数据仍由 Host 绑定。AiphaBee 为自己的云端 `/ask` 写了 RFC v3，并就桌面端答复了两次（2026-12-04，[调研](../researches/2026-12-04-d13-dynamic-reports-aiphabee.md) §1）。答复把研报拆成三层：与产品无关的布局层 L1（`dynamic_report.v1`）、各宿主自己的块注册表、各宿主自己的证据守门。

第二次答复（更正）改变了前提：AiphaBee owner 决定（AiphaBee D3）在 BYOK Bots 公版桌面应用之上定制自己的设备端版本，byok-sdk 是上游；并建议 L1 由 byok-sdk 发布（AiphaBee D8；byok-sdk 一侧已由 Owner 裁定，见 D2）。所以本 ADR 不再是「独立宿主复制 AiphaBee 的布局层」，而是「公版实现 L1、渲染与单块重试，并给定制版留出可替换的扩展点」。

L1 不替换今天存在的任何东西：公版没有多块研报，所以没有旧路径需要兼容，也不设 v0 过渡。

上游仍未定的事：AiphaBee D1（云端工具方案 A–D）、D2、D5（「AI 解读」语义角色的名字）、D7（定制版用哪套块）。它们都不改变公版的契约（D13）。

## 2. 决定

### D1. 范围与角色

- 公版（`examples/desktop-bot-app`）实现：消费 L1、`compose_report` 工具与 Host 校验、研报存储与投影、nsh-app 渲染、单块重试。
- 公版把两件事做成扩展点（D12）：块注册表与研报的存储出口。数字白名单的证据与禁词由 gen-ui 的 item 配置决定（D12）。定制版只替换这些实现，不改 L1、校验顺序、渲染层或 bridge。
- 公版不受 AiphaBee Phase 3 与 AiphaBee spec §9.15 #4 约束。这两条约束的是 AiphaBee 定制版接入扩展点的方式。公版代码、文案、测试与默认配置里不出现 AiphaBee、`BotConversationDO`、`turns.template` 或其配方名。
- 版本门槛：`LOCAL_BOT_MIN_AGENT_BUILD` 只约束 AiphaBee 定制版。公版用自己的门槛：bridge 版本（D7）、Host store schema 版本，以及渲染层的 `upgrade_required`（D10）。
- 与 AiphaBee D3 的关系：D3 已定为「基于公版定制」，所以扩展点是必需的。若 AiphaBee 以后改回两个独立宿主，公版不需要改：扩展点只是保持默认实现，没有任何默认实现依赖 AiphaBee。若 AiphaBee 定制版以后整体取代其 `apps/local-agent`，影响也只在定制版的扩展点实现里（它的存储出口写 `turns.template`，块用其设备模板的种类），公版不变。

### D2. L1 的来源与位置

- L1 包括：`dynamic_report.v1` 的 zod schema（布局 `reportLayoutSpec`、存储载荷 `reportPayload`、信封 `reportEnvelope`、块尝试 `reportBlockAttempt`）与布局的 JSON Schema 黄金文件；`REPORT_LIMITS`；纯函数 `validateReportLayout` 与规则枚举 `REPORT_SPEC_RULES`；五个报告级错误码 `REPORT_ERROR_CODES`；单块重试 `retryReportBlock` 与规则枚举 `REPORT_RETRY_RULES`；数字白名单比较器；块失败码格式；载荷组装、摘要与信封构建；以及黄金夹具（一份合法研报、每条布局规则一个非法样例、数字用例、单块重试场景）。契约见 `docs/spec.md`「Dynamic report layout (#2704)」。它只依赖 zod，不含 UI、Host 状态或产品词表；摘要用全局 WebCrypto（`crypto.subtle`），与 protocol 现有的 `pairDeviceDigest` 相同，不引用 Node 内置模块。
- **位置（Owner 已裁定）**：`packages/protocol/src/report-layout.ts` 与 `report-layout-numbers.ts`，以 `@byok-sdk/protocol/report-layout` 导出，与 `./constants`、`./agent-memory` 并列。这是 L1 唯一的一份：
  - 不新建包；
  - `examples/` 下不放副本；
  - 桌面应用不做再导出的转接层，Host 与 nsh-app 直接引用该子路径（nsh-app 在运行时用 `REPORT_LAYOUT_SCHEMA_VERSION`、`currentReadyAttempt`、`reportBlockStatus` 与 `canRetryReportBlock`，与 Host 判断同一份规则；切片 3 就地更正了原文的「`import type`」）；
  - AiphaBee 删除自己的 `packages/report-layout`，引用同一个子路径。
- **理由**：
  - 归属不变量（本 ADR 就地写进 ADR-053 D3 与 ADR-052 §4）：UI 与渲染代码不进 `packages/*`；不含 UI 的 schema 或校验器，有不止一个消费者时放进 `@byok-sdk/protocol`。L1 不含 UI，有两个消费者（公版桌面应用；AiphaBee 的 Worker 与定制版），符合这条。
  - `@byok-sdk/protocol` 已经依赖 zod（`packages/protocol/package.json`），已经有子路径导出，AiphaBee 已按 0.48.0 依赖它（先例：它引用 `RESIDENT_MEMORY_MAX_BYTES`）。放进去不给任何消费者增加依赖边，不给发布列车增加包。
  - 子路径只依赖 zod，不引用 protocol 的其他模块，所以 `@byok-sdk/protocol` 主入口的使用者不会把 L1 打进自己的 bundle。
- **备选（否决）**：新包 `@byok-sdk/report-layout`。它要在发布列车、`registry-expectations.json` 与 README 版本提及里各加一项，并做 npm 首发，换来的只是一个与 protocol 子路径等价的边界。
- **子路径的门禁**（切片 1 已落地）：
  - `packages/protocol/package.json` 的 `exports` 有 `./report-layout`，`tsup.config.ts` 的 `entry` 有 `src/report-layout.ts`。
  - `api-surface/entries.json` 有 `@byok-sdk/protocol/report-layout` 一条：`zod: true`、`thirdParty: ["zod"]`、`nodeBuiltins` 两层都为 false；`codegen: true`，因为 zod 的 `Function` 引用与 protocol 主入口相同；`budgetBytes` 为 18397（实测 16724 的 1.1 倍）。`api-surface/protocol.d.ts` 有 `// entry @byok-sdk/protocol/report-layout` 一节，README 的入口表由 `check:api-surface -- --update` 生成。
  - `packages/client/upgrade-manifest.json` 有一条 `impact: additive` 的条目 `report-layout-entry`，覆盖新入口与全部导出。
  - `check:version-authority` 与 `check:release-graph` 不受影响：子路径不增加包名，版本仍是列车版本 0.48.0，不需要升版本。
  - `docs/spec.md` 有该子路径的契约一节。
- **版本对齐**：黄金夹具以 `@byok-sdk/protocol/report-layout/testing`（`packages/protocol/src/report-layout-testing.ts`）发布，测试在 `src/__tests__/report-layout.test.ts`；夹具与 AiphaBee 交付的版本逐字相同，只改了 protocol 的引入后缀，并加入冻结时商定的 `binding_unavailable` 用例。布局的 `z.toJSONSchema` 输出是黄金文件 `src/__tests__/golden/report-layout.schema.json`。schema 一变，黄金文件与 `api-surface/protocol.d.ts` 都在同一个提交里变化。夹具只有这一份：AiphaBee 云端与定制桌面版都直接引用这个子路径跑同一套夹具，不各存一份，免得漂移（Owner 2026-12-04 决定）。它仅供测试使用：只能从测试代码引用，任何运行时代码都不得引用；它是独立入口，运行时入口不引用它，所以不会进入运行时包，`src/__tests__/report-layout-testing-boundary.test.ts` 在任何 workspace 运行时源码引用它时失败。只在测试中用到 protocol 的下游把它放进 `devDependencies`；运行时已依赖 protocol 的下游无需额外声明。AiphaBee 随列车版本升级依赖。
- 块仍是 ADR-053 的目录（13 个 base、13 个 finance，后两个 finance 组件见 D15），由公版块注册表（D12）接入；能做研报数据块的只有宿主绑定的种类（D3、O11）。
- **widget 规格是否也该迁移（核对结果，后续项）**：`examples/desktop-bot-app/src/widgets/` 是不含 UI 的 zod schema 与校验器（`spec.ts`、`validate.ts`、`limits.ts`），符合「不含 UI」。但它目前只有一个消费者：引用它的全在 `examples/desktop-bot-app` 内（Host 的 `src/host/**` 与 nsh-app 的 `import type`）；AiphaBee 云端用自己的目录（RFC v3 §1 G4 的 `packages/financial-facts/src/widgets.ts`），定制版是同一应用的定制构建，不是独立消费者。所以本 ADR 不迁移它。若 AiphaBee D7 选择公版的 11 个 finance 组件或合并两套，AiphaBee 就成为第二个消费者，届时按同一不变量把规格与校验器迁到 `@byok-sdk/protocol/widgets`，同一 PR 删除应用内的那份并改所有引用；迁移时 `validate.ts` 的 `Buffer.byteLength` 换成 `TextEncoder`，因为该子路径的 `nodeBuiltins` 应为 false。建议在 AiphaBee D7 定案时开这个后续 issue。

### D3. Host 契约：`compose_report` 只带布局（方案 D）

采用 AiphaBee 执行版的方案 (D)，不等 AiphaBee D1（O8）：`compose_report` 与 `render_widget` 在同一个 widget toolset 里，只带布局；每个数据块引用本 Turn 已成功的 `render_widget` 结果（`widgetId`）。`render_widget` 的参数、结果与 ADR-053 的全部规则不变。

- **声明**：`byok-desktop-widgets` server 增加第二个工具 `compose_report`。toolset id、audience `byok-desktop-widgets`、`taskContext`、`DaemonConfig.hostReservedToolsets` 的登记方式都沿用 ADR-053 D5；`approveTools` 加上 `compose_report`；每次调用换新断言，经同一个验证入口。K8 执行模板已经要求这个 toolset，不需要改。
- **参数**：L1 的布局 `reportLayoutSpec`。`blocks[]` 每项是 L1 的 `{ blockId, kind, binding }`：`blockId` 由模型给出（`b_…`），`kind` 是被引用 widget 的组件名，`binding` 是 `{ widgetId }`（ADR-053 的 `w<n>`）。L1 不解释 `kind` 与 `binding`，公版不在布局层加字段。工具描述写明：先用 `render_widget` 渲染每个数据块，最后调用一次 `compose_report`。
- **Host 校验顺序**：
  1. 断言验证（同 `render_widget`）。cancel 或 End 之后报 ADR-053 的 `WIDGET_TASK_INACTIVE`。
  2. 以下各步与写入在同一个同步步骤里完成：先 `await server.tasks.attempt(taskId)`，随后同步执行各项检查、`BEGIN IMMEDIATE`、事务内 K8 活跃检查、写入、`COMMIT`，中间没有 `await`（与 ADR-053 D5「等待与写入原子步」相同），这样并发的 `replaces` 不会在检查与写入之间改变被引用的 rev。
     - 检查分三段，顺序固定（`src/host/reports/service.ts` 的 `composeReport`），第一个失败即返回：
       1. `validateReportLayout(args, hooks)`（L1 纯函数）按 L1 的固定顺序检查序列化字节（超过 `REPORT_LIMITS.maxSpecBytes` 即拒绝，不做 schema 校验）、schema、树结构、嵌套、引用闭合、原始 HTML 与禁词，失败报 `REPORT_SPEC_INVALID { field, rule }`；`rule: "schema"` 时没有 `field`，改为 `issues`：schema 拒绝的每个字段各一项 `{ pointer, problem, expected? }`（`pointer` 为 JSON Pointer，`problem` 取自 `REPORT_SCHEMA_PROBLEMS`），模型一次改完。`hooks.forbiddenTerm` 是禁词扩展点（D12），作用于 L1 列出的全部文字（标题、副标题、节标题与说明、标签页名、`narrative.markdown`、`callout.title` 与 `callout.body`）。
       2. 块注册表按 `blocks[]` 的顺序解析每个块（D12），失败报 `REPORT_SPEC_INVALID`，`rule` 用公版自己的 `block_ref_*` 枚举（`src/host/reports/extensions.ts` 的 `BLOCK_REF_RULES`，与 L1 的规则枚举分开）。对一个块依次检查：
          - `block_ref_unknown_kind`：注册表不认识这个 `kind`。
          - `block_ref_model_filled`：`kind` 是模型填写的种类（O11），即全部 base 组件。其中包括 `choice`、`form`、`confirm_action`（每个 widget 只有一个操作面，ADR-053 D7.3），也包括 `tabs`（研报有自己的标签页，避免两层标签和 ADR-053 的深度 8 问题）。
          - `block_ref_binding`：`binding` 不恰好是 `{ widgetId: "w<n>" }`。
          - `block_ref_not_found`：本 Bot 没有这个 widget。其他 Bot 的 widget 也报这一条，不透露它是否存在。
          - `block_ref_other_turn`：widget 属于另一个 Turn。
          - `block_ref_folded`：widget 已被 clear 折叠。
          - `block_ref_kind_mismatch`：`kind` 与该 widget 的组件不一致，包括把 base widget 写成 finance 种类。
          - `block_ref_duplicate`：前面的块已引用同一个 widget。
          `issues[0].pointer` 对 `block_ref_unknown_kind`、`block_ref_model_filled` 与 `block_ref_kind_mismatch` 是 `/blocks/<i>/kind`，对其余规则是 `/blocks/<i>/binding`。
       3. L1 的数字白名单：`hooks.evidence(blockId)` 返回证据来源（D12）对已解析块给出的数值，`hooks.subjectCodes` 是证据来源给出的标的代码。失败报 `REPORT_NARRATIVE_UNSUPPORTED_NUMBER { field, token }`。
       L1 只在最后的数字步骤读 `evidence` 与 `subjectCodes`，此时参数已通过 schema 检查，所以 Host 在第一次读这两个钩子时解析全部块。L1 返回结构或文字错误时先报它；否则块引用错误先于数字错误报告。这样，块引用写错的研报报的是引用本身，而不是因缺证据而起的数字错误。（Host 切片按此顺序实现，就地修正了原文「解析不了的块没有证据（null），所以引用它的数字先报 `REPORT_NARRATIVE_UNSUPPORTED_NUMBER`」。）
     - 每个块的第一次尝试由注册表写出（D5）。默认注册表只写 `ready`（O3）。`composeReportPayload` 组装 L1 载荷：
       - `REPORT_NO_READY_BLOCK` 只会来自把第一次尝试写成 `failed` 或 `unavailable` 的注册表，默认注册表不会产生它。
       - L1 的载荷上限在组成时到不了：布局不超过 16 KiB，8 个按 L1 字段上限写满的第一次尝试经 JSON 转义后约 35 KiB，合计低于 64 KiB（Host 测试按上限构造并断言了这一点）。Host 仍按 L1 的返回值映射它。重试追加尝试时它可以出现（D4、D7）。
     - 信封不在这一步生成（D5），但它的大小在这一步检查：`composeReportPayload` 接受后、写入之前，Host 用 L1 的 `reportEnvelopeFits(payload, subjects)` 同步判断 `buildReportEnvelope` 能否成功（同一个信封，摘要用等长的占位值）。信封放不下（例如各写满 48 个需要转义字符的 8 项 `staleDatasets` 超过 2 KiB）时报 `REPORT_PAYLOAD_LIMIT`（研报过大），正文与载荷超限相同，什么都不写，不消耗 `r<n>` 编号。组成时的 `REPORT_PAYLOAD_LIMIT` 只来自这一项检查。
     - 每个 Turn 至多 1 份研报（O9，`WIDGET_LIMITS.reportsPerTurn`）：在 store 事务里、K8 活跃检查之后检查，第二次调用报 `REPORT_TURN_LIMIT`（`reason` 为 `reports-per-turn`，`pointer` 为空）。这一条也挡住了引擎传输重试造成的重复研报（`compose_report` 没有 actionKey）。被拒绝的调用不消耗 `r<n>` 编号。
     - 经存储出口写入（D5、D12）。
- **数字白名单的默认证据**：被引用块中 finance 条目的快照数值。这些快照按 ADR-053 D5 从本 Turn 自己的 MCP 观测中复制而来，正是模型看过的工具结果被 `pointer` 选中的部分，也是用户在该块里能核对的数字。不取整份工具结果：那样叙述里会出现任何块都没显示的数字，用户无从核对。`event_timeline` 的快照没有数值字段，它显示的数字在每个事件的 `title` 与 `terms` 文字里（如 `HK$0.35 per share`），默认证据用 L1 自己的分词（`extractReportNumbers`）从这两段文字读出数字。链接 `label` 不是证据：它是来源的名称，不是事件数据（Owner 裁定，#2704），所以引文与原文对同一个数字切分一致，L1 豁免的日期、年份与标识（`FY2025`）不成为证据（#2704，D13 实测 §9.3）。模型写进 base widget 的数字不是证据（O4），base 组件也不能做数据块（O11），所以模型不能先把编造的数字写进 `key_value`，再在叙述里引用它。豁免项（日期、年份、期间标签、标的代码、序号、列表编号、标的个数）、四舍五入与单位换算都按 L1 比较器，公版不另写规则。没有引用的文字（研报标题与副标题、节标题与说明、标签页名）可以用任何块的证据，并且其中的期间个数（不带符号、小数与单位的整数，后接 sessions、trading days、days、weeks、months、quarters、years 或 个交易日、交易日、日、天、周、个月、月、个季度、季度、年，如「近 60 个交易日」）也豁免：价格图显示 60 个点而不显示 60 这个数，标题与说明却需要说出区间；叙述与提示框引用了块，期间个数仍须有证据（Owner 裁定，#2704）。D13 实测（`docs/researches/2026-12-04-d13-real-model-checks.md` §9.3）后，L1 比较器另补四处：带空格的中文日期与日期区间（`10 月 12 日`、`11 月 18–19 日`、`11月18日至19日`，月 1–12、日 1–31），英文月份名日期与日期区间（`Oct 12`、`Nov 18–19`、`3 December`，月份全称或缩写，日 1–31），量级词 `百万`、`mn` 与整词 `thousand`、`million`、`billion`（`13,900 百万港元`、`HKD 13,900mn`、`HKD 13,900 million` 对应 1.39e10），以及上面的期间个数。重跑（实测 §10）后再补一处：列表或链条末尾写一次的量级词作用于其中每个不带单位的数字（`13,900、14,870、17,480 百万港元`、`14.87 → 16.21bn`，数字之间只隔 `、 , ， → ~ ～ – — to 至 到`）；写在节标题等别处的单位（`单位：百万港元`）不作用于正文，因为标题与正文是不同字段（Owner 裁定，#2704）。glm-5.3-flash 实测（§11）后又补四处：`至`/`到` 前可带方向动词（`由 980 增至 1,520 百万港元`），数字两侧的 markdown 强调（`**13,900**`）不属于数字，`trading sessions` 算期间词，斜线月/日（`9/7`，月 1–12、日 1–31）按日期豁免。被引用文字里的期间个数仍须有证据（Owner 维持原裁定）；`docs/spec.md` 的「Dynamic report layout (#2704)」是完整列表。
- **错误**：工具结果沿用 ADR-053 D6 的拒绝正文 `{ error, reason, issues, truncated }`，`isError: true`。
  - `error` 取 L1 的报告级码 `REPORT_SPEC_INVALID`、`REPORT_NARRATIVE_UNSUPPORTED_NUMBER`、`REPORT_PAYLOAD_LIMIT`、`REPORT_NO_READY_BLOCK`（`src/widgets/types.ts` 的 `ReportToolErrorCode`），或 Host 状态码 `WIDGET_TASK_INACTIVE`（ADR-053 D6）、`REPORT_TURN_LIMIT`（新增，含义与 `WIDGET_TURN_LIMIT` 平行）。L1 的报告级码集合是固定的，Host 状态不属于布局层，所以用 Host 码；`REPORT_TURN_LIMIT` 不在 `REPORT_ERROR_CODES` 中。
  - `rule: "schema"` 时，L1 的每个 issue 转成 `issues` 的一项：`pointer` 原样带过，`keyword` 是 `problem`，`message` 说明问题并在有 `expected` 时附上；条数以 `WIDGET_LIMITS.issues` 为上限，超出时 `truncated` 为真。
  - 其他 `rule` 下，L1 的 `{ field, rule }` 转成 `issues` 的一项：`pointer` 是由 `field` 换算的 JSON Pointer（`elements[5].props.markdown` → `/elements/5/props/markdown`），`keyword` 与正文的 `reason` 都是 `rule`。`REPORT_NARRATIVE_UNSUPPORTED_NUMBER` 的 `reason` 与 `keyword` 是 `unsupported_number`，`message` 带上 `token`：那是模型自己写的文字，改正时需要它；Host 不记日志。`REPORT_NO_READY_BLOCK` 的 `pointer` 是 `/blocks`，`REPORT_PAYLOAD_LIMIT` 的为空。
  - 块失败码只有一种格式（O10）：ADR-053 D6 的码已在 Host 切片中改为大写，直接满足 L1 的 `/^[A-Z][A-Z0-9_]{2,63}$/`，写进块尝试时不做映射。渲染层遇到不认识的码显示通用失败。
- **成功结果**：`structuredContent` 为 `{ id }`（`r<n>`，D5），不带任何数值，与 `render_widget` 只回 `{ id, rev }` 一致。
- **AiphaBee D1**：不影响公版。D1 是 AiphaBee 云端 `/ask` 的工具选择；L1 的 `binding` 由宿主定义，所以公版的工具契约只由本 ADR 决定（O8）。

### D4. 块身份、尝试与单块重试

L1 照 AiphaBee 执行版 §3.5（更正的补充节）定义块与重试，原样采用。公版 v1 的 Host 只用其中一部分，这是公版 Host 的限制（O3），不是 L1 的规则。

- **L1（§3.5）**：
  - 每块一个稳定的 `blockId`，由模型在布局里给出，Host 接受后不再改变。块保留它的原始 `binding` 与 `attempts[]`。尝试 id 为 `a1`、`a2`…；`ready` 尝试带 `ref`、快照引用与 SHA-256 摘要、`asOf` 与可选的 `staleDatasets`；`failed` 与 `unavailable` 尝试带块失败码与可选的 `ref`。块的状态是最新一次尝试的状态。
  - 第一次就失败的块也能进研报（`failed`，或从没取到数据的 `unavailable`），只要至少一个块是 `ready`。
  - 单块重试：宿主用该块的原始 `binding` 重跑一次，把结果交给 `retryReportBlock`，追加一个尝试；`blockId`、布局、其他块与它们的尝试都不变，摘要重算。只有 `failed` 或 `unavailable` 的块能重试。拒绝报 `REPORT_RETRY_REJECTED { rule }`，规则按 L1 的顺序：`unknown_block`、`block_ready`、`attempt_limit`、`binding_unavailable`、`attempt_invalid`、`duplicate_attempt`。宿主不能重跑绑定时以 `null` 调用，得到 `binding_unavailable`，不记录尝试。重跑之前先调 `canRetryReportBlock(payload, blockId)`：它只凭已存研报判断前三条（`unknown_block`、`block_ready`、`attempt_limit`），必然被拒时不重跑、不花费取数；界面也用它决定是否显示「重试」。`retryReportBlock` 内部先调它，规则顺序只在 L1 定义一次。
  - 每块至多 `REPORT_LIMITS.maxAttemptsPerBlock`（4）次尝试。
- **公版 v1 Host 的策略（O3）**：
  - 研报只引用成功的 `render_widget` 结果。失败的调用不写条目、不返回 id（ADR-053 D7.1、D7.2），模型拿不到可引用的句柄，所以每个块的第一次尝试都是 `ready`。
  - 默认注册表不能重跑绑定：finance 绑定只能在发起调用的 task 内、经进程内 MCP 观测索引解析，task 拆除后索引清空（ADR-053 D5「记录位置」、O3，`docs/spec.md` 的「In-process task MCP observation index」），Host 也不自己调用数据工具（ADR-053 Q1）。默认注册表的 `rerun` 总是返回 null，所以能被重试的块（`failed` 或 `unavailable`）得到 `REPORT_RETRY_REJECTED { rule: "binding_unavailable" }`；渲染层不显示重试按钮。默认注册表自己写出的块都是 `ready`，对它们的重试先由 `canRetryReportBlock` 得到 `block_ready`，返回当前 `rev`。
  - 重试机制本身完整实现（`k8.retryReportBlock`，D7），供绑定可以重跑的注册表（例如定制版的配方）使用。
- **Host 的重试流程**（`src/host/reports/service.ts` 的 `ReportService`）：
  1. 读已存研报，调 `canRetryReportBlock`。`block_ready` 返回当前 `rev`；其他拒绝按 D7 映射，不重跑。
  2. 调注册表的 `rerun(block, "a<n+1>", { botId, turnId })`，这一步可以等待。（已由 [ADR-068](./ADR-0068-gen-ui-a2ui.md) D5 修订：scope 还带上该块解析时固定的数据请求。）
  3. 在 store 事务内，对当时最新的已存研报调 `retryReportBlock(payload, blockId, attempt 或 null)`。接受后再用 L1 的 `reportEnvelopeFits` 按该研报的 `subjects` 检查新载荷的信封，放不下时按载荷超限拒绝（D7 的 `method_failed`）。都通过时写入新载荷，追加 `ready` 尝试的条目副本，`rev` 加 1。拒绝时什么都不写，研报保持原来的 `rev` 与载荷。
- **研报 `rev`**：接受时为 1，每次被接受的重试加 1。单块重试下每块至多 4 次尝试、至多 8 块（D6），`rev` 自然有界；引入跨 Turn `patch_report` 后由 [ADR-062](./ADR-0062-report-patches.md) 统一增设 `WIDGET_LIMITS.revsPerReport = 100` 上限。
- **配额**：重试是 Host 的动作，不是模型的工具调用，不经模型，不经 K8，不产生输入条目，不计入 ADR-053 的 `widgetsPerTurn`。被重试的块原先没有证据，叙述的白名单不可能依赖它，所以重试后不重做白名单检查。
- **并发**：同一块同时只有一次重试在跑；第二次请求等同一结果。L1 报 `block_ready`（块已有成功尝试）时 Host 返回当前 `rev`，所以重复点击是幂等的。不同块的重试各自在事务内基于最新研报追加，互不覆盖。
- **验收**：L1 黄金夹具的 `RETRY_SCENARIO`（一块成功、一块第一次失败 → 仍成报 → 只重试失败块 → 成功块与布局不变）是公版单块重试的验收用例。Host 切片（`src/host/reports/reports.test.ts`）用一个绑定会先失败后成功的测试注册表经 `compose_report` 与重试路径跑这组夹具，断言成功块的尝试与快照摘要、布局、叙述字节不变，失败块追加一次尝试，`digest` 重算，研报 `rev` 加 1，`rejected` 各项按 D7 映射；并用默认注册表断言 `binding_unavailable`。

### D5. 存储、信封与 `k8.view`

- **Host store**：新增 `reports` 表与 `report_seq` 计数器，store schema 从 5 升到 6。5 到 6 的迁移只新增这张表、它的两个索引与计数器，不改已有行。更旧的 Host 打开新 store 时按现有规则拒绝；本 Host 读 1 到 6，拒绝 7 及以上（`assertSupportedStore`）。每份研报一行，列为：
  - `bot_id`、`turn_id`；
  - `anchor`：锚点基数；
  - `rev`；
  - `payload`：L1 载荷（`ReportPayload`），只有布局与每块的尝试记录，不含块数据；读出时按 L1 schema 校验，且 `reportId` 必须等于该行的 `r<n>`，否则按 store 格式错误拒绝；
  - `subjects`：信封摘要的标的代码，组成时由证据来源给出（D12）；
  - `items`：每个 `ready` 尝试所引用的条目副本，每项为 `{ ref, item }`，`ref` 等于该尝试的 `snapshot.ref`。
- **信封不入库**：`buildReportEnvelope` 用 WebCrypto 异步计算摘要，而 D3 的写入在同步步骤里，所以 Host 不存信封，`k8.view` 每次从 `payload` 与 `subjects` 构建。（Host 切片就地修正了原文「每行存信封」。）
- **默认注册表写出的 `ready` 尝试**：
  - `attemptId` 为 `a1`，`ref` 为 `w<n>`。
  - `snapshot.ref` 为 `w<n>@<rev>`，指向被引用的 `(widgetId, rev)`。
  - `snapshot.digest` 为该 rev 条目副本的规范 JSON（L1 的 `canonicalReportJson`）的 SHA-256。
  - `asOf` 为 finance 条目的 `source.asOf`；不写 `staleDatasets`。
- **默认的标的代码**：finance 条目的 `props.code`，加上 `peer_comparison` 与 `metric_table` 的公司代码、`change_list` 的条目代码。只取由 1–24 个 `[A-Za-z0-9.:_-]` 字符组成的代码，去重后至多 8 个。它们既进信封摘要，也是数字白名单豁免的标的代码。
- **为什么复制被引用的条目**：叙述的数字是对着接受时那一 rev 的快照核对的。之后另一个 Turn 用 `replaces` 改写被引用的 widget（ADR-053 O5 允许跨 Turn 替换），研报若跟随新 rev，叙述就会和数字对不上。所以每个 `ready` 尝试固定 `(widgetId, rev)` 与快照摘要，Host 在研报行里保存该 rev 的条目副本。widget 记录仍是 widget 当前状态的唯一权威；研报行里的副本是「研报引用了什么」的权威，由摘要寻址，二者是不同的事实。`render_widget` 不因被引用而多出任何拒绝。
- **信封**：L1 的 `reportEnvelope`（≤2 KiB）：`schemaVersion`（字符串 `"dynamic_report.v1"`）、`reportId`、`status`、`title`、`layout`、`digest`，`summary` 中的标的、块数、就绪块数、降级块数、`asOf`、`staleDatasets`，以及可选的 `error`。`k8.view` 读取时由 L1 的 `buildReportEnvelope` 生成。公版只写被接受的研报，所以 `status` 总是 `completed`；被拒绝的调用不写任何东西（与 ADR-053 相同）。
  - `summary.asOf`：L1 取各 `ready` 尝试 `asOf` 中最早的一个。摘要卡只显示一个日期，它不能让研报看起来比最旧的数据新；各块自己的日期仍在块上显示（AiphaBee 与本 ADR 一致，2026-12-04 由 L1 统一改正）。
  - `summary.staleDatasets`：L1 取各 `ready` 尝试 `staleDatasets` 的并集。默认注册表不判过期，所以为空列表；过期数据照常显示。
  - `digest`：L1 的 `reportDigest`，即载荷规范 JSON 的 SHA-256，用来发现损坏，不防篡改。
  - 2 KiB 上限：默认注册表写出的研报信封不超过 2 KiB（Host 测试按 80 字符的控制字符标题、8 个 24 字符标的与 8 个块断言）。L1 的字段上限按字符计，本身并不保证这一点（例如 8 项 `staleDatasets` 各写满 48 个需要转义或多字节的字符），所以 L1 的 `reportEnvelope` 另外检查序列化后的 UTF-8 字节数，超过即拒绝。自定义注册表写出这样的尝试时，组成与重试在写入前用 L1 的 `reportEnvelopeFits` 发现它，按 `REPORT_PAYLOAD_LIMIT` 拒绝，什么都不写（D3、D4）。
- **`k8.view`**：每份研报在 transcript 中是一个条目，`kind: 'report'`，key 为 `r<n>`（Host 计数器的十进制值，不补零，与 `e`、`t`、`q`、`w` 前缀互不相交），带 Host 盖章的 `rev`、L1 `schemaVersion` 与信封，`folded` 与 widget 同规则。条目不带载荷：`k8.view` 每次返回整份快照（ADR-053 D6），完整研报经 D7 的 `k8.report` 按需读取。新 rev 以新对象、同一 key 下发，List 原位替换。
  - 构建不出信封的研报：组成与重试只写信封放得下的载荷，所以 `buildReportEnvelope` 在 `k8.view` 中被拒只来自损坏的 store 或更严的 L1，是 Host 缺陷。Host 记录错误日志，并照常放置这一份研报的条目，只是 `envelope` 为 `null`；其他条目与其他研报不受影响，`k8.view` 照常返回。摘要卡对它显示「This report can’t be shown.」（`muted-foreground`，三种语言），不显示计数，「Open report」不可用（D8）。读出时连 L1 载荷 schema 都通不过的行仍按 store 格式错误拒绝（见上文 `payload`）。
- **锚点**：基数的确定方式同 ADR-053 D2（第一次写入时固定，没有 input 条目时取当时该 Bot 最大的 entry `seq`），位置为 `seq + 0.6875`：在本 Turn 所有 widget（`seq + 0.625`）之后，question（`seq + 0.75`）与 reply 之前。
- **被引用的 widget 仍留在 transcript**（O5）：每个 widget 照 ADR-053 显示自己的卡片，研报摘要卡跟在后面。把被引用的卡片折叠进研报会在 Turn 进行中移除视口内的行，违背 ADR-053 D2 的「不移动阅读位置」。

### D6. 上限

- 布局层上限一律用 L1 的 `REPORT_LIMITS`，公版不覆盖：`maxElements` 40、`maxDepth` 4、`maxBlocks` 8、`maxAttemptsPerBlock` 4、`maxSpecBytes` 16 KiB、`maxPayloadBytes` 64 KiB。L1 改值时随包更新，公版不改代码。原来的信封上限 `maxEnvelopeBytes`（2 KiB）已随 [#2975](https://github.com/Ancienttwo/byok-sdk/issues/2975) 删除：摘要信封由 gen-ui 的 `summaryEnvelope` 生成，只含计数、rev、digest 与 `asOf`，不随模型文字变长。
- `maxPayloadBytes` 只计 L1 载荷（布局与尝试记录）。AiphaBee 估计尝试记录最坏约 13 KiB，64 KiB 足够；不采用 AiphaBee 可选的 32 KiB。条目副本不计入，各自受 ADR-053 的 64 KiB 条目上限约束（最多 8 × 64 KiB），由 `k8.report` 按需读取。
- Host 自己的配额：每 Turn 1 份研报（O9）。它是 `WIDGET_LIMITS.reportsPerTurn`，与 ADR-053 的 widget 配额在同一个上限模块 `src/widgets/limits.ts` 里。
- 不变量：`REPORT_LIMITS.maxBlocks` 不大于 ADR-053 的 `widgetsPerTurn`（`examples/desktop-bot-app/src/widgets/limits.ts:8`），二者现在都是 8。(D) 下每个块消耗本 Turn 一个 widget 配额，块数大于配额的布局永远组不成。单块重试不计入 `widgetsPerTurn`（D4）。Host 切片加一个测试断言这条不变量；改动任何一边都要保持它，提高 widget 配额按 ADR-053 D6 处理。

### D7. Bridge

- 新增两个方法，`rendererMethods` 与 `hostMethods` 都加入，类型在 `src/bridge/domains/*.ts`：

  ```ts
  'k8.report': {
    params: { botId: string; itemKey: string };  // itemKey 为 r<n>
    result: ReportRead;                          // { rev, payload: ReportPayload, items: { ref, item }[] }
  };
  'k8.retryReportBlock': {
    params: { botId: string; itemKey: string; blockId: string };
    result: { rev: number };
  };
  ```

- 方法类型在 `src/bridge/domains/k8.ts`；`ReportRead` 是 `src/host/store/types.ts` 中的纯类型，与 `ReportRecord` 同处，所以 nsh-app 的 `import type` 不会牵入 Host 的运行时模块。`items` 每项是 `{ ref, item }`，`ref` 等于某个 `ready` 尝试的 `snapshot.ref`。（Host 切片就地把原文的 `payload: Json; items: Json[]` 改成了实际的形状。）
- 错误码沿用 `BridgeErrorCode`，不新增：
  - `invalid_params`：参数不是对象或缺字段；未知条目，包括其他 Bot 的条目（「Unknown report for this Bot」）；L1 的 `unknown_block`、`binding_unavailable`。
  - `method_failed`：L1 的 `attempt_limit`；重试后载荷超过 `maxPayloadBytes`（`retryReportBlock` 返回 `REPORT_PAYLOAD_LIMIT`），或新载荷的信封放不下（`reportEnvelopeFits` 为假，D4），二者同为「The report is over the payload limit」。
  - `block_ready` 不是错误，返回当前 `rev`（D4）。
  - `attempt_invalid` 与 `duplicate_attempt` 表示 Host 自己写错了尝试，按内部错误处理。
- `bridgeVersion` 从 8 升到 9，`schemaVersion` 不变（文件结构没变）。Host 切片同时改了 `BRIDGE_VERSION`、生成的 `bridge-contract.json`、Rust `EXPECTED_BRIDGE_VERSION`、byok-shell 与 byok-nsh-adapter 测试里的假 Host、nsh-app 的版本断言，并通过 bridge 契约测试。

### D8. nsh-app 渲染

先在 `nsh-app/DESIGN.md` 写好研报摘要卡与完整视图的 motion inventory，再写页面代码（ADR-052 D6）。

- **摘要卡（transcript）**：一张 `Card`，所有状态下总高度相同（ADR-053 D2），只读信封、不读载荷：标题与副标题各一行（截断；信封没有副标题，副标题行是研报类型与 `subjects` 代码），一行计数（块数、就绪块数、未加载块数，文字加符号；信封只有 `degradedBlockCount`，分不出 `failed` 与 `unavailable`，所以合为「未加载」，读屏读文字），一行报告级「Data as of」，一个固定高度的提示行（有未加载块、有 `staleDatasets` 或需要升级时各一句），页脚是「Open report」按钮。Host 放置的不带信封的研报（D5）保持同一框架与高度，正文只有一行 `muted-foreground` 的「This report can’t be shown.」，「Open report」不可用。卡片不显示叙述文字和图表。验收照 ADR-053 D2：在真 NSH List 中让视口内的摘要卡换 rev，卡片与下一行的 Y 坐标不变。
- **完整视图**：复用 P7 的 detail 路由（#2702 D11）：窗口至少 1100 pt 时在 inspector 列，较窄时在右侧 `Sheet`，关闭后焦点回到「Open report」（`RestoreFocus`）。`store.ts` 的 `WidgetDetail.widgetId` 改为 `itemKey`（`w<n>` 或 `r<n>`），所有用处在同一个 PR 改完，不保留旧字段。视图有「Report」与「Data」两个标签页，`Technical details`（`Disclosure`）里放 `r<n> · revision <r>`、`dynamic_report.v1`、各块的 `w<n>` 与尝试次数（Owner D12 的做法）。载荷经 `k8.report` 读取，按 `(itemKey, rev)` 存在 `store.ts`，rev 变化时重读。
- **节点映射**（只组合 `src/ui`，缺的外观在 `src/ui` 加 variant）：
  - `report_root`：视图头部（标题、副标题、报告级 Data as of）与纵向堆叠。
  - `section`：节标题与说明（`muted-foreground`），节之间 `Separator tone="subtle"`。
  - `grid`：按 `columns` 分栏；内容宽度不足两栏时退成一栏（inspector 列的 `w-70` 总是一栏）。
  - `tabs` / `tab_panel`：`ui/Tabs`，与 widget 的 `tabs` 同一外观与键盘行为。
  - `narrative`：新的 `ui` 组件（暂名 `AiNarrative`），内部是 `MarkdownView`，固定 `html: false, images: false, links: false`，与 ADR-053 D8 的 `text` 相同；正文下方列出所引用块的标题。
  - `callout`：同一个 `AiNarrative` 外观，带 tone 符号（`info` 为 ⓘ，`caution` 为 ▲ 用 `warning` 色，`neutral` 无符号）与标题；不用 `Notice`，因为 `Notice` 的底色表示应用自己的状态，不应拿来装模型文字。
  - `data_block`：块的主体，复用 widget 卡片的 body 绘制（`WidgetBody` 与目录分派），不带卡片页脚的 Expand（已在展开视图中）。块与内容等高，不裁切（视图本身滚动；ADR-053 D2 的固定高度只约束聊天列表里的卡片，2026-12-06 Owner 指出固定高度截断了内容后修正）；`compact` 另带 `layout: 'compact'`。finance 块下方显示来源与块级 Data as of。
- **四条视觉不变量**（AiphaBee 答复第 7 题，与平台无关）：
  1. 「AI 解读」隔离：`narrative` 与 `callout` 一律在 `AiNarrative` 外观里，带「AI 解读」标签（文字加符号，三种语言都有），与已核验的数据块在底色和左侧竖线上分开。数据块都是宿主绑定的种类（O11），所以研报里没有模型填数的数据块。
  2. 缺失值留空（O7）：研报与单独的 widget 卡片中，缺失值都显示为空，`accessibilityLabel` 读作「无数值」。ADR-053 D7.2–D7.4 已就地改为留空；渲染与测试的修改见 D14 切片 3。
  3. Data as of：报告级（视图头部与摘要卡）与块级都显示；过期数据照常显示，不隐藏。
  4. 块失败用静音状态：`failed`、`unavailable` 与渲染层的绘制失败都用 `muted` / `muted-foreground` 加符号与文字，不用 `destructive`。
- 用户可见文案不出现 Host、BYOK、OAR 等词；`upgrade_required` 文案用 `{app}` 占位。每条新文案同时进 `en.json`、`zh-Hans.json`、`zh-Hant.json`。只用键盘、只用读屏能打开研报、在标签页间切换、读到「AI 解读」标签与每块的 Data as of，是验收项。

### D9. 语义 token：AI 解读外观

在桌面 UI 语义 token 层（现行规范见 [`nsh-app/src/ui/README.md`](../../examples/desktop-bot-app/nsh-app/src/ui/README.md)）加一组语义 token（对应 #2694 D13）。名字是公版与 AiphaBee 共用的契约（AiphaBee D5 采用这组名字）；色值各自定，下游覆盖时须过同样的对比度门槛：

| Token | 用途 | Light | Dark | `theme.test.tsx` 门槛 |
|---|---|---|---|---|
| `ai-narrative` | `AiNarrative` 底色 | `#f2f1fc`（`systemIndigo` 8% 叠在 `card` 上） | `#34344b`（暗色 `systemIndigo` 16% 叠在 `card` 上） | 与 `card` 的差别由竖线承担，不设对比度门槛 |
| `ai-narrative-foreground` | 叙述正文与「AI 解读」标签文字 | `#000000` | `#ffffff` | 对 `ai-narrative` ≥ 4.5:1（约 18.8 / 12.1） |
| `ai-narrative-rule` | 左侧竖线与标签符号（非文字） | `#5856d6`（`systemIndigo`） | `#7d7aff` | 对 `ai-narrative` 与 `card` ≥ 3:1（约 5.1 / 3.5，对 `card` 约 5.7 / 4.1） |

- `muted-foreground` 在 `ai-narrative` 上（引用块标题）也纳入 4.5:1 门槛（约 4.7 / 4.8）。
- 两种外观都给值，写进 `nsh.json` `"theme"`（详见 [`nsh-app/src/ui/README.md`](../../examples/desktop-bot-app/nsh-app/src/ui/README.md)），不分平台。只有 `src/components/ai-narrative.tsx`（原 `src/ui/AiNarrative.tsx`）用这组 token，类名是 `bg-ai-narrative`、`text-ai-narrative-foreground`、`border-ai-narrative-rule` 与标签符号的 `text-ai-narrative-rule`（表中「标签符号」一栏；`scripts/nsh.test.mjs` 检查别处不引用）。定制版在 `nsh.json` `"theme"` 只覆盖这三个 token 换主题。

### D10. 兼容

- 公版的 shell 与 Host 一起发布，bridge 版本不同时 `hello` 互相拒绝（D7）；更旧的 Host 拒绝打开新 store（D5）。所以旧桌面不会收到研报。
- 同一构建内渲染层落后于 Host（合并顺序，或定制版的块注册表新增了渲染层没有的块种类），以及 `schemaVersion` 或某个节点类型不被渲染层认识时，显示 ADR-053 的 `upgrade_required` 外观（「This report needs a newer version of {app}.」与「Check for updates…」，组件与版本只进 Technical details），不猜着渲染：信封的 `schemaVersion` 不被认识时，摘要卡与完整视图都是这个外观，也不读载荷；载荷的 `schemaVersion` 或节点类型不被认识时，完整视图整体是这个外观（摘要卡只读信封，照常显示）。完整视图中单个未知块种类显示该块的 `upgrade_required`，其余照常。这与 L1 对读者的要求一致：不认识的版本或种类降级为升级或不支持状态。
- Host 只接受 L1 的 `schemaVersion`；其他值在 L1 的 schema 检查中报 `REPORT_SPEC_INVALID`（`rule: "schema"`），不写条目（与 ADR-053 D7.1 对 `specVersion` 的处理一致）。
- `upgrade_required` 是唯一的回退。公版今天没有研报，L1 不替换任何现有路径，所以没有 v0 格式、没有旧研报的读取分支，也不为没有 `attempts[]` 的块保留形状。

### D11. 安全

继承 ADR-053 D8，不放宽：

- 规格没有 HTML、图片、链接、表达式或样式成员。L1 拒绝 markdown 中的原始 HTML（`rule: "raw_html"`）。叙述与 callout 的 markdown 渲染固定 `html: false, images: false, links: false`；AI 文字中的链接只显示为文字，不构造链接控件。Host 不解析 markdown。
- `citations` 只能是同一研报的 `blockId`，由 L1 的引用闭合规则检查。
- 研报不含交互块（D3），不经研报收集任何输入；重试是 Host 自己的动作，不向 Bot 发送消息。
- 默认禁词表只拦截凭据形状的字符串（O2），保护 ADR-053 I1：模型不能借研报正文回显凭据。实现复用 `@byok-sdk/protocol` 的 `redactSecrets`：它会改动的文字即命中。所以 `key: …`、`token=…` 这类形状的正文也会被拒，模型改写措辞即可。拒绝不回显命中的文字。

### D12. 扩展点

> **2026-12-12 修订（[#2975](https://github.com/Ancienttwo/byok-sdk/issues/2975)）**：原来的四个扩展点减为两个。数字白名单的证据来源与禁词表不再是 `ReportExtensions` 的成员，移入 gen-ui 的 item 配置（`src/host/genui/config.ts`），widget 卡片与研报共用同一套检查。

两个扩展点各是 Host 侧的一个接口加一个默认实现，组装在 `src/host/compose.ts`；定制版只替换实现，不改调用方。L1、校验顺序（D3）、gen-ui 的 item 配置、渲染层与 bridge 不是扩展点。

- 接口在 `src/host/reports/extensions.ts`，合起来是 `ReportExtensions`：
  - `ReportBlockRegistry`：`kindClass`、`sourceOf`、`resolve`、`rerun`；
  - `ReportOutlet`：`write`、`patch`、`update`。
- 默认实现在 `src/host/reports/defaults.ts`：`widgetBlockRegistry`、`hostStoreOutlet`，由 `defaultReportExtensions` 组合。
- 定制版传 `composeHost({ reportExtensions })`，它是一个工厂，接收已打开的 Host store。不传时用默认实现。

| 扩展点 | 默认实现 | 接口要点 |
|---|---|---|
| 块注册表 | ADR-053 的 finance 目录，按本 Turn 的 `widgetId` 解析（D3、D4） | 把每个 `kind` 标为宿主绑定或模型填写，`compose_report` 只接受宿主绑定的种类（O11）；把块解析为 fin-ui 组件、显示 props 与快照，gen-ui 的 resolver 绑定这份快照；`rerun` 重跑原始 `binding` 并返回 gen-ui 的 `RerunResult`，不能重跑时返回 `unavailable`，重试得到 `binding_unavailable` |
| 存储出口 | Host store 的 `reports` 表（D5） | 在 D3 的事务里写入；`patch` 在同一事务里计入调用 Turn 的补丁配额；`update` 写入重试后的新 rev |

证据与文字检查在 item 配置里：fin-ui 的 adapter 给出每个块显示的数值与单位，标的代码豁免只取自被绑定的快照，`checkText` 拦截凭据形状（O2，复用 `redactSecrets`）。定制版要换证据或词表，替换 item 配置里的 adapter 或 `checkText`；不能改成「全部放行」，理由见 §3。

不变量：Host store 是研报的唯一来源。`spec` 列是布局的唯一权威；gen-ui record 的 surface 是 `spec` 的确定性翻译，加上 record 里的升级占位（schema-17 迁移时快照已不可读的块显示为 `UpgradeRequired`，对它的引用随之去掉；`withUpgradeMounts` 在每次翻译后放回）和 gen-ui 自己的状态（rev、读者状态、binding 与尝试）。写 surface 的只有四处：组成时的 `writeReport`、补丁的「spec patch → 重新翻译 → gen-ui edit」、只改 binding 状态的重试，以及 schema-18 迁移的一次性创建；没有代码直接改 surface。`k8.view`、`thread.report` 与重试只从 Host store 读。定制的出口要把研报发到别处时，先经默认出口写入 Host store，提交后再以研报 id 发布；跳过 Host store 的研报在转录、`thread.report` 与重试里都读不到。

约束与理由见 §3。

### D13. 上游未定项及其后果

| 上游项 | 本 ADR 的处理 |
|---|---|
| AiphaBee D1（A–D） | 不影响公版，公版按 (D) 实现（D3、O8） |
| AiphaBee D5（「AI 解读」角色名） | 已定：AiphaBee 采用 `ai-narrative*` 这组名字（D9）；色值各自定，门槛相同 |
| AiphaBee D7（定制版用 6 个 `ResearchWidgetKind`、11 个 finance 组件或合并） | 不影响公版：块注册表是扩展点，定制版注册自己的块种类与渲染；公版渲染层遇到不认识的种类按 D10 处理 |
| `patch_report`（AiphaBee Phase 2） | 推迟。v1 只有 D4 的单块重试，不对外暴露通用 patch |

AiphaBee D8（L1 由 byok-sdk 发布）已按 D2 落地；`REPORT_LIMITS` 已随 L1 交付（D6）。

### D14. 分期与验收

各切片一个 PR：

1. **L1（`@byok-sdk/protocol/report-layout`）**（已完成）：`report-layout.ts` 与 `report-layout-numbers.ts`；AiphaBee 的黄金夹具与测试逐字放入 `src/__tests__`，加上冻结时商定的 `binding_unavailable`，全部通过；`z.toJSONSchema` 黄金文件测试；按 D2 更新 `exports`、`tsup` 入口、`api-surface/entries.json` 与 `protocol.d.ts`、README 入口表、`upgrade-manifest.json` 与 `docs/spec.md`；`check:api-surface`、`check:upgrade-manifest`、`check:version-authority`、`check:release-graph` 通过。
2. **Host**（已完成）：`compose_report` 工具、四个扩展点接口与默认实现、store schema 6 迁移、`report` 条目投影、`k8.report` 与 `k8.retryReportBlock`、`bridgeVersion` 加 1。同一个切片把 ADR-053 的 `WidgetErrorCode`（`src/widgets/types.ts:46-56`）改为大写（O10），所有用处、fixture 与测试一次改完，不做映射。测试覆盖：`REPORT_SPEC_INVALID`、`REPORT_NARRATIVE_UNSUPPORTED_NUMBER`、`REPORT_PAYLOAD_LIMIT`、`REPORT_TURN_LIMIT`、`WIDGET_TASK_INACTIVE`；`block_ref_*` 的每种情形（其他 Turn、其他 Bot、已折叠、模型填写的种类、交互组件、`tabs`、`kind` 与组件不符、重复引用）；白名单（四舍五入、`%`、倍、x、万、亿、bn、m、k，豁免项）；跨 Turn `replaces` 后研报内容不变；载荷与信封上限；`maxBlocks` 不大于 `widgetsPerTurn`；D4 的 `RETRY_SCENARIO` 验收、尝试上限、并发与幂等；默认注册表的重试得到 `binding_unavailable`。测试位置：
   - `src/host/reports/reports.test.ts`：L1 黄金夹具经 `compose_report` 与重试路径、各错误码、`block_ref_*`、白名单、禁词、上限、迁移与 schema 7 的拒绝。运行时代码不引用 `report-layout/testing` 的边界检查只有一份，在 protocol 的 `report-layout-testing-boundary.test.ts`，它扫描全部 workspace，包括两个桌面运行时。
   - `src/host/widgets/widgets.test.ts`：经真实 Host 与 MCP 子进程调用 `compose_report`，`k8.view`、`k8.report` 与 `k8.retryReportBlock`。
   - `src/host/k8/conversation.test.ts`：研报条目的位置与折叠，以及迁移到 6。
   - `src/bridge/bridge.test.ts`：契约中的两个新方法与版本 9。
3. **nsh-app**（已完成）：`DESIGN.md` §22 motion inventory、`ai-narrative*` token 与对比度门槛、`ui/AiNarrative`、摘要卡、经 `widgetDetail().itemKey` 的完整视图与节点映射、缺失值留空与三种语言文案落地，测试在 `nsh-app/src/features/conversation/reports/reports.test.tsx`。原计划：先写 `DESIGN.md` 的 motion inventory；`AiNarrative`、摘要卡、完整视图、节点映射、三个 token 与 `theme.test.tsx` 门槛、三种语言文案。缺失值改为留空（O7），研报与 widget 卡片一起改：`nsh-app/src/features/conversation/widgets/data.ts:34`、`nsh-app/src/features/conversation/finance/format.ts:25`、`nsh-app/src/features/conversation/finance/data.ts:17` 与它们的测试，读屏读作「无数值」。测试覆盖：真 NSH List 中摘要卡换 rev 不移动下一行；1100 pt 两侧的 inspector 与 `Sheet` 切换和焦点返回；未知 `schemaVersion`、未知节点、未知块种类的 `upgrade_required`；四条视觉不变量各一个用例；只用键盘与只用读屏完成打开与阅读；light 与 dark。
4. **真实模型检查**（已完成，codex 与 Anthropic 模型延后到 #2722）：至少 claude、codex、pi 三个已有规范投影的引擎，用 AiphaBee case 集改写的研报场景（单标的、双标的、看板扩展）跑完整 Turn。记录 `tools/list` 中两个工具的 schema 字节数、每份研报的工具调用次数、各拒绝码的比例（特别是白名单拒绝），结果写进 `docs/researches/`。若白名单拒绝过多，带着数据回到 Owner 重议 O4。结果（`docs/researches/2026-12-04-d13-real-model-checks.md` §6–§12）：claude（Claude Code）与 pi 用 z.ai 的 GLM 模型跑完三个场景的中英文，修复后每个 Turn 都形成研报；被拒的数字没有一个出现在模型自填的 base widget 里，所以不重议 O4；比较器缺口在 #2704 内修复，余下各项记在 #2722。

### D15. 关键指标条与估值敏感性（[#2798](https://github.com/Ancienttwo/byok-sdk/issues/2798)，2026-12-06）

§4 推迟的 `kpi_strip` 与 `valuation_sensitivity` 是**块种类**，不是 L1 节点：它们是 ADR-053 finance 目录里两个新的宿主绑定组件，经 `render_widget` + `snapshotRef` 渲染，再由 `compose_report` 的 `data_block` 引用。L1 不变。

- **为什么是 finance 组件**：研报里的数据块只能是宿主绑定的种类（O11），数值只能来自数据工具。做成 L1 节点就得让模型在布局里写数字，或让布局去引用块里的某个值；前者违反 O4，后者让 L1 认识块内部，违反 D2「L1 不认识组件」。做成 finance 组件则校验（`SNAPSHOT_INVALID`）、数字证据（D3）、条目副本与摘要（D5）、渲染与 Data 标签页全部沿用现有路径。它们也能单独作为聊天里的 widget 卡片使用。
- **`kpi_strip`** 是模型填写的 `metric_tiles` 的宿主绑定版本：2..6 项，每项 `{ id, label, kind, value, change? }`，`change` 为 `percent`、`pp`（只用于 `percent` 项）或 `abs`（与该项同 `kind`），可带对比对象 `vs`。卡片每项一块，变化的颜色按涨跌配色（与 `metric_compare` 相同），符号与正负号不依赖颜色。
- **`valuation_sensitivity`** 是两维估值网格（如按 WACC 与永续增长率的每股 DCF 价值）：`metric` 说明单元格是什么，`rows`、`columns` 两轴各 2..9 个不重复的值（轴不可为 `amount`），`values` 与两轴对齐，可选 `base`（基准情形）与 `reference`（如最新收盘价）。卡片按涨跌配色显示每格相对 `reference` 的高低，基准格加边框与粗体；读屏读出两轴位置、数值、相对参考的变化与「基准情形」。Data 标签页给出数值网格，有 `reference` 时另给一张相对变化的网格。
- **数字证据**（D3 的默认证据）：`kpi_strip` 的每个值与变化（`pp` 变化记为普通数，所以叙述不能把 0.3 个百分点写成 0.3%）；`valuation_sensitivity` 的每个单元格、两轴的值与 `reference`。它们都是卡片显示的数。标的代码只取 `props.code`。
- **高度**（ADR-053 D2）：`kpi_strip` 主体 `h-72`（至多两行、每行至多三项），`valuation_sensitivity` 主体 `h-72`。

### D16. 筛选条与 `visibleWhen`（[#2798](https://github.com/Ancienttwo/byok-sdk/issues/2798)，2026-12-06）

筛选是 **L1 节点**，不是块种类：它只决定布局里哪些元素显示，不碰块里的数据，所以属于布局语言（D2）。

- **`filter_bar`** 是叶节点，`props.filters` 1..3 个筛选，每个 `{ id, label, options (2..8 个 { value, label }), defaultValue }`。一份研报至多一个筛选条，且必须是 `report_root` 的直接子节点（`filter_bar_placement`、`multiple_filter_bar`）。筛选 id 与选项值是小写标识符，同一筛选条内 id 不重复、同一筛选内值不重复，默认值必须是其中一个选项（`duplicate_filter_id`、`duplicate_filter_value`、`default_filter_value_missing`）。
- **`visibleWhen: { filter, in }`** 可加在除 `report_root`、`tab_panel` 与 `filter_bar` 之外的每个元素上：只在该筛选取 `in` 中的值时显示。它必须指向已有的筛选与选项（`visible_when_unknown_filter`、`visible_when_unknown_value`）。根、标签页面板与筛选条本身总是显示：隐藏根或筛选条会让读者无路可回，隐藏面板会让 `tabs` 的选中项落空。
- **一条可见性规则**：L1 导出 `visibleReportElements(spec, selection)`（元素自身条件成立且父元素显示才显示）与 `defaultReportFilterSelection(spec)`。校验器与每个渲染器都只用这一份规则。校验时穷举全部取值组合（至多 8³ = 512 种），任何组合下显示的容器都必须还有显示的子元素（`filter_empty_container`），所以读者永远不会看到空的章节、网格或标签页。
- **只在读者一侧**：筛选值不回传 Host，也不写进 payload；隐藏的元素仍保留它的块，Data 标签页与 CSV 照旧列出全部块。桌面版把每个筛选的取值和标签页选择一样记在打开的文档上，移到 Sheet 或检查器时保留；值不再是选项时回到默认值。
- **呈现**（DESIGN.md §22）：至多 3 个选项的筛选是一组 outline Toggle，更多选项是 Select。筛选标签与选项文字和标题一样进入 D3 的文本检查：禁词、无 HTML，数字以全部块的数值与期间数为证据。

### D17. CSV 导出（[#2798](https://github.com/Ancienttwo/byok-sdk/issues/2798)，2026-12-06）

- **内容就是 Data 标签页**：按研报的块顺序，每张 Data 表一段（标题行、表头、各行，段间空行）；没有表的块（失败、不可用、需要升级）一行写明原因。不另建导出模型：表由 `blockTables` 生成，与 Data 标签页同源。
- **数字是数**：只显示一个数值的单元格在 `DataCell.value` 里带着未缩放的原值（金额按货币的「一」计，1,245.6 亿写 124560000000；百分比写百分数），CSV 写这个值，表格软件可以直接计算；变化、带限定语的单元格（如「基准情形」）与其他文字写 Data 标签页显示的文字。
- **格式**：RFC 4180 引号、CRLF、UTF-8 带 BOM（Excel 才按 UTF-8 打开）。模型或数据工具写的文字若以 `= + - @`、制表符或回车开头，前面加单引号，打开文件不会执行公式（OWASP CSV 注入）。
- **保存**：NSH 的 JS 侧没有保存对话框，所以 bridge 增加 `shell.saveFile({ name, text })`（bridge 21）：由壳层弹出系统保存对话框（只允许 `.csv`），写入用户选的路径并返回 `{ path }`，取消返回 `null`。文件名取自研报标题（去掉文件系统拒绝的字符，至多 80 字）；壳层再校验一次：单纯文件名、至多 120 字、`.csv` 结尾、正文至多 8 MiB。路径只来自对话框，JS 侧不能指定目录。
- **打印导出**见 D18。

### D18. 打印导出（[#2798](https://github.com/Ancienttwo/byok-sdk/issues/2798)，2026-12-06）

- **为什么交给浏览器**：NSH 0.8.1 没有打印 API，也不能把视图截成图片，所以公版把研报写成一份自带样式的 HTML 打印文档，由默认浏览器打开并弹出打印对话框；用户在那里选打印机或「存为 PDF」。
- **内容就是 Report 标签页**：标题、副标题与研报级 Data as of；节点映射与屏幕相同，只有两处因纸张而变：`tabs` 的每个面板都按顺序印出，各自以标签为小标题（纸上不能切换）；`grid` 印成一栏（与检查器相同）。筛选按读者当前的取值印出（`visibleReportElements`，与屏幕同一条规则），文档开头写明各筛选的取值。`narrative` 与 `callout` 保持「AI 解读」标签、左侧细线与所引块的标题（D8 不变量 1）；页脚说明 AI 解读由模型撰写、数据块来自数据工具。
- **数据块印图与 Data 表**：每块是标题、图（图表或卡片）、`blockTables` 生成的表（与 Data 标签页、CSV 同源，不另建导出模型；卡片画出时不印）与来源及该块自己的 Data as of；失败、不可用、需要升级的块印出与 Data 标签页相同的说明。
- **图表**（[#2819](https://github.com/Ancienttwo/byok-sdk/issues/2819)，2026-12-07）：六种图表块（`price_chart`、`price_trend`、`relative_trend`、`financial_trend`、`statement_chart`、`peer_comparison`）在表格上方印一张内联静态 SVG。NSH 不能截取视图，所以由 fin-ui 的 `renderChartSvg` 按快照再绘制一次，形状与屏幕相同，`price_trend` 也印出 props 选的均线与指标（fin-ui 0.2.0 起，[#2968](https://github.com/aimpact-inc/byok-sdk/issues/2968)；此前由 TS 另画，不含指标）。颜色取纸张浅色 token 的字面值，因为 SVG 的表现属性读不到 `var(--…)`；语言与涨跌色按读者设置。
- **卡片**（[aimpact-inc/fin-ui#94](https://github.com/aimpact-inc/fin-ui/issues/94)，2026-12-16）：六种卡片块（`MetricCompare`、`Shareholding`、`ChangeList`、`EventTimeline`、`KpiStrip`、`ValuationSensitivity`）同样由 `renderChartSvg` 印成 fin-ui 的静态投影，取代主机画的表格：卡片已印出屏幕上的每个数字，再印表只是重复（表仍在 Data 标签页与 CSV 里）。`MetricTable` 本身就是表，只印表。投影画不出时（例如空列表），该块退回印表。这条规则由领域插件的 `printFigure` 给出（`{ svg, tables }`），打印页与只读分享页（ADR-0090 D7）共用。
- **安全**：模型与数据工具写的文字全部转义；Markdown 与屏幕上的 `MarkdownView` 同样不带 HTML、图片与链接（ADR-053 D8）。文档的 Content-Security-Policy 为 `default-src 'none'`，只允许内联样式与按哈希放行的唯一一段脚本（加载后调用 `print()`，屏幕上的 Print 按钮再次调用）；页面不加载任何外部资源。纸张总是浅色：打印样式取 `nsh.json` 浅色 token 的值。
- **壳层**：bridge 增加 `shell.print({ name, html })`（bridge 22）：壳层把文档写进应用数据目录下的 `print/`（先删去上一次打印留下的 `.html`，文件夹里只有最近一份），用 NSH 的 `open_path` 以默认应用打开，返回 `{ path }`。`name` 与 `shell.saveFile` 同一套校验，只是以 `.html` 结尾；文档至多 8 MiB。渲染层不能指定目录；`openUrl` 能力仍只允许 https。

## 3. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| L1 只在 `@byok-sdk/protocol/report-layout` 中有一份；公版与定制版都直接引用该子路径，不复制、不做再导出转接、不在 L1 加产品字段 | 所有宿主对同一份研报做同样的校验与渲染判断；schema 变化在一个提交里可见（api-surface golden 与 JSON Schema 黄金文件） | 需要新的节点或规则时向上游提出，随 L1 新版本发布；产品专属的东西放进两个扩展点与 item 配置 |
| 块注册表是唯一决定「一个块是什么、数据从哪来、是宿主绑定还是模型填写、能否重跑」的地方；只有宿主绑定的种类能做研报数据块，其数值必须来自宿主绑定的数据，不能来自模型参数 | 用户在研报里看到的数据块都能追溯到宿主绑定，模型写的内容总是带「AI 解读」外观 | 定制版注册自己的块种类（例如设备模板的配方），提供它的绑定、重跑与宿主绑定标记；模型填写数值的种类留在单独的 widget 卡片里，不做研报数据块 |
| 数字白名单的证据只能是被引用块中、模型看过且该块会显示的数值；item 配置的 adapter 不能返回「全部放行」 | 叙述中的每个非豁免数字，用户都能在所引用的块里找到 | 定制版在 item 配置里换自己的 adapter，返回其块数据（例如配方结果）中模型看过且显示的数值；需要比例或增长率时，由数据工具或配方把它作为数据给出，不由模型推算 |
| `checkText` 只决定词表，不改变命中后的处理（`REPORT_SPEC_INVALID`，`rule: "forbidden_term"`）；默认的凭据形状规则保留 | 模型不能借研报正文回显凭据（ADR-053 I1）；命中的处理在所有构建中一致 | 定制版在 item 配置里换成自己的 `checkText`（例如加投资建议措辞），并在其中保留凭据形状规则 |
| 存储出口在 D3 的事务里写入；Host store 仍是桌面 transcript、`k8.report` 与重试读取的唯一来源；发布到别处的副本不读回 | 桌面上每份研报只有一个权威；重试与投影不依赖外部服务是否可用 | 定制版的出口先写默认的 Host store，再在提交后以研报 id 为幂等键发布到自己的后端（例如设备回复接口），重试后以同一 id 再发布 |
| 研报只引用已提交的 widget 条目副本，不在 `render_widget` 上加新的拒绝 | ADR-053 v1 的契约不变；研报内容与叙述在接受后不随 `replaces` 漂移 | 需要更新数据时开新 Turn，重新渲染块并组成新研报 |
| 「AI 解读」外观只经 `ai-narrative*` 语义 token | 换主题不需要改组件；定制版的外观与公版的隔离规则一致 | 定制版按 [`nsh-app/src/ui/README.md`](../../examples/desktop-bot-app/nsh-app/src/ui/README.md) 在 `nsh.json` `"theme"` 覆盖这三个 token |

## 4. 不在本 ADR 内

- `patch_report` 与通用 RFC 6902 补丁（AiphaBee Phase 2，见 ADR-062）。（`kpi_strip`、`valuation_sensitivity` 已由 D15 交付，`filter_bar`、`visibleWhen` 由 D16，CSV 由 D17，打印导出由 D18。）
- 流式输出；筛选改变块内数据的联动（D16 的筛选只决定元素显示与否）。
- AiphaBee 定制版的扩展点实现、其 `LOCAL_BOT_MIN_AGENT_BUILD`、其 spec §9.15 #4 修订。
- 研报的跨 Turn 引用与跨 Bot 引用。
- ADR-053 回复 `MarkdownView` 默认选项的问题（ADR-053 §4 已列出）。

## 5. Owner 问题与裁定

O1 于 2026-12-04 裁定（[D8 决议](https://github.com/Ancienttwo/byok-sdk/issues/2704#issuecomment-7399718666)）。O2–O11 于 2026-12-04 裁定，Owner 接受全部建议（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2704#issuecomment-7400089625)）。

| # | 问题 | 裁定（2026-12-04） | 落在 |
|---|---|---|---|
| O1 | L1 放在哪里（AiphaBee D8 的 byok-sdk 侧） | `@byok-sdk/protocol/report-layout`，不新建包、不留副本 | D2 |
| O2 | 公版默认禁词表 | 只拦凭据形状（API key 前缀、Bearer token 等）。投资措辞是金融产品规则，由定制版自己加 | D11、D12 |
| O3 | 默认注册表要不要支持失败块入报与 Turn 结束后的重试 | 公版 v1 Host：研报只引用成功的 `render_widget` 结果；重试只供能重跑绑定的注册表使用，不能重跑的宿主返回 `REPORT_RETRY_REJECTED { rule: "binding_unavailable" }`。L1 保持 §3.5 不变，允许第一次尝试为 `failed` / `unavailable` | D3、D4 |
| O4 | base 块的数字能否作为白名单证据 | 不能。模型写进 base widget 的数字不是证据 | D3 |
| O5 | 被引用的 widget 卡片是否折叠进研报 | 留在 transcript | D5 |
| O6 | L1 是否把块数据计入 `maxPayloadBytes` | 关闭：L1 载荷只含布局与尝试记录，`maxPayloadBytes` 保持 64 KiB | D5、D6 |
| O7 | 缺失值的显示 | 研报与 widget 卡片都显示为空，读屏读作「无数值」，取代 ADR-053 的 `—` | D8、ADR-053 D7.2–D7.4 |
| O8 | 是否在 AiphaBee D1 定案前采用 (D) | 现在按 (D) 实现，不等 D1 | D3 |
| O9 | 每 Turn 研报数 | 1 | D3、D6 |
| O10 | 块失败码的格式 | 只有一种格式：ADR-053 的 `WidgetErrorCode` 在 Host 切片中一次改为大写，不做小写到大写的映射 | D3、D14、ADR-053 D6 |
| O11 | 哪些块能做研报数据块（细化 O4） | 块注册表把每个 `kind` 标为宿主绑定或模型填写，`compose_report` 只接受宿主绑定的种类；模型填数的 base widget 不能做数据块（RFC G2） | D3、D12、§3 |

与 AiphaBee 就 L1 冻结商定（同一决议记录）：`REPORT_RETRY_RULES` 加 `binding_unavailable`；单块重试不计入 `widgetsPerTurn`；`maxBlocks` 保持 8，与 `widgetsPerTurn` 相等；`maxPayloadBytes` 保持 64 KiB。
