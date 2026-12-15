---
schemaVersion: archcontext.adr/v1
title: "一问一物：桌面对话里生成式 UI 的呈现由 Host 按 Turn 判定"
decidedAt: 2026-12-15
appliesTo:
  - capability.desktop.desktop-bot-app
  - component.desktop.nsh-app
  - component.desktop.host
---

# ADR-0090：一问一物

> **来源**：设计 issue [aimpact-inc/byok-sdk#3275](https://github.com/aimpact-inc/byok-sdk/issues/3275)。
> **修订**：[ADR-053](./ADR-0053-chat-dynamic-widgets.md) D2（固定高度）只保留给动作卡；[ADR-056](./ADR-0056-desktop-dynamic-reports.md) O5（被引用的卡片留在对话里）与 D8 的摘要卡改为本 ADR 的 D2、D3；[ADR-068](./ADR-0068-gen-ui-a2ui.md) D2 的 `card` / `report` 两种准入呈现不变，本 ADR 只决定准入之后对话怎么摆。三份 ADR 的其余裁定不变。

## 1. 背景

一个金融问题（"腾讯这季业绩怎么样？现在贵不贵？"）在公版桌面里得到一串卡片：每次 `render_widget` 落成一张固定高度、内部滚动的卡；`compose_report` 再加一张只有计数的摘要卡，被它引用的卡片仍留在对话里；结论写在最后。一个回答占 7 个容器。

原因在规则：**每次工具调用都直接成为对话里的一行**。ADR-056 O5 当时留下被引用的卡片，是因为在 Turn 进行中把它们折进研报会移走视口里的行（ADR-053 D2）。只要在 Turn 进行中不摆出数据块，这个顾虑就不存在。

## 2. 决定

### D1. Host 按 Turn 判定，模型面和存储不变

Host 在投影线程视图（`conversationItems`）时，按每个 Turn 判定其 widget 与研报怎么出现。判定是对已存记录的纯投影（`src/host/conversation/presentation.ts`），每次投影都重新算：

1. 发出动作的 widget（`choice`、`form`、`confirm_action` 等）是**动作卡**，在 Turn 的任何时刻都显示。
2. 被研报引用（研报某个 source 的 `binding` 为 `{ widgetId }`）的 widget **收进该研报**，只在研报里和研究库里出现。
3. Turn 仍在进行：其余数据块**正在整理**，对话里只有 Turn 的进度行，写明已整理几块；这个 Turn 的研报也等 Turn 结束才出现。
4. Turn 已结束：模型写了研报，剩下的数据块**行内**显示在研报旁边；没写研报时，一块就**行内**显示，两块以上合成这个 Turn 的**本轮数据**（brief，键 `b<turnId>`），对话里只留一枚芯片。

模型的四个工具（`render_widget`、`compose_report`、`patch_report`、`read_report`）的参数、结果和错误码不变；`widgets`、`reports` 表不变；研究库与线程轮播照旧列出每个已存的 widget 和研报。本轮数据不存储，也不进研究库。

### D2. 一个回答在对话里只留一个对象，放在回复之后

Turn 结束后，它的对象（行内数据块、研报、本轮数据）放在回复之后、它派出的任务之后、确认卡之前；没有回复时留在锚点处。研报与本轮数据在对话里是一枚固定高度的芯片：标题一行，事实一行（类别、块数、数据截至、未加载、已在云端硬盘），按下在右侧面板打开；窄窗为 `Sheet`。研报原有的摘要卡取消。

本轮数据在右侧面板里是一页：每块以标题起头，按自身高度依次排开，整页滚动，块内不滚动；每块的"展开"进入该块原有的图表与数据页。

### D3. 落定后右侧面板自动打开

主对话（不是右侧面板里的线程）在显示时，新落定的研报或本轮数据会在右侧面板打开，前提是窗口不窄于 1100pt（与 inspector 同一门槛），且右侧面板此刻没有显示别的线程的文档。挂载时已在的对象不会打开。

### D4. 高度：动作卡固定，行内按内容

动作卡保留 ADR-053 D2 的固定高度。Host 受理其提交后，卡片收成一行（"✓ 已提交 · 标题"），动作键与 `thread.act` 的幂等不变。行内数据块不固定高度、不在框内滚动：领域图表与数据表保留其绘制所需的高度（领域插件的 `bodyHeight`），其余组件按内容高度。

ADR-053 D2 要防的是 `rev` 变化让下方的行跳动。新规则下，数据块在 Turn 结束时一次落定；之后的 `rev` 变化主要发生在右侧面板里的研报上。行内块被跨 Turn 的 `replaces` 改写时可能改变一次高度，这是可以接受的代价。

## 3. 不在本 ADR

- 数字芯片（回答只有一两个已核实的数）：需要 fin-ui 的芯片组件，且要嵌进句子需要回复引用 widget，会改模型面。待 #3275 的待定问题 1 决定。
- 看板（置顶、`patch_report` 跨 Turn 更新、对话只报变化）、研报 ↗ 菜单与上传扩展点：后续 PR。
- 判定逻辑移入 `gen-ui-host`：等 gen-ui 发版。移入时，本 ADR 的规则是其行为规格，公版删除 `presentation.ts`，不留两份。

## 4. 后果

- 对话的行数随回答数增长，不再随工具调用数增长。
- 研报引用的卡片不再在对话里重复。
- 下游 fork（如 AiphaBee）不需要改动即可获得新呈现；自定义的 report source registry 若不用 `{ widgetId }` 绑定，其引用的卡片不会被收编，仍以行内或本轮数据出现。
