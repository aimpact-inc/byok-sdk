---
schemaVersion: archcontext.adr/v1
title: WatchSource 数值载荷契约与 Worker 推/拉入站通道正交解耦：统一 WatchHit 收件箱、保持 watch-inbox.v1 出站拉取与零兼容切代
decidedAt: 2026-12-07
appliesTo:
  - capability.sdk.sdk-root
  - module.sdk.watch-worker
---

# ADR-063：`WatchSource` 数值载荷契约与 Worker 推/拉通道解耦

> **来源与追踪**：[#2721](https://github.com/Ancienttwo/byok-sdk/issues/2721)（`adr: event triggers — numeric pushes from connected systems`，由 ADR-059 D2 延后），承接 [#2710](https://github.com/Ancienttwo/byok-sdk/issues/2710)（[#2719](https://github.com/Ancienttwo/byok-sdk/pull/2719)）与总 issue [#2707](https://github.com/Ancienttwo/byok-sdk/issues/2707)。
> **修订 2026-12-25（[#3525](https://github.com/aimpact-inc/byok-sdk/issues/3525)，执行 [ADR-0094](ADR-0094-align-with-rust.md) 第 1 节第 6 条与第 2 节）**：数值载荷与通道契约已由 `@byok-sdk/protocol/watch` 整体迁至 `@byok-sdk/watch-worker/contract`，Host 侧规则、独立 `watch.sqlite` 存储与崩溃安全命中确认桥归入 `@byok-sdk/watch-worker/host`，`@byok-sdk/bot-collaboration` 核心对 watch 零耦合。D4.2 同步修订为：拉取与推送命中统一经 `BotCollaboration.input(..., { threadId: mainThreadId(botId), authority: 'bot' })` 送入 Bot 主线程 `main`，由主线程决定回复、`ask_user` 或 `open_thread`。
> **承接**：[ADR-057](./ADR-0057-bot-threads.md)（线程、`threadStatus`、D8 routine 时间点模型不变、D9 无迁移器原则）；[ADR-058](./ADR-0058-external-effect-tools.md)（D5：Cloudflare 账号经预装 `cf` CLI 原生登录、应用与 SDK 不存 token；数据源与验签密钥由 custody 进程经 `cf` 写成 Worker secret，Host 与模型不碰密钥；D1 按工具 allow / ask / deny 权限）；[ADR-059](./ADR-0059-watch-triggers.md)（数值型监察、用户 Cloudflare Worker + `WatchHub` SQLite DO、固定 `watch-inbox.v1` 出站拉取、命中 Turn 可回复、提问与 `open_thread`、外部自由文本禁令）。
> **对齐 #2856（2026-12-07）**：按 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856) 修订后的 ADR-057/058/059 对齐三处：命中 Turn 动作集（D4.2）、密钥写入与删除走 `cf`（D2.3）、版本号顺延（D5）。
> **签核记录**：Owner 于 2026-12-07 书面签核（「批准」，§6 的 O1–O7 全部按「建议」列裁定）。
> **切代原则**：ADR-059 D2 刻意没有为 `event` 预留 `kind` 字段；本 ADR 是一次干净的单权威架构切代，**不保留任何稳态 v1 兼容字段、别名或双轨解析器**。文中全部现状引用均基于当前仓库 `main` 基线（`730c5a1d5`）并标注 `file:line`。

## 1. 背景与当前耦合

ADR-059 落地了 v1 数值型监察（`do_alarm_pull` 单路径），其前提是所有数据源都由用户 Worker 按交易日历主动发起 HTTPS GET 拉取。[#2721](https://github.com/Ancienttwo/byok-sdk/issues/2721) 提出接入用户已连接供应商的**数值型主动推送**（例如行情供应商的价格/指标告警 webhook），并将其纳入与 ADR-059 相同的 `WatchHit` 收件箱与 K8 账本。

在当前代码中，**数据源的数值载荷语义**与**HTTP 定时拉取通道**紧耦合在同一组类型与构造器里，无法正交容纳供应商入站推送：

1. **协议目录与配置写死了拉取调度字段（`packages/protocol/src/watch.ts`）**：
   - `WatchSourceDescriptor`（`packages/protocol/src/watch.ts:151-166`）把数值源元数据（`id`、`label`、`unit`、封闭 `params`、`secrets` `:163`、`maxBytes`）与拉取调度字段（`cadence: WatchCadence` `:158`、`calendar: WatchSourceCalendar` `:159`、`release?: string` `:161`）平铺在同一接口中。
   - `checkWatchCatalog`（`packages/protocol/src/watch.ts:211-283`）通过 `onlyKeys`（`:217`）强制每个源声明 `cadence`（`:244-245`）、日频 `release`（`:246-247`）与 `calendar`（`:253-280`）。
   - `WatchConfig`（`packages/protocol/src/watch.ts:115-124`）强制携带拉取频率 `every: WatchEvery`（`:119`）与时段 `window: 'source' | WatchLocalWindow`（`:121`）；`checkWatchConfig`（`:333-400`，`onlyKeys` 见 `:337`，`every`/`window` 校验见 `:360-380`）、`watchConfigSchema`（`:719-750`）、`watchDraftSchemas`（`:758-771`）、`projectWatchUsage`（`:543-570`，行写公式 `2 * checks + 3 * hits` 见 `:555`）与 `analyzeWatchUpgradeImpact`（`:636-686`，对所有通过校验的 Watch 无条件调用 `nextWatchCheck` `:666`，并逐一核查 `src.secrets` `:657-664`）均假设每个 Watch 都按 `cadence`/`calendar` 周期轮询。
2. **Worker 源对象把目录描述符与拉取函数绑定为一体（`packages/watch-worker/src/` 与 `examples/desktop-bot-app/`）**：
   - `WatchSource`（`packages/watch-worker/src/worker/source.ts:29-32`）只暴露 `{ descriptor, read(params, io) }`；`WatchSourceIo`（`:11-21`）只提供出站 `fetch`、单源 `secret(name)`（仅放行 `descriptor.secrets` 成员，`:78`）、`signal`、`now` 与 `maxBytes`；`readWatchSource`（`:59-99`）按 `WATCH_SOURCE_TIMEOUT_MS = 5_000`（`:45`）执行单次拉取并校验有限数值与 epoch ms `asOf`（`:88-90`）。
   - `jsonNumberSource`（`packages/watch-worker/src/worker/source.ts:187-247`）把 `WatchSourceDescriptor` 与拉取专用的 `JsonNumberSourceSpec`（`:105-121`：`url`、`pointer`、`asOfPointer`、`asOfUnit`、`secretHeader`）及流式限长读取 `boundedText`（`:151-176`）在一次调用中焊死。下游模板（`examples/desktop-bot-app/src/watch/sources.ts:25-43` 的 `fxRate`、`:46-52` 的 `WATCH_SOURCES` / `WATCH_CATALOG` / `WATCH_SOURCE_SECRETS`，以及 `examples/desktop-bot-app/src/watch/template.ts:5-10`）因此只能声明拉取源；且 `WATCH_SOURCE_SECRETS`（`sources.ts:52`）、`WatchService.#sourceSecrets`（`examples/desktop-bot-app/src/host/watch/service.ts:99`）与 custody 角色校验（`examples/desktop-bot-app/src/watch/custody/role.ts:48,107`）目前均仅从 `source.secrets` 派生。
   - 相反，条件状态机 `stepCondition` / `predicate`（`packages/watch-worker/src/worker/condition.ts:59-108`）及 `initialConditionState`（`:26-28`）、`needsLocalDate`（`:31-33`）完全不依赖 HTTP 拉取，却仅放在 `watch-worker` 的内部模块中。
3. **Worker 路由、鉴权与 `WatchHub` 入站路径只覆盖拉取（`packages/watch-worker/src/worker/`）**：
   - 路由表 `routes.ts` 只有两类密钥 `WatchKeyClass = 'inbox' | 'admin'`（`packages/watch-worker/src/worker/routes.ts:14`）和 7 条固定路由 + `PUT`/`DELETE /v1/watches/:id`（`:20-42`），没有供应商入站推送路由。
   - Worker 入口 `createWatchRuntime`（`packages/watch-worker/src/worker/worker.ts:37-86`）对所有请求一律经 `readDeployment`（`:73-74`）与 `bearerMatches` 验证 `inboxKeyHash` 或 `adminKeyHash`（`:77-78`，哈希定义见 `packages/watch-worker/src/env.ts:25-30`，恒时比对见 `packages/watch-worker/src/worker/http.ts:77-82`，`bearerMatches` 见 `:92-97`）；`POST /v1/dry-run`（`worker.ts:43-63`）无条件调用 `readWatchSource`（`:52`）。
   - `WatchHub`（`packages/watch-worker/src/worker/hub.ts`）的 DO SQLite 仅有 `watches`、`inbox`、`meta` 三张表（`:75-80`，行上限 `WATCH_HUB_ROWS_MAX = 256` 见 `:30`），没有入站事件去重表；`#runAlarm`（`:158-211`）是目前唯一调用 `stepCondition`（`:191`）、向 `inbox` 写入命中（`:198-199`）并触发门铃 `#ring`（`:210`）的入口；`#put`（`:318-356`）在 `:336-338` 仅做 `WATCH_HUB_ROWS_MAX` 校验（`409 watch_limit`）；`#ack`（`:247-272`）在恢复 `inbox_full` Watch 时扫描 `state = 'active' AND next_check_at IS NULL`（`:258`）并调用 `schedule`（`:519-526`）；`#seal`（`:382-392`）、`#resume`（`:400-409`）与旧代清理 `#current`（`:428-441`，清理 `watches` 见 `:435`）也只覆盖拉取路径。
4. **必须原样保留的下游不变量与凭据/轮换现状**：
   - `watch-inbox.v1` 线协议（`WATCH_INBOX_PROTOCOL = 1`，`packages/protocol/src/watch.ts:30`；`WATCH_ROUTES` `:778-790`；`WatchInboxHit` `:802-812`；`parseWatchInboxPage` `:930-947`；`parseWatchStatus` `:984-996`）与 Host 出站拉取读者（`WatchInboxReader` `packages/watch-worker/src/inbox.ts:93-103`，`createWatchInboxReader` `:117-293`，先提交后 ack 见 `:162-165`）已锁定桌面端零入站端口（`docs/spec.md:36-58` 写明 `listenLoopback` 不是认证）。
   - 命中唯一入口原为 K8 `recordWatchHits`（`packages/bot-collaboration/src/host.ts:607-615` → `packages/bot-collaboration/src/rules/watches.ts:319-341`，#3525 已整体迁至 `@byok-sdk/watch-worker/host` 的 `createWatchHitController` 与 `watch.sqlite`，按 `(bindingId, generation, seq)` 计算 `watchHitId` 去重并经通用 `BotCollaboration.input(..., { threadId: mainThreadId(botId), authority: 'bot', coalesce: false })` 送入 `main`）；`watchRequest` 只拼入已确认配置、目录标签/单位与有限数字/时间戳。
   - 凭据隔离由 `byok-cloudflare-custody` 保证：`putWatchSecret`（`packages/watch-worker/src/custody.ts:293-304`）直接把非 `BYOK_WATCH_` 前缀的源密钥写入 Worker（前缀校验由 `isWatchSecretName` 统一强制，`packages/protocol/src/watch.ts:54-59`），Host 内存与模型永不接触任何源密钥。但当前代码在密钥轮换上存在三处硬约束：① `checkedConfig`（`packages/bot-collaboration/src/rules/watches.ts:134-141`，`:137-139`）与 `analyzeWatchUpgradeImpact`（`packages/protocol/src/watch.ts:657-664`）要求 `source.secrets` 中的**每一个**密钥均已写入 Worker，若将可选轮换旧槽放进 `source.secrets` 会阻断正常建卡；② `putWatchSecret` 明确拒绝空串（`packages/watch-worker/src/custody.ts:301`），且 `cloudflareRequest`（`packages/watch-worker/src/custody/cloudflare-api.ts:32-38`）仅支持 `'GET' | 'PUT' | 'POST'`（`:34`），`watch-worker/custody`、桌面 custody（`examples/desktop-bot-app/src/watch/custody/protocol.ts:41-62`、`role.ts:21-34`）与 Bridge（`examples/desktop-bot-app/src/bridge/domains/watch.ts:13-36`）均尚无删除单条 Worker secret 的操作；③ 模板升级携带 `keep_bindings: ['secret_text']`（`cloudflare-api.ts:108`），旧密钥不会随升级自动清除。

**第一性原理结论**：拉取（`do_alarm_pull`）与签名推送（`signed_vendor_push`）不是两种不同的「监察产品类型」（不是 `numeric` vs `event`），而是**同一种数值时间序列进入用户 Worker 的两种入站传输通道**。只要把「数值载荷与条件契约」和「Worker 入站通道」拆成正交两层，拉与推就能在 `WatchHub` 内部汇聚到完全相同的条件状态机、`inbox` 表和门铃，Host 与 K8 的出站拉取协议保持零改动。

## 2. 决定：正交双层架构

```
                  ┌──────────────────────────────────────────────────────────────────┐
                  │ Layer 1: WatchSource 数值载荷契约 (@byok-sdk/watch-worker/contract)│
                  │ id, label, unit, tz, params(closed), secrets, channel            │
                  │ finite value + asOf + 7-op condition + dedupe key rule           │
                  └───────────────────────────┬──────────────────────────────────────┘
                                              │
                ┌─────────────────────────────┴─────────────────────────────┐
                ▼                                                           ▼
┌────────────────────────────────────┐                       ┌────────────────────────────────────┐
│ Layer 2a: do_alarm_pull            │                       │ Layer 2b: signed_vendor_push       │
│ WatchHub DO alarm (cadence/cal)    │                       │ POST /v1/push/<sourceId> (Edge)    │
│ Outbound HTTPS GET + JSON Pointer  │                       │ WebCrypto sig + skew + maxBytes    │
│ Slot identity: (watch,ver,slot)    │                       │ push_dedupe (DO SQLite, bounded)   │
└─────────────────┬──────────────────┘                       └─────────────────┬──────────────────┘
                  └───────────────────────────┬────────────────────────────────┘
                                              ▼
                  ┌──────────────────────────────────────────────────────────────────┐
                  │ WatchHub DO: stepCondition() → inbox (seq) → #ring()             │
                  └───────────────────────────┬──────────────────────────────────────┘
                                              │ watch-inbox.v1 (unchanged outbound pull)
                                              ▼
                  ┌──────────────────────────────────────────────────────────────────┐
                  │ Host WatchInboxReader → @byok-sdk/watch-worker/host              │
                  │ watch.sqlite + createWatchHitController (contiguous ackThrough)  │
                  │ → BotCollaboration.input(..., main, authority:'bot', coalesce:false) │
                  └──────────────────────────────────────────────────────────────────┘
```

### D1. 第一层：`WatchSource` 数值载荷契约（`@byok-sdk/watch-worker/contract` 单一权威，#3525 迁出 `protocol`）

`@byok-sdk/watch-worker/contract`（保持无 Zod、无 Node 内置模块、无 `@byok-sdk/bot-collaboration`，供 Host 插件与 Cloudflare Worker 共同打包）成为数值载荷契约、条件语义与配置校验的**唯一权威**：

1. **目录描述符 `WatchSourceDescriptor`（替代 v1 耦合结构）**：
   - **通道无关的数值源身份**：
     - `id: string`（匹配 `/^[A-Za-z0-9_-]{1,64}$/`，`packages/protocol/src/watch.ts:52`）
     - `label: string`（1–80 码位，无控制字符）
     - `unit: string`（0–16 码位）
     - `tz: string`（合法 IANA 时区，提升为顶层唯一时区来源，供 `watchTime` 与 `pctMove`/`day` 共用；`WatchSourceCalendar` 不再重复存 `tz`）
     - `params: Readonly<Record<string, WatchParamSpec>>`（封闭参数 schema：仅 `string` 限长/可选 `enum` 或安全整数 `minimum..maximum`，至多 8 个，全部必填、拒绝未知键）
     - `secrets: readonly string[]`（至多 4 个，均通过 `isWatchSecretName` 且禁止 `BYOK_WATCH_` 前缀；**严格仅列必填 Worker 密钥名**——拉取源声明 API 密钥名，推送源声明必填的 `currentSecret` 或全局公钥的 `recipientBinding.secret`。可选轮换旧槽 `previousSecret` **不放入 `descriptor.secrets`**，确保 `checkedConfig` `packages/bot-collaboration/src/rules/watches.ts:137-139` 与 `analyzeWatchUpgradeImpact` `packages/protocol/src/watch.ts:657-664` 不会因未填轮换旧密钥而阻断建卡或误报缺失；同时由 `@byok-sdk/protocol/watch` 导出单一辅助函数汇总全部可管理密钥名〔必填 `descriptor.secrets` + 可选 `previousSecret`〕，供 custody 准许列表 `WATCH_SOURCE_SECRETS` / `WatchService.#sourceSecrets` / `examples/desktop-bot-app/src/watch/custody/role.ts:48,107` 复用）
     - `maxBytes?: number`（响应或入站正文上限，默认 `65_536`，硬顶 `262_144`）
   - **正交通道声明 `channel: WatchChannelDescriptor`**（封闭判别联合，**不留 `kind` 字段，不保留顶层 `cadence`/`calendar`/`release`**）：
     - **拉取通道**：
       ```ts
       {
         readonly mode: 'do_alarm_pull';
         readonly cadence: WatchCadence;       // WatchInterval | 'daily'
         readonly calendar: WatchSourceCalendar; // days, sessions, holidays? (tz 在顶层)
         readonly release?: string;            // 仅 cadence === 'daily' 时必填
       }
       ```
     - **签名推送通道**：
       ```ts
       export type WatchPushAuthDescriptor =
         | {
             readonly scheme: 'hmac-sha256';
             readonly currentSecret: string;       // 必填，必须在 descriptor.secrets 中声明
             readonly previousSecret?: string;     // 可选轮换旧槽，不进 descriptor.secrets；经 isWatchSecretName 校验且不得与 descriptor.secrets 重复
           }
         | {
             readonly scheme: 'ed25519' | 'ecdsa-p256';
             readonly keyScope: 'per_endpoint';
             readonly currentSecret: string;       // 每端点公钥存于 custody，必须在 descriptor.secrets 中声明
             readonly previousSecret?: string;     // 可选轮换旧公钥槽，不进 descriptor.secrets；经 isWatchSecretName 校验且不得与 descriptor.secrets 重复
           }
         | {
             readonly scheme: 'ed25519' | 'ecdsa-p256';
             readonly keyScope: 'global';
             /** 必填：全局供应商公钥必须在已签名字段内绑定收件方（签入目标路径的 bindingId，或签入 endpointId/accountId 匹配 custody 写入的必填 secret）；否则目录校验与建卡一律拒收 */
             readonly recipientBinding: 'signed_binding_url' | { readonly secret: string };
           };

       {
         readonly mode: 'signed_vendor_push';
         readonly vendor: string;              // 1..32 ASCII 标识，用于 UI 与错误定位，不参与自由文本拼接
         readonly auth: WatchPushAuthDescriptor;
         readonly eventIdStrategy: 'vendor_event_id' | 'canonical_payload_hash';
         readonly replayWindowSec: number;     // 整数 [60, 3600]，默认建议 300
         readonly maxClockSkewSec: number;     // 整数 [5, 300]，默认建议 60
       }
       ```
2. **配置 `WatchConfig`（按通道精确建模，零死字段）**：
   - 共用字段：`title`（≤ 80 码位）、`source: { id, params }`、`condition: WatchCondition`、`sustain`（1–10）、`cooldown`（`15m`–`7d`）。
   - `do_alarm_pull` 源对应的配置必须包含 `every: WatchEvery` 与 `window: 'source' | WatchLocalWindow`（校验规则与 ADR-059 D3 完全一致）。
   - `signed_vendor_push` 源对应的配置**禁止携带 `every` 与 `window`**（由 `checkWatchConfig` 的严格键集合拒收，防止出现「推送 Watch 填了假轮询间隔」的兼容谎言；`watchConfigSchema` 为每个源生成精确的 draft schema 分支）。
   - `analyzeWatchUpgradeImpact`（`packages/protocol/src/watch.ts:636-686`）对 `signed_vendor_push` 源跳过 `nextWatchCheck`（`:666`，推送源无交易日历，不会触发 `calendar_expired`），同时继续校验配置兼容性（源删除、参数变更、推/拉模式互换均报 `breaking`）与必填 `descriptor.secrets` 就绪态（`:657-664`）。
3. **数值提取与有限数契约**：
   - 两条通道产出的规范读数统一为 `WatchSourceReading = { readonly value: number; readonly asOf: number }`。
   - `value` 必须满足 `typeof value === 'number' && Number.isFinite(value)`；拒绝字符串隐式强转、`NaN`、`Infinity`、`null` 或缺失字段（一律 `source_not_number`）。
   - **`asOf` 数据时间规则**：
     - `do_alarm_pull`：由源声明的 `asOfPointer`（`ms` / `s` / `iso`）提取并校验为正安全整数 epoch ms；未声明 `asOfPointer` 时取 Worker 检查时刻 `checkedAt`。
     - `signed_vendor_push`：必须取自**已验签**的供应商报文时间或已验签的时间戳头，校验为正安全整数 epoch ms，且已签名时间戳 `verifiedTs` 与 `asOf` 均须落在 `[receivedAt - replayWindowSec * 1000, receivedAt + maxClockSkewSec * 1000]` 窗口内；缺失、格式非法或越界一律失败关闭，绝不用本地 `Date.now()` 伪造签名时间。
   - **文本丢弃边界**：载荷提取器只产出 `{ params, value, asOf, vendorEventId? }`，报文中任何其他字段（标题、摘要、公告、正文、URL、自定义消息）必须在解析步直接丢弃，不进入任何数据结构。
4. **条件求值（单一纯状态机）**：
   - 将 `packages/watch-worker/src/worker/condition.ts` 的纯状态机（`lt`、`lte`、`gt`、`gte`、`crosses`、`changes`、`pctMove`，含 `sustain`、`rearmStreak`、`cooldownUntil`、`dayBase`）纳入单一协议/共享纯逻辑权威，拉取与推送跑完全相同的 `stepCondition` 与黄金向量夹具（`packages/watch-worker/src/worker/condition-vectors.test-support.ts`）。
   - `pctMove` 的 `day` 基准统一使用顶层 `descriptor.tz` 计算 `watchLocalDate(descriptor, receivedAt)`。
5. **确定性去重键规则（严格区分「入站求值身份」与「账本送达身份」）**：
   - **拉取通道（`do_alarm_pull`）**：单次求值身份是 `(watchId, version, scheduledSlotAt)`。`WatchHub` 单线程 DO alarm 在同一 `transactionSync` 中推进 `next_check_at` 并写入 `inbox`，单次调用不重试，天然幂等，无需额外去重表。
   - **推送通道（`signed_vendor_push`）**：供应商 webhook 为至少一次送达（网络超时/5xx 必然重试）。重复事件**必须在进入 `stepCondition` 之前拦截**，否则重试会重复累加 `streak`（破坏 `sustain >= 2`）、覆写 `last`（破坏 `changes`/`pctMove`）或重复写入 `inbox`。
     - **确定性 Push Dedupe Key**：
       ```
       dedupeKey = sha256_hex("watch-push-v1\0" + sourceId + "\0" + eventToken)
       ```
       其中 `eventToken` 严格按源在目录中静态声明的 `eventIdStrategy` 二选一（**禁止运行时兜底回退**）：
       - `vendor_event_id`：`eventToken = "id:" + vendorEventId`，其中 `vendorEventId` 取自已验签的供应商事件/投递 ID（校验为 1–128 字节可见 ASCII `[\x21-\x7e]`；缺失直接 `400 bad_request` 拒收）。
       - `canonical_payload_hash`（仅用于不提供稳定事件 ID 的供应商契约）：`eventToken = "hash:" + sha256_hex(canonicalJson({ params, value, asOf }))`，基于已提取的规范数值元组（键按字典序、无空白抖动、不含未签名头）计算。
     - **DO SQLite 有界重放窗口表 `push_dedupe`**：
       ```sql
       CREATE TABLE IF NOT EXISTS push_dedupe (
         dedupe_key TEXT PRIMARY KEY,
         expires_at INTEGER NOT NULL
       ) WITHOUT ROWID
       ```
       - 纯拉取 Hub 不写此表（0 额外行写）。
       - 每次签名推送在进入 `stepCondition` 前，于同一 `transactionSync` 内检查 `SELECT expires_at FROM push_dedupe WHERE dedupe_key = ?`：若存在且 `expires_at >= receivedAt`，直接返回 `200 OK { accepted: true, duplicate: true }`（让供应商停止重试），**不调用 `stepCondition`、不写 `watches`/`inbox`/`meta`（0 行写）**。
       - 新事件插入 `(dedupe_key, Math.max(receivedAt, verifiedTs) + replayWindowSec * 1000)`，并与 `stepCondition`、`watches` 更新、`inbox` 插入同事务提交。
         - **算术说明**：边缘放行同一签名报文的充要条件是 `now <= verifiedTs + replayWindowSec * 1000`，故令 `expires_at = Math.max(receivedAt, verifiedTs) + replayWindowSec * 1000`（配合存活判据 `expires_at >= receivedAt`）可保证在正向时钟偏斜 `0 < verifiedTs - receivedAt <= maxClockSkewSec * 1000` 下 `expires_at >= verifiedTs + replayWindowSec * 1000` 恒成立，关闭 `receivedAt + replayWindowSec * 1000` 留下的最长 `maxClockSkewSec` 重放空隙，且在 `verifiedTs < receivedAt` 时仍覆盖自收到起的完整重放窗口。
       - 每次新写入前做有界惰性清理（`DELETE FROM push_dedupe WHERE expires_at < ? LIMIT 64`，单次调用行写有上界且绝不早删边界毫秒仍存活的记录）；表上限为 `WATCH_PUSH_DEDUPE_MAX = 2048` 行，清理过期行后仍满则以 `503 push_dedupe_full` 失败关闭，**绝不驱逐未过期的防重放记录**。
   - **映射至收件箱与 K8 账本身份（零变更）**：通过去重并触发条件后，命中在 `WatchHub` 内获得单调递增的 `seq`（来自 `meta.last_seq`），写入标准 `inbox` 表。出站后其身份仍是 `(bindingId, generation, seq)` → `watchHitId(bindingId, generation, seq)`（`packages/bot-collaboration/src/rules/watches.ts:104,332`）。

### D2. 第二层：Worker 入站通道（`@byok-sdk/watch-worker`）

`@byok-sdk/watch-worker` 把 `WatchSource` 拆成**「Layer 1 描述符 + Layer 2 通道绑定」**的组合：

```ts
export type WatchSourceBinding =
  | {
      readonly descriptor: WatchSourceDescriptor & { readonly channel: { readonly mode: 'do_alarm_pull' } };
      readonly pull: WatchPullChannel;
    }
  | {
      readonly descriptor: WatchSourceDescriptor & { readonly channel: { readonly mode: 'signed_vendor_push' } };
      readonly push: WatchPushChannel;
    };
```

1. **`do_alarm_pull` 通道（重构既有拉取路径）**：
   - `jsonNumberPullChannel(spec)`（替代耦合的 `jsonNumberSource(descriptor, spec)`）只表达 HTTPS GET 拉取与 JSON Pointer 提取，在构造期校验 `spec.url` 占位符与 `descriptor.params` 一一对应、origin 无占位符、仅 `https:`、`redirect: 'manual'`、`secretHeader.secret` 属于 `descriptor.secrets`（保留 `packages/watch-worker/src/worker/source.ts:187-247` 全部安全检查）。
   - `WatchHub.#runAlarm` 仅调度 `channel.mode === 'do_alarm_pull'` 且 `next_check_at IS NOT NULL` 的活跃行；推送型 Watch 的 `next_check_at` 恒为 `NULL`，不触发 DO alarm。同时 `schedule()`（`packages/watch-worker/src/worker/hub.ts:519-526`）对 `signed_vendor_push` 源在 `pending < WATCH_INBOX_PER_WATCH` 时返回 `{ next: null, health: 'ok' }`，复用现有 `#ack` 扫描 `state = 'active' AND next_check_at IS NULL`（`hub.ts:258-265`）实现 `inbox_full` 自动恢复，零新增查询。
2. **`signed_vendor_push` 通道（新增 Worker 入站端点与边缘验签管线）**：
   - **固定路由与第三类鉴权**：`WATCH_ROUTES.push = '/v1/push'`，精确匹配 `POST /v1/push/<sourceId>`（`<sourceId>` 须匹配 `ID`）。`routes.ts` 扩展为 `WatchKeyClass = 'inbox' | 'admin' | 'vendor_push'`：
     - `inbox` Bearer 仍只放行原有 5 条 Host 路由；
     - `admin` Bearer 仍只放行 `putWatch` / `deleteWatch` / `seal` / `resume`；
     - `vendor_push` **只放行 `POST /v1/push/<sourceId>`**，绝不接受 `inbox` 或 `admin` Bearer，绝不依赖 `workers.dev` URL 保密性作为认证。
   - **验签模型裁决：共享密钥 vs 供应商公钥（全部基于 WebCrypto `crypto.subtle` 原生实现，0 外部依赖、0 入站子请求）**：

     | 维度 | 共享密钥（`hmac-sha256`） | 供应商公钥（`ed25519` / `ecdsa-p256`） |
     |---|---|---|
     | 信任边界 | 对称：供应商与用户 Worker 共享每端点密钥（`currentSecret`） | 非对称：供应商持私钥，Worker 仅持公钥（模板按 `kid` 静态钉死全局公钥，或 custody 存放每端点公钥） |
     | Custody 需求 | 必填 `currentSecret`（在 `descriptor.secrets`）+ 可选轮换旧槽 `previousSecret`（不进 `descriptor.secrets`） | `keyScope: 'per_endpoint'` 需 `currentSecret`（+ 可选 `previousSecret`）；`keyScope: 'global'` 若用密钥做收件方绑定，需必填 `recipientBinding.secret`（在 `descriptor.secrets`） |
     | 跨租户重放风险 | 天然免疫（每用户端点密钥独立） | `keyScope: 'global'` 若无已签名收件方绑定则存在同供应商跨租户重放风险；**本 ADR 强制在构造期与建 Watch 期阻断** |
     | 远程 JWKS | 不适用 | **严禁入站拉取远程 JWKS**（防止公网未鉴权请求将用户 Worker 变为 SSRF 与 50 子请求 / 10 ms CPU 放大器） |
     | 密钥轮换 | `currentSecret` + 可选 `previousSecret` 双槽重叠，退役后经 `deleteWatchSecret` 移除 | `keyScope: 'global'` 在模板钉死新旧 `kid` 走 ADR-059 D5 升级；`per_endpoint` 同双槽轮换 |
     | 免费档开销 | 0 出站子请求，WebCrypto 原生验证 < 0.2 ms CPU | 0 出站子请求，WebCrypto 原生验证 < 0.5 ms CPU |

     - **全局供应商公钥强制收件方绑定**：若供应商用同一把全局私钥给所有客户签名，单靠公钥只能证明「由供应商 X 签发」，不能证明「发给当前用户 Worker」。因此 `keyScope === 'global'` 的源**必须在已签名字段（载荷或签名头）内验证收件方标识**（`signed_binding_url` 校验已签名目标 URL/路径匹配当前 `deployment.bindingId`，或 `{ secret }` 校验已签名 `endpointId`/`accountId` 匹配 custody 写入的必填 `secret`）。未声明收件方绑定的全局公钥源在目录校验（`checkWatchCatalog`）与源构造期（`WatchPushChannel`）直接抛错拒建，且 `{ secret }` 未写入 Worker 时 `checkedConfig`（`packages/bot-collaboration/src/rules/watches.ts:137-139`）在创建/更新 Watch 时即以 `watch_secret_missing:<name>` 拒收；运行时收件方不匹配返边缘 `401 recipient_mismatch`。
     - **明确拒绝无签名及静态 Bearer / Query Token webhook**：静态令牌不保护正文完整性、不绑定时间戳，不做降级放行。
   - **Worker 边缘失败关闭验证管线（在进入 `WatchHub` DO 之前完成，保护 DO 免费额度）**：
     1. 检查部署完整性（`readDeployment(env)`，`packages/watch-worker/src/worker/http.ts:52-66`）→ 缺失报 `503 not_configured`。
     2. 校验方法为 `POST`（否则 `405`），按 `<sourceId>` 查表并验证 `descriptor.channel.mode === 'signed_vendor_push'` → 未知源或对拉取源发推送一律 `404 not_found`。
     3. 读取 `channel.auth` 声明的必填密钥（`currentSecret` 或 `recipientBinding.secret`，均在 `descriptor.secrets` 中）及可选 `previousSecret`（仅读取 `channel.auth` 显式声明的名称）→ 任一必填密钥未写入则直接 `503 secret_missing`（失败关闭，绝不跳过验签）。
     4. 流式有界读取原始字节（先检 `Content-Length`，再流式累加，复用 `boundedText` `packages/watch-worker/src/worker/source.ts:151-176` 的截断逻辑），超过 `descriptor.maxBytes ?? 65_536` 立即中止流并返 `413 payload_too_large`。
     5. **供应商密码学验签、时间偏斜与收件方绑定检查**（WebCrypto `crypto.subtle` HMAC-SHA256 / Ed25519 / ECDSA-P256，恒时比对 `constantTimeEqual` `packages/watch-worker/src/worker/http.ts:77-82`）：
        - 校验供应商签名头与签名时间戳头存在且格式合法 → 缺失/畸形返 `401 unauthorized`；
        - 校验已签名时间戳 `verifiedTs` 位于 `[now - replayWindowSec * 1000, now + maxClockSkewSec * 1000]` → 越界返 `401 timestamp_out_of_window`；
        - 在原始请求字节（`JSON.parse` 之前）与签名时间戳上校验签名（`hmac-sha256` / `per_endpoint` 先验 `currentSecret`，若配置了 `previousSecret` 且未命中再恒时验 `previousSecret`；`global` 按 `kid` 验模板钉死公钥）→ 不匹配返 `401 invalid_signature`；
        - 若为 `keyScope === 'global'`，在已签名字段中核对收件方绑定（匹配 `deployment.bindingId` 或 `recipientBinding.secret`）→ 缺失或不匹配返 `401 recipient_mismatch`。
     6. JSON 解析与 Layer 1 数值提取（`push.extract(document, verifiedTs, descriptor)`）：
        - 非 JSON → `400 source_not_json`；
        - `params` 未通过 `descriptor.params` 封闭校验 → `400 watch_params_invalid`；
        - `value` 非有限数字或 `asOf` 非法/越出重放窗口 → `400 source_not_number`；
        - `eventIdStrategy === 'vendor_event_id'` 且缺少合法 `vendorEventId` → `400 bad_request`；
        - 计算确定性 `dedupeKey` 与 `expiresAt = Math.max(receivedAt, verifiedTs) + replayWindowSec * 1000`，**剥离全部原始报文与其他字段**，仅把已验证的最小内部结构 `{ sourceId, params, value, asOf, dedupeKey, receivedAt, expiresAt }` 通过不暴露在 `matchWatchRoute` 中的内部路径转发给当前代 `WatchHub` DO。
     - **DO 额度保护效果**：任意未授权扫描、伪造签名、跨租户转发、超时重放、超大包、非 JSON 或非数值推送都在无状态 Worker isolate 内拒绝，消耗 **0 次 DO 请求、0 次 DO 行写、0 次出站子请求**。
   - **`WatchHub` DO 写入期扇出校验、`#ingestPush` 与换代封存协同（ADR-059 D5）**：
     - **写入期扇出上限（`PUT /v1/watches/:id` → `409 watch_push_fanout_limit`）**：在 `WatchHub.#put`（`packages/watch-worker/src/worker/hub.ts:318-356`，紧邻既有 `WATCH_HUB_ROWS_MAX = 256` 的 `409 watch_limit` 检查 `:336-338`）中，对 `signed_vendor_push` Watch 统计同 `(sourceId, canonical params)` 的其他未移除行（排除正在更新的 `watchId` 自身）；若已达 **`WATCH_PUSH_FANOUT_MAX = 32`**，直接以 **`409 watch_push_fanout_limit`** 拒收（扩充 `WatchRouteErrorCode` `packages/protocol/src/watch.ts:895-897`，并同步在 K8 `proposeWatch` `packages/bot-collaboration/src/rules/watches.ts:155-179` 做前置校验）。这保证每条有效推送都能在 10 ms CPU 内完整评估全部匹配 Watch，**杜绝运行时静默截断第 33 条 Watch**。
     - 校验 `#current(deployment.generation)`（`hub.ts:127,428-441`）；退休代返回 `404`（旧代已封存且收件箱为空时，`#current` `:435` 同步执行 `DELETE FROM push_dedupe` 清理去重表）。
     - **封存期严格拒收**：旧代主动封存、新代（`generation > 1`）初始封存，均返回 `503 generation_sealed`（附 `Retry-After: 5`），**不写 `push_dedupe`、不写 `inbox`**。旧代的 `latestSeq` 在读空期间保持冻结；新代等账本中的 Watch 全部恢复后才评估供应商重试。同一封存状态也暂停拉取 alarm。第 1 代初始开放。
     - 单次 `transactionSync`：
       1. 查 `push_dedupe`（存在且 `expires_at >= receivedAt` 即返 `200 { accepted: true, duplicate: true }`，0 行写）；
       2. 扫描 `watches`（上限 `WATCH_HUB_ROWS_MAX = 256`，保持无二级索引以不增加每次检查的行写，`hub.ts:67-68`）找出 `state = 'active'`、`config.source.id === sourceId`、规范 `config.source.params` 完全相等且 `health !== 'inbox_full'` 的 Watch（写入期已锁定 ≤ `WATCH_PUSH_FANOUT_MAX = 32`）；
       3. 若无任何可评估的活跃 Watch（含 0 匹配或全部处于 `inbox_full`）：不写 `inbox`、不写 `push_dedupe`（维持 `inbox_full` 健康状态），返回 `200 { accepted: true, matched: 0 }`（避免为未订阅标的消耗 DO 行写，同时防止供应商重试风暴）；
       4. 否则惰性清理至多 64 条过期 `push_dedupe` 行（`DELETE FROM push_dedupe WHERE expires_at < ? LIMIT 64`），检查容量上限 `WATCH_PUSH_DEDUPE_MAX = 2048`（满则中止事务返 `503 push_dedupe_full`），写入 `(dedupeKey, expiresAt)`；
       5. 对每个匹配活跃 Watch 运行 `stepCondition(config, before, value, receivedAt, localDate)`；命中则 `lastSeq += 1` 写入 `inbox`；更新 `watches.run`（`next_check_at` 保持 `NULL`，若待确认命中达到 `WATCH_INBOX_PER_WATCH = 16` 则标记 `health = 'inbox_full'`）；单次调用 `#writeMeta`（`hub.ts:473-484`）更新计数器。
     - 事务提交后，若有新命中，调用现有 `this.#ring({ latestSeq })`（`packages/watch-worker/src/worker/hub.ts:303-308`）按响门铃。
3. **凭据隔离与密钥轮换（custody 进程唯一持有 + 补齐 `deleteWatchSecret`）**：
   - 供应商 webhook 验签密钥（及全局公钥的 `recipientBinding.secret`）与拉取源 API 密钥走完全相同的 ADR-058 D5 / ADR-059 D6 路径：Owner 仅在设置页的 custody 表单中输入密钥；custody 进程经已登录的 `cf` CLI 把密钥写成用户 Worker secret（取代今天 `putWatchSecret` 的 REST + 常驻 Editor token 路径，`packages/watch-worker/src/custody.ts:293-304`）；密钥名须通过 `isWatchSecretName` 校验且禁止 `BYOK_WATCH_` 前缀。
   - **双槽平滑轮换与 `deleteWatchSecret`**：
     - 必填 `currentSecret` 属于 `descriptor.secrets`，可选轮换旧槽 `previousSecret` 独立声明在 `channel.auth` 中（不被 `checkedConfig` `packages/bot-collaboration/src/rules/watches.ts:137-139` 强求）。轮换时 Owner 将旧密钥置于 `previousSecret`、把新密钥写入 `currentSecret`（边缘恒时先验 `currentSecret` 再验 `previousSecret`），在供应商侧切完密钥后再显式删除 `previousSecret`。
     - 因 Worker secret 不能写成空串、模板升级保留 `secret_text` 绑定（`packages/watch-worker/src/custody/cloudflare-api.ts:108`），退役的旧槽不会自动清除，本 ADR 在 custody 中新增 `deleteWatchSecret`（见文首 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856) 对齐说明：Cloudflare 登录、Worker 部署与 secret 写入/删除均已统一走厂商 `cf` CLI custody `@byok-sdk/watch-worker/custody`，取代原直连 Cloudflare REST API Token 路径，仍校验 `isWatchSecretName` 并拒绝 `BYOK_WATCH_` 前缀），同步在桌面 `byok-cloudflare-custody` 增加 `delete_secret`（`examples/desktop-bot-app/src/watch/custody/protocol.ts:41-62`、`role.ts:21-34,106-110`）与 Bridge `watch.deleteSecret`（`examples/desktop-bot-app/src/bridge/domains/watch.ts:13-36`），删除后从 `watch-binding.json` 的 `secretsInWorker` 移除该名称。
   - 验签密钥**永不进入 Host 进程内存、Host SQLite、K8 账本、ContextPack 或模型提示词**。Host 仅知道每个密钥的状态（`in_worker` | `in_custody` | `missing`）以及公开的 Worker 推送 URL（`https://byok-watch-<bindingId>.<subdomain>.workers.dev/v1/push/<sourceId>`），用于在设置界面展示给 Owner 粘贴到供应商控制台。

### D3. 统一 `WatchHit` 收件箱与不变的 Host 出站拉取（`watch-inbox.v1`）

- **统一收件箱行**：拉取与推送命中写入完全相同的 `inbox (seq, watch_id, version, checked_at, as_of, value, previous)` 表（`packages/watch-worker/src/worker/hub.ts:77`），不新增通道专用列，不把供应商原始字段带入收件箱。推送命中的 `checked_at` 记录 Worker 接收并评估该推送的 epoch ms，`as_of` 记录已验签的数据时间。
- **`watch-inbox.v1` 线协议零改动**：`WATCH_INBOX_PROTOCOL = 1`（`packages/protocol/src/watch.ts:30`）、`GET /v1/inbox`、`POST /v1/inbox/ack`、`GET /v1/status`（`nextCheckAt` 已允许 `null`，`:834,976`）、`GET /v1/doorbell` 以及换代接口 `POST /v1/generation/seal`、`/v1/generation/resume` 的请求/响应形状与 `parseWatch*` 校验器（`packages/protocol/src/watch.ts:930-996`）**逐字节不变**。推送评估计入 `status.usage.checks`，其 DO 行写计入 `status.usage.rowWrites`，`status.usage.alarms` 保持仅计 DO alarm（见 O5）。
- **Host 出站拉取零改动，命中确认改由插件独立承担（#3525）**：`WatchInboxReader`（`packages/watch-worker/src/inbox.ts`）继续纯出站读取 `/v1/inbox` 与 WebSocket 门铃，桌面 Host **不开任何入站端口、不启用 Tunnel**（守住 `docs/spec.md:36-58`）；`@byok-sdk/watch-worker/host` 的 `WatchPluginStore`（`watch.sqlite`）与 `createWatchHitController` 承接按 `(bindingId, generation, seq)` 去重、冻结 `(turn_key, turn_request)` 先落盘再调通用 `BotCollaboration.input(..., { threadId: mainThreadId(botId), authority: 'bot', coalesce: false })` 提交、提交确认后再按连续水位 `ackThrough` ack 的崩溃安全协议。

- **新代恢复完成信号**：新代封存期间接受 `PUT /v1/watches/:id`。Host 在所有未移除的 Watch 恢复后调用现有 `POST /v1/generation/resume { generation }`；账本为空时也要调用。恢复失败时，在同一代重试剩余的写入；收到 resume 回执后才清除恢复记录。

### D4. 安全边界、红线、残余风险与零兼容切代

1. **外部自由文本硬红线（继承 ADR-059 D2 与 AiphaBee 2026-10-28 禁令）**：
   - 任何外部自由文本（webhook 告警消息、新闻标题、邮件/帖子正文、自定义备注、URL）**严禁**进入 `WatchHit`、`inbox`、`watchRequest`（`packages/bot-collaboration/src/rules/watches.ts:292-305`）或任何 Turn 提示词。
   - `watchRequest` 只渲染 Owner 确认过的 `watch.config`（`title`、`condition`、`params`）、模板目录静态元数据（`label`、`unit`、`tz`）与有限数值/时间戳（`value`、`previous`、`asOf`、`checkedAt`）。
   - Slack、GitHub、邮件等 IM / 协作平台推送继续永久排除在外，由 Host IM 适配器（`docs/host-im-adapter.md`）作为唯一入口。
2. **命中 Turn 能力锁定（#3525 修订：送入主线程 `main`）**：
   - 拉取与推送命中统一经插件 `createWatchHitController` 调通用 `BotCollaboration.input(turn_key, turn_request, { threadId: mainThreadId(botId), authority: 'bot', coalesce: false })` 送入 Bot 主线程 `main`，不再设置核心 `turn.source === 'watch'` 分支。主线程以 `authority: 'bot'` 决定回复、`ask_user` 或 `open_thread`。
   - **保护的不变量**：外部推送数值永不能在 owner 未确认时直接驱动外部写操作或团队管理动作。命中 Turn 及其开出的线程为 `authority: 'bot'`，排在 owner 输入之后，线程内的外部写操作按 ADR-058 D1 的按工具权限触发 `ask` 确认卡。
3. **失败关闭矩阵、Cloudflare 免费档预算边界与公网刷量残余风险**：
   - 缺失必填密钥、验签失败、全局公钥收件方绑定不匹配（`401 recipient_mismatch`）、无签名/静态令牌请求、时间戳越界、未知 `sourceId`、对拉取源发推送、正文超 `maxBytes`、非 JSON、参数越界、非有限数字、缺失必填 `vendorEventId`、旧代已封存、或 `push_dedupe` 满额，全部**失败关闭**，不写状态、不产命中、不发门铃。
   - **免费档 10 ms CPU / 10 万行写约束**：
     - 边缘校验用流式 `maxBytes`（默认 64 KiB、顶 256 KiB）与一次 WebCrypto 运算（0 出站子请求），保证单次推送在 10 ms CPU 内完成；
     - 单次有效推送的 DO SQLite 行写上界为 `1 (push_dedupe) + ≤64 (过期清理) + k (匹配 watches) + k (命中 inbox) + 1 (meta) ≤ 130`（其中 `k ≤ WATCH_PUSH_FANOUT_MAX = 32`，已于 `PUT /v1/watches/:id` 写入期强校验）；
     - 推送通道明确仅适用于**离散告警 webhook**，不适用于逐笔高频行情流（例如 1 次/秒即 86,400 次/天，`k = 1` 时即使 0 命中、每次也消耗 `1 push_dedupe + 1 watch + 1 meta` 及稳态摊销 `1` 次过期清理，合计 259,200–345,600 次 DO 行写/天，超免费档 10 万行写上限 2.6–3.5 倍）。
   - **公网刷量对 Worker 请求额度的残余风险与重连处置（修订 ADR-059 D10）**：
     - 边缘验签把未授权公网流量对 DO 的消耗压到 **0 次 DO 请求 / 0 行写**，但 Cloudflare 仍会把每一个抵达 `https://byok-watch-<bindingId>.<subdomain>.workers.dev/v1/push/<sourceId>` 的 HTTP 请求（无论合法、公网扫描、伪造签名、过期重放还是超长正文）计入每日 **100,000 次 Worker 请求**免费额度（`CLOUDFLARE_FREE_TIER.workerRequestsPerDay`，`packages/protocol/src/watch.ts:69`，00:00 UTC 重置，超限返回错误 1027）。
     - 若推送 URL 泄漏并遭持续公网刷量，可能耗尽当日 Worker 请求额度并**连带暂停同一 Worker 上的全部拉取与推送监察直至次日 00:00 UTC**（已写入 `inbox` 的命中不丢）。
     - **处置路径**：Owner 在设置中执行**断开并重连**（`WatchService.disconnect` + `WatchService.connect`，`examples/desktop-bot-app/src/host/watch/service.ts:417-426,255-287`），由 Host 生成全新随机 `bindingId`（`:259`）部署新 Worker 脚本 `byok-watch-<bindingId>`（`packages/watch-worker/src/env.ts:35-38`）获得全新 URL、自动从 K8 账本恢复全部未移除 Watch，并在 Cloudflare 控制台删除已泄漏的旧 Worker（`CLOUDFLARE_DISCONNECT_LINKS.workers`，`packages/watch-worker/src/custody.ts:346-353`）后向供应商更新回调 URL。Cloudflare WAF 规则不在 SDK 自动化管理内（Host 只管理自己部署的 Worker 脚本与 secret），用户可按需在自有 Cloudflare 账号中配置。
     - **用量估算与透明披露**：`projectWatchUsage`（`packages/protocol/src/watch.ts:543-570`）仅对拉取 Watch 累加确定性每日检查/行写，新增 `pushWatchCount` 标示不可静态预测的推送 Watch（绝不为推送 Watch 捏造预测次数），并在连接卡、推送确认卡与设置页明示上述 Worker 额度、离散告警定位与泄漏重连路径；同时保留 `BOT_WATCH_MAX = 8`（`:32`）、`cooldown >= 15m`（`:84`）与 `WATCH_INBOX_PER_WATCH = 16`（`:36`）对下游模型 Turn 速率的上界保证（每 Bot 每小时仍至多 32 个命中 Turn）。
4. **零稳态 v1 兼容垫片与干净切代**：
   - **不引入 `kind: 'numeric' | 'event'` 双轨字段**；所有 Watch 都是数值型。
   - **不保留 v1 顶层 `cadence`/`calendar`/`release` 或 `WatchConfig` 顶层可选 `every`/`window` 的兼容别名或双形状解析器**。
   - 签核后的实现 PR 一次性完成切代：更新 `@byok-sdk/protocol/watch`、`@byok-sdk/watch-worker`、`@byok-sdk/bot-collaboration`、`examples/desktop-bot-app` 与 `docs/spec.md`；Worker 模板因 `templateDigest` 变化走 ADR-059 D5 封存切代；K8 账本格式按 ADR-057 D9 升一版且不写迁移器。

### D5. 原则核对、版本影响与实施切片

- **换代顺序**：封存并读空旧代、部署初始封存的新代、恢复全部 Watch、恢复推送与拉取求值。Host 持久化剩余 Watch ID；空的 `restoring` 表示恢复写入已完成，仍待确认 resume，重启后可以重试此幂等操作。
- **唯一事实来源（#3525 修订）**：数值载荷与参数校验仅在 `@byok-sdk/watch-worker/contract`；条件状态机仅有一份实现；时区仅存顶层 `descriptor.tz`；可管理密钥列表（必填 `descriptor.secrets` + 可选 `previousSecret`）由 `@byok-sdk/watch-worker/contract` 单一辅助函数派生；推送防重放仅在 `WatchHub` DO `push_dedupe`；扇出上限 `WATCH_PUSH_FANOUT_MAX = 32` 权威在 `PUT /v1/watches/:id` 写入期（插件 `validateWatchProposal` 镜像前置校验）；命中送达去重与崩溃安全确认仅在 `@byok-sdk/watch-worker/host` 的 `watch.sqlite` + `createWatchHitController`（主键 `(bindingId, generation, seq)`）；验签密钥仅由 custody 进程经 `cf` 写入与删除。
- **合约、线协议与存储版本影响（基于 `main@730c5a1d5`，当前发布 train `0.48.0`，`packages/protocol/package.json:3`）**：

  | 合约 / 版本锚点 | `main@730c5a1d5` 现状 | 本 ADR 变更 | 理由 |
  |---|---|---|---|
  | `WATCH_INBOX_PROTOCOL`（`packages/protocol/src/watch.ts:30`） | `1`（`watch-inbox.v1`） | **保持 `1`**（见 O5） | `WatchInboxHit`（`:802-812`）、`inbox`/`ack`/`doorbell`/`seal`/`resume` 与 `parseWatch*`（`:930-996`）逐字节不变；`status` 复用 `usage.checks`/`rowWrites`，`nextCheckAt` 已允许 `null`（`:834,976`），保障 `upgrade_needed` 期无缝封存读空旧 v1 Worker |
  | `WatchSourceDescriptor` / `WatchConfig` / `WATCH_ROUTES` / `WatchRouteErrorCode`（`packages/protocol/src/watch.ts:115-166,778-790,895-897`） | 仅拉取；无 `/v1/push` 与 `watch_push_fanout_limit` | **破坏性切代**（同 train 发布） | 顶层 `tz` + `channel`（`do_alarm_pull` \| `signed_vendor_push`）、推送禁 `every`/`window`、新增 `/v1/push`、推送错误码与 `pushWatchCount`；同步更新 `api-surface/*.d.ts`、`api-surface/entries.json`、`README.md` closure 预算与 `packages/client/upgrade-manifest.json` |
  | `BOT_TURN_OUTCOME_CONTRACT`（`packages/protocol/src/bot-turn-outcome-contract.ts:11`） | `'bot-turn-outcome.v3'`（#2856，ADR-057 D11） | **不变** | Watch 的建立与改动仍走确认卡；`watch` Turn 片段按 ADR-059 D7：回复、`ask_user`、`open_thread`、`status_note` |
  | `INPUT_PREPARATION_WIRE_VERSION`（`packages/protocol/src/capability-constants.ts:12`） | `9` | **不变** | 不涉及 daemon 任务准备线协议 |
  | K8 账本格式 `K8_FORMAT`（`packages/bot-collaboration/src/compaction.ts:30`） | `8`（#2856 落地后为 `9`） | **在落地时的当前值上加 1**（#2856 先合入则为 `10`；无迁移器） | 持久化的 `Watch.config`（`watches.rows`、`watches.checks`、`Card.watch.config`）与 `WatchCard.preview` 形状变更；沿用 ADR-057 D9 / ADR-059 D12，旧账本以 `host_store_format_unsupported` 拒开 |
  | `WatchHub` DO 迁移标签 `WATCH_HUB_MIGRATION_TAG`（`packages/watch-worker/src/env.ts:13`） | `'v1'` | **不变** | `WatchHub` 已是 SQLite DO 类；`push_dedupe` 随新 `templateDigest` 在新一代实例 `<bindingId>:<generation+1>` 建表，走 ADR-059 D5 封存切代，不做 DO 迁移 |
  | 桌面 Host SQLite `SCHEMA_VERSION`（`examples/desktop-bot-app/src/host/store/store.ts:25`） | `12` | **不变** | `bot_connectors` 表（`:80-81`）只存每 Bot 连接开关，不存 Watch 配置或密钥 |
  | 桌面绑定记录 `watch-binding.json` `schemaVersion`（`examples/desktop-bot-app/src/host/watch/binding.ts:58`） | `1` | **保持 `1`** | 验签密钥与轮换槽共用 `secretsInWorker`；现有 `restoring` 数组允许为空，表示待确认新代 resume |
  | 桌面 Bridge `BRIDGE_VERSION`（`examples/desktop-bot-app/src/bridge/protocol.ts:28`） | `22`（#2856 落地后递增） | **在落地时的当前值上加 1** | `WatchView`（`examples/desktop-bot-app/src/host/watch/types.ts:44-65`）展示推送端点 URL、可选轮换槽与推送用量提示；`WatchMethods`（`examples/desktop-bot-app/src/bridge/domains/watch.ts:13-36`）新增 `watch.deleteSecret` 清除退役 `previousSecret` |

- **签核后计划切片**：
  1. **切片 1（`@byok-sdk/protocol/watch`）**：拆分 `WatchSourceDescriptor.channel`（含 `WatchPushAuthDescriptor` 全局公钥强制收件方绑定与独立 `previousSecret`）、`WatchConfig`（pull/push 判别）、顶层 `tz`、上移纯 `stepCondition`、导出可管理密钥汇总辅助函数、更新 `checkWatchCatalog`/`checkWatchConfig`/`watchConfigSchema`/`projectWatchUsage`/`analyzeWatchUpgradeImpact`（推送跳过 `nextWatchCheck`）、扩充 `WATCH_ROUTES` 与 `WatchRouteErrorCode`（含 `watch_push_fanout_limit`）并更新 `api-surface` 与 `docs/spec.md`。
  2. **切片 2（`@byok-sdk/watch-worker`）**：拆分 `WatchSourceBinding`（`jsonNumberPullChannel` + `WatchPushChannel` + WebCrypto HMAC-SHA256 / Ed25519 / ECDSA-P256 验签与收件方绑定原语，禁用远程 JWKS）、扩展 `routes.ts` 第三类 `vendor_push`、边缘验签管线、`WatchHub` `push_dedupe` 表（`expires_at = Math.max(receivedAt, verifiedTs) + replayWindowSec * 1000`）、`PUT /v1/watches/:id` 写入期 `409 watch_push_fanout_limit` 校验、`#ingestPush`（含 `sealed` 拒收、重放与扇出测试）、`schedule` 适配 `inbox_full` 恢复，以及在 custody（`@byok-sdk/watch-worker/custody`，见文首 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856) 对齐说明：Cloudflare 登录、Worker 部署与 secret 写入/删除已全面切换为厂商 `cf` CLI custody，取代直连 REST API Token 调用）中经 `cf` 补齐 `deleteWatchSecret`。
  3. **切片 3（`@byok-sdk/bot-collaboration` 与 `examples/desktop-bot-app`）**：适配无 `every`/`window` 的推送 Watch 卡片预览（跳过 `/v1/dry-run`）、`proposeWatch` 扇出前置校验与 `ContextPack`、更新 `sources.ts` 迁移至解耦构造器、在 `byok-cloudflare-custody` 增加 `delete_secret` 与 Bridge `watch.deleteSecret`（`BRIDGE_VERSION` 当前值加 1）、在 Settings › Cloudflare 展示推送源 URL / 轮换槽 / 推送用量与重连处置声明、`K8_FORMAT` 在当前值上加 1 并补齐端到端测试。

## 3. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| 所有 `WatchSource` 必须声明封闭 `params` 与有限数值提取契约，禁止把任何外部自由文本写入 `WatchHit`、`inbox` 或 `watchRequest` | 外部不可信文本无法注入 Bot 提示词或驱动设备端工具执行（ADR-059 D2、2026-10-28 红线） | 下游需要把外部文本消息（IM、工单、邮件、评论）接入 Bot 时，走 Host IM 适配器（`docs/host-im-adapter.md`），而不是 Watch 推送通道 |
| 供应商推送必须先在用户 Worker 边缘完成密码学验签、时间戳窗口校验与（全局公钥的）已签名收件方绑定，再转发至 `WatchHub` DO；禁止跳过验签、禁止无签名/静态令牌、禁止入站拉取远程 JWKS、禁止依赖 URL 保密性、禁止向桌面 Host 开放入站端口 | 未授权互联网流量消耗 0 次 DO 请求/行写与 0 次出站 SSRF 子请求；防止同供应商跨租户重放；桌面端维持零入站端口与 loopback 非认证边界（`docs/spec.md:36-58`） | 下游接入自定义行情或指标供应商时，用 WebCrypto `hmac-sha256` 或 `ed25519`/`ecdsa-p256`（全局公钥在模板静态钉死 `kid` 并强制签入收件方绑定，未绑定在构造/建 Watch 期拒收）实现 `WatchPushChannel` 并注册到 `createWatchWorker`，由 Owner 在供应商后台配置 Worker 的 `https://.../v1/push/<sourceId>` 回调地址；不支持密码学签名的供应商走 `do_alarm_pull` |
| 供应商验签密钥与收件方绑定密钥只能由 custody 进程经 `cf` 写入或移除，且命名不得以 `BYOK_WATCH_` 开头；必填密钥列在 `descriptor.secrets`，可选 `previousSecret` 槽位独立声明在 `channel.auth`；密钥严禁流入 Host 内存、账本或模型 | Host 或模型受损时无法窃取供应商验签密钥伪造推送，也无法触碰模板系统密钥（ADR-058 D5）；`checkedConfig` 不会因未配置可选轮换旧槽而误拦正常建卡 | 下游在 `descriptor.secrets` 声明必填密钥名、在 `channel.auth.previousSecret` 声明可选轮换槽，由 Settings 页面的 custody 表单收集并下发；密钥轮换结束后调用 `deleteWatchSecret` 清除 `previousSecret` |
| 推送去重必须在 `WatchHub` DO 进入 `stepCondition` 前通过确定性 `dedupeKey` 与有界 `push_dedupe` 表（`expires_at = Math.max(receivedAt, verifiedTs) + replayWindowSec * 1000`）完成，禁止修改 `watch-inbox.v1` 线协议或在 K8 层做推送去重 | 供应商 webhook 重试（含正向时钟偏斜下的重放）不会污染 `sustain`/`previous`/`cooldown` 状态机，且 `watch-inbox.v1` 与 Host `WatchInboxReader` 零破坏 | 下游在 `WatchPushChannel` 中为稳定事件 ID 供应商声明 `vendor_event_id` 并提取签过名的事件 ID；无稳定 ID 时声明 `canonical_payload_hash` 使用规范数值元组哈希 |
| 同一 `(sourceId, params)` 的推送扇出上限 `WATCH_PUSH_FANOUT_MAX = 32` 必须在 `PUT /v1/watches/:id` 写入期以 `409 watch_push_fanout_limit` 强校验，禁止在推送求值期静默截断 | 单次推送恒在 10 ms CPU 与 ≤ 130 行写内评估全部匹配 Watch，且绝不静默漏报第 33 条 Watch | 下游在建卡期（插件 `validateWatchProposal`）与写入期（Worker `#put`）统一向上限对齐，超限时向 Owner 明确报错而非静默丢弃 |
| `WatchHub` 在封存或等待恢复时必须以 `503 generation_sealed` 拒收推送且不写 `push_dedupe`/`inbox` | 旧代 `latestSeq` 严格冻结，新代恢复全量 Watch 后才接受事件（ADR-059 D5） | Host 写回全部 Watch 后调用 `resumeWatchGeneration`；供应商按 webhook 5xx 重试策略重投，下游测试覆盖封存、新代恢复和重试送达 |
| 推送 Watch 仍必须通过 `stepCondition`、`cooldown >= 15m` 与 `WATCH_INBOX_PER_WATCH = 16`，命中 Turn 经通用 `authority: 'bot'`（`coalesce: false`）送入主线程 `main` | 每 Bot 模型调用速率与 DO 收件箱存储始终有界，外部推送无法直接触发效应动作（ADR-059 D7、D8） | 需要单次推送即提醒的下游把 `sustain` 设为 `1` 并设定适当阈值与 `cooldown`；命中后可由 `main` 回复、`ask_user` 或 `open_thread` 展开分析，任何外部写操作受 ADR-058 确认卡约束 |
| 不得为兼容 v1 而在 `WatchSourceDescriptor` 或 `WatchConfig` 保留顶层可选 `cadence`/`every`/`window` 或新增 `kind` 字段 | 单一配置权威，杜绝「推送 Watch 带无效轮询周期」或「拉取源缺日历」的非法混合状态 | 下游模板升级时一次性把 `jsonNumberSource(desc, spec)` 迁移为 `do_alarm_pull` 通道绑定，并随新 `templateDigest` 走标准封存切代 |

## 4. 否决的备选方案

| 备选方案 | 否决理由 |
|---|---|
| **在 `WatchConfig` 新增 `kind: 'numeric' \| 'event'` 分支** | 把「载荷类型」与「传输方式」混为一谈；`event` 名称会诱导后续塞入非数值自由文本载荷，且引入双套配置与校验权威 |
| **保留 v1 顶层 `cadence`/`calendar`/`every`/`window` 为可选字段以兼容旧配置** | 形成双权威与非法中间态（推送 Watch 带 `every`，或拉取 Watch 漏 `calendar`），违反零稳态兼容垫片原则 |
| **把供应商验签放进 `WatchHub` DO 内执行** | 互联网任意扫描或伪造请求都会唤起 DO，直接烧光用户每日 100,000 次 DO 请求免费额度；放在 Worker 边缘可在 0 DO 成本下拒收 |
| **接受无签名、静态 Bearer/Query Token，或在入站时在线拉取远程 JWKS / 放行未绑定收件方的全局供应商公钥** | 静态令牌无正文完整性与防重放；入站拉远程 JWKS 引入 SSRF 与子请求/CPU 放大；未绑定收件方的全局公钥允许同供应商跨租户重放 |
| **把可选轮换旧槽 `previousSecret` 放进 `descriptor.secrets`，或尝试用空串调用 `putWatchSecret` 清空** | `checkedConfig`（`packages/bot-collaboration/src/rules/watches.ts:137-139`）要求 `source.secrets` 全部就绪，会阻断正常建卡；`putWatchSecret`（`packages/watch-worker/src/custody.ts:301`）拒绝空串且模板升级保留 `secret_text`，必须独立槽位并经 `cf` 补齐 `deleteWatchSecret` |
| **在 `#ingestPush` 运行时静默截断超过 32 个匹配 Watch 的扇出** | 第 33 条 Watch 会静默漏报；在 `PUT /v1/watches/:id` 写入期以 `409 watch_push_fanout_limit` 失败关闭才是无静默丢失的正确边界 |
| **在 SDK 中自动化管理 Cloudflare WAF 抵御推送 URL 公网刷量** | WAF 是账号级防护，不属于 Host 管理的 Worker 脚本与 secret，SDK 不代管；改为在用量声明中披露公网请求计入每日 10 万次 Worker 额度，泄漏时通过断开重连更换 `bindingId` URL 处置 |
| **供应商 webhook 直连桌面 Host 或经云端中继再推给桌面** | 桌面 `listenLoopback` 不是认证（`docs/spec.md:36-58`）；离线时设备不可达；与 ADR-059 D6「仅出站读收件箱」直接冲突 |
| **把 `dedupeKey` 塞进 `WatchInboxHit` 留给 Host K8 去重** | 破坏 `watch-inbox.v1` 固定线协议；更致命的是供应商重试会先在 DO 里二次驱动 `stepCondition`，导致 `sustain` 提前命中、`previous` 变成当前值（`changes`/`pctMove` 失效） |
| **使用 Cloudflare KV 或 Cache API 做推送重放去重** | KV 免费档每天仅 1,000 次写入，远不足以支撑推送去重；Cache API 跨节点非强一致，无法阻止并发重试双写 |
| **允许推送携带供应商告警短文本写入 `WatchHit.note` 并展示给模型** | 直接重开 AiphaBee 于 2026-10-28 关闭的「外部正文驱动本机 Bot」提示词注入面 |

## 5. 不在本 ADR 内

- 外部自由文本触发（邮件、RSS、社媒帖子、网页正文、新闻摘要）或文本匹配条件 `matches`。
- Slack、GitHub、Linear 等协作平台事件（继续归属 `docs/host-im-adapter.md`）。
- Topology H 云端 Host 支持（ADR-059 D6 已推迟至单独 ADR）。
- 具体商业行情供应商的协议适配实现（例如某家券商/行情商的专有 webhook 头部格式，属于下游模板仓库而非公版 SDK）。
- 在 SDK 内自动化配置 Cloudflare WAF 规则（账号级防护，不属于 Host 管理的 Worker 脚本与 secret，由用户按需在其自有账号管理）。
- `watch-inbox.v2` 线协议升级或 UI 侧历史走势图。

## 6. Owner 裁定记录（O1–O7，2026-12-07）

Owner 于 2026-12-07 书面签核以下 7 项全部按「建议」列裁定（实现按 D5 的切片执行）：

| # | 待裁定问题 | 建议 | 备选与影响 |
|---|---|---|---|
| O1 | `@byok-sdk/watch-worker` 公版 SDK 的验签范围：是否同时提供通用的 WebCrypto `hmac-sha256`（共享密钥）与 `ed25519`/`ecdsa-p256`（模板静态钉死公钥、禁用入站远程 JWKS、全局公钥强制已签名收件方绑定，否则构造/建 Watch 期拒收）原语 + 可插拔 `WatchPushChannel` 接口，明确拒绝无签名与静态 Bearer/Query Token，且不硬编码具体商业供应商？ | **建议采纳**：覆盖主流对称与现代非对称供应商且保持零 SSRF、零跨租户重放，同时与 ADR-059 D5「SDK 仅自带通用 `json-number` 参考源」一致，具体商业供应商私有头格式留在下游模板 | 备选是首版只实现 `hmac-sha256`、等首个非对称供应商出现再补公钥原语；或放行静态令牌（会丧失正文完整性与防重放，不建议）。影响 D1、D2 |
| O2 | 供应商 webhook 验签密钥轮换：采用单密钥槽（切换瞬间短时 401）还是双槽（必填 `currentSecret` 在 `descriptor.secrets`，可选 `previousSecret` 独立声明于 `channel.auth` 不被 `checkedConfig` 强求）并补齐 `deleteWatchSecret`？ | **建议采用双槽 + `deleteWatchSecret`**：均由 `byok-cloudflare-custody` 管理（`putWatchSecret` + 新增 `deleteWatchSecret` / `delete_secret` / Bridge `watch.deleteSecret`），边缘恒时先验 `currentSecret` 再验 `previousSecret`，轮换完成后显式删除 `previousSecret` | 备选是单槽覆盖写入（无需新增 `deleteWatchSecret` 与 Bridge 升版，但切换瞬间可能有短暂 401，依赖供应商重试）。影响 D1、D2、D5 |
| O3 | `signed_vendor_push` 源在 `watch_create`/`watch_update` 建确认卡时无法主动拉取，应如何处理 ADR-059 D9 的试跑（`/v1/dry-run`）与升级影响分析？ | **建议跳过实时拉取、不造假读数**：`POST /v1/dry-run` 拒绝推送配置（`400 watch_dry_run_unsupported`）；Host 校验 `checkWatchConfig` 与必填 `descriptor.secrets` 均为 `in_worker`（不要求可选 `previousSecret`，缺失则报 `watch_secret_missing:<name>`），确认卡展示推送端点 URL、密钥就绪状态与推送用量声明；`analyzeWatchUpgradeImpact` 对推送源跳过 `nextWatchCheck` | 备选是允许传合成样本值跑 `/v1/dry-run`，但合成值容易让 Owner 误以为是真实行情。影响 D1、D2、D5 |
| O4 | 推送 Watch 是否全部复用现有 7 种数值条件状态机（允许 `sustain: 1` + 必填 `cooldown >= 15m`），还是新增「每次推送必命中」的无条件操作符？ | **建议严格复用现有 7 种条件，不加新操作符**；允许 `sustain: 1` 且要求所有源声明顶层 `tz` 以便 `pctMove`/`day` 与 `watchTime` 单一求值 | 若供应商推送已预过滤阈值，Owner 设对应 `gt`/`lt`/`changes` 与 `sustain: 1` 即可，无需维护第二套触发语义。影响 D1 |
| O5 | `GET /v1/status` 的用量统计是否把已受理的推送评估计入现有 `usage.checks`（写入计入 `usage.rowWrites`）以保持 `watch-inbox.v1` 零改动，还是升版至 `watch-inbox.v2` 拆分推送计数？ | **建议保持 `watch-inbox.v1` 零改动**，将推送评估计入 `usage.checks`、`usage.alarms` 仅计 DO alarm；待真实消费者需要独立推送遥测时再另立 ADR 升 v2 | 换代期旧 Host 与新 Worker 线协议完全兼容，零联调成本。影响 D3、D5 |
| O6 | 重放窗口与去重表边界：`replayWindowSec` 允许范围 `[60, 3600]`（默认 `300` s）、`maxClockSkewSec` 允许范围 `[5, 300]`（默认 `60` s）、`push_dedupe.expires_at = Math.max(receivedAt, verifiedTs) + replayWindowSec * 1000`、单 Hub 上限 `WATCH_PUSH_DEDUPE_MAX = 2048` 行、单次惰性清理 `≤ 64` 行，是否满足目标供应商的重试跨度？ | **建议采纳上述有界默认值与正向时钟偏斜闭隙公式**，并由各推送源描述符在 `[60, 3600]` 内按供应商重试策略静态声明；满表时以 `503 push_dedupe_full` 失败关闭 | 既覆盖主流 webhook 5–60 分钟重试窗口并消除正向时钟偏斜下的重放空隙，又锁死单次调用 SQLite 行写与 DO 内存/存储上限。影响 D1、D2、D4 |
| O7 | 单条签名推送的扇出上限（`WATCH_PUSH_FANOUT_MAX = 32`）与公网刷量残余风险：是否在 `PUT /v1/watches/:id` 写入期即以 `409 watch_push_fanout_limit` 强校验（绝不运行时截断），且公网刷量对每日 10 万 Worker 请求额度的残余风险由「用量声明 + 断开重连换 `bindingId` URL」处置而非 SDK 管理 WAF？ | **建议采纳**：写入期强校验（并镜像到 K8 `proposeWatch`）保证单次推送恒在 10 ms CPU / ≤ 130 行写内完整评估全部匹配 Watch；0 匹配或全 `inbox_full` 返 `200` 且 0 行写；公网刷量通过诚实披露与断开重连换 `bindingId` URL 处置，不越权申请 Cloudflare WAF 权限 | 避免第 33 条 Watch 静默漏报与未订阅/满箱重试风暴，同时SDK 只管理自己部署的 Worker 脚本与 secret。影响 D2、D4 |
