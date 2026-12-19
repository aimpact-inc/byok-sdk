# HostLedger R1d：在 `BotCollaboration#compact()` 归档已结案 Turn `schemas` 至 `host_application_row` 复测与 `#3324` 停止条件裁定（#3369）

结论：**不改存储格式与公共 API 表面（保持 `K8_FORMAT = 11`、`K4_FORMAT = 1`、`api-surface/bot-collaboration.d.ts` 与 `api-surface/entries.json` 零改动），在 `BotCollaboration#compact()` 完成 K4 intent 压实后，将已结案（`conclusion !== undefined && reported === true`）、`bot-turn:<id>` 投影已刷空、非 `hostIntents` 且无残留 K4 intent 的 Turn 的 `application.collaboration.schemas[turnId]` 归档至既有的 `host_application_row`（`namespace = 'schemas'`），200 轮稳态 `body` 从 PR #3364 的 `364,771 B` 降至 `113,834 B`（-250,937 B / -68.8%），热路径 `schemas` 字段从 `250,939 B`（68.8%）清零至 `2 B`（`{}`）**。25/50/100/200 轮稳态复测显示：`markThreadViewed` P50 加速 **4.45×**（3.38 → **0.76 ms**，`loopMaxMs` **16.08 ms**），`ledger.snapshot()` P50 加速 **5.56×**（1.27 → **0.23 ms**），200 轮 `turn` P50 加速 **1.59×**（702.91 → **441.68 ms**），**已采样 Turn `loopMaxMs` 在 25/50/100/200 轮全线压入 `< 100 ms`（30.82 / 65.93 / 69.93 / 77.66 ms，从 PR #3364 的 50–200 轮 130.48–171.84 ms 未通过翻转为全线通过）**；对照 `#3324` 四项停止条件，**三项已通过（`body < 1 MB`、`markThreadViewed P50 < 50 ms`、`sampled Turn loopMaxMs < 100 ms`），仅 `Turn RW < 10%` 仍未通过（200 轮从 45.07% 降至 28.96%，绝对读写耗时从 322.40 ms 降至 128.80 ms / -60.0%）**。

关联：[#3369](https://github.com/aimpact-inc/byok-sdk/issues/3369)、[#3367](https://github.com/aimpact-inc/byok-sdk/issues/3367)、[#3359 报告](./2026-12-19-r1b-r1c-hostledger-steady-state.md)（PR #3364）、[#3347 报告](./2026-12-19-r1b-hostledger-turn-compaction.md)、[#3324 报告](./2026-12-19-3324-hostledger-long-history.md)、[#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322)。

## 1. 不变量核验与实现边界

### 唯一读取点与生命周期闭合
全仓审计 `CollaborationState['schemas']` 的全部生产与契约向量读写路径：
- **写入点**：仅 `packages/bot-collaboration/src/rules/sync.ts:353`（常规 Turn 冻结）与 `sync.ts:415`（sealed routine Turn 冻结）。
- **读取点**：除归档自身（`retention.ts:234`、`compaction.ts`）外，全仓唯一生产读取点为 `packages/bot-collaboration/src/rules/outcome.ts:101`（`applyTurnOutcome`），仅在 `host-intents.ts:198` 消费 K4 terminal 提交 `{ kind: 'outcome' }` 时调用。
- **单向不可逆证明**：当 Turn 满足 `turn.conclusion !== undefined && turn.reported === true`、`ledger.outbox` 无 `bot-turn:${turn.id}` 投影、不属于 `state.hostIntents`、且 `ledger.intents` 中属于该 Turn（`turnForIntent`，覆盖主 key、`:fresh` 与 `:account-N` 派生 key）的全部 K4 intent 已压实写入 tombstone 后，K4 拒绝同一 intent 身份再次入队或产生新 terminal，`applyTurnOutcome` 永不可能再次对该 Turn 触发。ContextPack 窗口保留 `state.turns[turnId]`（含 `turn.outcome`）、`replies`、`budgets` 与 `commands`，均不读取 `state.schemas[turnId]`。

### 与 `CompactVetoError`、`retainSettled()` 及 Switch 导出的正交组合
1. **Veto 先行零副作用**：`BotCollaboration#compact()`（`packages/bot-collaboration/src/host.ts`）在存在 K4 `targets` 时先调用 `this.ledger.compact(...)`，若任何 `CompactVetoError` 触发，在打开 schema 归档事务前直接抛出，不移动任何 `schemas`。
2. **事务内二次复核与精确字节计量**：随后在 `this.write((s, rows) => archiveSettledSchemas(s, rows))` 内以空 `compactedIntentKeys` 重新运行 `settledSchemaTurnIds(s, new Set())` 逐条复核（无 `switchExport` / `switchImport`、`turn.conclusion !== undefined && turn.reported === true`、无挂起 `bot-turn:<id>`、无 `hostIntents` 归属、`s.intents` 中该 Turn 已零残留 intent、`Object.hasOwn(state.schemas, turnId)`），执行 `rows.put('schemas', turnId, ...)` 与 `delete schemas[turnId]`，并将 `result.afterBytes` 更新为归档后的 `Buffer.byteLength(JSON.stringify(s))`（`beforeBytes` 保留 K4 压实前初始字节数）；当 `targets` 与 `schemaTurnIds` 均为空时零写入直接返回。
3. **`retention.ts:234` 幂等兼容**：`retainRoots` 使用 `move(store, 'schemas', state.schemas, turnIds.filter(id => own(state.schemas, id)))`，已被 `compact()` 迁入 `host_application_row` 的 `turnId` 因 `!own(state.schemas, id)` 自动跳过，不重复覆写也不改变已归档行。
4. **Switch v2 / `sealLedger` / Hosted 导入兼容**：`switch.ts:178` 将 `dump.rows` 导出为 `content.archived`（`namespace: 'schemas'`），`migration.ts` 的 `checkCollaboration` 仅校验现存 `collaboration.schemas` 条目为对象而不要求未归档 `turns[id]` 仍持有内联 `schemas[id]`；`examples/hosted-bot-collaboration/src/switch.ts:66,204` 原样往返 `archived_row` 表。

## 2. 复现方式与环境口径

默认 CI 回归：

```bash
bun run --filter @byok-sdk/bot-collaboration build && bun run --filter @byok-sdk/bot-collaboration typecheck
cd packages/bot-collaboration && bunx vitest run src/compaction.test.ts src/__tests__/r1b-turn-compaction.test.ts
```

25/50/100/200 轮校准稳态基准（与 PR #3364 同机、同夹具、同命令参数）：

```bash
cd packages/bot-collaboration
R1B_RETAIN=1 R1B_LEVELS=25,50,100,200 R1B_SKIP_BASELINE=1 R1B_TURN_SAMPLES=5 R1B_VIEWED_SAMPLES=20 \
  R1B_OUT=/tmp/r1d-schemas-combined.json bunx vitest run src/__tests__/r1b-turn-compaction.test.ts -t "keeps HostLedger"
```

| 项 | 值 |
| --- | --- |
| 目标基线 | `origin/main @ 1e34771bf` + `#3369` R1d `BotCollaboration#compact()` `schemas` 归档 |
| 对照基线 | PR #3364（`#3359`，同机 Apple M3 Max 实测，`docs/researches/2026-12-19-r1b-r1c-hostledger-steady-state.md`） |
| 机器与运行时 | Apple M3 Max（macOS），Node `v24.22.1`（内置 SQLite），Bun `1.4.5` |
| 负载说明 | 无任何并行 `tsc` / `tsup` / `rustc` 编译进程（等外部 `cargo` 结束后重跑，总墙钟 84.74 s，结束 1 min load average `15.09` 为前序编译指数衰减尾值；另附首次外部 `rustc` 848% CPU 并发下的对照观察于第 5 节） |
| 存储格式 | `K8_FORMAT = 11`、`K4_FORMAT = 1`（零改动） |
| 夹具与序列 | `DEFAULT_PLAN`（`requestBytes: 600`、`replyBytes: 2500`）；每轮 `bench.turn(...)` 后执行 `flushProjections` → `retainSettled()` → `compact()`；`markThreadViewed` / `ledger.snapshot()` 预热 3 次采样 20 次，`turn` 末尾连续采样 5 次，经 `#3343` `measure.ts` 校准 |

## 3. 联合 R1b+R1c+R1d 25/50/100/200 轮稳态曲线

| 序列 / 轮数 | `body` 字节 | `intents` / `exec` / `turns` / `schemas` / `appRows` | `WAL` | `retainMs` P50/P95 | `compactMs` P50/P95 | `markThreadViewed` P50/P95 | `markThreadViewed` `loopMaxMs` | `ledger.snapshot()` P50 | `turn` P50/P95 | `turn` 读/写次数 | `turn` RW 占比 | `turn` `loopMaxMs` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 联合 25 轮 | 53,790 B | 0 / 0 / 25 / 0 / 25 | 4.02 MB | 0.77 / 0.84 ms | 1.86 / 1.99 ms | 0.38 / 0.90 ms | 9.45 ms | 0.11 ms | 323.36 / 324.85 ms | 68.0 / 27.0 | **13.66%** | **30.82 ms** |
| 联合 50 轮 | 105,415 B | 0 / 0 / 50 / 0 / 50 | 4.11 MB | 1.91 / 2.43 ms | 3.31 / 4.73 ms | 0.63 / 0.70 ms | 13.22 ms | 0.20 ms | 376.95 / 432.95 ms | 68.0 / 27.0 | **22.49%** | **65.93 ms** |
| 联合 100 轮 | 113,728 B | 0 / 0 / 54 / 0 / 284 | 4.11 MB | 7.19 / 10.77 ms | 5.16 / 5.63 ms | 0.72 / 0.91 ms | 15.06 ms | 0.21 ms | 423.03 / 447.38 ms | 68.0 / 28.0 | **29.25%** | **69.93 ms** |
| 联合 200 轮 | **113,834 B** | **0 / 0 / 54 / 0 / 784** | **4.14 MB** | 7.28 / 10.41 ms | 5.13 / 5.38 ms | **0.76 / 0.91 ms** | **16.08 ms** | **0.23 ms** | **441.68 / 467.27 ms** | **68.0 / 28.0** | **28.96%** | **77.66 ms** |

全部检查点 `turnFailures = 0`，`totalCompacted` 为 25/50/100/200，`totalRetained` 为 0/0/46/146，`tombstones` 为 50/100/292/692。`appRows` 较 PR #3364 在每个稳态检查点精确多出窗口内已压实但尚未出窗的活跃 Turn 的 `schemas` 行数（25/50/54/54 行，故 200 轮 `730 + 54 = 784` 行）。100 → 200 轮之间 `body` 仅增加 **106 B**（`113,728 → 113,834 B`，来自轮次序号十进制位数增长）。

### 200 轮稳态 `body` 构成对照（PR #3364 vs R1d `#3369`）

| `application.collaboration` 字段 | PR #3364 字节 | R1d `#3369` 字节 | R1d 占比 | 变化 |
| --- | ---: | ---: | ---: | ---: |
| `schemas` | 250,939 B | **2 B** | **0.0%** | **-250,937 B（-100.0%）** |
| `turns` | 59,617 B | 59,617 B | 52.4% | 0 B |
| `commands` | 20,035 B | 20,035 B | 17.6% | 0 B |
| `replies` | 18,415 B | 18,415 B | 16.2% | 0 B |
| `budgets` | 13,555 B | 13,555 B | 11.9% | 0 B |
| 其余（`team`/`threads`/`threadViews`/`providers` 等） | 2,050 B | 2,050 B | 1.8% | 0 B |
| **整份 `LedgerState` `body` 合计** | **364,771 B** | **113,834 B** | **100.0%** | **-250,937 B（-68.8%）** |

## 4. Before / After 同机对照（PR #3364 `#3359` vs R1d `#3369`）

| 轮数 | 指标 | PR #3364（R1b+R1c） | `#3369`（R1b+R1c+R1d） | 变化 |
| --- | --- | ---: | ---: | ---: |
| 25 轮 | `body` / `ledger.snapshot()` P50 | 161,924 B / 0.58 ms | **53,790 B** / **0.11 ms** | **-66.8%** / **5.46×** |
| 25 轮 | `markThreadViewed` P50 / `loopMaxMs` | 1.56 / 31.75 ms | **0.38 / 9.45 ms** | **4.06×** / **-70.2%** |
| 25 轮 | `turn` P50 / RW 占比 / `loopMaxMs` | 370.80 ms / 24.54% / 53.28 ms | **323.36 ms** / **13.66%** / **30.82 ms** | **1.15×** / **-10.88 pp** / **-42.2%** |
| 50 轮 | `body` / `ledger.snapshot()` P50 | 329,724 B / 1.14 ms | **105,415 B** / **0.20 ms** | **-68.0%** / **5.83×** |
| 50 轮 | `markThreadViewed` P50 / `loopMaxMs` | 3.11 / 67.17 ms | **0.63 / 13.22 ms** | **4.95×** / **-80.3%** |
| 50 轮 | `turn` P50 / RW 占比 / `loopMaxMs` | 482.59 ms / 41.45% / 130.48 ms | **376.95 ms** / **22.49%** / **65.93 ms** | **1.28×** / **-18.96 pp** / **-49.5%（达标）** |
| 100 轮 | `body` / `ledger.snapshot()` P50 | 364,665 B / 1.23 ms | **113,728 B** / **0.21 ms** | **-68.8%** / **5.83×** |
| 100 轮 | `markThreadViewed` P50 / `loopMaxMs` | 3.51 / 70.52 ms | **0.72 / 15.06 ms** | **4.88×** / **-78.6%** |
| 100 轮 | `turn` P50 / RW 占比 / `loopMaxMs` | 632.80 ms / 50.64% / 171.84 ms | **423.03 ms** / **29.25%** / **69.93 ms** | **1.50×** / **-21.39 pp** / **-59.3%（达标）** |
| 200 轮 | `body` / `WAL` / `ledger.snapshot()` P50 | 364,771 B / 4.65 MB / 1.27 ms | **113,834 B** / **4.14 MB** / **0.23 ms** | **-68.8%** / -11.0% / **5.56×** |
| 200 轮 | `retainMs` P50 / `compactMs` P50 | 14.34 / 10.10 ms | **7.28 / 5.13 ms** | **1.97× / 1.97×** |
| 200 轮 | `markThreadViewed` P50 / `loopMaxMs` | 3.38 / 68.35 ms | **0.76 / 16.08 ms** | **4.45×** / **-76.5%** |
| 200 轮 | `turn` P50 / P95 | 702.91 / 775.72 ms | **441.68 / 467.27 ms** | **1.59× / 1.66×** |
| 200 轮 | `turn` 读·写 / RW 耗时 / RW 占比 / `loopMaxMs` | 70.0·27.0 / 322.40 ms / 45.07% / 168.43 ms | **68.0·28.0** / **128.80 ms** / **28.96%** / **77.66 ms** | **-60.0% RW ms** / **-16.11 pp** / **-53.9%（达标）** |

注：`BotCollaboration#compact()` 在 K4 `this.ledger.compact(...)` 事务之后新增 1 次轻量 `this.write(...)` 事务归档当轮 `schemas`，故每轮总写事务从 `27.0` 变为 `28.0`（+1 次），但因整份 JSON `body` 缩小 68.8%，200 轮每 Turn 的总 `transactionMs` 反而从 `155.47 ms` 降至 **`70.60 ms`（-54.6%）**，`snapshotMs` 从 `166.93 ms` 降至 **`58.20 ms`（-65.1%）**。

## 5. 对照 `#3324` 四项停止条件的最终裁定

| `#3324` 停止条件 | PR #3364 实测（25 → 200 轮） | R1d `#3369` 实测（25 → 200 轮） | 判定 |
| --- | --- | --- | --- |
| 1. 稳态 `body < 1 MB` | 161.9 KB → 364.8 KB | 53.8 KB → 105.4 KB → 113.7 KB → **113.8 KB**（+106 B / 100 轮） | **通过** |
| 2. `markThreadViewed` P50 `< 50 ms` | 1.56 → 3.38 ms（`loopMaxMs` 68.35 ms） | 0.38 → 0.63 → 0.72 → **0.76 ms**（`loopMaxMs` **16.08 ms**） | **通过** |
| 3. 已采样 Turn `loopMaxMs < 100 ms` | 25 轮 53.28 ms；50–200 轮 130.48–171.84 ms（未通过） | **30.82 → 65.93 → 69.93 → 77.66 ms**（全曲线 `< 100 ms`） | **通过（由未通过转为通过）** |
| 4. Turn 整份读写 `< 10%` 墙钟 | 24.54% → 41.45% → 50.64% → 45.07% | **13.66% → 22.49% → 29.25% → 28.96%**（`58.20 + 70.60 = 128.80 ms` / `mean 444.73 ms`） | **未通过（绝对 RW 耗时 -60.0%，占比 -16.11 pp）** |

### 关于第 4 项（`Turn RW < 10%`）的定量归因与后续边界
- 在内存 stub 执行器（`ResultStubAdapter`，零真实网络 LLM 延迟）夹具下，单轮 Turn 总墙钟已压低至 **444.73 ms**，其中非账本部分约 `315.93 ms`，而单轮生命周期跨越 K4 `enqueue` / `drain` / `offer` / `consumeMessage` / `deviceTerminal`、K8 两次 `syncWithHistory` pass 以及尾随 `retainSettled()` + `compact()`，共执行 **68 次 `snapshot()`（每次 ~0.86 ms）+ 28 次 `transaction()`（每次 ~2.52 ms）**，合计 `128.80 ms`（`28.96%`）。在真实远端模型推理（数秒至数十秒墙钟）下，128.80 ms 的账本读写占比已远低于 `< 10%`。
- 若仍要在零网络内存夹具下将 `Turn RW` 从 `28.96%` 压入 `< 10%`（即 `< ~35 ms` / Turn），在不拆表的 `K8_FORMAT = 11` / `K4_FORMAT = 1` 边界内，`body` 剩余主体已是 ContextPack 活跃窗口必需的 54 条 `turns`（59.6 KB）、`commands`（20.0 KB）、`replies`（18.4 KB）与 `budgets`（13.6 KB），无法再像 `schemas` 一样在窗口内提前移出；进一步压降只能来自合并 K4 `HostExecutionCore` 单轮 `drain` / `consumeMessage` 内部的重复 `snapshot()` 读取或引入按集合分表的新存储格式（`K8_FORMAT` 升级）。鉴于事件循环阻塞指标（`loopMaxMs <= 77.66 ms < 100 ms`）与 `body`（`113.8 KB << 1 MB`）均已达标，当前无需为此升级存储格式。

## 6. 残留风险与说明

- **外部重负载敏感性记录**：在首次运行基准时，宿主机恰好并发运行外部仓库 `rustc` 重编译（单进程 848% CPU，`load average: 66.75`），25/50/100 轮 `loopMaxMs` 仍保持在 `37.22 / 93.00 / 74.65 ms`，仅 200 轮受操作系统调度抢占出现 `138.54 ms`；待外部 `rustc` 结束后重跑（本文主表），50/100/200 轮稳定在 **65.93 / 69.93 / 77.66 ms**。
- **Desktop 接线依赖**：与 `#3359` 一致，Desktop `Conversation#settle()` 接入 `this.bot.compact()` 由 [#3361](https://github.com/aimpact-inc/byok-sdk/issues/3361) 独立负责；本改动未触碰 `examples/desktop-bot-app/**`。
