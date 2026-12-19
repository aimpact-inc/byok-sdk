# Dream 写入等待、前台让路与文件权威重建验证（#3349 · R8a / R8b）

结论：**暂不引入 Dream 快照 + 短提交（defer）。** 现有 `dreamYield` / `ifUnclaimed` 机制已在未认领阶段让前台用户输入零写入等待地抢占做梦，`throughTurn` 与窗口 `since` 不前移；默认 `03:00` 调度下，即使做梦跑满 `DEFAULT_DREAM_MAX_DURATION_MS`（900 s），模拟争用率也仅 `1.4%`（60 s 时 `0%`、180 s 时 `0.3%`）。只有当做梦落到白天活跃时段（如 `14:00` 或频繁 catch-up）或长期贴近 15 分钟上限时，已认领争用才上升到 `6.16%–61.29%`。同时，多文件写入中断（`fail` / 外部 `cancel`）后 K8 `throughTurn` 与 `since` 保持不变，K8 账本不含任何笔记索引表，磁盘上的 `MEMORY.md` 与 `notes/**/*.md` 是唯一事实源，可幂等重建 `notes/index.md`。

本单仅新增测试与本报告，不修改产品代码、memory/home 协议、存储格式或跨租户迁移逻辑。设计与验收以 [#3349](https://github.com/aimpact-inc/byok-sdk/issues/3349)、[#3346](https://github.com/aimpact-inc/byok-sdk/issues/3346) 和 [#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322) 为准。

## 怎么复现

```bash
bun run --filter @byok-sdk/bot-collaboration build
bun run --filter @byok-sdk/bot-collaboration typecheck
cd packages/bot-collaboration && bunx vitest run src/__tests__/r8a-dream-contention.test.ts
node scripts/ci/select-impact.mjs --base origin/main
```

测试文件：[r8a-dream-contention.test.ts](../../packages/bot-collaboration/src/__tests__/r8a-dream-contention.test.ts)（6 个用例，本机运行耗时 `13.27 s` 测例 / `14.06 s` 总计，确定性无随机漂移）。

## 环境与基线

| 项 | 值 |
| --- | --- |
| 基线提交 | `2f0e420cf92d9e72e81427cc8de5c0925a7d2266`（`origin/main`） |
| 运行平台 | macOS（darwin arm64），Bun `1.4.5`，Vitest `5.1.0` |
| 链路 | 真实 `BotCollaboration` + `HostExecutionCore` + SQLite `HostLedger` + `openHost`（本地 HTTP + SQLite server + daemon + `BotStubAdapter`） |
| 模拟模型 | 确定性 Mulberry32（seed `0x33492026 + idx * 97`）Poisson 到达离散事件模拟，非线上遥测 |

## 1. 未认领 Dream 让路（`dreamYield` / `#2334`）

### 纯规则矩阵（60 组合）

遍历 `TURN_SOURCES` 全部 10 个来源 × 6 个状态（`queued`、`processing`、`succeeded`、`delivered`、`failed`、`blocked`），并使用真实 `hash('dream-key')` 生成符合 `^occurrence:[0-9a-f]{64}$` 校验的 `occurrenceIntentKey`：

- 非自治来源（`user`、`continuation`、`answer`、`action_result`、`thread_report`）在 `queued` 或 `processing` 时返回 `'user_input'`；已结束或阻塞状态返回 `undefined`。
- 自治来源（`routine`、`thread_open`、`thread_message`、`forward`、`watch`）在任何状态均返回 `undefined`。
- 其他 Bot 的 Turn、非 dream intent key、非 SHA-256 格式的 `occurrence:not-sha256` 均返回 `undefined`。

### 端到端链路实测

| 观测项 | 实测值 | 说明 |
| --- | --- | --- |
| 自治 `routine` Turn 触发取消 | `0` 次 | 调度在 `03:15`（位于 `DREAM_WAIT_MS` 1 小时窗口 `03:00–04:00` 内），`server.tasks.cancel` 未被调用，设备上线后 dream 正常 `succeeded` |
| 连续两次用户 Turn 抢占未认领 dream | `userInputCancels: 1 -> 2` | `cancel` 参数精确为 `[taskId, 'user_input', { ifUnclaimed: true }]`，`outcome: 'cancelled', reason: 'user_input'` |
| 抢占后 `throughTurn` 与 `since` | 均不前移 | 第 2 个 dream 指令仍包含第 1、2 轮全部 Turn 文本 |
| 抢占后 dream 成功 | `userInputCancels` 清除 | `throughTurn` 推进到最后已完成 Turn |
| 本进程 Host -> SQLite server 让路耗时 | `51.52 ms`（前一次试跑 `73.87 ms` / `106.46 ms`） | 包含 `bot.input` 入队、freeze、`drain()` 触发 `ifUnclaimed` 取消与结果回读 |
| 未认领 dream 对前台的实际写入等待 | `0 ms` | daemon 从未为被取消的 dream 获取 Bot home writer lease |
| 未认领 `inflight` 瞬间冻结的 `user2` 的 `waitUntil` 附加 `dreamHold` | `60,000 ms` | 见下方发现 |
| 让路落定后新提交 `postYield` 的 `waitUntil` 附加 `dreamHold` | `0 ms` | `dreams.open` 已清除 |

> **发现（非阻塞，本单不改产品代码）：** `dreamHolds(s)`（[dream.ts:106-113](../../packages/bot-collaboration/src/dream.ts#L106-L113)）按 `intent.phase === 'inflight'` 判定 hold，而不区分 `execution.started`。因此，如果用户 Turn 在未认领 dream 尚未完成 `yieldUnclaimed` 取消的同一 tick 被冻结，其 `waitUntil` 仍会加上 `maxDurationMs`（实测 `user2DeadlineHoldMs: 60000`）。这只放宽该瞬态 Turn 的 offer 等待截止时间，**不增加设备写入等待（仍为 `0 ms`）**；一旦 dream 被取消并从 `dreams.open` 移除，后续用户 Turn 的 `dreamHold` 回到 `0 ms`。
>
> **CI 实测复现 ADR-049 D6 窗口（非缺陷）：** 在 Linux 与 Windows CI 上，当 `overtakingUser` 越过排队中未提交的 `queuedDreamKey` 并刚在 K4 结算、K8 尚未将其从 `processing` 同步为 `succeeded` 时，`queuedDreamKey` 被提交且尚未认领，触发 `dreamYield` 并以 `outcome: 'cancelled', reason: 'user_input'` 让路（`started: false`）。这与 [ADR-049 D6](../adr/ADR-0049-host-owned-bot-dreaming.md) 文档记录的窗口一致；测试已改为接受该合法让路或继续运行至成功两种结局。

## 2. 已认领 Dream 争用与 `maxDurationMs` 边界

### 实时链路与边界校验

| 场景 | 观测结果 |
| --- | --- |
| `dreamPolicy()` 默认 `maxDurationMs` | `900,000 ms`（`DEFAULT_DREAM_MAX_DURATION_MS`） |
| `dreamPolicy({ maxDurationMs: 0 })` | 抛 `dreaming: maxDurationMs must be positive` |
| `dreamPolicy({ maxDurationMs: -1 })` | 抛 `Time must be a nonnegative safe integer`（`time()` 先校验） |
| `dreamHolds(s)` 在 `phase: 'queued'` | 空（`size: 0`） |
| `dreamHolds(s)` 在 `phase: 'inflight'`（自定义 `120,000 ms`） | `main -> 120,000`；结案后回到空 |
| 排队中未提交的 dream 遇前台用户 Turn | `userFirst` 将用户 Turn 排到 dream 之前，`queuedDreamHoldMs = 0 ms` |
| 已认领 dream（自定义 `60,000 ms`）持有 Bot home writer | `daemon.status().agentHomeExecution`: `activeHomes: 1, activeAttempts: 1, activeReaderAttempts: 0`；前景用户 Turn `customHoldMs = 60,000 ms`；推进时钟 `45,000 ms` 仍未打断、`cancel` 0 次、前台未启动；dream 结束后前台立即启动并 `succeeded` |
| 已认领 dream（默认 `900,000 ms`） | 前景用户 Turn `defaultHoldMs = 900,000 ms` |

代码侧写入互斥关系：

- `bot-dream` 省略 `homeAccess`（[dream.ts:165](../../packages/bot-collaboration/src/dream.ts#L165)），`main` 线程 Turn 也删除 `homeAccess`（[providers.ts:384](../../packages/bot-collaboration/src/providers.ts#L384)），两者在 daemon 均落入默认的 `memory-writer`；同一 Agent 在 K4 FIFO 中串行执行，若同时到达 daemon 会触发 `agent_home_writer_busy`。
- worker / 侧线程 Turn 设置 `homeAccess: 'memory-reader'`（[providers.ts:378](../../packages/bot-collaboration/src/providers.ts#L378)），可在 writer 期间并行启动（标记 `writerOverlapped = true`，见 [agent-home-execution.ts:106-113](../../packages/client/src/agent-home-execution.ts#L106-L113)）。
- 实测 dream manifest 满足 `homeAccess === undefined` 且 `cwd === lease.canonicalHome`。

### 03:00 vs 白天（14:00）调度争用模拟（1,000 天/档）

每档模拟 1,000 个独立日窗口（`claimWindowMs + dreamDurationMs`），到达率为 Poisson 过程。未认领阶段到达的前台 Turn 立即触发 `user_input` 让路（`unclaimedWriterWaitMs = 0`）；已认领阶段到达的前台 Turn 等待剩余 dream 时长（上限 `DEFAULT_DREAM_MAX_DURATION_MS = 900,000 ms`）。

| 场景 | 时段 | 到达率 (Turns/h) | 认领前窗口 | Dream 时长 | 未认领让路数（率） | 已认领争用天 / 运行（率） | 争用 Turn 数 / 总窗口 Turn | 争用等待 P50 / P95 / P99 / Max (ms) | 未认领写入等待 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| `diurnal-03-60s` | 03:00 | 0.05 | 5 s | 60 s | 0 (0.00%) | 0 / 1000 (0.00%) | 0 / 0 | 0 / 0 / 0 / 0 | 0 ms |
| `diurnal-14-60s` | 14:00 | 4.0 | 5 s | 60 s | 9 (0.90%) | 61 / 991 (6.16%) | 66 / 75 | 26,922 / 53,282 / 57,802 / 57,802 | 0 ms |
| `diurnal-03-180s` | 03:00 | 0.05 | 5 s | 180 s | 0 (0.00%) | 3 / 1000 (0.30%) | 3 / 3 | 136,128 / 157,598 / 157,598 / 157,598 | 0 ms |
| `diurnal-14-180s` | 14:00 | 4.0 | 5 s | 180 s | 5 (0.50%) | 200 / 995 (20.10%) | 224 / 229 | 85,048 / 169,448 / 177,353 / 178,230 | 0 ms |
| `diurnal-03-900s` | 03:00 | 0.05 | 5 s | 900 s | 0 (0.00%) | 14 / 1000 (1.40%) | 15 / 15 | 355,596 / 806,885 / 806,885 / 806,885 | 0 ms |
| `diurnal-14-900s` | 14:00 | 4.0 | 5 s | 900 s | 8 (0.80%) | 608 / 992 (61.29%) | 965 / 973 | 412,038 / 852,932 / 890,166 / 899,708 | 0 ms |
| `nightowl-03-180s` | 03:00 | 0.5 | 30 s | 180 s | 7 (0.70%) | 29 / 993 (2.92%) | 29 / 36 | 83,544 / 133,320 / 172,386 / 172,386 | 0 ms |
| `heavy-14-180s` | 14:00 | 6.0 | 30 s | 180 s | 54 (5.40%) | 250 / 946 (26.43%) | 285 / 339 | 87,369 / 168,611 / 177,637 / 179,014 | 0 ms |

与解析 Poisson 期望交叉核对：
- `diurnal-14-60s`：解析 `1 - exp(-4 * 60/3600) = 6.45%`，模拟 `6.16%`。
- `diurnal-14-180s`：解析 `1 - exp(-4 * 180/3600) = 18.13%`，模拟 `20.10%`。
- `diurnal-14-900s`：解析 `1 - exp(-4 * 900/3600) = 63.21%`，模拟 `61.29%`；理论中位剩余等待 ≈ `450 s`，模拟 `412.0 s`。
- `diurnal-03-900s`：解析 `1 - exp(-0.05 * 900/3600) = 1.24%`，模拟 `1.40%`。
- `heavy-14-180s`：解析未认领让路 `1 - exp(-6 * 30/3600) = 4.88%`，模拟 `5.40%`；已认领争用解析 `25.92%`，模拟 `26.43%`。

> 注意：`diurnal-03-180s` 仅有 3 个争用样本，其 P50/P95/P99 分位受小样本噪声影响，只作定性参考。

## 3. 多文件中断与文件权威重建（R8b）

在真实 daemon 分配的 canonical Bot home 中（`manifest.homeAccess === undefined`、`manifest.cwd === lease.canonicalHome`）验证：

| 验证步骤 | 实测结果 |
| --- | --- |
| 初始基线 | `turn1` 完成后 `dream1` 成功，`throughTurn === turn1`；写入 `MEMORY.md`、`notes/alpha.md`、`notes/beta.md`、`notes/index.md` |
| Case A：部分多文件写入后 `dream2Session.fail()` | `last.outcome === 'failed'`，`throughTurn` 仍为 `turn1`、`since` 不变；按 ADR-049 D4，`agentMemory: 'none'` 无回滚，磁盘保留 `notes/gamma.md` 且 `notes/beta.md` 已删除，`notes/index.md` 处于陈旧/截断状态 |
| K8 账本索引检查 | `Object.keys(stateOf(ledger.application)).filter(k => /note|index|memory/iu.test(k))` 返回 `[]`（无任何二级笔记索引表） |
| `checkAgentMemoryHome(botHome, { scope: 'resident' })` | 正常 `MEMORY.md` 返回 `{ ok: true }`；临时写入 `8,193 B`（超过 `RESIDENT_MEMORY_MAX_BYTES = 8,192`）立即返回 `{ ok: false, code: 'agent_memory_resident_over_limit' }`，证明直接读取磁盘，无缓存索引漂移 |
| Case B：`dream3` 重派后被外部 `cancel(taskId, 'timeout')` | `dream3` 指令仍包含 `turn2`；取消后 `last` 为 `{ outcome: 'cancelled' }`（无 `reason: 'user_input'`，`userInputCancels` 仍为 `undefined`），`throughTurn` 仍为 `turn1`、`since` 不变 |
| 基于磁盘重新扫描重建 `notes/index.md` | 完全忽略陈旧/截断的旧 `notes/index.md`，以 `validateAgentMemoryPath` + ASCII 字节序（同 `captureAgentMemoryHomeSnapshot`）重建得到 `['notes/alpha.md', 'notes/gamma.md']`；排除已删除的 `notes/beta.md` 与截断行；连续重建两次字节完全一致（幂等） |
| `dream4` 恢复成功 | 指令仍包含 `turn2`，成功后 `throughTurn === turn2`、`since === clock` |

## 4. R8a / R8b 裁定

### R8a：是否现在引入快照 + 短提交？

**裁定：暂不引入（defer）。**

1. 默认 `03:00` 调度下，已认领争用频率极低（60–900 s 范围 `0%–1.4%`），且未认领 dream 已被 `dreamYield` / `ifUnclaimed` 保护，前台写入等待为 `0 ms`。
2. 引入快照 + 短提交会改变 ADR-049 D4 的单一文件 writer 模型，并新增并发冲突合并与外部写入验证复杂度；在默认调度几乎无争用时收益不覆盖复杂度。
3. **重启评估的明确触发条件**：在线上真实 Host 收集 `dreams.bots[botId].userInputCancels` 与 catch-up dream 落点时间分布；仅当满足以下任一条件时再启动快照 + 短提交原型：
   - 真实设备因离线补跑（catch-up）导致 dream 频繁落入白天活跃时段，且实测 `claimedContentionRate > 5%` 或前台 P95 等待 `> 60 s`；
   - 连续出现 `userInputCancels >= 3` 导致 Bot 多日无法完成 dream。

### R8b：多文件中断与笔记索引权威

**裁定：保持磁盘 `MEMORY.md` + `notes/**/*.md` 为单一事实源，不增加数据库/JSON 笔记索引，也不引入 Dream 回滚协议。**

1. K8 账本中无笔记索引状态，不会产生索引与文件双写漂移；中断后 `throughTurn` 与 `since` 不前移保证了下一窗口必然重派并修复部分写入。
2. **已知缺口**：仓库目前没有内建 SDK 级的 `rebuildNoteIndex()` 辅助函数；`notes/index.md` 的一致性依赖 `buildDreamInstruction` 第 6 步指令要求模型在收尾时核对所有相对链接与索引项。若后续观测到频繁出现断链或截断的 `notes/index.md`，可在不做协议变更的前提下增加一个只读磁盘扫描重建的纯工具函数。

## 残余风险与未覆盖边界

- **macOS 完整快照 helper 未在本次工作树运行**：当前工作树未预编译 Rust `agent-memory-fs` helper，因此 `checkAgentMemoryHome(botHome, { scope: 'full' })`（经 helper 遍历 `notes/`）未在本次验证中执行；本次直接验证了纯 Node 文件读取的 `scope: 'resident'` 与 `validateAgentMemoryPath` 磁盘遍历重建。Linux 原生描述符路径及 helper 驱动的 macOS/Windows 回滚由 `packages/client/src/__tests__/agent-memory-commit.test.ts` 与 `agent-memory-powercut.test.ts` 独立覆盖。
- **模拟非线上遥测**：到达率为假设的典型/高活跃 Poisson 模型，真实用户作息、网络唤醒延迟与 LLM 做梦实际耗时需后续从 Host 遥测补齐。
- **未改动 `dreamHolds` 瞬态判定**：未认领 `inflight` dream 在取消前同一 tick 冻结的用户 Turn 仍带 `maxDurationMs` 的 offer deadline 扩展；如需收紧，需独立评估 `started` 竞态并单开改动。
- **测试日志说明**：Case A 中 `dream2Session.fail()` 触发的 `[byok/client] ... untyped failure` 属于 stub 注入未类型化错误时的预期 stderr 输出。
