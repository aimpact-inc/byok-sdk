# BYOK SDK 二期提案与验证依据

用户应当能在没有桌面窗口时继续运行自己的 Bot。重启后，已完成的报告仍能打开，保存结果未知的报告不会被自动再建一份。历史增长后，打开线程和继续研究的成本应当可以测量、解释和控制。

建议先验证一条无头 Personal Host 路径，并行处理两类恢复问题并测量长历史。设计、依赖和验收进度以 [#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322) 及子 Issue 为准。本文记录取舍依据，不改变[产品规格](../spec.md)、[ADR-0088](../adr/ADR-0088-sdk-capability-extensions.md) 或原 [#3161](https://github.com/aimpact-inc/byok-sdk/issues/3161) 的验收范围。

核对基线为 [main 80bbd0d09](https://github.com/aimpact-inc/byok-sdk/commit/80bbd0d09)。[已发布的 0.56.0](../releases/v0.56.0.md) 对应 `4876ba090`、Wire v9、桌面 HostStore schema 19 和 Bridge 34。取样时 main 的 [Bridge](../../examples/desktop-bot-app/src/bridge/protocol.ts) 已到 35。后续分别评估桌面库、K4/K8 格式、Switch、Bridge、包导出和 Wire 的变化。

## 第一批的四个问题

### R2 · 两个产品能否删掉同一份装配代码？

[Desktop 装配入口](../../examples/desktop-bot-app/src/host/compose.ts) 同时引用 client、server、协作包和产品服务。[协作包](../../packages/bot-collaboration/package.json) 已经依赖前两者。把完整组合放进 server 会引入反向依赖。按[产品方向 S3](../product-direction.zh-CN.md#s3-重构取舍)，先试验现有包的独立子路径。

| 消费者需要什么 | 候选组合 | 验收重点 |
| --- | --- | --- |
| 单 Agent 执行、取消、恢复 | 现有 server 与 client | 检查依赖图，使用者无需引入 K8 |
| 完整个人 Bot、Thread、审批和 Routine | 试验 `@byok-sdk/bot-collaboration/personal-host` | Linux 无 GUI 启停、审批、重启及到期任务读回 |

子路径尚未发布。窗口、托盘、PDF、浏览器、产品账号和厂商连接器留在消费端，通过组合入口提供需要的服务。服务缺失只影响依赖它的工作。远程监听和无人值守凭据各自验收。

[AiphaBee 固定样本](https://github.com/Ancienttwo/aiphabee/blob/acbd9beadc95c3fb49066d3339255da2b5562d37/desktop/UPSTREAM.json) 跟随 v0.56.0。`changed` 中以 `src/host/` 开头的键共 6 个，含测试。这个数只衡量记录的修改路径。用 Desktop 与 AiphaBee 实际删除的共用逻辑、仍需保留的产品差异和故障后读回决定是否公开。若现有子路径无法隔离依赖，再评估独立包的收益和发布成本。

验证结果见 [#3323 证据](2026-12-19-personal-host-3323.md)：内部模块已可运行，Desktop 与 AiphaBee 能删同一段装配代码，但要先定公开子路径才能落地。

### R3a 与 R6a · 两种写入的失败点有何区别？

| 中断位置 | 可以控制的边界 | 重启后的验收 |
| --- | --- | --- |
| SaaS 终态已经提交，产物引用未全部写入 | 同库 Postgres 事务 | 胜出终态和应保护的引用一起可见，重复结算不增加计数 |
| 厂商已创建文档，本机尚未记录回执 | 外部请求前的本地意图及事后核对 | 只认领可证实的结果，无法确定时显示待核对，阻止自动重写 |

**SaaS。** [PostgresSaasHostStore](../../packages/cloud-dataplane/src/stores/saas-host.ts) 的 `putReceipt` 和 `settleReceipt` 均可能在 `#upsertReceiptRow` 提交后、`#pinCommittedArtifacts` 完成前中断。[syncTenantOutcome](../../packages/cloud/src/composition/saas-host.ts) 对相同终态直接返回。这是已定位的代码窗口，尚无实际数据丢失的证据。

优先验证在同一连接上提交 `saas_host_execution_receipt` 和必要的 `object_reference`。[对象存储](../../packages/cloud-dataplane/src/stores/core/objects.ts) 的 `addReference` 自己开事务并锁住 manifest。直接在外层事务里调用它不能保证原子性。应复用锁、状态校验和计数逻辑，另验旧记录修复。对象存储网络请求留在事务外。先做实库中断与双实例竞争验证，不等待完整 CloudBotHost。

**外部保存。** [CLI 保存入口](../../examples/desktop-bot-app/src/host/cli-connectors/service.ts) 在厂商操作返回后才调用 `artifacts.put`。从 `examples/desktop-bot-app` 运行以下定向测试。

```sh
bun run test src/host/cli-connectors/s4-recovery.test.ts -t 'records exact schema-18 replay duplicate'
```

在 `88f1d8322` 上两例通过，另十例未选中。[测试](../../examples/desktop-bot-app/src/host/cli-connectors/s4-recovery.test.ts) 名称沿用旧版本，实际断言重新打开 schema 19 后，同账号出现两份远端文档。使用真实 SQLite 与模拟 CLI。通过表示复现了问题。

[钉钉实测](https://github.com/aimpact-inc/byok-sdk/issues/3166#issuecomment-7764797368) 中，创建后首次列举 6/6 可见，同名创建得到不同 nodeId，移出文件夹后零命中。零命中无法证明未执行。飞书用户登录仍受组织策略 21001 限制。按[既有裁定](https://github.com/aimpact-inc/byok-sdk/issues/3166#issuecomment-7688809810)，两家真实回读及现有表不足的证据齐备后再评估下一次格式变化。离线验证可先行，扩展不能自行批准重试。

### R1a · 只改一个字段的成本如何随历史增长？

在 `88f1d8322` 的 Node 24.22.1 环境，以 [HostLedger](../../packages/server/src/execution-core/ledger.ts) 本地构建进行一次探索性测量，核对了 source map 中的 ledger.ts。每组使用独立临时 SQLite 文件，application.rows 为 `{i, text}` 数组，text 为 1,024 个 ASCII 字符。先读 snapshot，再在同步事务中翻转 application.view。各预热 5 次、采样 30 次，升序取第 15 和 29 个样本。未配置 projection 限额。

| 记录数 | JSON 字节 | Snapshot P50 | 事务 P50 | 事务 P95 |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 104,467 | 0.087 ms | 0.268 ms | 0.339 ms |
| 1,000 | 1,044,067 | 0.742 ms | 1.995 ms | 2.577 ms |
| 5,000 | 5,224,067 | 4.603 ms | 11.280 ms | 13.194 ms |

这组数据只显示全量 JSON 的规模效应，真实 K8 长历史的实测见 [#3324 报告](2026-12-19-3324-hostledger-long-history.md)。下一步固定活跃工作量，用真实 K8 已读、卡片结算和 Turn 提交分离规则扫描、序列化、WAL 与 checkpoint 成本。若扫描仍占主要耗时，单独减少写入行数不会解决读取问题。

R1b/c 可评估现有同事务 `host_application_row` 的适用性，先核对过期、身份退役、归档、[Switch](../../packages/bot-collaboration/src/switch.ts) 和格式拒读。每个实体只能有一份可写权威。全量组装和 Proxy 跟踪均不能直接证明事务成本只随变更行数增长。

## 下一批可独立验证的两件事

**R7a · 研究历史。** [Host 配置](../../packages/bot-collaboration/src/host-config.ts) 分开设置指令、上下文、条数和 handoff 预算。[ContextPack](../../packages/bot-collaboration/src/rules/context.ts) 已有 fresh 摘要和 resume 增量。用同一任务分别比较未缓存输入、缓存命中、检索往返、总输入和早期证据准确率。先测同线程只读检索，按 [ADR-0057 D7](../adr/ADR-0057-bot-threads.md) 保留隔离。父线程背景、转发和报告只能沿用已获准的内容，同 Root 不授予兄弟线程原文读取权。

**R5a · agy 多目录。** [1.5.30 实测](2026-12-17-2874-agy-acp-approvals.md) 在 macOS arm64 上确认两种 ACP 进程模式均保留主 cwd 并读取附加目录，普通 CLI 改变了 cwd。五组审批探测均收到零次权限请求。[SDK 启动路径与 1.5.25 实测](2026-12-19-3328-agy-resource-folders.md)确认最低版本同样保留 cwd，但跳过权限模式下 `--add-dir` 不改变可读范围，也不能撤销目录。原生工具拦截仍由 [#2874](https://github.com/aimpact-inc/byok-sdk/issues/2874) 跟踪。

## 哪些证据会改变后续顺序？

| 议题 | 继续投入的条件 |
| --- | --- |
| R4 启动与搜索 | 分开统计直接 stdio 和[网关复用](../../packages/client/src/daemon/task-runner/offer-runtime.ts)路径的进程数及首次调用延迟。桌面 16 个名额按 toolset 计。复用 [MCP Hub](../../packages/client/src/mcp/hub/index.ts)，按[运行时证据](../../packages/client/src/daemon/search-runtime-evidence.ts)扩展认证。 |
| R5 授权与提问 | MCP 调用授权、原生工具拦截、只读协调和结构化提问分别验证。远程回答须核对任务、代次、请求 ID 和回答者，验证过期、重启及双端竞答。 |
| R8 记忆 | 先测 [Dream](../../packages/bot-collaboration/src/dream.ts) 等待与让路，再试快照和短提交，验证冲突及多文件中断。笔记索引可从原文件重建。跨租户迁移另行审查显式授权、加密与摘要重绑定。 |
| R10 测试 | [入口清单](../../api-surface/entries.json) 的 4,379,060 B 是预算。按[检查器](../../scripts/api-surface/entry-closure.mjs)测得本地 bot-collaboration/testing 构建的工作区 normalized 闭包为 3,990,266 B，排除第三方字节，实际静态第三方列表没有 Vitest。先量分离[向量和本地 Host](../../packages/bot-collaboration/src/testing.ts)的收益，再公开复用过的故障场景。 |
| R3 托管与 VPS | 真实租户验证身份托管、隔离、撤权、恢复和可删除的示例代码后，再决定 Hosted K8 稳定接口。用户自管 VPS 仍属 Personal Host，需另验进程监管、凭据、配对与升级。 |
| R9 唤醒与流 | [0.44.0 已移除常驻监听](../releases/host-upgrade-0.44.0.md)。先验证[任务游标](../../packages/server/src/task-events.ts)、草稿断点与取消终态补读。有常驻多实例消费者和延迟证据才重议 LISTEN，保留断线补读。[Hyperdrive 不支持 LISTEN](https://developers.cloudflare.com/hyperdrive/reference/supported-databases-and-features/)。 |
