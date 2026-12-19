# HostLedger 报告后增量 `compact()` 稳态、双 intent 一致性与停止条件裁定（#3347 · R1b）

结论：**不改存储格式（保持 `K8_FORMAT = 11`），由 Host 在 `bot-turn:<id>` 投影 flush 确认后调用现有 `HostLedger.compact()` 可将 K4 `intents`/`executions`/`applied` 清零，在第 50 轮将 `body` 压低 91.5%（3.89 MB → 0.33 MB）、`markThreadViewed` P50 加速 11.1×（48.94 → 4.40 ms）。但仅接 `compact()` 不满足 #3324 停止条件**：Turn 整份读写仍占墙钟 44.6%（25 轮）–87.3%（200 轮），事件循环最长阻塞 `loopMaxMs` 达 102.96–1,298.14 ms（超过 100 ms），且未配 `bot.retain()` 时 K8 `application` 仍以 6,713 B/Turn 线性增长（`schemas` 占 68.9%），约 150 轮突破 1 MB、200 轮达 1.34 MB。**裁定：R1b 落现有 `compact()`（并须与 `bot.retain()` 配套、按 Turn 一次性传入全部已结算 intent key）；不做 R1b 方案 2（不改 K4 行格式）；继续进入 R1c（每个 Pass 复用快照、无变化不写事务），暂不触发高频实体拆行。**

设计与验收以 [#3347](https://github.com/aimpact-inc/byok-sdk/issues/3347)、[#3346](https://github.com/aimpact-inc/byok-sdk/issues/3346)、[#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322) 与 [#3324 报告](./2026-12-19-3324-hostledger-long-history.md) 为准。

## 复现方式

默认 CI 回归（4 个用例，约 12.5 秒，含 #3343 校准事件循环 ~150 ms 同步阻塞正向控制、8 轮对比、双 intent 与 routine、全套安全回归）：

```bash
bun run --filter @byok-sdk/bot-collaboration build && bun run --filter @byok-sdk/bot-collaboration typecheck
cd packages/bot-collaboration && bunx vitest run src/__tests__/r1b-turn-compaction.test.ts src/__tests__/ledger-history-benchmark/measure.test.ts
```

复现本文曲线（只读复用 [fixture.ts](../../packages/bot-collaboration/src/__tests__/ledger-history-benchmark/fixture.ts) 与 #3343 的校准采样器 [measure.ts](../../packages/bot-collaboration/src/__tests__/ledger-history-benchmark/measure.ts)）：

```bash
cd packages/bot-collaboration
R1B_LEVELS=25 R1B_TURN_SAMPLES=5 R1B_VIEWED_SAMPLES=20 R1B_OUT=/tmp/r1b-calibrated-25.json \
  bunx vitest run src/__tests__/r1b-turn-compaction.test.ts -t "keeps HostLedger"
R1B_LEVELS=25,50,100,200 R1B_SKIP_BASELINE=1 R1B_TURN_SAMPLES=5 R1B_VIEWED_SAMPLES=20 R1B_OUT=/tmp/r1b-compacted.json \
  bunx vitest run src/__tests__/r1b-turn-compaction.test.ts -t "keeps HostLedger"
R1B_LEVELS=25,50 R1B_SKIP_COMPACTED=1 R1B_TURN_SAMPLES=5 R1B_VIEWED_SAMPLES=20 R1B_OUT=/tmp/r1b-baseline.json \
  bunx vitest run src/__tests__/r1b-turn-compaction.test.ts -t "keeps HostLedger"
```

## 环境与口径

| 项 | 值 |
| --- | --- |
| 基线提交 | `b2994804b`（#3343，已合入 `origin/main`，2026-12-19；25/50/100/200 曲线采自 `2f0e420cf`） |
| 机器 | Apple M3 Max，16 核，64 GB 内存（macOS） |
| 运行时 | Node v24.22.1（内置 SQLite），Bun 1.4.5 |
| 存储格式 | `K8_FORMAT = 11`、`K4_FORMAT = 1`（均未修改） |
| 采样 | `markThreadViewed`、`ledger.snapshot()`：预热 3 次、采样 20 次；`turn`：每个检查点末尾连续采样 5 次；已切换复用 `#3343` 的 [measure.ts](../../packages/bot-collaboration/src/__tests__/ledger-history-benchmark/measure.ts)（`loop.reset()` 后经 `setTimeout(5)` + `setImmediate` 重新武装 `RecordDelta()`、记录 `preCount`、操作结束后再 `setTimeout(5)` 收尾，无新增样本记 `null`） |

说明：基线序列未调用 `flushProjections`，因此基线 `outbox` 保留了已生成投影（50 轮时 100 条 / 81,083 B，占基线 body 2.1%）；K4 `intents` + `executions` 占基线 50 轮 body 的 89.3%。压缩序列在每轮 Turn 结束后先调用 `bot.core.flushProjections(...)` 确认 `bot-turn:<id>` 与 `intent:<key>` 投影，再调用 `ledger.compact({ acknowledgedIntentKeys, now: bench.now(), tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS })`。

**PR #3354 复核修订（#3343 校准采样）：** 首版 `f4260ad` 自建的事件循环采样器在 `loop.reset()` 后未等待计时器重新武装即运行操作，导致短窗口 `markThreadViewed` 与 `ledger.snapshot()` 未采到样本而记 `null`（且存在“阻塞未被采到、后续收到短 tick”的风险）。现已 rebase 到 `b2994804b` 直接复用 `measure.ts` 并补 ~150 ms 同步阻塞正向控制；25 轮校准重测结果见下表。

## 1. 增量压缩稳态曲线

### 压缩 vs 未压缩基线（同机对照）

| 序列 / 轮数 | `body` 字节 | K4 `intents` / `executions` | `WAL` 文件 | `compactMs` P50 / P95 | `markThreadViewed` P50 / P95 | `markThreadViewed` `loopMaxMs`（`count`） | `turn` P50 / P95 | `turn` 读 / 写次数 | `turn` RW 墙钟占比 | `turn` `loopMaxMs`（`count`） |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| 基线 25 轮 | 1,375,015 B | 25 / 25 | 5.34 MB | — | 11.28 / 13.82 ms | `null`（0） | 1,340.61 / 1,422.79 ms | 195.4 / 78.4 | 74.54% | 412.35 ms（1,389） |
| 压缩 25 轮 | 161,924 B（-88.2%） | 0 / 0 | 4.28 MB | 2.60 / 3.99 ms | 2.26 / 2.95 ms（5.0×） | `null`（0） | 577.50 / 907.05 ms（2.3×） | 187.6 / 76.6 | **44.59%** | **102.96 ms**（1,580） |
| 基线 50 轮 | 3,886,486 B | 50 / 50 | 7.84 MB | — | 48.94 / 50.89 ms | `null`（0） | 3,461.31 / 5,817.04 ms | 234.6 / 95.0 | 92.82% | 1,830.81 ms（1,203） |
| 压缩 50 轮 | 329,724 B（-91.5%） | 0 / 0 | 4.51 MB | 6.60 / 6.65 ms | 4.40 / 4.63 ms（11.1×） | `null`（0） | 961.46 / 1,261.38 ms（3.6×） | 200.6 / 81.2 | **60.27%** | **298.58 ms**（1,681） |
| 压缩 100 轮 | 665,330 B | 0 / 0 | 4.83 MB | 13.97 / 15.40 ms | 8.32 / 8.53 ms | `null`（0） | 1,733.50 / 1,804.22 ms | 202.0 / 86.0 | **84.81%** | **595.59 ms**（1,074） |
| 压缩 200 轮 | 1,336,756 B | 0 / 0 | 5.56 MB | 27.07 / 35.32 ms | 18.77 / 22.42 ms | `null`（0） | 4,361.94 / 5,240.77 ms | 269.0 / 107.6 | **87.30%** | **1,298.14 ms**（1,928） |

所有 200 轮压缩样本和 50 轮基线样本均无 `turnFailures`；未压缩 50 轮（3.89 MB、`markThreadViewed` P50 48.94 ms）已逼近 #3324 观测到的 ~4 MB `agent_home_reader_busy` 拒收临界点。`ledger.snapshot()` 在压缩序列中从 0.58 ms（25 轮）线性增至 1.14 ms（50 轮）、2.24 ms（100 轮）、5.16 ms（200 轮）。

### 25 轮 `#3343` 校准采样重测（`measure.ts`）

| 序列（25 轮） | `body` 字节 | `markThreadViewed` P50 / P95 | `markThreadViewed` `loopMaxMs` | `ledger.snapshot()` `loopMaxMs` | `turn` P50 / P95 | `turn` RW 墙钟占比 | `turn` `loopMaxMs` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 压缩 25 轮 | 161,924 B | 2.14 / 2.33 ms | **43.65 ms** | **11.59 ms** | 484.08 / 510.88 ms | 44.99% | 97.32 ms |
| 基线 25 轮 | 1,375,015 B | 10.76 / 11.16 ms | **217.97 ms** | **57.87 ms** | 1,137.19 / 1,337.87 ms | 76.45% | 366.48 ms |

校准后短窗口 20 连发 `markThreadViewed` 的阻塞延迟已完整落入直方图（压缩 25 轮 `43.65 ms` ≈ `20 × 2.18 ms`；基线 25 轮 `217.97 ms` ≈ `20 × 10.89 ms`，单次同步操作仍受整份读写支配）。`turn` 在压缩 25 轮仍接近 100 ms（本次 `97.32 ms` / 上次 `102.96 ms`），且在 50–200 轮达 `298.58–1,298.14 ms`，结论不变。

### 压缩后 `body` 仍在增长的来源（未调用 `bot.retain()`）

| 字段（`application.collaboration`） | 25 轮 | 50 轮 | 100 轮 | 200 轮 | 占比（200 轮） | 线性斜率（25→200 轮） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `schemas` | 108,136 B | 224,311 B | 456,661 B | 921,361 B | 68.9% | 4,647.0 B/Turn |
| `turns` | 27,533 B | 55,083 B | 110,185 B | 220,585 B | 16.5% | 1,103.2 B/Turn |
| `commands` | 9,248 B | 18,522 B | 37,072 B | 74,172 B | 5.5% | 371.0 B/Turn |
| `replies` | 8,526 B | 17,051 B | 34,101 B | 68,201 B | 5.1% | 341.0 B/Turn |
| `budgets` | 6,276 B | 12,551 B | 25,101 B | 50,227 B | 3.8% | 251.1 B/Turn |
| 合计 `bodyBytes` | 161,924 B | 329,724 B | 665,330 B | 1,336,756 B | 100% | **6,713.3 B/Turn** |

`host_retired_identity` 行数按每轮 2 条增长（intent + application，200 轮共 400 条），`host_application_row` 为 0 行。核对 [retention.ts](../../packages/bot-collaboration/src/retention.ts#L195-L220) 可确认：`bot.retain()` 会将 ContextPack 窗口（约 54 个最近根）之外的 `turns`、`schemas`、`budgets`、`replies`、`commands` 一并迁至 `host_application_row`，但 `compact()` 本身不会迁移这些 K8 行。

## 2. 双 intent（`resume_failed`）压缩不变量与 routine Turn

实现核对：仓库内 `Turn` 类型并无 `freshIntentKey` 字段，实际派生规则由 [turn.ts](../../packages/bot-collaboration/src/rules/turn.ts#L117-L120) 的 `turnIntentKey(turn)` 拥有——`sessionReset === 'resume_failed'` 时初始 key 为 `turn.id`，fresh 重提 key 为 `${turn.id}:fresh`（若叠加额度切换则另有 `:account-<n>`）。

测试 [r1b-turn-compaction.test.ts](../../packages/bot-collaboration/src/__tests__/r1b-turn-compaction.test.ts) 已实证：

1. **单独压缩 `[${turn.id}:fresh]` 会永久阻塞 `[turn.id]`：** 首次 `compact([freshKey])` 通过 [compaction.ts](../../packages/bot-collaboration/src/rules/compaction.ts#L36-L42) 校验并成功返回 `{ compactedIntents: 1, executions: 1 }`，按 [ledger.ts](../../packages/server/src/execution-core/ledger.ts#L460) 删除 `executions[freshTaskId]`，但保留 `application.collaboration.replies[freshTaskId]` 与 `intents[hash(turn.id)]`。随后调用 `compact([turn.id])` 时，veto 遍历 `state.replies` 找不到 `executions[freshTaskId].messageReceipt`，抛出 `CompactVetoError(turn.id, 'Compaction refused: The reply receipt of the Turn is not settled')`，账本字节与 tombstone 不变。
2. **同一 `compact()` 原子传入全部已结算 intent key 可成功：** `ledger.ts:398` 在删除任何 execution 前对 `keys` 全量执行 veto。一次性传入 `[turn.id, turnIntentKey(turn)]` 返回 `{ compactedIntents: 2, executions: 2 }`，两条 intent 与两条 execution 原子删除，`replies[freshTaskId]` 保留，两条 intent tombstone 均写入。
3. **routine Turn 可干净压缩：** 经 `seedRoutine` + `deliverRoutine` 跑完并 flush `bot-turn:<id>` 后，调用 `compact([routineTurn.id])` 返回 `{ compactedIntents: 1, occurrences: 1 }`，`occurrences[routineOccurrence(turn)]` 移除，`intent` 与 `slot` tombstone 写入；即使超过 7 天 tombstone 过期，`turnIntentRetired()` 仍返回 `true`。

Host 接线规则：每个 Turn 结算报告确认后，收集其全部已结算 K4 intent key（`[turn.id, ...(turn.sessionReset === 'resume_failed' ? [`${turn.id}:fresh`] : [])]` 及可能存在的 `:account-<n>`，再过滤 `state.intents[hash(k)]?.phase === 'settled'`）并在**单次** `ledger.compact()` 调用中提交。

## 3. 安全性回归结果

全部在 [r1b-turn-compaction.test.ts](../../packages/bot-collaboration/src/__tests__/r1b-turn-compaction.test.ts) 通过（4/4，12.5 s）：

- **压缩后 `ContextPack` 续接：** 侧线程 Turn 1 压缩后，Turn 2 走 `{ mode: 'resume', sessionRef }` 保持同一会话；close + reopen 后 Turn 3 走 `{ mode: 'fresh' }`，其 `ContextPack.threadDigest.conclusions` 仍包含已压缩的 Turn 1 与 Turn 2。
- **Switch v2 往返：** `dumpForSwitch()` 输出 `version: 2`，保留永久调用方 `intent` tombstone（`expiresAt: null`）、7 天过期 routine `intent`/`slot` tombstone 及 `application` tombstone。`loadForSwitch()` 写入空租户后回读全等、直接重入已退役 key 抛 `RetiredIntentIdentityError`，篡改重入已退役 intent 的 dump 被拒；冻结并 `exportForSwitch()` 通过 `verifySwitchExport()` 且保留 `intent` tombstone（字段为 `digest`）。
- **重启与 `bot.recover()`：** 关闭重开前后账本摘要一致，`bot.recover()` 后已接受回复回执保留，后续 Turn 正常执行与压缩。
- **格式不匹配拒读：** 保持 `K8_FORMAT = 11`；以 `k8: 10` / `k8: 12` 打开现库或以默认 `botLedgerOptions` 打开 `k8: 10` 库均抛 `HostStoreFormatError`，原文件字节不变。
- **7 天保留期重放拒收：** 通过真实 daemon egress 落盘的 `Turn 3` 回复消息，压缩前重放返 `{ outcome: 'accepted' }`；压缩后立即与 `compactAt + 7d - 1` 时重放均返 `{ outcome: 'refused', reasonCode: 'unknown_task' }`。直接 `enqueue` 已退役调用方 key 在 7 天内及 7 天后均抛 `RetiredIntentIdentityError`（`hasTombstone` 保持 `true`）；routine key 在 7 天后 tombstone 过期（`hasTombstone` 为 `false`），但直接 `enqueue` 仍抛 `RetiredIntentIdentityError` 且 `turnIntentRetired` 为 `true`。

## 4. 对照 #3324 停止条件的 R1b → R1c 裁定

| #3324 停止条件 | R1b（仅接 `compact()`）实测 | 判定 |
| --- | --- | --- |
| 稳态 `body < 1 MB` | 100 轮 665 KB，约 **150 轮**破 1 MB，200 轮 **1.34 MB**（因未配 `retain()`） | **未通过** |
| Turn 整份读写 `< 10%` 墙钟 | 25 轮 **44.59%**、50 轮 **60.27%**、100 轮 **84.81%**、200 轮 **87.30%** | **未通过** |
| 已采样事件循环阻塞 `< 100 ms` | 25 轮 **102.96 ms**、50 轮 **298.58 ms**、100 轮 **595.59 ms**、200 轮 **1,298.14 ms** | **未通过** |
| R1c 强制升级（`body > 4 MB` 或 `markThreadViewed` P50 `> 50 ms`） | 200 轮时 `body = 1.34 MB`、`markThreadViewed` P50 = `18.77 ms`（未直接触发；但无 `retain()` 时按 6,713 B/Turn 外推约 597 轮破 4 MB） | **趋势逼近** |

**裁定：**

1. **落地 R1b 方案 1（不改存储格式，保持 `K8_FORMAT = 11`）：** 接通报告后 `ledger.compact()`（必须按 Turn 一次性传入全部已结算 intent key），并必须配套 `bot.retain()` 定期归档窗口外已结算根，否则 `schemas`/`turns`/`commands`/`replies`/`budgets` 仍会线性膨胀。无需做 R1b 方案 2（将 K4 冻结输入拆行并升格式版本），因为 `compact()` 已将 K4 行压至 0。
2. **不停在 R1b，直接推进 R1c（同样不改格式）：** 即使在 162–330 KB 小 body 下（对应 `compact() + retain()` 的窗口稳态），单 Turn 仍执行 188–201 次整份读与 77–81 次整份写，读写占比已达 44.6%–60.3%、事件循环阻塞 103–299 ms。下一步必须削减每个 Pass 的整份读写倍数（Pass 内复用快照、`armScan`/`syncWithHistory` 无变化不开事务、`transaction` 在 `apply` 未改动时跳过 UPDATE）。
3. **暂不做高频实体拆行与 SQLite schema 变更：** 等 R1c 落地后重测同一 50/100/200 轮曲线再决定是否需要拆行。

## 残留风险与未测项

- 本次 200 轮曲线运行在单机 Apple M3 Max（macOS），绝对耗时低于 #3324 的 4 vCPU Xeon Linux 环境；在更慢的桌面/云端机器上，Turn 墙钟占比与 `loopMaxMs` 会更早越线。
- 曲线测试仅覆盖主线程 `compact()`（未跑 `compact() + retain()` 组合实测曲线）；`bot.retain()` 对窗口外 `schemas`/`turns` 的回收行为来自 [retention.ts](../../packages/bot-collaboration/src/retention.ts#L195-L220) 源码核对与已有测试。
- 未覆盖 `accountRetries` 多账号切换与 `resume_failed` 叠加的三/四 intent 场景（代码 helper `settledTurnIntentKeys` 已覆盖该派生集合，实测聚焦 `resume_failed` 双 intent 与 routine 单 intent）。
- 25/50/100/200 轮主曲线采自 `f4260ad` 阶段（自建未武装采样器），仅 25 轮在 rebase 到 `b2994804b` 后用 `#3343` `measure.ts` 重测；若后续需 50/100/200 轮校准后 `markThreadViewed` `loopMaxMs`，可用上方 `R1B_LEVELS` 命令重跑。首版 `f4260ad` 中 `markThreadViewed` 与 `ledger.snapshot()` 的 `null` 源于未等待 `loop.reset()` 后重新武装；校准后 25 轮已分别测得 `43.65 ms` / `11.59 ms`（压缩）与 `217.97 ms` / `57.87 ms`（基线）。
