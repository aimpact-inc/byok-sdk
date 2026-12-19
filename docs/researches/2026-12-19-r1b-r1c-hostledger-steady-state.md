# HostLedger 联合 R1b（`compact` + `retainSettled`）+ R1c（K4 + K8）稳态复测与停止条件裁定（#3359）

结论：**不改存储格式（保持 `K8_FORMAT = 11`、`K4_FORMAT = 1`），合入 `#3358`（K4 R1c）与 `#3359`（K8 R1c + `BotCollaboration#compact()` / `retainSettled()` + PersonalHost 默认 `onOutbox`）后，25/50/100/200 轮联合基准已实现 `body` 与 `markThreadViewed` 的完全平坦稳态**：200 轮 `body` 稳定在 **364,771 B**（较 100 轮仅 **+106 B**，较 `#3347` 仅 `compact` 的 200 轮 **-72.7%**、较 `#3347` 50 轮基线 **-90.6%**），`markThreadViewed` P50 稳定在 **3.38 ms**（`loopMaxMs` **68.35 ms**），每 Turn 整份读写次数从 **269.0 / 107.6** 降至 **70.0 / 27.0**（**-74.0% / -74.9%**），200 轮 Turn P50 加速 **6.21×**（4,361.94 → **702.91 ms**），`loopMaxMs` 压低 **7.71×**（1,298.14 → **168.43 ms**）。**但对照 `#3324` 全部三条停止条件：`body < 1 MB` 已通过（0.36 MB 平坦）；`Turn RW < 10%` 仍未通过（24.54%–50.64%）；`sampled Turn loopMaxMs < 100 ms` 仅在 25 轮通过（53.28 ms），50–200 轮平台在 130.48–168.43 ms。**

Desktop `Conversation#settle()` 暂未直接开启 `this.bot.compact()`（Option A，见 [#3361](https://github.com/aimpact-inc/byok-sdk/issues/3361)），因为 Desktop 仍在 `examples/desktop-bot-app/src/host/conversation/service.ts` 对已结束 Turn 读取 K4 `intents`；本文同步记录了未压缩 25/50 轮 R1c 基线以量化 Desktop 在 `#3361` 落地前已直接获得的收益。

关联：[#3359](https://github.com/aimpact-inc/byok-sdk/issues/3359)、[#3358](https://github.com/aimpact-inc/byok-sdk/issues/3358)（PR #3360）、[#3357](https://github.com/aimpact-inc/byok-sdk/issues/3357)、[#3361](https://github.com/aimpact-inc/byok-sdk/issues/3361)、[#3347 报告](./2026-12-19-r1b-hostledger-turn-compaction.md)、[#3324 报告](./2026-12-19-3324-hostledger-long-history.md)、[#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322)。

## 复现方式

默认 CI 回归（4 个用例，快且确定，保持 8 轮默认口径）：

```bash
bun run --filter @byok-sdk/bot-collaboration build && bun run --filter @byok-sdk/bot-collaboration typecheck
cd packages/bot-collaboration && bunx vitest run src/__tests__/r1b-turn-compaction.test.ts src/__tests__/ledger-history-benchmark/measure.test.ts
```

复现本文联合 R1b+R1c 25/50/100/200 轮曲线与未压缩 R1c 25/50 轮基线（复用 `#3343` 校准采样器 [measure.ts](../../packages/bot-collaboration/src/__tests__/ledger-history-benchmark/measure.ts)，无并行负载）：

```bash
cd packages/bot-collaboration
R1B_RETAIN=1 R1B_LEVELS=25,50,100,200 R1B_SKIP_BASELINE=1 R1B_TURN_SAMPLES=5 R1B_VIEWED_SAMPLES=20 \
  R1B_OUT=/tmp/r1b-r1c-combined.json bunx vitest run src/__tests__/r1b-turn-compaction.test.ts -t "keeps HostLedger"
R1B_LEVELS=25,50 R1B_SKIP_COMPACTED=1 R1B_TURN_SAMPLES=5 R1B_VIEWED_SAMPLES=20 \
  R1B_OUT=/tmp/r1c-uncompacted-baseline.json bunx vitest run src/__tests__/r1b-turn-compaction.test.ts -t "keeps HostLedger"
```

## 环境与口径

| 项 | 值 |
| --- | --- |
| 目标基线 | `origin/main @ c2ac28d89`（含 `#3358` PR #3360）+ `#3359` K8 R1c / `compact()` / `retainSettled()` |
| 对照来源 | `#3347` 报告（同机 Apple M3 Max；25 轮校准表采自 `b2994804b`，50/100/200 轮曲线采自 `2f0e420cf`） |
| 机器 | Apple M3 Max（macOS） |
| 运行时 | Node `v24.22.1`（内置 SQLite），Bun `1.4.5` |
| 存储格式 | `K8_FORMAT = 11`、`K4_FORMAT = 1`（均未修改） |
| 夹具与采样 | `DEFAULT_PLAN`（`requestBytes: 600`、`replyBytes: 2500`）；`markThreadViewed`、`ledger.snapshot()` 预热 3 次采样 20 次；`turn` 末尾连续采样 5 次；全部经 `#3343` `measure.ts` 校准（`loop.reset()` 后重新武装 `RecordDelta()`，无样本记 `null`） |
| 联合序列动作 | 每轮 `bench.turn(...)` 完成后依次执行 `bot.core.flushProjections(...)` → `bot.retainSettled()` → `bot.compact()`（与 `openPersonalHost` 在提供 `deliverProjection` 时的默认 `onOutbox` 顺序一致；未提供 `deliverProjection` 且未传 `onOutbox` 时不安装该默认，保留待送投影） |

## 1. 联合 R1b+R1c 25/50/100/200 轮稳态曲线

| 序列 / 轮数 | `body` 字节 | `intents` / `exec` / `turns` / `appRows` | `WAL` | `retainMs` P50/P95 | `compactMs` P50/P95 | `markThreadViewed` P50/P95 | `markThreadViewed` `loopMaxMs` | `ledger.snapshot()` P50 | `turn` P50/P95 | `turn` 读/写次数 | `turn` RW 占比 | `turn` `loopMaxMs` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 联合 25 轮 | 161,924 B | 0 / 0 / 25 / 0 | 4.28 MB | 1.53 / 1.92 ms | 3.20 / 3.44 ms | 1.56 / 1.69 ms | 31.75 ms | 0.58 ms | 370.80 / 384.99 ms | 68.0 / 26.0 | **24.54%** | **53.28 ms** |
| 联合 50 轮 | 329,724 B | 0 / 0 / 50 / 0 | 4.51 MB | 3.34 / 4.38 ms | 7.01 / 8.99 ms | 3.11 / 3.48 ms | 67.17 ms | 1.14 ms | 482.59 / 555.46 ms | 68.0 / 26.0 | **41.45%** | **130.48 ms** |
| 联合 100 轮 | 364,665 B | 0 / 0 / 54 / 230 | 4.61 MB | 15.89 / 18.04 ms | 10.14 / 10.51 ms | 3.51 / 3.67 ms | 70.52 ms | 1.23 ms | 632.80 / 693.02 ms | 68.0 / 27.0 | **50.64%** | **171.84 ms** |
| 联合 200 轮 | **364,771 B** | **0 / 0 / 54 / 730** | **4.65 MB** | 14.34 / 16.09 ms | 10.10 / 10.47 ms | **3.38 / 3.57 ms** | **68.35 ms** | **1.27 ms** | **702.91 / 775.72 ms** | **70.0 / 27.0** | **45.07%** | **168.43 ms** |

全部检查点 `turnFailures` 为空；`totalCompacted` 等于轮数（25/50/100/200），`totalRetained` 在窗口满（54 个活跃 Turn）后逐轮增长（0/0/46/146），`tombstones` 为 50/100/292/692。100 → 200 轮之间 `body` 仅增加 **106 B**，`WAL` 仅增加 **37 KB**，`markThreadViewed`、`ledger.snapshot()`、`retainMs`、`compactMs` 与 `turn` 均已进入平坦平台期。

### 200 轮稳态 `body` 构成（`application.collaboration`，总计 364,771 B）

| 字段 | 字节 | 占比 |
| --- | ---: | ---: |
| `schemas` | 250,939 B | **68.8%** |
| `turns` | 59,617 B | 16.3% |
| `commands` | 20,035 B | 5.5% |
| `replies` | 18,415 B | 5.0% |
| `budgets` | 13,555 B | 3.7% |
| 其余（`team`/`threads`/`threadViews`/`providers` 等） | 2,050 B | 0.6% |

K4 顶层字段（`intents`/`executions`/`routines`/`occurrences`/`slots`/`outbox`/`applied`）全部为 **2 B**（空对象），`application` 占 **364,611 B**（99.96%）。

## 2. Before / After 同机对照（vs `#3347`）

### A. 联合 R1b+R1c（`retainSettled` + `compact` + K4/K8）vs `#3347` 仅 `compact()`

| 轮数 | 指标 | `#3347`（R1b 仅 `compact`） | `#3359`（联合 R1b+R1c） | 变化 |
| --- | --- | ---: | ---: | ---: |
| 25 轮（校准） | `markThreadViewed` P50 / `loopMaxMs` | 2.14 / 43.65 ms | 1.56 / 31.75 ms | 1.37× / -27.3% |
| 25 轮（校准） | `turn` P50 / 读·写 / RW 占比 / `loopMaxMs` | 484.08 ms / 187.6·76.6 / 44.99% / 97.32 ms | 370.80 ms / 68.0·26.0 / 24.54% / 53.28 ms | 1.31× / -63.8%·-66.1% / -20.45 pp / -45.3% |
| 50 轮 | `body` / `markThreadViewed` P50 | 329,724 B / 4.40 ms | 329,724 B / 3.11 ms | 持平 / 1.41× |
| 50 轮 | `turn` P50 / 读·写 / RW 占比 / `loopMaxMs` | 961.46 ms / 200.6·81.2 / 60.27% / 298.58 ms | 482.59 ms / 68.0·26.0 / 41.45% / 130.48 ms | **1.99×** / -66.1%·-68.0% / -18.82 pp / -56.3% |
| 100 轮 | `body` / `markThreadViewed` P50 | 665,330 B / 8.32 ms | 364,665 B / 3.51 ms | **-45.2%** / **2.37×** |
| 100 轮 | `turn` P50 / 读·写 / RW 占比 / `loopMaxMs` | 1,733.50 ms / 202.0·86.0 / 84.81% / 595.59 ms | 632.80 ms / 68.0·27.0 / 50.64% / 171.84 ms | **2.74×** / -66.3%·-68.6% / -34.17 pp / -71.1% |
| 200 轮 | `body` / `WAL` / `markThreadViewed` P50 | 1,336,756 B / 5.56 MB / 18.77 ms | **364,771 B** / **4.65 MB** / **3.38 ms** | **-72.7%** / -16.4% / **5.55×** |
| 200 轮 | `turn` P50 / P95 | 4,361.94 / 5,240.77 ms | **702.91 / 775.72 ms** | **6.21× / 6.76×** |
| 200 轮 | `turn` 读·写 / RW 占比 / `loopMaxMs` | 269.0·107.6 / 87.30% / 1,298.14 ms | **70.0·27.0** / **45.07%** / **168.43 ms** | **-74.0%·-74.9%** / -42.23 pp / **7.71×** |

### B. 未压缩基线（量化 R1c 对 `#3361` 合入前 Desktop 的独立收益）

| 轮数 | 指标 | `#3347` 未压缩基线 | `#3359` R1c 未压缩基线 | 变化 |
| --- | --- | ---: | ---: | ---: |
| 25 轮（校准） | `body` | 1,375,015 B | 1,375,015 B | 持平 |
| 25 轮（校准） | `markThreadViewed` P50 / `loopMaxMs` | 10.76 / 217.97 ms | 8.17 / 166.46 ms | 1.32× / -23.6% |
| 25 轮（校准） | `turn` P50 / 读·写 / RW 占比 / `loopMaxMs` | 1,137.19 ms / 195.4·78.4 / 76.45% / 366.48 ms | 672.60 ms / 66.6·23.0 / 49.15% / 155.19 ms | **1.69×** / -65.9%·-70.7% / -27.30 pp / **2.36×** |
| 50 轮 | `body` | 3,886,486 B | 3,886,483 B | 持平 |
| 50 轮 | `markThreadViewed` P50 / `loopMaxMs` | 48.94 ms / `null`（未武装） | 39.63 / 803.21 ms | 1.23× / 已校准 |
| 50 轮 | `turn` P50 / 读·写 / RW 占比 / `loopMaxMs` | 3,461.31 ms / 234.6·95.0 / 92.82% / 1,830.81 ms | **1,152.25 ms** / **68.2·23.0** / **80.66%** / **644.35 ms** | **3.00×** / -70.9%·-75.8% / -12.16 pp / **2.84×** |

50 轮联合 R1b+R1c 对比 `#3347` 50 轮未压缩基线：`body` **-91.5%**（200 轮较 50 轮基线仍 **-90.6%**）、`markThreadViewed` P50 加速 **15.71×**（48.94 → 3.11 ms）、`turn` P50 加速 **7.17×**（3,461.31 → 482.59 ms）。

## 3. 对照 `#3324` 停止条件的裁定

| `#3324` 停止条件 | 联合 R1b+R1c 实测（25 → 200 轮） | 判定 |
| --- | --- | --- |
| 稳态 `body < 1 MB` | 161.9 KB → 329.7 KB → 364.7 KB → **364.8 KB**（+106 B / 100 轮） | **通过** |
| `markThreadViewed` P50 `< 50 ms`（升级阈值） | 1.56 → 3.11 → 3.51 → **3.38 ms**（`loopMaxMs` **68.35 ms**） | **通过** |
| Turn 整份读写 `< 10%` 墙钟 | 24.54% → 41.45% → 50.64% → **45.07%**（200 轮 `snapshotMs 166.93 + transactionMs 155.47 = 322.40 ms` / `mean 715.29 ms`） | **未通过** |
| 已采样 Turn `loopMaxMs < 100 ms` | 25 轮 **53.28 ms**（通过）；50–200 轮 **130.48 / 171.84 / 168.43 ms**（平台化） | **25 轮通过；50–200 轮未通过** |

说明与后续唯一关键杠杆：
1. **R1b+R1c 已彻底消除长历史线性恶化**（`body`、`WAL`、`markThreadViewed`、`turn`、`loopMaxMs` 在 100–200 轮完全平坦），且未改动存储格式（`K8_FORMAT = 11`、`K4_FORMAT = 1`）。
2. **`Turn RW < 10%` 与 `loopMaxMs < 100 ms` 未达标的原因单一明确**：即使窗口稳定在 54 轮，每次 Turn 仍对 **365 KB** 的 JSON body（其中 `schemas` 占 **250.9 KB / 68.8%**）执行约 **68–70 次 `snapshot()` + 27 次 `transaction()`**（含每轮 `retainSettled` + `compact` 2 次）。若后续要继续压低至 `< 10%` 和 `< 100 ms`，唯一值得做的下一刀是将 `application.collaboration.schemas` 拆至按 Turn 的 `host_application_row`（把热路径 JSON body 从 365 KB 压至 ~114 KB），或进一步消除 `core.drain()` / `offer` / `deviceTerminal` / `message` 之间的重复 `snapshot()`。
3. **Desktop 接线延迟（Option A，[#3361](https://github.com/aimpact-inc/byok-sdk/issues/3361)）：** 本次验证发现 `examples/desktop-bot-app/src/host/k8/conversation.ts` 的 `settle()` 若立即调用 `this.bot.compact()`，会删除 `examples/desktop-bot-app/src/host/conversation/service.ts` 仍在对已结束 Turn 读取的 K4 `intents`（`#terminal` 第 874 行影响 `bot.last` 与 declined `taskReasons`；`#progressByTurn` 第 852 行影响空闲线程 `todoProgress`），以及 `host.test.ts` / `conversation.test.ts` 共 6 个用例。经裁定 `#3359` 不改动 `examples/desktop-bot-app/**`；Desktop 需先在 `#3361` 把结束态读模型迁离活 K4 `intents` 再接入 `this.bot.compact()`。

## 残留风险与未测项

- 本次基准采自单机 Apple M3 Max（macOS），`#3324` 原始数据采自 4 vCPU Xeon Linux；在更慢磁盘/CPU 上 `turn` 绝对耗时与 `loopMaxMs` 会高于本表，但平坦稳态趋势不变。
- `25 轮` 与 `50/100/200 轮` 的 `#3347` 对照分别采自 `b2994804b`（校准采样）与 `2f0e420cf`（旧采样器；旧表 `markThreadViewed` `loopMaxMs` 为 `null`，本文中 `#3359` 全部检查点均已用 `#3343` `measure.ts` 校准）。
- 联合基准运行在主线程单 Turn 序列上，未叠加并发 `BOT_DREAM`、`watch`、或 `accountRetries` / `resume_failed` 多 intent 负载（这些路径已由 `compaction.test.ts` 单元测试和 `r1b-turn-compaction.test.ts` 双 intent / routine 用例覆盖）。
