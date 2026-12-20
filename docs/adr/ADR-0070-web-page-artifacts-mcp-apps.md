---
schemaVersion: archcontext.adr/v1
title: 网页 Artifact：MCP Apps 格式、Host 保存版本、在默认浏览器中打开
decidedAt: 2026-12-11
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
---

# ADR-0070：网页 Artifact

> **来源与追踪**：[#3039](https://github.com/aimpact-inc/byok-sdk/issues/3039)。Owner 2026-12-11 问「有没有开源的类似 Claude Artifacts 的方案可以参考加到 Byok 里」。调研结论见 §1 与 §8。
> **签核记录**：
> - Owner 2026-12-11 裁定显示位置：**在默认浏览器中打开**，不在 NSH 内嵌 WebView，不放宽 [ADR-052](./ADR-0052-desktop-native-ui-nsh-mixed.md) D2。
> - Owner 同日同意网页 Artifact 与 dynamic widget（gen-ui，ADR-068）的 NSH 模块分开（D1）。
> - Council 第 1 轮（2026-12-11，Carbon，`b041e3c6a`）：Go with conditions。七项阻断已并入本稿：外壳 CSP 对 `srcdoc` 的继承（D5）、MCP 1 MiB 帧上限（D2）、导出与打开的 bridge 权威（D5、D7）、条目 key 前缀冲突（D4）、缩略图不能复用 Bot 的浏览器会话（D6）、`readOnlyToolsets` 已移除（D3）、MCP Apps 握手字段（D5）。评审全文不入库。
> - Owner 2026-12-11 按建议裁定 §6 的 O1–O4。
>
> **被 [ADR-0073](./ADR-0073-desktop-in-app-browser.md) 修订（2026-12-11，Owner 同日要求网页作品也在内置浏览器里看）**：卡片与 Library 的主按钮「打开」改为在右侧面板的网页页签里打开，在不带任何登录的干净会话里，页面由 Host 回环路由加一次性令牌提供（本 ADR O1 (b)）；「用默认浏览器打开」保留为第二个按钮。浏览器页签落地之前仍只在默认浏览器中打开。见 ADR-0073 D7。
> **一期收口裁定（[#3129](https://github.com/aimpact-inc/byok-sdk/issues/3129) 2026-12-12、[#3039](https://github.com/aimpact-inc/byok-sdk/issues/3039) 2026-12-15）**：Mac 真实打包验收通过；Owner 裁定将 ADR-0073 D7（在右侧面板无登录干净浏览器页签打开网页作品，取代系统默认浏览器）延后出一期，当前 `openPage` 维持在系统默认浏览器中打开。
>
> **D8 新增（Owner 2026-12-20，[#3384](https://github.com/aimpact-inc/byok-sdk/issues/3384)）**：网页 Artifact 分两种模式。用 claude.ai 登录的 Claude 用它自带的 `Artifact` 工具，完成后 Host 把 HTML 存进同一个作品库；其他模型仍用 D3 的三个工具。
>
> **承接**：ADR-052 D2（禁止 `webview`）、[ADR-056](./ADR-0056-desktop-dynamic-reports.md) D18（把自带样式的 HTML 交给浏览器）、[ADR-058](./ADR-0058-external-effect-tools.md)（截图在执行进程内重编码）、[ADR-068](./ADR-0068-gen-ui-a2ui.md)（A2UI 生成式 UI；§5 回链本 ADR）。
>
> 本文对现有实现的陈述以 `main @ af9f2eb` 为基线，与代码不一致时以代码为准。

## 1. 背景

Claude Artifacts 让模型写一个完整的网页或小应用（计算器、流程图、幻灯片、交互演示、小游戏），在沙箱里预览，保留每个版本，可以分享。

公版桌面应用今天有：
- A2UI 卡片与研报（ADR-068）：原生渲染，数字由 Host 核实，带 `rev` 与跨 Turn 修改。
- Library 与轮播（#2733）、CSV 导出（ADR-056 D17）、打印成 HTML 交给浏览器（ADR-056 D18）。
- fin-ui 金融组件。

缺的是**模型自由写的页面**，以及把它交给别人看。

调研（2026-12-11）的结论：
- 开源的同类产品都是网页聊天应用，在 iframe 里跑模型写的代码：LibreChat（MIT，Sandpack，需要打包服务器）、Vercel Chat SDK（Apache-2.0）、E2B Fragments（Apache-2.0，云端 microVM）、Open WebUI（自定义许可，有品牌条款）、LobeChat（LobeHub 社区许可）。NSH 进程内禁止 WebView，这些都不能直接搬。
- 值得采用的是协议：**MCP Apps**（SEP-1865，规范 `2026-01-26`，`@modelcontextprotocol/ext-apps` 2.0.4，MIT）。资源类型 `text/html;profile=mcp-app`，宿主与页面之间是 `ui/*` 的 postMessage JSON-RPC。Claude、ChatGPT、VS Code、Goose 等已支持。
- 浏览器本身是最成熟的沙箱；ADR-056 D18 已经用「写一份自带样式的 HTML，交给默认浏览器」交付打印。

## 2. 决定

### D1. 两档，各管各的

| 档 | 用途 | 渲染 | 数字 |
|---|---|---|---|
| A2UI 卡片与研报（ADR-068） | 行情、财报、估值等已核实数据 | NSH 原生 | Host 绑定，可追溯 |
| 网页 Artifact（本 ADR） | 自由页面与小应用 | 用户的默认浏览器 | 模型写的，标明「AI 生成，数据未核实」 |

- 网页 Artifact 不进 A2UI 目录，不经 ADR-068 的 Host 绑定 profile，也不能引用（cite）研报块。
- 需要已核实数据的场景仍用 A2UI；模型工具说明里写明这一分工。
- 代码分开（Owner 2026-12-11）：页面规格与外壳生成器在 `examples/desktop-bot-app/src/pages/`，Host 服务在 `src/host/pages/`，渲染层在 `nsh-app/src/features/conversation/pages/`。不放进 widgets、reports 或 gen-ui 的模块，不复用它们的条目与存储类型。

### D2. 格式与上限

- 一个页面版本是一份自包含的 HTML，按 MCP Apps 的 UI 资源处理：`mimeType` 为 `text/html;profile=mcp-app`。
- 第一期内容类型：HTML（含内联 SVG、内联脚本与样式）。Markdown 与 Mermaid 不单列，模型直接写 HTML。React 见 §5。
- 上限：
  - 单个版本至多 **512 KiB**（UTF-8）。工具参数走 MCP stdio，单行上限是 1 MiB（`packages/client/src/mcp-server/index.ts:105`、`packages/client/src/mcp/frame-limit.ts:7`），超过会直接断开会话，拿不到校验错误；512 KiB 给 JSON 转义留出余量。
  - 每个页面至多 50 个版本；每个 Bot 至多 100 个页面、合计 50 MiB。到上限时 fail closed，错误码说明哪一条。
  - 页面文件进入 Host 存储目录，会随更新前快照一起复制，所以总量必须有界。
- 页面不能声明外部来源：模型写的页面一律使用 D5 的 CSP。`_meta.ui.csp` 与 `_meta.ui.permissions` 在模型通道上不收。

### D3. 模型面：三个工具，独立 toolset

- `create_page({ title, html })`：新建页面，返回 `{ pageId, version: 1 }`。
- `update_page({ pageId, baseVersion, edits | html, note? })`：`edits` 是查找替换数组（每项 `{ find, replace }`，`find` 在 `baseVersion` 中必须恰好出现一次），或整份 `html`。`baseVersion` 不是当前版本时拒绝。成功后版本加一，返回 `{ pageId, version }`。
- `read_page({ pageId? })`：给 `pageId` 返回当前版本的 HTML 与版本号；不给时列出本 Bot 的页面（id、标题、当前版本）。后来的 Turn 没有旧 HTML，靠它才能写出唯一的 `find`，与 `read_report` 同理（`src/host/widgets/mcp-server.ts:56-59`）。
- 三个工具是一个独立的 Host 保留 toolset（`byok-desktop-pages`），经 `hostReservedToolsets` 登记，与 widget toolset 分开。访问规则按工具设：`read_page` 为 `read`，`create_page` 与 `update_page` 为 `write`、`allow`（做法同 `src/host/compose.ts:523-530`）。所以 Bot 的 `main` 只能读页面，写页面在线程里做（Owner 2026-12-07 Bot 模型）。
- 每个 Turn 至多 4 次写。

### D4. 存储与版本

- `store.sqlite` 只存元数据：页面一行（`pageId`、`botId`、`threadId`、标题、当前版本），版本一行（版本号、字节数、`note`、时间）。
- 每个版本的外壳文件（D5）由 Host 写到 `<hostStorageRoot>/host/pages/<botId>/<pageId>/v<version>.html`，写入后不再改动。旧版本全部保留，到 D2 上限后拒绝新版本，由模型新建页面。
- transcript 中新增条目 kind `page`，key `g<pageId>`（`p` 已被 `PromptItem` 占用，`src/host/conversation/view.ts:362`）。卡片显示标题、版本号、「在浏览器中打开」与「AI 生成，数据未核实」，固定高度（ADR-053 D2）。
- Library 新增「页面」分类，列出页面与版本；打开任一版本都走 D5。

### D5. 在默认浏览器中打开（Owner 2026-12-11 裁定）

**Bridge**（每个发布至多升一次：0.52.0 发布的是 30，main 已是 31，新方法并入 31，不再升）：

```ts
type PageRef = { botId: string; pageId: number; version?: number };
'shell.openPage': { params: PageRef; result: { path: string } };          // 渲染层 → 壳层
'shell.savePage': { params: PageRef; result: { path: string } | null };   // 渲染层 → 壳层，取消为 null
'bot.pageFile':   { params: PageRef; result: { path: string; name: string } }; // 壳层 → Host（shellToHost）
```

- 壳层收到 `shell.openPage` 或 `shell.savePage` 后，先经 `bot.pageFile` 向 Host 取外壳文件的绝对路径，再用 ADR-056 D18 的 `open_path` 打开，或经原生存储对话框复制出去。做法同 `shell.openMemory` → `bot.memoryFile`（`native/byok-shell/src/router.rs:192-225`）。
- 渲染层只传 `PageRef`，不传 HTML，也不能指定路径。`shell.saveFile` 不变，仍只存 CSV。
- 同步更新 `native/byok-shell/tests/contract.rs` 与 `src/host/connect/remote-bridge.ts` 的方法表。

**外壳文件**是 Host 生成的最小 MCP Apps 宿主，模型的 HTML 只作为数据嵌在里面：

- 外壳的 CSP：`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'`。
  - 不用脚本哈希：`srcdoc` 文档继承父文档的 CSP，哈希策略会让页面里的脚本全部被拦。
  - 不含 `'self'`：`file://` 下 `'self'` 会匹配本地文件。
- 外壳带 `<base href="about:blank">`，`srcdoc` 继承它，页面拿不到本地路径。
- 模型 HTML 以 JSON 内嵌，`<`、`>`、`&`、U+2028、U+2029 一律转义成 `\u` 形式，不能闭合外壳的 `<script>`。
- 宿主脚本把页面装进 `<iframe sandbox="allow-scripts" srcdoc=…>`：没有 `allow-same-origin`，页面是不透明源；没有 `allow-top-navigation*`、`allow-popups*`、`allow-forms`。`frame-src 'none'` 由页面继承，页面不能再开子框架或自己跳走。
- 页面最前面插入一段宿主脚本，删去 `RTCPeerConnection` 及其带前缀的变体。CSP 管不到 WebRTC 的 ICE/STUN，页面又开不出新的框架去取回构造函数，这一段让外带通道只剩无法删除的残余（§4）。
- MCP Apps 握手（规范 `2026-01-26`）：
  - 回应 `ui/initialize`，返回 `protocolVersion: "2026-01-26"`、`hostInfo`、`hostCapabilities`（不含工具调用与消息）、`hostContext`（`platform: "desktop"`、主题、语言、显示模式 `inline`）。
  - 接受 `ui/notifications/initialized` 与 `ui/notifications/size-changed`。
  - 第一期不实现的请求（`tools/call`、`ui/message`、`ui/open-link`、`ui/update-model-context`、`ui/request-display-mode`）回 JSON-RPC `-32601`，页面不会挂起。
  - `file://` 外壳与沙箱页面的源都是 `"null"`：宿主只按 `event.source === frame.contentWindow` 认消息，回包目标用 `"*"`。
- 外壳上方是一条固定说明：页面标题、版本、「AI 生成，数据未核实」。
- 同一份外壳文件就是导出物（D7）。
- 不改 ADR-052 D2：NSH 进程不渲染 HTML，`nsh.json` 与 `capabilities.expected.json` 不变；模型写的代码只在用户浏览器的沙箱里运行。

### D6. 缩略图：第一期不做

- 第一期卡片与 Library 用通用页面图标。
- Bot 的 agent-browser 会话不能用来截图：它禁止 `file://`（`src/effects/runner/browser.ts:122`），而且带着用户授权站点的登录状态（ADR-058 D4）。
- 以后要做时，在 `byok-effects-runner` 里用独立的临时空 profile 起无头浏览器截图，按 ADR-058 重编码，另行裁定。

### D7. 分享

- 导出：「存为文件…」走 `shell.savePage`，存下 D5 的外壳文件，单个 `.html`，任何浏览器都能打开，不依赖网络。
- 发布到网址见 O4。

### D8. Claude 的原生模式（Owner 2026-12-20 裁定）

- 线程里的 Turn 由 Claude 执行、且用 claude.ai 登录（`subscription`）时，适配器打开 Claude Code 自带的 `Artifact` 工具。页面先发布到用户自己的 claude.ai 账号（默认仅本人可见），Host 再把同一份 HTML 存成 D4 的页面版本。存下之后，任何模型都能用 D3 的工具继续改。
- 只收单个自包含的 `.html` 文件。官方模板（Dashboard、Slides、Whiteboard）没有本地文件，存不下来，发布前就拒绝，并告诉 Claude 改写成普通网页。
- 先问后发：发布前 Host 检查 D2 的上限、每个 Turn 的写入次数，以及带 `src` 的脚本。作品库存不下的页面不会发布。Host 保存的就是检查过的那份内容。
- 用不了原生模式的 Claude 任务（其他登录方式，或 Bot 的 `main`）会被禁用 `Artifact`，即使用户自己的 Claude 设置打开了它。用户自己给 Claude 加的连接器与 MCP server 不在此列。
- 同一网址再次发布，存成同一页面的新版本；该页面满 50 个版本后另存为新页面。网址写在版本文件旁边的 `claude-artifact-url`，不进 `store.sqlite`：加一列会让所有用户重新开始。`read_page` 返回 `artifactUrl`。
- `update_page` 只改本地页面，claude.ai 上的那份不变。要两边一致，由 Claude 用该网址再发布一次。
- D5 的外壳与 CSP 不变。Claude 页面常用的 Google Fonts 在本地被拦，退回系统字体。
- 512 KiB 上限不变：再大的页面，`read_page` 一次传不回来，其他模型就改不了。
- `CLAUDE_CODE_ARTIFACT=1` 没有写进 Claude Code 的公开文档（2.1.353 实测有效）。以后失效时工具不再出现，Claude 改用 D3 的工具。

## 3. 对现有决定的处置

- ADR-052 D2：不变。
- ADR-056 D17：不变，`shell.saveFile` 仍只存 CSV。D18：不变；`shell.openPage` 复用它的 `open_path`。
- ADR-068 §5：A2UI 的 `McpApp` 组件仍不在 A2UI 内渲染；MCP Apps 内容由本 ADR 承接（已回链）。

## 4. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| 模型写的 HTML 不进 NSH 进程，只在浏览器的不透明源 iframe 里运行 | NSH 的能力边界（ADR-052 D2）；Host 与凭据不暴露给模型代码 | 要在 App 里显示，用 A2UI 组件；要交互页面，用网页 Artifact |
| 页面没有外部来源与额外权限，渲染层不传 HTML | 页面拉不到远程脚本，常规网络请求发不出去；导出的内容只来自 Host | 需要的库与数据直接内联进 HTML；需要实时数据时用 A2UI 或等 O1 (b) |
| 带「AI 生成，数据未核实」提示，不能引用研报块 | 用户能分清已核实数据与模型写的数字 | 已核实数据走 A2UI 与 Host 绑定 |

D8 的页面会离开设备，进入用户自己的 claude.ai 账号；只有 Claude 自己写的那一页会发布，其他模型的页面与 D3 的页面不会。

残余风险，如实说明：浏览器没有统一的开关能关掉 WebRTC 与 DNS 预取。D5 删去了 `RTCPeerConnection`，但不能证明所有浏览器里都没有其他取回途径。页面里用户自己输入的内容，理论上仍可能经 DNS 查询带出。页面里没有凭据，也读不到本地文件。

## 5. 不在本 ADR 内

- React 与 JSX：第二期，用 sucrase（MIT）在 Host 编译，React 等库随应用打包，不走 CDN。另开 ADR 修订 D2。
- 在 NSH 内嵌预览（Owner 2026-12-11 未选）。
- 缩略图（D6）。
- AiphaBee Web 端的页面显示。

## 6. Owner 问题

裁定（2026-12-11）：O1 (a)、O2 (a)、O3 (b)、O4 (b)，均按「建议」列。

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| O1 | 第一期页面能否回传 | (a) 静态外壳文件，页面不能给 Bot 发消息或调工具；(b) Host 在 loopback 上另起一个只服务页面的监听，用一次性令牌打开，实现 `ui/message` 与 `tools/call` | (a)：零新增端口与令牌，打开与导出是同一份文件。(b) 留作 S3，做时再定令牌与工具允许清单。Carbon 同意 |
| O2 | 模型面 | (a) D3 的三个工具；(b) 只有一个工具，每次传整份 HTML | (a)：小改动不必重传整页，`read_page` 让后来的 Turn 能改旧页面。Carbon 同意并要求加 `read_page` 与 `baseVersion`（已并入） |
| O3 | 已连接的第三方 MCP server 带 `_meta.ui.resourceUri` 的工具结果怎么显示 | (a) 第一期就按 D5 打开；(b) 放到 S3 | (b)：第三方页面通常要外部来源和 `tools/call` 回连，静态外壳里不能用。Carbon 同意 |
| O4 | 发布到网址 | (a) 不做，只导出文件；(b) 发布到用户自己的 Cloudflare 账号 | (b) 作为 S4：用户已有 Cloudflare 连接与 `cf` CLI，复用 watch 的部署路径；公开前用确认卡再确认一次。Carbon 同意 |

## 7. 实施切片

| 切片 | 内容 | 执行 |
|---|---|---|
| S1 | `src/pages/`（规格、上限、外壳生成器）与 `src/host/pages/`（三个工具、存储、`page` 条目、`bot.pageFile`）；壳层 `shell.openPage`、`shell.savePage`；bridge 并入 31 | agy |
| S2 | nsh-app：transcript 卡片、Library「页面」分类与版本列表（浅色与深色截图） | Claude |
| S3 | O1 (b) 回传通道与第三方 MCP Apps（O3） | 另行裁定 |
| S4 | 发布到 Cloudflare（O4 b） | 另行裁定 |

验收：
- Playwright 三个引擎（Chromium、WebKit、Firefox）以真 `file://` 打开外壳：页面脚本运行、`ui/initialize` 握手成功；带 `</script>` 的页面不逃逸；`document.baseURI` 为 `about:blank`；`fetch`、`WebSocket`、`window.open`、`top.location`、子框架跳转都被拒；`RTCPeerConnection` 不存在；未实现的方法回 `-32601`。
- `cargo test`（`native/byok-shell`）与 `scripts/nsh.mjs verify-bundle` 通过，能力集 golden 不变。

## 8. 参考

- [MCP Apps 概览](https://modelcontextprotocol.io/extensions/apps/overview) 与 [规范 2026-01-26](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)
- [LibreChat Artifacts](https://www.librechat.ai/docs/features/artifacts)
- [Vercel Chat SDK Artifacts](https://chat-sdk.dev/docs/customization/artifacts)
- [E2B 开源说明](https://e2b.dev/open-source)
- [Open WebUI 许可](https://docs.openwebui.com/license/)
