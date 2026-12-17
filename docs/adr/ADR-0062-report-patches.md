---
schemaVersion: archcontext.adr/v1
title: 动态研报增量补丁（patch_report）：受限 RFC 6902 子集、复用 L1 单一校验器、统一 rev 乐观并发与物化存储
decidedAt: 2026-12-06
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
  - module.sdk.protocol
---

# ADR-062：动态研报增量补丁（`patch_report`）

> **修订 2026-12-14（0.54.0，[#3214](https://github.com/aimpact-inc/byok-sdk/pull/3214) / [#3216](https://github.com/aimpact-inc/byok-sdk/pull/3216)）**：`patch_report` 已切换为 `dynamic_report.v2` 的元素 ID 操作集（`update_element`、`set_children`、`add_element`、`remove_element`、`add_source`、`remove_source`），取代 D1 中「保持 `dynamic_report.v1` 不升 v2」及 D2 / §4 的 RFC 6902 JSON Pointer 补丁语法；统一 `rev`、乐观并发、全量重校验、配额、物化存储与已有绑定不可变性保留不变。

> **被 [ADR-068](./ADR-0068-gen-ui-a2ui.md) 部分取代**：补丁形状随 ADR-068 O1 重定；统一 `rev`、乐观并发、全量重校验、配额、物化存储与不可变的已有绑定保留为 Host 规则；共用引擎改由 gen-ui Host 入口提供（ADR-068 O3）。逐条处置见 ADR-068 §3。

> **来源与追踪**：[#2798](https://github.com/Ancienttwo/byok-sdk/issues/2798)（「Deferred by ADR-056 §4」第一项：`patch_report` 与通用 RFC 6902 补丁，对应 AiphaBee Phase 2），承接 [#2722](https://github.com/Ancienttwo/byok-sdk/issues/2722)、[#2704](https://github.com/Ancienttwo/byok-sdk/issues/2704) 与总 issue [#2694](https://github.com/Ancienttwo/byok-sdk/issues/2694)。背景证据见 [D13 调研记录](../researches/2026-12-04-d13-dynamic-reports-aiphabee.md) 与 [D13 真实模型检查](../researches/2026-12-04-d13-real-model-checks.md)（§12–§13 的 `dashboard-extension` 两轮扩展场景）。
> **承接**：[ADR-056](./ADR-0056-desktop-dynamic-reports.md)（L1 归属 `@byok-sdk/protocol/report-layout`、D3 `compose_report` 校验顺序、D4 块身份与单块重试、D5 存储与信封、D6 上限、D12 四个扩展点）、[ADR-053](./ADR-0053-chat-dynamic-widgets.md)（widget `replaces` 与 `rev`、D6 拒绝正文与 `WIDGET_LIMITS`、D8 安全边界）、[ADR-057](./ADR-0057-bot-threads.md)（线程归属与 D9 无迁移器原则），以及 [`docs/spec.md`](../spec.md#dynamic-report-layout-2704)「Dynamic report layout (#2704)」。
> **签核记录**：Owner 于 2026-12-06 批准 §6 全部建议（O1–O7 均按「建议」列裁定），按 D8 分片实施。本 ADR 中所有关于当前实现的陈述均以 `origin/main` 为基线并标出 `file:line`。

## 1. 背景与现状

ADR-056 交付了多块动态研报 v1（`dynamic_report.v1`），在 `main` 上的现状如下：

- **L1 仅支持创建与单块重试**：`packages/protocol/src/report-layout.ts:21` 定义 `REPORT_LAYOUT_SCHEMA_VERSION = "dynamic_report.v1"`；`reportPayload`（`packages/protocol/src/report-layout.ts:160-169`）明确规定「组成后 `spec` 不变，只追加 `attempts`」。`validateReportLayout`（`packages/protocol/src/report-layout.ts:243-341`）按固定顺序执行字节上限、zod schema、树结构、嵌套、块引用闭合、原始 HTML 与禁词、以及基于 `findUnsupportedReportNumber`（`packages/protocol/src/report-layout-numbers.ts:209-214`）的数字白名单检查。v1 唯一的写入后变更原语是 `canRetryReportBlock` 与 `retryReportBlock`（`packages/protocol/src/report-layout.ts:420-453`），仅允许对 `failed`/`unavailable` 块追加尝试（每块最多 4 次，`REPORT_LIMITS.maxAttemptsPerBlock`，`packages/protocol/src/report-layout.ts:27`），布局 `spec` 与其他块保持逐字节不变。
- **桌面 Host 只有 `render_widget` 与 `compose_report`**：`byok-desktop-widgets` MCP server（`examples/desktop-bot-app/src/host/widgets/protocol.ts:13-20,35-42`、`examples/desktop-bot-app/src/host/widgets/mcp-server.ts:40-66`）当前只暴露两个工具，且 `approveTools` 仅含 `[render_widget, compose_report]`。`compose_report` 每 Turn 至多 1 份（`WIDGET_LIMITS.reportsPerTurn = 1`，`examples/desktop-bot-app/src/widgets/limits.ts:12`；事务内计数见 `examples/desktop-bot-app/src/host/store/store.ts:749-752`），返回 `{ id }`（`r<n>`，`examples/desktop-bot-app/src/host/reports/service.ts:140`、`examples/desktop-bot-app/src/host/store/store.ts:762`），只接受本 Turn 已提交的宿主绑定 finance widget（`examples/desktop-bot-app/src/host/reports/defaults.ts:36-57`，跨 Turn 报 `block_ref_other_turn`）。
- **Host 存储与渲染管线**：桌面 Host store 当前为 `SCHEMA_VERSION = 11`（`examples/desktop-bot-app/src/host/store/store.ts:27`），`reports` 表存 `(id, bot_id, thread_id, turn_id, anchor, rev, payload, subjects, items)`（`examples/desktop-bot-app/src/host/store/store.ts:63-67`）；`updateReport`（`examples/desktop-bot-app/src/host/store/store.ts:783-796`）目前仅更新 `rev`、`payload`、`items`，不更新 `subjects`。信封不入库，每次 `board.view` / `bot.library` 通过 `#placeReports` 调用 `buildReportEnvelope` 现算（`examples/desktop-bot-app/src/host/conversation/service.ts:486-497`），因此写入前必须由 `reportEnvelopeFits`（`packages/protocol/src/report-layout.ts:509-511`）同步确认不超过 2 KiB。`nsh-app` 已按 `(botId, itemKey, rev)` 缓存 `thread.report`（`examples/desktop-bot-app/nsh-app/src/store.ts:895-924`），`rev` 递增即自动重读。

**为什么要做 `patch_report`**：

1. **多轮迭代与看板扩展**：在 D13 真实模型检查的 `dashboard-extension` 场景中（`docs/researches/2026-12-04-d13-real-model-checks.md` §12.1、§13.1），Turn 1 生成 2–3 块研报，Turn 2 在同一会话内要求扩展为 5–6 块看板。v1 没有 `patch_report`，Turn 2 只能重新调用数据工具、`render_widget` 并 `compose_report` 一份全新的 `r2`——既浪费 `widgetsPerTurn = 8` 配额与 token，又把同一份研报拆成对话里的两张独立卡片。
2. **局部文字/布局修订与失败块恢复后的补写**：用户要求「精简第二节文字」「把两栏改成三栏」「删掉某个提示框」，或某块经 D4 单块重试由 `failed` 变为 `ready` 后需要补写引用该块的解读文字时，没有原位更新机制。
3. **AiphaBee Phase 2 对齐**：AiphaBee 的执行计划将通用 `patch_report`（RFC 6902）列为 Phase 2（`docs/researches/2026-12-04-d13-dynamic-reports-aiphabee.md:39`），且按 ADR-056 D2，L1 由 `byok-sdk` 唯一发布，AiphaBee 云端 Worker（`/ask`、`BotConversationDO`）与基于公版定制的桌面端共同消费 `@byok-sdk/protocol/report-layout`。

本 ADR 按「第一性原理、单一权威、不引入并行机制或兼容分叉」原则，定义 L1 补丁契约与桌面 Host 接入方案。

## 2. 决定

### D1. 范围、单一权威与 `dynamic_report.v1` 兼容边界

- **L1 是唯一补丁权威**：补丁 schema、封闭路径文法、纯函数应用器、校验入口、错误码、上限与黄金夹具全部放进现有的 `@byok-sdk/protocol/report-layout`（测试夹具进 `@byok-sdk/protocol/report-layout/testing`），不新建包，不在 `examples/` 复制逻辑，保持 `nodeBuiltins: false`、`thirdParty: ["zod"]`（`api-surface/entries.json:2870-2884`），确保 Cloudflare Workers 与桌面 Host 跑完全相同的纯逻辑。
- **保持 `dynamic_report.v1` 载荷与信封不变**：补丁产出的是一个新的、已过全量校验的 `ReportLayoutSpec`，组装成标准 `ReportPayload`（`packages/protocol/src/report-layout.ts:161-169`）。`reportLayoutSpec`、`reportPayload`、`reportEnvelope` 三个持久化/传输 schema **不做破坏性变更**，不升 `dynamic_report.v2`（仅修订 `packages/protocol/src/report-layout.ts:160` 关于 `spec` 永不变的注释）。`buildReportEnvelope`、`thread.report`、`board.view` 与 `nsh-app` 渲染层（`examples/desktop-bot-app/nsh-app/src/features/conversation/reports/model.ts:106-146`）无需任何格式兼容分支即可渲染补丁后的研报。
- **扩展现有工具集，不另起通道**：`patch_report` 加入现有 `byok-desktop-widgets` MCP server（与 `render_widget`、`compose_report` 共用 `WIDGET_TOOLSET_AUDIENCE`、单次任务断言验证和同步提交步，`examples/desktop-bot-app/src/host/widgets/protocol.ts:11-42`、`examples/desktop-bot-app/src/host/widgets/service.ts:112-130`），在 `approveTools` 中加入 `patch_report`，新增路由 `/desktop/widgets/report-patch`。

### D2. 允许的操作集（RFC 6902 封闭子集）与封闭路径文法

#### 1. 补丁目标文档

补丁的 JSON 根**只能是 `ReportPayload.spec`**（即 `ReportLayoutSpec`：`{ schemaVersion, root, elements, blocks }`），**永远不是 `ReportPayload` 本身**。模型不可触碰任何 Host 权威字段（`reportId`、`rev`、`payload.blocks[].attempts[]`、`snapshot`、`asOf`、`staleDatasets`）。

一次 `patch_report` 的 L1 输入形状为封闭对象（`.strict()`）：

```ts
{
  reportId: string,   // 1..160 字符，对 L1 不透明（桌面为 r<n>，云端为自有 id）
  baseRev: number,    // 整数 >= 1，调用方看到的基准 rev（见 D4）
  ops: ReportPatchOp[] // 1..REPORT_LIMITS.maxOpsPerPatch 项，按 RFC 6902 §3 顺序执行
}
```

#### 2. 操作集：`add` / `remove` / `replace`（排除 `move` / `copy` / `test`）

| RFC 6902 操作 | 是否允许 | 理由 |
|---|---|---|
| `add` | **允许** | 追加新元素（`/elements/-`）、追加新块声明（`/blocks/-`）、向 `children`/`citations` 插入或追加 id、补设可选属性 `subtitle`/`description`，设置 `visibleWhen` |
| `remove` | **允许** | 删除非根元素（`/elements/<idx>`）、删除块声明（`/blocks/<idx>`）、移除 `children`/`citations` 某项、清除可选属性 `subtitle`/`description` 与 `visibleWhen` |
| `replace` | **允许** | 更新已有元素的 `props`（整体或单字段）与容器的 `children`（整体或单项），包括重排与跨容器换父节点，也可更新已有的 `visibleWhen` |
| `move` | **排除** | `dynamic_report.v1` 的展示顺序由父容器 `children[]` 决定，不由扁平数组 `elements[]` 的下标决定（`packages/protocol/src/report-layout.ts:89,119`）。对 `elements[]`/`blocks[]` 做 `move` 对布局毫无语义且会令后续下标错位；对 `children[]` 重排或跨容器移动已可用 `replace`（或 `remove` + `add`）明确表达，引入 `from` 指针与 RFC 6902 §4.4 前缀环校验零增益 |
| `copy` | **排除** | 复制元素会必然触发 `duplicate_id` 与 `orphan`（`packages/protocol/src/report-layout.ts:256,279`）；复制块会触发 `duplicate_block_id`（`packages/protocol/src/report-layout.ts:306`）与 `block_ref_duplicate`（`examples/desktop-bot-app/src/host/reports/service.ts:110`）；复制长 `markdown` 或数组会在进入后置体积检查前制造 JSON 膨胀放大风险（小型补丁放大出超大候选对象） |
| `test` | **排除** | 文档级并发控制已由必填 `baseRev` 在 SQLite 事务内原子强制（D4），不需要第二套字段级前置条件机制；`test` 需要 RFC 6902 §4.6 的通用 JSON 深度相等实现，增大 L1 包体积（当前预算 `23334` 字节，`api-surface/entries.json:2874`），且模型对长 `markdown` 写 `test` 极易因空格/标点引发无意义冲突并挤占补丁字节配额 |

`op` 在 zod schema 中直接定义为 `z.discriminatedUnion("op", [addOp, removeOp, replaceOp])`，因此 provider 看到的 `inputSchema` 不包含 `move`/`copy`/`test`，传入其他 `op` 在 schema 阶段即返回 `expected: '"add" | "remove" | "replace"'`。

#### 3. 封闭路径文法（块级与字段级边界）

记 `<idx>` 为规范非负整数下标 `/^(?:0|[1-9][0-9]*)$/`（拒绝前导零、负号与非数字），`<arrIdx>` 为 `<idx>` 或追加记号 `-`（RFC 6901 §4）。所有路径必须是合法 RFC 6901 JSON Pointer 且严格命中下表之一；**不在表内的任何路径一律先验拒绝**（`REPORT_PATCH_INVALID`，`rule: "path_forbidden"`）：

| 粒度 | 允许的路径模式 | 允许的 `op` | 约束与语义 |
|---|---|---|---|
| 元素增删（结构级） | `/elements/-` | `add` | 仅允许末尾追加完整 `ReportLayoutElement`（且不得为 `report_root`），禁止向 `/elements/<idx>` 中间插入，防止同补丁内既有元素下标漂移 |
| 元素增删（结构级） | `/elements/<idx>` | `remove` | 删除已有元素；禁止删除 `report_root`（`rule: "root_remove_forbidden"`） |
| 容器子节点列表（结构级） | `/elements/<idx>/children` | `replace` | 整体替换容器的 `children: reportElementId[]`（重排、增删子节点一步完成）；非容器元素报 `path_not_found` |
| 容器子节点单项（结构级） | `/elements/<idx>/children/<arrIdx>` | `add` | 按 RFC 6902 §4.1 插入（`0 <= idx <= len`）或追加（`-`）一个 `reportElementId` |
| 容器子节点单项（结构级） | `/elements/<idx>/children/<idx>` | `remove`, `replace` | 删除或替换 `children` 中已有的一项（`0 <= idx < len`） |
| 元素属性整体（元素字段级） | `/elements/<idx>/props` | `replace` | 整体替换已有元素的 `props`（例如同时更新 `narrative` 的 `markdown` 与 `citations`），元素 `id` 与 `type` 不可变 |
| 元素必填/可编辑属性（字段级） | `/elements/<idx>/props/<field>` | `replace` | `<field>` 取自 `dynamic_report.v1` 全部元素属性名的语法闭集（`title`/`subtitle`/`layout`/`heading`/`description`/`columns`/`defaultTabId`/`label`/`markdown`/`citations`/`tone`/`body`/`blockId`/`emphasis`）；按 RFC 6902 §4.3，目标键必须已存在 |
| 元素可选属性（字段级） | `/elements/<idx>/props/subtitle`、`/elements/<idx>/props/description` | `add`, `remove` | 分别对应 `report_root.props.subtitle` 与 `section.props.description`；`add` 按 RFC 6902 §4.1 设置或覆盖，`remove` 要求目标键已存在；若误加到其他元素类型上，由步骤 5 的 `validateReportLayout`（单一 zod schema）报 `schema` `unknown`，不在路径解析器内复制第二份元素类型→属性映射表 |
| 元素可见条件（元素字段级） | `/elements/<idx>/visibleWhen` | `add`, `replace`, `remove` | 整体设置、替换或清除现有元素的顶层 `{ filter, in }`。 `add` 创建或覆盖，`replace` 与 `remove` 要求该键已存在。对 `report_root`、`tab_panel` 或 `filter_bar` 设置此键时，由 `validateReportLayout` 报 `schema` 的 `unknown` 问题。 |
| 引用列表单项（字段级） | `/elements/<idx>/props/citations/<arrIdx>` | `add` | 向 `narrative`/`callout` 的 `citations` 插入或追加一个 `reportBlockId` |
| 引用列表单项（字段级） | `/elements/<idx>/props/citations/<idx>` | `remove`, `replace` | 删除或替换 `citations` 中已有的一项 |
| 块声明增删（块级） | `/blocks/-` | `add` | 仅允许末尾追加一条新 `ReportBlockSpec`（`{ blockId, kind, binding }`），且 `blockId` 不得与 `baseSpec.blocks` 中任何已有（含同补丁刚删除的）`blockId` 重复（`rule: "block_id_reused"`） |
| 块声明增删（块级） | `/blocks/<idx>` | `remove` | 整体删除一条已有块声明；必须在同补丁内同步拆除其 `data_block` 挂载与所有引用，否则后置 `validateReportLayout` 报 `unknown_block` |

**明确禁止的路径及保护的不变量**：

- `""`、`/elements`、`/blocks`：防止用 `patch_report` 伪装成整份研报覆盖写（绕过 `reportsPerTurn = 1` 且破坏既有块 `attempts[]` 溯源）。
- `/schemaVersion`、`/root`：版本与根节点标识不可变。
- `/elements/<idx>` 的 `add`/`replace`，以及 `/elements/<idx>/id`、`/elements/<idx>/type`：禁止中间插入导致下标漂移；禁止在同一个 `element.id` 下偷换组件类型（换类型须显式 `add /elements/-` + 改父 `children` + `remove` 旧元素）。
- `/blocks/<idx>` 的 `add`/`replace`，以及 `/blocks/<idx>/blockId`、`/blocks/<idx>/kind`、`/blocks/<idx>/binding`（含 `binding` 内部任意子路径）：**块声明一经创建不可原地修改**，保护 ADR-056 D4 不变量——每个 `blockId` 始终只对应一条原始 `kind` + `binding` 及其 `attempts[]` 历史；替换数据源必须用新 `blockId` 做 `add /blocks/-` + 改 `data_block.props.blockId` + `remove` 旧块。
- `/elements/<idx>/visibleWhen` 的任意子路径（例如 `/visibleWhen/in/0`）：筛选 id 与选项值作为一个对象更新。
- 原型链敏感段（`__proto__`、`constructor`、`prototype`）与畸形 RFC 6901 转义（`~` 后不是 `0` 或 `1`）：封闭文法直接拒绝。

**为什么一次补丁必须允许多条原子操作（而非单条 op）**：`validateReportLayout` 强制树无孤儿（`orphan`，`packages/protocol/src/report-layout.ts:279`）且所有块均已挂载（`block_not_mounted`，`packages/protocol/src/report-layout.ts:319`）。新增一个数据块至少需要 3 条原子操作（`add /blocks/-` + `add /elements/-` + `add /elements/<p>/children/-`），删除一个数据块至少需要 3 条原子操作（摘除父 `children` + 删 `data_block` + 删 `blocks/<idx>`）。任何单条 op 都会停在非法中间态，因此「单份研报、1..N 条 op、整批原子提交或回滚」是最小可行单位。

**下标顺序说明**：`ops[]` 严格遵守 RFC 6902 §3 顺序执行。`add` 仅允许末尾追加 `/-` 不会改变既有下标；同一补丁包含多条 `remove` 时，调用方（及 `patch_report` 工具描述）应将 `replace`/`add` 排在 `remove` 之前，并按从大到小的下标删除，避免误伤后续 op 下标。 `/elements/<idx>/visibleWhen` 的三种操作只修改对象键，应在删除任何 `/elements/<j>` 数组项之前执行，因为删除数组项会前移其后的下标。

#### 4. L1 新增错误码与规则闭集

扩展 `packages/protocol/src/report-layout.ts:34-40` 的 `REPORT_ERROR_CODES`（向后加性）：

- **`REPORT_PATCH_INVALID`**：补丁请求本身非法或无法干净应用到 `baseSpec`。
  - 规则闭集 `REPORT_PATCH_RULES`：
    1. `patch_bytes`：补丁参数序列化 UTF-8 字节数超过 `REPORT_LIMITS.maxPatchBytes`（不做 schema 解析即拒，同 `spec_bytes`）；
    2. `schema`：不满足 `reportPatchInput` zod schema，沿用现有 `schemaIssues`（`packages/protocol/src/report-layout.ts:584-592`）返回完整 `issues[]`；
    3. `path_forbidden`：`ops[i].path` 不在封闭路径文法内，或该路径不允许此 `op`；
    4. `root_remove_forbidden`：试图删除 `report_root` 元素；
    5. `path_not_found`：父节点不存在、不是容器/数组，或 `replace`/`remove` 目标键不存在；
    6. `index_out_of_bounds`：数组下标越界（`add` 要求 `0 <= idx <= len`，`remove`/`replace` 要求 `0 <= idx < len`）；
    7. `block_id_reused`：`add /blocks/-` 使用了 `baseSpec.blocks` 中已存在（包括本补丁前序 op 刚删除）的 `blockId`。
  - 非 `schema` 规则返回 `{ code: "REPORT_PATCH_INVALID", opIndex: number, rule }`，Host 映射为 `ToolFailure` 时 `pointer` 为 `/ops/<opIndex>/path`（`patch_bytes` 为 `""`）。
- **`REPORT_REV_CONFLICT`**：`baseRev !== currentRev`（详见 D4 与 O7），返回 `{ code: "REPORT_REV_CONFLICT", expectedRev: baseRev, currentRev }`。
- **Host 侧状态码**（不进 L1 `REPORT_ERROR_CODES`，与 `REPORT_TURN_LIMIT`、`WIDGET_TASK_INACTIVE` 并列，`examples/desktop-bot-app/src/widgets/types.ts:64-67`）：
  - `REPORT_NOT_FOUND`：本 Bot 无此 `reportId`、研报属于另一线程，或研报已被线程的 `clear` 折叠（与 `WIDGET_NOT_FOUND` 对齐，`examples/desktop-bot-app/src/host/store/store.ts:696-699`，不泄露跨 Bot/跨线程存在性）；
  - `REPORT_TURN_LIMIT`：沿用现有码，新增两个 `reason`：`report-patches-per-turn`（本 Turn 补丁达上限）与 `revs-per-report`（该研报总 `rev` 达上限，平行于 `revs-per-widget`，`examples/desktop-bot-app/src/host/store/store.ts:704-706`）。

### D3. 校验流水线：全有或全无、复用单一校验器

**核心不变量：严禁为补丁另写第二套布局校验器或第二套数字白名单检查。** 补丁应用后的候选 `spec` 必须完整通过与 `compose_report` 完全相同的 `validateReportLayout`（`packages/protocol/src/report-layout.ts:243-341`）、`findUnsupportedReportNumber`（`packages/protocol/src/report-layout-numbers.ts:209-214`）与 `reportEnvelopeFits`（`packages/protocol/src/report-layout.ts:509-511`）。

一次 `patch_report` 调用的完整执行顺序（与 `compose_report` 在 `examples/desktop-bot-app/src/host/widgets/service.ts:123-130` 与 `examples/desktop-bot-app/src/host/reports/service.ts:132-187` 保持一致）：

1. **断言与任务活跃检查（唯一 `await`）**：验证单次任务断言并 `await server.tasks.attempt(taskId)`；取消或非 `claimed`/`running` 即报 `WIDGET_TASK_INACTIVE`。此后直至事务提交全部**同步执行、无 `await`**。
2. **补丁输入预检（L1 纯函数 `parseReportPatch`）**：检查 `utf8Bytes(JSON.stringify(args ?? null)) <= REPORT_LIMITS.maxPatchBytes`（`patch_bytes`），再以 `reportPatchInput.safeParse` 校验顶层结构与封闭 `op` 枚举（`schema`），再校验每条 `ops[i]` 的 `(op, path)` 命中封闭路径文法（`path_forbidden`）。失败即返回，不碰数据库。
3. **进入 `BEGIN IMMEDIATE` 事务（`HostStore`）**：
   1. 复查 `caller.activeTurn()`（失败报 `WIDGET_TASK_INACTIVE`）。
   2. 查找 `(botId, threadId, reportId)` 且未折叠（`record.anchor >= clearSeq(turn.threadId)`）；不满足即报 `REPORT_NOT_FOUND`。
   3. 校验每研报上限 `record.rev < WIDGET_LIMITS.revsPerReport` 与每 Turn 配额 `turnPatches < WIDGET_LIMITS.reportPatchesPerTurn`（超限报 `REPORT_TURN_LIMIT`，避免已达配额的 Turn 仍去拉取最新 `rev` 做无效重试）。
   4. 校验 `baseRev === record.rev`（不相等报 `REPORT_REV_CONFLICT { currentRev }`，不消耗配额）。
4. **深拷贝与顺序应用（L1 纯函数 `applyReportSpecPatch(baseSpec, ops)`）**：
   - 在 `structuredClone(record.payload.spec)` 上顺序执行 `ops[0..k-1]`，绝不原地修改 `record.payload`。
   - 中间步骤允许临时孤儿或未挂载块，也不在应用器内重复校验 `value` 的元素/块 schema；仅检查结构应用错误（`root_remove_forbidden`、`path_not_found`、`index_out_of_bounds`、`block_id_reused`），非法 `value` 形状统一留给步骤 5 的 `validateReportLayout` 输出完整字段级 `issues`。任一步失败即中止整批补丁（RFC 6902 §5），事务不写任何字节。
5. **全量布局、块引用与数字白名单校验（复用 `validateReportLayout`）**：
   - 直接对候选 `candidateSpec` 调用现有的 `validateReportLayout(candidateSpec, hooks)`，沿用 `composeReport`（`examples/desktop-bot-app/src/host/reports/service.ts:144-166`）的同一挂钩与报错优先级：
     1. L1 依次检查 `spec_bytes`、`schema`（列出全部拒绝字段）、树结构、嵌套、筛选与可见容器非空、块引用闭合、`raw_html`、`forbidden_term`（复用 `ReportForbiddenTerms` 扩展点）。任一失败报 `REPORT_SPEC_INVALID`。
     2. 在进入数字步骤前解析 `candidateSpec.blocks`（保留块与新增块分流处理，但共用同一 `sources` 去重集合）：
        - **保留块**（`blockId` 原本就在 `record.payload.spec.blocks` 中）：**不重新调用 `registry.resolve`**（保护跨 Turn 固定快照不变量，即使原 `render_widget` 已在后续 Turn 被 `replaces`，保留块仍绑定原 `(widgetId, rev)` 快照与 `digest`）。从 `record.payload.blocks` 取其最新尝试 `currentReadyAttempt`（`packages/protocol/src/report-layout.ts:386-389`），就绪时从 `record.items` 按 `snapshot.ref` 取已固定副本组装 `ResolvedReportBlock`；未就绪时 `copy` 为 `undefined`，`evidence` 返回 `null`（与 `compose_report` 一致）。同时将其 `source`（见 D6 `sourceOf`）加入 `sources` 集合。
        - **新增块**（`blockId` 经本补丁 `add /blocks/-` 加入）：对当前补丁 Turn 的 `scope = { botId, turnId: turn.id }` 走与 `compose_report` 完全相同的 `registry.kindClass` 与 `registry.resolve`（`examples/desktop-bot-app/src/host/reports/service.ts:102-115`），依次检查全部 8 条 `BLOCK_REF_RULES`（`block_ref_unknown_kind` 至 `block_ref_duplicate`，其中 `block_ref_duplicate` 跨越保留块与新增块一并查重，防止同一 Turn 内既 `compose_report` 引用 `w1` 又通过 `patch_report` 追加绑定同一 `w1` 的第二个块）。
        - 任意新增块解析失败报 `REPORT_SPEC_INVALID`（`rule: block_ref_*`），优先于数字错误报告（与 ADR-056 D3 `examples/desktop-bot-app/src/host/reports/service.ts:161-166` 完全一致）。
        - 用 `extensions.evidence.subjects(allResolvedBlocks)` 对「保留块 + 新增块」重算完整的 `nextSubjects`。
     3. L1 对 `reportTexts(candidateSpec)`（`packages/protocol/src/report-layout.ts:350-378`）列出的**全部文字字段**（而非仅被 patch 修改的字段）运行 `findUnsupportedReportNumber`。
        - **为何必须检查全部文字**：若补丁删除了某块（导致 `nextSubjects` 缩小或某标题依赖的证据消失），或只改了某段 `narrative.props.citations` 却未改 `markdown`，原本合法的未改动文字可能瞬间变成无证据数字。全量复用 `validateReportLayout`（≤ 40 元素、≤ 16 KiB，耗时亚毫秒）从根源上杜绝增量校验漏检与规则漂移。
6. **载荷组装、体积与信封守门（L1 纯函数 `patchReportPayload` + `reportEnvelopeFits`）**：
   - `patchReportPayload(basePayload, currentRev, validatedSpec, newFirstAttempts)` 按 `candidateSpec.blocks` 顺序构造 `nextBlocks: ReportBlockRecord[]`：
     - 保留块：原样复制 `basePayload.blocks` 中对应 `ReportBlockRecord`（全部历史 `attempts[]` 逐字节不变）；
     - 新增块：经 `reportBlockAttempt.safeParse` 校验并写入 `{ blockId, attempts: [firstAttempt] }`（与 `composeReportPayload` `packages/protocol/src/report-layout.ts:402-405` 相同）；
     - 删除块：从 `nextBlocks` 移除。
   - 检查至少一个块为 `ready`（`!nextBlocks.some(r => reportBlockStatus(r) === "ready")` → `REPORT_NO_READY_BLOCK`，同 `packages/protocol/src/report-layout.ts:407`）。
   - 检查 `utf8Bytes(JSON.stringify(nextPayload)) <= REPORT_LIMITS.maxPayloadBytes`（64 KiB）→ 否则 `REPORT_PAYLOAD_LIMIT`（同 `packages/protocol/src/report-layout.ts:409,451`）。
   - Host 调用 `reportEnvelopeFits(nextPayload, nextSubjects)`（`packages/protocol/src/report-layout.ts:509-511`，≤ 2 KiB）→ 放不下即报 `REPORT_PAYLOAD_LIMIT`（因为补丁可能拉长 `title`、增加 `subjects` 或引入带 `staleDatasets` 的新块）。
7. **原子提交**：写入 `rev = record.rev + 1`、`payload = nextPayload`、`subjects = nextSubjects`、`items = nextItems`（保留块仍被引用之 `ready` 尝试副本 + 新增就绪块副本；已删除块的副本一并裁除），递增本 Turn 补丁计数，提交事务，触发 `changed()`（推送刷新 `board.view`），返回 `{ id: record.id, rev }`。任一步失败则什么都不写、不递增 `rev`、不扣配额。

### D4. 修订号（`rev`）、冲突规则与单块重试（ADR-056 D4）的交互

#### 1. 统一单调 `rev` 与过期基准拒绝

- **唯一修订号空间**：研报的 `rev`（`examples/desktop-bot-app/src/host/store/store.ts:64`）同时覆盖三种状态演进：`compose_report` 写入 `rev = 1`；每次被接受的 `thread.retryReportBlock`（ADR-056 D4，`examples/desktop-bot-app/src/host/store/store.ts:791`）使 `rev + 1`；每次被接受的 `patch_report` 使 `rev + 1`。不拆分 `specRev` 与 `attemptRev`，保持 `ReportItem.rev`（`examples/desktop-bot-app/src/host/conversation/view.ts:138`）与 `nsh-app` 按 `(botId, itemKey, rev)` 缓存 `thread.report`（`examples/desktop-bot-app/nsh-app/src/store.ts:895-924`）的单一真相。
- **必填 `baseRev` 与失败关闭**：每次 `patch_report` 必须显式携带 `baseRev`。Host 在 `BEGIN IMMEDIATE` 内比较 `baseRev === record.rev`：
  - 不相等（例如用户刚刚在 UI 触发了单块重试，或同一会话内先前已有一次补丁成功）→ 立即以 `REPORT_REV_CONFLICT` 拒绝，拒绝正文带上 `currentRev`（模型可见最新修订号），**不尝试自动合并（no three-way merge）**、不写任何数据、不扣本 Turn 补丁配额。
  - 模型收到 `REPORT_REV_CONFLICT` 后，读取最新状态（见 §6 O1）再基于 `currentRev` 重新发起补丁。
- **跨 Turn 寻址与线程边界**：与 `render_widget` 的 `replaces` 一致（`examples/desktop-bot-app/src/host/store/store.ts:694-699`、ADR-057），`patch_report` 可以修补**同一 Bot、同一线程内未折叠**的研报（包括本 Turn 刚组成的或先前 Turn 组成的研报）；跨 Bot、跨线程或已被 `clear` 折叠的研报一律报 `REPORT_NOT_FOUND`。
  - 注意与新块引用的关系：若 Turn 2 补丁 Turn 1 的研报 `r1` 并想刷新旧块 `b_1` 的数据，因为 `replaceWidget` 更新既有 widget 时不会改写 `widgets.turn_id`（`examples/desktop-bot-app/src/host/store/store.ts:709` 只更新 `item`），在默认注册表下（`examples/desktop-bot-app/src/host/reports/defaults.ts:44` 要求 `source.turnId === scope.turnId`），模型须在 Turn 2 新调一次 `render_widget` 得到本 Turn 的 `w<m>`，再以新 `blockId` 做 `add /blocks/-` + 改 `data_block.props.blockId` + `remove` 旧 `b_1`。这既保留了旧块快照不漂移，又保证了新增块必来自本 Turn 的 MCP 观测。
- **`compose_report` 返回值对称性**：当前 `compose_report` 只回 `{ id }`（`examples/desktop-bot-app/src/host/reports/service.ts:140`），而 `render_widget` 回 `{ id, rev }`（`examples/desktop-bot-app/src/widgets/types.ts:43-46`）。建议在实施本 ADR 时把 `compose_report` 与 `patch_report` 的成功返回值统一为 `{ id, rev }`（见 §6 O2）。

#### 2. 与单块重试及 `attempts[]`（ADR-056 D4）的完整交互矩阵

| 场景 | 行为与不变量 |
|---|---|
| **补丁只改文字/布局，不动块** | 全部块的 `ReportBlockRecord`（含 `[a1(failed), a2(ready)]` 等所有历史 `attempts[]`）逐字节保留；`attemptId` 序列与 `maxAttemptsPerBlock = 4` 不被重置；`digest` 重算，`rev + 1` |
| **单块重试的异步 `registry.rerun` 在途（`examples/desktop-bot-app/src/host/reports/service.ts:261`），期间 `patch_report` 抢先提交（保留了该块）** | `patch_report` 将 `rev` 从 `1 → 2`；随后 `rerun` 结束并进入 `outlet.update` 事务（`examples/desktop-bot-app/src/host/reports/service.ts:263`）读到 `latest`（`rev = 2`）。因该块的 `blockId`、`kind`、`binding` 与 `attempts[]` 在补丁下不可变，`retryReportBlock` 直接在 `rev = 2` 之上追加尝试并提交 `rev = 3`，补丁与重试均不丢失 |
| **单块重试的异步 `rerun` 在途，期间 `patch_report` 删除了该块** | `rerun` 结束进入 `outlet.update` 事务后，`retryReportBlock` 调用 `canRetryReportBlock`（`packages/protocol/src/report-layout.ts:420-422`）返回 `unknown_block`，事务回滚不写，`rev` 维持不变，bridge 按既有规则返 `invalid_params`（`examples/desktop-bot-app/src/host/reports/service.ts:203`） |
| **单块重试 `rerun` 在途，期间经多次补丁先删后重建了同名 `blockId` 且换了 `binding`** | D2 禁止同补丁复用 `blockId`（`block_id_reused`）；对跨补丁的极端并发窗口，`ReportService.#retry` 在 `outlet.update` 内调用 `retryReportBlock` 前须校验 `canonicalReportJson(latestBlock) === canonicalReportJson(startedBlock)`，不一致即按 `unknown_block` 拒绝，防止旧绑定的重试结果误挂到新绑定上 |
| **单块重试先提交（`rev: 1 → 2`），模型随后用 `baseRev: 1` 调 `patch_report`** | 触发 `REPORT_REV_CONFLICT { currentRev: 2 }`，防止模型基于过期块状态误删刚恢复就绪的块 |
| **单块重试将 `failed` 块变为 `ready` 后，模型后续调 `patch_report`** | 保留块取 `currentReadyAttempt` 与已存 `items` 副本，该块数字即刻进入 `hooks.evidence(blockId)`，后续补丁可直接补写引用该块的 `narrative`/`callout` 并通过白名单 |
| **块仍为 `failed`/`unavailable` 时，模型调 `patch_report`** | 允许删除该块（同步摘除 `data_block` 与 `citations`，且至少余 1 个 `ready` 块）；保留该块但试图在引用它的文字里写数字会被 `REPORT_NARRATIVE_UNSUPPORTED_NUMBER` 拒绝（`currentReadyAttempt` 为 `null`，无证据） |
| **补丁新增块（`add /blocks/-`）** | 默认注册表只接受本 Turn 成功的 finance `render_widget`，新块以 `[a1(ready)]` 入报；支持失败块入报的定制注册表允许新块以 `[a1(failed|unavailable)]` 入报（只要整份研报仍有至少 1 个 `ready` 块），之后可走常规 D4 单块重试 |
| **`rev` 上限变化（修订 ADR-056 D4 前提）** | ADR-056 D4 指出「每块至多 4 次尝试、至多 8 块，故 `rev` 自然有界（≤ 25），不另设上限」（`docs/adr/ADR-0056-desktop-dynamic-reports.md:115`）。允许跨 Turn `patch_report` 后 `rev` 不再自然有界，因此为 `patch_report` 引入 `WIDGET_LIMITS.revsPerReport = 100`（平行于 `revsPerWidget = 100`，`examples/desktop-bot-app/src/widgets/limits.ts:11`）；**仅约束 `patch_report`，绝不阻塞 D4 单块重试**（单块重试仍由 `maxAttemptsPerBlock = 4` 自限） |

### D5. 上限：复用 `REPORT_LIMITS` / `reportEnvelopeFits` 与 Host 配额

所有布局层上限继续统一收口在 L1 `REPORT_LIMITS`（`packages/protocol/src/report-layout.ts:23-31`），桌面 Host 自己的调用配额统一收口在 `WIDGET_LIMITS`（`examples/desktop-bot-app/src/widgets/limits.ts:7-13`）：

| 层级 | 常量 | 值 | 来源 / 变更 | 理由与最坏情况验算 |
|---|---|---|---|---|
| L1 | `REPORT_LIMITS.maxOpsPerPatch` | `16` | **新增** | 典型单次结构扩展（新建 `tabs` + 2 个 `tab_panel` + 2 个新块 + 2 段叙述 + 摘除旧节及其 2 子元素 + 删旧块）约 14 条 op；16 足够容纳复杂原子编辑，又远低于 `maxElements`（40），将单次应用复杂度锁在 O(16 × 40) 内 |
| L1 | `REPORT_LIMITS.maxPatchBytes` | `16 * 1024`（16 KiB） | **新增** | 与 `REPORT_LIMITS.maxSpecBytes`（`packages/protocol/src/report-layout.ts:28`）等宽：增量补丁不应超过整份 `spec` 上限；足以承载 2 段写满 2000 汉字的 `narrative.markdown`（约 12 KiB UTF-8）加结构 op，且严格小于 Host `WIDGET_LIMITS.argsBytes`（32 KiB，`examples/desktop-bot-app/src/widgets/limits.ts:8`） |
| L1 | `REPORT_LIMITS.maxSpecBytes` | `16 * 1024`（16 KiB） | **复用** | `validateReportLayout` 对补丁后 `candidateSpec` 直接复检（`packages/protocol/src/report-layout.ts:248`） |
| L1 | `REPORT_LIMITS.maxElements` / `maxDepth` / `maxBlocks` / `maxAttemptsPerBlock` | `40` / `4` / `8` / `4` | **复用** | 全部由 `validateReportLayout` 与保留块记录直接维持；`maxBlocks <= widgetsPerTurn`（`8 <= 8`，ADR-056 D6）不变量不变——单次补丁 Turn 内新渲染的块仍消耗本 Turn 的 `widgetsPerTurn = 8`，保留块不重复消耗 |
| L1 | `REPORT_LIMITS.maxPayloadBytes` | `64 * 1024`（64 KiB） | **复用** | `patchReportPayload` 对补丁后 `ReportPayload` 复检（同 `composeReportPayload` `:409`、`retryReportBlock` `:451`）；最坏情况 `spec` 16 KiB + 8 块 × 4 次尝试，超限以 `REPORT_PAYLOAD_LIMIT` 拒绝 |
| L1 | `REPORT_LIMITS.maxEnvelopeBytes` | — | **已删除**（[#2975](https://github.com/Ancienttwo/byok-sdk/issues/2975)） | 摘要信封改由 gen-ui 的 `summaryEnvelope` 生成，只含计数、rev、digest 与 `asOf`，补丁改标题或块都不会让它变长，所以不再检查信封大小；标题与标的代码由 Host 从 `spec` 与绑定快照读出，放在视图条目上 |
| Host | `WIDGET_LIMITS.reportPatchesPerTurn` | `4` | **新增** | 允许单 Turn 内做少量分步迭代，同时防止失控模型在单个 Turn 刷爆修订号；被拒绝的调用不扣配额，超限报 `REPORT_TURN_LIMIT`（`reason: "report-patches-per-turn"`）。与 `reportsPerTurn = 1` 独立计数 |
| Host | `WIDGET_LIMITS.revsPerReport` | `100` | **新增** | 平行于 `WIDGET_LIMITS.revsPerWidget = 100`（`examples/desktop-bot-app/src/widgets/limits.ts:11`），约束 `patch_report` 写入上限，超限报 `REPORT_TURN_LIMIT`（`reason: "revs-per-report"`）；不约束 D4 单块重试 |
| Host | `WIDGET_LIMITS.itemBytes` / `issues` | `64 KiB` / `20` | **复用** | 固定副本仍受单条目 64 KiB 与总块数 8 约束（≤ 8 × 64 KiB，删块即裁除副本）；`schema` 拒绝最多回 20 条 `issues` 并置 `truncated`（`examples/desktop-bot-app/src/host/reports/service.ts:79-83`） |

### D6. Host 存储、当前格式版本盘点与扩展点变更

#### 1. 存储模型：物化当前修订（不存补丁日志，不存历史快照表）

Host 在 `reports` 表中**只保存最新物化修订**（原地原子更新 `rev`、`payload`、`subjects`、`items`），与现有 `widgets` 的 `replaces`（`examples/desktop-bot-app/src/host/store/store.ts:709`）和研报 D4 单块重试（`examples/desktop-bot-app/src/host/store/store.ts:792`）完全一致：

- **读路径 O(1) 无重放**：`board.view`、`bot.library`、`thread.report`、`thread.retryReportBlock` 与 `patch_report` 均直接读单行，不需要在读路径重放 RFC 6902 补丁，也不存在 L1 升级后旧补丁重放漂移的风险。
- **磁盘占用严格有界**：每次补丁同步裁剪已删除块对应的 `ReportItemCopy`，确保 `reports.items` 仅保留当前 `payload.blocks` 中就绪尝试所引用的副本。
- **`turn_id` 与 `anchor` 永不改写**：跨 Turn 补丁时，`reports.turn_id` 保持为最初组成该研报的 Turn（确保 `writeReport` 的 `SELECT count(*) FROM reports WHERE turn_id = ?` 计费准确，`examples/desktop-bot-app/src/host/store/store.ts:749`），`reports.anchor` 保持不变（遵守 ADR-053 D2 / ADR-056 D5「不移动对话内阅读位置」不变量，`examples/desktop-bot-app/src/host/conversation/view.ts:376-378`）。

#### 2. `main` 上的存储与协议格式版本盘点及是否需要升版

| 组件与位置（`main` 基线） | 当前版本号 | `patch_report` 是否需要升版 | 说明 |
|---|---|---|---|
| Desktop `HostStore`（`examples/desktop-bot-app/src/host/store/store.ts:27`） | `SCHEMA_VERSION = 11` | **升至 `12`**（O3） | `reports` 表本身（`store.ts:63-67`）已含 `rev`、`payload`、`subjects`、`items` 全部列，**物化研报行不需要改表结构**；为把 `reportPatchesPerTurn` 持久化进 SQLite 事务，新增极简计数表 `report_turn_patches (turn_id TEXT PRIMARY KEY, patches INTEGER NOT NULL CHECK (patches >= 1)) STRICT`，将 `SCHEMA_VERSION` 由 `11` 升至 `12`。产品仍未上线，沿用 ADR-057 D9 原则不写迁移器，由 `inspectHostStore` / `assertSupportedStore`（`store.ts:132-202`）拒绝旧库并引导 Start fresh |
| K8 本地账本（`packages/bot-collaboration/src/compaction.ts:30`） | `K8_FORMAT = 8` | **不需要** | K8 不存储 widget 或研报（ADR-056 D5），账本与 `bot-turn-outcome.v2` 均不受影响 |
| Hosted Postgres 参考存储（`examples/hosted-bot-collaboration/src/ddl.ts:12`） | `STORE_VERSION = 7` | **不需要** | 不含桌面研报存储 |
| Desktop Bridge（`examples/desktop-bot-app/src/bridge/protocol.ts:28`） | `BRIDGE_VERSION = 19` | **不需要** | `patch_report` 是模型侧 MCP 工具，不新增渲染层 bridge 方法；现有 `thread.report`、`thread.retryReportBlock`（`examples/desktop-bot-app/src/bridge/domains/thread.ts:61,67`）、`ReportItem`、`ReportRead` 与 `nsh-app` 按 `(botId, itemKey, rev)` 的缓存失效机制全部零改动生效 |

#### 3. 四个扩展点（ADR-056 D12）的最小增量

接口仍收口在 `examples/desktop-bot-app/src/host/reports/extensions.ts`：

- **`ReportOutlet`（`examples/desktop-bot-app/src/host/reports/extensions.ts:97-103`）**：
  - 当前 `update` 只接受 `Pick<ReportRecord, 'payload' | 'items'>`，`HostStore.updateReport`（`examples/desktop-bot-app/src/host/store/store.ts:783-796`）也只写 `rev, payload, items`。
  - 改为同时写入 `subjects`（补丁增删块会改变标的集合），并提供带 `WidgetCaller` 与 Turn 配额校验的 `patch` 事务入口（或扩展 `update` 携带 `subjects` 与更新元数据 `{ kind: 'retry' | 'patch', turnId }`，便于定制版出口将更新后的研报重新发布到自有后端）。
- **`ReportBlockRegistry`（`examples/desktop-bot-app/src/host/reports/extensions.ts:59-73`）**：
  - 增加纯函数 `sourceOf(block: ReportBlockSpec): string | undefined`（默认实现即 `widgetIdOf(block.binding)`，`examples/desktop-bot-app/src/host/reports/defaults.ts:25-28`），用于在 `patch_report` 时给保留块生成去重键，无需对保留块重跑 `resolve`。
  - `kindClass`、`resolve`、`rerun` 签名不变。注意跨 Turn 补丁新增的块若后续走单块重试，`stored.turnId` 仍是原组成 Turn（`examples/desktop-bot-app/src/host/reports/service.ts:261`），支持重跑的定制注册表须保证 `block.binding` 自包含。
- **`ReportEvidenceSource`（`examples/desktop-bot-app/src/host/reports/extensions.ts:76-84`）与 `ReportForbiddenTerms`（`:87-90`）**：**接口零改动**。默认 `snapshotEvidence`（`examples/desktop-bot-app/src/host/reports/defaults.ts:157-176`）本来就只读取 `ResolvedReportBlock` 中的 `attempt` 与 `copy`，直接适用于从 `record.items` 还原的保留块。

### D7. AiphaBee Phase 2 的契约需求

结合 `docs/researches/2026-12-04-d13-dynamic-reports-aiphabee.md:14-45` 与 `docs/releases/host-upgrade-0.49.0-aiphabee.md:105-108`，AiphaBee 同时在两个位置消费 L1：云端 Worker（`/ask`、`BotConversationDO`）与基于公版定制的桌面端（`LOCAL_BOT_MIN_AGENT_BUILD` 独立门禁，通过 `ReportOutlet` 将研报写入 `BotConversationDO.turns.template`，载荷上限 `min(REPORT_LIMITS.maxPayloadBytes, 128 KiB)`）。本 ADR 满足其 Phase 2 的五项核心需求：

1. **云端与桌面共用一套纯 L1 补丁引擎**：`@byok-sdk/protocol/report-layout` 保持纯 JS + zod + WebCrypto、零 Node 内置模块，提供 `reportPatchInput`（及黄金 JSON Schema `packages/protocol/src/__tests__/golden/report-patch.schema.json`）、`applyReportSpecPatch`、`patchReportPayload`、`REPORT_PATCH_RULES` 与 `REPORT_LIMITS.maxOpsPerPatch`/`maxPatchBytes`。AiphaBee 云端 `/ask` 与桌面定制版对同一份补丁得出逐字一致的接受/拒绝结果。
2. **「一次一行（one row at a time）」精确映射为单研报原子多 op 补丁**：`docs/researches/2026-12-04-d13-dynamic-reports-aiphabee.md:39` 提到的 RFC 6902 补丁每次作用于单份研报行（`reportId` + `baseRev`），不允许跨研报批量修改；单次补丁内部携带 1..16 条原子 op，解决 D2 证明的「增删块/节点至少需 3 条 op 才过 `validateReportLayout`」的刚性约束。
3. **`dynamic_report.v1` 存储与 Web 渲染零破坏**：补丁后产物仍是标准 `ReportPayload`（≤ 64 KiB ≤ AiphaBee `turns.template` 的 128 KiB 上限）与标准 `ReportEnvelope`（≤ 2 KiB），AiphaBee Web 画布与 `BotConversationDO.turns.template` 无需引入 v2 存储格式或旧数据迁移。
4. **定制版出口幂等再发布**：`ReportOutlet` 收到补丁更新后的 `(payload, subjects, items)` 与新 `rev` 后，AiphaBee 定制版按 ADR-056 §3 既有契约先提交本地 Host store，再以 `reportId` 为幂等键（附新 `rev` 与新 `digest`）重新发布到 `POST /local/bots/:botId/chat/turns/:turnId/reply`，无需修改 Host 核心代码。
5. **单一黄金夹具防漂移**：`@byok-sdk/protocol/report-layout/testing` 新增补丁黄金夹具（文字修订、布局重排、新增块与挂载、删块与清理引用、可选 `subtitle`/`description` 增删、每条 `REPORT_PATCH_RULES` 拒绝用例、删块致未改文字数字失效、删最后一个就绪块报 `REPORT_NO_READY_BLOCK`、超 64 KiB / 信封超 2 KiB 报 `REPORT_PAYLOAD_LIMIT`、过期 `baseRev` 报 `REPORT_REV_CONFLICT`、以及补丁与 D4 单块重试并发交错场景），AiphaBee 与 `byok-sdk` 双方直接导入运行，不各存副本（ADR-056 D2）。公版代码、文案、测试与默认配置继续不出现 AiphaBee、`BotConversationDO`、`turns.template` 或其配方名（ADR-056 D1）。

### D8. 实施切片

1. **切片 1 — L1（`@byok-sdk/protocol/report-layout` 与 `./testing`）**：实现 `reportPatchInput`、`REPORT_PATCH_RULES`、`REPORT_LIMITS` 新上限、`applyReportSpecPatch`、`patchReportPayload`、黄金 JSON Schema `report-patch.schema.json` 与黄金夹具；更新 `api-surface`、`upgrade-manifest.json`（加性条目）与 `docs/spec.md`「Dynamic report layout (#2704)」。
2. **切片 2 — 桌面 Host（`examples/desktop-bot-app`）**：接入 `patch_report`与 `read_report`（O1）、更新 `compose_report` 返回 `{ id, rev }`（O2）、扩展 `ReportOutlet`/`ReportBlockRegistry`、`HostStore`（含 `updateReport` 写 `subjects` 与按 O3 裁定的配额存储）及 `ReportService.#retry` 的绑定一致性守卫；补齐 `reports.test.ts` 与 `widgets.test.ts` 对黄金夹具、跨 Turn 补丁、冲突与 D4 并发交错的覆盖。
3. **切片 3 — 真实模型检查**：在 `examples/desktop-bot-app/scripts/report-checks/` 扩展 `dashboard-extension` 场景，使 Turn 2 用 `patch_report` 原位扩展 Turn 1 的 `r1` 而非重做 `r2`，实测 claude / codex / pi 的补丁调用数、`REPORT_PATCH_INVALID` / `REPORT_REV_CONFLICT` 分布与工具 schema 字节开销，写入 `docs/researches/`。

## 3. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| 补丁 schema、封闭路径文法与纯应用器只在 `@byok-sdk/protocol/report-layout` 中有一份，且不允许任何宿主放宽 `op` 闭集或开放对 `ReportPayload` / `attempts[]` 的路径 | 所有宿主对同一补丁的接受/拒绝结果一致；模型无法伪造 `attempts[]`、`snapshot.digest` 或跳过证据守门 | 需要支持新的节点属性或补丁规则时向上游提 PR，随 L1 发布；产品专属校验放在 `ReportBlockRegistry`、`ReportEvidenceSource`、`ReportForbiddenTerms` 三个扩展点 |
| 任何补丁后的候选 `spec` 必须完整经过 `validateReportLayout`（含数字白名单）与 `reportEnvelopeFits`，禁止增量/局部跳过校验 | 补丁产出的研报与 `compose_report` 满足完全相同的结构、安全与数字证据不变量；`buildReportEnvelope` 读时不因超 2 KiB 失败 | 定制版通过 `ReportEvidenceSource` 提供保留块与新增块的证据，对删块后不再支持的数字由模型在同一次原子补丁内同步修改对应文字与 `citations` |
| `visibleWhen` 必须在 `/elements/<idx>/visibleWhen` 整体修改，并通过 `validateReportLayout` 的筛选引用与非空容器检查 | 所有读者筛选组合均无悬空引用，且可见容器至少有一个可见的非筛选条子节点 | 在同一补丁中同步修改筛选选项与受影响的条件。跨补丁清除条件时先清后代，再清祖先容器。 |
| `spec.blocks` 中既有块的 `blockId`、`kind`、`binding` 不可通过补丁原地改写；同一补丁内禁止删除并复用同一 `blockId` | 每个 `blockId` 在其生命周期内对应唯一的原始绑定与 `attempts[]` 溯源记录（ADR-056 D4），单块重试不会把旧绑定结果写入新块 | 需要更换块的数据源或绑定参数时，在同一补丁内 `add /blocks/-`（使用新 `blockId`）、将 `data_block.props.blockId` 改指新块、更新相关 `citations` 并 `remove` 旧块 |
| 所有宿主必须强制 `baseRev === currentRev` 失败关闭，且 `patch_report` 与 D4 单块重试共享同一单调 `rev` | 模型不会在单块重试或前序更新之后静默覆盖基于过期状态生成的布局与解读 | 收到 `REPORT_REV_CONFLICT` 后，宿主返回最新 `currentRev`，由模型读取当前研报状态后再基于最新 `rev` 发起新补丁 |
| 跨 Turn 补丁新增块若在定制注册表支持 D4 单块重试，其 `block.binding` 必须自包含，不依赖 `reports.turn_id` | `reports.turn_id` 与 `reports.anchor` 固定于首次组成，保证 `reportsPerTurn` 计数与对话阅读位置不漂移（ADR-053 D2、ADR-056 D5） | 定制注册表把配方名、参数与标的等重跑所需的全部信息编码在 `block.binding` 内；默认注册表继续对 `rerun` 返回 `null`（`binding_unavailable`） |
| `ReportOutlet` 写回本地 Host store 后再异步/幂等发布到外部后端，外部副本不读回 | 桌面 transcript、`thread.report`、重试与补丁始终只有本地 Host store 一个真相权威（ADR-056 §3） | 定制版出口在本地事务提交成功后，以 `(reportId, rev)` 将新物化载荷与 `subjects` 幂等推送至自有后端 |

## 4. 否决的备选方案

| 备选方案 | 否决理由 |
|---|---|
| **开放完整 RFC 6902（全部 6 种 op + 任意路径）** | 允许写 `ReportPayload` 会暴露 `attempts[]`/`snapshot` 给模型伪造；`copy` 带来重复 id 与体积放大风险；`move` 在扁平 `elements[]` 上无布局语义且引入下标漂移；`test` 与 `baseRev` 乐观锁重复且增大 L1 体积；原地改 `/blocks/<i>/*` 破坏 D4 块溯源不变量 |
| **自定义按 ID 寻址的专用 Patch DSL（如 `update_element` / `add_block`）** | 偏离 AiphaBee Phase 2 既定的 RFC 6902 方向（`docs/researches/2026-12-04-d13-dynamic-reports-aiphabee.md:39`、#2798）；与 `validateReportLayout`（`ReportSchemaIssue.pointer`、`packages/protocol/src/report-layout.ts:211`）和 `render_widget`（`snapshotRef.pointer`、`examples/desktop-bot-app/src/widgets/validate.ts:123`）已统一的 RFC 6901 JSON Pointer 体系割裂；且多个高阶动词会显著膨胀 `tools/list` schema 体积。下标漂移风险已由「仅允许 `/-` 追加 + 上限 16 op + 倒序删除提示」收敛 |
| **给 `compose_report` 加 `replaces: "r<n>"`（仿 `render_widget`）代替 `patch_report`** | 改一句文字也要重吐整份至多 16 KiB `spec`；更重要的是跨 Turn 时 `compose_report` 拒绝非本 Turn widget（`block_ref_other_turn`，`examples/desktop-bot-app/src/host/reports/defaults.ts:44`），强行塞进 `replaces` 会把「新建」与「保留旧块 + 增量编辑」混为一谈，且易丢失旧块 `attempts[]` 语义 |
| **局部/增量校验（只校验补丁碰到的节点与文本）** | 删块或改 `citations` 会让未触碰的标题、节说明或叙述因失去证据/`subjectCodes` 豁免而失效；改 `children` 会让未触碰的后代超出 `maxDepth = 4` 或成环。另写局部校验器必然形成第二套校验逻辑并漂移。全量重跑 `validateReportLayout` 成本极低且保证零漂移 |
| **Host 存只追加补丁日志，读时重放** | D4 单块重试改的是 `attempts[]` 而非 RFC 6902 `spec` 补丁，日志必须混存两类事件；每次 `board.view` 构建信封都要先重放日志，放大读延迟；L1 规则演进会导致历史日志重放失败，违背 Host store 既有物化模式 |
| **Host 存每一版 `rev` 的完整物化历史表** | 单份研报含副本最坏可达 64 KiB + 8 × 64 KiB ≈ 576 KiB，保留 100 版将放大百倍存储，而 `thread.report`（`examples/desktop-bot-app/src/bridge/domains/thread.ts:61`）与现有 UI 均只消费最新修订，无版本回溯需求 |
| **拆分 `specRev` 与 `attemptRev` 两个版本号** | 破坏 `ReportItem.rev` 单一缓存键（`examples/desktop-bot-app/nsh-app/src/store.ts:895-924`），且会让模型在单块重试改变块就绪态后仍能带着旧 `specRev` 盲目提交补丁 |
| **将载荷格式升至 `dynamic_report.v2`** | `ReportLayoutSpec`、`ReportPayload` 与 `ReportEnvelope` 均无需改形状；升版会无谓破坏桌面渲染器与 AiphaBee Web 消费端 |

## 5. 不在本 ADR 内

- `#2798` 中的其余推迟项：`kpi_strip`、`valuation_sensitivity`、CSV 与打印导出、摘要卡上分开计数 `failed` 与 `unavailable` 块、`compose_report` 工具描述对模型自算比例的引导语，以及 codex D13 重跑。
- 跨线程或跨 Bot 的研报补丁，以及单次调用修改多份研报的批量补丁。
- UI 侧的研报历史版本对比、撤销/重做（undo）界面或新增 bridge 方法。
- AiphaBee 云端 `/ask` 侧自身的工具编排与 `BotConversationDO.turns.template` 服务端实现。

## 6. 已决问题（Owner 2026-12-06 批准「建议」列）

裁定：O1 新增只读 `read_report`；O2 `compose_report` 返回 `{ id, rev }`；O3 持久化补丁计数，`HostStore` `SCHEMA_VERSION` 11 → 12（无迁移器）；O4 采用默认上限，切片 3 后复核；O5 首发即支持块增删；O6 不引入墓碑列表；O7 `REPORT_REV_CONFLICT` 归 L1。

| # | 问题 | 裁定 | 影响 |
|---|---|---|---|
| O1 | 跨 Turn 补丁（或遭遇 `REPORT_REV_CONFLICT`、会话压缩/重启后），模型如何获知目标研报的当前 `rev`、`elements[]`/`blocks[]` 下标与各块就绪状态？ | 在 `byok-desktop-widgets` 增加只读工具 `read_report({ reportId })`，返回 `{ id, rev, spec, blocks: [{ blockId, status, attempts }] }`（不含任何原始快照数据与凭据，同步加入 `approveTools`），同时 `REPORT_REV_CONFLICT` 携带 `currentRev`。相比仅靠上下文记忆或把完整 `spec` 塞进 `ContextPack`，只在模型确实要编辑时按需读回，零上下文常驻开销 | D1、D4、D8 |
| O2 | `compose_report` 成功返回值是否从 `{ id }`（`examples/desktop-bot-app/src/host/reports/service.ts:140`）统一为 `{ id, rev }`（`rev: 1`），与 `render_widget` 及 `patch_report` 对称？ | 是。产品未上线，在切片 2 同 PR 一次性更新返回类型与测试，不保留旧形状 | D4、D8 |
| O3 | `reportPatchesPerTurn = 4` 是持久化到 SQLite（新增 `report_turn_patches` 表，`HostStore` `SCHEMA_VERSION` 11 → 12，无迁移器），还是仅在 Host 进程内存按 `taskId` 计数（保持 `SCHEMA_VERSION = 11`）？ | 建议持久化（`SCHEMA_VERSION` 11 → 12），与 `reportsPerTurn`、`widgetsPerTurn` 的 SQLite 事务语义一致；若希望 Phase 2 落地时减少本地开发库重置，内存按 `taskId` 计数加持久化 `revsPerReport = 100` 也可接受 | D5、D6 |
| O4 | 上限默认值 `maxOpsPerPatch = 16`、`maxPatchBytes = 16 KiB`、`reportPatchesPerTurn = 4`、`revsPerReport = 100` 是否需要调整（含 AiphaBee 云端 `/ask` 预算约束）？ | 采用上述默认值，待切片 3 真实模型运行后按观测数据复核 | D5 |
| O5 | Phase 2 首发是否一次开放封闭文法中的块增删（`add /blocks/-`、`remove /blocks/<idx>`），还是先只开放文字/布局修改？ | 建议 L1 与桌面 Host 一次完整支持块增删，否则无法覆盖 `dashboard-extension`（Turn 1 研报 → Turn 2 扩成看板）这一核心场景，也会迫使 L1 做第二次变更 | D2、D7 |
| O6 | 跨补丁复用 `blockId`（补丁 1 删除 `b_x`，补丁 2 用不同绑定再加 `b_x`）：是否接受「仅禁止同补丁复用 + 重试提交前比对绑定」而不引入 `ReportPayload` 墓碑列表？ | 是。保持 `ReportPayload`（`dynamic_report.v1`）无破坏性变更，同时以 `canonicalReportJson` 绑定比对完全封闭并发重试竞态 | D2、D4 |
| O7 | `REPORT_REV_CONFLICT` 放入 L1 `REPORT_ERROR_CODES`（由 L1 `patchReportPayload` 接收 `currentRev` 统一判定），还是与 `REPORT_TURN_LIMIT` 一样作为 Host 侧错误码？ | 建议放入 L1 `REPORT_ERROR_CODES` 并由 `patchReportPayload` 统一判定，使公版桌面端与 AiphaBee 云端共用同一码名与检查顺序，同时 `ReportPayload` 自身不新增 `rev` 字段 | D2、D4、D7 |

**O1 补充（2026-12-07）。** 桌面 Host 支持省略 `reportId`，按需发现调用 Turn 所在线程中可见的研报。列表统一返回 `{ reports, truncated }`，按锚点和数字 id 由新到旧列出最多 20 条摘要。读取单份研报、列表与补丁共用可见性边界。决策依据见 [Cross-Turn Report ID Discovery §4–5](../researches/2026-12-07-report-id-discovery.md#4-recommendation)。

## 修订（2026-12-07，[#2846](https://github.com/Ancienttwo/byok-sdk/issues/2846) 路径文法增补 `/elements/<idx>/visibleWhen`）

> **修订记录**：Owner 于 2026-12-07 按建议批准（`add`、`replace`、`remove` 三种 op 都放开，`maxOpsPerPatch` 保持 16）。实现时同步更新 D2.3 路径表、§3、§5、`docs/spec.md` 与 `packages/protocol/src/report-layout.ts`。
> **来源与依据**：[#2846](https://github.com/Ancienttwo/byok-sdk/issues/2846) 第二项；基于 `origin/main`（`a610506d3`）已交付的 `patch_report` 实现（#2806、#2809、#2825）与 `filter_bar` / `visibleWhen` 语义（#2813，[ADR-056](./ADR-0056-desktop-dynamic-reports.md) D16）。下文沿用 D2.3 记号 `<idx>` 表示规范非负整数下标 `/^(?:0|[1-9][0-9]*)$/`，对应 #2846 中的 `/elements/<i>/visibleWhen`。

### 1. 背景与数据模型缺口

在 `origin/main`（`a610506d3`）的真实实现中，`filter_bar` / `visibleWhen` 与 `patch_report` 存在一处文法不对称：

- **真实数据模型（#2813）**：`packages/protocol/src/report-layout.ts:108,119-164` 定义 `reportFilterKey`（`/^[a-z][a-z0-9_]{0,31}$/`）、`reportVisibleWhen`（封闭 `.strict()` 对象 `{ filter: reportFilterKey, in: reportFilterKey[1..8] }`，`REPORT_LIMITS.maxFilterOptions = 8` `:34`、`maxFilters = 3` `:33`）与叶节点 `filter_bar`（`props: { filters: ReportFilter[1..3] }` `:163`）。`visibleWhen` 是元素对象的**顶层可选字段**（与 `id`、`type`、`props`、`children` 并列，不在 `props` 内），仅允许挂在 6 类元素（`section`、`grid`、`tabs`、`narrative`、`callout`、`data_block`）上，被 `.strict()` 禁止挂在 3 类常显元素（`report_root`、`tab_panel`、`filter_bar`）上（`:126-164`）。
- **既有补丁路径（#2809）**：`patchProps`（`packages/protocol/src/report-layout.ts:309`）动态聚合全部元素的 `props` 键，因此 `/elements/<idx>/props/filters` 的 `replace`、`filter_bar` 的 `add /elements/-` 与 `remove /elements/<idx>` 已全部受支持（`packages/protocol/src/__tests__/report-layout.test.ts:101-106` 已覆盖替换 `props/filters` 后的筛选复检）。但 `patchTarget`（`:312-336`）只放行 `member === "children" || member === "props"`，导致任何针对 `/elements/<idx>/visibleWhen` 的操作均在预检阶段被 `parseReportPatch` 以 `path_forbidden` 拒绝。
- **实际后果**：调用方目前无法通过补丁给既有研报追加 `filter_bar` 并为既有元素挂上 `visibleWhen`，无法在替换 `filter_bar.props.filters` 选项值时同步更新受影响元素的 `visibleWhen`，也无法在拆除 `filter_bar` 前原地摘除既有元素的 `visibleWhen`——唯一变通是删除并重建每个受影响元素、重写父容器 `children`，既破坏元素 `id` 稳定性又迅速耗尽 `maxOpsPerPatch = 16`。切片 3 实测（#2825，[D13 真实模型检查](../researches/2026-12-04-d13-real-model-checks.md) §15.3）尚未命中该缺口，但在下游（含 AiphaBee Phase 2）迭代带筛选研报前需在 L1 封闭文法内补齐。

### 2. 路径文法增补与允许的 `op`

在 D2.3 封闭路径文法表中增补唯一一行：

| 粒度 | 允许的路径模式 | 允许的 `op` | 约束与语义 |
|---|---|---|---|
| 元素可见条件（元素字段级） | `/elements/<idx>/visibleWhen` | `add`, `replace`, `remove` | 整体设置、替换或清除既有元素的顶层可选字段 `visibleWhen: { filter, in }`；**禁止任何更深子路径**；`add` 按 RFC 6902 §4.1 创建或覆盖，`replace`（§4.3）与 `remove`（§4.2）要求目标元素已持有 `visibleWhen`；误加到 `report_root`、`tab_panel`、`filter_bar` 时由 `validateReportLayout` 报 `schema` `unknown`，不在路径解析器内复制元素类型表 |

**`patchTarget` 精确边界**（对应 `packages/protocol/src/report-layout.ts:312-336`）：仅当 `list === "elements"`、`arrayIndex.test(index)`、`member === "visibleWhen"` 且 `field === undefined`（即路径精确为 3 段 `/elements/<idx>/visibleWhen`，无尾斜杠、无子段）时返回 `["elements", index, "visibleWhen"]`。以下形式全部先验拒绝（`REPORT_PATCH_INVALID`，`rule: "path_forbidden"`）：

- 任意子路径：`/elements/<idx>/visibleWhen/filter`、`/elements/<idx>/visibleWhen/in`、`/elements/<idx>/visibleWhen/in/<arrIdx>`、`/elements/<idx>/visibleWhen/` 等；
- 追加记号与非规范下标：`/elements/-/visibleWhen`、`/elements/01/visibleWhen`、`/elements/-1/visibleWhen`；
- 非元素根路径或转义段：`/blocks/<idx>/visibleWhen`、`/elements/<idx>/visibleWhen~1` 等。

**为何同时允许 `add`、`replace`、`remove`（并继续排除 `move` / `copy` / `test`）**：

| `op` | 允许与否 | 理由 |
|---|---|---|
| `add` | **允许** | `visibleWhen` 是元素上的可选键，无条件元素原本不含此键；按 RFC 6902 §4.3 `replace` 要求目标键已存在，故首次为既有元素挂载可见条件必须使用 `add`（同时按 RFC 6902 §4.1，对已有键执行 `add` 等价于覆盖写入） |
| `replace` | **允许** | 与既有可选字段 `subtitle`、`description` 保持完全对称（`packages/protocol/src/report-layout.ts:327,384` 同时开放 `add`/`replace`/`remove`）：编辑既有 `visibleWhen` 时符合模型直觉、避免无谓 `path_forbidden` 重试，且按 RFC 6902 §4.3 保留「目标键必须已存在」的失败关闭语义 |
| `remove` | **允许** | 解除某元素的筛选条件或拆除 `filter_bar` 前清理引用，只能删除该可选键（`reportVisibleWhen` 拒绝 `null` 或空对象 `{}`）；按 RFC 6902 §4.2 要求目标键已存在 |
| `move` / `copy` / `test` | **继续排除** | 保持 `reportPatchInput`（`:186-195`）的封闭 `op` 枚举（`add` / `remove` / `replace`）不变（理由同 D2.2），`PATCH_REPORT_INPUT_SCHEMA` 与 `report-patch.schema.json` 零改动 |

**为何禁止 `/elements/<idx>/visibleWhen` 下的任何子路径**：`visibleWhen` 仅含 `{ filter, in }` 两个强耦合字段（整个对象通常 30–80 字节、最坏不足 350 字节），`in` 的选项集合完全依附于 `filter`；切换筛选器或调整多选集合时，拆成子路径 op 反而消耗更多 `maxOpsPerPatch` 配额并引入局部中间态，且会迫使 `patchTarget` 新增对可选对象内部字段与子数组的解析分支。整对象 `add`/`replace`/`remove` 是最小且无歧义的原子粒度。

### 3. 校验规则与既有拒绝码复用

本修订**不新增任何错误码、规则枚举或第二套校验器**，沿用 D3 流水线四段式校验与既有 `REPORT_ERROR_CODES`、`REPORT_PATCH_RULES`、`REPORT_SPEC_RULES`（`packages/protocol/src/report-layout.ts:38-101`）及桌面 Host 的 `LAYOUT_RULE_MESSAGES` / `PATCH_RULE_MESSAGES`（`examples/desktop-bot-app/src/host/reports/service.ts:39-66,106-118`）：

1. **预检（`parseReportPatch`，`:342-350`）**：先检 `maxPatchBytes`（16 KiB，`patch_bytes`），再经 `reportPatchInput` 校验封闭 `op` 与 `ops` 长度 1..16（`schema`），再经 `patchTarget` 拒绝所有子路径与非规范路径（`path_forbidden`）。
2. **结构应用（`applyReportSpecPatch`，`:356-390`）**：直接复用已有对象成员写入分支（`:378-387`），无需新增分支：
   - **目标元素必须存在**：`parent = valueAt(candidate, ["elements", index])`（`:816-823`）。若 `<idx>` 越界或对应槽位不是非数组对象（含被前序 `remove /elements/<j>` 缩短后越界），报 `REPORT_PATCH_INVALID`（`rule: "path_not_found"`）。
   - **已有键前置条件**：`replace` 与 `remove` 要求 `Object.hasOwn(fields, "visibleWhen")` 为真，否则报 `REPORT_PATCH_INVALID`（`rule: "path_not_found"`）；`add` 与 `replace` 对 `op.value` 执行 `structuredClone`。
   - **不重复 schema 校验**：同 D3 步骤 4，不在应用器内校验 `value` 形状或元素类型，将全部格式与类型诊断集中交给下一步 `validateReportLayout` 一次返回完整 `issues[]`。
3. **全量布局与筛选校验（`validateReportLayout`，`:415-551`）**：与 `compose_report` 运行完全同一份校验：
   - **与创建时相同的 schema（`rule: "schema"`）**：值必须满足 `reportVisibleWhen`（封闭对象 `{ filter: /^[a-z][a-z0-9_]{0,31}$/, in: 1..8 项同格式键 }`）；传 `null` 报 `type`（`expected: "object"`），缺字段报 `missing`，多余键报 `unknown`，格式不符报 `format`，`in` 为空或超过 8 项报 `too_small` / `too_big`。
   - **仅限 6 类可筛选元素（`rule: "schema"`）**：给 `report_root`、`tab_panel` 或 `filter_bar` 设置 `visibleWhen` 触发 `reportLayoutElement` 的 `.strict()` 拒绝，返回 `{ pointer: "/elements/<i>/visibleWhen", problem: "unknown" }`（与 `packages/protocol/src/report-layout-testing.ts:219` 一致）。
   - **筛选 id 与选项值必须闭合（`:475-502`）**：`visibleWhen.filter` 必须解析到 `filter_bar.props.filters` 中的某个 `id`（若研报无 `filter_bar` 或同补丁拆除了 `filter_bar` 但未清除所有 `visibleWhen`，报 `visible_when_unknown_filter`）；`visibleWhen.in` 的每一项必须解析到该筛选的 `options[].value`（否则报 `visible_when_unknown_value`）。
   - **任意取值组合下不得产生空容器（`:503-511`）**：穷举全部筛选取值组合（至多 8³ = 512 种，`filterSelections` `:615-620`），按 `visibleReportElements`（`:626-639`）要求每个可见容器（`report_root`、`section`、`grid`、`tabs`、`tab_panel`）至少有一个可见的非 `filter_bar` 子元素，否则报 `filter_empty_container`。
   - **块挂载、文本与数字白名单不因隐藏而豁免（`:513-549`）**：遵循 ADR-056 D16，被 `visibleWhen` 隐藏的 `data_block` 仍计入块挂载，隐藏的 `narrative`/`callout` 仍须通过 `raw_html`、`forbidden_term` 与 `REPORT_NARRATIVE_UNSUPPORTED_NUMBER`。
4. **物化与提交（`patchReportPayload` `:667-701` + `reportEnvelopeFits` `:799-801`）**：继续执行 `baseRev === currentRev` 乐观锁（`REPORT_REV_CONFLICT`）、`REPORT_NO_READY_BLOCK`、`maxPayloadBytes`（64 KiB，`REPORT_PAYLOAD_LIMIT`）与信封 2 KiB 守门（`visibleWhen` 不进入 `ReportEnvelope`，仅更新 `digest`）。接受后统一单调 `rev + 1`；`nsh-app` 按 `(botId, itemKey, rev)` 重读并经 `filterSelection`（`examples/desktop-bot-app/nsh-app/src/features/conversation/reports/ReportDetails.tsx:98`）与 `visibleReportElements` 自动生效，无需改动 bridge 或 UI。

**既有拒绝码复用对照**：

| 拒绝情形 | 复用错误码 | 复用规则（`rule` / `reason`） | L1 字段 / Host `ToolFailure.pointer` |
|---|---|---|---|
| 子路径（如 `/elements/4/visibleWhen/in/0`）、`/elements/-/visibleWhen`、非规范下标或 `/blocks/0/visibleWhen` | `REPORT_PATCH_INVALID` | `path_forbidden` | `opIndex` / `/ops/<opIndex>/path` |
| 不支持的 `op`、缺 `value`、`remove` 带 `value`、`ops` 超 16 条 | `REPORT_PATCH_INVALID` | `schema` | `issues[]` 逐字段 JSON Pointer |
| 补丁参数超 `16 KiB` | `REPORT_PATCH_INVALID` | `patch_bytes` | `opIndex: -1` / `""` |
| 目标元素下标不存在，或 `replace`/`remove` 时该元素原本没有 `visibleWhen` | `REPORT_PATCH_INVALID` | `path_not_found` | `opIndex` / `/ops/<opIndex>/path` |
| `baseRev !== currentRev` | `REPORT_REV_CONFLICT` | `rev-conflict`（附 `currentRev`） | `/baseRev` |
| `visibleWhen` 值不满足 `reportVisibleWhen`（含 `null`、空 `in`、非法键格式、多余键） | `REPORT_SPEC_INVALID` | `schema` | `issues[]`（`/elements/<i>/visibleWhen...`） |
| 对 `report_root`、`tab_panel`、`filter_bar` 添加 `visibleWhen` | `REPORT_SPEC_INVALID` | `schema` | `{ pointer: "/elements/<i>/visibleWhen", problem: "unknown" }` |
| `visibleWhen.filter` 未在 `filter_bar` 定义，或研报无 `filter_bar` | `REPORT_SPEC_INVALID` | `visible_when_unknown_filter` | `elements[<i>].visibleWhen.filter` / `/elements/<i>/visibleWhen/filter` |
| `visibleWhen.in[k]` 不在该筛选的 `options[].value` 中 | `REPORT_SPEC_INVALID` | `visible_when_unknown_value` | `elements[<i>].visibleWhen.in[<k>]` / `/elements/<i>/visibleWhen/in/<k>` |
| 某筛选取值组合使可见容器没有可见的非 `filter_bar` 子元素 | `REPORT_SPEC_INVALID` | `filter_empty_container` | `elements[<containerIdx>]` / `/elements/<containerIdx>` |
| 补丁后 `spec` 超 `16 KiB` / `payload` 超 `64 KiB` / 信封超 `2 KiB` | `REPORT_SPEC_INVALID` / `REPORT_PAYLOAD_LIMIT` | `spec_bytes` / `payload_limit` | `""` |
| 不可见研报 / Turn 补丁配额或 `revsPerReport` 超限 / 任务非活跃 | `REPORT_NOT_FOUND` / `REPORT_TURN_LIMIT` / `WIDGET_TASK_INACTIVE` | 沿用现有 Host 规则 | 沿用现有 Host 行为 |

### 4. 与既有约束的交互（下标稳定性、顺序、单补丁上限）

- **下标稳定性**：`/elements/<idx>/visibleWhen` 的 `add`、`replace`、`remove` 均为对象属性原地操作，**不改变 `elements.length`，也不会移动任何元素下标**；而数组级 `remove /elements/<j>` 会使所有 `> j` 的元素下标前移 1。
- **操作顺序与原子中间态**：
  - 同一补丁内，应将全部 `/elements/<idx>/visibleWhen` 操作（**包括 `remove /elements/<idx>/visibleWhen`**，因其删除的是对象键而非数组元素）排在任何 `remove /elements/<j>` 数组删除之前，数组删除本身继续按索引从大到小排列。例如拆除 `filter_bar` 时先 `remove /elements/4/visibleWhen`，再移除 `report_root.children` 中的 id，最后 `remove /elements/<barIdx>`，即使 `barIdx < 4` 也不会错位。
  - 经 `add /elements/-` 新建条件元素时，应将 `visibleWhen` 直接内联写在新元素对象里（仅占 1 条 op），而非追加后再发一条 `add /elements/<newIdx>/visibleWhen`（尽管按 RFC 6902 §3 顺序执行后者也合法）。
  - 因 `validateReportLayout` 在最后一条 op 之后一次性执行，单次补丁允许合法跨越中间态：同补丁新增 `filter_bar` + 挂载 + 给既有元素加 `visibleWhen`、同补丁替换 `/elements/<bar>/props/filters` + 更新受影响元素的 `visibleWhen`、或同补丁清完所有 `visibleWhen` + 拆除 `filter_bar` 均可原子提交。
- **单补丁上限、配额与跨补丁拆分**：
  - 全部既有上限维持不变：`REPORT_LIMITS.maxOpsPerPatch = 16`、`maxPatchBytes = 16 KiB`、`maxSpecBytes = 16 KiB`、`maxPayloadBytes = 64 KiB`、`maxFilters = 3`（`maxEnvelopeBytes` 已随 [#2975](https://github.com/Ancienttwo/byok-sdk/issues/2975) 删除）、`maxFilterOptions = 8`；Host 侧 `WIDGET_LIMITS.reportPatchesPerTurn = 4`、`revsPerReport = 100`。每条 `/elements/<idx>/visibleWhen` 计 1 条 op。
  - 当一次编辑需要为超过 14 个既有元素增删 `visibleWhen`（例如在最多 40 个元素的研报上整批启停筛选）时，无需放宽 `maxOpsPerPatch = 16`，在现有上限内有两种确定做法：
    1. **优先按容器挂载**：`visibleReportElements` 要求父元素与自身同时可见，给 `section`/`grid`/`tabs` 设置 1 条 `visibleWhen` 即可控制其整棵子树，无需逐叶节点设置。
    2. **拆分为同 Turn 内连续的 2–3 个合法补丁**（每次基于返回的最新 `rev` 递增 `baseRev`，在 `reportPatchesPerTurn = 4` 内）：
       - 新增筛选时：补丁 1 先加并挂载 `filter_bar`（无任何 `visibleWhen` 的 `filter_bar` 本身合法）及首批满足非空容器的 `visibleWhen`（至多 14 条），补丁 2 补齐剩余元素；
       - 拆除筛选时：补丁 1 先 `remove` 至多 16 个元素的 `visibleWhen`，补丁 2 清除剩余 `visibleWhen` 并摘除/删除 `filter_bar`。移除 `visibleWhen` 会放宽该元素自身的可见性，但仍可能让一个容器在某个筛选值下变成「可见却为空」：容器与其唯一子元素都只在 `period = fy` 显示时，只移除容器的条件，`h1` 下容器可见而子元素不可见，`validateReportLayout` 以 `filter_empty_container` 拒绝该补丁。因此跨补丁拆分移除时须**先子后父**：同一子树里，先移除后代元素的 `visibleWhen`，再移除祖先容器的；每个补丁提交后的研报都必须独立满足非空容器不变量，这由 `validateReportLayout` 逐补丁校验，不另设例外。
- **与统一 `rev` 及 D4 单块重试的交互**：`visibleWhen` 补丁不改动 `blocks[]`、`attempts[]` 或 `items`，不触发保留块重解析，与 D4 单块重试继续共享同一单调 `rev` 与 `baseRev` 冲突检测。

### 5. 示例（基于黄金夹具 `VALID_SPEC` 与 `FILTERED_SPEC`）

下述下标直接对应 `packages/protocol/src/report-layout-testing.ts:29-71`：`VALID_SPEC` 含 `elements[0]=root`、`elements[1]=profit`（`section`）、`elements[2]=blocks`（`grid`：`["revenue", "margin"]`）、`elements[3]=revenue`（`data_block`）、`elements[4]=margin`（`data_block`）、`elements[5]=reading`（`narrative`）；`FILTERED_SPEC` 在此基础上增加 `elements[6]=filters`（`filter_bar`，`period`: `fy`/`h1`）、`root.children=["filters", "profit"]` 以及 `elements[4].visibleWhen={ filter: "period", in: ["fy"] }`。

#### 例 1（合法：`add` — 为既有研报原子新增 `filter_bar` 并给既有元素加 `visibleWhen`）

对 `VALID_SPEC`（`rev: 1`）追加筛选条并令 `elements[4]`（`margin`）仅在 `period = "fy"` 显示；`elements[3]`（`revenue`）保持常显，故 `period = "h1"` 时 `grid`（`elements[2]`）与 `root` 均非空，补丁产出即黄金夹具 `FILTERED_SPEC`（`rev: 2`）：

```json
{
  "reportId": "r1",
  "baseRev": 1,
  "ops": [
    {
      "op": "add",
      "path": "/elements/-",
      "value": {
        "id": "filters",
        "type": "filter_bar",
        "props": {
          "filters": [
            {
              "id": "period",
              "label": "期间",
              "options": [
                { "value": "fy", "label": "全年" },
                { "value": "h1", "label": "上半年" }
              ],
              "defaultValue": "fy"
            }
          ]
        }
      }
    },
    { "op": "add", "path": "/elements/0/children/0", "value": "filters" },
    { "op": "add", "path": "/elements/4/visibleWhen", "value": { "filter": "period", "in": ["fy"] } }
  ]
}
```

#### 例 2（合法：`replace` 与 `remove` — 同步迁移筛选选项，以及先清条件再删 `filter_bar`）

**2a（`replace`）**：对 `FILTERED_SPEC`（`rev: 2`）把 `period` 选项由 `fy`/`h1` 替换为 `h1`/`h2`（对照 `packages/protocol/src/__tests__/report-layout.test.ts:101-106`，单独替换 `props/filters` 会报 `visible_when_unknown_value`），在同一补丁内同步用 `replace /elements/4/visibleWhen` 更新引用，整体通过校验（`rev: 3`）：

```json
{
  "reportId": "r1",
  "baseRev": 2,
  "ops": [
    {
      "op": "replace",
      "path": "/elements/6/props/filters",
      "value": [
        {
          "id": "period",
          "label": "期间",
          "options": [
            { "value": "h1", "label": "上半年" },
            { "value": "h2", "label": "下半年" }
          ],
          "defaultValue": "h1"
        }
      ]
    },
    { "op": "replace", "path": "/elements/4/visibleWhen", "value": { "filter": "period", "in": ["h2"] } }
  ]
}
```

**2b（`remove`）**：对 `FILTERED_SPEC`（`rev: 2`）拆除筛选条时，先删除 `elements[4]` 的 `visibleWhen` 属性，再移除 `root.children` 挂载并最后删除 `elements[6]`（保证属性操作不受数组删除的下标移动影响），还原为 `VALID_SPEC`（`rev: 3`）：

```json
{
  "reportId": "r1",
  "baseRev": 2,
  "ops": [
    { "op": "remove", "path": "/elements/4/visibleWhen" },
    { "op": "remove", "path": "/elements/0/children/0" },
    { "op": "remove", "path": "/elements/6" }
  ]
}
```

#### 例 3（拒绝：预检、应用与布局校验三类边界）

以下每条均为单独补丁请求，均不写入存储、不递增 `rev`、不消耗 Turn 补丁配额：

- **3a（预检拒绝 — 禁止子路径）**：对 `FILTERED_SPEC` 试图局部改写 `in[0]`：
  ```json
  { "reportId": "r1", "baseRev": 2, "ops": [{ "op": "replace", "path": "/elements/4/visibleWhen/in/0", "value": "h1" }] }
  ```
  → `parseReportPatch` 拒绝：`{ "code": "REPORT_PATCH_INVALID", "opIndex": 0, "rule": "path_forbidden" }`（Host `pointer: "/ops/0/path"`）。正确做法是整对象 `replace /elements/4/visibleWhen`。
- **3b（应用拒绝 — 目标键不存在）**：对 `FILTERED_SPEC` 中未设置 `visibleWhen` 的 `elements[3]`（`revenue`）执行 `replace` 或 `remove`：
  ```json
  { "reportId": "r1", "baseRev": 2, "ops": [{ "op": "remove", "path": "/elements/3/visibleWhen" }] }
  ```
  → `applyReportSpecPatch` 拒绝：`{ "code": "REPORT_PATCH_INVALID", "opIndex": 0, "rule": "path_not_found" }`（Host `pointer: "/ops/0/path"`）。若目标元素下标越界（如 `/elements/99/visibleWhen`）同样报 `path_not_found`。
- **3c（全量校验拒绝 — 不可筛选元素 / 未知筛选 / 空容器）**：
  - 对 `FILTERED_SPEC` 的 `report_root`（`elements[0]`）执行 `{ "op": "add", "path": "/elements/0/visibleWhen", "value": { "filter": "period", "in": ["fy"] } }` → `validateReportLayout` 拒绝：`{ "code": "REPORT_SPEC_INVALID", "rule": "schema", "issues": [{ "pointer": "/elements/0/visibleWhen", "problem": "unknown" }] }`；
  - 对无 `filter_bar` 的 `VALID_SPEC` 执行 `{ "op": "add", "path": "/elements/4/visibleWhen", "value": { "filter": "period", "in": ["fy"] } }` → `validateReportLayout` 拒绝：`{ "code": "REPORT_SPEC_INVALID", "field": "elements[4].visibleWhen.filter", "rule": "visible_when_unknown_filter" }`；
  - 对 `FILTERED_SPEC` 的唯一内容节 `elements[1]`（`profit`）执行 `{ "op": "add", "path": "/elements/1/visibleWhen", "value": { "filter": "period", "in": ["fy"] } }` → 在 `period = "h1"` 时 `elements[0]`（`root`）只剩 `filter_bar`，`validateReportLayout` 拒绝：`{ "code": "REPORT_SPEC_INVALID", "field": "elements[0]", "rule": "filter_empty_container" }`。

### 6. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| 禁止 `/elements/<idx>/visibleWhen` 以下的任何子路径（如 `/visibleWhen/filter`、`/visibleWhen/in`、`/visibleWhen/in/<arrIdx>`） | `{ filter, in }` 强耦合语义作为单原子整体更新，避免路径解析器复制嵌套对象/数组遍历逻辑并与 L1 schema 漂移 | 修改筛选器 id 或增删 `in` 中的任一选项值时，发一条 `replace /elements/<idx>/visibleWhen`（或 `add`）传入完整的 `{ filter, in }` 对象 |
| 禁止给 `report_root`、`tab_panel`、`filter_bar` 设置 `visibleWhen`，且所有宿主复用 L1 单一 `validateReportLayout` 判定而非在路径层自建元素类型表 | 隐藏根节点或筛选条会让读者失去恢复路径，隐藏 `tab_panel` 会令 `tabs` 选中态落空（ADR-056 D16）；元素类型→合法字段集合只在 `reportLayoutElement` 有一份权威 | 将 `visibleWhen` 放在 `section`、`grid`、`tabs`、`narrative`、`callout` 或 `data_block` 上；需按条件切换标签页时对整个 `tabs` 容器或面板内部子元素设置 `visibleWhen` |
| 补丁修改 `visibleWhen` 后必须完整经过 `validateReportLayout`（`reportVisibleWhen` schema、`visible_when_unknown_filter`、`visible_when_unknown_value`、`filter_empty_container`），禁止跳过或做局部检查 | 补丁与 `compose_report` 满足同一份可见性语义（`visibleReportElements`），确保桌面端、打印导出与 AiphaBee Web 永不出现悬空筛选引用或空白容器 | 新增筛选时同补丁 `add` `filter_bar` + 挂载 + `add /elements/<idx>/visibleWhen`；改选项值时同补丁 `replace` 受影响的 `visibleWhen`；删 `filter_bar` 前先 `remove` 全部 `visibleWhen` |
| `visibleWhen` 保持纯读者侧语义，不得借隐藏元素绕过块挂载（`block_not_mounted`）、文本安全（`raw_html`/`forbidden_term`）或数字证据白名单 | 所有数据块与叙述文本的溯源与证据不变量对整份研报成立，不因藏在非默认筛选视图下而漏检（ADR-056 D16） | 要移除不再需要的数据块或解除数字证据依赖时，在同一补丁内删除 `data_block`、`blocks/<idx>` 及引用文本；仅切换视图展示时照常保留块挂载与合法引用 |
| `replace`/`remove` 要求目标元素存在且已持有 `visibleWhen`（不得用 `value: null` 清除），且沿用既有下标顺序与单补丁上限（`maxOpsPerPatch = 16`、`maxPatchBytes = 16 KiB`、`reportPatchesPerTurn = 4`） | 遵守 RFC 6902 §4.2/§4.3 失败关闭语义，防止数组删元素导致下标错位，并维持 O(16 × 40) 应用复杂度与 `tools/list` 预算 | 先调 `read_report` 获取最新 `rev` 与下标；首次设置用 `add`（新建元素则直接内联），更新用 `replace`，清除用 `remove`；将全部 `/elements/<idx>/visibleWhen` 操作排在 `remove /elements/<j>` 之前；批量影响超 14 个元素时优先在父容器设条件，或拆为同 Turn 内 2–3 个连续合法补丁 |

### 7. 初始实施范围记录（2026-12-06）

本修订获 Owner 批准后，实施切片仅涉及：

1. **L1（`packages/protocol/src/report-layout.ts`）**：在 `patchTarget`（`:312-336`）新增一条 `member === "visibleWhen" && field === undefined` 分支；`applyReportSpecPatch`、`validateReportLayout`、`reportPatchInput`、`REPORT_PATCH_RULES`、`REPORT_ERROR_CODES`、`report-patch.schema.json` 与 `api-surface/protocol.d.ts` 均无需改动。
2. **黄金夹具与测试（`packages/protocol/src/report-layout-testing.ts`、`packages/protocol/src/__tests__/report-layout.test.ts`、`examples/desktop-bot-app/src/host/reports/reports.test.ts`）**：补充 `visibleWhen` 的合法（`add`、`replace`、`remove`、与 `filter_bar` 同补丁联动）与拒绝（子路径 `path_forbidden`、缺键 `path_not_found`、不可筛选元素 `schema`、`visible_when_unknown_filter`、`visible_when_unknown_value`、`filter_empty_container`）黄金用例。
3. **工具描述与规范（`examples/desktop-bot-app/src/host/widgets/mcp-server.ts:53`、`docs/spec.md`、本 ADR）**：在 `PATCH_REPORT_TOOL` 描述补充一句关于 `/elements/<i>/visibleWhen` 的说明（当前整条工具项 1,702 字节，距 `TOOL_ENTRY_BUDGET_BYTES.patch_report = 1_873` 尚余 171 字节余量，`examples/desktop-bot-app/scripts/report-checks/tools-list.ts:34`、[D13 真实模型检查](../researches/2026-12-04-d13-real-model-checks.md) §15.1）；同步更新 `docs/spec.md`「Report patches (#2798)」并将本修订晋升合并进 D2.3、§3 与 §5。桌面 Host store、bridge 与 `nsh-app` UI 均无需改动。
