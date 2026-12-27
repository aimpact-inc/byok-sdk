---
schemaVersion: archcontext.adr/v1
title: 每个 runtime 多账号：设备托管的 CLI 配置目录、线程绑定账号、Host 按剩余额度选账号与额度耗尽自动换号
decidedAt: 2026-12-07
appliesTo:
  - capability.sdk.sdk-root
  - module.sdk.device
  - component.sdk.client-execution
  - module.sdk.bot-collaboration
  - module.sdk.wire
---

# ADR-066：每个 runtime 多账号

> **来源与追踪**：[#2885](https://github.com/Ancienttwo/byok-sdk/issues/2885)（设计与 Orca 调研在 issue 正文；owner 2026-12-07 决策卡「额度用完自动换同一 AI 的另一个账号」记在 [决定评论](https://github.com/Ancienttwo/byok-sdk/issues/2885#issuecomment-7485740105)）。
> **承接与关联**：[ADR-064](./ADR-0064-model-profiles-and-provider-selection.md)（provider 模板、每小时额度读取、`exhausted` 标记，本 ADR 修订其 D4 可用性与 D5 账号级耗尽）、[ADR-057](./ADR-0057-bot-threads.md)（线程、retarget 时新会话加线程摘要 D4）、[ADR-060](./ADR-0060-runtime-minimum-versions.md)（runtime 最低版本）。
> **实施顺序**：在 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856) P1 train 合并到 main 之后实现，不进入该 train。

## 1. 背景

今天一台设备上每个 runtime 只认一个登录账号：Claude Code 读用户的 `~/.claude`，Codex 读 `~/.codex`，`RuntimeAdapter.accountUsage()` 也只读这一个账号的额度。用户常常持有同一家的多个订阅（例如两个 Claude Max、两个 ChatGPT），希望 Bot 在它们之间分摊并行线程，一个用完自动用另一个。

参考实现 Orca（stablyai/orca，main@3dab30fe，细节见 #2885）证明了：不需要第二份 CLI，同一个 CLI 二进制只要换配置目录（`CLAUDE_CONFIG_DIR`、`CODEX_HOME`）就能完全隔离登录；登录由 CLI 自己完成、自己保管和刷新 token。Orca 的缺口是账号不能并行、只能手动选当前账号，额度用完才按固定顺序轮换。

## 2. 决定

**D1. 账号 = 设备上 daemon 托管的一个 CLI 配置目录。**

- daemon 在自己的状态目录下为每个托管账号建一个目录 `accounts/<runtime>/<accountId>/home`，权限 `0700`。
- 每个支持多账号的 runtime 另有一个固定的「系统默认」账号（`accountId = 'default'`），即该 runtime 自己解析出的用户目录（今天的行为），不能删除。
- 账号的身份键是 `(runtime, accountId)`：`accountId` 只在同一 runtime 内唯一（两个 runtime 的系统默认账号都是 `'default'`），所有引用账号的地方（控制方法、offer、`Thread.account`、`QuotaMark`）都同时带 `runtime`。
- 账号记录：`{ id, runtime, label, identity: { email, organization?, plan? }, home, createdAt }`。`label` 由用户命名，缺省为「账号 N」。身份与套餐只从 CLI 自己写下的文件读取（Claude `.claude.json` 的 `oauthAccount`，Codex `auth.json` 的 id_token 声明）。
- SDK 不保存、不复制任何 token（[tool-auth 规则](https://github.com/Ancienttwo/byok-sdk/issues/2856)）。读额度时只从 CLI 自己的凭据存储读。

**D2. 首批支持 Claude Code 与 Codex。**

| runtime | 账号目录环境变量 | 凭据所在 |
| --- | --- | --- |
| `claude` | `CLAUDE_CONFIG_DIR=<home>` | macOS：Keychain 服务名 `Claude Code-credentials-<sha256(NFC(home)) 前 8 位十六进制>`（Claude Code 2.1 起按目录区分，最低版本 2.1.336 已满足）；Linux / Windows：`<home>/.credentials.json` |
| `codex` | `CODEX_HOME=<home>` | `<home>/auth.json` |

- `home` 在登录、运行、读额度、删除时一律用同一个规范化绝对路径，保证 Keychain 服务名一致。
- 不支持：agy 只从 OS `HOME` 下的 `~/.gemini` 读登录，分账号要换整个 `HOME` 并影响它启动的所有工具，先不做；Pi 用 API key，多个 key 已是多个 provider 模板。之后要加某个 runtime，只需在 adapter 上声明账号目录变量（D8）。

**D3. 登录是 daemon 的一个控制方法，App 只显示 CLI 给出的链接与码。**

- `accounts.login({ runtime })`：建一个新的临时目录，以该目录为账号目录启动 CLI 自带的登录（Claude `claude auth login --claudeai`，Codex `codex login --device-auth`），把 CLI 打印的链接、一次性码（以及需要粘贴回填的码）作为登录会话状态交给 Host；App 用现有的 kit `QrCode` 显示链接、码和二维码。
- 进程成功退出后读身份；同一 runtime 下 `email + organization` 已存在时拒绝并删目录；否则登记账号。失败、取消或超时（10 分钟）删目录。账号只有登录成功才出现。
- `accounts.remove({ runtime, accountId })`：删账号目录；Claude 在 macOS 上一并删除该目录对应的 Keychain 项（按 D2 的服务名，同时覆盖目录的 realpath 写法）。系统默认账号不可删。
- `accounts.relogin({ runtime, accountId })`：在同一目录重跑登录，用于登录失效。
- Desktop 桥接沿用「把整个 App 改成普通人能用」改版定下的 `agents.signInStart({ runtime, accountId? })` / `agents.signInCancel` / `agents.signInSubmitCode` 与 `agents.view`，Host 把它们接到上述控制方法；界面层 `accountId: null` 表示系统默认账号。

**D4. 主对话和执行线程各自绑定账号，账号可用就沿用。执行线程换号时用新会话加线程摘要继续。**

- `task.offer` 的执行目标新增必填 `accountId`。daemon 按它设置 D2 的环境变量后启动 runtime；`accountId` 不在设备账号表里时以 `account_unavailable` 拒绝 offer，不回退到其他账号。
- 线程会话文件写在账号目录里，所以 K8 把 `account` 写进 `Thread` 与 `ThreadSession`；账号变化与 provider 变化一样，下一 Turn 按 [ADR-057](./ADR-0057-bot-threads.md) D4 以新会话加线程摘要继续。不做跨账号共享会话历史（Orca 的软链接方案）。
- Bot 主对话 `main` 在 Bot 所在设备上从协调者模型的账号池按 D5 选账号，已读额度的可用账号优先；尚未读取的账号排在其后，同分按池中顺序。Host 把选择记在主线程的 `Thread.account`，后续 Turn 只要该账号仍可用就沿用。主对话每个 Turn 都从 ContextPack 获取上下文，换号无需恢复会话或生成线程摘要。[#2932](https://github.com/Ancienttwo/byok-sdk/issues/2932)
- Agent 任务使用 SDK 自有 home（`agentUserContext: 'excluded'`）时，登录与配置从所选账号目录链接，而不是从用户默认目录链接。

**D5. `main` 只选 provider，Host 在 provider 的账号池里选账号。**（修订 ADR-064 D4）

- ADR-064 的 provider 模板键不变，不为每个账号复制模板；`main` 的 provider 枚举不因账号数增长，账号身份不进入模型。
- 订阅模型的账号池包含执行设备上该 runtime 的全部未暂停账号（含系统默认）；其他模型只用系统默认账号。主对话和执行线程都按已分类档案的 `quotaAccount` 判断是否使用订阅，缺少该值时才看目标的 `selection.mode` 是否为 `subscription`。provider「可用」= 池中至少一个账号可用（已登录、未 `exhausted`、未被用户暂停）。
- Host 在 `applyOutcome` 应用 `open_thread` / `retarget_thread`（以及 ADR-064 D4 中由 Host 选首项的线程）时，从池中选**剩余额度最多**的可用账号：比较各账号最紧窗口的剩余比例，相同按用户排序；无额度窗口的账号排在有余量的账号之后。选中结果写入 `Thread.account`，线程卡显示账号显示名。
- Host 选账号不需要 `main` 参与，也不写入 outcome schema。

**D6. 额度按账号读，按账号耗尽；耗尽时自动换同一 runtime 的另一个账号。**（修订 ADR-064 D5，owner 2026-12-07 决定）

- Host 每小时按设备、runtime、账号各读一次 `accountUsage({ accountId })`。订阅类协调者模型即使未分类或未启用为线程 provider，也读取 Bot 所在设备的账号；多个 Bot 或 provider 共用账号时共用这次读取。
- `QuotaMark` 增加 `accountId`（与 `deviceId` 和模板的 runtime 一起定位账号）。`failure.scope === 'account'` 时只标该账号 `exhausted`（替换 ADR-064 中「同设备同 `quotaAccount` 类别一并标记」的近似做法）；`scope === 'model'` 或未知时仍标 provider 模板。
- 执行线程 Turn 因额度失败时：池中还有可用账号，Host 直接把该线程改绑到 D5 选出的另一个账号，以新会话加线程摘要重提同一 Turn，线程卡写明「已换到 <账号显示名>」，不进入 `needs_you`，也不打断 `main`；池中账号全部耗尽时，才按 ADR-064 D5 进入 `needs_you (provider_exhausted)` 并回报 `main`。
- 主对话 Turn 因额度失败时，Host 标记本次使用的账号，再按 D5 选同一协调者的另一个账号，以 `<turnId>:account-<n>` 重提同一 Turn。没有可用账号时，该 Turn 以额度失败结束。新 Turn 开始时若可用账号列表为空，仍用系统默认登录尝试一次。
- 账号隐私沿用 ADR-064 D5：邮箱、套餐原文、凭据细节只留在设备与本地 Host 界面；ContextPack、账本与云端只见 opaque `accountId`、显示名和脱敏额度。

**D7. 协议与界面。**

- `conn.hello` 每个 runtime 报账号列表 `{ accountId, label, status }`；额度摘要沿用现有 usage 读口，按账号返回。邮箱不上报到云端 Host。
- 设置 › AI 账号：每个 AI 下列出账号（显示名、邮箱、套餐、用量条），「再加一个账号」、改名、暂停、移除、拖动排序（排序只用于 D5 同分时）。左下用量浮层每个账号一行。改版中隐藏的「再加一个账号」随本 ADR 落地打开。

**D8. 对下游的限制、保护的不变量与合规做法。**

1. **不得保存、复制或在账号之间搬运 runtime 凭据；切换账号只能换配置目录。**
   - 保护的不变量：每个账号的凭据只在 CLI 自己的存储里，有唯一主人；不会出现 Orca #33853 那种拷到共享槽位后误删或覆盖别的账号的凭据。
   - 下游做法：通过 `accounts.login` / `relogin` 让 CLI 自己登录，通过 offer 的 `accountId` 选账号。
2. **offer 必须显式带 `accountId`，daemon 不得隐式回退到系统默认或其他账号。**
   - 保护的不变量：实际消耗额度的账号与线程卡、额度标记一致。
   - 下游做法：系统默认账号用固定 id `'default'` 显式指定。
3. **账号身份只能从 CLI 自己的文件读取，只有登录成功的目录才能登记为账号。**
   - 保护的不变量：账号表里的每一项都对应一个真实、可用的登录，没有半成品目录。
   - 下游做法：用 `accounts.login` 的会话状态驱动界面，不自建账号记录。
4. **新 runtime 接入多账号必须在 adapter 上声明其账号目录变量，且该变量能隔离全部登录状态。**
   - 保护的不变量：同一 runtime 的两个账号不会读到彼此的登录。
   - 下游做法：像 agy 这样只能整体换 `HOME` 的 runtime，先保持单账号，等其 CLI 提供配置目录变量再接入。

## 2a. 原则核对

- **唯一事实来源**：凭据唯一在 CLI 自己的存储；账号表唯一在设备 daemon；线程用的账号唯一记在 `Thread.account`；额度唯一来自按账号的 `accountUsage()` 与 `TaskFailure(quota)`。
- **无兼容路径**：`accountId` 必填，系统默认账号也是显式的一个账号；ADR-064 的「同类别连带耗尽」被精确的账号耗尽替换，不并存。
- **第一性原理**：区分账号只需要「一个隔离的配置目录」；选账号只需要「池中谁剩得最多」。不需要第二份 CLI，也不需要让模型知道账号。

## 3. 后果

- **好处**：同一家的多个订阅可以并行跑线程并自动分摊；一个账号用完不打断工作；Bot 的选项和提示词不变大。
- **代价（会话不跨账号）**：换账号的线程从新会话加摘要继续，会丢失原会话的缓存。只在额度耗尽时发生，可接受。
- **代价（闲置账号的登录过期）**：SDK 不刷新 token，长期不用的账号可能登录过期；每小时额度读取发现 `reauth_required` 时界面提示重新登录（`relogin`）。
- **代价（agy 单账号）**：agy 暂时只能用一个账号。

## 4. 验收要点

1. Claude 与 Codex 各登录两个托管账号加系统默认账号，三者凭据互不可见；macOS 上 Keychain 项按目录区分，删除一个账号只删它自己的项。
2. 登录失败、取消、重复账号都不留下目录或账号记录。
3. 两个线程同时用同一 provider 时，Host 选剩余额度多的账号；线程卡显示账号。
4. 线程额度失败（`scope: 'account'`）后自动改绑同 runtime 的另一个账号并以新会话加摘要继续，不进入 `needs_you`；全部账号耗尽才进入 `needs_you (provider_exhausted)`。
5. 每个账号每小时最多读一次额度；ContextPack、账本与云端不含邮箱。
6. 主对话首个 Turn 选余量最多的账号，后续 Turn 沿用可用的当前账号。遇到额度失败，同一 Turn 在另一个账号上带着原有对话上下文继续，只交付一次回复；所有账号都不可用时，Turn 正常报告额度失败。

## 5. 不采用的方案

- **每个账号装一份 CLI**：配置目录已能完全隔离，多装一份只增加升级与版本检查负担。
- **每个账号一个 provider 模板，由 `main` 选**：枚举翻倍、更快触到 `PROVIDER_ENUM_MAX = 16`，且账号概念进入模型。
- **把凭据拷到共享位置切换当前账号（Orca 早期做法）**：会误删、覆盖别的账号凭据，也不能并行。
- **手动选一个当前账号、额度用完按固定顺序轮换（Orca 现行做法）**：不能并行分摊，选号不看余量。
- **按 Orca 的 15 分钟轮询额度**：owner 定为每小时一次，运行期撞限额由 `TaskFailure(quota)` 立即补齐。
