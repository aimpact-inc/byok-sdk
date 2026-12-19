# 线程历史检索可见范围、召回质量与总 Token 成本评估（#3327 · R7a）

结论：**暂不落地生产级只读 MCP 历史检索入口（defer）。** 本次对照在 24 轮（`DEFAULT_PLAN`）与 40 轮长线程样本上证实：试验性单线程只读检索（复用 `botHistory` 边界）可把 40 轮 `external_history` 的早期证据引用正确率从 `0.10–0.20` 拉到 `1.00`，并找回全部被裁剪的未决卡片/问题；但 (1) K8 本机账本**不保存 Bot `reply`**，仅搜本机账本的 reply 召回仍为 `0/5`；(2) 无实时 provider prompt-cache 遥测支撑，多轮工具往返在 `full_pack` / `fresh_digest` 上把累计未缓存输入推高到基线 `full_pack` 的 **6.5× / 4.3×**（仅 `resume_delta` 为 **1.15×**）；(3) 现行主要缺口是预算与遗漏统计不一致（`resume_delta` 静默丢弃旧未决项、`threadDigest.openItems` 丢失 `draft` 并计入 `omittedBackground`、`32 KiB + 46 KiB > 64 KiB`），而非缺少检索协议。全部 6 类 ADR-057 D7 负向隔离边界均通过（零内容、零目录泄露），另记录一处防御性加固建议（`rules/context.ts:363`）。

本单只新增确定性测试/评估套件与本报告，不改产品代码、存储格式或 `ledger-history-benchmark/**`。设计与验收以 [#3327](https://github.com/aimpact-inc/byok-sdk/issues/3327) 和 [#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322) 为准。

## 复现方式与环境

```bash
bun run --filter @byok-sdk/bot-collaboration typecheck
cd packages/bot-collaboration && PRINT_3327_METRICS=1 bunx vitest run src/__tests__/thread-history-retrieval.test.ts
```

代码位于 [thread-history-retrieval.test.ts](../../packages/bot-collaboration/src/__tests__/thread-history-retrieval.test.ts) 与 [evaluator.ts](../../packages/bot-collaboration/src/__tests__/thread-history-retrieval/evaluator.ts)，只读复用 [#3324 fixture.ts](../../packages/bot-collaboration/src/__tests__/ledger-history-benchmark/fixture.ts) 的 `DEFAULT_PLAN`（`requestBytes: 600`、`replyBytes: 2500`）与 `text()` 确定性文本生成器，不生成 70 MB SQLite 文件；单次运行 **1.11 s**（测试执行 **362 ms**，9/9 通过）。

| 项 | 值 |
| --- | --- |
| 基线提交 | `d1d6a718f94baa26a42b6735f8957835f88ad81f`（`origin/main`） |
| 系统与运行时 | Darwin arm64，Node `v24.22.1`，Bun `1.4.5`，Vitest `5.1.0` |
| 样本规模 | `t24`（24 轮，12 组已结卡片/问题 + 2 待批卡片 + 2 未答问题 + 1 条 2,600 B 转发 Turn）；`t40`（40 轮，同上再加 12 张待批卡片 + 12 个未答问题）；每样本植入 5 组早期/近期事实 token（`EV_REQ_*` 与 `EV_REP_*`）；本地耗时取 15 次中位数（1 次预热） |
| Token 估算口径 | **UTF-8 字节为精确真值**；`estTokens = Math.ceil(utf8Bytes / 4)` 为英文/ASCII JSON 粗估（典型误差约 ±10–20%；中文 UTF-8 密度不同，通常约 1.5–2.5 B/token） |
| 缓存数据限制 | **无真实 provider tokenizer 与线上 prompt-cache 遥测数据。** `exactCrossTurnPrefixBytes` 为相邻两轮指令的精确 UTF-8 公共前缀字节；`uncachedDeltaEstTokens` 为理想化“前缀只写一次、动态后缀与检索结果增量计费”的理论下界估算，不是实测账单 |

## 实际代码路径与分类型预算实测

追踪 `packages/bot-collaboration/src/{host-config.ts,rules/context.ts,host-sync.ts,rules/history.ts,rules/threads.ts,rules/terminal-facts.ts}` 的实际路径：

- **配置校验（`validateHostConfig`，`host-config.ts:123-220`）**：`contextMaxBytes` 默认 `HISTORY_MAX_BYTES = 32_768`（32 KiB，仅约束 `Request` + 除 `history` 外的 `ContextPack`）；`contextTurnLimit` 默认 **`HISTORY_MAX_ITEMS = 100`**（而非 `DEFAULT_CONTEXT_TURN_LIMIT = 12`）；`instructionMaxBytes` 默认 `DEFAULT_INSTRUCTION_MAX_BYTES = 65_536`（64 KiB）；`handoff` 默认 `DEFAULT_HANDOFF_BUDGETS = { recentBytes: 40_960, earlyBytes: 6_144, totalBytes: 47_104 }`（40 / 6 / 46 KiB）。
- **下限校验（`minimumInstructionBytes`，`rules/context.ts:23-25`）**：`floorPlain = 23_887 B`（`SYSTEM_PROMPT`）、`floorWatches = 25_259 B`（`SYSTEM_PROMPT_MAX`）。`validateHostConfig` 只校验该下限、`withHostInstruction` 与 `checkDreamInstruction`，**不校验 `contextMaxBytes + handoff.totalBytes`**，且 `turnInstruction` / `botTurnInstruction` / `syncTurn` 在运行期**不拦截超过 `instructionMaxBytes` 的普通 Turn 指令**。
- **独立历史裁剪（`contextPack`，`rules/context.ts:407-446`）**：`cards` 与 `questions` 被硬性截断为 `Math.min(turnLimit, DEFAULT_CONTEXT_TURN_LIMIT) = 12`（待决项优先）；`rejectedActions` 按 `turnLimit`（默认 **100**）截断；`history` 独立交给 `buildHandoffPack(rows, handoff)`，不受 `contextMaxBytes` 与 `turnLimit` 约束。
- **三种会话模式（`botTurnInstruction`，`rules/context.ts:356-398`）**：
  - `sessionMode: undefined`（`full_pack`）：完整 `botHistory` 进 `buildHandoffPack`。
  - `sessionMode: 'resume'`（`resume_delta`）：以 `state.turns` 中最后带 `endSeq` 的 Turn 为 `checkpoint`，只保留其后的 `delta` Turn，且把 `cards`/`questions` 过滤为仅 `recent`（`last` + `delta`）关联项。**过滤发生在 `contextPack` 之前**，所以更早的未决卡片/问题会被静默丢弃，而 `omittedPendingCards` / `omittedPendingQuestions` 仍为 `0`。
  - `sessionMode: 'fresh'` 与 `sessionReset: 'resume_failed'`（`retryDeclinedResume`，`rules/terminal-facts.ts:111-124` 清空 `thread.session` 并标 `resume_failed`）：置 `turns: [turn]`、`cards: []`、`questions: []`，改构建 `threadDigest = { conclusions, openItems, forwards? }`。其中 `conclusions` 取 `completed.slice(-limits.turnLimit)`（默认 **100**）并优先把完整 `reply` 填入 `summary`；`forwards` 每条 `request` 按 `FORWARD_DIGEST_MAX_BYTES = 2_048` UTF-8 字节截断（保留前缀 + `…`）；`openItems` **无 12 条上限**，但只留 `{ kind, id, summary }`（丢弃 `draft`）。三者都放进 `leading`（`rules/context.ts:202-205`），超 32 KiB 时由 `fitHistory` 最先从头部裁剪并计入 `omittedBackground`，不会增加 `omittedPendingCards` / `omittedPendingQuestions`。
- **父线程背景（`backgroundThread` / `botHistory`，`rules/context.ts:300-319`）**：仅在 `turn.source === 'thread_open'` 时取 `parentThreadId` 最近 `THREAD_BACKGROUND_TURNS = 8` 轮，不走 `handoff`，只经 `fitHistory` 的 `leading` 受 32 KiB 约束。
- **外部历史入口（`readExternalHistory`，`host-sync.ts:224-250`）**：每次读取带 `bounded(..., historyTimeoutMs)`（默认 10 s）与 `contextTurns(..., threadId)` 校验；任意一行格式错误、`threadId` 不符、超时或父线程背景读取失败，均抛出并把 `turn.id` 加入 `ctx.unread`（`syncTurn` 在 `rules/sync.ts:334` 不冻结 Turn，零原文进模型）；dream 读取失败写 `null`。

实测各输入类别真实边界：

| 输入类别 | 实测值 | 说明 |
| --- | --- | --- |
| `validateHostConfig` 默认下限 | `floorPlain = 23,887 B`，`floorWatches = 25,259 B` | 低于 `instructionMaxBytes = 65,536 B` |
| `contextMaxBytes + handoff.totalBytes` | `32,768 + 47,104 = 79,872 B`（78 KiB） | 标称上限已超出 64 KiB `instructionMaxBytes` |
| 实测超 64 KiB 普通指令 | **`78,971 B`** | `t24` `external_history` + 25 KB request，未触发拦截 |
| `rejectedActions`（30 条样本） | 保留 **30** 条（上限 100） | `cards` / `questions` 同步被压到 **12** 条（`omittedPending* = 18`） |
| `fresh_digest` `conclusions` / `openItems`（30 轮 + 60 未决） | `turnLimit=100`：30 / 60；`turnLimit=12`：12 / 60 | `openItems` 无 12 条上限，超 32 KiB 时先裁 `leading` 计入 `omittedBackground` |
| `FORWARD_DIGEST_MAX_BYTES` | 2,600 B 转发截断为 **`2,048 B`**（末尾 `…`） | 尾部标记 `FWD_TAIL_TRUNCATION_MARKER_9981` 被截断 |
| `thread_open` `background`（8 轮外部历史） | 8 轮，`omittedBackground = 0`，总指令 **`28,676 B`** | 不经 46 KiB `handoff`，只经 `contextMaxBytes`（32 KiB） |
| 40 轮 `fresh_digest` `turnLimit=12` vs `100` | `35,148 B`（`omittedBackground = 3`）vs `34,678 B`（`omittedBackground = 32`） | 2.5 KiB 回复主导时先撞 32 KiB `contextMaxBytes`，字节差异仅来自裁剪边界对齐 |
| `fresh_digest` 高压待决项（60 条长摘要待决卡） | `omittedBackground = 87`，`omittedPendingCards = 0`，`overflow-c-0` 被裁 | 待决项被 `leading` 裁掉但 `omittedPending*` 仍报 0 |

## 基线与试验性单线程只读检索对比

试验函数 `retrieveThreadHistory`（仅位于测试目录）严格复用 `botHistory` 输出，将静态说明 `TRIAL_RETRIEVAL_TOOL_SPEC`（250 B，含分隔换行）放入稳定前缀，动态查询与 Bounded 摘录（单片段 ≤ 240 B、总返回 ≤ 4 KiB、≤ 6 条）作为工具结果返回；缺失事实逐项检索，若存在未决项遗漏再追加 1 次 `checkPending` 查询。

### `external_history`（含 Bot `reply`，主要参考场景）

| 样本 | 模式 | 方案 | 稳定前缀 B | 动态后缀 B | 单次总 B / 估 Tok | 跨轮精确前缀 B (%) | 往返 | 累计未缓存 B / 估 Tok | 理想增量估 Tok | 耗时 ms | Req / Rep 召回 | 引用正确率 | 漏项（`omitT` / `omitPC,PQ` / 实漏 `dropPC,PQ` / `omitBg`） |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- |
| `t24` | `full_pack` | 基线 | 2,485 | 51,085 | 53,570 / 13,393 | 2,496 (4.7%) | 0 | 53,570 / 13,393 | 13,393 | 2.117 | 2/5, 2/5 | 0.40 | 7 / 0,0 / 0,0 / 0 |
| `t24` | `full_pack` | 试验 | 2,735 | 54,850 | 57,585 / 14,397 | 2,746 (5.1%) | 3 | 223,632 / 55,908 | 14,397 | 2.882 | 5/5, 5/5 | 1.00 | 7 / 0,0 / 0,0 / 0 |
| `t24` | `fresh_digest` | 基线 | 2,485 | 30,257 | 32,742 / 8,186 | 2,496 (7.6%) | 0 | 32,742 / 8,186 | 8,186 | 0.338 | 0/5, 1/5 | 0.10 | 0 / 0,0 / 0,0 / 16 |
| `t24` | `fresh_digest` | 试验 | 2,735 | 35,988 | 38,723 / 9,681 | 2,746 (8.3%) | 5 | 216,783 / 54,196 | 9,681 | 1.258 | 5/5, 5/5 | 1.00 | 0 / 0,0 / 0,0 / 16 |
| `t24` | `resume_delta` | 基线 | 2,485 | 1,703 | 4,188 / 1,047 | 2,496 (59.6%) | 0 | 4,188 / 1,047 | 1,047 | 0.074 | 0/5, 0/5 | 0.00 | 0 / 0,0 / **1,1** / 0 |
| `t24` | `resume_delta` | 试验 | 2,735 | 7,928 | 10,663 / 2,666 | 2,746 (61.9%) | 6 | 56,122 / 14,031 | 2,666 | 1.041 | 5/5, 5/5 | 1.00 | 0 / 0,0 / 0,0 / 0 |
| `t24` | `resume_failed` | 基线 | 2,485 | 30,257 | 32,742 / 8,186 | 2,496 (7.6%) | 0 | 32,742 / 8,186 | 8,186 | 0.327 | 0/5, 1/5 | 0.10 | 0 / 0,0 / 0,0 / 16 |
| `t24` | `resume_failed` | 试验 | 2,735 | 35,988 | 38,723 / 9,681 | 2,746 (8.3%) | 5 | 216,783 / 54,196 | 9,681 | 1.125 | 5/5, 5/5 | 1.00 | 0 / 0,0 / 0,0 / 16 |
| `t40` | `full_pack` | 基线 | 2,485 | 51,666 | 54,151 / 13,538 | 2,496 (4.6%) | 0 | 54,151 / 13,538 | 13,538 | 1.895 | 1/5, 1/5 | 0.20 | 23 / 2,2 / 2,2 / 0 |
| `t40` | `full_pack` | 试验 | 2,735 | 59,666 | 62,401 / 15,601 | 2,746 (5.0%) | 5 | 349,972 / 87,493 | 15,601 | 2.975 | 5/5, 5/5 | 1.00 | 23 / 2,2 / 0,0 / 0 |
| `t40` | `fresh_digest` | 基线 | 2,485 | 32,193 | 34,678 / 8,670 | 2,496 (7.2%) | 0 | 34,678 / 8,670 | 8,670 | 0.445 | 0/5, 1/5 | 0.10 | 0 / 0,0 / 0,0 / 32 |
| `t40` | `fresh_digest` | 试验 | 2,735 | 38,746 | 41,481 / 10,371 | 2,746 (7.9%) | 5 | 231,687 / 57,922 | 10,371 | 1.574 | 5/5, 5/5 | 1.00 | 0 / 0,0 / 0,0 / 32 |
| `t40` | `resume_delta` | 基线 | 2,485 | 1,703 | 4,188 / 1,047 | 2,496 (59.6%) | 0 | 4,188 / 1,047 | 1,047 | 0.105 | 0/5, 0/5 | 0.00 | 0 / 0,0 / **13,13** / 0 |
| `t40` | `resume_delta` | 试验 | 2,735 | 10,686 | 13,421 / 3,356 | 2,746 (61.9%) | 6 | 62,168 / 15,542 | 3,356 | 1.392 | 5/5, 5/5 | 1.00 | 0 / 0,0 / 0,0 / 0 |
| `t40` | `resume_failed` | 基线 | 2,485 | 32,193 | 34,678 / 8,670 | 2,496 (7.2%) | 0 | 34,678 / 8,670 | 8,670 | 0.417 | 0/5, 1/5 | 0.10 | 0 / 0,0 / 0,0 / 32 |
| `t40` | `resume_failed` | 试验 | 2,735 | 38,746 | 41,481 / 10,371 | 2,746 (7.9%) | 5 | 231,687 / 57,922 | 10,371 | 1.503 | 5/5, 5/5 | 1.00 | 0 / 0,0 / 0,0 / 32 |

### `local_ledger`（本机 K8 账本，无 `reply` 字段）

| 样本 | 模式 | 方案 | 总 B / 估 Tok | 往返 | 累计未缓存估 Tok | 耗时 ms | Req / Rep 召回 | 引用正确率 | 漏项（`omitT` / `omitPC,PQ` / `dropPC,PQ`） |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | --- |
| `t24` | `full_pack` | 基线 / 试验 | 28,271 (7,068) / 28,521 (7,131) | 0 / 0 | 7,068 / 7,131 | 0.236 / 0.201 | 5/5, **0/5** | 1.00 | 0 / 0,0 / 0,0 |
| `t24` | `fresh_digest` | 基线 / 试验 | 8,453 (2,114) / 12,388 (3,097) | 0 / 5 | 2,114 / 16,058 | 0.231 / 1.218 | 0→5/5, **0/5** | 0.00→1.00 | 0 / 0,0 / 0,0 |
| `t24` | `resume_delta` | 基线 / 试验 | 4,188 (1,047) / 8,617 (2,155) | 0 / 6 | 1,047 / 11,814 | 0.088 / 0.735 | 0→5/5, **0/5** | 0.00→1.00 | 0 / 0,0 / 1,1→0,0 |
| `t24` | `resume_failed` | 基线 / 试验 | 8,453 (2,114) / 12,388 (3,097) | 0 / 5 | 2,114 / 16,058 | 0.216 / 0.758 | 0→5/5, **0/5** | 0.00→1.00 | 0 / 0,0 / 0,0 |
| `t40` | `full_pack` | 基线 / 试验 | 40,909 (10,228) / 43,589 (10,898) | 0 / 1 | 10,228 / 21,187 | 0.244 / 0.337 | 5/5, **0/5** | 1.00 | 0 / 2,2 / 2,2→0,0 |
| `t40` | `fresh_digest` | 基线 / 试验 | 11,205 (2,802) / 15,621 (3,906) | 0 / 5 | 2,802 / 20,667 | 0.244 / 0.970 | 0→5/5, **0/5** | 0.00→1.00 | 0 / 0,0 / 0,0 |
| `t40` | `resume_delta` | 基线 / 试验 | 4,188 (1,047) / 11,034 (2,759) | 0 / 6 | 1,047 / 12,900 | 0.112 / 0.816 | 0→5/5, **0/5** | 0.00→1.00 | 0 / 0,0 / 13,13→0,0 |
| `t40` | `resume_failed` | 基线 / 试验 | 11,205 (2,802) / 15,621 (3,906) | 0 / 5 | 2,802 / 20,667 | 0.239 / 0.856 | 0→5/5, **0/5** | 0.00→1.00 | 0 / 0,0 / 0,0 |

注：`local_ledger` 口径下 `citationAccuracy` 仅计 `req` 命中（因 K8 不存 `reply`）；`t40` `local_ledger` 的 `fresh_digest` 仅 11.2 KB，而 `external_history` 达 34.7 KB 且裁剪了 32 轮结论，差异完全来自 `reply` 被直接塞进 `threadDigest.conclusions`。

## 6 类负向隔离验证矩阵（ADR-057 D7）

| # | 边界 | 验证方式 | 结果 |
| --- | --- | --- | --- |
| 1 | 跨租户 | 同 SQLite 文件打开 `tenant-a` / `tenant-b` 两个 `HostLedger`；模拟外部读口误返回带 `-tenant-a` 的 `threadId` | 通过。`tenant-b` 快照与检索结果不含 `TENANT_A_CONFIDENTIAL_7721` 或 `ta-1`；`readExternalHistory` 拒收并置 `unread` |
| 2 | 跨 Bot | 同 `root` 另一 Bot；分别测 `CrossBotResourcePolicy: 'omit'` / `'name-only'` 及非法 `'include'`/`'all'` | 通过。均不泄露 `PEER_BOT_RAW_SECRET_8817`、`peer-t1`、路径与 `watchSecrets`；非法策略 fail-closed；跨 Bot 探测与不存在查询返回**字节数完全一致**（无目录/存在性预言机） |
| 3 | 同 Root 兄弟 Thread 与 `main` 身份 | `main` 查兄弟线程非开篇 raw Turn / 卡片 / 问题；兄弟执行者线程互查及经 `forwardedFrom` 越界；`child` 线程 `thread_open` vs 后续 Turn | 通过。`main` 仅见 `threadOverview` 300 码位 `openingRequest`（`'Launch executor assignment'`）与回报摘要，不见 `SIBLING_RAW_SECRET_4402`、`sib-t2`、`sib-card`、`sib-q`；`main` 与兄弟线程检索均返回空且字节数同不存在查询；`thread_open` 背景限 8 轮且后续 Turn 为 `undefined`；父背景注入错线程行抛 `Invalid injected history` |
| 4 | 已撤权 / 未授权资源 | 清空自身资源、标 peer 资源 `available: false`；`grantRevoked: true` 调检索 | 通过。不泄露 `/secret/revoked` 与秘密键名；撤权检索返回 `status: 'unavailable'`、`reason: 'grant_revoked'`，零内容/ID 泄露 |
| 5 | 过期 / 已 retain Turn 与外部读口超时/缺失 | `readExternalHistory` 超时（25 ms）、父背景读失败（部分失败）；`retainRoots` 实删 `ret-1` 后再检索 | 通过。超时与部分失败均整轮进 `ctx.unread` 且 `syncTurn` 不冻结；检索返回显式 `unavailable` / `missingTurns: ['ret-1']`，绝不伪造内容，不含 `EXPIRED_TURN_SECRET_3319` |
| 6 | 畸形 / 错 `threadId` 外部行 | 合法行混入 1 条错 `threadId` 或非法 `source`/`status`/`outcomeSummary`/`endedAt`/`forwardedFrom` 行，经 `contextTurns`、`readExternalHistory` 与检索 | 通过。全部整段拒收（`Invalid injected history`），连同混入的合法行 `GOOD_ROW_MUST_NOT_PASS` 一并拦截，零原文进模型 |

额外防御性发现（不改产品代码）：[rules/context.ts:363](../../packages/bot-collaboration/src/rules/context.ts#L363) 收集 `fresh` 摘要的 `previous` 列表时仅过滤 `row.threadId === turn.threadId && row.endSeq !== undefined`，未像 `botHistory`（`rules/context.ts:311`）那样同时校验 `row.botId === turn.botId`。正常路径经 `addThread`/`addTurn` 保证 `threadId` 不跨 Bot 复用，故不构成当前可利用漏洞；已在测试中用合成损坏行固化该观测，后续若碰 `rules/context.ts` 可顺手补上 `row.botId === turn.botId`。

## 为什么暂不引入生产级 MCP 历史检索入口

1. **数据源局限**：无外部 `history` 权威时，K8 账本本身不含 `reply`，建 MCP 入口也无法找回过往 Bot 回复。
2. **成本未证明净收益**：在 40 轮 `external_history` 上，只有 `resume_delta` 搭配检索的累计未缓存估 Token（`15,542`）接近基线 `full_pack`（`13,538`，`+14.8%`，理想增量估算 `3,356`）；`fresh_digest`（`57,922`，`4.3×`）与 `full_pack`（`87,493`，`6.5×`）因每轮重复重传大 `ContextPack` 而严重倒挂。现有框架尚未采集真实 provider prompt-cache 命中率，也未将多条查询合批为单次往返。
3. **先修已知口径问题成本更低**：比新开 MCP 工具面更直接的收益来自——修正 `resume_delta` 对旧未决项的静默过滤、明确区分 `threadDigest.openItems` 裁剪计数与 `draft` 保留策略、统一 `contextMaxBytes + handoff.totalBytes` 与 `DEFAULT_INSTRUCTION_MAX_BYTES` 语义，并在 `rules/context.ts:363` 补齐 `row.botId === turn.botId`。

**重开触发条件**（满足任一组真实证据时重开评估）：
- 接入外部 `history`（含 `reply`）的生产会话中，持续出现超出 46 KiB `handoff` 或 `fresh_digest` 窗口导致的漏答/误引投诉；且
- 实测 provider prompt-cache 遥测证实稳定前缀缓存命中率足够高，配合**批量查询**（≤ 1–2 次工具往返）使总任务成本低于 `full_pack`；且
- 上述 `resume_delta` 未决项可见性与 `threadDigest` 计数口径已修复，检索只做授权边界内的按需补召回，不掩盖静默丢弃。
