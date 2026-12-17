---
schemaVersion: archcontext.adr/v1
title: "Fork 自有页面与预备对话：thread.prepare、brand pages 与 product.call"
decidedAt: 2026-12-17
appliesTo:
  - capability.desktop.desktop-bot-app
  - component.desktop.bridge
  - component.desktop.nsh-app
  - component.desktop.host
---

# ADR-0091：Fork 自有页面与预备对话

> **来源**：下游需求 [aimpact-inc/byok-sdk#3290](https://github.com/aimpact-inc/byok-sdk/issues/3290)（侧栏产品页面与 Host 扩展数据通道）、[#3291](https://github.com/aimpact-inc/byok-sdk/issues/3291)（在窗口里打开 Bot 对话并预填消息）。两者一起进 **Bridge 35**。

## 1. 背景

白标产品（如 AiphaBee）有自己的账户对象，主人要在对话之外浏览和操作：例如云端同步下来、只能在本机跑的"选股规则"。今天要加这样一页只能改上游文件：`Route` 是封闭联合，侧栏写死，渲染层也没有办法读 fork 的 Host 数据（`createExtensions` 的组合项只面向模型）。

另一半是"在电脑上运行"：产品网页经配对的远程通道发起一次本机运行。远程 bridge 只开放 `thread.open` / `thread.send`，后者立刻花掉主人的模型额度，窗口也不会出现；主人看不到要跑什么，也没有机会改。

## 2. 决定

### D1. `thread.prepare`：一个动作，选 Bot、开线程、填输入框、把窗口带到前面

`thread.prepare { requestId, botId, threadId?, newThreadTitle?, text, send? }`：

1. 线程是 `threadId`（必须属于这个 Bot）、以 `newThreadTitle` 新开的线程（在 `requestId` 下开，重试不重复开），或都不给时的 `main`。两者都给答 `invalid_params`。
2. 不带 `send: true` 时**什么都不发**：Host 推 `thread.prepared { botId, threadId, text, sent: false }`，渲染层把窗口带到前面、打开这条线程，把 `text` 放进它的输入框。
3. 带 `send: true` 时就是一次以 `requestId` 为键的 `thread.send`；Host 同样推 `thread.prepared`（`sent: true`），窗口带到前面、打开这条线程，输入框不动。
4. 输入框里已有主人没发出的草稿时**两者都留**：预备的文字接在草稿下面，中间空一行。不问、不覆盖（#3291 验收 3）。起始任务（DESIGN.md §31）仍然替换草稿。
5. 系统不让应用抢焦点时（窗口 500ms 后仍在别的窗口后面），弹一条系统通知（标题 Bot 名，正文是那段文字），按下回到这条线程；同时请求注意（Dock 跳动、任务栏闪烁）。

`thread.prepare` 只在桌面端：远程 bridge 不列出它（`LOCAL_SETUP_HINTS` 为 `desktop`），手机也没有。远程客户端要预备对话，走 fork 声明为 `remote: true` 的产品方法（D2），由 fork 决定开不开。

### D2. `brand/ui.ts` 的 `pages` 与 `product.call`

**页面**：`BrandUi.pages` 是 fork 的页面列表，每项 `{ id, label, icon, render }`：`id` 为小写字母、数字和 `-`，不重复；`label` 是 `brand/locales` 里的翻译键，既是侧栏行名也是页面标题；`icon` 是 Lucide 图标名；`render` 返回页面内容。侧栏在"全部"下面、Bot 列表上面按顺序列出这些行；路由加 `{ mode: "page", page: id }`，中间栏像设置页一样排版（标题 + 内容，`max-w-3xl`），右侧面板收起。公版不给 `pages`，界面不变。启动时校验，写错直接报错。

**数据通道**：`extensions/host.ts` 的组合项加 `productMethods: ProductMethodsExtension[]`，每项 `{ extensionId, methods: { [name]: { handler, remote? } } }`。`extensionId` 与 `confirmableExtensions` 同规则（小写、不用保留前缀 `byok` `host` `system` `watch` `k8` `rule` `bot` `remote`、不重复）；方法名 `[a-z][A-Za-z0-9]*`。Host 启动前校验，写错拒绝启动。

页面只经一个 bridge 方法 `product.call { extensionId, method, params? }` 调用这些方法：未声明的答 `invalid_params`，方法抛错答 `method_failed`。`handler(params, context)` 拿到：

- `caller`：`desktop` 或 `web`；
- `signal`：Host 关闭时中止；
- `prepareConversation(input)`：即 D1 的 `thread.prepare`。

**远程**：`product.call` 列在远程 bridge 上，但只有声明 `remote: true` 的方法能被 Web 中继调用，其余答 `remote_method_forbidden`；手机永远不能调用（`PHONE_EXCLUDED_SETUP_HINTS`）。这样产品网页的"在电脑上运行"就是一个 `remote: true` 的产品方法，里面调 `prepareConversation`。

渲染层的入口在 `nsh-app/src/store/product.ts`：`callProduct(extensionId, method, params?)` 与 `prepareConversation(input)`。

### D3. 不变量与下游怎么做

- **凭据不进渲染层**：产品方法在 Host 里跑，只回 JSON。页面要用产品账户的数据，由产品方法在 Host 里用它自己的凭据去取。
- **远程默认关**：方法不声明 `remote: true`，Web 中继就调不到；手机一律调不到。要让网页发起本机运行，fork 显式声明一个远程方法，并在方法里决定是 `send: true` 还是只预备。
- **花额度要主人看见**：预备默认不发；`send: true` 也会把窗口带到这条线程。

## 3. 影响

- Bridge 34 → 35：新增 `thread.prepare`、`product.call` 与推送事件 `thread.prepared`。JS Host 与 Rust shell 一起升级。
- `HostStore` schema、K8 格式、wire 版本不变。
