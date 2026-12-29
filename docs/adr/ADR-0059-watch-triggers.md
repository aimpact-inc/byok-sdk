---
schemaVersion: archcontext.adr/v1
title: 监察触发：数值型 watch 只在用户 Cloudflare 的 Worker 里检查，Host 出站读收件箱，命中 Turn 可回复、提问与 open_thread
decidedAt: 2026-12-04
appliesTo:
  - capability.sdk.sdk-root
  - module.sdk.watch-worker
---

# ADR-059：监察触发（watch）

> **来源与追踪**：[#2710](https://github.com/Ancienttwo/byok-sdk/issues/2710)，总 issue [#2707](https://github.com/Ancienttwo/byok-sdk/issues/2707) 阶段 5。
> **修订 2026-12-25（[#3525](https://github.com/aimpact-inc/byok-sdk/issues/3525)，执行 [ADR-0094](ADR-0094-align-with-rust.md) 第 1 节第 6 条与第 2 节）**：盯盘已从 `@byok-sdk/bot-collaboration` 与 `@byok-sdk/protocol` 完全抽出，改为产品按需组装的可插拔插件（合约在 `@byok-sdk/watch-worker/contract`，Host 侧规则、独立 `watch.sqlite` 存储与崩溃安全命中确认桥在 `@byok-sdk/watch-worker/host`）。D1、D3、D6、D7、D9、D12、D13 同步生效为插件形态：不再建立常驻 `watch` 线程，命中经通用 `BotCollaboration.input(..., { threadId: mainThreadId(botId), authority: 'bot' })` 送入 Bot 主线程 `main`，由主线程决定是否回复、`ask_user` 或 `open_thread`。
> **承接**：[ADR-057](./ADR-0057-bot-threads.md)（线程、`threadStatus`、D8 的 routine 时间点模型不变）；[ADR-058](./ADR-0058-external-effect-tools.md)（#2709，外部操作工具）定 Cloudflare 接入与凭据边界（预装 `cf` CLI，默认经 `cf auth login --no-browser` 的 device-code 流程登录、无用户 API token，`Settings › Connectors › Cloudflare` 显示 `cf auth whoami`；数据源 API 密钥与 Worker admin key 经 custody 进程通过 `cf` 写成 Worker secret，不进 Host 内存与模型；写操作默认 `ask` 走现有确认卡；K8 connector 为 `start` + `settleCard` 两段）。本 ADR 引用它，不重复。
> **修订 2026-12-07（[#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856)）**：依据 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856)（R2c 及 Owner 2026-12-07 决定）支持命中 Turn 执行 `open_thread`，并将 Cloudflare 登录与写操作权限对齐 [ADR-058](./ADR-0058-external-effect-tools.md) 的 `cf` CLI 与单层权限模型；不设本地轮询。
> **修订 2026-12-11（[#3021](https://github.com/aimpact-inc/byok-sdk/issues/3021)）**：澄清 D9 中「连接状态不是 `connected` 时不提供」仅约束 K8 的 `watch_*` 分支与依赖 Cloudflare 的 Host 分支；Host 自有的非 watch 分支（如桌面端的 `create_bot`）不受 watch 连接状态约束，可按 Host 规则在线程 Turn 持续提供。
> **修订**（2026-12-29，[ADR-0094](ADR-0094-align-with-rust.md) 第 1 节第 7 条）：D7，命中以 `outside` 权限进入主线程，可以回复和提问，不能自己开线程；Bot 用工具 `list_watches` 查看自己的盯盘。

## 1. 背景

- **routine 是时间点。** 一次 occurrence 由 `(routineId, version, t)` 标识，`t` 是 Host 在设备上用 `nextRoutineOccurrence` 算出的时刻；K4、daemon 和嵌入式服务器不解释周期日程（`docs/spec.md:990-1000`）。K4 只按 Host 给的时刻记 occurrence（`packages/server/src/execution-core/routines.ts:192`），K8 的 routine Turn 由 occurrence hook 写入（`packages/bot-collaboration/src/routines.ts:193`）。监察的命中不是事先算得出的时刻，是在别处检查后才知道的事实。
- **桌面没有能用的入站口。** `listenLoopback` 只监听 `127.0.0.1`，要求精确的 `Host` 头，并写明「不是认证」（`docs/spec.md:36-58`）。
- **Bot 的 Turn 都在设备上执行。** 桌面 Host 和 AiphaBee 的 Local Agent 都是 Topology L。AiphaBee 的 `byok-host` 是设备侧库，云端的 `BotConversationDO` 只保存投影，回复由绑定设备上的 Local Agent 产出。SDK 有 Topology H（`docs/hosted-host-contract.md`），但 v1 不在 H 上跑 K8 的监察。
- **外部自由文本驱动 Bot 已被关掉。** AiphaBee 的外部助手提问于 2026-10-28 关闭，原因是外部正文能让在主人电脑上执行命令的 runtime 动手（`aiphabee/docs/spec.md:1352`）。SDK 也不接收外部自由文本事件，IM 由 Host 的适配器接入（`docs/host-im-adapter.md:4`）。
- **已有上限。** 每个 Bot 最多 8 个未完成的 routine（`routines.ts:97`）。SDK 没有按小时的运行次数上限。
- **Cloudflare 免费档（按 2026-12-04 的官方文档，未实测）。**
  - Workers：每天 10 万次请求，00:00 UTC 重置，超出后返回错误 1027；每次调用 10 ms CPU；每次调用 50 个外部子请求、1,000 个 Cloudflare 内部子请求；每个账号 5 个 Cron Trigger。
  - Durable Objects：免费档只有 SQLite 后端；每天 10 万次请求（含 alarm 调用；WebSocket 入站消息按 20:1 计，出站不计），500 万行读，10 万行写，共 5 GB 存储；超出任何一项，该类操作报错，直到 00:00 UTC 重置。DO 文档对免费档每次调用的 CPU 上限前后不一致，本 ADR 按 10 ms 设计。
  - 来源：[Workers limits](https://developers.cloudflare.com/workers/platform/limits/)（2026-11-25 更新）、[Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)、[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)（2026-11-13 更新）。

## 2. 决定

**D1. 监察是插件独有的记录 `Watch` 与 `WatchHit`（存在插件的 `watch.sqlite`），不进 K4 也不进 `bot-collaboration` 核心。**

- `Watch`（`watch_settings`）：`id`、`botId`、`version`、`config`（D3）、`state`（`active` | `paused` | `removed`）、`createdAt`。每个版本的 `config` 写入后不再改；改配置就是新版本。
- `WatchCheck`（`watch_checks`）与 `WatchPendingWrite`（`watch_pending_writes`）：`watch_checks` 存拉取源 `/v1/dry-run` 预览与检查状态；`watch_pending_writes` 在调用 custody 写 Worker 之前持久化待确认的配置变更，回执丢失时保持待定，直到通过权威 `/v1/status` 对账落盘或清除。
- `WatchHit`（`watch_hits`）：`watchId`、`version`、`seq`、`checkedAt`、`asOf`、`value`、`previous?`，以及冻结的 `turn_key`、`turn_request`、`turn_id`、`turn_attempt_started`、`turn_committed`、`turn_committed_seq` 与 `acked_at`。主键是 `(bindingId, generation, seq)`：`seq` 是 Worker 收件箱的单调序号（D6），`generation` 是这个绑定的 DO 代数（D5）。
- **配置的权威是插件的 `watch.sqlite`。** Worker 里的配置是按 `(watchId, version)` 部署的副本，随时可以由 Host 重写（D5 的模板升级就靠这一点）。Worker 只拥有检查过程中的运行状态：上次值、连续命中计数、冷却截止时间、下次检查时间。`bot-collaboration` 核心与通用 Bot 表不存任何 watch 行。
- **不进 K4。** K4 的 occurrence 来自 Host 算好的时刻。监察的检查日程在 Worker 里，如果 K4 也存一份日历，就有两处决定「何时检查」。所以 ADR-057 D8 和 `(routineId, version, t)` 模型不变，K4 不改。
- **主线程送达（#3525）。** 不再为 Watch 建常驻 `watch` 线程，`Thread.origin` 与 `Turn.source` 不含 `'watch'`。命中送到 Bot 的 `main` 线程（D7）。
- **上限。** 每个 Bot 最多 `BOT_WATCH_MAX = 8` 个未移除的 Watch，由插件规则校验，和 routine 的 8 个分开计：routine 每次都花模型 token，Watch 花的是用户的 Cloudflare 额度，两者约束的资源不同。

**D2. v1 只有数值型 watch。**

- 配置里没有 `kind` 字段，也不为 `event` 预留值。数据源返回一个有限的 JSON 数字；不是数字就算一次检查错误，不算命中。
- 条件只有这几种：
  - `lt`、`lte`、`gt`、`gte`：`{ op, value }`，按边沿触发。进入条件时命中一次；之后条件连续 `sustain` 次不成立才重新布防。
  - `crosses`：`{ op, value, direction: 'up' | 'down' }`，要先观察到在另一侧，再越过才算。所以创建时已经在下方的价格不会触发「跌穿」。
  - `changes`：`{ op, minDelta }`，`minDelta > 0`，和上一次检查的值比。
  - `pctMove`：`{ op, pct, window: 'check' | 'day' }`，`pct > 0`。`check` 和上一次检查比；`day` 和本交易日第一次检查的值比，基准存在 Watch 的同一行里，不多写行。
- 没有 `matches`，没有任何文本条件。
- **为什么不做自由文本事件。**
  - 自由文本推送（邮件、帖子、网页正文）会重开外部文本驱动本机 runtime 的提示词注入面。
  - Slack、GitHub 这类已连接系统的推送，Host 的 IM 适配器是唯一入口（`docs/host-im-adapter.md`）。
  - 数值型供应商推送由后续 [#2721](https://github.com/Ancienttwo/byok-sdk/issues/2721)（[ADR-063](./ADR-0063-watch-source-channel-decoupling.md)）承接。

**D3. 配置。**

```json
{
  "title": "騰訊控股 (0700.HK) 跌穿 380",
  "source": { "id": "hk-quote", "params": { "symbol": "00700" } },
  "condition": { "op": "crosses", "value": 380, "direction": "down" },
  "every": "5m",
  "window": "source",
  "sustain": 2,
  "cooldown": "2h"
}
```

- `title`：≤ 80 个码位，就是常驻线程的标题。
- `source.id` 取自数据源目录（D4）；`params` 按该源在目录里声明的封闭 schema 校验。
- `every`：`1m` 到 `1d` 之间，不得低于该源的 `cadence`。日频源只接受 `"release"`，表示每个交易日在发布时刻之后检查一次。
- `window`：`"source"` 表示用该源的交易日历和时段；也可以是 `{ "from": "HH:MM", "to": "HH:MM" }`，但必须落在该源的时段里。时区、交易日和假日只从目录取，配置里没有。
- `sustain`：1–10，连续这么多次检查满足条件才算命中。
- `cooldown`：`15m` 到 `7d`，命中之后多久内不再命中。
- **唯一的校验函数。** `@byok-sdk/watch-worker/contract`（零 Node 内置、零 Zod、零 `bot-collaboration`）导出纯函数 `checkWatchConfig(config, catalog)`。三个地方调用同一个函数：插件建/审确认卡时、Worker 接收配置写入时、确认卡结算执行时。确认卡的 draft schema 也由同一个模块从目录生成（D9）。

**D4. 频率跟着数据源走。**

- **数据源目录。** 每个源在目录里声明这些字段：
  - `id`、`label`、`unit`、`params`（封闭 schema）；
  - `cadence`：源的更新间隔，`every` 的下限；
  - `calendar`：时区、交易日、时段、假日表，假日表覆盖本年和下一年；
  - `release`：日频源的发布时刻；
  - `secrets`：需要的数据密钥名；
  - `maxBytes`：响应上限，默认 64 KiB。
- 目录的数据部分（类型和校验）在 `@byok-sdk/watch-worker/contract`，取数代码在 Worker 主入口（D5），Host 侧插件规则、存储与收件箱确认桥在 `@byok-sdk/watch-worker/host`。
- **Worker 只在需要时检查。**
  - 时段外、非交易日、假日都不检查。
  - 日频源每个交易日只查一次，在 `release` 之后。
  - 不比源更新得更快。
- **不用 cron，用 DO alarm。** Durable Object 把 alarm 定在所有活动 Watch 里最早的下一次检查时刻，到点只跑到期的那些，再定下一个；没有到期的就什么都不跑。空闲时没有调用，也不占账号 5 个 Cron Trigger 的名额。
- **假日表过期。** 目录的假日表过期（过了最后一个列出的年份）时，用该日历的 Watch 停止检查，Worker 状态报 `calendar_expired`，界面显示原因。模板升级（D5）带来新表后恢复。不猜假日。

**D5. Worker 模板与换代。**

- **包 `@byok-sdk/watch-worker`。** 导出 `createWatchWorker({ sources })`，产出 Worker 入口和 `WatchHub` Durable Object 类（SQLite 后端）。SDK 自带参考源 `json-number`：HTTPS GET 一个 JSON，按 JSON Pointer 取一个数字，可以按名字带一个密钥头，`cadence` 由目录声明，不能由配置改。行情等真实数据源由下游在构建自己的模板时加入。
- **每个 Host 绑定一个 Worker，一个 `WatchHub` 实例。** 连接时经 `cf` CLI 部署，脚本名带绑定 id。Host 打包的模板字节有固定的 SHA-256 `templateDigest`，Worker 的 `/v1/status` 报告自己的 digest。
- **只有一个模板版本在用。** digest 不一致时，Host 的连接状态是 `upgrade_needed`：Watch 改动和试跑被拒，界面显示升级卡。这时 Host 只调用 `/v1/status`、`/v1/inbox` 和 `/v1/inbox/ack`。
- **收件箱协议是固定的线上合约 `watch-inbox.v1`。** 这三个接口，加上交接用的两个 admin 接口 `POST /v1/generation/seal` 和 `POST /v1/generation/resume`，请求和响应形状不随模板变；`/v1/status` 报告 `inboxProtocol: 1`，Host 按同一个 schema 校验。升级时，新 Host 和 custody 进程能封存并读空旧 Worker。
- **升级不迁移 DO 状态，切代前先封存并读空旧代。** 升级走 `ask` 确认卡。旧 DO 是唯一会写命中的地方，切代必须等它停产、在途检查写完、最后一页提交并 ack：
  1. **封存旧代。** custody 进程用 admin key 调 `POST /v1/generation/seal { generation }`。封存后旧 `WatchHub` 删掉 alarm，不再开始任何检查，不再写命中；已经在取数的那次 alarm 照常算完并写入命中，封存的响应等它结束才返回，响应里的 `latestSeq` 是旧代最终序号。封存可重复调用。
  2. **最后一次读空。** Host 按 `watch-inbox.v1` 读到空页，每页先在 K8 里提交、再 ack（D6）。在途检查写的那条命中在这一步送达。
  3. **切代。** 再封存一次，响应 `{ generation, sealed, latestSeq, pending }`。只有旧代 `sealed` 且 `pending` 为 0 时才经 `cf` 部署新脚本；否则以 `generation_not_drained` 拒绝，Host 回到第 2 步。新 DO 实例按新的 `generation` 命名，`generation` 作为脚本普通变量写入。部署成功后，Host 才在绑定记录里把 `generation` 改为新值。
  4. **恢复设定。** custody 进程从账本重写所有未移除 Watch 的当前版本，Host 为新代起一个收件箱读者，游标从 0 开始。
  - **旧代清理。** 切代后 Worker 只把请求路由到新代，旧 `WatchHub` 若再被自己的 alarm 唤起则不检查、删 alarm、关门铃；只有已封存且收件箱为空时才删自己的 Watch 行，否则保留未 ack 命中。
  - **部署失败与重试。** 第 3 步上传失败时，Worker 仍是已封存、已读空的旧代：可重试第 3 步，或调 `POST /v1/generation/resume { generation }` 解封续跑。上传已生效而回执丢失时，解封旧代以 `generation_mismatch` 拒绝，重试第 3 步可再次部署并取回回执。
  - 新 DO 的 `seq` 从 1 重新计，但命中身份含 `generation`，不会与旧命中撞键。`/v1/inbox` 每条命中都带 `generation`，不等于绑定记录当前值的整页拒绝。断开后重连也算新的 `generation`。
  - 丢掉的只有连续计数、冷却和日内基准这类运行状态；配置权威在 Host，不需要 DO 迁移器。
- **存储：** DO 的 SQLite 有三张表：`watches`（每个 Watch 一行，含配置和运行状态）、`inbox`（未 ack 的命中）、`meta`（服务的 `generation`、是否已封存、当日计数、`seq` 发号器）。不用 KV。
- **每次检查的开销：** 一个外部子请求和一次行写（Watch 行）；命中再多一次行写（收件箱）。每次 alarm 调用最多跑 `WATCH_CHECKS_PER_ALARM = 40` 个检查，留在 50 个外部子请求以内；剩下的把 alarm 定到下一刻立即接着跑。同一次调用里不重试，失败记在 Watch 行里，下一个周期再查。响应超过 `maxBytes` 即中止读取并记为错误。

**D6. 送达：Host 出站读 Worker 收件箱，不设 webhook。**

> 见文首 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856) 修订说明：Cloudflare 登录、Worker 部署与 secret 写入/删除统一经厂商 `cf` CLI custody（`@byok-sdk/watch-worker/custody`）执行，取代直连 Cloudflare REST API Token 路径。

- **接口（v1）。** 都在 Host 自己绑定的 Worker 上：
  - `GET /v1/inbox?after=<seq>`：一页最多 64 条命中，按 `seq` 升序。
  - `POST /v1/inbox/ack { through }`：删掉 `seq ≤ through` 的命中。
  - `GET /v1/status`：返回 `templateDigest`、每个 Watch 的运行状态、当日检查和写入计数。
  - `POST /v1/dry-run { config }`：按配置取一次数、算一次条件，不存任何东西（D9）。
  - `GET /v1/doorbell`：升级为 WebSocket。DO 用 hibernation API 接受连接，有新命中时只发 `{ latestSeq }`，不带命中内容。
- **只有一条数据路径。** WebSocket 只是门铃。命中只经 `/v1/inbox` 读取。Host 在连接建立时读一次，每次门铃响再读一次，直到读空。断线时以 1 秒到 5 分钟的指数退避重连。
- **先落插件库并提交 Turn，再按连续水位 ack（崩溃安全命中确认协议，#3525）。** `createWatchHitController` 在一次 `watch.sqlite` 事务里写入未见命中、推进 `watch_cursors` 并冻结确定性 `(turn_key, turn_request)`（`turn_committed = 0`；若该 Watch 存在未决的 `watch_pending_writes` 则先暂存为 `awaiting_write` 且 `turn_committed = 0`，待 `/v1/status` 对账后再分类）；接着对可投递的组先标记 `turn_attempt_started = 1`，调用通用 Host 入口 `BotCollaboration.input(turn_key, turn_request, { threadId: mainThreadId(botId), authority: 'bot', coalesce: false })`（绕过输入合并、按 `(botId, turn_key)` 幂等）并将返回的 `turn_id`、单调 `turn_committed_seq` 与 `turn_committed = 1` 写回 `watch.sqlite`；`WatchInboxReader` 只向 Worker 发送 `POST /v1/inbox/ack { through }` 到最高连续已提交或终态弃置的序号 `ackThrough`，暂缓的命中保持在 Worker 未 ack 而不阻塞同页其它 Watch，待前一个命中 Turn 结案或挂起写入对账完成后再经 `ackThrough()` 补发 ack。若在本地写盘与 Worker ack 之间崩溃，重启时先排空 `turn_committed = 0` 的挂起命中再重读收件箱，确保每组命中严格产生 1 个 Turn（绝不丢、绝不重）。
- **离线补送。** 设备关机或睡眠时，Worker 照常检查，命中留在收件箱。每个 Watch 最多 `WATCH_INBOX_PER_WATCH = 16` 条未 ack 命中。到上限时该 Watch 暂停检查，状态报 `inbox_full`，ack 之后自动恢复。
- **凭据（遵循 ADR-058 D5）。**
  - Cloudflare 账号登录由预装的 `cf` CLI 管理（按 ADR-058 D5 的原生 CLI 登录原则，默认运行 `cf auth login --no-browser`，应用内显示链接、一次性码和二维码，用户在手机或另一台电脑上批准；桌面、无界面和云端 Host 走同一条路径，本机浏览器批准只是有条件时的便利选项；仅无人值守 CI 使用 `CLOUDFLARE_API_TOKEN`），用户不创建任何 Cloudflare API token。`cf` 自己保存凭据，模型永远看不到。
  - Host 持有的唯一 Worker 凭据是每个绑定一把的 `inbox key`（256 位随机数），只能调用上面五个接口（读、ack、状态、试跑、门铃），改不了配置，也碰不到数据源密钥。Host 生成并保存它，仅把其 SHA-256 哈希经 `cf` 写成 Worker secret。
  - 写配置与暂停/恢复/移除（`PUT /v1/watches/:id` 等）以及封存/解封代（`/v1/generation/seal`、`/v1/generation/resume`）使用 `admin key`。`admin key` 和数据源 API 密钥保存在 OS 凭据库中，由 custody 进程经 `cf` 写成 Worker secret，值不进 Host 内存，也不进模型上下文。
  - 轮换 `inbox key` 时，Host 生成新 key 并把新哈希经 `cf` 写入 Worker secret，旧 key 立即失效，Host 用新 key 重连；断开后 Host 删除 `inbox key` 并停止读取。
- **不用 webhook。** 命中变成的 Turn 在设备的 daemon 上执行，设备不在线时云端没有执行消费者；桌面 Host 的 loopback 也不是认证入口。AiphaBee 的 Local Agent 与桌面 Host 一样出站读收件箱。
- **Topology H。** v1 不支持在 Topology H 上运行 K8 监察，H 的 Host 连接时以 `watch_topology_unsupported` 拒绝。将来在 H 上支持时复用同一套收件箱接口。

**D7. 命中 Turn：送入主线程 `main`（`authority: 'bot'`），由主线程决定回复、提问或 `open_thread`（#3525 修订）。**

- **合并。** 一次读到的同一个 Watch 的所有新命中在插件 `watch.sqlite` 中合并为一组，冻结单一 `turn_key` 与 `turn_request` 送入主线程。
- **Turn 的形状（通用核心接口，零 watch 专用分支）。**
  - 插件经 `BotCollaboration.input(turn_key, turn_request, { threadId: mainThreadId(botId), authority: 'bot', coalesce: false })` 发起一个独立的 `authority: 'bot'` 主线程 Turn（`coalesce: false` 确保不与并发输入合并，立即返回持久 `turnId`）；`bot-collaboration` 核心不识别 `'watch'` 来源。
  - `request` 由插件渲染（`@byok-sdk/watch-worker/host` 的 `watchRequest`），内容只来自 owner 确认过的配置（标题、条件）、目录（源名称、单位）和数字（命中值、上次值、`checkedAt`、`asOf`），不含外部自由文本。
  - 每条命中都带数据时间，「数据截至 …」由插件写进 `request`。
- **权限与动作边界。**
  - 命中 Turn 在 `main` 线程以 `authority: 'bot'` 运行：无团队管理动作，可回复、向 owner 提问（`ask_user`）或调用 `open_thread` 展开独立分析线程；开出的线程继承 `authority: 'bot'` 并计入预算。
  - **保护的不变量**：外部数据不能在未经 owner 确认的情况下直接驱动外部写操作或团队管理动作。命中 Turn 及其开出的线程均为 `authority: 'bot'`（不具管理权限），线程内的所有外部写操作（浏览器、桌面、Cloudflare、MCP 写工具）均按 [ADR-058](./ADR-0058-external-effect-tools.md) D1 触发 `ask` 确认卡，由 owner 批准后才执行。
  - **下游如何在此限制内完成同样的事**：命中送入 `main` 后，简单提醒直接回复，需要多步调查或报告时在 `main` 调用 `open_thread` 开展分析；若结论需要外部修改，由确认卡或 `ask_user` 请 owner 确认。
- **优先级。** `isAutonomous` 包含 `turn.source === 'user' && turn.authority === 'bot'`，因此命中 Turn 仍排在 owner 输入（`authority: 'owner'`）之后，不抢占主人对话。
- **过期版本、暂停、已移除与暂缓命中的投递前复核。** 命中的 `version` 不是当前版本，或者 Watch 已暂停/已移除/所属 Bot 停用时：插件照常记 `watch_hits`（记录弃置原因）并推进游标后 ack，不发起 Turn。因前一个命中 Turn 仍未结案（按本地单调 `turn_committed_seq` 追踪最新命中 Turn）而暂缓的命中，在首次尝试提交 Host 之前（`turn_attempt_started = 0`）按当前 `watch_settings` 与 Bot 状态复核，若已暂停、移除、版本过期或 Bot 停用则直接弃置并推进连续 ack；一旦已进入首次 Host 提交（`turn_attempt_started = 1`），崩溃恢复保留幂等重放以对账已创建的 Turn。
- **状态展示。** 监察运行健康、上次检查与下次检查时间由插件 `WatchService.view()` 在 `Settings › Connectors › Cloudflare` 展示，不进入 `bot-collaboration` 核心 `threadStatus`。

**D8. 上限，不另设按小时运行上限。**

- 每个 Bot 8 个 Watch（D1）、冷却至少 15 分钟（D3）、每个 Watch 最多排着一个命中 Turn（D7）、收件箱每个 Watch 最多 16 条（D6）。
- 这四条已给命中 Turn 定了上界（每个 Bot 每小时最多 8 × 4 = 32 个命中 Turn），且排在 owner 输入与 `main` 之后，因此不再新增一套按小时限流计数机制。超出时命中留在 Worker 收件箱，由 `inbox_full` 暂停检查，不丢弃。

**D9. 建监察与写操作确认：通过插件确认卡（默认 `ask`）。**

- **提示、上下文与预检均由插件经通用钩子组合注入，不进 `bot-collaboration` 核心类型。**
  - 插件通过通用 `contextSections(botId)` 仅向已开启开关的 Bot 注入 `ContextPack.watches`，通过通用 `extraInstruction(botId)` 仅向已开启开关的 Bot 追加 `watchPromptGuidance(connection)`，并通过 `confirmableForBot(botId, base)` 按 Bot 注册 `watch_create`、`watch_update`、`watch_pause`、`watch_resume`、`watch_remove`（draft schema 由 `@byok-sdk/watch-worker/contract` 生成）以及 `cloudflare_put_secret`；连接未经 `/v1/status` 校验为 `connected` 或 Bot 未开启开关时不提供 watch / Cloudflare 分支，而 Host 自有的非 watch 分支（如 `create_bot`，[#3021](https://github.com/aimpact-inc/byok-sdk/issues/3021)）不受约束。
  - 提案校验通过通用 `validateDraft(action, draft, botId, openCards)` 委托给插件的 `validateWatchProposal`，结合实时未结确认卡与待预检卡（`openCards`）同步检查连接状态、Bot 开关、目录、`checkWatchConfig`、密钥状态、每 Bot 8 条上限与推送扇出上限；未通过直接拒绝，不建卡。拉取源的 `watch_create` / `watch_update` 通过通用 `needsPrepare` / `prepareCard` 经 `PendingCard` 在已校验兼容的 Worker 上异步试跑 `/v1/dry-run` 并落盘 `watch_checks`，失败以 `watch_dry_run_failed:<code>` 拒绝。
- **批准之后。** 确认卡获批后，插件 connector 先校验 Worker 模板与代数兼容（未通过以 `watch_upgrade_needed` / `watch_unreachable` 失败关闭），将预期变更写入 `watch_pending_writes`，再经两段契约（ADR-058 D2）调用 custody 进程用 `admin key` 写入 Worker 配置，确认后在插件 `watch.sqlite` 中原子提交新版本并清除待定记录（若回执丢失则保留 `watch_pending_writes` 待 `/v1/status` 对账，期间该 Watch 命中暂存为 `awaiting_write` 且不 ack）。不创建常驻 `watch` 线程；后续命中直接送入 Bot `main` 线程（D7）。
- **owner 直接操作。** `Settings › Connectors › Cloudflare` 中的「事件与监察」列表可直接暂停、恢复、移除 Watch，按钮先写 Worker 再写 `watch.sqlite`，owner 点击即确认。
- **没连 Cloudflare 时。** 插件引导用户在设置里完成登录（`cf auth login --no-browser` 的 device-code 流程，通过 `cf auth whoami` 确认，不要求用户创建或粘贴 API token）；用户不连接 Cloudflare 时提议使用普通定时 routine，并说明每次运行会消耗模型 token。未装配 watch 插件的 Host 零 watch 依赖，构建与测试均不引入 `@byok-sdk/watch-worker`。

**D10. 用量声明。**

- **显示位置。** Cloudflare 连接引导页、每张 `watch_create` 和 `watch_update` 确认卡、以及 `Settings › Connectors › Cloudflare` 标题下，均展示同一段由 Host 按用户语言渲染的声明：
  - 用量按 Cloudflare 当前公布的免费档估算，未经实测，Cloudflare 可能调整；
  - 真正约束是每次调用 10 ms CPU、每次 50 个外部子请求，以及 Durable Object 每天 10 万行写入和 10 万次请求；
  - 超出免费额度后 Cloudflare 停止服务，监察停至次日 00:00 UTC 重置，已在收件箱里的命中不丢；
  - 是否订阅 Cloudflare 付费版由用户自行决定，也可通过降低频率或减少监察控制用量。
- **Bot 不主动推荐付费订阅。** 用户问起时如实说明可选项。
- **估算方法。** 纯函数 `projectWatchUsage(configs, catalog)` 根据配置和日历计算预计每日检查次数与行写入；超出任一免费额度 80% 时确认卡给出警告。`/v1/status` 报告当天实际计数。

**D11. 不保留本地轮询。**

- 监察只在用户自己的 Cloudflare Worker 上运行。SDK 不包含在本地设备上定时检查监察条件的代码路径，界面也不提供「运行位置：本机」选项。
- **保护的不变量**：监察的检查调度、条件状态机和执行位置只有一个权威（用户 Worker 里的 `WatchHub`），不维护本地与云端两套轮询状态，保证设备关机或睡眠期间检查连续不断。
- **下游如何在此限制内完成同样的事**：引导用户通过应用预装的 `cf` CLI 以 device-code 流程完成 `cf auth login --no-browser` 即可零 token 配置连接 Cloudflare 免费档；确实不使用 Cloudflare 且只要求设备在线时检查的场景，使用普通定时 routine。

**D12. 版本、spec 与发布。**

- `docs/spec.md` 明确区分：K4、daemon 和嵌入式服务器不解释周期日程；`@byok-sdk/watch-worker` 在用户 Worker 中按本 ADR 规则解释监察日历。
- `@byok-sdk/watch-worker`（`.` Worker 模板、`./contract` 中立合约、`./inbox` 收件箱读者、`./custody` 管理操作、`./host` Host 侧规则与 `watch.sqlite` 插件存储）与 `@byok-sdk/bot-collaboration`（通用 `authority: 'bot'` 主线程输入与通用确认卡/校验钩子，零 watch 耦合）在同一 train 发布。

**D13. 对下游的限制，以及下游如何在限制内完成同样的事。**

| 限制 | 保护的不变量 | 下游如何在此限制内完成同样的事 |
| --- | --- | --- |
| 命中只经插件 `createWatchHitController` 从 Host 绑定的 Worker 收件箱出站拉取、先写 `watch.sqlite` 并通过 `BotCollaboration.input(..., { threadId: mainThreadId(botId), authority: 'bot', coalesce: false })` 落盘后再按连续水位 ack，不设入站 webhook | 一个绑定的命中只有一个插件存储、一个去重键 `(bindingId, generation, seq)`、精确一次 Turn 提交、不丢未决命中与零入站端口 | 设备侧 Host（含 AiphaBee Local Agent）组装 `@byok-sdk/watch-worker/{contract,host,inbox}`；如需接入供应商数值推送，走用户 Worker 入站端点（[ADR-063](./ADR-0063-watch-source-channel-decoupling.md)）再经同一收件箱出站拉取 |
| 监察只在用户 Cloudflare Worker 运行，不设本地轮询 | 检查调度与状态机只有一个权威，设备离线不中断检查 | 引导用户经 `cf auth login --no-browser`（device-code）连接 Cloudflare 免费档；不连 Cloudflare 时使用普通定时 routine |
| Cloudflare 账号经 `cf` CLI 登录（无用户 token），数据源密钥与 Worker admin key 仅经 custody 进程调用 `cf` 写入 Worker secret，不进 Host 内存与模型 | Host 或模型受损时无法窃取 Cloudflare 账号凭据、数据源密钥或 Worker admin key | 通过 `cf auth whoami` 展示登录状态，通过 custody 表单录入数据源密钥并经 `cf` 写入；Host 只保存自己生成的 `inbox key` 并仅将哈希写入 Worker |
| 创建/修改/删除 Watch 走插件确认卡；命中 Turn 经通用 `authority: 'bot'` 入口送入 `main` 线程，不具团队管理权限，且任何外部写操作受 ADR-058 工具权限与确认卡约束 | 外部数据不能未经 owner 确认直接驱动外部写操作或团队管理动作，同时 `bot-collaboration` 核心对 watch 零耦合 | 命中后需要自动展开调查与分析时，在 `main` 命中 Turn 调用 `open_thread`；需要执行外部写操作时，在线程中通过确认卡或 `ask_user` 请 owner 批准 |

- **AiphaBee**：Local Agent 作为 Host 按 D6 出站读收件箱并持有 `inbox key`；与 AiphaBee 既有提醒的重叠范围由 [aiphabee#2463](https://github.com/Ancienttwo/aiphabee/issues/2463) 决定。

**D14. 连接在总设置，Bot 设置里只有开关（[#2776](https://github.com/Ancienttwo/byok-sdk/issues/2776)）。**

- **连接一次，全设备共用。** Cloudflare 登录状态（`cf auth whoami`）、登录/退出引导、数据源密钥管理、用量和所有 Bot 的监察列表均在 `Settings › Connectors › Cloudflare`，不提供 token 输入框。每条监察标明所属 Bot。右侧面板的 Bot 资料不显示连接卡、监察列表或开关。
- **每个 Bot 一个开关。** Bot 设置（编辑 Bot › 工具 › 连接器）中，已连接的连接器展示开关，未连接的展示「未连接」及跳转设置的按钮。新 Bot 默认关闭。未连接时 Host 拒绝打开开关（`connector_not_connected`）；关闭始终允许。
- **唯一事实来源。** 开关只存在 Host store 的 `bot_connectors` 表中；插件与核心均不另存一份，插件通过 Host 注入的 `enabledBots()` 实时读取。
- **关闭开关的 Bot。** 不在 `enabledBots()` 里的 Bot 没有 `ContextPack.watches` 节，没有 watch 指导语，也没有 `watch_*` 与 Host 声明的 Cloudflare 分支；Turn 冻结后才关闭时记为被拒动作 `watch_not_enabled`。
- **已有监察不受开关影响。** 关闭开关不暂停或移除该 Bot 已有的监察，命中 Turn（D7）仍在其主线程 `main` 里照常运行；停用已有监察在总设置中显式暂停或移除，避免关开关悄悄改动用户 Worker。

## 3. 原则核对

**唯一事实来源。**

- 监察配置权威在插件 `watch.sqlite`，Worker 中为可重写副本（D1、D5）。
- 检查日程只在 Worker 中由 DO alarm 决定，K4 不存监察日历（D1、D4）。
- 配置校验与 draft schema 由 `@byok-sdk/watch-worker/contract` 的 `checkWatchConfig` 唯一生成与执行（D3、D9）。
- 时区、交易日和假日表只在数据源目录中维护（D3、D4）。
- 命中只经 `watch-inbox.v1` 出站收件箱进入，按 `(bindingId, generation, seq)` 去重并按 `watch.sqlite` 的崩溃安全确认协议向主线程 `main` 精确提交一次 Turn（D6、D7）。
- Cloudflare 账号登录凭据只由 `cf` CLI 管理，数据源密钥与 admin key 只由 OS 凭据库加 custody 进程管理（D6）。

**第一性原理。** 用户要的是「某个数字达到条件时告诉我并可展开分析，平时不花模型 token，设备离线也照常检查」。最小必要构成只有四件：设备离线也能运行的检查端（用户 Cloudflare Worker + DO alarm）、设备上线后可靠取回结果的出站收件箱、可安全分析但不越权写外部世界的命中 Turn（回复、`ask_user`、`open_thread` + ADR-058 工具权限）、以及 owner 对创建和改动监察的确认卡。

## 4. 不采用的方案

- **命中作为 K4 occurrence。** 会把「何时检查」拆成 K4 与 Worker 两个权威，且扩大 K4 和 server 改动面。
- **云端 webhook 到下游服务或 Cloudflare Tunnel 到本机。** Turn 在设备上运行，云端无执行消费者；Tunnel 绕过 loopback 非认证边界且需要自有域名。
- **只靠 WebSocket 推送命中内容。** 会把在线送达与离线补送拆成两条数据路径；门铃加 `/v1/inbox` 拉取只有一条路径。
- **本地轮询回退。** 设备睡眠即失效，且在 SDK 中引入两套轮询调度与状态机。
- **每分钟或最短间隔的 cron 调度。** 空闲时持续消耗调用，且占用用户账号 5 个 Cron Trigger 名额。
- **KV 存储状态。** 免费档每天仅 1,000 次写入，不足以承载检查状态。

## 5. 后果与验收

- **好处。** 平时不花模型 token；设备关机时照常检查；无需手工创建或粘贴 Cloudflare token；命中后 Bot 可直接 `open_thread` 展开分析，同时外部写操作仍受 ADR-058 工具权限与确认卡保护。
- **代价。**
  - 设备不在线时命中暂存收件箱，设备上线后补送。
  - 模板升级会重置连续命中计数和冷却状态。
  - v1 不支持 Topology H，也不支持自由文本事件触发。
- **验收要点。**
  - `Settings › Connectors › Cloudflare` 显示 `cf auth whoami` 状态，无 token 输入；`cf auth login --no-browser` 的 device-code 登录（链接、一次性码、二维码）流畅；Host 进程、日志、账本与模型上下文中无 Cloudflare 凭据、admin key 与数据源密钥；`inbox key` 调 admin 接口被拒。
  - 创建/修改/暂停/恢复/移除 watch 均走 `ask` 确认卡；试跑失败不建卡并回报原因；第 9 个 Watch 被拒；密钥缺失时不试跑并报 `watch_secret_missing`。
  - 命中经插件送入主线程 `main`（`authority: 'bot'`、`coalesce: false`），可回复、`ask_user` 或 `open_thread`，且开出的线程继承 `authority: 'bot'`，任何外部写操作均触发 ADR-058 确认卡；未装配 watch 插件的 Host 零 watch 依赖。
  - ack 丢失重读无重复 `WatchHit` 和 Turn；离线命中上线后完整补送，达 16 条报 `inbox_full` 并暂停检查，ack 后恢复。
  - 轮换 `inbox key` 后旧 key 立即失效；模板升级遵循封存、读空、切代、恢复四步，在途命中与中断重试均只送达一次。
  - 交易日历在时段外、周末、假日不检查，假日表过期报 `calendar_expired`，日频源每日只查一次；条件状态机与 fixture 向量全部通过。
  - Topology H 连接时返回 `watch_topology_unsupported`。
