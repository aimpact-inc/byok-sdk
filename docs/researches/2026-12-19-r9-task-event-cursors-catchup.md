# Task Event 游标、断点缺口、取消终态与断线持久化补读验证（#3350 · R9）

## 结论与 R9 裁定

**R9 裁定：当前无需重新引入常驻 Postgres `LISTEN`。**

在真实嵌入式 SQLite 持久化存储上，四项验收全部通过（7/7 用例，总耗时 1.34 s，零产品代码与 schema 改动）：

1. **批中与多源 `te2.` 游标续读**：`progress` 批内 `offset`、交错 `await_approval` 与跨越 `STEER_REFUSAL_PAGE = 100` 的 105 条 `steer_refused` 在两次 SQLite 关闭重开后均精确续读，零重复块、零丢失块；跨任务、格式篡改、旧 `te1.` 以及同代数超前 `revision`（触发真实 SQLite `activity_cursor_invalid`）均在产出首条事件前 fail-closed 抛 `TaskEventsUnavailableError(..., 'cursor_unknown')`。
2. **草稿淘汰、代数切换与归档缺口**：条数淘汰（`capacity: 2`）、字节淘汰（`byteCapacity: 520`）、`activity_log_head.generation` 切换与 `taskArchive.archive` 清除均产生**单个** `{ kind: 'error', reason: 'events_truncated' }` 标记，游标精确定位于 `(generation, floor, offset = 0)`；新鲜读取（无 `after` / `from`）跳过已淘汰前缀且不误报；`{ from: 'state' }` 从 `logHead` 起读并忽略已有历史。
3. **取消与终态排序排空**：并发 `cancel` 与迟到 `progress`/`artifact`/`steer_refused` 写入下，所有终态前已提交的日志条目与拒绝记录都在 `{ kind: 'state', state: 'Cancelled' }` 之前按序排空，随后干净结束为 `{ value: undefined, done: true }`；SQLite 触发器 `task_output_closed` 在同事务内关闭输出，后续 `activity.append` 被 `activity_task_settled` 拒绝。`Failed` 与 `Complete` 行为一致。`ByokServer.tasks.events` 与 `TaskHandle.events()` 的 `iterator.return()` 在默认 `5,000 ms` fallback 下立即释放挂起的空闲 `next()`。
4. **丢失 wake / 独立读端持久化补读延迟**：在完全不触发内存 `TaskEventsWake`（`hintCalls = 0`）的独立读端上，补读延迟严格受 `fallbackMs` 有界控制（`fallbackMs = 25 ms` 时 P50 13.88 ms / max 24.76 ms，`fallbackMs = 100 ms` 时 P50 50.33 ms / max 100.11 ms），终态补读同样零丢失；关闭重开冷补读耗时 1.56 ms。

保留现有 `0.44.0` 的设计（[host-upgrade-0.44.0.md](../releases/host-upgrade-0.44.0.md#byok-sdkcloud-dataplane) 已移除 `createPostgresTaskEventsWake` / `createPostgresMailboxWake`，保留 SQL 触发器与有界 `fallbackMs` 重读）：该路径同时兼容 Cloudflare Hyperdrive（不支持 `LISTEN`）与多实例无状态读端，且断线补读本身依赖持久化游标而非内存通知。

**重议 `LISTEN` 的唯一触发条件**（与 [2026-12-19-host-evolution.md](2026-12-19-host-evolution.md) R9 对齐）：仅当出现明确需要**常驻多实例消费者**且实测无法接受 `fallbackMs`（默认 `5,000 ms`，或按场景下调至 `1,000 ms` / `250 ms`）导致的平均 `fallbackMs / 2` 延迟、同时不能通过直连支持 `LISTEN` 的非 Hyperdrive 连接解决时，才重新立项；即便如此，仍必须保留本文验证过的持久化 `te2.` 游标与断线补读作为正确性底线。

## 环境与复现

| 项 | 值 |
| --- | --- |
| 基线提交 | `2f0e420cf`（分支 `test/r9-task-event-cursors-catchup`） |
| 平台与 CPU | `Darwin 25.5.0 arm64`，Apple M3 Max（16 cores） |
| 运行时 | Node `v24.22.1`（内置 `node:sqlite` 可用），Bun `1.4.5` |
| 验证测试 | [r9-task-events-catchup.test.ts](../../packages/server/src/__tests__/r9-task-events-catchup.test.ts) |
| 默认 fallback | `DEFAULT_TASK_EVENTS_WAKE_FALLBACK_MS = 5_000`（[mailbox-wake.ts](../../packages/cloud/src/stores/in-memory/mailbox-wake.ts)） |
| 分位算法 | 升序样本 `sorted[Math.min(n - 1, Math.floor((n - 1) * p))]` |

复现命令：

```bash
bun run --filter @byok-sdk/server build && bun run --filter @byok-sdk/server typecheck
cd packages/server && bunx vitest run src/__tests__/r9-task-events-catchup.test.ts
```

## 覆盖范围与断言结果

| 验收维度 | 测试用例 | 耗时 | 关键观察 |
| --- | --- | ---: | --- |
| 1a. 批中多源 `te2.` 续读 + 重启 | `resumes mid-batch progress offsets with interleaved await_approval and paginated steer_refused across SQLite restart` | 50 ms | 在 rev 1 `offset = 2`（`c2` 后）中断，插入未决 `appr-1` 与 105 条 `steer_refused`（跨越 `STEER_REFUSAL_PAGE = 100`）；经两次 SQLite 关闭重开后，分别从 `c2`、`steer-100`、`c6` 续读均精确收敛；验证 `steer-050` 游标保留 `offset = 2` 与 `approval` 修订；终态后从 `c6` 续读仅产出 `c7, c8, Complete`。 |
| 1b. 非法/跨任务/篡改游标 | `fails closed with cursor_unknown on cross-task, tampered, and ahead-of-log SQLite cursors` | 42 ms | 12 类非法游标（跨任务 `task-a` 游标、`te1.`、损坏 base64、字段缺失、`generation: null` 配非零 `offset`、负数/小数 `offset`、空 `generation`、未知状态、同代数超前 `revision = 99`）均抛 `cursor_unknown`。 |
| 2a. 条数/字节淘汰缺口 | `emits one events_truncated marker at floor on capacity/byteCapacity eviction, vs clean fresh and from:state reads` | 63 ms | `capacity = 2` 淘汰 rev 1..2（`floor = 2`, `dropped = 2`）后，批内游标、批尾游标与建日志前的 `Running` 游标各产出 1 条定位于 `(gen, 2, 0)` 的 `events_truncated`；从标记游标继续不再重复报错；新鲜读取跳过前缀无误报；`{ from: 'state' }` 定位于 `(gen, 4, 0)` 仅接收新写 rev 5。`byteCapacity = 520` 字节淘汰表现一致。 |
| 2b. 代数切换与归档清除 | `handles generation-change and archive removal gaps with a single events_truncated marker at floor` | 23 ms | 离线修改 `activity_log_head.generation`（保持 `floor = 1`）后，旧代数游标产出 1 条定位于 `(newGen, 1, 0)` 的 `events_truncated` 并继续读出保留项；`taskArchive.archive` 后旧游标产出 1 条 `events_truncated` 后紧跟 `Complete` 并正常结束。 |
| 3a. 取消与终态排序排空 | `drains all pre-terminal progress, artifact, and steer_refused before Cancelled, Failed, and Complete, and closes cleanly` | 14 ms | 并发 `Promise.allSettled` 竞速取消与迟到 `progress`/`artifact`/`steer_refused` 后，所有已落库日志与拒绝记录均排在 `Cancelled` 之前；取消后再次 `activity.append` 被触发器拒绝为 `activity_task_settled`。`Failed`、`Complete` 同样排空后以 `{ done: true }` 结束。 |
| 3b. 空闲挂起 `return()` | `releases idle pending next() immediately on iterator.return() for ByokServer.tasks.events and TaskHandle.events() on SQLite` | 69 ms | 完整 `createByokServer` + SQLite 实例上，默认 `fallbackMs = 5_000`；`byok.tasks.events` 与 `handle.events()` 在挂起 `next()` 时调用 `return()`，两者均在远低于 `500 ms` 内结算为 `{ value: undefined, done: true }`。 |
| 4. 单写者互斥与无 wake 补读 | `verifies SQLite single-writer exclusivity and measures wake-less persistent catch-up latency without LISTEN` | 1,075 ms | 第二个读写句柄触发 `SqliteOwnershipError`（`PRAGMA locking_mode = EXCLUSIVE`）；对比同进程触发器提示基线与 `hintCalls = 0` 的隔离读端（`25 ms` / `100 ms`）及断线重开冷补读。 |

## 持久化补读延迟实测

下表来自最后一次冻结运行的 stdout JSON（测试单测总时长 `1,336 ms`，Vitest 全程 `1.69 s`）：

| 模式 | `fallbackMs` | `hintCalls` | 样本数 | Min | P50 | P95 | Max | 终态补读延迟 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 同进程 SQLite temp trigger 提示（基线） | 5,000 | 触发器正常投递 | 10 | 0.57 ms | 1.07 ms | 4.05 ms | 4.84 ms | — |
| 隔离无提示读端（相位错峰 0–22 ms） | 25 | 0 | 12 | 3.20 ms | 13.88 ms | 22.92 ms | 24.76 ms | 29.25 ms |
| 隔离无提示读端（相位错峰 0–90 ms） | 100 | 0 | 5 | 9.74 ms | 50.33 ms | 75.70 ms | 100.11 ms | 107.23 ms |
| 断线关闭后重开 SQLite 冷补读 | — | — | 1 | — | — | — | — | 1.56 ms（含重开建连与追读 2 条） |

### 对生产默认 `fallbackMs` 的外推

生产默认 `DEFAULT_TASK_EVENTS_WAKE_FALLBACK_MS = 5_000`；Topology H 的 workerd 探针（[h-worker/index.ts](../../packages/cloud-dataplane/src/__tests__/fixtures/h-worker/index.ts)）在无跨 isolate 唤醒下采用 `fallbackMs = 1_000`。由上表实测可见：

- 随机到达写入在无提示读端上呈 `[0, fallbackMs]` 近似均匀分布，`P50 ≈ fallbackMs / 2`（实测 `13.88 / 25 = 55.5%`、`50.33 / 100 = 50.3%`）。
- 终态检测上界为 `fallbackMs + 单次数据库读 RTT`（实测 `29.25 ms` 对 `25 ms`、`107.23 ms` 对 `100 ms`，开销约 `4–7 ms`）。
- 按同一模型外推：默认 `fallbackMs = 5_000` 时，跨实例无 `LISTEN` 期望补读延迟约为 `2,500 ms`、最坏约 `5,000 ms + DB RTT`；若业务仅要求秒级交互，配置 `fallbackMs = 1_000` 即可把期望值压到 `~500 ms`，无需常驻 `LISTEN` 长连接。

## 建模边界与已知语义细节

- **SQLite 单写者锁**：[openSqliteDatabase](../../packages/server/src/sqlite-support.ts) 启用 `PRAGMA locking_mode = EXCLUSIVE` 与 `DEFAULT_BUSY_TIMEOUT_MS = 5_000`，禁止两个读写进程同时打开同一 SQLite 文件。因此测试中用 `openSqliteDatabase(db.path, { timeout: 50 })` 验证了 `SqliteOwnershipError`，并用绑定同一持久化 SQLite 存储、但不共享内存 `TaskEventsWake` 的隔离读端（`hintCalls = 0`）来忠实建模「共享持久库、无内存/LISTEN 提示」的跨实例与 Hyperdrive 路径。
- **错代数且超前 `revision` 的判别顺序**：[SqliteActivityStore.read](../../packages/server/src/stores/sqlite/activity.ts) 先检查 `after.generation !== head.generation || after.revision < head.floor`（抛 `activity_history_gap`），再检查 `after.revision > head.revision`（抛 `activity_cursor_invalid`）。因此同代数超前游标 fail-closed 为 `cursor_unknown`，而错代数游标按缺口语义产生单条 `events_truncated` 并重置到新代数 `floor`。
- **终态窗口后的 `steer_refused`**：如 [task-events.ts](../../packages/server/src/task-events.ts) 第 145–148 行约定，终态窗口只重读一次 `readSteerRefusals` 与 `readActivity`；若在终态读窗完成**之后**仍有新的拒绝落库，事件流已关闭，调用方通过 `tasks.readSteerRefusal` / `tasks.listSteerRefusals` 读取。
- **单机微基准说明**：本文延迟数字仅反映本机 Apple M3 Max + SQLite WAL，不含真实 Postgres / Hyperdrive 网络 RTT 与多租户并发争用。
