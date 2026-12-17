---
schemaVersion: archcontext.adr/v1
title: 输入框用系统自带的语音识别做语音输入，nsh-app 增加 speech capability（修订 ADR-055 D1）
decidedAt: 2026-12-11
appliesTo:
  - capability.desktop.desktop-bot-app
---

# ADR-0074：输入框的语音输入

> **来源**：Owner 2026-12-11：有些用户不喜欢打字，用系统自带的语音识别，成本低、准确率有保证（Owner 用过苹果听写，多语言也准）。Owner 在决定卡片上选了「按设计稿做」（浅色/深色设计稿：`/mnt/project-files/voice-input/`）。
> **修订对象**：[ADR-055](./ADR-0055-nsh-badge-and-clipboard-capabilities.md) D1 的 `capabilities` 集合，增加 `speech`。ADR-052 D2 的其余禁止项不变。

## 1. 背景

钉版 NSH（0.9.0，`24aaed6`）里已有两条路：

- **系统听写本来就能用。** macOS 的输入框是 AppKit 自己的 `NSTextField` / `NSTextView`（`nsh:crates/nsh-platform-macos/src/text_input.rs`），应用有「编辑」菜单，AppKit 会自己加上「开始听写」；按两下 Fn 也行。Windows 的输入框是无窗口 RichEdit（`msftedit.dll`），它的文字服务包括 TSF 的听写（Win+H）（`nsh:crates/nsh-platform-windows/src/richedit.rs`）。但很多人不知道这些快捷键。
- **`nsh-extra` 的 `Speech` 模块**（`nsh add nsh-extra --features speech`）：macOS 用 Speech 框架的 `SFSpeechRecognizer`（苹果听写的引擎，加标点），Windows 用 `Windows.Media.SpeechRecognition` 的连续听写（Win+H 同一套在线识别，需要用户打开「在线语音识别」）。`Speech.start` 要 `speech` capability，没有时抛 `ERR_ACCESS_DENIED`；`nsh` 打包时按 feature 写入 macOS 的 `NSSpeechRecognitionUsageDescription`、`NSMicrophoneUsageDescription` 和麦克风 entitlement，Windows 不需要声明。

保护的事：**应用不能在用户不知情时听麦克风，也不能替用户发出没看过的话。**

## 2. 决定

### D1. `capabilities` 增加 `speech`

在 ADR-055 D1 的集合（含 [ADR-0073](./ADR-0073-desktop-in-app-browser.md) 加入的 `webview`）上增加一项 `"speech": true`，其余不变。代码里的副本是 `scripts/nsh.mjs` 的 `DECLARED_CAPABILITIES` 和 `nsh-app/capabilities.expected.json`。

`nsh.json` 的 `dependencies` 增加 `"nsh-extra": { "version": "^0.9", "features": ["speech"] }`，只开 `speech` 一个 feature。`picker`、`share`、`audio`、`statusBar` 仍不授予。

### D2. 只有输入框的语音输入用 `Speech`

- 只有 `nsh-app/src/features/conversation/voice.ts` 使用 `Speech`，且只调用 `Speech.available()`（决定显不显示麦克风按钮）和 `Speech.start()`（不传语言：用系统的语言）。会话对象的 `on`、`stop`、`abort` 在同一文件里。
- 只有用户按下麦克风按钮才开始听；正在听时输入框下方一直显示「正在听」、计时、「取消」和「说完了」。
- 识别出的文字实时写进输入框，接在开始时已有的文字后面。**语音从不发送消息**：「说完了」或 Return 只结束听写，文字留在输入框里等用户检查后自己按发送。「取消」或 Escape 把输入框恢复成开始前的样子；用户打字会结束听写，输入框保持当时的内容。离开对话时会话被中止。
- 识别失败时，输入框下方用一句大白话说明原因（没有权限、没听清、没有麦克风、连不上、语言不支持、暂时用不了），没有权限时给一个按钮打开系统设置。

### D3. 打开系统设置走壳层方法 `shell.openVoiceSettings`

- 新 renderer → main 方法 `shell.openVoiceSettings`（无参数，返回 null），在 `byok-nsh-adapter` 的 `voice_settings.rs` 里处理，不经过 Host：macOS 打开「隐私与安全性」（麦克风和语音识别都列在这里），Windows 打开「设置 › 隐私 › 语音」（`ms-settings:privacy-speech`），其他平台返回 `unsupported`。
- 与 `shell.requestComputerAccess` 同一做法：页面属于应用，不属于 Host。它跟着已经升到 31 的 bridge 版本一起发布，不再单独升版本。
- 不放宽 `openUrl` 的 `https` 限制（ADR-052 D2）。

### D4. 机械检查

- `scripts/nsh.mjs` 的 `DECLARED_CAPABILITIES` 与 `nsh-app/capabilities.expected.json` 加上 `speech: true`；`verifyCapabilitiesAgainstGolden` 要求 `speech: true`，其余设备能力继续拒绝。
- `verify-bundle` 的 AST 检查把 `Speech` 加入收窄名单：只能在 `voice.ts` 以 `import { Speech }`、`Speech.available`、`Speech.start` 出现，不得改名导入。
- `ConversationScreen.test.tsx` 用 NSH 的假识别器（`app.fake("nsh-extra/speech", …)`）覆盖：接在草稿后面、中文不加空格、「说完了」和 Return 不发送、取消和 Escape 恢复草稿、打字结束听写、没有权限时打开设置、没听清的提示。

### 否决方案

- **只靠系统听写，加一行提示快捷键**：零代码，但普通用户不看提示，也记不住 Fn 两下 / Win+H。
- **按钮去触发系统听写**（macOS 发 `startDictation:`，Windows 模拟 Win+H）：NSH 没有给 TSX 的接口，要在接入层写两套平台代码；模拟按键在 Windows 上还会被焦点和权限挡住。两个系统的样子也不一样，没法给出统一的「正在听」和出错说明。
- **自带或云端识别模型**：有成本，还要把录音传到我们的服务；系统识别不另外收费。

## 3. 对下游的约束

- 保留输入框的 fork 须同时保留 `nsh-extra`（`speech`）依赖和 `speech` capability，否则麦克风按钮不显示（`Speech.available()` 在没有链接模块时不可用）。不想要语音输入的 fork 删掉 `voice.ts` 和按钮，同时删掉这两项，并照常更新 `DECLARED_CAPABILITIES` 和 golden。
- 改了品牌名的 fork 要检查 macOS 授权弹窗里的说明文字（`nsh-extra` 的 `[package.metadata.nsh.features.speech.macos.infoPlist]` 提供默认文字）。

## 4. 实机核对项

- macOS 签名包：第一次按麦克风弹出语音识别和麦克风授权；说中文、中英混说；拒绝后提示并能打开「隐私与安全性」。
- Windows 11：「在线语音识别」关着时提示并能打开设置；打开后说中文。
- 2026-12-11 的 Mac mini 和 win2 都没有麦克风，以上需要接上耳机后核对。
