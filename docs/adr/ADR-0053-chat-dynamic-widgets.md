---
schemaVersion: archcontext.adr/v1
title: NSH 桌面对话的动态 widget：纯数据规格、Host 校验与解析、nsh/base/plot 渲染、k8.act 交互
decidedAt: 2026-11-27
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
  - module.sdk.protocol
---

# ADR-053：对话动态 widget

> **被 [ADR-0095](./ADR-0095-web-sourced-figures.md) 修订 D5、D7.4、D8 与 §3**（2026-12-27，[#3614](https://github.com/aimpact-inc/byok-sdk/pull/3614)，尚未实现）：除数据工具的结果外，增加第三类「网页来源」。`web_data` 不带 `snapshotRef`，数字由模型以类型化字段连同网页原句给出，Host 核对原句和数字确实在它读到的网页上。网页来源的地址由 Host 记录，按对话链接的方式打开（ADR-0073 D5）。

> **被 [ADR-0090](./ADR-0090-one-answer-one-object.md) 修订 D2**（2026-12-15，[#3275](https://github.com/aimpact-inc/byok-sdk/issues/3275)）：固定高度只保留给动作卡；回答的数据块在 Turn 结束时一次落定，行内按内容高度显示，被研报引用的卡片收进研报。

> **[#3147](https://github.com/aimpact-inc/byok-sdk/issues/3147) 修订 D5、O2**（2026-12-12）同一任务重复取数时，Host 返回临时选择符，允许模型在一次重试中明确指定原调用。来源政策见 [ADR-068 D3.3](./ADR-0068-gen-ui-a2ui.md)。

> **被 [ADR-068](./ADR-0068-gen-ui-a2ui.md) 部分取代**：D3 与 D7.1 的规格格式被取代；D7.2–D7.5 的状态、快照与交互规则，以及 D2、D5、D6、D8 的规则保留为 Host 规则、应用规则或移入目录；D4 由 A2UI `action` 映射。逐条处置见 ADR-068 §3。

> **被 [#3071](https://github.com/aimpact-inc/byok-sdk/issues/3071) 修订**：`@byok-sdk/ui-runtime` 已并入 `@byok-sdk/cloud` 并删包；`@byok-sdk/server` 面向展示的读接口由 `tasks.activity` / `tasks.approvalTimeline` 改为折叠快照 `tasks.timeline` / `tasks.approvals`，D3 归属规则不变，见文末「修订（2026-12-11，#3071 合并 `ui-runtime` 至 `cloud`）」。

> **来源与追踪**：总 issue [#2552](https://github.com/Ancienttwo/byok-sdk/issues/2552)，本 ADR 由调研子 issue [#2553](https://github.com/Ancienttwo/byok-sdk/issues/2553) 产出，约束后续子 issue [#2554](https://github.com/Ancienttwo/byok-sdk/issues/2554)（Host 工具、校验、解析、条目投影）、[#2555](https://github.com/Ancienttwo/byok-sdk/issues/2555)（base 目录渲染）、[#2556](https://github.com/Ancienttwo/byok-sdk/issues/2556)（finance 目录渲染）、[#2557](https://github.com/Ancienttwo/byok-sdk/issues/2557)（交互方法），以及 O1 裁定后拆出的 [#2559](https://github.com/Ancienttwo/byok-sdk/issues/2559)（`@byok-sdk/server` 的 task-context 声明与断言验证，阻塞 #2554）。承接 [ADR-052](./ADR-0052-desktop-native-ui-nsh-mixed.md)（NSH Mixed、D2 能力集、D3 Host/UI 边界、D6 UI 层规范）。
> **依据文档**：[NSH 对话 widget 调研](../researches/2026-11-27-nsh-chat-widgets.md)（下称「调研」），基线 `main@18b963e8a`，NSH pin `2964346`。
> **签核记录**：Owner 已于 2026-11-27 裁定 §5 的 O1–O4（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2553#issuecomment-7219557886)），并已裁定 O5（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2553#issuecomment-7259410190)）。D7 的 spec v1 初版已在 [#2613](https://github.com/Ancienttwo/byok-sdk/pull/2613) 落地。Owner 已于 2026-11-30 在 [#2554](https://github.com/Ancienttwo/byok-sdk/issues/2554) 裁定 D5 观测源修订（OQ1，进程内观测索引，决议记录中称方案 D2，与本 ADR 的 D2 节无关，[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2554#issuecomment-7276962355)），取代原 D5 以 `server.tasks.activity` 为来源的规则。Finance 快照修订由 Owner 于 2026-12-01 裁定，见 §5。
> **#2552 已定、本 ADR 不再讨论的事项**：widget 是纯数据，由 `nsh-app/src/ui` 的固定目录渲染，不新增 D2 能力；只有一个保留工具 `render_widget`；finance 数值走 snapshotRef，不由模型传数；Host 在所属边界校验一次，非法规格 fail closed；未知组件或版本渲染显式的不支持卡片；条目 kind 为 `widget`，key `w<id>`，带 `rev`；草稿按 widgetId 存在 store；一个交互方法推广 `k8.answer`，带幂等 actionKey；不允许掩码或秘密输入；链接只经 `links.ts`；规格与渲染器无关。

## 1. 背景

#2552 要在 NSH 桌面对话里渲染两套目录（base 13 个组件、finance 11 个组件，base 由 #2552 的 11 个变为 13 个的原因见 D7.3）的动态 widget。约束已定，未定的是七件事：NSH 用什么原语画图、widget 怎样进入 `k8.view` 的 List、规格与校验器归哪个包、bridge 契约怎么改、Host 怎样给每个引擎声明工具并解析 snapshotRef、spec v1 的具体类型、规格的安全边界。另有一件排序问题：#2462 的 cutover 会删除 Electron 应用，widget 子 issue 与它的先后关系需要写定。

## 2. 决定

### D1. 图表原语：`nsh/base/plot` 为主，`Canvas` 补位，Data 表兜底

- 图表组件用 `nsh/base/plot`：`Plot` 加 `Line`、`Area`、`Bar`、`Rule`、`Grid`、`PlotAxis`、`PlotLabel`。这些 mark 画在 canvas 上（线、面、柱等 mark 是铺满 plot 的 canvas，Pie、Sankey、Treemap 则每个部分一块），行数据在 Rust 中缩放、绘制，不按点运行 JS（调研 §1，`nsh:crates/nsh-base/src/plot/mod.rs:5-13`）。虚线基准线用 `strokeDasharray`（`nsh:website/elements/plot.md:210-212`）。三端由各自 2D 引擎回放：macOS Core Graphics、Windows Direct2D、Linux Cairo，虚线与等宽数字在三端源码均有实现（调研 §1 表格）。绘制不需要任何 capability。
- `Plot` 不覆盖的小图（例如 `change_list` 每行的定尺寸 sparkline）用 `nsh` 的 `Canvas` `draw` 函数画，同样走三端原生回放。
- 每个 widget 的 Expand 面板都有 Data 标签页，是同一组数字的真表格；`failed` 状态在可行时退回该表格。数值不依赖 hover 或 tooltip。
- 否决方案：只用 View 盒子画柱、折线退回表格。NSH 已有原生向量层，这个降级没有必要。否决 `Image` 加 `data:image/svg+xml`：resvg 光栅化后放大会发虚，且会把模型可控的 SVG 解析带进持有 spawn 与 custody 权限的进程（见 D8）。
- 成本：nsh-app 目前不 import `nsh/base/plot`，`nsh package` 只在 bundle 引入时保留 `plot` runner feature（`nsh:crates/nsh-cli/src/native_features.rs:16-21`）。第一个图表组件会把该 feature 带进 release runner，#2555 须在 PR 中记录 release 包体积差。
- 涨跌色是 `nsh.json` `theme` 中的两个语义 token（`price-up`、`price-down`，light 与 dark 都给值），按 locale 选择方向（zh-CN 红涨，zh-HK 与 en 绿涨）并允许用户覆盖，映射写在 `nsh-app/src/ui`。规格只携带语义（正负、`variant`），不携带颜色。

### D2. 条目接入 transcript：`w<widgetId>` 加 Host 盖章的 `rev`，固定高度

- `ConversationItem` 联合（`src/host/conversation/view.ts:37-43`）新增 `kind: 'widget'`，key 为 `w<widgetId>`，与 `e`、`t`、`q` 前缀互不相交。`rev` 是 Host 盖章的整数，同一 widgetId 单调递增。新 rev 以新对象、同一 key 下发，List 原位替换；nsh-app 的 `Each` 按 `${key}:${kind}` 挂载（`nsh-app/src/features/conversation/Transcript.tsx:226`），rev 变化不换 key、不换 kind，行实例保留。
- 排序锚点为所属 Turn 的 input `seq + 0.625`。现有锚点：状态行（working 或 ended）在 `after(seq) = seq + 0.5`（`view.ts:117`、`:123`、`:128`），question 在 `after(seq) + 0.25` 即 `seq + 0.75`（`view.ts:134`），reply 是之后的整数 `seq`。widget 因此位于状态行之后、question 与 reply 之前：Turn 进行中依次为 input、working 行、widget；回复后依次为 input、widget、reply。同一 Turn 的多个 widget 按 widgetId 顺序排列。
- 没有 input 条目的 Turn 也要有稳定锚点：回答 question 后 K8 发起的 Turn（id 为 `hash(['answer', questionId])`，`packages/bot-collaboration/src/rules/commands.ts:309-311`）与委派 Turn 不经 `recordInput`，没有 input `seq`。working 行此时退到 `Number.MAX_SAFE_INTEGER`（`view.ts:128`）。widget 的锚点基数因此在第一个 rev 写入时确定并存进 widget 记录，之后不再重算：有 input 条目时取其 `seq`，没有时取当时该 Bot 最大的 entry `seq`。
- NSH List 只对完全位于视口上方的行补偿高度变化，视口内的行变高会推动其下内容（`nsh:crates/nsh-core/src/core/list.rs:1558-1581`，测试 `:2283-2292`）。每个组件在所有状态下总高度相同（v1 各状态的产生者见 D7.2）：提示行在每种状态都占位（`ready`、`loading` 等无提示时留同高空白），`loading` 与 `ready` 的主体等高。这样视口内的状态切换与 rev 替换不移动阅读位置。验收：在真 NSH List 中让视口内的卡片切换状态，卡片与下一行的 Y 坐标不变。
- `estimatedItemSize` 仍是整表一个值（NSH 没有逐项尺寸 prop，`nsh:crates/nsh-js/src/list.rs:721`），保持 64。估值偏差只影响测量前的滚动条与远距跳转。
- 草稿状态（表单值、选择、待确认的 actionKey）存于 `nsh-app/src/store.ts`，以 widgetId 为 key，Host 确认后清除，沿用 `pendingClears` 的做法（`store.ts:278-290`）。行内 signal 不保存草稿；现有 `QuestionRow` 的行内 signal（`Transcript.tsx:105-106`）在 #2557 迁到同一个 store 结构。
- Host 侧的 widget 记录是条目的唯一权威：Host store 中每个 widgetId 一行，保存当前 `rev`、锚点基数、组件、已校验的 props、解析后的 snapshot，以及每个 action 已接受的 actionKey（D4）。`k8.view` 从这里投影条目。

### D3. 规格归属：桌面应用 `examples/desktop-bot-app/src/widgets/`

- 规格类型、尺寸上限与校验器放在 `examples/desktop-bot-app/src/widgets/`，用 zod 编写。同一份 schema 产出 Host 校验器与工具对外公布的 JSON Schema（`z.toJSONSchema`）。桌面应用把 `zod` 列为直接依赖，版本跟随工作区现有的 `^4.6.6`（`packages/client/package.json:120`）。该依赖已经随 `@byok-sdk/client` 进入 Host bundle。
- 校验器只在 Host 运行。nsh-app 与 Electron renderer 只用 `import type` 引用类型，与 nsh-app 现在引用 Host 类型的方式一致（`nsh-app/src/store.ts:4-7`），QuickJS bundle 不含校验代码（ADR-052 D3）。
- 归属规则（2026-12-04 修订，见文末）：UI 与渲染代码不进 `packages/*`；不含 UI 的 schema 或校验器，有不止一个消费者时放进 `@byok-sdk/protocol` 的子路径，否则留在唯一的消费者里（ADR-056 D2）。widget 规格不含 UI，但目前唯一的消费者是桌面应用：Electron renderer 在 #2462 cutover 时删除，gpui-kit renderer 只是 ADR-052 D1 的回退选项，nsh-app 是同一应用的渲染层。所以规格留在应用内。出现第二个消费者时，按同一规则迁到 `@byok-sdk/protocol` 的子路径，不新建包，也不放进 `@byok-sdk/ui-runtime`。
- 规格不引用任何 NSH 类型、class 或 Plot prop，保证与渲染器无关。

### D4. Bridge 契约：`k8.act` 取代 `k8.answer`，`schemaVersion` 不变，`bridgeVersion` 升一版（当时 6 → 7）

- `widget` 条目 kind 是 `view.ts` 的类型变化。`bridge-contract.json` 只列方法名，因此这一项没有 JSON diff（调研 §4）。
- 新增一个方法，同时删除 `k8.answer`，两者不并存：

  ```ts
  'k8.act': {
    params: { botId: string; itemKey: string; action: string; actionKey: string; values: Json };
    result: { turnId: string } | null;
  };
  ```

  - `itemKey` 为 `q<questionId>` 时，`action` 只能是 `answer`，`values` 为 `{ answer: string }`，Host 转给 K8 的 `bot.answer`（现路径 `src/host/conversation/service.ts:137-142`）。
  - `itemKey` 为 `w<widgetId>` 时，`action` 必须是该 widget 规格中声明的 actionId，`values` 由 Host 按该 widget 的规格校验一次，只能是规格中预设的选项值（D8）。通过后，Host 以 `actionKey` 作为 actionId 提交一次 K8 send，消息正文是该动作的确定性投影。返回 `{ turnId }`。
- actionKey 由 UI 生成，按 widgetId 存在 store，重试时复用，Host 确认后清除。去重沿用现有权威，不另建去重表：
  - question 由 K8 按 questionId 去重（`packages/bot-collaboration/src/rules/commands.ts:297-311`）；
  - widget 动作提交的 send 由 Host store 按 actionId 去重（`src/host/k8/conversation.ts:112-118`）；
  - 同一 `(widgetId, action)` 只接受一次。K8 按 actionId 与 botId 识别输入，管不到这一点，所以由 Host 执行：Host 在 `store.sqlite` 的同一个事务里写入 `(widgetId, action) → actionKey` 绑定（D2 的 widget 记录）与 input 条目，然后才调用 `bot.input`。同一 actionKey 重放得到相同结果；已有绑定而 actionKey 不同则拒绝（`method_failed`），与 question 的 `Answer identity conflict` 语义一致。UI 在 Host 确认后清掉 actionKey，再次提交会生成新 key，正好落到这条拒绝。
- Bot 的 Turn 仍在进行时，widget 动作不被拒绝，而是作为一条排队的输入：桌面 Host 构造 K8 时不传合并策略（`src/host/k8/conversation.ts:73-82`），没有策略时每条输入各自成为一个排队的 Turn（`packages/bot-collaboration/src/rules/coalesce.ts:131`）。按到达顺序合并多条输入是 K8 的可选策略，桌面 Host 目前未开启。控件在 Turn 进行中保持可用。
- 错误码沿用现有 `BridgeErrorCode`（`src/bridge/protocol.ts:168-169`）：形状、未知条目或非法 values 为 `invalid_params`，K8 拒绝（冲突、问题不存在）为 `method_failed`。不新增错误码。
- 不可逆动作（`confirm_action` 以及规格标为不可逆的动作）由 UI 先弹 `role=alertdialog` 确认，再调用 `k8.act`。审批继续走 `activity.approve` / `activity.reject`，不经 `k8.act`。
- JSON 变化：`rendererMethods` 与 `hostMethods` 各把 `k8.answer` 换成 `k8.act`。`schemaVersion` 保持 2：它标记文件结构，此前因新增 `shellToHostMethods` 键从 1 升到 2。`bridgeVersion` 从 6 升到 7（[联合决议](https://github.com/Ancienttwo/byok-sdk/issues/2552#issuecomment-7325330393)）：FORKING.md 规定改动 bridge 就提高 `BRIDGE_VERSION`，版本不同的 shell 与 Host 互相拒绝（`examples/desktop-bot-app/FORKING.md:67`）。删除 `k8.answer` 后，旧 Host 与新 shell 若版本相同，`hello` 会放行，直到第一次调用才失败；NSH 开发时也可能复用旧的 Host bundle。#2557 同步修改 `src/bridge/protocol.ts:22` 的 `BRIDGE_VERSION`、Rust 端的 `EXPECTED_BRIDGE_VERSION`（`native/byok-shell/src/contract.rs:15`）与版本相关 fixture。

### D5. Host 解析：一个 host toolset 覆盖所有引擎，snapshotRef 在同一 task 的进程内 MCP 观测索引解析

- **声明**：`render_widget` 是桌面 Host 配置的一个 task-scoped host MCP toolset（`docs/spec.md:2715-2734`）。Host 在嵌入式 daemon 构造时通过 `DaemonConfig.hostReservedToolsets` 登记它（`packages/client/src/daemon/create-daemon.ts:364`，`docs/spec.md:2856-2864`）。桌面接线由 #2554 S2a（[#2638](https://github.com/Ancienttwo/byok-sdk/pull/2638)）实现，stdio server 是 Host 二进制的一个 argv 模式。K8 每个 Bot 的执行模板在 `requiredToolsets` 中带上它的 id，并经 `readOnlyToolsets` 声明为只读（`packages/bot-collaboration/src/host.ts:63-64`）：该工具只写 Host 自己的 transcript，不触达外部系统。
  - 现有全部 adapter 都声明 `mcpToolsets: true`（claude、codex、pi、antigravity、opencode、dsh、grok），所以不需要逐引擎代码。不支持 `mcpToolsets` 的引擎在准入时被拒，没有无工具的回退（`docs/spec.md:2733-2734`）。
- **把调用绑定到 task**：校验结果要同步返回模型，解析 snapshotRef 要知道调用属于哪个 task，两者都要求子进程证明自己的 task。SDK 为此提供 task-context 通道：daemon 追加 context file，子进程用 `requestTaskAssertion` 换取断言，Host 验证（`docs/spec.md:2575-2618`）。嵌入式 `@byok-sdk/server` 的能力声明从不包含 `host-mcp-task-context`（`packages/server/src/index.ts:455`，`packages/cloud/src/capabilities.ts:191-196`），所以当前桌面 Host 拿不到 nonce。
  - **路径 A（Owner 已选定，O1）**：`@byok-sdk/server` 增加显式开关，声明 `host-mcp-task-context` 并用 cloud 已有的组合验证断言（`packages/cloud/src/auth/device-assertion.ts:95`）。桌面 Host 的 toolset 子进程经 loopback 把参数与断言交给 Host，Host 校验、解析并作答。
  - *（未采用）路径 B*：在 `packages/client` 增加第五个 SDK 保留 helper，照 `submit_result` 的方式经 daemon control socket 转发（`packages/client/src/bin/agent-result-mcp-server.ts:39-67`）。它不需要该能力，但会把桌面产品工具放进 SDK 保留协议，并在已有的 host toolset 机制旁边形成第二种声明方式。
  - **audience**：断言签发默认关闭。桌面 daemon 配置没有 `deviceAssertion.audiences`（`src/host/compose.ts:147-163`），此时 task-context 能力不成立（`packages/client/src/daemon/create-daemon/presence.ts:32-36`），`task_assertion.issue` 以 `assertion_disabled` 拒绝（`create-daemon/control-methods.ts:565-570`），子进程拿到的 context file 不存在，`requestTaskAssertion` 返回 `context_token_invalid`（`packages/client/src/daemon/assertion-client.ts:199-203`）。因此三处使用同一个固定 audience 常量 `byok-desktop-widgets`：Host 的 `DaemonConfig.deviceAssertion.audiences` 只含这一项；toolset 子进程调用 `requestTaskAssertion` 时传入它；Host 验证时要求它。context 缺失时子进程照旧拒绝，以 JSON-RPC 错误返回，不发出未绑定的调用。
  - **每次调用的授权**：每次 `tools/call` 及其每次重试都换取新的断言（新 JTI，`docs/spec.md:2590-2595`）。Host 只调用 #2559 提供的单一验证入口，它同时证明两件事：断言真实且 JTI 只用一次（§8.2(2)）；断言中的 task、AgentRef 与 toolset 属于一个仍在执行的 Execution，且其冻结的 `requiredToolsets` 仍包含 widget toolset（§8.2(3)，`docs/spec.md:2597-2607`）。Host 的 cancel 或 End 提交之后，不再接纳新的调用，返回 `WIDGET_TASK_INACTIVE`。#2554 不直接调用底层验证器。
  - 路径 A 触及公开包中的断言验证这一认证路径。按 Owner 决议，`@byok-sdk/server` 的切片作为独立的 High 级子 issue [#2559](https://github.com/Ancienttwo/byok-sdk/issues/2559) 先行落地，并阻塞 #2554。audience 配置与验证入口都属于 [#2559](https://github.com/Ancienttwo/byok-sdk/issues/2559)。
- **snapshotRef 形状**：mock 的 `{ turnId, toolCallId }` 不可行。模型看不到 K8 turnId；`toolCallId` 在事件中是可选字段（`packages/protocol/src/agent-event.ts:86`、`:97`）；现有 adapter 都会设置它（claude、codex、pi、dsh、opencode 在各自的投影中设置，grok 与 antigravity 经共用的 `adapters/acp-turn-buffer.ts:45-56`），Host 可以据此配对 `tool_use` 与 `tool_result`，但它是运行时元数据，没有任何引擎承诺把它作为可复制的内容给模型。v1 采用模型能写出的内容（Owner 已确认，O2）：

  ```ts
  snapshotRef: { server: string; tool: string; input: Record<string, unknown>; pointer?: string; snapshotId?: string }
  ```

- **解析器消费的规范观测**：解析器只读取一种规范形状的 MCP 工具观测，四项内容如下。
  1. **身份与范围**：`tool_use` 与 `tool_result` 仅限该 task 的根 agent（`agentPath` 缺省），均带 adapter 投影的 `mcp: {server, tool}`（非模型看到的工具名），且 `server` 属于该 task 准入时冻结的 `requiredToolsets` 中某个 `exposure: 'direct'` toolset 的 server（不受后续 `toolsets.reload` 影响）。`exposure: 'search'`（经 `byoktools` hub 代理，hub 的 `tool_result` 保留外层身份，`docs/spec.md:2875-2879`）不产生规范观测，直接报 `SNAPSHOT_REF_UNAVAILABLE`；子 agent（带 `agentPath`）与 SDK 保留 helper 的调用不入索引。
  2. **参数**：`tool_use.input` 就是原始 MCP arguments 对象，不带外层包装。
  3. **成功**：`tool_result.isError === false`。`docs/spec.md:2430-2433` 将 `tool_result.isError` 定为唯一的运行时无关工具结果权威：`false` 表示成功（`output-available`），`true` 表示失败（`output-error`），缺省表示结果未知（`output-unknown`），消费者不得靠载荷内容反推。`isError` 为 `true` 或缺省均拒绝并报 `SNAPSHOT_REF_UNAVAILABLE`。
  4. **载荷**：`tool_result.output` 须先满足规范 MCP `CallToolResult` 信封（普通 JSON 对象，必含数组 `content`，可选 `structuredContent`）；信封缺失或格式畸形按规则 3 报 `SNAPSHOT_REF_UNAVAILABLE`。通过信封检查后，按规则 4 提取载荷：有 `structuredContent` 时取它，否则 `content` 须恰好有一个 `text` 内容项且其文本按 JSON 解析；提取失败、pointer 未命中或快照 schema 不符均报 `SNAPSHOT_INVALID`。
- **adapter 现状**（基线 `8362a3928`，含 `#2564`/`#2569` 的 `5b14a2b41`）：投影规则归 `packages/client` 的 adapter 所有，Host 不按 adapter 逐一解码，否则会形成第二个投影权威。现状如下：
  - pi（含 ordinary/prepared 与 durable）：已在 `#2564`/`#2569` 落地规范投影——`mcp` 身份、原始参数、`CallToolResult` 载荷（`{ content, structuredContent? }`）与显式布尔 `isError`（`adapters/pi/events.ts:10-29,165-195`、`adapters/pi/mcp-tools.ts:154-174`、`adapters/pi-durable/events.ts:123-148`、`bin/pi-durable-host.ts:156,161-163`、`packages/client/src/__tests__/mcp-event-identity.test.ts:205-265`）。
  - codex：已在 `#2564`/`#2569` 落地规范投影——`mcp` 身份、原始参数（`item.arguments`）、`CallToolResult` 载荷与显式布尔 `isError`（`adapters/codex/projection.ts:285-316`，中断收尾见 `:198-206`、`mcp-event-identity.test.ts:317-354`）。
  - claude：投影 `mcp` 身份、原始参数与规范 `CallToolResult` 载荷（`adapters/claude/projection.ts` `projectClaudeMcpToolResult`）；`block.is_error: true`、`tool_use_result.isError: true` 或无载荷时 `isError: true`，有载荷（`content` 或 `structuredContent`）且 `block.is_error` 缺省时投影显式 `isError: false`——Anthropic `tool_result` 契约规定 `is_error` 可选、缺省为 `false`，Claude Code 2.1.336 在成功的 MCP 结果上省略它（#2704，D13 实测，`docs/researches/2026-12-04-d13-real-model-checks.md` §9.2；`mcp-event-identity.test.ts`）。Host 仍只接受 `isError === false`，adapter 是该标志的唯一权威。
  - antigravity：已在 `#2564`/`#2569` 落地 `mcp` 身份、原始参数与规范 `CallToolResult` 载荷（`adapters/antigravity/projection.ts:20-29,58-60`、`adapters/acp-turn-buffer.ts:32-62,98-126`），但成功分支目前省略 `isError`（`adapters/acp-turn-buffer.ts:120-124`，仅失败分支置 `isError: true`，见 `mcp-event-identity.test.ts:433`）。在后续 adapter 改动发出显式 `isError: false` 之前，Antigravity 上的 finance widget 按规则 3 保持拒绝（`SNAPSHOT_REF_UNAVAILABLE`）。
  - grok、dsh、opencode、cursor：不投影 `mcp` 身份——grok（`adapters/grok/projection.ts:78-80` 未传 `mcp`，`docs/spec.md:2420-2421`）、dsh（`adapters/dsh/projection.ts:93-113`）、opencode（`adapters/opencode/projection.ts:51-69`）、cursor（`adapters/cursor/cursor-session.ts:79-81` 未传 `mcp`；`mcp-event-identity.test.ts:123-133,450-486` 覆盖 grok、dsh、opencode；注：#3438 已移除 `CursorAdapter`）。
  - `#2564`/`#2569` 已落地，不再要求先完成新的 adapter 子 issue 才推进 `#2554` S2b。后续为 Antigravity 补齐显式 `isError: false`（或为其余引擎补齐规范投影）均属独立的 `packages/**` 工作，不属于 `#2554`、`#2559` 或 `#2626`，且仅可在原生结果确立成功时投影 `isError: false`，不得猜测。解析器始终只接受规范观测：未投影 `mcp` 身份的引擎事件不入索引，等待超时后报 `SNAPSHOT_REF_UNRESOLVED`；省略成功标志 `isError`（如当前 Antigravity）或带 `mcp` 身份但信封非规范的事件报 `SNAPSHOT_REF_UNAVAILABLE`。这些情况均 fail closed。未投影 `mcp` 身份、固定投影非规范信封，以及成功时固定省略 `isError` 的引擎（当前为 Antigravity），换新 Turn 重试不会恢复。base widget 不用 `snapshotRef`，不受影响。
- **解析规则**（只在发起调用的同一 task 内）：
  1. **状态与 server 准入**：
     - Host（K8 或 `server.tasks.attempt`）已 cancel 或 End → `WIDGET_TASK_INACTIVE`。
     - 索引为 `incomplete`（溢出）或 `unavailable`（重启后无内存索引、未知/已结束、或 `#654` 密封任务）→ `SNAPSHOT_REF_UNAVAILABLE`。
     - `snapshotRef.server` 属于该 task 的 `exposure: 'search'` toolset → 立即报 `SNAPSHOT_REF_UNAVAILABLE`（改用 `direct` 暴露，重试无效）。（修订注，#3502：`exposure` 设置与 search 暴露已移除，toolset 一律直接暴露，本条与下文的 `search` 分支不再出现。）
     - `snapshotRef.server` 不属于该 task 冻结的 `requiredToolsets` → 立即报 `SNAPSHOT_REF_UNRESOLVED`（不必等待）。
  2. **匹配 `tool_use`**：在索引当前已记录的根级直接 `tool_use` 中筛选同 `{server, tool}` 的条目（仅当 `payloadOmitted` 缺省、`input` 为普通 JSON 对象且与 `snapshotRef.input` 深相等时算「已证明匹配」），按下列顺序判定，且等待前、每次唤醒后与提交前末次同步检查均执行同一顺序：
     - **(a)** 有 `snapshotId` 时，在已证明匹配的调用中，必须恰有一条编号相同，且无输入不确定的候选，否则报 `SNAPSHOT_REF_UNAVAILABLE`。选中后仍执行规则 3。编号只用于选择，不能授予权限。
     - **(a.1)** 没有编号且已证明匹配的 `tool_use` 至少两条时，立即报 `SNAPSHOT_REF_AMBIGUOUS`。没有不确定候选时，按请求顺序列出最多八条已配对、成功且可解码的调用序号和编号。编号由当前 task、冻结的工具集、服务器、工具和运行时调用 ID 的 JSON 元组取 SHA-256 前 96 位生成，加 `s_` 前缀。拒绝消息不含原始 ID、输入或结果。模型保持原引用，填入所选编号，重试 `render_widget`。Host 不默认选最新调用。写入前去掉编号，后续区块重新取数只用原请求。
     - **(b)** 否则，若存在任意一条同 `{server, tool}` 的根级直接 `tool_use`，其 `input` 缺失（`undefined`）、被省略（`payloadOmitted: true`，含超限、不可序列化或入泵前已带 `spill`）或非规范形状（非普通 JSON 对象），导致无法排除参数相等 → 立即报 `SNAPSHOT_REF_UNAVAILABLE`（不继续等待；索引只追加不清除，已记录的不确定候选不会因继续等待而消失，因此在等待前后统一即时拒绝，不采用两套判定）。
     - **(c)** 否则，若恰好存在一条已证明匹配的 `tool_use` → 进入规则 3（若规则 3 需等待 `tool_result`，每次唤醒后均重新从规则 1–2 按此顺序重评）。
     - **(d)** 否则（零条已证明匹配且无不确定候选）→ 等待索引变更，最长 5 s 仍为此结果时报 `SNAPSHOT_REF_UNRESOLVED`。
  3. **配对 `tool_result` 与载荷保留**：按 `toolCallId` 配对。
     - 缺 `toolCallId`、重复 `toolCallId`、`mcp` 身份不一致、`tool_result.isError !== false`（即 `isError === true` 或缺省，依 `docs/spec.md:2430-2433` 不把 `output-unknown` 当成功）、`payloadOmitted: true`，或 `tool_result.output` 不是规范 MCP `CallToolResult` 信封（须为含数组 `content` 的普通 JSON 对象）→ 立即报 `SNAPSHOT_REF_UNAVAILABLE`；等待超时仍无匹配结果 → `SNAPSHOT_REF_UNRESOLVED`。
     - 索引在 `TaskRunner.pump` 调用 `spillOversizedEvent` 之前同步写入。按整条事件的 UTF-8 JSON 字节计，`min(maxInlineEventBytes, DEFAULT_MAX_INLINE_EVENT_BYTES)` 以内保留 `input` 或 `output` 的 JSON 副本。`DEFAULT_MAX_INLINE_EVENT_BYTES` 为 64 KiB。
     - 超过上述上限的 `tool_result` 必须显式 `isError === false`，且 `output` 为规范 `CallToolResult`，含自有且非 `undefined` 的 `structuredContent`。索引保留 `{ content: [], structuredContent }`，其 UTF-8 JSON 大小最多为 `MCP_OBSERVATION_MAX_STRUCTURED_BYTES`（512 KiB）。原事件仍按 `maxInlineEventBytes` 走活动流的 spill 规则。
     - 已带 `spill`、不可序列化、超限的 `tool_use`，以及不满足结构化载荷保留条件的超限 `tool_result`，只记录元数据并置 `payloadOmitted: true`。所有条目均计入每 task 的索引预算。带 `#654` 密封策略的 task 返回 `unavailable`。
  4. **载荷提取与校验**：对已通过规则 3 信封检查的规范 `CallToolResult` 提取载荷（有 `structuredContent` 取之，否则 `content` 须恰好有一个 `text` 项并按 JSON 解析），再应用 `pointer`（RFC 6901，缺省为根）并按组件 snapshot schema 校验；提取、pointer 或 schema 任一失败均报 `SNAPSHOT_INVALID`，通过后原样复制，不做映射（O4）。
  - 只有 `exposure: 'direct'` 的 host toolset（MCP）结果可作来源，数值不来自 shell 等原生工具或 SDK 保留 helper。
  - **索引完整性与已接受的边界限制**（2026-11-30 Owner 裁定，OQ1，[#2554 决议](https://github.com/Ancienttwo/byok-sdk/issues/2554#issuecomment-7276962355)）：
    - **容量与溢出**：每活跃 task 设硬上限 1000 条、4 MiB UTF-8 JSON 总字节（仅计根 agent 的直接 host toolset MCP 事件，含 `payloadOmitted: true` 元数据占位条目）。超限时**从不静默清除旧条目**，而是立即清空缓冲并置为 `incomplete`；teardown 与溢出同时发生时以 `unavailable` 为准。
    - **可重试范围**：重复调用有候选编号时可在本 task 内明确选择。索引溢出、daemon 重启或没有可选结果时，在下一个 Turn 的新 task 中重新取数并渲染；`exposure: 'search'`、未投影 `mcp` 身份的引擎，以及成功时固定省略 `isError` 的引擎（当前为 Antigravity）不因重试恢复。
    - **可证明内容**：本次读取只证明自 task 启动以来、**已被 daemon 事件泵在 teardown 前记录进索引**的全部根级直接 MCP 事件都在场且未溢出。
    - **已接受的并行调用限制（不宣称因果边界）**：引擎通过独立管道上报事件（stdout）与调用 MCP server（stdio），MCP `tools/call` 不带 `toolCallId`，且 ACP 缓冲在未收到前置 `tool_call_input` / `in_progress` 更新时会把 `tool_use` 留到 `tool_call_ended` 才发出，因此等待 `render_widget` 自身 `tool_use` 可能形成循环等待（`acp-turn-buffer.ts:86`、`buffered-tool-use.ts:5-33`）。索引**不能证明**并行发出的同参数兄弟调用已被泵读取；若一条重复调用在校验时尚未入索引，另一条已记录的调用仍可能显得唯一。该限制由 Owner 接受，取代 `#2558` R2 的进度边界要求。
  - 后续可以考虑：做一个兼容性测试，让 Host 控制的数据工具在模型可见的结果正文中附带 Host 签发的 handle，验证各引擎能否保留它、用它选中同参数的第二个结果。这只是后续想法，不是 v1 的决定。
- **等待与写入原子步**：引擎事件流与 MCP stdio 独立，`render_widget` 到达时数据工具的 `tool_use` 或 `tool_result` 可能尚未入索引。Host 用 `Daemon` 的同步读方法与独立的 revision 等待方法（带 `AbortSignal`，最长 5 s 且绑定关闭信号）等待变化，不轮询；超 5 s 仍无完整匹配对报 `SNAPSHOT_REF_UNRESOLVED`，等待期间 cancel 或 End 报 `WIDGET_TASK_INACTIVE`。写入前的顺序固定为：先 `await` `server.tasks.attempt(taskId)`，随后在**同一步同步执行**中依次完成末次同步读索引与完整性/唯一性检查、`BEGIN IMMEDIATE`、事务内同步 K8 活跃检查、写入与 `COMMIT`（之间无 `await`）。残余不变：异步 `attempt` 读完之后、事务提交之前，设备 terminal 仍可能先提交进 `server.sqlite`。
- **记录位置**（2026-11-30 Owner 裁定 OQ1，取代 `8362a3928` 版 D5 原「记录位置」以 `server.tasks.activity` 为来源的规则）：`snapshotRef` 的**唯一来源**是嵌入式 Host 同进程内 daemon 维护的有界 per-task MCP 观测索引（仅存于进程内存，task 进入 teardown 或 daemon 停止即清空释放，不写盘、不写 journal、不进日志、不暴露 control socket RPC 或 observer 事件）。`server.tasks.activity(taskId)`（`src/host/activity/domain.ts:64`）与 `server.tasks.events(taskId)` 仅用于展示，不再作为 `snapshotRef` 来源（桌面端 Agent egress 的 latest-value 合并与配额会丢失工具事件）。该方案**仅适用于嵌入式 Host**；远程 SaaS Host 若将来需要 `snapshotRef`，须另立协议方案并新发 ADR。Host 仍不新建工具结果表，只把校验后的 snapshot 复制进 D2 的 widget 记录：进程内索引随 task 结束释放，widget 要比它活得久。跨 Turn 引用不在 v1（Owner 已确认，O3）。

### D6. 尺寸上限与错误码

上限集中定义在 `src/widgets/` 的一个模块里，初值如下。调整数值是该模块内的代码变更，附带 fixture 即可，不需要修订本 ADR；两个字节上限的调整除外。

| 项 | 上限 | 理由 |
|---|---|---|
| 模型参数（序列化 JSON） | 32 KiB | finance 不传数值，base 组件的文本与行数已另有上限 |
| 解析后的条目（含 snapshot） | 64 KiB | 与 `submit_result` outcome 上限一致（`docs/spec.md:4262`）；250 根 K 线加均线约 30 KB |
| 每个 Turn 的 widget 数 | 8 | `k8.view` 每次返回整份快照（`service.ts:61-90`），条目数直接决定刷新成本 |
| 每个 widget 的 rev | 100 | 防止模型循环刷新 |
| 块节点 / 嵌套 | 每个 widget 16 个块；`tabs` 只嵌一层，`tabs` 内不允许再有 `tabs`；JSON 深度 8 | 渲染树有界，高度可预知（D2） |
| 表格（模型写的 `table`；快照派生的 Data 视图见 D7.6） | 50 行、8 列；超出时由模型给出总数 M，状态为 `partial` | 对应「showing N of M」，不翻页 |
| list / key_value / 选项 / 表单字段 / tabs | 50 / 30 / 12 / 12 / 6 | 固定高度可控 |
| 序列 | 每条最多 250 点。每张图最多 5 条，`relative_trend` 例外，最多 6 条 | 点数和条数有界。相对走势可同图比较 5 个主体和 1 个基准（D7.4） |
| 字符串 | 标题、标签 120 字符；单元格 200；`text` markdown 4000；动作标签 40；`event_timeline.terms` 与 `change_list.note` 各 240 | 卡片排版有界。事件条款与变动注释用各自的快照字段（D7.4） |

校验失败以工具结果返回，`isError: true`，正文沿用 `submit_result` 拒绝时的形状 `{ error, reason, issues, truncated }`（`packages/client/src/bin/agent-result-mcp-server.ts:60-66`）。`issues` 每项为 `{ pointer, keyword, message }`（`packages/client/src/daemon/control-protocol.ts:603-608`），`pointer` 是 JSON Pointer，最多 20 项，超出时 `truncated: true`。断言无效、传输故障是 JSON-RPC 错误，不是工具结果。

| `error` | 含义 |
|---|---|
| `WIDGET_INVALID` | 结构、类型、枚举或计数上限不符；snapshotRef 缺失（finance）或多余（base） |
| `WIDGET_TOO_LARGE` | 超出任一字节上限 |
| `WIDGET_UNKNOWN_COMPONENT` | 组件不在 Host 目录中 |
| `WIDGET_TURN_LIMIT` | 本 Turn 已有 8 个 widget，或该 widget 已到 100 个 rev |
| `WIDGET_NOT_FOUND` | `replaces` 指向不存在、属于其他 Bot 或已被 clear 折叠的 widget（O5） |
| `WIDGET_TASK_INACTIVE` | 断言有效，但 Host 已提交该 task 的 cancel 或 End，或其 Execution 不再允许该 toolset |
| `SNAPSHOT_REF_UNRESOLVED` / `SNAPSHOT_REF_AMBIGUOUS` / `SNAPSHOT_REF_UNAVAILABLE` / `SNAPSHOT_INVALID` | 见 D5 解析规则 |

码值为大写，与 ADR-056 L1 的块失败格式相同，研报块尝试直接使用这些码（2026-12-04 修订，见文末）。

模型传入的未知组件由 Host 拒绝并返回错误，模型可以改正。UI 侧的 `upgrade_required` 卡片处理另一种情况：Host 目录认识、当前渲染器还没实现的组件。按合并顺序，#2554 S2a（[#2638](https://github.com/Ancienttwo/byok-sdk/pull/2638)）只启用 base 目录。S2b 启用 finance 目录后，尚未实现渲染的组件以这张卡片显示。

### D7. Spec v1

依据是 Owner 的 artifact 导出（`_ops/widget-mock/artifact/`，git 忽略），只读取、不执行。`spec-v1-page.html` 提供 `TYPES`、`LIMITS`、`TURNS`（w01–w31）、`validateArgs`、`validateSnapshot`、`resolve`、`buildInitial`、`liveStep`、`FIXTURE_DOC` 与 `QUESTIONS`；`widget-renderer-page.html` 是参考渲染器（`FIN` 与 `BASEB` 构建函数、`build`、`renderVals`、`linkVm`、`actionKey`）。逐项证据见调研 §6。artifact 与 D1–D8 不一致时以本 ADR 为准；本节改动其他 D 节之处，在该 D 节同时写明。共享卡片外壳沿用 `handoff.md`：header、meta、body、提示行、audit footer，以及带 Chart/Data 标签页的 Expand 面板。

#### D7.1 模型参数、Host 条目与工具结果

```ts
type WidgetItemId = `w${number}`;   // "w" 加 Host 计数器的十进制值，不补零，例如 "w5"；同一个字符串是 ConversationItem 的 key（D2）、k8.act 的 itemKey（D4）和 replaces 的取值（O5），不再加前缀
type ISODate = string;              // "YYYY-MM-DD"

// render_widget 的 arguments。schema 是封闭的：未声明的成员报 WIDGET_INVALID
type BaseModelArgs = { [K in BaseComponent]: { specVersion?: 1; component: K; props: BasePropsMap[K] } }[BaseComponent];
type FinanceModelArgs = { [K in FinanceComponent]: { specVersion?: 1; component: K; props: FinancePropsMap[K]; snapshotRef: SnapshotRef } }[FinanceComponent];
type ModelArgs = (BaseModelArgs | FinanceModelArgs) & { replaces?: WidgetItemId };   // O5
type SnapshotRef = { server: string; tool: string; input: Record<string, unknown>; pointer?: string; snapshotId?: string };   // D5，O2

// Host 写入 D2 widget 记录、经 k8.view 投影的条目
interface ItemCommon {
  kind: 'widget';
  specVersion: 1;
  id: WidgetItemId;
  rev: number;                      // 1..100（D2、D6）
  acceptedActions?: string[];       // 已确认的 actionId：D2 记录中有绑定，且其 input 条目已由 bindInput 记下 turnId；只有绑定、尚无 turnId 的不列入；非空时出现（D7.5）
}
type BaseItem = { [K in BaseComponent]: ItemCommon & {
  component: K; props: BasePropsMap[K]; snapshot: null;
  state: 'ready' | 'partial' | 'empty';
  page?: { shown: number; total: number };   // 仅 table 且 state 为 partial
} }[BaseComponent];
type FinanceItem = { [K in FinanceComponent]: ItemCommon & {
  component: K; props: FinancePropsMap[K]; snapshot: FinanceSnapshotMap[K];
  state: 'ready' | 'empty' | 'degraded';
  source: { label: string; asOf: ISODate };  // label = `${server} · ${tool}`（取自 snapshotRef），asOf = snapshot.asOf
} }[FinanceComponent];
type HostItem = BaseItem | FinanceItem;
```

- `specVersion` 在参数中可缺省，缺省即 1，只接受 1；条目上必带。
- 与 `handoff.md` 条目形状相比有两处改动。第一，条目没有 `notice`：artifact 中的 notice 要么是 `TURNS` 写死的 fixture 文本（w06、w10、w29），要么是 pointer 未命中、快照不符时 `resolve` 生成的英文句子，而这两种结果在 v1 是拒绝（D5）。v1 的 Host 不写自由文本，提示行由渲染器按 `state`、`page` 与快照本地化生成（Q16）。第二，finance 条目的 `source.asOf` 来自快照：artifact 的 `source` 由 `TURNS` 的 `src(C, date)` 写死，解析器拿不到这个日期，而数字的日期属于数据工具（D5、O4），所以每个 finance 快照带 `asOf`（D7.4）。
- 工具结果：成功时 `isError` 不为 true，`structuredContent` 为 `{ id, rev }`。失败时用 D6 的拒绝正文 `{ error, reason, issues, truncated }`。artifact 的 `RenderWidgetResult` 及其写成条目的结果按下表落到 D5/D6：

| artifact 结果 | artifact 构造 | v1 | 依据 |
|---|---|---|---|
| `invalid_args`，原因含 `args … > 32 KiB` | `validateArgs` 中 `bytes(args) > LIMITS.argsBytes`；artifact 把它与其他问题收进同一个数组，`resolve` 一律返回 `invalid_args` | `WIDGET_TOO_LARGE`。Host 先量序列化参数的字节数，超过 32 KiB 就报 `WIDGET_TOO_LARGE`，不再做 schema 校验，同一参数的其他问题不改变这个错误码 | D6（「超出任一字节上限」） |
| `invalid_args`，其他原因 | `validateArgs` 的深度、`checkStrings`、`checkCounts`、snapshotRef 有无、finance props 含数字 | `WIDGET_INVALID` | D3、D6 |
| `item_too_large` | `finish` 中 `bytes(item) > LIMITS.itemBytes` | `WIDGET_TOO_LARGE`：解析后的条目（含快照）超过 64 KiB。快照通过了自身 schema 与数组上限，只是条目总字节超限，也报这个码，不报 `SNAPSHOT_INVALID` | D6 |
| `unknown_snapshot_ref` | `resolve` 中 `called[keyOf(ref)]` 不存在 | 等待最长 5 s 仍无匹配的一对，报 `SNAPSHOT_REF_UNRESOLVED` | D5 解析规则 2、3 与「等待」 |
| `replaces_target_missing` | `resolve` 的 replaces 分支 | `WIDGET_NOT_FOUND` | D6、O5 |
| `rev_limit` | 同上 | `WIDGET_TURN_LIMIT` | D6 |
| `turn_widget_limit` | 只出现在 `RenderWidgetResult` 类型里；`resolve` 从不返回，`buildInitial` 只记进 report | `WIDGET_TURN_LIMIT` | D6 |
| 未知组件写成 `upgrade_required` 条目 | `resolve` 中 `!known` | `WIDGET_UNKNOWN_COMPONENT` | D6 |
| `specVersion` 高于 1 写成 `upgrade_required` 条目 | `resolve` 中 `specVersion > RENDERER_SPEC_VERSION` | `WIDGET_INVALID`：Host 校验不了未知版本的 props，不能把未校验的数据存进条目 | D3、D6 |
| pointer 未命中写成 `failed` 条目 | `resolve` 中 `pointer()` 返回 `ok: false` | `SNAPSHOT_INVALID` | D5 解析规则 4 |
| 快照形状不符写成 `failed` 条目 | `validateSnapshot` 返回非 null | `SNAPSHOT_INVALID` | D5 解析规则 4 |
| 结果未到，fixture 写 `loading` | w10 的 `TURNS[].host.state` | 等待最长 5 s 后 `SNAPSHOT_REF_UNRESOLVED` | D5「等待」 |
| fixture 写 `unavailable` | w29 的 `TURNS[].host.state` | 成功载荷（`isError === false`）缺 pointer 目标为 `SNAPSHOT_INVALID`；结果 `isError !== false`（为 `true` 或缺省）为 `SNAPSHOT_REF_UNAVAILABLE` | D5 解析规则 3、4 |
| artifact 不表达 | `called` 是全对话累积的集合，`keyOf` 用规范化 JSON 当键，同参数两次调用只占一个键 | 只在发起调用的 task 内解析（O3）；未给编号且校验时已记录同参数两次为 `SNAPSHOT_REF_AMBIGUOUS`；索引溢出或不可用（超限、`search` 暴露、重启后缺失、`#654` 密封）、存在无法排除相等的同 `{server, tool}` 候选 `tool_use`、`tool_result` 载荷被省略或信封非规范，以及 `isError !== false`（`true` 或缺省）均为 `SNAPSHOT_REF_UNAVAILABLE`；cancel 或 End 之后为 `WIDGET_TASK_INACTIVE` | D5、D6 |

#### D7.2 状态与产生者

| 状态 | artifact 中的产生者 | v1 产生者 |
|---|---|---|
| `ready` | `resolve` 取 `host.state \|\| 'ready'` | Host，缺省 |
| `partial` | `resolve`：`if (args.component === 'table' && isNum(p.total) && p.total > (p.rows \|\| []).length) { item.state = 'partial'; item.page = {…} }` | Host：`table` 的 `total > rows.length` 时为 `partial` 并写 `page`，`rows` 为空也一样（例如 0 行、`total` 51 得到 `page { shown: 0, total: 51 }`），这对应 D6 的「超出时由模型给出总数 M，状态为 partial」；`total < rows.length` 报 `WIDGET_INVALID` |
| `empty` | `resolve` 在上一句之后执行 `if ((list 无 item) \|\| (table 无 row)) item.state = 'empty'`，所以 0 行且 `total` 为正的表格先成为 `partial`、再被改成 `empty`，`page` 却留在条目上 | Host：`list` 无 item；`table` 无 row 且没有 `total` 或 `total` 为 0（`partial` 优先，见上一行）；另加 finance 的 `shareholding.holders`、`event_timeline.events`、`change_list.items` 为空数组 |
| `degraded` | 只有 w06，由 `TURNS` 写死；`resolve` 不推导 | Host 从已校验的快照推导。`relative_trend` 任一 series 含 `null`，`financial_trend` 任一期的 `revenue` 或 `parentNetIncome` 为 `null`，或 `price_trend` 任一根 bar 的 `open`、`high`、`low`、`volume` 为 `null`，均为 `degraded`。均线预热的 `null` 仍为 `ready`。其他快照的 `null` 表示「不适用」，显示为空（读屏读作「无数值」，2026-12-04 修订），状态仍为 `ready`（如 w08、w09） |
| `loading` | 只有 w10，由 `TURNS` 写死；`resolve` 对它跳过 pointer 与形状检查 | v1 无产生者。D5 让 `render_widget` 等待后同步作答，作答前没有条目 |
| `unavailable` | 只有 w29，由 `TURNS` 写死；同样跳过检查 | v1 无产生者。数据工具失败是给模型的 `SNAPSHOT_REF_UNAVAILABLE`（D5、D6），不写条目；模型可以用文字或 base `status` 告诉用户 |
| `failed` | `resolve` 在 pointer 未命中或快照不符时写入 | 不是 Host 状态。渲染器绘制一个已校验条目失败时显示，按 D1 退回 Data 表 |
| `upgrade_required` | `resolve` 对未知组件或更高 `specVersion` 写入，附 `requestedSpecVersion` | 不是 Host 状态。渲染器遇到自己未实现的组件（D6 末段）或 `item.specVersion` 高于自身版本时显示 |

`loading` 与 `unavailable` 留在 `handoff.md` 与 #2552 的八状态词表里，等有了产生者再进入 `HostItem` 类型。D2 的等高规则作用于实际出现的状态。渲染器的提示行文案：`partial` 为「显示 N / M」（来自 `page`），`degraded` 为快照中的缺口数（`price_trend` 中均线预热段的 `null` 不计为缺口），`empty`、`failed`、`upgrade_required` 为固定文案，`ready` 留同高空白（D2）。

#### D7.3 Base 目录（13 个）

artifact 的 `BASE` 有 13 个组件，#2552 列了 11 个。差别是 `badge` 与 `link`：`handoff.md` 把 `badge` / `status` 写在同一条，#2552 只记了 `status`，artifact 拆成两个组件；`link` 是 artifact 新增的，它是 D8 结构化 `{ label, url }` 规则在 base 目录中的载体，没有它，模型在 `text` 之外没有地方给链接，而 `text` 中的链接按 D8 只显示为文字。两者都接受，#2555 按 13 个组件实现。

```ts
type Variant = 'default' | 'muted' | 'positive' | 'negative' | 'warning';
type Size = 'sm' | 'md' | 'lg';
type Layout = 'compact' | 'full';
interface CommonProps { title?: string; code?: string; size?: Size; layout?: Layout }   // title、code ≤120
interface BaseCommon extends CommonProps { asOf?: ISODate }
interface LinkValue { label: string; url: string }   // label ≤120，url ≤2048；显示规则见 D8
interface ActionSpec {
  actionId: string;        // 标识符，在 widget 内唯一
  label: string;           // ≤40
  destructive?: boolean;   // 为 true 或带 confirm 时先确认（D4）
  confirm?: { title: string; body: string; confirmLabel: string; cancelLabel?: string };   // title ≤120，body ≤200，两个按钮标签 ≤40
}

interface TextProps extends BaseCommon { markdown: string }   // ≤4000，渲染按 D8
interface KeyValueProps extends BaseCommon { rows: { label: string; value: string | number; variant?: Variant }[] }   // 1..30；label ≤120，字符串 value ≤200
type ColumnType = 'text' | 'number' | 'percent' | 'date';
interface TableProps extends BaseCommon {
  columns: { key: string; label: string; type: ColumnType }[];   // 1..8；key 为标识符且唯一，label ≤120
  rows: Record<string, string | number | null>[];                // 0..50；键只能是 columns 的 key；值随列类型：text 为 ≤200 的字符串，number 与 percent 为 number（percent 是百分数，Q11），date 为 ISODate；null 显示为空
  total?: number;                                                // 整数，≥ rows.length
}
interface ListProps extends BaseCommon { items: { title: string; detail?: string; status?: { label: string; variant: Variant } }[] }   // 0..50；title、status.label ≤120，detail ≤200
interface BadgeProps extends BaseCommon { items: { label: string; variant: Variant }[] }   // 1..12；label ≤120
interface StatusProps extends BaseCommon { label: string; detail?: string; variant: Variant }   // label ≤120，detail ≤200
interface ProgressProps extends BaseCommon { label: string; value?: number; detail?: string }   // value 为 0..100，缺省为不定进度；label ≤120，detail ≤200
interface Delta { value: number; unit: 'percent' | 'abs' | 'pp'; direction: 'up' | 'down' | 'flat'; sentiment?: 'positive' | 'negative' | 'neutral' }
interface MetricTilesProps extends BaseCommon { tiles: { label: string; value: string; delta?: Delta; vs?: string }[] }   // 2..4；label、value、vs ≤120
interface ChoiceProps extends BaseCommon {
  prompt: string;                             // ≤120
  mode: 'single' | 'multi';
  options: { id: string; label: string }[];   // 1..12；id 为标识符且唯一，label ≤120
  min?: number; max?: number;                 // 只用于 multi；整数，1 ≤ min ≤ max ≤ options.length，缺省 min 为 1、max 为 options.length
  submit: ActionSpec;
}
type FormField =
  | { id: string; type: 'select'; label: string; options: { value: string; label: string }[]; required?: boolean; default?: string }
  | { id: string; type: 'toggle'; label: string; default?: boolean };
// id 为标识符，在表单内唯一；label ≤120；select 的 options 为 1..12，value 为标识符且唯一，label ≤120，default 必须是某个 option 的 value；toggle 的 default 缺省为 false
interface FormProps extends BaseCommon { fields: FormField[]; submit: ActionSpec }   // fields 1..12，只有 select 与 toggle（D8）
interface ConfirmActionProps extends BaseCommon { description: string; action: ActionSpec }   // description ≤200；渲染器总是先确认
interface LinkProps extends BaseCommon { links: LinkValue[] }   // 1..12
type BlockComponent = 'text' | 'key_value' | 'table' | 'list' | 'badge' | 'status' | 'progress' | 'metric_tiles' | 'link';
type Block = { [K in BlockComponent]: { component: K; props: BasePropsMap[K] } }[BlockComponent];
interface TabsProps extends BaseCommon { tabs: { label: string; blocks: Block[] }[] }   // tabs 1..6，label ≤120；各 tab 的 blocks 合计 1..16

interface BasePropsMap {
  text: TextProps; key_value: KeyValueProps; table: TableProps; list: ListProps; badge: BadgeProps; status: StatusProps; progress: ProgressProps;
  metric_tiles: MetricTilesProps; choice: ChoiceProps; form: FormProps; confirm_action: ConfirmActionProps; link: LinkProps; tabs: TabsProps;
}
type BaseComponent = keyof BasePropsMap;
```

- **字符串上限**：D6 有 120、200、4000、40、240 五档。Base 字段的上限写在上面每个字段旁，v1 新增的 240 档用于 finance 的事件条款与变动注释（D7.4）。D7 补两档：标识符（`actionId`、选项 `id`、字段 `id`、select 的 `value`、列 `key`）≤64，`url` ≤2048。artifact 的 `checkStrings` 按键名检查，`description`、`detail`、`body`、`key_value` 的字符串 `value` 与 `url` 都不在检查之列；v1 的 schema 逐字段给上限。
- **`variant` 只在用它的组件上**：artifact 的 `CommonProps` 给每个组件都带了 `variant`，参考渲染器只在 `status` 上读取（`BASEB.status`），这是 `status` 自己的 prop。v1 把 `variant` 放在 `key_value` 行、`list` 的 status、`badge` 项与 `status` 上，其他组件不接受。
- **tabs 的子块**：一层，子块不能是 `tabs`（D6）。artifact 的 `Block` 允许 `tabs` 以外的所有 base 组件；v1 去掉 `choice`、`form`、`confirm_action`。D2 按 widgetId 只保存一份草稿（表单值、选择、待确认的 actionKey），藏在未选中标签页里的操作面也不应存在，所以每个 widget 至多一个操作面，就是它的顶层组件。
- **深度与 tabs**：D6 的 JSON 深度 8 按 artifact `depth()` 的算法计，参数对象本身为 1，原始值不加层。子块的 `props` 位于第 7 层，`props` 中只要有对象数组就到第 9 层：`key_value`、`table`、`list`、`badge`、`link` 为 9，带 `delta` 的 `metric_tiles` 为 10。所以在深度 8 之下，tabs 只能装 `text`、`status`、`progress`。本 ADR 保留 8，w23 记为深度负例（D7.8）。若要让 tabs 装表格类块，按 D6 开头的规则在 `src/widgets/` 中把深度改为 9（`metric_tiles` 需 10），附 fixture，不需要修订本 ADR。

#### D7.4 Finance 目录（11 个）

```ts
type CurrencyCode = string;   // ISO 4217，三个大写字母
type AmountUnit = 'one' | 'thousand' | 'ten_thousand' | 'million' | 'hundred_million';
type MetricKind = 'amount' | 'per_share' | 'percent' | 'ratio' | 'count' | 'days';
type MetricId = string;   // 标识符，1..64
interface Metric { id: MetricId; label: string; kind: MetricKind }   // label 1..120，id 在一个快照内唯一
type ReportKind = 'income_statement' | 'balance_sheet' | 'cash_flow' | 'ratios';
interface Period { periodEnd: ISODate; periodType: 'FY' | 'H1' }
interface Company { code: string; name: string; currency?: CurrencyCode }   // code、name ≤120；code 在一个快照内唯一
type FinanceComponent = keyof FinanceSnapshotMap;   // 13 个：metric_compare … change_list、kpi_strip、valuation_sensitivity（后两个见 ADR-056 D15）

// props 中不得出现任何 number（D5、§3），也没有 asOf（Q14）
interface FinanceCommon { title?: string; code?: string; size?: Size; layout?: Layout }
interface MetricCompareProps extends FinanceCommon { metrics: MetricId[] }   // 2..3 个 id，不重复
type FinancePropsMap = { metric_compare: MetricCompareProps } & { [K in Exclude<FinanceComponent, 'metric_compare'>]: FinanceCommon };

interface FinanceSnapshotMap {
  metric_compare:  { asOf: ISODate; currency: CurrencyCode; unit: AmountUnit; reportKind: ReportKind; current: Period; previous: Period | null; metrics: Metric[]; values: Record<MetricId, { current: number | null; previous: number | null }> };
  statement_chart: { asOf: ISODate; currency: CurrencyCode; unit: AmountUnit; reportKind: Exclude<ReportKind, 'ratios'>; metrics: Metric[]; periods: (Period & { metrics: Record<MetricId, number | null> })[] };
  price_chart:     { asOf: ISODate; currency: CurrencyCode; points: [ISODate, number][] };
  price_trend:     { asOf: ISODate; currency: CurrencyCode; bars: { date: ISODate; open: number | null; high: number | null; low: number | null; close: number; volume: number | null }[] };  // ADR-061 D5: OHLCV only; overlay and indicator are props
  relative_trend:  { asOf: ISODate; dates: ISODate[]; series: { name: string; role: 'subject' | 'benchmark'; values: (number | null)[] }[] };
  financial_trend: { asOf: ISODate; currency: CurrencyCode; periods: { periodEnd: ISODate; revenue: number | null; parentNetIncome: number | null }[] };
  shareholding:    { asOf: ISODate; holders: { name: string; heldPercent: number; heldShares: number }[]; totalHolders: number; freeFloatPercent?: number };
  peer_comparison: { asOf: ISODate; unit?: AmountUnit; subject: string; metrics: Metric[]; companies: Company[]; values: Record<MetricId, Record<string, number | null>> };
  metric_table:    { asOf: ISODate; unit?: AmountUnit; metrics: Metric[]; companies: Company[]; cells: Record<MetricId, Record<string, { value: number; asOf: ISODate } | null>> };
  event_timeline:  { asOf: ISODate; events: { date: ISODate; type: 'dividend' | 'buyback' | 'split' | 'consolidation' | 'bonus' | 'rights' | 'placing' | 'announcement' | 'other'; title: string; terms?: string; link?: LinkValue }[] };
  change_list:     { asOf: ISODate; items: { code: string; name: string; changePercent: number | null; series: number[]; note: string }[] };
  kpi_strip:       { asOf: ISODate; currency?: CurrencyCode; unit?: AmountUnit; items: { id: MetricId; label: string; kind: MetricKind; value: number | null; change?: { value: number | null; unit: 'percent' | 'pp' | 'abs'; vs?: string } }[] };
  valuation_sensitivity: { asOf: ISODate; currency?: CurrencyCode; unit?: AmountUnit; metric: { label: string; kind: MetricKind }; rows: SensitivityAxis; columns: SensitivityAxis; values: (number | null)[][]; base?: { row: number; column: number }; reference?: { label: string; value: number } };
}
interface SensitivityAxis { label: string; kind: Exclude<MetricKind, 'amount'>; values: number[] }   // values 2..9，不重复
```

快照的固定成员对象保持封闭，多余的键报 `SNAPSHOT_INVALID`。数据工具直接返回快照形状，Host 在 D5 解析规则 4 中检查下表的对齐、引用与上限，失败报 `SNAPSHOT_INVALID`，通过后原样复制（O4）。指标和公司映射的键须由同一快照的 `metrics` 或 `companies` 声明，并完全覆盖对应列表。数据工具用 `null` 表示没有值的单元格，保留该单元格的键。这样渲染器能区分显式缺值与缺失的映射。

`MetricKind` 是封闭枚举。`kind` 缺失或未知均报 `SNAPSHOT_INVALID`。Host 与渲染器都只读显式的 `kind`，无缺省值，不从 id 推断。新增指标时，数据工具声明唯一的 id、显示标签和适用的 kind，并按 id 填数据。渲染器直接显示快照的 `label` 并按下表格式化。指标标签保留数据工具提供的语言，切换界面语言时不改变（Q9、Q16）。

| `kind` | 读法 |
|---|---|
| `amount` | 按币种读，乘 `unit` |
| `per_share` | 按币种读，保留每股原值 |
| `percent` | 百分数原值（Q11） |
| `ratio` | 倍数原值 |
| `count`、`days` | 原值 |

只有 `amount` 乘 `unit`。`metric_compare` 与 `statement_chart` 的 `currency`、`unit` 仍在快照顶层。`peer_comparison` 与 `metric_table` 有 `amount` 或 `per_share` 时，每个 `companies[].currency` 必填；有 `amount` 时，顶层 `unit` 必填。`peer_comparison` 对每个指标共用一根比例尺，涉币指标要求各公司币种相同。数据工具用同币种的公司做图表对比，需要保留不同币种时用 `metric_table`，渲染器按公司显示币种、不做换算。

`metric_compare` 只比较报表指标。`reportKind`、`current` 和 `previous` 由数据工具填写，模型在 `props.metrics` 中选 2..3 个 id。快照声明的指标数量受 D5 的索引载荷保留上限与 D6 的 64 KiB 条目上限约束。`statement_chart` 的数据工具给出 `reportKind` 与各期的 `periodEnd`、`periodType`，渲染器据此显示报表与期间。既有快照的其他日期字段照旧。

| 组件 | 对齐与引用 | 可空 | 单位 | 数量上限 |
|---|---|---|---|---|
| `metric_compare` | props 的 id 都须在快照 `metrics` 中；`values` 的键恰好覆盖快照的全部指标 id。快照可声明比 props 更多的指标。两期不可有相同的 `(periodEnd, periodType)` | `current`、`previous` 指标值可为 null；`previous` 期为 null 时，所有指标的 `previous` 值都须为 null | 按 `kind` | props `metrics` 2..3 |
| `statement_chart` | 每期 `metrics` 的键恰好覆盖快照的全部指标 id。指标都须为 `amount`（同一根比例尺）。`periods[0]` 为当期（上方条），`periods[1]` 为对比期，两期的 `(periodEnd, periodType)` 不可相同 | 值可为 null | 乘 `unit` | `metrics` 1..30，`periods` 1..2 |
| `price_chart` | `points` 按日期严格递增 | 收盘价不可空 | 每股价格，`currency` 原值 | 2..250 |
| `price_trend` | `bars` 按日期严格递增；每条均线 `values.length === bars.length` | `open`、`high`、`low`、`volume` 可为 null，出现即 `degraded`（D7.2）；`close` 必填且不可空。开、高、低任一为空时，当天只画收盘价，不补值。均线的 null 只出现在 `i < window − 1` 的预热段 | 价格为 `currency` 原值；有值的 volume 为股数，非负整数 | `bars` 1..250；均线 0..4（收盘线加均线 ≤5 条）；`window` 为 ≥2 的整数 |
| `relative_trend` | `dates` 严格递增；每条 `values.length === dates.length`；`values[0]` 必须是正数 | `values[0]` 之后可为 null，出现即 `degraded` | 水平值（价格或指数点），渲染器画 `(v / values[0] − 1) × 100` | `dates` 2..250；`series` 1..6 |
| `financial_trend` | `periods` 按 `periodEnd` 递增 | `revenue`、`parentNetIncome` 可为 null，出现即 `degraded` | `currency` 原值，没有 `unit` | `periods` 1..250 |
| `shareholding` | — | `freeFloatPercent` 可缺省 | `heldPercent`、`freeFloatPercent` 为百分数；`heldShares`、`totalHolders` 为非负整数 | `holders` 0..50，空为 `empty` |
| `peer_comparison` | `subject` 是某个 `companies[].code`；`values` 的键恰好覆盖指标 id，每个内层的键恰好覆盖全部公司代码 | 值可为 null | 按 `kind`，涉币指标用各公司的同一币种 | `metrics` 1..3，`companies` 1..5 |
| `metric_table` | `cells` 的键恰好覆盖指标 id，每个内层的键恰好覆盖全部公司代码 | 单元格可为 null | 按 `kind`，涉币指标按公司显示币种 | `metrics` 1..50，`companies` 1..7（表格 8 列减去指标列） |
| `event_timeline` | `events` 按日期递减，最新在前；合股用 `consolidation`，公告用 `announcement`，来源未分类用 `other` | `link`、`terms` 可缺省 | — | `events` 0..50，空为 `empty`；卡片显示前 3 条（Q18） |
| `change_list` | `series: []` 表示没有走势，渲染器省略该行 sparkline | `changePercent` 可为 null，显示为空 | `changePercent` 为百分数；`series` 为价格水平 | `items` 0..50，空为 `empty`；每条 `series` 为 0 或 2..250 点 |
| `kpi_strip` | `items[].id` 不重复；`change.unit` 为 `pp` 时该项须为 `percent` | `value`、`change.value` 可为 null，显示为空；`change` 可缺省 | 按 `kind`；有 `amount` 时 `unit` 必填，有 `amount` 或 `per_share` 时 `currency` 必填；`change` 为 `percent`（百分数）、`pp`（百分点）或 `abs`（与该项同 `kind` 的差值） | `items` 2..6 |
| `valuation_sensitivity` | `values` 行数等于 `rows.values` 个数，每行格数等于 `columns.values` 个数；`base` 须落在网格内；两轴的值各不重复 | 单元格可为 null，显示为空；`base`、`reference` 可缺省 | 单元格按 `metric.kind`（`amount` 时 `unit` 必填，涉币时 `currency` 必填）；轴按各自 `kind`，不可为 `amount`；`reference` 与单元格同 `kind` | 每轴 2..9 个值 |

- **每条序列最多 250 点**（D6）：`price_chart.points`、`price_trend.bars` 及与其对齐的均线、`relative_trend.dates` 及与其对齐的每条 `values`、`financial_trend.periods`、每个 `change_list.items[].series`。
- **每张图的序列数**（D6）：`relative_trend` 可同图展示 5 个主体与 1 个基准，共 6 条。`price_trend` 的收盘线加均线、`peer_comparison.companies` 仍至多 5 条。`change_list` 每行至多一条 sparkline，总量受 `items` 50 与条目 64 KiB 约束，条目超限报 `WIDGET_TOO_LARGE`。超过图表条数上限时，数据工具按比较范围选择同图展示的序列。
- **`relative_trend` 的基准**：每条 `values[0]` 必须为正数，所有 series 共用 `dates[0]` 为零点，避免各条线从不同的日期开始比较。
- **字符串**：`name`、`title`、`code` ≤120；`terms`、`note` ≤240；`LinkValue` 同 D7.3。无条款时可省略 `terms`，有条款时用该字段的文本。
- **`asOf`**：每个快照带数据工具给出的 `asOf`，Host 复制到 `source.asOf`。`metric_table` 单元格另带自己的 `asOf`：每行显示该行多数单元格共有的日期（并列取最新），单元格的日期与所在行不同时才显示，两者都与快照 `asOf` 相同时不显示（Q14，#2927 修订）。

#### D7.5 交互

artifact 的动作是 `WidgetAction { widgetId, actionId, actionKey, values }`，参考渲染器的 `emitAction` 用 `actionKey(item.id, item.rev, actionId, values)` 生成 key：`s = widgetId + '|' + rev + '|' + actionId + '|' + canon(values)`，key 为 `'ak_' + fnv(s) + fnv('#' + s).slice(0, 4)`，即 `s` 的 FNV 散列加上 `'#' + s` 的第二个 FNV 散列的前 4 个十六进制字符。v1 落到 D4 的 `k8.act`：

- `itemKey` 为条目 `id`，`action` 为 `ActionSpec.actionId`，`values` 见下，`actionKey` 由 UI 随机生成，存进 D2 中该 widgetId 的草稿，重试时复用。key 不从 `rev` 或 `values` 推导：D4 把 `(widgetId, action)` 一次性绑定到第一个 key，散列 key 在 rev 变化后重试，或在用户改了值之后重试，会得到另一个 key，Host 已有绑定，于是以 `method_failed` 拒绝同一次提交；保存的 key 重放得到相同结果。
- `values`：
  - `choice` single 为 `{ choice: string }`，取自 `options[].id`；multi 为 `{ choices: string[] }`，不重复，按 `options` 顺序排列，长度在 `min..max` 之间。参考渲染器的 `BASEB.choice` 就是按选项顺序输出的。
  - `form` 为 `Record<fieldId, string | boolean>`：每个 toggle 都以 boolean 出现；select 只在已选时出现，值必须是它的某个 option；`required` 的 select 必须出现；没有其他键。参考渲染器的 `BASEB.form` 的 `onSubmit` 就这样组装。
  - `confirm_action` 为 `{}`。
- Host 处理 `k8.act` 的顺序：
  1. 先查 D2 记录中 `(widgetId, action)` 的绑定。已绑定且 actionKey 相同，是重放：Host 不按当前 rev 重新校验，直接走原提交的 send。D4 事务中写下的 input 条目保存了原提交的消息正文，Host 取这段已存正文，不按当前 rev 重新投影：`recordInput` 遇到同一 actionId 而正文不同会抛 `StoreConflictError`（`src/host/store/store.ts:233-238`）。`send` 以同一 actionId 与已存正文调用 `recordInput`，条目已有 turnId 就返回它，还没有就再调 `bot.input`，K8 按 actionId 去重（`src/host/k8/conversation.ts:112-118`）。重放结果与原提交相同，即使其间 O5 的修订删掉了该 actionId 或选项。
  2. 已绑定而 actionKey 不同，报 `method_failed`（D4）。
  3. 没有绑定，是新提交：按当前 rev 的规格校验 action 与 values（D4），当前 rev 没有该 actionId 或值不在选项中报 `invalid_params`；通过后在一个事务里写绑定与 input 条目，再调 `bot.input`。
- 修订后需要用户重新作答时，新 rev 使用新的 actionId。
- 待确认与确认都只看 `k8.act` 的结果，不等新 rev：
  - 调用进行中：该操作的控件禁用，草稿保留值与 actionKey。
  - 返回 `{ turnId }`：UI 清掉 actionKey（D4）。下一次 `k8.view` 的条目在 `acceptedActions` 中带上该 actionId，渲染器锁定控件并显示「已提交」。`acceptedActions` 只列出已确认的绑定：绑定对应的 input 条目已由 `bindInput` 记下 turnId，也就是 `bot.input` 已经返回。事务已提交、`bot.input` 尚未返回或失败时，绑定存在但不进入 `acceptedActions`，此时的 `k8.view` 不锁控件，UI 仍显示调用进行中或按错误处理。它来自 D2 记录与 input 条目，重启与单元格回收后仍然成立，不另建状态。它的变化以新对象、同一 key、同一 `rev` 下发：`rev` 只计模型写入的修订（D6 的 100 次上限）。
  - `invalid_params`：只有新提交会走到校验（第 3 步），D4 只在校验通过后写绑定，所以此时没有绑定；显示错误，清掉 actionKey。
  - `method_failed`：该操作已用另一个 key 绑定，或 K8 拒绝；显示拒绝。控件是否锁定只看 `acceptedActions`：另一个 key 的绑定已记下 turnId 时，下一次 `k8.view` 由它锁定；只有绑定、尚无 turnId 时不锁定。
  - 传输失败或超时：保留 actionKey，用同一个 key 重试。
- artifact 的 Q7 设想用 Host 写的新 rev 作为确认。v1 按上面的 `k8.act` 结果确认，Bot 没有义务写新 rev。
- 不可逆动作：`confirm_action` 总是先确认，带 `destructive` 或 `confirm` 的 `ActionSpec` 也先确认，都用 `role=alertdialog`（D4）。artifact 的 `requestAction` 在 `destructive || confirm` 时弹确认，`BASEB.confirm_action` 强制 `destructive: true`，与此一致。

#### D7.6 上限核对

v1 区分三类上限，artifact 的旧值与实际检查见下表。

- **字节上限**：参数 32 KiB 在 schema 校验之前检查，条目 64 KiB 在快照复制之后检查，超出都报 `WIDGET_TOO_LARGE`（D6）。数据工具可在 `structuredContent` 中返回快照，并遵守 D5 规则 3 的载荷保留上限。仅使用单个 `text` 内容项承载快照时，整条事件须符合 D5 的 inline 保留上限。`pointer` 在载荷保留之后取值，字节预算覆盖选取前的信封。
- **schema 检查**：深度、块数、各数组长度、字符串长度与快照的对齐，只看一次调用的参数与解析出的快照。参数不符报 `WIDGET_INVALID`，快照不符报 `SNAPSHOT_INVALID`（D5、D6）。
- **Host 状态配额**：每 Turn 8 个 widget 与每个 widget 100 个 rev，要读 D2 widget 记录，在写入记录的同一事务里检查，超出报 `WIDGET_TURN_LIMIT`。
- **表格上限的范围**：D6 的「表格 50 行、8 列」约束模型写的 `table` 组件（以及 tabs 中的 table 块）。Expand 的 Data 标签页是渲染器从快照派生的视图，不受这条约束，行列数由快照上限决定：`price_trend` 至多 250 行、10 列（日期、开高低收、成交量与至多 4 条均线），`relative_trend` 至多 250 行、7 列（日期与至多 6 条序列），`price_chart` 至多 250 行、2 列，`financial_trend` 至多 250 行、3 列，`metric_table` 至多 50 行、8 列，`peer_comparison` 至多 5 行、4 列，`statement_chart` 至多 30 行、3 列，`metric_compare` 至多 3 行、4 列，`shareholding` 至多 50 行、3 列，`event_timeline` 与 `change_list` 至多 50 行、4 列。

| D6 项 | `LIMITS` | artifact 实际检查 |
|---|---|---|
| 参数 32 KiB、条目 64 KiB | `argsBytes` 32768、`itemBytes` 65536 | `validateArgs`、`finish` |
| 每 Turn 8 个 widget（Host 状态配额） | `widgetsPerTurn` 8 | `buildInitial` 只写进 report，`resolve` 不拒绝 |
| 每个 widget 100 个 rev（Host 状态配额） | `revsPerWidget` 100 | 只在 replaces 分支 |
| 16 个块、tabs 一层、深度 8 | `blocksPerWidget` 16、`jsonDepth` 8 | `checkCounts` 只数 tabs 内的块；`depth()` |
| 表格 50 行 8 列 | `tableRows` 50、`tableColumns` 8 | `checkCounts` 的 table 分支；`metric_table` 快照的公司 ≤7、指标 ≤50 |
| list / key_value / 选项 / 表单字段 / tabs 为 50 / 30 / 12 / 12 / 6 | 同 | 选项只查 `choice`，不查 select 的 `options` |
| 每条序列 250 点，每张图最多 5 条（`relative_trend` 最多 6 条） | `seriesPoints` 250、`seriesCount` 5 | `validateSnapshot` 对 `price_chart.points` 与 `price_trend.bars` 查 250，`relative_trend` 只查条数与对齐；v1 的检查范围见 D7.4 |
| 字符串 120 / 200 / 4000 / 40，事件条款与变动注释 240 | 120 / 200 / 4000 / 40 / 240（v1 新增 `financeDetailChars`） | `checkStrings` 按键名检查，v1 逐字段校验（D7.3、D7.4） |

#### D7.7 artifact 开放问题的裁定

| # | artifact 问题（`QUESTIONS`） | 裁定 | 理由 |
|---|---|---|---|
| 1 | `replaces` 是否是合适的原位更新机制 | 采用 `replaces: <widgetId>` | Owner 裁定见 §5 O5。修订只由模型写入，不采纳 Host 侧刷新，因为数据工具只由引擎调用，Host 按 D5 只解析当前 task 中已观测到的结果，刷新还会在模型之外多出一个 rev 写入者。 |
| 2 | `replaces` 指向不存在的 widget | 报 `WIDGET_NOT_FOUND`、不写条目。替换可指向同一 Bot 任一未折叠的 widget，不计入每 Turn 8 个 | 其余拒绝情形见 D6。锚点在第一个 rev 时固定（D2），跨 Turn 更新不移动位置。rev 上限 100 已防循环 |
| 3 | `replaces` 能否改变组件 | 组件必须相同，否则报 `WIDGET_INVALID` | 换组件就是新 widget，D2 的固定高度按组件成立 |
| 4 | `specVersion` 放在哪里 | 修改 | 参数中可缺省、只接受 1，其余报 `WIDGET_INVALID`；条目上必带。不写 `upgrade_required` 条目，理由见 D7.1 表 |
| 5 | `partial` 怎样表示 | 接受，只用于 `table`；否决给 `list` 与 `change_list` 加 `total` | D6 只给表格定义「showing N of M」；`list` 的 50 项上限由 schema 执行；`change_list` 是数据工具输出，行数受快照上限约束 |
| 6 | 动作是否带 rev | 修改：不带 rev，actionKey 由 UI 随机生成并保存 | D7.5 |
| 7 | 提交怎样确认 | 修改：以 `k8.act` 的结果确认，条目只投影已确认的绑定（`acceptedActions`） | D7.5 |
| 8 | select 怎样画 | 接受 | 规格只定值，不定控件 |
| 9 | 指标标签归谁 | 数据工具为每个指标声明 `id`、`label` 和 `kind`，渲染器显示该标签并按 `kind` 格式化（D7.4）。Owner 于 2026-12-01 的裁定取代本题原先由规格封闭枚举 id、由渲染器持有标签与 kind 的答案（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2554#issuecomment-7311327435)） | 指标须按正确的 kind 格式化。缺失或未知的 `kind` 报 `SNAPSHOT_INVALID`，Host 与渲染器均不从 id 推断 kind。数据工具新增指标时，在快照中声明唯一 id、显示标签及适用的 kind，并补齐该 id 的值 |
| 10 | 金额单位 | 接受 | `AmountUnit` 只作用于 `amount` 指标。`metric_compare` 与 `statement_chart` 的顶层 `unit` 必填。`peer_comparison` 与 `metric_table` 有 `amount` 时顶层 `unit` 必填（D7.4）。`financial_trend` 为货币原值，`shareholding` 为股数原值 |
| 11 | 百分数还是小数 | 接受百分数 | 1.23 即 1.23%，与下游 `heldPercent`、`freeFloatPercent` 一致 |
| 12 | base delta 用方向还是情绪 | 接受 | 方向决定符号，情绪决定颜色；base 组件不用 `price-up`、`price-down`，涨跌色只用于 finance 的价格语义（D1） |
| 13 | tabs 能否放 finance | 接受「不能」，并修改：tabs 也不放 `choice`、`form`、`confirm_action` | finance 块需要各自的 snapshotRef 与快照；交互块的理由见 D7.3 |
| 14 | 哪个 as-of 优先 | 修改 | base 显示 `props.asOf`。finance 只显示 `source.asOf`，取自快照（D7.1、D7.4），finance props 不接受 `asOf`：数字的日期属于数据工具（D5、O4），不能让模型断言。`metric_table` 单元格的规则接受 |
| 15 | 链接白名单放在哪里，模型是否知道被拒的链接 | 修改位置，其余接受 | 白名单是 `brand.externalOrigins`，由 `parseAllowedExternalUrl` 判定（D8），默认为空。被拒的链接是不可聚焦的纯文本。`parseAllowedExternalUrl` 只给通过与否，渲染器不显示 artifact `linkVm` 四个拒绝分支的原因。不告诉模型：Host 再判定一次链接就成了第二个权威 |
| 16 | 渲染器本地化哪些字符串 | 本地化卡片框架、单位、数字格式和状态提示（D7.2） | 模型用用户的语言填写自己提供的标题与标签。指标标签来自数据工具，渲染器按原文显示（Q9），切换界面语言时保留原文 |
| 17 | 序列缺口算 degraded 还是 partial | 接受 `degraded`，缺口留空、不插值、不补 0；修改：由 Host 推导 | artifact 的 w06 是写死的状态，推导规则见 D7.2 |
| 18 | "+N more" 放在哪里 | 接受 | 卡片显示 3 条，"+N more" 打开 Expand 的 Data 标签页，列出全部事件。3 是卡片预览条数，不是快照上限，快照上限为 50 |

#### D7.8 Fixture 清单

artifact 在 `TURNS` 中声明 31 个 widget（7 个 Turn）。`buildInitial` 拒绝 w23，不放进 `FIXTURE_DOC.widgets`，导出的是 30 对 `{ args, item }`：21 个 `ready`，`degraded`、`loading`、`empty`、`partial`、`unavailable` 各 1 个，`upgrade_required`、`failed` 各 2 个。另有 `FIXTURE_DOC.liveUpdate` 2 条与 `FIXTURE_DOC.rejected` 1 条。按下表迁移 31 个输入后，预期得到 24 个条目（21 个 `ready`，`degraded`、`empty`、`partial` 各 1 个）与 7 个拒绝。S2b 另加的边界用例见表后。

| id | 组件 | artifact 结果与构造 | v1 结果 |
|---|---|---|---|
| w01 | `metric_compare` | `ready`，`/compare` | `ready`，快照有指标声明与报告期，props 只选指标 id |
| w02 | `statement_chart` | `ready`，`/statement`，2 期 5 行 | `ready`，快照有报表类型、期间类型与 `amount` 指标声明 |
| w03 | `financial_trend` | `ready`，`/trend`，5 期，2022 年净利为负 | `ready` |
| w04 | `price_trend` | `ready`，`/trend`，120 根 K 线，MA5 与 MA20 的预热段为 null | `ready` |
| w05 | `price_chart` | `ready`，`/series`，180 点 | `ready` |
| w06 | `relative_trend` | `degraded`：`TURNS` 写死；快照通过 `validateSnapshot`（3 条各 120 点，benchmark 第 41、42、77 位为 null） | `degraded`，由 Host 推导 |
| w07 | `shareholding` | `ready`，根，5 名股东 | `ready` |
| w08 | `peer_comparison` | `ready`，`/peer`，TMSQ 的 `pe_ttm` 为 null | `ready`，保留 null，快照有指标声明，涉币指标用各公司的同一币种 |
| w09 | `metric_table` | `ready`，`/table`，4 家公司 6 项指标，TMSQ 两格为 null | `ready`，保留 null，快照有指标声明，涉币指标按公司给出币种 |
| w10 | `metric_table` | `loading`：`TURNS` 写死；`C_TTM` 已调用、无结果，条目无快照、无 `source` | 等待 5 s 后 `SNAPSHOT_REF_UNRESOLVED`，不写条目 |
| w11 | `event_timeline` | `ready`，5 条事件；卡片 3 条加 "+2 more"，Data 表 5 条 | `ready` |
| w12 | `link` | `ready`；`linkVm` 让 hkexnews 与 sec.gov 成为链接，`https://ir.harbourline.example` 因 origin 不在 `LINK_ALLOWLIST`、`http:` 因不是 https、`javascript:` 因 scheme 不允许，三条都是纯文本并附原因。`linkVm` 还有第四个拒绝分支：`new URL` 抛错时为 invalid URL，w12 没有覆盖它 | `ready`；默认 `brand.externalOrigins` 为空，五条都是纯文本；测试配置取 artifact 的 `LINK_ALLOWLIST` 时前两条为链接，后三条为纯文本，不区分原因 |
| w13 | `text` | `ready`；artifact 自带的 markdown 子集把 `[HKEXnews](…)` 原样显示为源码 | `ready`；按 D8 关闭 html、images、links，链接显示为文字 |
| w14 | `change_list` | `ready`，5 行，每行 24 点 | `ready` |
| w15 | `list` | `empty` | `empty` |
| w16 | `badge` | `ready` | `ready` |
| w17 | `status` | `ready` | `ready` |
| w18 | `confirm_action` | `ready`，destructive，带 confirm | `ready` |
| w19 | `form` | `ready`，3 个 select、1 个 toggle | `ready` |
| w20 | `choice` | `ready`，single | `ready` |
| w21 | `choice` | `ready`，multi，min 1、max 3 | `ready` |
| w22 | `progress` | `ready`，value 35 | `ready` |
| w23 | `tabs` | 拒绝：`validateArgs` 报 `JSON depth 9 > 8`，消息不带位置；按 `depth()` 静态追踪，第一条到达第 9 层的路径是 `/props/tabs/0/blocks/0/props/rows/0`。即使通过，参考渲染器也画不出来：`renderVals` 的 `known` 只查 `FIN` 与 `BASEB`，`BASEB` 没有 `tabs`，于是显示不支持卡片，`build` 中的 tabs 分支走不到 | `WIDGET_INVALID`（深度），保留为深度负例 |
| w24 | `metric_tiles` | `ready`，4 块 | `ready` |
| w25 | `key_value` | `ready` | `ready` |
| w26 | `table` | `partial`，12 行，`total` 1284，`page { shown: 12, total: 1284 }` | `partial` |
| w27 | `options_chain` | `upgrade_required` 条目，未知组件，`requestedSpecVersion` 1 | `WIDGET_UNKNOWN_COMPONENT` |
| w28 | `price_chart` | `upgrade_required` 条目，`specVersion` 2。它引用第 2 个 Turn 的 `C_BARS`：artifact 的 `called` 跨 Turn 累积，只因 `specVersion` 检查在前才没有解析 | `WIDGET_INVALID`，保留为更高版本的负例。它另有一个原因：`props.markers` 不是 v1 `price_chart` props 的成员，封闭 schema 同样拒绝，所以只把 `specVersion` 改为 1 仍是 `WIDGET_INVALID`。跨 task 引用另立一个 fixture（见下） |
| w29 | `price_chart` | `unavailable`：`state` 与 notice 由 `TURNS` 写死，`resolve` 跳过 pointer；`C_TMSQ` 的结果是成功载荷 `{ error: 'trading_halted', since }`，没有 `/series` | `SNAPSHOT_INVALID`（`isError === false` 且 pointer 未命中）；结果 `isError !== false`（为 `true` 或缺省）时为 `SNAPSHOT_REF_UNAVAILABLE`；都不写条目 |
| w30 | `financial_trend` | `failed`：`validateSnapshot` 报 `periods[2].revenue` 为 `"n/a"`，快照保留。参考渲染器构建成功（`val()` 把非数值当 null），显示 `failedTable` 与退回的 Data 表 | `SNAPSHOT_INVALID` |
| w31 | `statement_chart` | `failed`：`C_PRLR` 的结果没有 `/statement`，pointer 未命中，快照为 null。参考渲染器的 `FIN.statement_chart` 读取 null 快照时抛错，`renderVals` 捕获后显示 `failedMsg`，没有退回表。`C_PRLR` 的 `compare.values` 是空对象，没有 widget 引用 | `SNAPSHOT_INVALID` |

O5 原位更新的 fixture：

- `liveUpdate` w05 rev 2：`liveStep` 以 `end` 为 2026-11-30 再调一次 `get_daily_bars`，snapshotRef 指向新调用，快照 181 点，`source.asOf` 为 2026-11-30，props 不变。
- `liveUpdate` w22 rev 2：props 的 `value` 从 35 变为 60，其余 props 不变，快照仍为 null。
- `rejected`：`replaces: 'w99'` 在 artifact 中得到 `replaces_target_missing`，v1 报 `WIDGET_NOT_FOUND`（D6、O5）。

#2554 S2b 须按以下规则更新或新增 golden fixture。

- 在 pointer 选中的对象里加上 `asOf`，取值来自该 fixture 在 `TURNS` 中的 `src(call, date)`。下表的调用名和 pointer 是 artifact 中取数的位置。S2b 将 `C_FIN` 与 `C_BARS` 各拆成两次独立取数，每次调用只带该组件的一份快照。同一 task 内的拆分调用用不同的 `{server, tool, input}`，各 fixture 的 `snapshotRef` 指向对应的调用与返回位置。

  | artifact 调用与 pointer | fixture | `asOf` |
  |---|---|---|
  | `C_FIN` `/compare` | w01 | 2026-03-27 |
  | `C_FIN` `/statement` | w02 | 2026-03-27 |
  | `C_TREND` `/trend` | w03 | 2026-03-27 |
  | `C_BARS` `/trend` | w04 | 2026-11-27 |
  | `C_BARS` `/series` | w05 | 2026-11-27 |
  | `C_REL` 根 | w06 | 2026-11-27 |
  | `C_HOLD` 根 | w07 | 2026-09-30 |
  | `C_PEER` `/peer` | w08 | 2026-11-27 |
  | `C_TABLE` `/table` | w09 | 2026-11-27 |
  | `C_ACT` 根 | w11 | 2026-11-27 |
  | `C_WATCH` 根 | w14 | 2026-11-27 |
  | `C_KWNE` `/trend` | w30 | 2026-03-30 |
  | `liveStep` 新调用的 `/series` | w05 rev 2 | 2026-11-30 |

  w30 保留 `periods[2].revenue` 的 `"n/a"`，加上 `asOf` 后它仍只因这一处报 `SNAPSHOT_INVALID`。不迁移的：`C_TMSQ`（w29）与 `C_PRLR`（w31）没有被选中的对象，保持 pointer 未命中；`C_TTM`（w10）没有结果；`C_OPT`（w27）只被未知组件引用；w28 引用的 `C_BARS` `/series` 已在上表。
- 把 w01、w02、w08、w09 的指标列表改为 `Metric[]`，让各值映射完整覆盖名单。w01 把报表类型及比较期间放在快照中、从 props 去掉 `period` 与 `against`，并保留快照声明的 4 项、props 选 3 项。w02 用 `metrics` 取代 `metricIds`，两期各填 `periodType`。w08、w09 把币种移到公司，保留适用的 `unit`。
- 新增指标与报告期的边界用例。覆盖语法合法的新 id、props 引用未声明的 id、缺失或未知的 `kind`、缺键或额外的值键。覆盖 `metric_compare` 的 `previous: null` 与所有 `previous` 值为 null，拒绝无对比期却有对比值。两种报表组件都拒绝相同的两期，`statement_chart` 还拒绝 `ratios` 报表和非 `amount` 指标。快照校验拒绝均报 `SNAPSHOT_INVALID`。
- 新增 `price_trend` 的缺值用例，覆盖开、高、低任一为空与仅 `volume` 为空时的 `degraded`，以及 `close` 为 null 时的 `SNAPSHOT_INVALID`。保留 w04 的均线预热用例，预期 `ready`。
- 新增币种及单位用例。仅有非涉币指标时允许省略公司币种；`per_share` 场景需要公司币种，可省略 `unit`；`amount` 场景缺任一公司币种或缺 `unit` 均拒绝。相同的涉币数据用不同公司币种时，`peer_comparison` 拒绝，`metric_table` 接受。
- 新增 `relative_trend` 的 6 条正例（5 个主体、1 个基准）与 7 条负例。其他图表保留原条数上限。
- 扩展事件 fixture 以覆盖 `consolidation`、`announcement`、`other`、缺省的 `terms`、240 字符可接纳与 241 字符被拒。扩展 `change_list` fixture，覆盖空 `series` 的行仍可接纳、1 点被拒，以及 `note` 的 240 与 241 字符边界。
- `change_list` 的 `tool_result` 字节边界 fixture 使用 `/watchlist` 下的合法快照，以 `note` 的 ASCII 字符补齐，让只含 `structuredContent` 的事件正好占 65,536 个 UTF-8 JSON 字节。把同一载荷放入 `text` 后，完整事件超过 inline 上限，索引保留精简后的结构化信封，解析仍成功。增加 widget 的 `props.title` 使组装后的条目超过 64 KiB 时，报 `WIDGET_TOO_LARGE`。
- fixture 名称保留 artifact 的 w01–w31；条目 `id` 由 Host 计数器分配，不要求等于 fixture 名称。
- 加一个符合 D6 的 tabs 正例：只含 `text`、`status`、`progress` 块，例如把 w23 改成 Summary 标签页放 `status` 与 `progress`、Notes 标签页放 `text`。
- 加一个跨 task 引用负例：取 w28 去掉 `specVersion` 与 `props.markers` 后的形状合法版本 `{ component: 'price_chart', props: { title: 'Close with event markers', code: 'HBLH' }, snapshotRef: <C_BARS 的 /series> }`，放在第 7 个 Turn 的 task 中，返回 `C_BARS` `/series` 数据的拆分调用只在第 2 个 Turn 的 task 中执行，结果为等待 5 s 后 `SNAPSHOT_REF_UNRESOLVED`（O3、D5）。
- 补 artifact 没有的负例：校验时已记录的同参数两次调用（`SNAPSHOT_REF_AMBIGUOUS`，D5 已要求）、索引溢出（`incomplete` → `SNAPSHOT_REF_UNAVAILABLE`）、`WIDGET_TASK_INACTIVE`、第 9 个 widget 与第 101 个 rev、`WIDGET_TOO_LARGE`、finance props 含数字、base 带 snapshotRef、finance 缺 snapshotRef、form 含 `text` 字段、select 的 default 不在选项中、表格单元格类型与列不符、指标 id 不是合法标识符、均线或 `relative_trend` 不对齐、序列超过 250 点。另加 finance 空数组得到 `empty` 的正例。

表格的 `partial` 优先级另加一例：0 行、`total` 51 的 `table` 得到 `partial` 与 `page { shown: 0, total: 51 }`。

渲染器侧（#2555、#2556）另测两种投影：`failed`，即已校验条目绘制失败时仍显示 Data 表，因此 Data 表要与图表分开构建；`upgrade_required`，即在没有 finance 渲染器的构建上显示 finance 条目，以及 `specVersion` 为 2 的条目。#2556 另覆盖快照标签与显式 kind 的格式化、缺开高低时仅画收盘价、缺成交量时留空、按公司显示币种、新事件类型与缺省条款，以及 `change_list` 空序列时省略 sparkline。

#### D7.9 参考渲染器中 v1 不照搬的部分

- 图表是 SVG 场景（`newScene` 的 rect、line、path、text），sparkline 是 `sparkPath` 路径。v1 用 `nsh/base/plot` 与 `Canvas`（D1）。
- `known` 不含 `tabs`。v1 渲染 tabs。
- `price_trend` 的 Data 表只列前两条均线（`mas.slice(0, 2)`）。v1 的 Data 表列出全部均线，与图表是同一组数字（D1）。
- 图表与 Data 表在同一个构建函数里生成，抛错时两者一起丢失（w31）。v1 分开构建，`failed` 才能退回表格（D1）。
- 提示行、Expand 与来源页脚按条件挂载（`hasNotice`、`canExpand`、`hasSource`）。v1 的提示行在所有状态都占位（D2），Expand 与 Data 标签页按 D1。
- `linkVm` 有四个拒绝分支，各附原因：invalid URL（`new URL` 抛错）、not https、scheme not allowed、origin not on the allowlist；w12 覆盖后三个。v1 只有 `parseAllowedExternalUrl` 的通过与否（D8）。
- actionKey 由散列得出。v1 见 D7.5。

### D8. 安全边界

- **秘密输入（I1）**：字段类型枚举挡不住一个标签写着「API key」的普通文本框，用户输入后，值会经 D4 的 K8 send 送给 Bot（`src/host/k8/conversation.ts:112-118`）。因此模型定义的 `form` 只允许预设选项字段：`select` 与 `toggle`，提交值只能是规格中列出的选项。自由输入字段（`text`、`number`、`date`）及其标签只能来自 Host 拥有的、非秘密的表单定义，模型只能按 id 引用；v1 不定义任何这类表单。凭据只经 Keys 流程输入。base 目录中 `form` 的描述相应改为「只含预设选项字段」。`ui/Input` 的 `masked` 变体只在 keys 页面使用（ADR-052 D2 方案 A），widget 目录从不传入。
- **链接**：规格中的链接只以结构化的 `{ label, url }` 出现。渲染前先用 `links.ts` 的共享判定 `parseAllowedExternalUrl`（`nsh-app/src/links.ts:10-22`，`https:` 加 `brand.externalOrigins` 白名单）检查：通过才构造 `LinkText` 控件，点击进入 `openAllowedExternalUrl`（`links.ts:28-38`）；被拒的 URL 显示为纯文本，不产生可聚焦或可点击的控件。`text` 组件的 markdown 固定传 `links: false`（`nsh:website/elements/text-view.md:650`），链接显示为文字，不构造链接控件。能力层只放行 https `openUrl`（`nsh-app/nsh.json:9-11`）。
- **脚本**：规格没有表达式、模板或代码成员，目录是按 `component` 分派的固定代码。
- **标记与图片**：`TextView` 默认解析 raw HTML 与图片（`nsh:website/elements/text-view.md:648`、`:651`），`data:` URI 不受能力管控（`nsh:crates/nsh-core/src/access.rs:2233-2238`）。因此规格没有图片成员，目录的 `text` 渲染固定传 `options={{ html: false, images: false, links: false }}`：HTML 显示为文本，图片显示为 alt 文本，链接显示为文字。Host 不解析 markdown，避免出现第二个 markdown 解析器。
- **样式**：规格只携带 `variant`、`size` 与布局提示，颜色、字体、尺寸字面值被 schema 拒绝。

### D9. 与 #2462 Electron cutover 的顺序

- widget 子 issue 不等 cutover。cutover 受 #2458、#2461 S6、三端 Mixed release CI 与 #2479 四个条件约束，在此之前不产出桌面发布产物（#2462 正文「Cutover PR」）。CI 的桌面 job 只为本 runner 打包并做冒烟检查，不上传任何产物（`.github/workflows/ci.yml:2416-2420`；Windows 另用一次性证书签名，`:2456-2469`），Electron 上的临时显示不会到达用户。
- **#2554 要改 Electron 一处**：Electron `Row` 对 `item.kind` 的 switch 没有 default（`src/renderer/conversation/transcript.tsx:38-55`），直接引用 Host 联合类型（`:2`），根 tsconfig 为 `strict` 但没有 `noImplicitReturns`（`tsconfig.json:9`）。新增 `widget` kind 能编译通过，但会什么都不渲染，属于 #2552 禁止的静默丢弃。#2554 增加一个 `case 'widget'`，渲染显式的不支持文本（语义同 NSH 的 `upgrade_required` 卡片），cutover 时随 `src/renderer/**` 一起删除。
- **#2557 不需要 Electron stub**，但要迁移一处调用：删除 `k8.answer` 会使 Electron `QuestionCard`（`transcript.tsx:19`）失效，#2557 在同一 PR 内把它改为 `k8.act`。Electron 不显示 widget 控件，不会发出 widget 动作。
- 合并顺序为 2553、2559、2554、2557、2555、2556（#2559 由 O1 拆出，阻塞 #2554）。若 cutover 先落地，上述两处 Electron 改动随之取消。

## 3. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| 图表只用 `nsh/base/plot` 的 mark 或 `Canvas` 绘制；目录中不出现 `Image`、`data:` 或 SVG 来源；每个 widget 都有 Data 表 | 模型输出到不了 resvg 与 HTML 解析器；三端原生绘制且不新增能力；数值不依赖 hover | 线、面、柱、虚线、坐标轴与标注用 Plot 的 mark 与 `strokeDasharray`；Plot 不覆盖的小图用 `Canvas` `draw`；图标取 `ui/Icon` 的固定集合 |
| 规格类型与校验器只有一份：只有桌面应用消费时在 `examples/desktop-bot-app/src/widgets/`；TSX 只 `import type`；渲染代码不进入 `packages/*` | Host 边界只校验一次；QuickJS bundle 保持轻量（ADR-052 D3）；UI 与渲染留在 `packages/*` 之外（ADR-052 §4），共享的 schema 只有一个来源 | 渲染器按 `component` 分派，遇到未实现的组件或更高的 `specVersion` 显示 `upgrade_required` 卡片；出现第二个消费者时，把规格与校验器原样迁到 `@byok-sdk/protocol` 的子路径（ADR-056 D2），应用直接引用该子路径，不留副本 |
| 规格只携带语义：`variant`、`size`、布局提示、`{label, url}` 链接；模型定义的 `form` 只含 `select`、`toggle` 这类预设选项字段；没有颜色、字体、样式、图片、HTML、表达式、自由输入、掩码或秘密字段 | I1：模型生成的 widget 收集不到凭据；外链只经 `links.ts`；外观由 `ui` 层 token 决定（ADR-052 D6） | 需要强调就用 `variant`；需要用户选择就给预设选项；确需自由输入时，由 Host 拥有的非秘密表单定义提供，模型按 id 引用；凭据只走 Keys 流程；需要链接就给 `{label, url}`，渲染前用 `parseAllowedExternalUrl` 判定，被拒的显示为纯文本；`text` 用 markdown 子集，渲染时 `html`、`images`、`links` 均为 `false` |
| finance 数值只来自同一 task 中嵌入式 Host 经同进程 daemon 有界索引读取的根 agent、`exposure: 'direct'` Host MCP 数据工具结果且须显式 `isError === false`（`tasks.activity` 仅用于展示）；finance props 不含数值；Host 不按 adapter 解码；索引溢出或不可用、存在无法排除相等的同 `{server, tool}` 候选 `tool_use`、载荷省略（含已带 `spill`）、信封非规范或 `isError` 为 `true`/缺省时拒绝；不宣称并行兄弟调用因果边界 | 每个数字可追溯到一次明确成功（`isError === false`）的数据工具输出；观测源与投影各自单一权威；数据不出本进程且不污染密封任务；校验时已记录条目内无法证明唯一或结果未确立成功时 fail closed，不静默清除、不猜测 | 嵌入式 Host 经 `Daemon` 进程内同步读/等待方法解析；数据工具设为 `direct` 暴露、由根 agent 调用，返回规范 `CallToolResult`，遵守 D5 规则 3 的载荷保留上限与 D6 的 widget 条目上限（D7.6）。`pointer` 在载荷保留之后选取子对象。模型以 `{server, tool, input}` 引用，遇重复调用按 D5 选择编号，遇索引溢出、重启或没有可选结果在下一 Turn 的新 task 重试；`search` 暴露、缺 `mcp` 身份的引擎与成功时固定省略 `isError` 的引擎不靠重试恢复（须改 `direct` 或补 adapter 规范投影/显式成功标志）；远程 SaaS Host 须另立协议 ADR |
| widget 条目的唯一权威是 Host 的 widget 记录；工具结果不另存表；UI 草稿只在 `store.ts`，按 widgetId 存放 | 单一事实来源；List 回收单元格时草稿不丢失 | 需要旧 snapshot 时读 widget 记录；需要表单状态时读 store 中按 widgetId 存放的草稿 |
| 每个组件在所有状态下总高度相同：提示行在每种状态都占位，`loading` 与 `ready` 的主体等高；锚点基数在第一个 rev 写入时确定 | 视口内的状态切换与 rev 替换不移动阅读位置（NSH List 只补偿视口上方的行）；没有 input 条目的 Turn 也有稳定位置 | 状态差异放在固定高度的提示行与主体内部，不改变卡片高度；验收在真 NSH List 中比较切换前后卡片与下一行的 Y 坐标 |
| spec v1 的封闭词表（D7）：`MetricKind` 封闭且必填，指标 id 由快照声明。finance 快照必带 `asOf`，固定成员对象不接受多余的键。报告期与报表类型随报表快照提供，finance props 没有 `asOf`，`metric_compare` props 没有 `period`、`against`。tabs 子块不含 `choice`、`form`、`confirm_action` | 指标只按其显式 kind 格式化，缺失或未知的 kind 被拒绝，始终不从 id 推断。数字的日期和报表期间只来自数据工具。快照原样复制，只含声明的成员。每个 widget 只有一个操作面，草稿按 widgetId 存放（D2） | 数据工具新增指标时直接返回唯一的 id、label 和合法的 kind，并填齐对应的值映射。数据工具在快照中返回 `asOf` 和组件需要的报表类型及期间，模型按 id 选指标。数据工具直接返回快照形状，或用 `pointer` 指向形状正确的子对象。需要交互时把操作放进单独的 widget |
| 交互只经 `k8.act`，带 UI 生成并复用的 actionKey；`k8.answer` 删除并把 `bridgeVersion` 升一版；同一 `(widgetId, action)` 只接受一次，由 Host 在同一事务中绑定；不可逆动作先在 UI 确认；审批仍走 `activity.*` | 一条交互路径，重试幂等；新旧 shell 与 Host 互相拒绝；审批保留独立的安全路径 | 回答 question 用 `k8.act`（`itemKey: q<id>`、`action: 'answer'`）；widget 动作用 `k8.act`（`itemKey: w<id>`），不可逆的先弹 `alertdialog`；Turn 进行中提交的动作排队成为下一个 Turn |
| `render_widget` 只经 `DaemonConfig.hostReservedToolsets` 登记为 task-scoped host toolset，不写逐 adapter 代码，不为不支持 `mcpToolsets` 的引擎回退；每次调用与重试都用新断言，经 #2559 的单一验证入口核对冻结的 offer | 一种工具声明机制；每次调用都绑定到仍被授权的 task；cancel 或 End 之后不再接纳调用 | 新引擎声明 `mcpToolsets` 即可获得该工具；audience 固定为 `byok-desktop-widgets`；task 绑定经 [#2559](https://github.com/Ancienttwo/byok-sdk/issues/2559) 的 `host-mcp-task-context` 通道落地 |

## 4. 不在本 ADR 内

- Sankey。NSH `2964346` 的 `nsh/base/plot` 已有 `Sankey` mark（`nsh:website/elements/plot.md:861-880`），可用向量原语画出，满足 #2552 设定的前提；但 base 与 finance 两套目录都没有用到它的组件，v1 不纳入。将来增加只需在目录中新增组件并扩展 schema，不涉及新能力。
- #2462 的打包与 Electron cutover 本身。
- 新增 D2 能力。
- 对话回复 `MarkdownView` 的默认 `html`、`images` 选项。它早于本 ADR 存在（`nsh-app/src/ui/MarkdownView.tsx:24-39`），回复中可以出现 `data:` 图片，ADR-052 D2 已承接该解析面。是否同样关闭，由 NSH UI 层另行决定（调研 §7）。
- 多块研报（引用本 ADR widget 的布局、叙述与单块重试）：见 [ADR-056](./ADR-0056-desktop-dynamic-reports.md)。

## 5. Owner 问题与裁定

O1–O4 已由 Owner 于 2026-11-27 裁定（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2553#issuecomment-7219557886)）。

- **O1（认证路径，已裁定：路径 A）**：`@byok-sdk/server` 增加显式开关，声明 `host-mcp-task-context`，并用 cloud 现有的验证器验证 task 断言；widget toolset 子进程经 loopback 向 Host 证明自己的 task。该切片是独立的 High 级子 issue [#2559](https://github.com/Ancienttwo/byok-sdk/issues/2559)，阻塞 #2554。
- **O2（已裁定：接受）**：snapshotRef 为 `{ server, tool, input, pointer?, snapshotId? }`，取代 mock 的 `{ turnId, toolCallId }`。
- **O3（已裁定：接受）**：v1 只在发起调用的 task 内解析 snapshotRef。
- **O4（已裁定）**：下游 finance 数据工具返回 snapshot 形状的 JSON，载荷按 D5 规则 3 保留，Host 原样复制通过校验的快照。
- **O5（已裁定）**：模型用 `replaces: <widgetId>` 原位更新（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2553#issuecomment-7259410190)）。
  - Host 检查目标 widget 存在、属于同一 Bot、未被 clear 折叠、组件不变且 `rev` 未达上限，通过后以同一 id 写入 `rev + 1`。目标不存在、属于其他 Bot 或已被 clear 折叠时报 `WIDGET_NOT_FOUND`（D6）。
  - 参数与工具结果见 D7.1，跨 rev 交互见 D7.5，配额与替换规则见 D7.6–D7.7，fixture 见 D7.8。
- **D7（已裁定）**：spec v1 初版依据 Owner 的 artifact 导出，在 [#2613](https://github.com/Ancienttwo/byok-sdk/pull/2613) 落地，见 D7。
- **Finance 快照（已裁定，2026-12-01）**：Owner 在 [#2554 的决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2554#issuecomment-7311327435) 确认 D7.4 的快照形状，取代 Q9 原裁定。`specVersion` 保持 1。#2554 S2a（[#2638](https://github.com/Ancienttwo/byok-sdk/pull/2638)）先合并，只启用 base 目录，因此 S2b 启用 finance 前无需迁移。决议要求本 ADR 修订（[#2648](https://github.com/Ancienttwo/byok-sdk/pull/2648)）另经 Owner 授权后合并，S2b 随后推进。S2b 按本修订更新 schema 与 fixture，Host 沿用 D5 与 O4 校验并原样复制快照。S2b 合并前可直接回退本 ADR 修订；S2b 合并后须先回退 S2b。
- **OQ1（D5 观测源，已裁定：进程内观测索引，2026-11-30）**：在 [#2554](https://github.com/Ancienttwo/byok-sdk/issues/2554) 裁定以同进程 daemon 有界 per-task MCP 观测索引为 `snapshotRef` 唯一来源，`server.tasks.activity` 仅用于展示，取代 `8362a3928` 版 D5 原「记录位置」（`server.tasks.activity`）规则（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2554#issuecomment-7276962355)）。仅适用于嵌入式 Host；溢出或重启使索引不完整/不可用，报 `SNAPSHOT_REF_UNAVAILABLE`；接受「仅覆盖已被索引记录的事件、不证明并行兄弟调用边界」的限制，取代 `#2558` R2 进度边界。SDK 侧拆为 [#2626](https://github.com/Ancienttwo/byok-sdk/issues/2626)（`packages/**`），与本修订共同阻塞 `#2554` S2b。

## 修订（2026-12-04，[#2704](https://github.com/Ancienttwo/byok-sdk/issues/2704) 规格归属规则）

依据：Owner 2026-12-04 对 D13 与 L1 归属的决定（[D13 决议](https://github.com/Ancienttwo/byok-sdk/issues/2704#issuecomment-7399706040)、[D8 决议](https://github.com/Ancienttwo/byok-sdk/issues/2704#issuecomment-7399718666)）与 [ADR-056](./ADR-0056-desktop-dynamic-reports.md) D2。

- D3、§3 第二行：原文否决 `packages/widget-spec` 的理由是「达不到『第二个独立发布的消费者』这一建包条件」，并写「出现第二个独立发布的消费者时，以新 ADR 迁移归属」。改为一条不变量：UI 与渲染代码不进 `packages/*`；不含 UI 的 schema 或校验器，有不止一个消费者时放进 `@byok-sdk/protocol` 的子路径，不新建包。widget 规格目前只有桌面应用一个消费者，仍留在 `examples/desktop-bot-app/src/widgets/`；其余条款不变。
- §4：新增指向 ADR-056 的一行。

## 修订（2026-12-04，[#2704](https://github.com/Ancienttwo/byok-sdk/issues/2704) 失败码格式与缺失值）

依据：Owner 2026-12-04 对 ADR-056 §5 O2–O11 的决定（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2704#issuecomment-7400089625)）中的 O7 与 O10。

- D6（O10）：失败码只有一种格式，即 L1 的块失败格式 `/^[A-Z][A-Z0-9_]{2,63}$/`。D6 表中的十个码改为大写（`widget_invalid` → `WIDGET_INVALID`，`snapshot_ref_unavailable` → `SNAPSHOT_REF_UNAVAILABLE`，其余同理），本 ADR 各节对这些码的引用一并改为大写。写入研报块尝试时不做大小写映射。代码（`src/widgets/types.ts` 的 `WidgetErrorCode` 及其全部用处与 fixture）已在 ADR-056 的 Host 切片中一次改完。
- D7.2、D7.3、D7.4（O7）：缺失值显示为空，读屏读作「无数值」，取代原来的 `—`。widget 卡片与研报一致。渲染与测试（`nsh-app/src/features/conversation/widgets/data.ts:34`、`nsh-app/src/features/conversation/finance/format.ts:25`、`nsh-app/src/features/conversation/finance/data.ts:17` 及其测试）在 ADR-056 的 nsh-app 切片中修改。

## 修订（2026-12-06，[#2798](https://github.com/Ancienttwo/byok-sdk/issues/2798) 两个 finance 组件）

- D7.4：finance 目录从 11 个增加到 13 个，新增 `kpi_strip` 与 `valuation_sensitivity`。快照、校验规则与上限见上方 D7.4 的类型与表，取舍见 ADR-056 D15。两者的 props 都是 `FinanceCommon`；状态只有 `ready`（单元格为 null 不使条目 `degraded`，与 `metric_table` 相同）。

## 修订（2026-12-11，[#3071](https://github.com/aimpact-inc/byok-sdk/issues/3071) 合并 `ui-runtime` 至 `cloud`）

依据：Owner 2026-12-11 决定（[#3071](https://github.com/aimpact-inc/byok-sdk/issues/3071)，方案「并进 cloud，删包」）。

- D3：独立的 `@byok-sdk/ui-runtime` 包已删除，其无 UI 的时间线/审批折叠现归属 `@byok-sdk/cloud`。D3 归属规则本身不变：UI 与渲染代码不进 `packages/*`，多消费者共享的无 UI schema 进 `@byok-sdk/protocol` 子路径。
- D5、§3 第四行：`@byok-sdk/server` 面向展示的读接口改为返回折叠快照的 `tasks.timeline(taskId)` 与 `tasks.approvals(taskId)`（取代原 `tasks.activity` / `tasks.approvalTimeline`），仅用于展示、不作为 `snapshotRef` 来源的规则不变。
