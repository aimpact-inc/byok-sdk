---
schemaVersion: archcontext.adr/v1
title: nsh-app 为「要你处理」的事发系统通知（修订 ADR-055 D2）
decidedAt: 2026-12-11
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
---

# ADR-0069：nsh-app 为「要你处理」的事发系统通知（修订 ADR-055 D2）

> **来源与追踪**：Owner 2026-12-11 批准借鉴 Mira 的五项 Bot 体验（第 3 项：系统通知与免打扰）；实现与本 ADR 同在 PR [#3033](https://github.com/aimpact-inc/byok-sdk/pull/3033)。Owner 2026-12-07 要求放宽比普通 agent 需要更严的 ADR 规则。
> **修订对象**：[ADR-055](./ADR-0055-nsh-badge-and-clipboard-capabilities.md) D2「`notifications` 只用于应用图标角标」与 D4 中 `Notifications` 的检查。`capabilities` 集合（ADR-055 D1）不变：`notifications` 已授予。

## 1. 背景

ADR-055 D2 只让 `Notifications.setBadge` 用于角标，理由是应用内容从不出现在通知中心或锁屏上、应用从不弹系统授权框。概览的「待你过目」（DESIGN.md §30）把 Bot 要 Owner 处理的事集中起来，但 Owner 不在窗口前时只有角标数字，看不到是哪个 Bot、哪件事。NSH pin 的 `Notifications` 只能 `show` 标题和正文、`on("press")` 听点击，没有通知内的按钮，所以通知只能把人带回应用，不能在通知里直接批准。

## 2. 决定

### D1. 什么时候发

- 只为「待你过目 › 要你处理」里新出现的一项发一条（问题、确认卡片、步骤审批、其他需要 Owner 的原因、可能卡住的线程）；应用启动后第一次读到的项不发，延后提醒（snooze）的项不发。
- 只在应用的窗口都不在前台时发（`focusedWindow()` 为空）；Owner 在设置 › 通用 › 通知 里可关掉，或设免打扰时段（默认关），时段内不发。
- 第一次有通知要发时才 `requestPermission`；被拒绝则本次运行不再问。

### D2. 通知里可以出现的文字

- 标题：Bot 名称 · 线程标题。正文：这类事的固定说法（「有个问题要你回答」「要你确认一步操作」「等你同意后继续」「需要你」「可能卡住了」）。
- 不出现模型写的内容：问题原文、卡片摘要、审批摘要、回复。它们只在窗口里显示。

### D3. 点通知

- `on("press")` 把主窗口带到前台并打开那个线程；不做别的事，不代 Owner 做任何决定。

### D4. 机械检查

- `Notifications` 仍只出现在 `nsh-app/src/desktop.ts`，以不改名的导入出现；允许 `setBadge`、`requestPermission`、`show`、`on`。`close`、`closeAll`、`permission`、`nsh-extra` `Push` 和应用自带的通知音效仍不用；`show` 只用系统的提示音，Owner 关掉「播放提示音」时传 `silent: true`（2026-12-11 修订，见 D5）。`scripts/nsh.mjs` 的 `verify-bundle` 与 `scripts/nsh.test.mjs` 按此检查。

### D5. 提示音与一直提醒（2026-12-11 修订，Owner 参考 Mira 的通知设置）

- 设置 › 通用 › 通知 加两个开关：「播放提示音」（默认开，关掉时通知静音）和「一直提醒，直到我回来」（默认关）。两者都在通知总开关关掉时停用，也都服从免打扰时段与「窗口在前台时不提醒」。
- 「一直提醒」打开时，新的事项除了发通知，还调用主窗口的 `requestAttention({ critical: true })`：macOS 程序坞图标一直跳、Windows 任务栏按钮一直闪，直到 Owner 把应用带到前台。它不显示任何文字，不涉及 D2 的内容限制。NSH 的通知本身没有「常驻」选项（横幅还是提醒由系统设置决定），所以用这个代替。

### D6. 按紧急程度分级（2026-12-12 修订 D1，#3049）

- 立刻发：挡住两个以上线程的事（这个线程本身，加上排在它后面等它的子线程），或者有到期时间的决定卡（ADR-0082 的 `expires`）。「一直提醒」只用于这类。
- 其他新事项不立刻发，记下来，在本地时间 9:00 和 18:00 各发一条汇总通知：标题是应用名，正文是固定的「有 N 件事等你」，只计到那时仍没处理的事。点它打开概览的「待你过目」。
- 汇总同样服从通知总开关、免打扰时段和「窗口在前台时不提醒」；窗口在前台时，这一轮的汇总作废（Owner 已经看得到收件箱）。汇总时间固定，不做设置。

### D7. 也推到手机（2026-12-12，#3062，Owner 2026-12-11 「全按推荐做」）

- 设置 › 通用 › 通知 加「也推到手机」开关和推到哪里（每个服务一行：标志和名称；没连接的那行是灰的，带「连接」按钮去设置 › 连接）。现在可选飞书、钉钉（ADR-0077 的 `<id>.sendToSelf`，发到 Owner 自己的会话）和微信（试用，见下）；Telegram 以后加在同一列表里。
- 推到手机的就是 D1/D6 那一条：立刻发的事、汇总，各一行「Bot · 线程：固定说法」（汇总是「应用名：有 N 件事等你」）。同样服从通知总开关、免打扰时段和「窗口在前台时不推」；不依赖系统通知权限。
- 「做完了也推」（默认关，手机推送开着才可用）：一个线程从没做完变成「待你过目」或「已完成」时，推一行「Bot · 线程：做完了」。应用启动后第一次读到的不推。
- 推送失败只记日志，不重试：系统通知和收件箱仍然有这件事。D2 的文字限制同样适用：手机上只看得到这一行。
- 微信（试用）走非官方 iLink Bot 协议（`wechat.*`）：在那一行扫码登录，之后 Owner 必须先在微信里给它发一句话（取得 `context_token`）才能推；`sendmessage` 返回成功也无法确认微信侧已送达。
- **修订（2026-12-16–17，[#3223](https://github.com/aimpact-inc/byok-sdk/issues/3223) / [#3246](https://github.com/aimpact-inc/byok-sdk/pull/3246) `0.55.0` / [#3286](https://github.com/aimpact-inc/byok-sdk/pull/3286) `0.56.0`）**：手机推送统一经持久化 `ImPushOutbox`（`imPush.*`）路由，覆盖飞书（`feishu.sendToSelf`）、钉钉企业内部应用机器人（`dingtalkRobot.*`，取代 [ADR-0077](./ADR-0077-desktop-feishu-dingtalk-cli-connectors.md) 原 `dws` 自发消息 `dingtalk.sendToSelf`）、企业微信智能机器人（`wecomRobot.*`，经 `@wecom/cli` 扫码配对）以及微信（试用，`wechat.*`）；结果 `unknown` 永不自动重试；Telegram 仍留后续工作。

## 3. 约束

| 限制 | 保护的不变量 | 下游怎样在限制内做同样的事 |
| --- | --- | --- |
| 通知只写 Bot、线程标题和固定的事由，不写模型输出 | 模型和工具输出（可能含客户数据、价格、内部信息）不离开窗口出现在锁屏和通知中心 | 需要看内容时点通知进窗口；下游品牌要在通知里放更多文字，另写 ADR 说明哪些文字可以出现 |
| `Notifications` 只在 `desktop.ts` | 通知的出口只有一处，release 检查能机械确认 | 新的提醒种类加进「待你过目」的条目，由 `desktop.ts` 统一发 |
