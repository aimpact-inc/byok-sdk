---
schemaVersion: archcontext.adr/v1
title: 模型档案与 provider 选择：SDK 内置逻辑模型档案、Host 模板白名单与差异偏好、每小时额度读取、协调者动态选型与复核
decidedAt: 2026-12-07
appliesTo:
  - capability.sdk.sdk-root
  - module.sdk.device
  - module.sdk.bot-collaboration
---

# ADR-064：模型档案与 provider 选择

> **来源与追踪**：[#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856)（Bot 线程重构方案 v2.1 R3，Owner 2026-12-07 决定）。
> **承接与关联**：[ADR-046](./ADR-0046-bot-shape-agent-unit.md)（同一 Bot 的执行者线程可按线程选 runtime 与模型）、[ADR-057](./ADR-0057-bot-threads.md)（协调者 `main`、并行执行者线程、`open_thread`、`retarget_thread`、会话降级与不设账号级并发上限）。
> **推进范围**：本 ADR 随 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856) 的 P0 文档 PR（#2858）合入，在同一 train 的 P1 实现与发布，并同步更新 `docs/spec.md`。
> **后续修订**：[ADR-066](./ADR-0066-multiple-accounts-per-runtime.md) 修订 D4（provider 可用性按账号池判定，Host 在池中按剩余额度选账号）与 D5（额度按账号读、按 `accountId` 精确耗尽，耗尽时自动换同 runtime 的另一个账号）；[ADR-0083](./ADR-0083-remove-cross-bot-delegate.md) 移除跨 Bot `delegate` 并以执行者单线程 `continue_thread` 取代自委派续跑。[#3270](https://github.com/aimpact-inc/byok-sdk/issues/3270) 补充 D4 的「owner 指定 provider 的只读枚举」一项（远程与手机客户端可读到 `open_thread` 此刻接受的 provider 与标签）。[#3464](https://github.com/aimpact-inc/byok-sdk/issues/3464) 修订 D4/D5/D6：未知额度（`read_failed` 或尚未读取）不再将 composer 选定模型或已绑定 provider 的线程（含自动选型线程）判为不可用，未选定的自动选型仍要求成功读取；composer 选定模型确实不可用（`reauth_required`、`unavailable`、`provider_exhausted`）而回退时，线程持久化 `providerFallback: { picked, reason }` 并经 `ThreadStatus.providerFallback` 传给 UI。
> **按 Rust 版修改完成**（2026-12-31，[ADR-0094](ADR-0094-align-with-rust.md) 第 2 节、[#3610](https://github.com/aimpact-inc/byok-sdk/issues/3610)）：D2 逻辑模型档案归产品/Host 拥有（原 `@byok-sdk/protocol` 已在 [#3613](https://github.com/aimpact-inc/byok-sdk/pull/3613) 拆包中移除，桌面端放在 `examples/desktop-bot-app/src/host/keys/model-profiles.ts`）。下文提及 `@byok-sdk/protocol` 处均为历史出处。

## 1. 背景

在「协调者 `main` + 并行执行者线程」模型下（[ADR-057](./ADR-0057-bot-threads.md)），同一个 Bot 会同时处理轻重不一的多个任务：有的只需要快速查资料或简单整理，有的需要深度推理、长上下文或前端/代码实现。同时，用户往往同时接入了多个订阅账号与 API provider，各账号的速率窗口、额度余量和当前在跑数随时变化。

需要解决五个具体问题：

1. **不能写死 provider。** 不同用户的账号组合、偏好与可用性各不相同，SDK 和 Host 不能把某个具体厂商或模型写死为默认执行者或默认协调者。
2. **模型选型需要共同语言。** `main` 要按任务复杂度和能力匹配选 provider，仅靠一个不透明的模板名（例如 `default`）无法判断谁擅长什么、谁快谁慢。
3. **Host 已有 `models` 模板机制但缺少档案与实时状态。** K8 已通过 `BotOptions.models` 维护 Host 级执行模板表（`packages/bot-collaboration/src/host.ts`），`dreaming.models` 也有按列表选模型的先例，需要为模板表关联模型画像、用户偏好差异与实时额度状态。
4. **额度读取与运行期限流需要收口。** 各 `RuntimeAdapter` 已提供 `accountUsage?()`（`packages/client/src/types.ts`），`task.fail` 的 `TaskFailure` 也已携带 `{ class: 'quota', resetsAt?, scope? }`（`packages/protocol/src/messages.ts`），需要把定期额度读取与运行期限流统一接到 K8 的 `SyncFacts` 与 provider 可用性判定上。
5. **选型必须受 schema 预算与单权威校验约束。** `bot-turn-outcome` 的结果 schema 上限为 32 KiB（`RESULT_SCHEMA_MAX_BYTES`），可选 provider 枚举必须有界；且 Host 必须在应用 outcome 时复核所选 provider 此刻仍然可用。

## 2. 决定

**D1. 白名单即用户启用的 Host `models` 模板。**

- 可供线程选择的 provider 白名单，定义为 Host `models` 模板表（`Record<string, BotExecutionTemplate>`）中用户处于启用状态的条目。
- `open_thread.provider` 与 `retarget_thread.provider` 取该模板表的键名，而不是直接取裸 runtime 名或底层模型字符串。这样同一个逻辑模型在不同 runtime 路线、effort 或设备上可以作为独立模板存在，且模板表始终是执行配置的唯一事实来源。
- SDK 与 Host **不写死任何 provider**。没有启用任何可用执行者模板时，`main` 的枚举为空，无法开出执行者线程，界面明确提示用户先在 Settings 中启用至少一个可用 provider。

**D2. SDK 内置模型档案数据，以逻辑模型 id 为键。**

- `@byok-sdk/protocol` 随包内置一份只读的逻辑模型档案表（不依赖 Node 内置模块，保持纯数据与纯函数），基础模型清单取自 `repo-harness` 的 `src/core/board/model-catalog.ts`，去掉 repo-harness 特有的席位平面（`planes`），补充面向通用任务调度的能力画像字段。
- 每条模型档案记录包含：
  - `id`：逻辑模型 id（唯一键）；
  - `family`：厂商族（`anthropic` | `google` | `openai` | `zhipu` | `deepseek`）；
  - `quotaAccount`：额度账号类别（`claude` | `chatgpt` | `agy_gemini` | `agy_other` | `antigravity_acp` | `api_key`），用于按同账号关联订阅额度窗口；`api_key` 表示无订阅额度窗口的 API key 类模型；
  - `routes`：按 runtime 的路由声明（`runtimeId`、原生 `model` 标识、可选 `effort`）；
  - `tier`：`fast` | `deep` 分类；
  - `capabilities`：封闭能力标签子集，取自：
    - `coding`（代码）
    - `frontend`（前端）
    - `vision`（看图）
    - `long_context`（长上下文）
    - `reasoning`（推理）
    - `tool_reliability`（工具调用稳定性）
  - `relativeSpeed`：`fast` | `medium` | `slow`；
  - `relativeCost`：`low` | `medium` | `high`；
  - `bestFor`：一句简短的「适合做什么」。
- 内置目录（14 个逻辑模型）：

| 逻辑模型 id | 厂商 | 额度账号 | 分类 | 能力标签 | 速度 / 成本 | 适合做什么 |
| --- | --- | --- | --- | --- | --- | --- |
| `opus` | `anthropic` | `claude` | `deep` | `coding`, `frontend`, `vision`, `long_context`, `reasoning`, `tool_reliability` | `slow` / `high` | 复杂架构、多步骤工具协作与高要求代码和前端实现 |
| `sonnet` | `anthropic` | `claude` | `deep` | `coding`, `frontend`, `vision`, `long_context`, `reasoning`, `tool_reliability` | `medium` / `medium` | 日常编码、写作与分析，速度与成本均衡 |
| `agy-opus` | `anthropic` | `agy_other` | `deep` | `coding`, `frontend`, `vision`, `long_context`, `reasoning`, `tool_reliability` | `slow` / `high` | 经 Antigravity 账号运行的复杂编码、推理与前端任务 |
| `fable` | `anthropic` | `claude` | `deep` | `coding`, `vision`, `long_context`, `reasoning`, `tool_reliability` | `slow` / `high` | 高难度方案评审、深度分析与复杂问题诊断 |
| `haiku` | `anthropic` | `claude` | `fast` | `coding`, `vision`, `tool_reliability` | `fast` / `low` | 快速检索、轻量问答、信息整理与简单只读探索 |
| `carbon` | `google` | `agy_gemini` | `deep` | `coding`, `vision`, `long_context`, `reasoning`, `tool_reliability` | `medium` / `high` | 深度推理、跨文件审查与复杂方案权衡 |
| `neon` | `google` | `agy_gemini` | `deep` | `coding`, `frontend`, `vision`, `long_context`, `reasoning`, `tool_reliability` | `medium` / `medium` | 综合研发、前端界面实现与长上下文任务 |
| `helium` | `google` | `agy_gemini` | `fast` | `coding`, `vision`, `long_context`, `reasoning`, `tool_reliability` | `fast` / `low` | 高质量快速编码实现、推理、并行子任务与长文本初筛（默认 `xhigh`） |
| `astra` | `openai` | `chatgpt` | `deep` | `coding`, `vision`, `long_context`, `reasoning`, `tool_reliability` | `slow` / `high` | 高复杂度系统设计、多维度审查与难题攻坚 |
| `sol` | `openai` | `chatgpt` | `deep` | `coding`, `vision`, `reasoning`, `tool_reliability` | `medium` / `medium` | 主力代码实现、定位缺陷、测试验证与深度推理 |
| `luna` | `openai` | `chatgpt` | `fast` | `coding`, `vision`, `tool_reliability` | `fast` / `low` | 快速代码探索、信息收集与轻量执行任务 |
| `glm-5.3-flash` | `zhipu` | `api_key` | `fast` | `coding`, `tool_reliability` | `fast` / `low` | 低成本快速检索、常规整理与轻量并行任务 |
| `glm-5.4` | `zhipu` | `api_key` | `fast` | `coding`, `reasoning`, `tool_reliability` | `fast` / `low` | 常规代码改动、复核检查与高性价比执行任务 |
| `deepseek-v4.1-flash` | `deepseek` | `api_key` | `fast` | `coding`, `long_context`, `reasoning`, `tool_reliability` | `fast` / `low` | 高质量快速编码、推理、复核校验与高频并行探索（1214，默认 `high`） |

- **模板关联与档案外新模型**：
  - Host `models` 模板条目通过可选字段 `logicalModelId` 引用内置档案。
  - 桌面 Host 为每个已组装、支持 `subscription` 选择的 harness runtime（Claude Code、Codex、agy），按内置档案里落在该 runtime 上的路由各生成一个已分类 provider 模板（键 `<runtime>:<逻辑 id>`，如 `claude:opus`，选择 `{ mode: 'subscription', modelId: <路由模型> }`，带 `logicalModelId`）。这些模板只作为线程 provider，不进入 Bot 模型选择器；Bot 自己的 `device-default` 模板仍未分类。没有它们时 `main` 拿不到 `open_thread`，全新安装无法派工（owner 2026-12-08 实测问题）。
  - 未引用内置逻辑模型 id（或指向档案外新模型）的模板默认为「未分类」（`unclassified`）。未分类模板不进入 `main` 的可用 provider 枚举；用户在前端为其补齐 `fast`/`deep` 分类与标签（及可选的一句说明）后，即刻纳入可选枚举，不必等待 SDK 发版。

**D3. 用户偏好以差异形式由 Host 保存。**

- Host 存储只记录用户相对 SDK 内置档案的**差异（overlay）**，不复制整份内置档案。差异包含四类数据：
  1. **启用开关**：模板是否加入白名单；
  2. **优先顺序**：用户对启用模板的排序，作为 `main` 选型时的参考偏好；
  3. **模型偏好差异**：对 `tier`（`fast`/`deep`）的覆写、能力标签的增删（`addCapabilities` / `removeCapabilities`）、用户自定义备注（`note`），以及档案外新模型的分类与标签；
  4. **人工可用性标记**：用户可手动将某个模板标为不可用（尤其用于无订阅额度窗口的 API key 类模型，或临时停用某个 provider）。
- **配置层级**：App 级默认配置放在 Settings（如 Settings › Providers）；Bot 级覆盖放在 Edit Bot（可覆盖某 Bot 的启用子集、优先顺序与协调者模型）。
- **合并与出处标注**：Host 在构造 `main` 的提示信息时，将内置档案与用户差异合并为有效画像，并显式标明每项标签与备注的出处（SDK 内置 vs 用户偏好），让 `main` 清楚知道哪些是用户明确偏好的规则。

**D4. Host 枚举当前可用 provider，`main` 决策并写理由，Host 应用时复核。**

[#2930](https://github.com/Ancienttwo/byok-sdk/issues/2930) 的 owner 裁定补充：桌面端的原生默认登录已确认可用但不支持订阅选型时，Host 枚举该 runtime 已有的 `device-default` 模板。CLI 自行决定模型和推理强度，该模板不携带预设模型画像或订阅额度窗口，仍受白名单、Turn 门禁和运行期额度限制。

- **枚举筛选**：`main` 每个 Turn 冻结 offer 时，Host 从该 Bot 有效白名单中筛选**此刻可用**的模板，最多输出 `PROVIDER_ENUM_MAX = 16` 项，以保证与 16 个线程总览并存时仍稳在 `RESULT_SCHEMA_MAX_BYTES = 32 KiB` 预算内。超出 16 项时按用户优先顺序取前 16 项。
- 满足下列任一条件的模板一律排除出本次枚举：
  1. 未启用；
  2. 属于档案外新模型且仍为「未分类」；
  3. 登录失效或凭据不可用（如 `accountUsage` 返回 `reauth_required` / `unavailable`，或设备未绑定）；
  4. 处于 `exhausted` 状态（额度已耗尽）；
  5. 用户手动标为不可用；
  6. 未通过 K8 Turn 门禁；
  7. 对应 adapter 未同时声明 `readerResourceFolders: true`、`capabilities.resume: true` 与 `!capabilities.durableLane`（排除 durable Pi、dsh、Grok、Cursor（#3438 已移除）、OpenCode v2）。
- **ContextPack 提示**：Host 向 `main` 的 ContextPack 提供每个可用枚举项的紧凑摘要：模板键、逻辑模型 id、合并后的 `tier` / 能力标签 / `bestFor` / 用户备注（带出处）、额度状态与最近读取时间（及已知 `resetsAt`）、该模板当前在跑的线程数、用户排序位置。
- **`main` 决策**：
  - `open_thread` 与 `retarget_thread` 每项必填 `provider`（取自上述枚举）与 `reason`（非空白，≤ 80 码位）。
  - 系统提示给出按任务复杂度匹配 `fast`/`deep` 与能力标签的准则，并说明用户排序只是参考；`main` 结合任务需求、额度余量与当前在跑数自行平衡，不设账号级并发上限（[ADR-057](./ADR-0057-bot-threads.md) D3）。
  - 界面在线程卡上展示该线程选用的 `provider` 与 `reason`。
- **Host 应用时复核**：`applyOutcome` 应用 `open_thread` 或 `retarget_thread` 时，Host 重新核查所选 `provider` 此刻是否仍满足全部可用条件；不符即以 `provider_unavailable` 拒绝该动作，记入被拒动作反馈给 `main`，**不静默替换成其他 provider**。
- **owner 指定 provider 的只读枚举**（[#3270](https://github.com/aimpact-inc/byok-sdk/issues/3270)）：K8 以 `BotCollaboration.threadProviders(botId)` 公开 `open_thread` 复核所用的同一份列表（不截断到 `PROVIDER_ENUM_MAX`，按绑定顺序，首项即未指定时绑定的 provider）。桌面 Host 在 `board.view` 的 `bot` 段给出 `threadProviders: { key, label }[]`，并在顶层给出 `providerLabels: { key, label }[]` 覆盖 Host 模板表的全部键（Bot 选择器 runtime 与 `<runtime>:<逻辑 id>` 已分类 provider），供远程与手机客户端在 `thread.open` 中指定 provider，并为 `ThreadSummary.provider` 与 `provider_exhausted.provider` 显示标签。读取与复核之间额度、耗尽或登录状态变化时，复核仍以 `provider_unavailable` 拒绝，不静默替换。provider 设置的写入（`settings.setProviders`、`settings.clearProviderExhaustion`）及完整设置视图（`settings.providers`）仍只在桌面端。
- **非 `open_thread` 创建的线程**：`owner` 线程允许 owner 在 `openThread` 中显式指定 `provider`（视为该线程的显式选择，不记录回退）；未指定时，以及 `routine`、`watch` 线程创建时，由 Host 按该 Bot 有效可用枚举的用户优先顺序选定首项（仍不写死任何 provider），后续可由 `main` 通过 `retarget_thread` 调整。当 Bot 设置了 composer 线程模型选择（`threadModel`）且所选模型确实不可用时，所有由 Host 或 `main` 为新线程绑定回退 provider 的路径均在线程上记录 `providerFallback: { picked, reason }`（`reason` 复用现有代码 `reauth_required` / `unavailable` / `provider_exhausted`），并由 `ThreadStatus.providerFallback` 透传给 UI；`retarget_thread` 显式切换后清除创建期回退记录。

**D5. 额度追踪：每小时读一次 `accountUsage`，遇额度失败立即标为 `exhausted`。**

- **单一读取路径**：经 `BotRuntimeAccess.accountUsage` 调用各 runtime adapter 现有的 `RuntimeAdapter.accountUsage()`（嵌入式 Host 直接调用 adapter，或经 daemon 控制面 `runtime.usage` / `requestRuntimeUsage` 读取），**不移植 `repo-harness` 的独立额度读取器**。
- **每小时轮询**：Host 每小时对已启用的订阅类 runtime 读取一次 `accountUsage()`，缓存最近一次读取结果与读取时间戳。
- **隐私边界**：`RuntimeAccountUsage` 是 Host 私有数据；写入 `main` ContextPack 与线程提示的只有脱敏后的额度摘要（可用/耗尽状态、窗口消耗比例、重置时间、读取时间），绝不将 `email`、`displayName`、`plan` 原文或凭据细节送入模型或账本。
- **状态映射**：
  - `kind: 'available'`：若 `rateLimited === true` 或存在窗口已用满（`usedRatio >= 1`），标为 `exhausted`，只采用已用满窗口的 `resetsAt`。没有对应时间时从观测起退避 30 秒，未满的窗口不能决定冷却期；否则标为可用并附窗口余量与读取时间。
  - `kind: 'reauth_required'` 或 `kind: 'unavailable'`：标为登录失效或不可用，从枚举排除并提示用户重新认证。
  - `kind: 'read_failed'` 或尚未读取（[#3593](https://github.com/aimpact-inc/byok-sdk/issues/3593)）时，保留账号的自动候选资格，排在同池有已知余量的账号之后。用户已选择或绑定的可用账号仍然优先。
  - `kind: 'unsupported'`（例如 API key 模式的 GLM、DeepSeek）：标记为无额度窗口，不因 `unsupported` 排除；由用户手动标不可用，或由运行期失败触发临时耗尽。
- **运行期额度失败**：
  - K8 `SyncFacts` 新增 `failure` 读口，传入 `TaskFailure` 的结构化字段 `{ class, resetsAt?, scope? }`。
  - 线程 Turn 因 `failure.class === 'quota'` 失败时：
    - Host 立即将该线程使用的 `provider` 标为 `exhausted`；当 `failure.scope === 'account'` 且该模板关联了非 `api_key` 的 `quotaAccount` 时，只把同一设备上、同一 runtime 登录账号下（`quotaAccount` 相同且设备相同）的模板一并标为 `exhausted`；`quotaAccount` 只是类别，不同设备上的同类订阅可能是不同账号，互不连带；当 `failure.scope === 'model'` 或未报告 `scope` 时，仅标该 `provider` 模板为 `exhausted`。
    - `exhausted` 状态持续至 `failure.resetsAt`（若存在且在未来）；否则从收到拒绝起退避 30 秒。该时刻对所有被标记的 provider 生效，包括不轮询 `accountUsage()` 的 `unsupported` / `api_key` 模板：到点即恢复为可用，再次失败再重新标记。用户也可以在设置里随时手动恢复。
    - 该线程进入 `needs_you`（原因 `provider_exhausted`）并向 `main` 投递回报（[ADR-057](./ADR-0057-bot-threads.md) D6、D9）。
    - `main` 通过 `retarget_thread` 为该线程更换其他可用 `provider` 后，下一个 Turn 按 [ADR-057](./ADR-0057-bot-threads.md) D4 自动以新会话加线程摘要继续运行。

**D6. 协调者（`main`）的模型单独设置。**

- 协调者模型与执行者白名单分开配置：按 Bot 覆盖、App 默认、Bot 自身的 `model` 的顺序选择首个已设置的模板键，统一从 Host `models` 表解析。选中的模板仍须通过协调者能力门禁。
- K8 在 `main` Turn 冻结的普通 writer offer 中写入 `coordinator: true`。设备按所选 adapter 的声明执行：Claude Code 与普通 Pi 的 `tools-off` 关闭原生写文件和 shell 工具，Codex 的 `tools-off` 启用只读沙盒，`agy` 在 macOS 上为 `tools-off`（经 `<Agent home>/.byok/agy` 拒绝写文件与 shell），在 Linux 与 Windows 上为 `prompt-only`（依靠协调者提示词、技能与事后记忆审计）。配置写入及拥有设备描述符的 Host 在 freeze 时检查协调者能力。没有描述符的托管 Host 由设备入场检查，设备缺少该能力时返回不可重试的 `coordinator_unsupported`，K8 将该 Turn 记为 `blocked`（`Unavailable coordinator runtime`）。

**D7. 对下游的限制、保护的不变量与合规做法。**

1. **白名单只能取自 Host `models` 模板表的启用项，且 `open_thread` / `retarget_thread` 经 Host 复核失败时必须拒绝，不得静默改用其他 provider。**
   - 保护的不变量：实际执行的模型与额度消耗完全符合用户白名单与 `main` 的可见决策，不存在隐式换模型。
   - 下游做法：通过 `BotOptions.models` / `setModels` 维护模板表；收到 `provider_unavailable` 或 `provider_exhausted` 时，由 `main` 在剩余可用枚举中改派或通过 `ask_user` 告知用户。
2. **档案外的新模型处于「未分类」状态时不得进入自动调度枚举。**
   - 保护的不变量：`main` 始终依据结构化的 `fast`/`deep` 档位与能力标签做选型，不盲选没有画像的模型。
   - 下游做法：在 Host 的用户偏好差异中为新模型补齐 `fast`/`deep` 分类、能力标签与一句说明，无需改动 SDK 内置档案即可立即可选。
3. **用户偏好只能以差异形式保存，不得复制或覆盖 SDK 内置模型档案。**
   - 保护的不变量：内置模型档案只有 `@byok-sdk/protocol` 一个事实来源，SDK 升级更新模型路由与能力时不会与下游副本漂移。
   - 下游做法：Host 仅持久化启用开关、优先排序、标签增删、自定义备注与新模型分类，运行时按逻辑模型 id 与 SDK 档案合并。
4. **协调者 runtime 必须声明 D6 的 `coordinator` 能力。执行者 runtime 必须同时声明 `readerResourceFolders: true`、`capabilities.resume: true` 与 `!capabilities.durableLane`。**
   - 保护的不变量：协调者按 D6 执行只读规则，执行者线程可并行续接并挂载资源文件夹。
   - 下游做法：为 `main` 按 D6 配置对应的只读措施，为执行者选择满足 `readerResourceFolders` 与续接门禁的模板。
5. **额度状态只由每小时一次 `accountUsage()` 与运行期 `TaskFailure(quota)` 驱动，不引入额外抓取器，也不把账号隐私字段传给模型。**
   - 保护的不变量：额度读取权威单一、请求频次可控、用户账号隐私不进入提示词或账本。
   - 下游做法：使用 Host 聚合后的脱敏额度摘要驱动设置页展示与 `main` 的 ContextPack。
6. **单次 offer 的可用 provider 枚举上限为 `PROVIDER_ENUM_MAX = 16`。**
   - 保护的不变量：与 16 个线程总览并存时，冻结 schema 稳定低于 `RESULT_SCHEMA_MAX_BYTES = 32 KiB`，避免 Turn 因超预算被 block。
   - 下游做法：当启用且可用的模板超过 16 个时，Host 按用户优先顺序截断取前 16 项；用户可在 Settings 或 Edit Bot 调整优先顺序与启用子集。

## 2a. 原则核对（唯一事实来源、无兼容路径、第一性原理）

**唯一事实来源。**

- 模型基础档案唯一存放于 `@byok-sdk/protocol`，用户偏好唯一以差异形式存放于 Host 存储，运行时合并并标注出处（D2、D3）。
- 执行模板与白名单唯一权威是 Host `models` 模板表（D1）。
- provider 选型结果唯一记录于 `Thread.provider`，可用性复核唯一权威在 Host 的 `applyOutcome`（D4）。
- 额度事实唯一来自 `RuntimeAdapter.accountUsage()` 与 `TaskFailure(quota)`（D5）。

**无兼容路径。**

- `open_thread` 与 `retarget_thread` 一律要求必填 `provider` 与 `reason`（`bot-turn-outcome.v3`），不存在缺省模型回退。
- 不做「所选 provider 不可用时静默回退到默认模型」的兼容逻辑，也不写死任何兜底 provider。
- 不移植第二套额度读取器。

**第一性原理。** 要让协调者在多个模型之间合理分配并行线程，只需要四件最小事实：有哪些用户允许的模板（白名单）、每个模型擅长什么（内置档案 + 用户差异）、此刻谁有额度且在跑多少（每小时 `accountUsage` + 运行期失败标记）、选完后由 Host 守住最后一道可用性核对。其余复杂机制（账号级并发硬锁、自动猜测未分类模型、静默换模型）都不是必需的。

## 3. 后果

- **好处。** `main` 能按任务复杂度与实时额度在多厂商之间灵活分工；用户只存极小一份差异即可定制偏好和接入新模型；额度读取复用 SDK 现有能力、频次低且不泄露隐私；运行中撞限流时能立刻隔离耗尽的 provider 并让 `main` 无缝换路。
- **代价（新模型冷启动）。** 刚发布、尚未进入 SDK 内置目录的新模型需要用户打一次 `fast`/`deep` 与标签后才能进入自动调度。这是保护「不盲选」的明确代价，界面可在用户添加未知模型模板时直接引导完成分类。
- **代价（额度窗口的滞后）。** 订阅额度每小时读一次，期间同一账号在外部应用中的消耗不会实时反映到枚举里；真正撞限流时依靠运行期 `TaskFailure(quota)` 立即标为 `exhausted` 补齐。
- **代价（schema 空间）。** 最多 16 个可用 provider 枚举加上 16 个线程总览同时进入 `main` 的 outcome schema，P1 以该边界用例验证 schema 大小在 `RESULT_SCHEMA_MAX_BYTES = 32 KiB` 以内。

## 4. 验收要点（#2856 P1）

1. **内置档案与合并**：`@byok-sdk/protocol` 导出全部逻辑模型档案与纯合并函数；用户差异覆写 `tier`、增删能力标签、加备注后，合并结果准确标明出处；档案外未分类模板被排除，补齐分类后立即进入枚举。
2. **枚举与复核**：登录失效、`exhausted`、用户标不可用、未过门禁及不满足 `readerResourceFolders` / `capabilities.resume` / 非 `durableLane` 的 adapter（durable Pi、dsh、Grok、Cursor（#3438 已移除）、OpenCode v2）均不进入枚举；`applyOutcome` 在模板失效时拒绝 `open_thread` / `retarget_thread`（`provider_unavailable`），不静默回退。
3. **额度追踪与耗尽切换**：每小时调用一次 `accountUsage()`，ContextPack 中不含 `email`/`displayName`；线程收到 `failure.class === 'quota'` 后立即标为 `exhausted` 直到 `resetsAt`（无则退避 30 秒），线程进入 `needs_you (provider_exhausted)` 并回报 `main`；`main` 调用 `retarget_thread` 更换 provider 后，下一 Turn 以新会话加摘要恢复执行。
4. **协调者模型门禁**：按 D6 验证 Claude Code、普通 Pi 的工具关闭，Codex 的只读沙盒，以及 agy 通过协调者提示词、技能与事后记忆审计担任协调者。全路径无写死 provider。
5. **schema 预算**：16 个打开线程 + 16 个可用 provider 同时进入 `main` 的 offer 时，`composeBotTurnOutcomeSchema` 稳定通过 32 KiB 预算检查。

## 5. 不采用的方案

- **按任务类别写死固定 provider（如代码必用 X、快速任务必用 Y）。** 用户持有的订阅与 API key 组合差异很大，写死会在缺少对应账号或该账号耗尽时直接不可用。
- **在 Host 复制整份模型档案供用户编辑。** SDK 升级更新路由或修正能力时会与本地副本分叉，违反唯一事实来源。
- **移植 `repo-harness` 的独立额度读取器。** SDK 的 `RuntimeAdapter.accountUsage()` 已经覆盖各受支持 runtime 并遵守 Host 隐私与环境控制边界，引入第二套读取器会制造双权威。
- **所选 provider 不可用时由 Host 静默回退到另一模板。** 会导致实际运行的模型、能力、成本与 `main` 看到的决策和线程卡展示不一致。
- **为每个账号设置并发硬上限。** 各账号的动态限流与套餐层级差异极大，硬上限会人为压低吞吐；改由 `main` 根据额度摘要与在跑数动态平衡，遇限流立刻标耗尽即可。
