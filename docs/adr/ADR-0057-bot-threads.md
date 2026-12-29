---
schemaVersion: archcontext.adr/v1
title: K8 Bot 线程：协调者 main + 并行执行者线程（memory-reader、跨 Turn 会话续接、双向信箱、自动归类与生命周期）
decidedAt: 2026-12-04
appliesTo:
  - capability.sdk.sdk-root
  - module.sdk.bot-collaboration
  - module.sdk.host
---

# ADR-057：K8 Bot 线程

群聊引擎的下线及后续 Host 群组模型见 [ADR-0080](./ADR-0080-remove-rooms.md)；跨 Bot `delegate` 的移除与 `continue_thread` 见 [ADR-0083](./ADR-0083-remove-cross-bot-delegate.md)。

> **来源与追踪**：[#2708](https://github.com/Ancienttwo/byok-sdk/issues/2708)、[#2707](https://github.com/Ancienttwo/byok-sdk/issues/2707)、[#2712](https://github.com/Ancienttwo/byok-sdk/issues/2712)、[#2751](https://github.com/Ancienttwo/byok-sdk/issues/2751)、[#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856)（Bot 线程重构：协调者 + 并行线程）与 [#3021](https://github.com/aimpact-inc/byok-sdk/issues/3021)（移除 Main Bot 直接 Bot 管理动作）。下游为 AiphaBee。
> **承接与关联**：[ADR-046](./ADR-0046-bot-shape-agent-unit.md)（Agent 是核心包单位；一个 Bot 一个 home、一份 persona、一份记忆、一个 writer；执行者线程作为 `memory-reader` 可按线程选择不同 runtime 与模型）、[ADR-064](./ADR-0064-model-profiles-and-provider-selection.md)（模型档案、provider 白名单、每小时额度读取与选型复核）、[ADR-058](./ADR-0058-external-effect-tools.md)（外部工具与权限）、[ADR-059](./ADR-0059-watch-triggers.md)（watch 线程与命中触发）。
> **修订**：修订 2026-12-07（[#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856)）：确立「协调者 `main` + 并行执行者线程」模型，规定线程 `memory-reader` 并行执行与跨 Turn 会话续接、资源文件夹与工具可写面、双向信箱、自动归类、状态与生命周期、默认 `auto` 自主度、`ask_user` 推荐与后果字段、精简 IM 通知、Main Bot / Captain 规则与 `bot-turn-outcome.v3` / `K8_FORMAT = 9`；修订 2026-12-10（[#3021](https://github.com/aimpact-inc/byok-sdk/issues/3021)）：移除 Main Bot 直接创建、编辑、删除 Bot 的 outcome 动作（`create_bot`、`update_bot`、`delete_bot`），合约升级至 `bot-turn-outcome.v4`，`K8_FORMAT = 11`、`STORE_VERSION = 10`、`SWITCH_EXPORT_VERSION = 6`。
> **签核与推进范围**：原案 2026-12-04 签核；2026-12-07 随 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856) 融入 Owner 当日决定并原地修订，P0 文档 PR 后进入 P1/P2 实现与 `docs/spec.md` 同步。
> **修订 2026-12-26（[#3524](https://github.com/aimpact-inc/byok-sdk/issues/3524) Step 4b，对齐 [ADR-0094](ADR-0094-align-with-rust.md) / `byok-rust` `docs/research/2026-12-23-bot-rules.md#已定` 规则 1–6、14–18）**：
> - **按行存储与零盯盘表**：Host 账本（`K4_FORMAT = 2`）、K8 协作状态（`K8_FORMAT = 13`，`BotRowStore` 13 种行类型 + 只读 `RowCheck` 矩阵）与托管示例（`STORE_VERSION = 12`）全部按行存入统一 `extension_rows`/`extension_places`/`runs`/`requests`/`queues`，取消整租户 JSON blob 与 `assemble()`/`split()`；盯盘行已于 [#3525](https://github.com/aimpact-inc/byok-sdk/issues/3525) 移出核心。
> - **队列与未决询问上限（规则 1、6；修正 #20）**：单线程队列上限 `THREAD_QUEUE_LIMIT = 64`；单线程同时未决的问题与确认卡合计上限 `THREAD_OPEN_ASKS_LIMIT = 16`，每张未决卡片或问题占用队列 1 个保留槽，确保回答或确认永不因队满被拒。
> - **消息合并（规则 2、3）**：合并键移除 `configKey`（模型/profile 变更不再切分已开批次），字节上限仅计正文 UTF-8 字节数。
> - **取消、停用与主线程续接（规则 4、5、14、16）**：取消未开始的 Turn 保留线程之前的 `Thread.last` 事实；停用/归档 Bot（`SetStanding`/`BotStopped`）同时中止运行中的 Run 并推进 `Bot::clock`；主线程支持 `Setup::can_resume` 与显式 `clearContext`（清上下文不丢未决卡片、问题与线程）。
> - **权限层级、回报、续跑与重新排队（规则 15、17、18；修正 #10、#13、#18、#19）**：`Authority` 扩展为 `'outside' < 'bot' < 'owner'`，`'outside'` 权限 Turn 仅可回复或 `ask_user`；保留 `resolve_thread` 显式拒绝（`not_own_thread`）与 `consumeRootReports`；卡片结算/取消/拒绝与 `action_result` Turn 合并为单次提交并移除 `decisionReported`；保留每线程 4 次与每 root 16 次两项 `continue_thread` 上限并移除冗余存储字段 `Budget.continuation`；`ThreadReport` 仅存 `turnId` 与结构事实（读取时按需渲染摘要），`Budget.ofMain` 仅对主线程派生工作回传 3 秒去抖回报；`Report::NotStarted` 在队头重试一次后转为 `Declined`；`forward` 通过 `Receipt` 去重；`wouldDo` 拒绝并入 `TurnEnd`。
> **修订**（2026-12-29，[ADR-0094](ADR-0094-align-with-rust.md) 第 1 节第 7 条）：线程和回合的规则、上限、状态和存储改用 Rust 版。冲突时以 [spec 的 K8 Bot threads](../spec.md#k8-bot-threads-2712) 为准。

## 1. 背景与目标模型

用户在一个 Bot 里会同时推进多件不同轻重的任务：每件事需要独立的对话上下文、状态、工作目录和合适的模型，能够并行执行、单独关闭，同时共享同一个 Bot 的人格与长期记忆。

为满足这个目标，每个 Bot 内部按三层分工运行：

- **`main`（协调者）**：每个 Bot 恰有一个 `main` 线程，是 Bot home 唯一的日常对话 writer（与 dream、persona 投影共用单 writer 规则）。负责理解需求、与用户沟通、发掘遗漏、给出建议、拆解任务并选 provider 开线程、把用户消息归类到对应线程、接收线程回报和写入长期记忆。它只保留只读工具与调度动作，不亲自改文件或做外部操作，在设备上永远拥有预留槽位。
- **执行者线程（非 `main`：`owner`、`bot`、`routine`、`watch`）**：每件事一个线程，以 `homeAccess: 'memory-reader'` 身份并行运行，跨 Turn 续接会话，拥有独立 run 目录、Bot 资源文件夹写入能力与 Bot 启用的执行工具；按线程绑定选定的 provider（runtime 与模型）。
- **K8 / Host（唯一事实来源）**：维护线程记录、双向信箱、单线程单活秩序、Bot 与设备并发槽位、纯函数状态计算与 provider 可用性校验。核心包 K4 不认识线程，只按 Agent 串行 writer 并放行全部 `memory-reader`。

每个 Bot 只管理自己的线程；没有用户要求时，Bot 之间不读取对方线程。跨 Bot 协作由 Host 群组 BBS 与显式转发完成（[ADR-0080](./ADR-0080-remove-rooms.md)、[ADR-0083](./ADR-0083-remove-cross-bot-delegate.md)）。

## 2. 决定

**D1. 线程是 K8 的记录，每个 Turn 属于一个线程。**

- `Thread` 字段：`id`、`botId`、`title`（非空白，≤ 80 码位）、`origin`（`main` | `owner` | `bot` | `routine` | `watch`）、`state`（`open` | `closed`）、`provider?`（非 `main` 线程绑定的 Host `models` 模板键，见 [ADR-064](./ADR-0064-model-profiles-and-provider-selection.md)）、`reason?`（`open_thread` / `retarget_thread` 的选型理由，≤ 80 码位）、`session?`（`{ provider, runtimeId, profileRevision, sessionRef }`，见 D4）、`parentThreadId?`（`bot` 线程的发起线程）、`createdAt`、`closedAt?`。
- `Turn` 字段：每个 Turn 在插入时设定不可变 `threadId`；所有终止路径均写入账本提交序号 `endSeq` 与 Host 时钟时间戳 `endedAt`（终态 sync 时写入）。
- **`root` 继承规则**：一次用户输入、回答或外部触发派生出的全部工作同属一个 root。
  - 新 root：`user`、owner 本人回答的 `answer`、`routine`、`watch`、owner 转发产生的 Turn。
  - 继承 root：到期默认的 `answer`（见 [ADR-082](./ADR-0082-decision-card-expiry-and-resolve-evidence.md)）、`continuation`、`action_result`、`thread_open`、`thread_report`（回报 Turn）、`thread_message`（`message_thread` 产生的 Turn）、Bot 转发产生的 Turn。每封回报保留其来源 root；3 秒去抖合并按 root 进行，只有同一 root 的回报会并入同一封待派发的 `thread_report` `main` Turn 并记在该 root 名下，不同 root 的回报分别生成各自的回报 Turn（由 `main` 依次处理）。
- 每个 Bot 创建时即带 `main` 线程，不可关闭。没有缺省线程：每条输入与转发都必须显式写明 `threadId`。IM 适配器的入站由 Host 路由表显式写到 `main`，桌面端输入框显式带上当前线程。

**D2. 角色分工、可写面与提示词（R1、R2b、R2c）。**

- **`main` Turn（协调者）**：
  - outcome 仅包含调度与沟通动作：`open_thread`、`message_thread`、`forward_to_thread`、`ask_user`、routine 动作（`create_routine`、`update_routine`、`cancel_routine`）、`react`、`retitle_thread`、`retarget_thread`、`status_note`；当该 Bot 是 Main Bot 且处于 owner 权限的 `main` Turn 时，同时提供 `team_note`；协调者 `main` 对 Bot 档案保持只读，不直接提供 `create_bot`、`update_bot`、`delete_bot`（[#3021](https://github.com/aimpact-inc/byok-sdk/issues/3021)）。
  - `main` 不提供 `continue_thread`，也不提供 `confirmable_action`。
  - 两种角色都不提供 `resolve_thread`：线程只由 owner 关闭或由 Host 按 D9 空闲自动关闭（[#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144)）。
  - 工具面：只保留只读能力；长期记忆写入只经 `memory_save`；MCP / 连接器工具仅开放只读工具。只读执行由 adapter 能力 `RuntimeAdapterDescriptor.coordinator: 'tools-off' | 'prompt-only'` 声明，在 runtime 能强制执行的位置强制关闭，无法强制时走提示词约束（Owner 2026-12-07 决定）：Claude Code 与普通 Pi 声明 `tools-off`（在 `main` offer 关闭原生写文件和 shell 工具），Codex 声明 `tools-off`（对该 offer 启用只读沙盒），agy 在 macOS 上声明 `tools-off`（经 `--gemini-dir <Agent home>/.byok/agy` 拒绝原生写文件与 shell 命令，[#2874](https://github.com/aimpact-inc/byok-sdk/issues/2874)），在 Linux 与 Windows 上声明 `prompt-only`（依靠协调者提示词、技能与事后记忆审计）。未声明 `coordinator` 能力的 runtime 不能担任 `main`（[ADR-064](./ADR-0064-model-profiles-and-provider-selection.md) D6）。
- **执行者线程 Turn（`owner`、`bot`、`routine`、`watch`）**：
  - outcome 动作：支持单线程续跑 `continue_thread`（[ADR-0083](./ADR-0083-remove-cross-bot-delegate.md)）、`ask_user`、`confirmable_action`、`react`（仅对本线程存活的人类 `user` 输入）、`status_note`。`watch` 命中 Turn 允许 `open_thread`（开启只读分析线程，遵循 [ADR-059](./ADR-0059-watch-triggers.md) 与 [ADR-064](./ADR-0064-model-profiles-and-provider-selection.md)），不提供 `continue_thread`。
  - 执行者线程不提供 `message_thread`、`forward_to_thread`、`retitle_thread`、`retarget_thread`；需要跨线程协作时经回报交给 `main` 调度。
  - 可写面由三部分构成：
    1. **线程会话 run 目录**：`<home>/.byok/runs/<taskId>/` 作为 scratch 工作目录，随会话跨 Turn 保留，会话重置或线程关闭后由清理器回收；正式产出经回复、artifact 或回报带出。
    2. **Bot 资源文件夹（R2b）**：由 `DaemonOfferOptions.resourceFolders` 传入，所有声明 `RuntimeAdapterDescriptor.readerResourceFolders: true` 的白名单 provider（Claude Code、Codex、agy、普通 Pi）均可使用。Claude Code 通过 `--add-dir`、Codex 通过 `workspace-write` 可写根目录与 `additionalDirectories`、普通 Pi 通过内部 reader home 守卫接入；agy 按 Host 顺序取第一个写入 git 文件夹的线程 worktree 作为主 `cwd`（没有时用线程 run 目录；非 git 文件夹不作 `cwd`，因为技能投影在 `cwd` 下），其余写入文件夹经 `--add-dir` 传入，读文件夹与 Claude Code、Codex 一样不经原生参数传入。`--add-dir` 不是文件系统边界，也不能撤销目录；agy 只在保存的 `cwd` 里续接，第一个写入 git 文件夹变化（移除、前面新增或换序）后的续接按 D4 设备侧断点在 claim 前拒绝，线程改开新会话（[#2874](https://github.com/aimpact-inc/byok-sdk/issues/2874) 修订 2026-12-24）。写入范围由各 runtime 自带沙盒（或普通 Pi 内部 reader 守卫）限在「线程 run 目录 + 资源文件夹」，读取不另设路径围栏。只读资源文件夹不进入任何 runtime 的原生配置，daemon 在每个执行者 Turn（含续接）的指令前用一行 JSON 列出它们的规范路径，模型据此找到上传文件，对话无需写出路径。资源文件夹是 git 仓库时，每个线程在 `<runDir>/.byok-resource-worktrees/<sha256(source)>` 下使用独立分离 git worktree 修改（随会话保留、线程关闭取消固定后在空闲 home 租约下经 `reclaimReleasedReaderWorktrees` 清理），产出经分支或回报交回；不是 git 仓库时，由 `main` 提示词要求同一时刻只派一个线程修改，不设硬锁。
    3. **外部效应与工具（R2c）**：线程直接使用 Bot 启用的外部工具（MCP 连接器、`agent-browser`、`Cua Driver`、`cf` CLI、shell）。按 [ADR-058](./ADR-0058-external-effect-tools.md) D1，Host 在所有 runtime 上对每个 MCP 工具和 Host 提供的工具执行统一的逐工具权限（`allow` / `ask` / `deny`：写操作默认 `ask`，浏览器按站点首次授权、桌面按应用首次授权，花钱、不可撤销与公开发布等高风险动作每次问，复用现有确认卡与实时审批）；原生 shell 和文件工具在 Claude Code 与 Pi 上由 Host 执行权限策略，在 Codex 与 agy 上由 runtime 自身的沙盒或模式约束（Codex、agy 经原生 shell 执行的 `cf` 写操作不经 Host `ask` 拦截）。
  - 技能按 runtime 装入各自的原生技能目录，所有白名单 runtime 均可使用。
- **提示词**：系统提示按角色拆为「协调者（`main`）」与「执行者线程」两套。协调者的派工门槛对齐 Claude Projects（owner 2026-12-08）：只凭已知内容、ContextPack、记忆或一次快速查询就能回答的，`main` 自己答；需要多次搜索或读页面、调研、对比来源、写文档/报告/组件，或超过约一分钟的工作，都算任务，`main` 先调用 `open_thread`、不先动用工具，并在回复里用一句话说明由哪个线程接手。

**D3. 同一 Bot 的线程并行执行：K8 控并发，K4 不认识线程（R2）。**

- **执行身份与核心包边界**：一个 Bot 仍对一个 Agent，共用同一个 home、一份 persona 与一份记忆。`main`、dream 和 persona 投影作为 writer 运行；所有非 `main` 执行者线程一律以 `homeAccess: 'memory-reader'` 并行运行。K4 不认识线程：`fifoHeads`（`packages/server/src/execution-core/transitions.ts`）按 Agent 只放行最早的 writer 并放行全部 `memory-reader`；托管示例（`examples/hosted-bot-collaboration/src/intents.ts`）的提交器（`HostedSubmitter.due()` 与 `claim()`）同样只串行 writer，与 `fifoHeads` 一致。
- **单线程单活**：K8 只在一个线程的上一个 Turn 终态结算后才提交它的下一个 Turn。同一线程内的严格顺序由 K8 保证，不依赖 K4；同一个会话因此不会被两个 Turn 同时续接。
- **并发上限与保留槽**：
  - 每个 Bot 同时运行的执行者线程 Turn 上限为 `BOT_THREAD_CONCURRENCY = 8`；
  - daemon 每 home 的 reader 上限 `DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME = 8`，与 `BOT_THREAD_CONCURRENCY` 保持同值；
  - 设备默认总并发 `DEVICE_CONCURRENCY = 16`、`DEFAULT_MAX_CONCURRENT_TASKS = 16`，用户可在 Settings 中按机器性能调整；
  - **`main` 保留槽**：设备级预留 `MAIN_RESERVED_SLOTS = 1` 给任意 `main` Turn（包含用户输入与回报 Turn），确保 `main` 始终有槽响应；执行者线程 Turn 计入自治工作，不得占用该保留槽；
  - **不设账号级并发上限**：各 provider 的并发平衡由 `main` 根据枚举中的额度状态与当前在跑数自行决定，运行期撞限流时立即标为 `exhausted`（[ADR-064](./ADR-0064-model-profiles-and-provider-selection.md) D5）。
  - 超出 Bot 并发或设备可用槽位的线程 Turn 暂不提交，`threadStatus` 返回 `waiting`（原因 `concurrency_full`）。daemon 拒绝 `agent_home_reader_busy` 会触发 K4 5 分钟退避并在超过 `OFFER_WAIT_MS` 后变成 `declined`，因此绝不把 daemon 上限当作队列；K8 控槽位后 `agent_home_reader_busy` 不应出现，出现即视为 Host 缺陷并记录审计。
- **`busy` 与优先级**：输入合并的 `busy` 判定按线程计算（`main` 的忙只看 `main`）；每个 `(botId, threadId)` 最多一个 open `InputBatch`。`thread_open`、`thread_message`、`forward`、`routine`、`watch` 均计入自治工作，同线程内 owner 输入优先于排队中的自治 Turn，不打断正在执行的 Turn。
- **Writer 投影排空**：有 persona 投影待执行时，K8 暂停提交该 Bot 新的执行者线程 Turn，等当前在跑的 reader Turn 结束后执行投影，防止常驻并行 reader 饿死投影。
- **记忆：事前隔离 + 事后审计**：reader offer 不提供 `memory_save`。Pi 把 home 设只读，Codex 用 `workspace-write` 限在 run 目录与资源文件夹，Claude 拒写工作目录以外。agy 只在用户打开 `runWithoutAsking` 时使用（[ADR-037](ADR-0037-minimal-guardrails.md)），经 ACP 以 `--dangerously-skip-permissions` 启动，本身不会阻止写入 home。跟进 issue 落地 ACP 权限请求或上游为 `agy acp` 支持 `--settings` 前，agy reader 依赖 `agentHomeMemoryChange` 事后审计。审计为 `reader-attributed` 时，Turn 照常结算，在线程状态旁附 `memory_warning` 并向 `main` 发送回报。线程需要写入长期记忆的结论放进回报，由 `main` 决定是否调用 `memory_save`。

**D4. 线程跨 Turn 续接会话（R2a）。**

- **会话记录与目录复用**：K8 在 Turn 终态 sync 时写入 `Thread.session = { provider, runtimeId, profileRevision, sessionRef }`。首个 Turn 新开会话。仅当线程当前的 provider、runtime 与 Bot 的 `profileRevision` 均与记录一致时，K8 才发送 `session: { mode: 'resume', sessionRef }`。daemon 通过 reader handoff 复用该会话的 `runs/<taskId>` 目录。
- **K8 可见断点**：`retarget_thread` 更换了 provider、当前模板的 runtime 改变，或 Bot 的 `profileRevision` 改变时，K8 直接发送 `fresh`，不先请求设备续接。Turn 分别记录 `sessionReset: 'retarget'`、`'runtime_changed'` 或 `'profile_changed'`。
- **设备侧断点**：reader run 目录已被清理（`AgentHomeReaderRunMissingError`）、handoff 不匹配，或 agy 会话保存的 `cwd`（handoff 的 `runtimeCwd`，每次启动时写入）与本次投影的第一个写入 git 文件夹不再一致时，daemon 用不可重试的 `reader_session_unavailable` 拒绝续接。没有 `runtimeCwd` 的旧 handoff 不作此检查；只有其 `cwd` 确实变化时，OAR 才在启动时以不可重试的 `invalid_request` 拒绝。K8 在同一 Turn 下用带固定后缀的派生 K4 intent key 重提一次 `fresh`，记录 `sessionReset: 'resume_failed'`。同步、取消与状态均追踪新的 intent；只有新 intent 失败时才按 Turn 失败处理。home 忙仍使用原有的可重试 decline。
- **ContextPack**：续接时仅发送上一 Turn 之后的增量事件，例如 `main` 发来的消息、owner 输入与相关回报。已有线程新开会话时，K8 提供线程摘要，包含最近若干 Turn 的结论与未完成事项。线程读取 home 中的实时记忆文件。
- **重开与关闭时的会话归属**（[#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144)）：关闭把 `Thread.session` 移入该次关闭的 `ThreadCleanupIntent`，线程上不再留会话。关闭时仍在执行、列在 `waitingTurnIds` 里的 Turn 晚到终态时，其 `sessionRef` 只写入那条清理记录，不写回线程，因此重开后的线程不会续接一个已交给清理的会话。重开后第一个 offer 为 `fresh` 并记录一次 `sessionReset: 'reopen'`，同时带线程摘要；之后的 Turn 按上文正常续接。
- **关闭线程的摘要来源**：关闭的线程保留最近 `contextTurnLimit` 个已结束 Turn（按 `endSeq` 排序）及其源数据，作为重开后首个 ContextPack 的 `threadDigest` 来源；`thread.clear` 清掉的历史不进入摘要。
- **Routine 会话**：routine 模板按版本冻结，因此每个 routine occurrence Turn 都新开会话（`fresh`），已有会话记录时随附线程摘要，不记录 `session_reset`。
- **固定保留（Pinning）**：新增 client API `Daemon.pinReaderSessions(agentRef, sessionRefs)`。K8 在线程开启、关闭、重开或切换会话时向 daemon 声明该 Bot 活线程的固定会话集合（上限 `BOT_ACTIVE_THREADS_MAX = 16`，包含全部未结工作线程及按最近活动补足的打开线程；`16 < 32`，不会挤爆每 home 32 个 / 7 天的 reader 清理窗口）。清理器跳过固定集合内的 run 目录，其余按既有策略清理。线程关闭或自动关闭后取消固定；重开线程从新会话开始（`sessionReset: 'reopen'`）。
- **上下文压缩与 runtime 准入**：会话上下文变长交给各 runtime 原生压缩，Host 不另设轮数上限。只有声明 `readerResourceFolders: true`、`capabilities.resume: true` 且 `!capabilities.durableLane` 的 adapter（非 durable Pi、Claude Code、Codex、agy）进入执行者白名单；durable Pi、dsh、Grok、Cursor（#3438 已移除）、OpenCode v2 不进入执行者白名单。白名单内 runtime 均须通过跨 Turn 续接与四类降级实测。

**D5. `bot-turn-outcome.v4` 动作契约与预算拆分（R1、R3、R4、R6、R8、#2751、#3021）。**

- 合约版本为 `bot-turn-outcome.v4`，不同时维护多个版本（#3021 移除 `create_bot`、`update_bot`、`delete_bot`）。凡是 `bot-turn-outcome.` 开头而 daemon 不认识的合约名，在 claim 前拒绝（fail-closed）。Host 应用 outcome 时重跑全部规则，是状态检查的唯一权威；设备侧的同一套 `@byok-sdk/protocol` 规则只用于帮助模型在本轮内自纠。
- 核心线程与互动动作：
  - **`open_thread`**：1–4 项（`openThreadMaxItems = 4`），封闭对象 `{ localId, title, request, provider, reason }`：`localId` 取自 Host 槽位（`new_thread_1`..`new_thread_4`），`title` 非空白 ≤ 80 码位，`request` 非空白 ≤ 1000 码位，`provider` 取自 Host 当前可用枚举（≤ 16 项，见 [ADR-064](./ADR-0064-model-profiles-and-provider-selection.md)），`reason` 非空白 ≤ 80 码位；拒绝空白与重复 `localId`。应用时建 `origin: 'bot'` 线程并插入 `source: 'thread_open'` 的首 Turn，`authority` 与 `hop` 继承自发起 Turn；应用时复核 `provider` 可用性，不符以 `provider_unavailable` 拒绝。
  - **`message_thread`**：`main` → 线程，1–4 项，封闭对象 `{ threadId, text }`（`threadId` 取自总览枚举 ≤ 16，拒绝重复；`text` 非空白 ≤ 1000 码位）。生成 `source: 'thread_message'`、`authority: 'bot'` 的后台 Turn，继承 root，不可再被转发。
  - **`forward_to_thread`**：`main` 在非转发的 owner `user` Turn 上可用，1–4 项 `{ messageRef, threadId, note? }`。`messageRef` 仅限本 Turn 的 `inputIds`；`threadId` 与 `message_thread` 共用同一总览枚举（≤ 16）。只整条引用转发，**不做截取原文**（截取可把「不要删 X」截成「删 X」，构成越权）；`note` 单独显示并按 `bot` authority 处理。新 Turn 继承 root、不参与合并、不可再被 Bot 转发。
  - **`resolve_thread`**：协议保留这个可选字段（封闭对象 `{ threadId }` 列表），线上格式不变；K8 不向任何角色提供它，模型仍返回的项一律以 `not_own_thread` 拒绝（[#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144)）。[ADR-0082](./ADR-0082-decision-card-expiry-and-resolve-evidence.md) §2 要求的 `evidence` 只在协议边界校验，K8 不存储。
  - **`retitle_thread`**：`main` 可用，1–4 项 `{ threadId, title }`（非 `main` 打开线程，`title` 非空白 ≤ 80 码位，拒绝重复 `threadId`）。
  - **`retarget_thread`**：`main` 可用，1–4 项 `{ threadId, provider, reason }`（非 `main` 打开线程，`provider` 取自当前可用枚举 ≤ 16，`reason` 非空白 ≤ 80 码位，拒绝重复 `threadId`）。复核 `provider` 可用后更新 `Thread.provider`，下一 Turn 按 D4 以新会话加摘要启动。
  - **`ask_user`（R8）**：`single_choice` 分支必填 `recommended`（须匹配 `options[].id` 之一，由协议合约规则校验），每项选项增加可选 `consequence`（非空白，≤ 200 码位）。
  - **`react`（#2751）**：Bot 对本线程存活人类 `user` 输入消息的表情回应，1–3 项 `{ messageRef, emoji }`，枚举本线程最近存活的至多 16 条人类输入（外部历史模式排除清屏前历史），单条消息上限 8 个不重复 RGI emoji（UTF-8 ≤ 32 字节），复用 `@byok-sdk/protocol` 的 `isReactionEmoji` 校验；Turn 末随 `applyTurnOutcome` 落地于 `ThreadsState.reactions[reactionMessageKey(ref)]`，历史消息行末尾附简短 `[reacted: …]` 回显，随 Turn 保留窗口回收。
  - **`continue_thread`（[ADR-0083](./ADR-0083-remove-cross-bot-delegate.md)）**：执行者线程专用，封闭对象 `{ request }`（`request` 非空白 ≤ 1000 码位）；在同一线程、同一 root 下续跑新 Turn，受每线程 4 次、每 root 16 次与 `rootBudget` 上限约束。
  - **`status_note`**：可选文本（≤ 120 码位），只在无结构状态原因时显示；更新总览，不触发回报 Turn；模型不能直接设置线程状态。
- **预算拆分（R4）**：
  - 每 root 开线程（`open_thread`）上限 `THREAD_OPEN_LIMIT = 4`；
  - 每 root 发话（`message_thread`）上限 `THREAD_MESSAGE_LIMIT = 8`；
  - 单线程续跑（`continue_thread`）按线程计，每线程上限 4，同一 root 合计 ≤ 16，并受 `rootBudget` 时长/费用上限约束；
  - `forward_to_thread` 仅限 owner `user` Turn（必为新 root）且不可再转发，由单次 outcome 上限 4 封顶，不扣 `open_thread` 预算；
  - Bot 级活跃线程上限 `BOT_ACTIVE_THREADS_MAX = 16`（仅计 `working`、`waiting`、`needs_you` 线程，见 D9）；
  - 触顶时按 index 从后往前拒绝，不建线程、不插 Turn，记录原因码（`thread_budget_exhausted`、`thread_message_budget_exhausted`、`bot_active_thread_limit`、`provider_unavailable`）供同线程下一 Turn 消费并在界面显示。

**D6. 线程与 `main` 之间的双向信箱（R4）。**

- **星形通信**：线程之间不直接通信，所有跨线程协同通过 `main` 中转。这条限制保护「协调者掌握全局进展且来回预算有界，不出现线程间无界互相触发」的不变量；线程需要其他线程配合时，经回报告知 `main`，由 `main` 决定是否调用 `message_thread` 或 `open_thread`。
- **线程 → `main`（回报 inbox）**：
  - 执行者线程的一个 Turn 结束时，若线程状态变为 `ready_for_review`、`needs_you`（含失败或 `provider_exhausted`），或本次执行触发 `memory_warning` 审计警告，K8 向 `main` 的 inbox 投入一封不可变回报：`{ threadId, status, reason, summary, turnId }`，并保留其来源 root（不新增 outcome schema 字段）。
  - `summary` 是回报生成时的文本快照（≤ 300 码位），独立保存，不依赖被引用 Turn 是否已被保留窗口回收。
  - `status_note` 不投入 inbox，也不起回报 Turn，只刷新 `main` 的线程总览。
  - 每个符合条件的 Turn 各投一封回报（按 `turnId` 去重），`main` 的回报 Turn 消费它（`consumedBy`）；回报不改变线程的打开状态，执行者线程靠回报交出结论，不靠结束自己。
- **回报合并与消费（按 root 隔离）**：
  - inbox 按 root 去抖 3 秒，从该 root 最早一封待处理回报算起，后到的回报不顺延窗口；
  - 对每个 root，`main` 同时至多存在一个未派发的回报 Turn（`source: 'thread_report'`），去抖窗内或派发前到达的同 root 新回报并入它，并在该 root 下运行与计费；不同 root 的回报分别生成各自的回报 Turn（由 `main` 依次处理）；
  - owner 发往 `main` 的输入 Turn 只消费与自己同 root 的待处理回报，不再另起该 root 的回报 Turn；其他 root 的待处理回报在 `main` 的 `threads` 总览中作为只读上下文可见但不被消费，owner 输入 Turn 的动作只计在 owner 输入的 root 名下，其他 root 的回报仍各自按其 root 生成并执行自己的回报 Turn。
- **帧与规则的唯一来源**：回报帧（`packages/bot-collaboration/src/rules/frame.ts`）和截断、去抖、id 规则（`rules/mailbox.ts`）以代码为准；`rules/frame.vectors.json` 是它们的共享向量，由 `frame.vectors.test.ts` 保证与代码一致。仓库外的实现（例如 flockbook 收件箱的 Rust 版）复制这份向量并跑同样的用例，不另写规格。这条限制保护「各实现产出的帧和去抖结果逐字节一致」的不变量；改规则时在同一 PR 改向量，下游重新复制即可。
- **`main` → 线程**：
  - 转达协调指令或补充上下文用 `message_thread`（`bot` authority，后台 Turn）；
  - 转交 owner 原话用 `forward_to_thread`（整条引用转发，可附 `note`，保持 owner authority）。
- **需要 owner 时**：`ask_user` 问题卡与确认卡归属发起它们的执行者线程，同时通过回报通知 `main`，由 `main` 在主对话中转告并给出线程链接。

**D7. 隔离、自动归类、转发安全与关闭处置（R5）。**

- **合并、准入、历史与背景隔离**：
  - 合并：每个 `(botId, threadId)` 最多一个 open `InputBatch`；`busy` 按线程计算。
  - 准入：线程已关闭时直接拒绝并给出可见原因，不静默改投 `main`。
  - 历史：本账本模式按 `(botId, threadId)` 过滤 Turn、卡片、问题与被拒动作；外部 `history` 读口带 `{ botId, threadId, turnId }`，`ContextTurn` 必填 `threadId`，收到不属于该线程的行即拒绝整段历史。
  - 被拒动作：`Rejection` 带 `threadId`，仅被同一线程的下一 Turn 消费。
  - 新线程首 Turn 背景（放入 ContextPack `background`，超预算最先裁剪）：`bot` 线程取发起线程最近 8 个 Turn；`owner` 线程不带。
  - 按 Bot 共享的事实：Agent home 与记忆（`MEMORY.md`、`notes/`）、dream（按 Bot 读全部线程，转发与 Bot 回复仍带数据标记，不当作 owner 指令写进记忆）、Bot 配置、routine / watch 登记。
- **自动归类（R5）**：
  - **确定性分派**：线程内直接输入、`@线程`、回答问题卡、回复某封回报（按回报的 `threadId`）均由 Host 确定性路由到对应线程。
  - **`main` 路由与 `threads` 总览**：其余落入 `main` 的用户输入由 `main` 归类。`main` 的 ContextPack 包含 `threads` 总览：全部 `needs_you` 线程加上最近活动的打开线程，合计 ≤ 16 项（与 `BOT_ACTIVE_THREADS_MAX` 同源；`forward_to_thread`、`message_thread`、`retitle_thread`、`retarget_thread` 共用同一目标枚举）。每项含标题、状态与原因、开线程时的请求、owner 在该线程里直接写的最新一条消息（`latestOwnerInput`，转发进来的不算，owner 2026-12-08：两边都要拿到用户的指令）、最近一封回报摘要与当前 `provider`；超预算时先裁 `latestOwnerInput`，再裁摘要。
  - **一句多事**：整条转发给每个相关线程并各附 `note` 说明属于该线程的部分，或用 `message_thread` 转述；不做截取原文。
  - **歧义兜底与可见反馈**：拿不准归属时调用 `ask_user`（`single_choice`，选项为候选线程加「开新线程」，带必填 `recommended` 与可选 `consequence`）。每次分派后在 `main` 回一句「已转给『X』」带链接；分错时用户一句话即可改投。
- **转发安全（不提升 authority）**：
  - 新 Turn 的 `authority` 取「转发方 Turn 的 authority」与「原文作者的 authority」中较低者（`bot < owner`）。这条限制保护「低权限或数据内容不能借转发触发 owner 管理动作」的不变量；owner 需要授权管理动作时直接在目标线程输入。
  - owner 转发 API `forward(messageRef, { botId, threadId, note? })`：`threadId` 必填；转发 owner 输入产生 `owner` authority 的新 root Turn；转发 Bot 回复时由调用方提供正文并由 K8 用账本 `contentHash` 校验（不符即拒），目标 Turn 为 `bot` authority（Bot 回复按数据处理，不能驱动管理动作）。
  - 转发只存引用 `forwardedFrom { turnId, inputId? }`，来源信息由原记录推导；按 `(messageRef, 目标线程)` 去重；被转发内容再次转发时来源仍指向最初原文；Bot 转发 Turn 不能再被 Bot 转发。
- **线程关闭（`closeThread` 与自动关闭）统一处置表**：

  | 在途事项 | 关闭时 |
  | --- | --- |
  | 排队中的 Turn | 走现有取消仲裁 |
  | 正在执行的 Turn | 执行完；outcome 照常结算，但新建的 Turn、线程、发话与转发均以 `thread_closed` 拒绝 |
  | 正在执行的外部操作卡片 | 立即中止（`cancelCard`），按结果未知结算 |
  | 待批卡片 | 置为 `expired` |
  | 未答问题 | 关闭，后续回答以 `thread_closed` 拒绝 |
  | open `InputBatch` | 丢弃，输入记为被拒并显示原因 |
  | `action_result` | 记账，不再起 Turn |
  | 会话固定与工作区 | `Thread.session` 移入持久 `ThreadCleanupIntent`（`waiting_turn` → `ready`，由 `readyThreadCleanups()` / `completeThreadCleanup()` 消费）：等正在执行的 Turn 结束并释放工作区后，再取消 `Daemon.pinReaderSessions` 固定并经 `reclaimReleasedReaderWorktrees` 清理线程的 git worktree（若有）；没有执行中的 Turn 时立即进入 `ready` |

  `reopenThread` 只把线程恢复为 `open` 并重启空闲时钟，不恢复上述任何一项，重开后的新 Turn 从新会话开始（D4）。准入仍拒绝发往已关闭线程的普通 K8 输入；桌面端 owner 在已关闭线程里发消息时，渲染层依次发出 `thread.reopen` 与 `thread.send` 两条 owner 直接命令，桥接合约不变（[#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144)）。

**D8. routine 与 watch 线程。**

- **routine 线程**：每个 routine 创建时建一个 `routine` 执行者线程，它的 occurrence Turn 进该线程；时间点模型 `(routineId, version, t)` 不变。
- **watch 线程**：每个 watch 有一个常驻 `watch` 执行者线程，命中 Turn 可按 [ADR-059](./ADR-0059-watch-triggers.md) 调用 `open_thread` 开启分析线程。
- 上述非 `main` 线程若创建时未指定 `provider`，由 Host 按该 Bot 有效可用枚举的用户优先顺序选定首项，后续可由 `main` 通过 `retarget_thread` 调整（[ADR-064](./ADR-0064-model-profiles-and-provider-selection.md) D4）。

**D9. 线程状态纯函数与生命周期（R6）。**

- `./rules` 导出纯函数 `threadStatus(thread, facts)`。状态永不存储、永不缓存，每次都由当前事实现算。
- 返回状态优先序：`resolved` > `needs_you` > `working` > `waiting` > `ready_for_review` > `idle`，附结构化 `reason`，并在非 `resolved` 状态旁暴露并列事实（`unread`、`memoryWarning`、`sessionReset`）。
- 各状态判定与结构原因：
  - `resolved`：当且仅当 `Thread.state === 'closed'`；
  - `needs_you`：未答 `ask_user`、待批卡片、运行中 reader Turn 的实时工具审批（`tool_approval`，`{ kind: 'tool_approval', taskId, approvalId }`）、`blocked` Turn、`provider_exhausted`（运行中遇额度耗尽等待更换 provider）、`failed`（最后结束的 Turn 失败且之后无成功；owner 主动取消的归 `idle`）；
  - `working`：正在执行的 Turn、正在执行的外部操作卡片；
  - `waiting`：排队中的 Turn、`concurrency_full`（因 Bot 并发或设备槽位已满暂未提交）、open batch；
  - `ready_for_review`：仅适用于非 `main` 线程；当线程最近一次结束的 Turn 的 `endSeq > lastViewedSeq` 时进入（所有终止路径均写 `endSeq`）。**`main` 永不进入 `ready_for_review`**，只使用未读标记；
  - `idle`：其余情形（含定时 routine 的下次运行时间、watch 健康状态，或在无结构原因时展示 `status_note`）。
- 生命周期规则：
  - **主动结束**：只有 owner 通过 `closeThread(threadId)` 关闭；模型角色不结束线程（[#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144)）。`main` 不可关闭。
  - **收件箱整理**（[#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144#issuecomment-7646503565)）：桌面端把 `owner`、`bot` 中未读满 3 天的 `ready_for_review` 结果合并为一组，覆盖全部可见 Bot，不受模型总览 16 条的限制。owner 直接选择关闭、搁置（Park）或明天提醒（Later）。提交时复核结果 `endSeq` 和资格，过期选择失效。关闭复用 D7。Later 只让该结果延后 24 小时。Park 写在 `Thread.review`，暂停整理提醒、自动关闭和会话固定，保留所有阻塞和审批。查看和全部已读不解除 Park，只有 owner 新消息或明确恢复才解除。模型没有这些操作，不额外发推送。
  - **7 天自动关闭**：只对未搁置的 `idle` 生效。`owner`、`bot` 线程在「最后一个 Turn 的 `endedAt`」与 `Thread.idleFrom` 两者较晚者之后 7 天由 Host 自动关闭，执行 D7 统一关闭处置并取消会话固定。`idleFrom` 在三处写入：一次真实的 closed → open 重开、明确恢复搁置的线程，以及把线程从 `ready_for_review` 变成 `idle` 的那次查看；对已是 `idle` 的线程再次查看不重启时钟。没有已结束 Turn 的线程，以及 `main`、`routine`、`watch` 线程，不自动关闭。其他不经 Turn 结束进入 `idle` 的路径（卡片结果、委派结论）沿用上述两个锚点中较晚者。
  - **活跃线程上限**：每个 Bot 同时存在未结工作（`working`、`waiting`、`needs_you`）的线程上限为 `BOT_ACTIVE_THREADS_MAX = 16`，与 `main` 总览上限同源。
  - **改名**：owner 命令 `renameThread(threadId, title)` 与 `main` 动作 `retitle_thread`（仅适用于非 `main` 线程，`title` 非空白 ≤ 80 码位）。
- 规则附黄金 fixture 向量，与现有 `*-vectors.test-support.ts` 一致。

**D10. 自主度、决策卡、IM 通知与 Main Bot / Captain（R7、R8、R9、R10）。**

- **自主度（R7）**：Bot 默认自主度为直接执行（`auto`，沿用现有枚举值）：Bot 自己发起的线程直接建立并执行，对外动作按 [ADR-058](./ADR-0058-external-effect-tools.md) 的统一工具权限规则放行或走确认卡。`observe` 保留为用户可选的保守模式：在 `observe` 模式下，Bot 自己发起的自治动作（自治触发的 `open_thread`、`create_routine`）记入 Suggested（would-do），由 owner 输入直接触发的 `open_thread` 照常直接建立。
- **决策卡（R8）**：`ask_user.single_choice` 必填 `recommended`（须匹配某选项 `id`）并支持每项可选 `consequence`（≤ 200 码位）。
- **IM 通知（R9）**：IM 渠道只承载 `main` 的对话与提问。不发送每 Turn 一条的线程通知；执行者线程的进展与结论经回报由 `main` 自然回复进 IM；只有当某个执行者线程进入 `needs_you` 时，向 IM 发送一条带线程标题、原因与打开链接的通知，回答、确认与后续操作在应用内完成。
- **Main Bot 与 Captain（R10）**：
  - 保留 Main Bot 角色，`mainBot` 字段、`setMainBot`、`set_main_bot`、`requireMain` 与 `docs/spec.md` §8.8 的命名和语义保持不变。
  - 每个 Bot 各有自己的性格、职责与线程；Main Bot 不是其他 Bot 的上级，只多一项在 owner 权限的 `main` Turn 下记录 `team_note` 的权限，不直接新建、修改或删除其他 Bot（Bot 创建改由执行者线程的确认卡经 owner 确认后由 Host 写入，见 [#3021](https://github.com/aimpact-inc/byok-sdk/issues/3021)）。不另设「默认 Bot」字段。
  - 首次运行时 Host 创建的唯一初始 Bot 叫 **Captain**，它就是 Main Bot（配通用协调者 persona；名字可由用户修改），其余 Bot 由用户自行定义。

**D11. owner API、版本与升级。**

- `BotCollaboration` 线程相关方法：
  - `openThread(botId, { requestId, title, provider? })`：按 `requestId` 幂等建 `owner` 线程，不插 Turn；首条消息同样经 `input(..., { threadId })` 进入 K8；
  - `input(..., { threadId })`：`threadId` 必填；
  - `closeThread(threadId)`：按 D7 处置表关闭，`main` 拒绝关闭；
  - `reopenThread(threadId)`；
  - `renameThread(threadId, title)`：非 `main` 线程改名；
  - `markThreadViewed(threadId)`：记下当前账本提交序号；
  - `forward(messageRef, { botId, threadId, note? })`：`threadId` 必填。
- 各包随同一版本发布，遵循空库切入原则（[#3524](https://github.com/aimpact-inc/byok-sdk/issues/3524)，不提供旧格式就地迁移器）。
  - outcome 合约：`bot-turn-outcome.v4`；
  - K4/K8 账本格式：`K4_FORMAT = 2`、`K8_FORMAT = 13`（按行存入 `extension_rows`/`extension_places`）；
  - 托管示例存储：`STORE_VERSION = 12`（按行存入 `extension_rows`/`extension_places`/`runs`/`requests`/`queues`）；
  - owner 切换导出：`SWITCH_EXPORT_VERSION = 6`（仅接受版本 6）；
  - 桌面端 Host 存储保持 `SCHEMA_VERSION = 20`（`standing_rules` 表移入 K8 Bot 行存 `k8.rule`）。
- `check:api-surface`、`check:version-authority`、`check:upgrade-manifest` 必须通过；升级清单写明旧格式账本与存储需新建。

**D12. 对下游的限制、保护的不变量与合规做法。**

1. **线程只能经 K8 API 建立、改名、关闭与重开，线程状态只能取 `threadStatus`。**
   - 保护的不变量：线程生命周期与状态只有 K8 一个事实来源，不出现账本状态与界面状态分叉。
   - 下游做法：界面与 Board 只读投影 `threadStatus` 的结果、结构原因及并列事实（`memory_warning`、`session_reset`），按自身 UI 语义映射展示，不另算状态、不缓存状态字段。
2. **每条输入与转发必须显式提供 `threadId`，不设缺省隐式路由。**
   - 保护的不变量：消息不会因隐式路由落进错误线程或造成跨话题串线。
   - 下游做法：IM 适配器在 Host 路由表中显式写入 `main` 的 `threadId`；应用内输入、回复和 `@线程` 控件显式携带目标 `threadId`。
3. **Bot 表情回应（`react`）只能经 Turn outcome 在 Turn 末落地，不提供 owner 写入接口，也不在 Host 另存副本。**
   - 保护的不变量：回应作为账本单一事实，与模型上下文回显和保留窗口完全一致。
   - 下游做法：在 offer 中开放 `react` 片段，界面在人类输入消息行按 `ThreadsState.reactions` 与 `reactionMessageKey` 的顺序只读展示。
4. **`main` Turn 不开放 `confirmable_action` 与 `continue_thread`，写文件与 shell 按 runtime 的 `coordinator` 能力限制。**
   - 保护的不变量：协调者保持只读、低风险、随时有槽响应用户；所有修改与外部效应都落在带独立工作区和权限边界的执行者线程内。
   - 下游做法：依据 `RuntimeAdapterDescriptor.coordinator: 'tools-off' | 'prompt-only'` 选用协调者 runtime（Claude Code 与普通 Pi 关闭原生写文件与 shell；Codex 启用只读沙盒；agy 在 macOS 上为 `tools-off`，经 `<Agent home>/.byok/agy` 拒绝写文件与 shell，在 Linux 与 Windows 上为 `prompt-only`，以协调者提示词、技能与事后记忆审计约束）；需要修改文件或触发外部操作时，由 `main` 经 `open_thread` / `message_thread` 交给执行者线程执行，进展通过回报自动回到 `main`。
5. **并发上限由 K8 槽位计数控制，不得把 daemon 的 `agent_home_reader_busy` 拒绝当排队机制。**
   - 保护的不变量：排队状态对用户可见（`waiting: concurrency_full`），且不会触发 K4 的 5 分钟退避与 offer 过期失败。
   - 下游做法：通过配置 `BOT_THREAD_CONCURRENCY` 与设备并发（同步配置 daemon 的 reader 上限与任务并发上限）调节并发度。
6. **IM 渠道只投递 `main` 对话与执行者线程的 `needs_you` 通知。**
   - 保护的不变量：IM 单通道里用户的文字回答不会落入看不到问题的线程，也不会产生逐 Turn 通知噪声。
   - 下游做法：常规进展经由 `main` 回报汇总并在 IM 回复；需要人工介入时通过 `needs_you` 通知链接回到应用内对应线程处理。
7. **协调者 `main` 不直接提供 `create_bot`、`update_bot`、`delete_bot` 动作（[#3021](https://github.com/aimpact-inc/byok-sdk/issues/3021)）。**
   - 保护的不变量：协调者 `main` 对 Bot 团队档案保持只读，模型输出不能绕过 owner 确认直接增删改 Bot 档案或归档现有 Bot。
   - 下游做法：需要由 Bot 协助创建新 Bot 时，在执行者线程经 Host 提供的 `confirmable_action` 确认卡向 owner 提出草案，确认后由 Host 档案权威写入；修改或归档 Bot 由 owner 在应用设置中操作，或由外部团队权威经 `applyTeam` 同步快照。
- **AiphaBee 同步跟进**：在同一次 `update:byok` 与 `LOCAL_BOT_MIN_AGENT_BUILD` 升级中更新 spec、线程 UI 与 IM 通知逻辑，不设无线程模式。

## 2a. 原则核对（唯一事实来源、无兼容路径、第一性原理）

**唯一事实来源。**

- 线程状态只由 `threadStatus` 算出，不存储、不缓存；`resolved` 由 `Thread.state` 推出（D9）。
- outcome 规则的唯一权威在 Host 应用时的检查；设备侧复用 `@byok-sdk/protocol` 的同一套校验仅用于模型本轮自纠（D5）。
- 转发只存引用 `forwardedFrom { turnId, inputId? }`，来源线程、作者与 authority 从原记录推导（D7）。
- 线程归属只有不可变的 `Turn.threadId` 一处；合并键、历史与被拒动作均由此派生（D1、D7）。
- 线程回报是不可变快照，不依赖 Turn 保留窗口；`BOT_ACTIVE_THREADS_MAX = 16` 与 `main` 线程总览上限同源（D6、D9）。
- 线程会话记录唯一存于 `Thread.session`，活跃保留集合由 K8 通过 `Daemon.pinReaderSessions` 单点声明（D4）。

**无兼容路径。**

- 只支持 `bot-turn-outcome.v4`，daemon 对未知 `bot-turn-outcome.*` 合约名在 claim 前拒绝（D5）。
- `K8_FORMAT = 11`、托管 `STORE_VERSION = 10`、`SWITCH_EXPORT_VERSION = 6` 均拒绝旧格式。桌面端只在升级时转换格式 17，运行时只写格式 18（D11）。
- 输入与转发一律显式携带 `threadId`，不设隐式缺省路由；不设「单对话模式」开关；IM 渠道不发逐 Turn 线程通知；执行者线程一律并行执行，默认自主度为 `auto`。

**第一性原理。** 用户要在一个 Bot 内同时推进多件任务且互不串线，同时保持人格与长期记忆统一。最小且自洽的架构是：一个 Bot 仍对应一个 Agent home 和唯一 writer（协调者 `main`），所有任务线程作为 `memory-reader` 在各自固定 run 目录里并行执行并跨 Turn 续接，通过星形双向信箱与 `main` 汇总和路由，由 K8 统一掌控单线程单活、并发槽位、状态计算与生命周期。

## 3. 为什么不违反 ADR-046

[ADR-046](./ADR-0046-bot-shape-agent-unit.md) D2、D4、D5 确定了 Agent 是核心包的单位，核心包不认识 Bot 与线程状态，K8 是无模式开关的 1:1 参考实现。本 ADR 完全落在这三条边界内：

- **一 Bot 仍对一 Agent**：一个 Bot 只有一个 home、一份 persona、一份记忆和一个 writer；执行者线程以 `memory-reader` 身份复用同一个 home 并按线程选 runtime 与模型（ADR-046 D2），不拆成 1:N 多 Agent。
- **核心包保持中立**：K4 不认识线程，只按既有 `fifoHeads` 串行 writer 并放行全部 `memory-reader`；所有线程状态、双向信箱、并发计数与路由逻辑都留在 K8 包和 `@byok-sdk/protocol` 的无状态契约中（ADR-046 D4）。
- **没有模式开关**：每个 Bot 统一采用「协调者 `main` + 并行执行者线程」模型，状态机没有按模式分叉（ADR-046 D5）。

## 4. 后果

- **好处。** 同一个 Bot 内可同时并行推进至多 8 个执行者线程且跨 Turn 保持会话上下文；`main` 永远有预留槽位，不被后台长任务堵死；记忆保持唯一权威而不被并行写入破坏；`main` 能按任务复杂度动态选择最合适的 provider，并自动归类多话题输入；IM 只保留主对话与 `needs_you` 提醒。
- **代价（写记忆收口）。** 执行者线程不能直接调用 `memory_save`，需要把应长期记住的内容写入回报，由 `main` 决定沉淀或经 dream 吸收。这是单 writer 不变量的直接代价。
- **代价（投影排空与非 git 目录）。** Bot 变更 persona 触发投影时，K8 需短暂停发新线程 Turn 等在跑 reader 结束；非 git 资源文件夹的并发写协调依赖 `main` 提示词纪律而不加文件硬锁。
- **代价（设备资源与保留窗口）。** 设备默认并发为 16，低配机器需在 Settings 调低并发度（P2 门禁包含 16 槽压测及 Mac mini 16 进程内存与 CPU 实测）。保留窗口按线程计算：每个打开的线程保留其下一 ContextPack 所需 Turn，关闭的线程保留最近 `contextTurnLimit` 个已结束 Turn 供重开后的摘要使用，其余随 root 确认按现规则回收；`idle` 超过 7 天的非定时/非 watch 线程自动关闭并释放固定会话。
- **开发与发布节奏（#2856 §5–§6）。** 开发分 A 组（K8 协调者、双向信箱、归类、状态生命周期、自主度、决策卡、IM、Main Bot/Captain）与 B 组（并行并发、会话续接与固定、daemon 工具授权与资源文件夹、provider 选择与额度），两组都合入后在同一个 train 发布，账本只升级一次。

## 5. 不采用的方案

- **线程 = 独立 Agent（1:N 映射）。** 会导致同一 Bot 的记忆按 home 分裂、persona 反复投影以及大量短寿命 home 的回收问题（ADR-046 §3）。
- **同一 Bot 的所有线程共用单 writer 串行执行。** 后台长任务会阻塞同一个 Bot 的其他话题，用户被迫为了并行把同一职责拆成多个 Bot，违背「一个 Bot 并行处理多件事」的产品目标。
- **重载 `delegate`（自委派即开线程）。** 混淆同线程续跑与新建独立线程的语义，也干扰跨 Bot 委派规则。
- **用 daemon 的 `agent_home_reader_busy` 做并发排队。** 会触发 K4 5 分钟退避并在超过 `OFFER_WAIT_MS` 后变成 `declined`，也无法向界面给出清晰的 `waiting` 原因。
- **设置账号级并发硬上限。** 各订阅账号的动态速率限制随时变化，硬上限既容易浪费额度又拦不住真实限流；改由 `main` 按实时额度与在跑数平衡、运行期遇 `quota` 失败立刻标 `exhausted` 更直接。
- **允许 Bot 截取原文转发（`excerpt`）。** 模型截取可能改变原意（例如把「不要删 X」截成「删 X」），造成越权；只允许整条引用转发加独立 `note`，或以 `bot` authority 用 `message_thread` 转述。
- **让模型角色结束线程（`resolve_thread`）。** 模型在结论交出后自行关线程，owner 随后的追问要么被拒，要么丢掉会话；空闲自动关闭与 owner 关闭已覆盖收尾，回报负责交出结论（[#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144)）。
- **只在桌面 Host 投影线程，不进 K8 账本。** 合并、准入、历史、回报与状态将失去单一事实来源。
