---
schemaVersion: archcontext.adr/v1
title: "一问一物：桌面对话里生成式 UI 的呈现由 Host 按 Turn 判定"
decidedAt: 2026-12-15
appliesTo:
  - capability.desktop.desktop-bot-app
  - component.desktop.bridge
  - component.desktop.nsh-app
  - component.desktop.host
---

# ADR-0090：一问一物

> **被 [ADR-0095](./ADR-0095-web-sourced-figures.md) 修订 D2、D7**（2026-12-27，[#3614](https://github.com/aimpact-inc/byok-sdk/pull/3614)，尚未实现）：芯片与页眉的「数据截至」只算已核实的数据块；分享前的确认框同时列出研报引用的网页地址。网页来源的块没有头条数字，D5 不变。

> **来源**：设计 issue [aimpact-inc/byok-sdk#3275](https://github.com/aimpact-inc/byok-sdk/issues/3275)。
> **修订**：[ADR-053](./ADR-0053-chat-dynamic-widgets.md) D2（固定高度）只保留给动作卡；[ADR-056](./ADR-0056-desktop-dynamic-reports.md) O5（被引用的卡片留在对话里）与 D8 的摘要卡改为本 ADR 的 D2、D3；[ADR-068](./ADR-0068-gen-ui-a2ui.md) D2 的 `card` / `report` 两种准入呈现不变，本 ADR 只决定准入之后对话怎么摆；[ADR-0073](./ADR-0073-desktop-in-app-browser.md) D5（右侧面板顶栏页签顺序）在可关闭页签之前加入无 ✕ 的看板置顶页签（D6）。四份 ADR 的其余裁定不变。D7 复用了 ADR-056 D18 的本机研报 HTML，不影响 [ADR-0070](./ADR-0070-web-page-artifacts-mcp-apps.md) 的自由网页作品。

## 1. 背景

一个金融问题（"腾讯这季业绩怎么样？现在贵不贵？"）在公版桌面里得到一串卡片：每次 `render_widget` 落成一张固定高度、内部滚动的卡；`compose_report` 再加一张只有计数的摘要卡，被它引用的卡片仍留在对话里；结论写在最后。一个回答占 7 个容器。

原因在规则：**每次工具调用都直接成为对话里的一行**。ADR-056 O5 当时留下被引用的卡片，是因为在 Turn 进行中把它们折进研报会移走视口里的行（ADR-053 D2）。只要在 Turn 进行中不摆出数据块，这个顾虑就不存在。

## 2. 决定

### D1. Host 按 Turn 判定，模型面和存储不变

Host 在投影线程视图（`conversationItems`）时，按每个 Turn 判定其 widget 与研报怎么出现。判定是对已存记录的纯投影（`src/host/conversation/presentation.ts`），每次投影都重新算：

1. 发出动作的 widget（`choice`、`form`、`confirm_action` 等）是**动作卡**，在 Turn 的任何时刻都显示。
2. 被研报引用（研报某个 source 的 `binding` 为 `{ widgetId }`）的 widget **收进该研报**，只在研报里和研究库里出现。
3. Turn 仍在进行：其余数据块**正在整理**，对话里只有 Turn 的进度行，写明已整理几块；这个 Turn 的研报也等 Turn 结束才出现。
4. Turn 已结束：模型写了研报，剩下的数据块**行内**显示在研报旁边；没写研报时，剩下一两块且每块都是一个已核实的数，就是**数字芯片**（D5）；否则一块**行内**显示，两块以上合成这个 Turn 的**本轮数据**（brief，键 `b<turnId>`），对话里只留一枚芯片。

一个 Turn 的数据块若被更早 Turn 的研报引用，说明这个 Turn 更新了那份研报（D6）：研报原地更新，这个 Turn 只留一行"已更新"。

模型的四个工具（`render_widget`、`compose_report`、`patch_report`、`read_report`）的参数、结果和错误码不变；`widgets`、`reports` 表不变；研究库与线程轮播照旧列出每个已存的 widget 和研报。本轮数据不存储，也不进研究库。

### D2. 一个回答在对话里只留一个对象，放在回复之后

Turn 结束后，它的对象（行内数据块、研报、本轮数据）放在回复之后、它派出的任务之后、确认卡之前；没有回复时留在锚点处。研报与本轮数据在对话里是一枚固定高度的芯片：标题一行，事实一行（类别、块数、数据截至、未加载、已在云端硬盘），按下在右侧面板打开；窄窗为 `Sheet`。研报原有的摘要卡取消。

本轮数据在右侧面板里是一页：每块以标题起头，按自身高度依次排开，整页滚动，块内不滚动；每块的"展开"进入该块原有的图表与数据页。

### D3. 落定后右侧面板自动打开

主对话（不是右侧面板里的线程）在显示时，新落定的研报或本轮数据会在右侧面板打开，前提是窗口不窄于 1100pt（与 inspector 同一门槛），且右侧面板此刻没有显示别的线程的文档。挂载时已在的对象不会打开。

### D4. 高度：动作卡固定，行内按内容

动作卡保留 ADR-053 D2 的固定高度。Host 受理其提交后，卡片收成一行（"✓ 已提交 · 标题"），动作键与 `thread.act` 的幂等不变。行内数据块不固定高度、不在框内滚动：领域图表画布保留其绘制所需的高度（领域插件的 `inlineHeight`），金融卡片、数据表与其余组件按内容高度。

ADR-053 D2 要防的是 `rev` 变化让下方的行跳动。新规则下，数据块在 Turn 结束时一次落定；之后的 `rev` 变化主要发生在右侧面板里的研报上。行内块被跨 Turn 的 `replaces` 改写时可能改变一次高度，这是可以接受的代价。

### D5. 数字芯片：回答是一两个已核实的数

数字只来自数据工具的结果，不来自模型的文字：领域适配器可以给一个绑定快照的**头条数字**（`ReportDomainAdapter.headline`，经 `GenUiRuntime.headline` 读取）。公版的金融装配为 `KpiStrip` 提供：带涨跌的那一项（行情的现价），没有涨跌时只有一项才算；多项而无涨跌的指标条是一张数表，不是一个数。没有动作、只有一个绑定、且快照有头条数字的 widget，其视图条目带 `figure`（名称、代码、值、类别、币种、涨跌、截至）。

Turn 结束且没写研报时，剩下的数据块若只有一两块（`FIGURES_MAX = 2`）且每块都有 `figure`，每块显示为回复下方的一枚数字芯片：名称、值与币种、涨跌（箭头加用户的涨跌色，方向不只靠颜色）、时间；按下在右侧打开它来自的数据块。三个数或数与图混在一起，仍按 D1 合成本轮数据。

芯片**紧跟在回复下方**，不嵌进句子（#3275 待定问题 1）：嵌进句子要让回复文字引用 widget，会改模型面；等确有需要再改。行情快照不带序列，所以芯片没有迷你线；fin-ui 出了数字芯片组件后，由它替换公版的绘制。

### D6. 看板：置顶的研报，跨 Turn 原地更新，对话只报变化

**更新**不新增存储。`patch_report` 不改研报的 Turn 与锚点，研报留在原处更新；重新取数的 Turn 会渲染新的数据块，研报的 source 改为引用它们。所以"Turn T 更新了研报 R"可以从现有记录推出：T 的数据块被 R 引用，而 R 属于更早的 Turn。T 结束后，对话在它的回复后放一行更新（键 `u<turnId>`，"已更新 · 标题"，每份研报一行），按下打开该研报；这些数据块收进研报，不在 T 里另出卡片。只改文字、不取新数据的 patch 不留更新行。

**置顶**是用户在研报面板头部按"加入看板"（#3275 待定问题 3：由用户决定，例行任务不自动置顶）。置顶的研报成为右侧面板标签条最前面的标签（在 ADR-0073 D5 的可关闭页签之前），没有 ✕，标题"看板 · 研报标题"；从面板里"移出看板"取消。每个 Bot 最多 3 份（`BOARD_MAX`），满了就在按钮处说明。置顶按 Bot 保存在本机（NSH `Storage`），不进 Host：它是用户怎么看，不是 Bot 的数据；所以不改 HostStore 的 schema（0.54.0 刚发布 schema 19，改 schema 要用户 Start fresh）。`Start fresh` 会清空置顶，且 Bot、线程或研报已不存在的陈旧置顶会自动清理。代价是换一台电脑不带置顶，手机端也看不到；需要时再进 Host 存储，届时与下一次 schema 变更合并。

### D7. 研报 ↗ 菜单：本机看，分享交给扩展点

研报面板头部（报告页）在"存到…"之后有一个 ↗ 菜单：

- **在浏览器里看**：渲染层生成这份研报的只读网页（与打印用同一份网页，在读者当前的筛选下，但加载时不弹打印框；`VIEW_SCRIPT` 与它的 CSP 哈希），经 `shell.print` 写进本机目录并用默认浏览器打开。不联网，不上传。
- **分享只读链接**、**在手机上继续**：只在 fork 提供 `ReportExtensions.share` 时出现。公版不提供，所以公版菜单只有第一项。

扩展点只拿到**研报的快照**：标题、rev、那份只读网页（`ReportShareSnapshot`）；没有 Bot、线程、对话、密钥或别的研报。fork（如 AiphaBee）把网页存到自己的 Worker，回一个 `https:` 地址。交网页而不是数据，是因为网页自带渲染，fork 的 Worker 只要存和发，不用再实现一遍 gen-ui。

上传前一定先问：选了分享项后，对话框写明"这份研报，约 N KB，会上传到 {destination}。对话、密钥和其他研报不会上传。"，按"上传"才发。大小是那份网页的 UTF-8 字节数；destination 由扩展点给出。分享成功后，链接给复制按钮；手机给二维码（`QrCode`）加链接。

Host 侧是 `thread.shareOffer`（扩展点的 destination 与 targets；公版答 `{ destination: null, targets: [] }`）和 `thread.share`（`botId`、`itemKey`、读者看到的 `rev`、target、标题、网页）。研报已不在、rev 变了、target 没提供、destination 为空或网页超过 4 MiB 时答 `invalid_params`，什么都不发；扩展点失败或回的不是 `https:` 地址答 `method_failed`。两个方法只在桌面端，不开给远程和手机。

## 3. 对下游的限制与不变量

| 限制 | 保护的不变量 | 下游怎样在限制内做同样的事 |
| --- | --- | --- |
| `ReportExtensions.share` 只接收 `{ target, snapshot: { title, rev, html } }`，且必须由用户确认披露对话框后才发送 | 未经用户逐次确认不发生云端上传；对话记录、密钥、Bot/线程元数据和其他研报不会随分享外泄 | 在 `ReportExtensions.share` 里把自包含 HTML 存入自己的静态存储 / Worker，并在对话框的 `destination` 中标明真实去向 |
| `thread.shareOffer` 与 `thread.share` 仅开放桌面端，对远程与手机端拒绝（`remote_method_forbidden`） | `html` 由桌面渲染层生成（含 `fin-ui` SVG），远程与手机端不能向 fork 的上传 Worker 注入任意 HTML 或绕过桌面披露弹窗 | 手机端继续阅读走桌面生成的 `target: 'phone'` 二维码 / `https:` 链接，或直接用 `thread.report` 读摘要 |
| 单页上限 4 MiB、`rev` 必须匹配当前存储版本、返回地址必须为 `https:` | 防止陈旧版本误传、超大载荷滥用上传出口以及非加密或 `javascript:`/`file:` 链接被展示和扫码打开 | 保持只读页内联 SVG 与样式在 4 MiB 内；在 Worker 侧返回 `https:` 只读地址 |
| 被研报收编仅认 `{ widgetId }` 绑定；头条数字仅取 `ReportDomainAdapter.headline(snapshot)` | 对话收编与数字芯片的数据来源可追溯到 Host 已核实快照，不信任模型自由文本中的数字 | 自定义 report source 使用 `{ widgetId }` 绑定以自动收编；自定义领域块实现 `ReportDomainAdapter.headline` 以启用数字芯片 |

## 4. 不在本 ADR

- 版本历史（看板的"它怎么变过来的"）：需要按 rev 记录时间与 Turn，即新表与 schema 变更；随下一次 schema 变更做。
- 数字芯片嵌进句子、迷你线：见 D5。
- 判定逻辑移入 `gen-ui-host`：等 gen-ui 发版。移入时，本 ADR 的规则是其行为规格，公版删除 `presentation.ts`，不留两份；`headline` 随 fin-ui 的数字芯片组件移入 fin-ui。

## 5. 后果

- 对话的行数随回答数增长，不再随工具调用数增长。
- 研报引用的卡片不再在对话里重复。
- 例行任务刷新研报时，对话只多一行"已更新"，不再堆新卡。
- 下游 fork（如 AiphaBee）不需要改动即可获得新呈现；自定义的 report source registry 若不用 `{ widgetId }` 绑定，其引用的卡片不会被收编，仍以行内或本轮数据出现。
- 研报的分享只有一个口子：fork 实现 `ReportExtensions.share`（AiphaBee 接自己的 Worker 和 aiphabee.com），公版不上传任何东西。
