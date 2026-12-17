---
schemaVersion: archcontext.adr/v1
title: nsh-app 增加 notifications（只用于应用图标角标）与 clipboard（只在用户按下复制按钮时写入）两项 capabilities，修订 ADR-052 D2
decidedAt: 2026-12-04
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
---

# ADR-055：nsh-app 的应用图标角标与复制按钮（修订 ADR-052 D2 的 capabilities）

> **来源与追踪**：[#2704](https://github.com/Ancienttwo/byok-sdk/issues/2704)（#2694 改版的遗留项）的两项 Owner 决定；总 issue [#2694](https://github.com/Ancienttwo/byok-sdk/issues/2694)。
> **依据**：Owner 2026-12-04 的书面决定（[决议记录](https://github.com/Ancienttwo/byok-sdk/issues/2694#issuecomment-7398988782)）第 1 项（Dock / 任务栏待审批角标，加 `notifications`，只用于应用图标角标）与第 2 项（Settings › Agents 复制登录命令，加剪贴板写入，与第 1 项同一份 ADR）；NSH pin `2964346` 的源码与随附文档（下文以 `nsh:` 前缀引用该 rev 的路径）。
> **修订对象**：[ADR-052](./ADR-0052-desktop-native-ui-nsh-mixed.md) D2「TSX VM 权限边界」的 `capabilities` 预期集合。ADR-052 D2 不再列出集合本身，改为指向本 ADR §2 D1；集合只有本 ADR 一个来源。
> **实机核对项**：macOS 签名包（Dock 角标、复制后粘贴）与 Windows 11（任务栏角标、复制后粘贴）。

## 1. 背景

ADR-052 D2 把 `nsh.json` 的 `capabilities` 固定为 `application` 加只允许 `https` 的 `openUrl`。#2694 改版留下两处只能用 interim 的地方（#2704）：

- **待审批角标**：P3（#2698）把各 Bot 的待审批数显示在 Bot 列表徽标和托盘菜单里，三处应共用同一个数（`store.ts` 的 `totalPendingApprovals()`）。Dock / 任务栏角标没有做：钉版 NSH 唯一的应用图标角标是 `Notifications.setBadge(count)`，没有 `"notifications": true` 时一律以 `ERR_ACCESS_DENIED` 拒绝（`nsh:crates/nsh-core/src/runtime/notifications.rs:18-27` 的 `granted`，`:101` 的 `set_badge`）。
- **复制登录命令**：P5（#2700）在 Settings › Agents 把 Claude Code、Codex 的登录命令显示为可选中文本，没有 Copy 按钮：剪贴板 API 要求 `"clipboard": true`（`nsh:crates/nsh-core/src/runtime/clipboard.rs:24-34`）。

### 钉版 NSH 能给什么（`2964346`）

- **两项都是布尔开关，不能再细分。** `nsh:crates/nsh-core/src/access.rs:649,663` 的 `clipboard`、`notifications` 都是 `bool`，解析时只接受布尔值（`access.rs:1304-1308`、`1324-1328`），检查也只有 `allows_clipboard()`、`allows_notifications()`（`access.rs:2472`、`2489`）。
- **`notifications` 授予的不止角标**：`permission`、`requestPermission`、`show`、`close`、`closeAll`、`on("press")`、`setBadge` 共用同一个 `granted` 检查（`runtime/notifications.rs:41-117`）；它还放行 `nsh-extra` 的 `Push`（`nsh:website/docs/sandbox-and-capabilities.md:290-298`，本应用未启用 `nsh-extra`）；`nsh package` 会为授予它的应用拷入通知音效资源（`nsh:crates/nsh-cli/src/package.rs:540-549`、`2165-2180`，本应用没有音频资源）。角标本身在 macOS 写在 Dock 上、无需系统授权，在 Windows 写在任务栏按钮上（最多 `99+`，小任务栏按钮时不显示），在 Linux 只在读取 Unity launcher API 的 dock 上显示，其他地方什么都不发生（`nsh:website/modules/nsh.md:2363-2370`）。
- **`clipboard` 同时授予读和写，无法只放行写。** `Clipboard` 的 `writeText`、`write`、`readText`、`hasText`、`writeImage`、`readImage`、`hasImage`、`readFiles` 共用同一个 `granted` 检查（`runtime/clipboard.rs:89-170`）。NSH 没有只写的剪贴板能力，也没有不经能力层的写入 API；用户从可选中文本的编辑菜单复制是用户自己的操作，本就不需要能力（`sandbox-and-capabilities.md:262-264`）。
- `Clipboard.writeText` 的结果是 `"written"`（系统剪贴板收下了：macOS、Windows）、`"failed"`（系统拒绝）、`"requested"`（平台不报告结果：Linux 等），NSH 从不读回剪贴板确认；上游建议只在 `"written"` 时显示「已复制」，`"failed"` 时保留手动复制的途径（`nsh:website/modules/nsh.md:1659-1671`）。

## 2. 决定

### D1. `capabilities` 预期集合（替代 ADR-052 D2 中的集合）

> **已由 [ADR-0074](./ADR-0074-desktop-voice-input.md) 修订**（2026-12-11）：集合增加 `speech: true`，只给输入框的语音输入用（见 ADR-0074 D1）。

`nsh.json` 的 `capabilities` 须与下列集合逐字一致：

```json
{
  "capabilities": {
    "application": true,
    "openUrl": { "schemes": ["https"] },
    "notifications": true,
    "clipboard": true,
    "webview": { "hosts": [], "runtimeOrigin": true }
  }
}
```

> **[ADR-0073](./ADR-0073-desktop-in-app-browser.md) 修订**（2026-12-11，[#3054](https://github.com/aimpact-inc/byok-sdk/issues/3054)）：加入 `webview`，`hosts` 为空，只靠 `runtimeOrigin` 放行 Host 本次的回环查看页，不授予 `input`、`media`。代码里的副本（`DECLARED_CAPABILITIES`、`capabilities.expected.json`）在实现 PR 中同步。

`application`、`openUrl` 的理由与约束不变（ADR-052 D2）。ADR-052 D2 的其余条款（永久禁止 `process`、`fs`、`network`、`host`；`webview` 只按 ADR-0073 收窄后的形式授予；禁止 signed package 热更新，release 隔离验收与 golden 文件）不变；本 ADR 只增加两项，其余能力（`statusBar`、`picker`、`share`、`audio`、`homeDir`）仍不授予；`speech` 按 ADR-0074 只给语音输入，`windows` 仍按 ADR-052 D2 只在确需第二个窗口时再加。

检查：`scripts/nsh.mjs` 的 `DECLARED_CAPABILITIES` 是这份集合在代码里的唯一副本（`verify-capabilities` 用它比对 `nsh.json`）；`nsh-app/capabilities.expected.json` 是 `nsh build` 的规范化输出 golden；`verifyCapabilitiesAgainstGolden` 断言 `notifications`、`clipboard` 已授予，并继续拒绝其余能力。

### D2. `notifications` 只用于应用图标角标

> **已由 [ADR-0069](./ADR-0069-desktop-ask-notifications.md) 修订**（2026-12-11）：`desktop.ts` 另为「要你处理」的事发系统通知；可以出现的文字与检查见 ADR-0069。下面是角标部分，仍然有效。

- 只有 `nsh-app/src/desktop.ts` 使用 `Notifications`，且只调用 `setBadge`；它与托盘、应用菜单在同一处（`syncDesktopChrome`）由同一份状态同步。
- 角标数就是 `totalPendingApprovals()`：Bot 列表徽标的总和、托盘待审批行的数字。为 0 时清除角标。不另算第二个数。
- `setBadge` 拒绝或平台不支持时静默忽略，不向用户显示错误：角标是辅助提示，同一个数始终显示在 Bot 列表和托盘里。
- 系统通知（`show`、`requestPermission`、`on`）见 ADR-0069；`permission`、`close`、`closeAll` 不用，不启用 `nsh-extra` `Push`，不打包通知音效。

### D3. `clipboard` 只在用户自己选择复制时写入，从不读取

- 只有 `nsh-app/src/components/copy-button.tsx` 使用 `Clipboard`，且只调用 `writeText`，包在它导出的 `copyText` 里。调用 `copyText` 的只有两处用户操作：复制按钮的 `onPress`，以及对话气泡右键菜单里的「复制」「复制为 Markdown」（2026-12-08 起，见 #2896）。功能页不直接 import `Clipboard`。
- 被复制的文本是页面上同时显示出来的非机密文本：登录命令，或用户在对话里看到的那条消息。原文本保持可选中。
- 只有结果为 `"written"` 时显示「已复制」；`"failed"` 或调用被拒绝时显示一行提示，请用户选中文本自行复制；`"requested"`（Linux）不显示确认，因为平台没有说写入是否成功。
- 不调用 `readText`、`hasText`、`write`、`writeImage`、`readImage`、`hasImage`、`readFiles`。

### D4. 机械检查

- `scripts/nsh.mjs` 的 `verify-bundle`（release 隔离验收）在 AST 层检查：`Clipboard` 只出现在 `src/components/copy-button.tsx`，且只以 `Clipboard.writeText` 的形式出现；`Notifications` 只出现在 `src/desktop.ts`，且只以 ADR-0069 D4 列出的调用出现；两者都不得改名导入。与 `openUrl` 只出现在 `src/links.ts` 的检查同一做法。
- `scripts/nsh.test.mjs` 覆盖这些检查与新的预期集合。

### 否决方案

- **在 Rust 接入层（`byok-nsh-adapter`）直接调用 Dock / 任务栏 / 剪贴板的系统 API，以避开 `nsh.json` 能力**：绕过 NSH 的能力层，让 `nsh.json` 不再是 VM 权限的单一事实来源，还要在三个平台各写一份 NSH 已有的平台代码。
- **新增 Bridge 方法让 Host 设置角标或写剪贴板**：Host 是独立进程，不拥有窗口与 Dock；同样绕过能力层。
- **只加 `notifications`、复制继续靠可选中文本**：Owner 已决定两项都加。

## 3. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| `nsh.json` `capabilities` 必须等于 §2 D1 的集合；ADR-052 D2 的永久禁止项不变 | QuickJS VM 与 Shell 同进程，VM 的权限是进程内唯一的边界（ADR-052 D2）；每多一项能力都由 ADR 记录理由 | 需要新能力时先写修订本 ADR 的 ADR，同一个 PR 修改 `nsh.json`、`capabilities.expected.json` 与 `scripts/nsh.mjs` 的 `DECLARED_CAPABILITIES` |
| `Notifications` 只在 `desktop.ts`：角标，加上 ADR-0069 的「要你处理」通知；不启用 `Push` | 模型输出与审批摘要从不离开窗口出现在系统通知中心或锁屏上（通知只写 Bot、线程标题和固定事由，ADR-0069 D2） | 点通知或角标进窗口再看内容；要在通知里放更多文字的下游另写 ADR，说明哪些文字可以出现 |
| 角标数只来自 `totalPendingApprovals()`，0 时清除 | 一个数、三处显示（Bot 列表、托盘、角标）始终一致（DESIGN.md §17） | 改变「要你处理」的范围时改 Host 的 `BotView.pendingApprovals`（或 store 里这一个求和），三处一起变 |
| `setBadge` 失败静默 | 角标是辅助；平台不支持（Linux 多数 dock、Windows 小任务栏按钮）时不打扰用户 | 关键信息放在窗口内（Bot 列表、托盘），不只依赖角标 |
| `Clipboard` 只在 `src/components/copy-button.tsx` 的 `onPress` 中调用 `writeText`，从不读取 | 剪贴板内容只因用户的明确操作改变；尽管能力允许读取，应用从不读用户在别处复制的内容（密码、私信等） | 需要复制时在文本旁放 `<CopyButton text=…>`；需要粘贴时让用户在输入框里用系统粘贴（不需要能力） |
| 不复制机密（API key、token） | ADR-052 D2 方案 A：key 除 `keys.submit` 的参数外不序列化、不持久化；剪贴板是跨应用、可能被历史记录保存的存储 | 复制非机密标识（profile ref、命令），机密由用户在原处重新输入 |
| 复制按钮旁保留可选中文本；只在 `"written"` 时显示「已复制」 | 写入失败或平台不报告结果（Linux 的 `"requested"`）时仍能复制；读屏用户能读到原文；界面不声称未确认的结果 | 总是同时渲染文本与按钮；`"failed"` 时提示用户手动复制 |

## 4. 不在本 ADR 内

- 系统通知（审批到达时弹通知）、通知权限与通知点击跳转。
- #2704 的其余两项 Owner 决定：RFC v3 多块报告（D13）与隐藏 Windows Win32 菜单栏。
- 推动 NSH 上游提供只写的剪贴板能力；若上游提供，改用只写能力并删除本 ADR 中「能力允许读取」的说明与相应残余风险。

## 5. 后果

- 残余风险：TSX VM 拿到剪贴板读取能力。与 ADR-052 D2 已承接的同进程攻击面一样，只能靠代码约束（§2 D4 的 release bundle 检查）而不能靠能力层阻止；被攻破的 VM 可以读剪贴板。Owner 于 2026-12-04 知悉这一点后确认开启 `clipboard`，接受该残余风险（[#2704 决议](https://github.com/Ancienttwo/byok-sdk/issues/2704#issuecomment-7399706040)）。
- 角标在 macOS 不需要系统授权；在 Windows 小任务栏按钮或多数 Linux 桌面上看不到，Bot 列表与托盘仍显示同一个数。
