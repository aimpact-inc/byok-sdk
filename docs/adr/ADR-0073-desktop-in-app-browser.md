---
schemaVersion: archcontext.adr/v1
title: 桌面右侧面板内置浏览器：Bot 的 Chrome 出画面，NSH WebView 只显示本机查看页
decidedAt: 2026-12-11
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
  - component.sdk.client-execution
---

# ADR-0073：右侧面板内置浏览器

> **被 [ADR-0095](./ADR-0095-web-sourced-figures.md) 修订 D1**（2026-12-27，[#3614](https://github.com/aimpact-inc/byok-sdk/pull/3614)，尚未实现）：为研报读取网页来源时另开一个空资料、不带登录的会话。Bot 平时上网仍用共用的浏览器资料。

> **[ADR-0090](./ADR-0090-one-answer-one-object.md) 补充 D5**（2026-12-16，[#3275](https://github.com/aimpact-inc/byok-sdk/issues/3275)）：右侧面板顶栏在可关闭页签之前加入用户置顶的看板研报页签（「看板 · 标题」，无 ✕，每个 Bot 至多 3 份）；其余页签顺序与压缩规则不变。

> **来源与追踪**：[#3054](https://github.com/aimpact-inc/byok-sdk/issues/3054)。Owner 2026-12-11 要求在右侧面板直接看网页、不切窗口，人和 Bot 用同一个浏览器，可以从 Chrome 导入登录。
> **签核记录（Owner 2026-12-11）**：
> - 在 NSH WebView、实时画面推流、内嵌 CEF 之间，选「Chrome 画面 + WebView 显示」的结合方案（D1、D2）。
> - 网页作品（ADR-0070）也在这里看（D7）。
> - 网页直接做成面板顶栏的页签，不再多一行；× 只在选中的页签上；标题宽度分档（D5）。
> - 导入卡片的网站列表要能搜索（D6）。
> - 所有 Bot 共用一份浏览器资料（D1），修订 ADR-058 D4。
>
> **修订**：[ADR-052](./ADR-0052-desktop-native-ui-nsh-mixed.md) D2（`webview` 由永久禁止收窄为只给本机查看页）、[ADR-055](./ADR-0055-nsh-badge-and-clipboard-capabilities.md) D1（`capabilities` 集合加一项）、[ADR-058](./ADR-0058-external-effect-tools.md) D4（按 Bot 隔离资料）、D6 与「不采用的方案」中的实时推流、[ADR-0070](./ADR-0070-web-page-artifacts-mcp-apps.md) 的显示位置。四份 ADR 在同一提交里回链本 ADR。
> **证据**：2026-12-11 Mac mini 小样，见 §6。

## 1. 背景

Bot 的线程用 agent-browser 操作网页（ADR-058）。今天人看不到它在做什么，只能事后看 Preview 里的规范 PNG；要自己看网页得切到别的浏览器，登录状态也和 Bot 的浏览器不通。

Claude 桌面版的做法（公开资料）：Electron 里嵌一个真正的 Chromium 页面视图，有自己的持久资料；Claude 用 CDP 控制它；第一次打开时可以按网站从 Chrome、Edge、Brave、Firefox 导入 Cookie（Windows 只能从 Firefox，因为 Chrome 127 起在 Windows 上做了应用绑定加密）。VS Code 内置浏览器公开了同一套实现（`WebContentsView` + CDP 代理 + Playwright，人一动手就打断自动化）。

我们的桌面是 NSH 原生，不是 Electron。可选的路：

| 方案 | 优点 | 不能接受的地方 |
| --- | --- | --- |
| NSH `<WebView>` 直接打开网站 | 原生、清晰 | macOS WKWebView 没有 CDP，Bot 只能注脚本；Google 拦截内嵌 WebView 的登录；没有导入 Cookie 的接口；三个平台三种内核 |
| 内嵌 CEF | 原生、有 CDP | 每个平台多 150–250 MB，自己跟 Chromium 安全更新，与否掉 Electron 的理由相同 |
| Servo / Ladybird | 自有内核 | 2026-11 Ladybird 才出第一个 alpha，只有 macOS/Linux；都撑不起登录真实网站 |
| Bot 的 Chrome 出画面，原生组件显示 | 不开 `webview` | 中文输入法、粘贴、拖放、右键要在三个平台原生各做一遍 |
| **Bot 的 Chrome 出画面，WebView 只显示本机查看页（本 ADR）** | 真 Chrome、完整 CDP、人机同一个浏览器；输入法和粘贴由网页本身处理 | 需要收窄 ADR-052 D2 |

## 2. 决定

### D1. 浏览器就是 Bot 已在用的 agent-browser Chrome

- 上网的只有一个浏览器：Host 按 ADR-058 D1 自动安装的 Chrome for Testing，由效果执行进程里的 agent-browser 托管，Bot 照旧经 CDP 操作。
- 面板显示的就是 Bot 正在用的那个页面，不另开第二个浏览器，也不同步两份登录状态。
- **所有 Bot 共用一份浏览器资料**（Owner 2026-12-11 决定卡）：登录一次，所有 Bot 都能用；导入也只导一次。资料目录由 Host 决定（`<hostStorageRoot>/host/effects/browser/profile`），界面上不出现路径。这条修订 ADR-058 D4 的按 Bot 隔离。
- 一个浏览器、多个页签：不同 Bot、不同线程各开自己的页签，可以并行；改写同一个页签的动作按序执行。页签记录是哪个 Bot、哪个线程打开的（D5 的头像）。
- 需要另一个账号时，人在页签里退出再登录；不再靠「换一个 Bot」隔离账号。

### D2. NSH WebView 只显示 Host 的本机查看页

- `nsh.json` 增加 `"webview": { "hosts": [], "runtimeOrigin": true }`。`hosts` 为空，所以 WebView 不能打开任何外部网站；每个 WebView 的 `allowOrigin` 只放行 Host 本次启动时的查看页地址 `http://127.0.0.1:<port>`。不授予 `input`、`media`。
- 查看页是 Host 自带的静态页面：从 agent-browser 的画面流取 JPEG 帧画到 `<canvas>`，把人的输入转发回去（D3）。帧用原生 base64 解码（`fetch(data:)`/`createImageBitmap` 一类），不在 JS 里逐字节解。流用 `pacing=ack`，默认上限 30 帧/秒；页面静止时不发帧。
- agent-browser 的画面口只接受 `Origin` 与 `Host` 一致的 localhost 连接。Host 在服务端代理这个 WebSocket（服务端连接不带 `Origin`），查看页与代理同源。查看页地址带每次启动随机生成的令牌，Host 只接受带令牌、来自回环地址的连接。
- **保护的不变量**：Shell 进程不渲染、不解析任何外部网页内容。WebView 里只有我们自己的查看页；外部网站只以 Chrome 编码的 JPEG 帧出现，并在 WebView 自己的网页进程里解码，不在 Shell 进程。
- **下游如何在此限制内做同样的事**：要在面板里显示任何网页内容，都由 Host 提供回环页面，再交给同一种 WebView（`hosts: []` + 单个 `allowOrigin`）；不把外部站点加进 `hosts`。

### D3. 输入转发

- 鼠标（按下、松开、移动、滚轮）按最新帧的 `deviceWidth`/`deviceHeight` 换算成 CSS 像素。
- 键盘按 `keyDown`/`keyUp`/`char` 转发；回车和 Cmd/Ctrl+A/C/X/Z 等编辑命令需要在消息里带命令字段（小样实测）。
- 中文输入法：查看页里放一个获得焦点的隐藏 `<textarea>`，`compositionend` 时把上屏文字整段发给页面；输入法候选框由系统显示在查看页上。粘贴取文本整段发送。
- 拖入文件：查看页收到后交给 Host，经 CDP 设置到页面当前的文件输入框。
- 从网页复制：小样里复制落在 Chrome 自己的剪贴板。正式实现由 Host 取回选中文字，查看页在用户按键的同一手势里写入系统剪贴板；做不到时显示「复制」按钮。

### D4. 人和 Bot 交接

- 人在查看页上一动鼠标或键盘，该页的 Bot 操作立即暂停：效果执行进程对这个页面拒绝 Bot 的新动作，直到人按「交还给 Bot」。暂停与交还是 Host 记录的页面状态，查看页和 Bot 读同一份。
- 底部状态条：Bot 在操作时写「「<线程名>」正在操作这个网页」，带「暂停」「我来操作」；人接手时写「你在操作 · 已暂停」，带「交还给 Bot」。
- 线程遇到需要人做的事（登录、验证码、付款确认）时，在对话里发「需要你」卡片并停在该页，不替人输入密码或验证码。
- Bot 正在点的位置用强调色的框和一行说明标出，画在查看页上，不进网页。

### D5. 页签与地址栏

- 没有单独的「浏览器」页签。每个网页是右侧面板顶栏里的一个页签，排在固定的「线程」「Library」图标之后：Bot 头像 + 标题，最后是「+」。没打开网页时顶栏只多一个「+」。
- × 只出现在选中的页签上（悬停时也出现），其他页签不留它的位置。
- 标题宽度分档，放不下时逐档收窄，超出一律以「…」截断，完整标题看悬停提示或「»」菜单：
  1. 选中最宽 160 pt，其他最宽 120 pt（约 7 个汉字）；
  2. 未选中的缩到 80 pt（约 4 个汉字）；
  3. 未选中的只剩头像，选中的保留头像、至少 4 个汉字和 ×；
  4. 再放不下，从最早打开的开始收进「»」菜单。
  「线程」「Library」图标和「+」不参与压缩。数值是起点，实现时按真实面板宽度调整，变更记在 `DESIGN.md` §35。
- 页签下一行是地址栏：后退、前进、刷新、网址、「用默认浏览器打开」、更多。系统 `openUrl` 打开的是默认浏览器，不一定是 Chrome，所以按钮不写 Chrome。「用默认浏览器打开」只开 `https:` 网页，不查 `brand.externalOrigins`：它是人看着网址和网页按下的。这条走 `links.ts` 里单独的入口，`openUrl` 仍只在 `links.ts` 里调用；模型写的链接（聊天 Cmd 点击、卡片链接）照旧过 `externalOrigins`。
- 聊天里的链接默认在面板里打开；Cmd/Ctrl 点击用默认浏览器打开。
- 「浏览器使用」开关（#2882）关掉时，所有网页页签和「+」一起隐藏。

### D6. 从常用浏览器导入登录

- 第一次打开新网页时显示卡片「保持你在常用网站的登录」：选来源浏览器 → 网站列表（上方有按网站名或域名过滤的搜索框，显示总数）→ 勾选后导入。邮箱、银行、登录服务商单独列在前面，默认不勾；其余默认勾选，有「全不选」。
- 来源：macOS 与 Linux 上的 Chrome、Edge、Brave、Chromium、Firefox；Windows 上只有 Firefox（Chrome 的应用绑定加密不允许别的程序解开 Cookie），Windows 用户也可以直接在面板里登录，登录后一直保留。
- macOS 读 Chromium 系浏览器的 Cookie 需要钥匙串里的「<浏览器> Safe Storage」，系统会弹一次询问，卡片提示「点允许就行」。解密在独立的辅助进程里做，Host 只拿到所选网站的 Cookie，经 CDP `Network.setCookies` 写进 D1 的资料目录，不另存文件。
- 不用 agent-browser `--auto-connect` 连用户正在用的 Chrome：Chrome 136 起默认资料不允许开远程调试口，要用户带参数重启，普通人做不到。不用 `state save` 文件：登录令牌会明文落盘。
- 「设置 › 浏览器和电脑」增加「导入登录」「清除浏览器数据」两行。

### D7. 网页作品在同一处打开（修订 ADR-0070 的显示位置）

- 网页作品卡片和 Library 的主按钮「打开」在面板里开一个网页页签；第二个按钮「用默认浏览器打开」保持 ADR-0070 的静态外壳 + `open_path`。渲染层只改 `store.ts` 的 `openPage` 一个函数与卡片按钮文字（`DESIGN.md` 网页作品卡片一节）；轮播和 Library 已经经 `pressArtifact → openPage`，不用改。
- 模型写的页面不能进入带登录的资料（ADR-0070 D6）：网页作品在单独的干净会话里打开（临时空资料，没有任何登录），页签上注明「网页作品 · 不带你的登录」。Bot 查看、检查自己写的页面也在这个干净会话里。
- 页面由 Host 回环路由提供（ADR-0070 O1 (b)），内容就是同一份外壳 HTML，ADR-0070 的 CSP 与 iframe 沙箱照样生效（`connect-src 'none'`，页面调不到回环地址和 Host）。地址带一次性令牌，只对一个 `botId`/`pageId`/版本有效，用过即失效；回环路由与 D2 的查看页不同源。
- 浏览器页签落地之前，网页作品仍只在默认浏览器中打开。
- **一期收口裁定（[#3129](https://github.com/aimpact-inc/byok-sdk/issues/3129) 2026-12-12、[#3039](https://github.com/aimpact-inc/byok-sdk/issues/3039) 2026-12-15）**：Mac 真实打包验收通过；Owner 裁定本项 D7（在右侧面板无登录干净浏览器页签打开网页作品）延后出一期，当前 `openPage` 维持在系统默认浏览器中打开。

### D8. 平台差异

- macOS：WKWebView，页面在自己的进程里，进程退出时 WebView 报 `ERR_NSH_WEBVIEW_TERMINATED`，查看页重新加载即可。
- Windows：WebView2 是盖在 NSH 内容上的子窗口，NSH 画的菜单和弹层会被它挡住。弹层与网页区域重叠时，先隐藏 WebView、在原处显示最后一帧，弹层关闭后恢复。需要系统已有 WebView2 Runtime（Windows 10/11 自带）。**一期收口裁定（[#3129](https://github.com/aimpact-inc/byok-sdk/issues/3129) 2026-12-12）**：Mac 真实打包验收通过；Windows WebView2 弹层重叠时的最后一帧静态回退延后出一期。
- Linux：WebKitGTK 6.0；系统没有时 WebView 显示占位，此时网页页签不出现，链接用默认浏览器打开。

## 3. 限制与它们保护的不变量

| 限制 | 保护的不变量 | 下游怎样在限制内做同样的事 |
| --- | --- | --- |
| `webview.hosts` 为空，只靠 `runtimeOrigin` 放行 Host 本次的回环地址；不授予 `input`、`media` | Shell 进程与 WebView 都不加载外部网站；外部网页只以像素出现 | 需要显示网页内容时由 Host 提供回环页，交给同一种 WebView |
| 查看页的连接必须带本次启动的随机令牌，只接受回环地址 | 本机其他程序或网页不能借查看页操作 Bot 的浏览器 | 新的本机页面一律走 Host 的令牌校验 |
| 人接手期间拒绝 Bot 对该页的新动作 | 人在操作时 Bot 不会同时输入，不会替人填密码 | 线程需要人时发「需要你」卡片并等待交还 |
| 模型写的页面只在干净会话里打开 | 模型写的脚本碰不到用户的登录 | 新的模型生成内容同样用临时空资料 |
| Cookie 只经辅助进程解出所选网站，直接写进浏览器资料 | 不新增明文令牌文件，Host 不持有整库 Cookie | 其他导入来源也走同一辅助进程与 CDP 写入 |

## 4. 后果与验收

- `capabilities` 集合变化：`scripts/nsh.mjs` 的 `DECLARED_CAPABILITIES`、`nsh-app/capabilities.expected.json` 与 `verifyCapabilitiesAgainstGolden` 在实现 PR 里同步加入 `webview`，并断言 `hosts` 为空、`runtimeOrigin` 为真、`input` 与 `media` 不授予。
- Bridge：网页页签列表、打开/关闭/导航、暂停与交还、导入来源与网站列表、导入执行，作为一个 `browser` 域进入当期的 Bridge 版本（一个版本号一次发布）。
- 验收（macOS 必做，Windows/Linux 冒烟）：查看页加载；滚动与视频 ≥ 25 帧/秒、帧龄中位数 < 50 ms；拼音输入上屏、粘贴、回车与 Cmd/Ctrl 快捷键；人接手后 Bot 动作被拒；Chrome 导入后在面板里直接是登录状态；网页作品在干净会话里打开且看不到登录；浅色/深色截图。
- 小样里没做完的两项（手动拼音输入、浅色/深色截图）转为上面的验收项。

## 5. 不采用的方案

- **NSH WebView 直接打开网站。** Bot 在 macOS 上没有 CDP；Google 登录被拦；与 Bot 的 Chrome 是两份登录。
- **人浏览时用 WebView、Bot 操作时换成 Chrome。** 两个浏览器、两份登录，切换时状态对不上。
- **内嵌 CEF。** 体积与安全更新负担，与否掉 Electron 的理由相同。
- **原生组件显示画面帧。** 能不开 `webview`，但输入法、粘贴、拖放、右键要三端原生各做一遍；而且帧要在 Shell 进程里解码，比在 WebView 的网页进程里解码更差。
- **`--auto-connect` 连用户自己的 Chrome，或 `state save` 文件。** 见 D6。

## 6. 小样证据（2026-12-11，Mac mini，代码未入库）

- 设置：agent-browser 用临时持久资料、固定画面口，打开 Hacker News 与视频页；本机小服务 `127.0.0.1:9482` 提供 `viewer.html` 并在服务端代理画面 WebSocket；查看页 `pacing=ack`，把帧画到 `<canvas>`，转发鼠标、滚轮、键盘，隐藏 `<textarea>` 在 `compositionend` 时发送输入法上屏文字；NSH 测试应用只有一个 `<WebView src="http://127.0.0.1:9482/viewer.html" />`。
- 权限：`"webview": { "hosts": [], "runtimeOrigin": true }` + `allowOrigin="http://127.0.0.1:9482"` 能加载并收到帧；去掉 `runtimeOrigin` 被拒（`ERR_ACCESS_DENIED … add 127.0.0.1 to capabilities.webview.hosts`）；`hosts: ["127.0.0.1"]` 也能加载，但放开了本机所有端口，故不用。不需要 `input`。
- 速度：上限 30 帧/秒时滚动与视频都是 28–29 帧/秒，上限 60 时 54 帧/秒；帧龄中位数 10–14 ms，95 分位通常 < 30 ms；页面静止不发帧，几乎不占 CPU；滚动时 Chrome 约占单核 40%，WebView 约 10%。帧必须用原生 base64 解码，JS 逐字节解码会卡死页面。
- 输入：字母、退格、方向键、滚轮可用；回车与 Cmd+A/C/X/Z 需在消息里加命令字段，加上后可用；输入法上屏文字与粘贴文字 10/10 完整到达；网页内复制落在测试 Chrome 自己的剪贴板；拖入文件能到查看页，转发上传未做。
- 未做：在 NSH 窗口里手动打拼音、浅色/深色截图（Mac 锁屏），转为 §4 验收项。
