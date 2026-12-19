# HostLedger 长历史基准（#3324 · R1a）

结论：放大来自「每次读写都整份解析和重写 body」乘以「一个 Turn 要读 270 次、写 109 次」。body 里 87% 是已结算 Turn 的 K4 intent 与 execution，每个 Turn 约 67 KB，没有任何产品路径会把它压缩掉。2.3 MB 时一个 Turn 已要 4.1 秒，其中 93% 花在整份读写上，规则本身只占 7%。约 4 MB 起，同进程的 daemon 因主线程被占住而开始拒收 Turn，24 MB 时全部失败。现有的 K4 `compact` 能把 72 MB 的 body 压到 5.2 MB，只是没有调用方。建议先做 R1b，范围收窄为把已结算的 K4 历史移出 body，首选给现有压缩接上调用方；再做 R1c，削减每个 Pass 的整份读写次数。停止条件见文末。

本单只加基准、fixture 生成和这份报告，不改存储格式，不引入 Proxy 或双写。数字是单机微基准，不是产品 SLO。设计与验收以 [#3324](https://github.com/aimpact-inc/byok-sdk/issues/3324) 和 [#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322) 为准。

## 怎么复现

```bash
cd packages/bot-collaboration && npx vitest run --config src/__tests__/ledger-history-benchmark/ledger-history.vitest.ts
```

可调环境变量：`LEDGER_HISTORY_LEVELS`（复制档位，默认 `0,100,300,1000`）、`LEDGER_HISTORY_SAMPLES`（采样数，默认 20）、`LEDGER_HISTORY_PLAN`（覆盖录制计划的 JSON）、`LEDGER_HISTORY_OUT`（结果 JSON，默认系统临时目录下 `ledger-history-3324/results.json`，进度写在同名 `.log`）、`LEDGER_HISTORY_SAMPLE_DIR`（保存样本库）。1000 档的 body 约 70 MB，需要 `NODE_OPTIONS=--max-old-space-size=8192`。本次全程约 34 分钟。

代码在 [ledger-history-benchmark](../../packages/bot-collaboration/src/__tests__/ledger-history-benchmark/)：`fixture.ts` 录制与复制历史，`measure.ts` 测量耗时与事件循环延迟，`ledger-history.measure.ts` 运行基准，`fixture.test.ts` 与 `measure.test.ts` 随普通测试运行。测量文件不在默认测试集里。

## 历史怎么来的

先用真实链路录一段历史：真实 BotCollaboration、嵌入式 server、HTTP、daemon 和 SQLite HostLedger，只有 Agent 运行时是桩，按指定字节数回复。录制计划是 24 个主线程 Turn（请求 600 B、回复 2,500 B，每轮推进 1 分钟）、3 个侧线程各 1 轮（关掉第一个）、1 个工作线程 6 轮，每轮留下 1 张待确认卡片。录完后 flush 投影，并按桌面 Host 的方式对已结算的根执行 retain。

再复制一个已录 Turn 来模拟更长的历史。复制单元是最新主线程 Turn 的 K4 intent、execution 和 applied 行，换成新 id 后经 `HostLedger.transaction` 写入，所以格式与 Host 写出的一致。每份 67,177 B。ContextPack 窗口会保护最近约 54 个根不被 retain，24 轮的录制里没有根被 retain，所以复制单元不含 `host_application_row` 行。这与产品现状一致：K8 行在 retain 后移出 body，K4 行一直留在 body 里。

两点与 issue 的预期不同：

1. **时钟：** issue 要求固定时钟。固定 `now` 后 K4 和 daemon 仍读墙钟，调度互相等待，进程满载 CPU 卡住。所以改用真实时钟加偏移量（`Date.now() + offset`），每轮推进 1 分钟。
2. **录制长度：** 最初计划录 72 轮主线程。两次完整录制分别在第 61、63 轮（body 约 5.4 MB）和工作线程第 7 轮（4.25 MB）被拒收，所以录制压到 2.3 MB 以下，更长的历史用复制补足。拒收原因见下文「运行时拒收」。

## 环境

| 项 | 值 |
| --- | --- |
| 提交 | `8510ee9a3`（main，2026-12-19） |
| 机器 | 云端 Linux，Intel Xeon 2.10 GHz，4 vCPU，15 GB 内存，内核 6.18 |
| 运行时 | Node 24.22.3（内置 SQLite 3.54.1），Bun 1.4.5 |
| SQLite | WAL，`synchronous=FULL`，`busy_timeout=5000`，页 4,096 B，`wal_autocheckpoint=1000` 页 |
| 采样 | 快照、`markThreadViewed`：预热 3 次、采样 20 次；重启：预热 1、采样 3；卡片决定：每档 1 张、无预热；Turn：预热 1，采样 5 / 5 / 3 / 2 |

P50、P95 为升序样本的 50%、95% 分位。计数按单次操作平均。事件循环延迟用 `monitorEventLoopDelay` 取最大值；#3324 这次运行中，同步或极快行（`snapshot`、`markThreadViewed`、`restart`）记下的 `0` 是未采样（`null`），不是 `0 ms`。后续运行在 `count === 0` 时直接返回 `null`。

## 实际行数与字节

| 档位 | body 字节 | intents / executions | 复制份数 | WAL 文件 |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 2,309,238 | 42 / 42 | 0 | 6.3 MB |
| 100 | 9,839,135 | 150 / 150 | 100 | 10.8 MB |
| 300 | 24,148,024 | 358 / 358 | 300 | 25.0 MB |
| 1000 | 71,823,682 | 1,064 / 1,064 | 1000 | 73.0 MB |

录制所得 body 的构成：K4 `intents` 905 KB、`executions` 1,114 KB、K8 `application` 286 KB（其中 `schemas` 186 KB、`turns` 48 KB）。`host_application_row` 为 0 行。录制时每个主线程 Turn 让 body 增长 35–75 KB，越往后 ContextPack 越大；工作线程每轮约 120–130 KB。

## 各操作成本

| 档位 | 快照 P50 | markThreadViewed P50 / P95 | 卡片决定 | 重启 P50 | Turn P50 / P95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 5 ms | 24 / 29 ms | 0.8 s | 0.85 s | 4.1 / 7.2 s |
| 100 | 23 ms | 116 / 145 ms | 2.2 s | 1.9 s | 14.0 / 28.9 s |
| 300 | 69 ms | 305 / 391 ms | 6.6 s | 4.9 s | 全部被拒收（1.1–2.9 分钟） |
| 1000 | 415 ms | 2,306 / 2,773 ms | 45.8 s | 37.7 s | 全部失败（3.2–7.1 分钟） |

`markThreadViewed` 只改一个字段，却是 2 次整份读加 1 次整份事务，约随 body 每 MB 增加 12 ms。重启要 78 次整份读和 20 次事务。

## 时间花在哪里

单次整份操作的组成（独立 WAL 库上测，P50）：

| 档位 | JSON.parse | JSON.stringify | structuredClone(application) | UPDATE+COMMIT | body 页数 | 每次检查点的提交数 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 3.9 ms | 4.6 ms | 2.1 ms | 1.3 ms | 564 | 1.77 |
| 100 | 27.5 ms | 31.4 ms | 5.8 ms | 5.8 ms | 2,403 | 0.42 |
| 300 | 52.7 ms | 69.5 ms | 4.8 ms | 16.0 ms | 5,896 | 0.17 |
| 1000 | 173.2 ms | 456.0 ms | 4.1 ms | 193.9 ms | 17,536 | 0.06 |

一个 Turn 内的分摊：

| 档位 | 整份读 次数 / 耗时 | 事务 次数 / 耗时 | 其中规则 apply | 事件循环最长阻塞 |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 270 / 2.09 s | 109 / 2.18 s | 0.30 s | 1.4 s |
| 100 | 361 / 8.92 s | 145 / 8.97 s | 0.51 s | 4.2 s |
| 300（拒收前） | 633 / 63.4 s | 213 / 63.5 s | 0.55 s | 12.1 s |
| 1000（失败前） | 429 / 165.0 s | 166 / 180.2 s | 0.91 s | 41.5 s |

按 issue 要求拆开：

- **JSON：** 每次读一次 parse，每次事务再加一次 parse 和一次 stringify。2.3 MB 时一个 Turn 解析约 620 MB JSON。实测每次读 7.8 ms，是单测 parse 的两倍，多出的是 GC 压力。
- **规则扫描：** 事务里的 `apply` 只占 Turn 时间的 7%（0 档）到 4%（100 档）。退役身份检查只看新增 intent，可忽略。
- **事务：** 每次事务都执行 UPDATE，即使 `apply` 什么都没改。
- **投影：** 产品没有配置 `projectionOutboxLimits`，投影用量扫描不运行，成本为 0。

## 谁在读写

用调用栈统计一个 Turn（小 body 下）的 180 次整份读和 72 次事务。档位越大，Pass 越多，次数随之增加（见上表）。

| 来源 | 每个 Turn |
| --- | --- |
| K4 `scan` 每个 Pass 的读：`flushWakes` 两次、`runHostJobs`、`switchVersions`、`reconcile`/`delivered`，`drain` 收尾的 `armScheduleRetry`、`armWakeRetry`、`armLiveScan`、`armCancelProbe`、`noticeSettled`、`concluded` | 约 10 个 Pass × 每 Pass 10 余次读 |
| K4 `armScan` 每个 Pass 写一次事务，`scan` 和 `reconcile` 各再写一次 | 约 25 次事务 |
| K8 `syncWithHistory` 每个 Pass 两次 `writeLedger` | 21 次事务 |
| K8 `flushHomes`、`refreshToolApprovals`、`reapCardRuns`、`armTimer`/`computeNextTimerDelayMs` 的读，`claimCardRuns` 的写 | 约 30 次读、7 次事务 |

没有一处单独占大头。成本是「每个 Pass 十几次整份读写」乘以「每个 Turn 十来个 Pass」。

## WAL 与检查点

默认 1,000 页（4 MB）自动检查点。body 超过约 4 MB 后，每次提交写入 WAL 的页数就超过阈值，每次提交都触发检查点，把整份 body 再写回主文件。0 档 1.77 次提交触发一次，100 档以上每次都触发。`markThreadViewed` 改一个字段，要往 WAL 写整份 body（2.3–24 MB），再检查点写回。一个 Turn 在 100 档写出约 1.4 GB 的 WAL。WAL 文件在检查点后不截断，保持在最大一次提交的大小（表中 WAL 文件列）。

## 运行时拒收

本基准里 K8 Host 和 daemon 在同一个 Node 进程。body 增大后，同步的整份读写让事件循环一次阻塞 1–12 秒，daemon 的接收流程超时：

- 4–5.6 MB：`task.decline`，code `agent_home_reader_busy`。Agent home 路径门的等待上限是 30 秒，接收流程总耗时 34.7 秒。主线程 Turn 走 memory-reader 通道，[commit.ts](../../packages/bot-collaboration/src/commit.ts) 把它的重试设为 1 次，所以 Turn 直接以 declined 结束。
- 10 MB 起：`runtime startup deadline exceeded`，接收流程 37.5 秒；300 档还出现 result helper 预检失败。
- 72 MB：一次接收流程 97 秒后同样超时被拒收，一次排队过期，一次 2 分钟仍未启动。

所以在这台机器上，约 4 MB 起 Turn 开始偶发失败，24 MB 时全部失败。桌面 Host 是否与 daemon 同进程，由 #3323 的无头 Host 路径决定；同进程时这是用户可见的失败，不只是变慢。

## 回读与一致性

每档在操作后重启并回读：`threadViews` 已记录本次已读，本档决定的卡片为 `rejected`。`reopen` 在关闭 Bot 后、恢复前比对整库摘要，确认重启前后数据一致。全部档位通过。

## 压缩对照

产品里没有代码调用 K4 `compact`。基准最后对所有不在 `collaboration.turns` 里的已结算 intent 调用现有 `compact`（K8 否决规则 `botCompactVeto` 照常运行）：1000 档后压缩 1,000 个复制的 intent 和 execution，耗时 1.56 秒，否决规则没有拒绝任何一个。body 从 72,377,291 B 降到 5,207,291 B，`markThreadViewed` P50 从 2,306 ms 降到 106 ms。剩下的 5.2 MB 是 42 个录制 Turn 和 19 个基准 Turn，它们还在 `collaboration.turns` 里，本次没有压缩。

[K8 否决规则](../../packages/bot-collaboration/src/rules/compaction.ts) 只要求 Turn 已结束、已报告、回复回执已落库，不要求 retain。也就是说 ContextPack 窗口里的 Turn 也可以压缩 K4 行，前提是有人按时调用。

## R1b、R1c 的顺序

**先做 R1b，范围收窄为「已结算的 K4 历史移出 body」。** body 的 87% 是已结算 Turn 的 K4 行，它们冷、只增不减，是 body 无界增长的唯一来源。两条路都不需要先改 K8 规则：

1. 由 Host 在 Turn 报告后调用现有 `compact`。不改格式，只加调用方和时机；要核对导出与导入、Switch dump 中 tombstone 的保留，以及 7 天保留期内的重放。
2. 把已结算 execution 的冻结输入（ContextPack 指令约 9–46 KB、终态投影 schema 约 4.4 KB，intent 与 execution 各存一份）移到按行存储，body 只留引用。这是格式变化，需要新的 `host_store_format` 版本、格式拒读、导出导入和回滚检查。

先评估第 1 条能否满足，满足就不做第 2 条。

**再做 R1c：每个 Pass 只读一次、无变化不写。** body 收住后，整份读写的单价下降，但每个 Turn 270 次读、109 次写的倍数仍在。可做的事：一个 Pass 内复用同一份快照；`armScan`、`syncWithHistory` 在状态未变时不开事务；`transaction` 在 `apply` 未改动时跳过 UPDATE。这些都不改格式。

**停止条件：** R1b 之后，若稳态 body 低于 1 MB（单次 parse+stringify 约 3 ms），且 Turn 中整份读写的耗时低于 Turn 墙钟的 10%、已采样的事件循环单次阻塞低于 100 ms（未采样的 `null` 不算通过），就停下，不做 R1c 的结构改动，也不把高频实体拆行。#3324 的 Turn 行均有采样（1.4–41.5 s），因此 R1b 与 R1c 的顺序不变。若 R1b 后 body 仍超过 4 MB，或 `markThreadViewed` P50 超过 50 ms，再做 R1c 和高频实体拆行。

## `host_application_row` 能否承接

现有同事务行端口（`get`/`put`/`delete`/`expire`/`retire`/`isRetired`）与 body 在同一个 `BEGIN IMMEDIATE` 里提交，单行读写不碰 body，适合承接冷的已结算数据：

- **过期：** 行有 `expires_at`，`expire` 按租户和时间清理，可以承接保留期。
- **退役：** `retire` 写 `host_retired_identity`，标识不可复用，与 intent 退役同表。
- **Switch：** `dumpForSwitch`/`readDump` 已带上 body、tombstone、行和记忆 tombstone，`loadForSwitch` 写入空租户后回读校验。移到行里的数据会随 Switch 迁移。
- **格式拒读：** `host_store_format` 要求 `k4` 与 `k8` 版本完全匹配，旧版本 Host 打开新格式库会在写入前拒绝。

不适合的地方：行端口没有按 intent 或 execution 的索引，只按 `(tenant, namespace, id)` 取，所以 K4 每个 Pass 的「找未结束 intent」仍要靠 body。高频实体（`scanWake`、未结束 intent 的 `phase`）若拆行，需要新的索引或表，这属于 R1c 之后的选项。每个实体只能有一份可写权威，拆行时 body 里不能再留可写副本。

## 落地前要做的检查

格式拒读（旧 Host 打开新库）、导出与导入（含 tombstone 与行）、压缩后 Switch 往返、回滚到上一版本（只能回到不认识新格式前的备份）、重启回读、压缩后已报告 Turn 的回复重放。

## 样本在哪里

本次的样本库保存在项目共享目录 `byok-sdk-3324-samples/`（`recorded.sqlite.gz` 0.4 MB、`level-0`/`100`/`300`/`1000.sqlite.gz` 分别 0.6、2.1、4.7、13.3 MB，解压后 2.4–72.5 MB，另有本次的 `results.json`），#3327 可直接复用。这些文件在本仓库之外，可以用上面的命令加 `LEDGER_HISTORY_SAMPLE_DIR` 重新生成；同一提交上结构和大小相同，线程 id 和时间戳不同。
