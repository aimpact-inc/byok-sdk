# BYOK SDK 重构方案 · 六个 Sprint

[父任务 #3161](https://github.com/aimpact-inc/byok-sdk/issues/3161) · [ADR-0088](adr/ADR-0088-sdk-capability-extensions.md) · [产品方向 S7](product-direction.zh-CN.md#s7-社区扩展) · [现行接口](spec.md#host-extension-seams-without-a-plugin-api-1846) · [六个 Sprint](#六个-sprint)

**2026-12-14 同步。S1 已完成（`#3147`/`#3148` 均已关闭）；S2 上游 Windows SEA 修复已合入并回移下游验证通过（Windows 3/3 全绿），`#2628` 9 个共享行情工具与 2 项品牌测试已在下游 `#2651` 通过 CI 5/5（仍未合并切版）；S3 离线验收完成；S4 离线完成、真实账号受外部组织策略阻塞已暂缓，公开扩展面与 `#3172` 剩余 PDF 脱敏已收口；S5 仓内双 Host 实现与离线验收完成（真实外连中继待下游联调）；S6 已完成 W12 两轮盲测、W12 公开扩展缺口收口（`#3211`）及 W13 四条基线与回退演练（[W13 实证](researches/2026-12-14-3167-w13-baseline-and-rollback.md)），当前标桌面模板预览（待 W12 Run 3 外部盲测复验与下游切版联调）。** [v0.53.0](https://github.com/aimpact-inc/byok-sdk/releases/tag/v0.53.0) 由 [#3173](https://github.com/aimpact-inc/byok-sdk/pull/3173) 合入 [`9112149e8`](https://github.com/aimpact-inc/byok-sdk/commit/9112149e82a60f954e62b108e9002070e8d226b8)，含 [#3176](https://github.com/aimpact-inc/byok-sdk/pull/3176) 的 NSH Design。AiphaBee 用同一版的包、模板与契约只切一次，本次继续固定 0.53.0、schema 18、Bridge 31，不引入 schema 19（见[版本契约对照](#版本契约对照)）。[S3–S4 证据](researches/2026-12-13-3166-s3-s4-evidence.md)已随 [#3193](https://github.com/aimpact-inc/byok-sdk/pull/3193)（[`35664e4`](https://github.com/aimpact-inc/byok-sdk/commit/35664e48fe06a81c022c835082e7d14d30726a28)）与 [#3208](https://github.com/aimpact-inc/byok-sdk/pull/3208)（[`6f219ab`](https://github.com/aimpact-inc/byok-sdk/commit/6f219abf5154a489e73a1dcbc2a4054eb6b4535e)）合入 `main`，扩展公开面与非金融扩展缺口已随 [#3202](https://github.com/aimpact-inc/byok-sdk/pull/3202)（[`b1a5415`](https://github.com/aimpact-inc/byok-sdk/commit/b1a5415f9d0abd4b8c338a5eb5bf89e3f0bba1cb)）、[#3210](https://github.com/aimpact-inc/byok-sdk/pull/3210)（[`1319867`](https://github.com/aimpact-inc/byok-sdk/commit/131986737892f1d3ee8e410252bb22ce426f90c3)）与 [#3211](https://github.com/aimpact-inc/byok-sdk/pull/3211)（[`e9e47cb`](https://github.com/aimpact-inc/byok-sdk/commit/e9e47cbafb3c5d73cbb637d0b80f9c8f652cb746)）合入。

## 进度与缺口

| 工作 | 已有证据 | 下一份验收证据 |
| --- | --- | --- |
| 0.53 集成与行情装配（S1 已完成） | [#3168](https://github.com/aimpact-inc/byok-sdk/pull/3168) 已合入，[#3163](https://github.com/aimpact-inc/byok-sdk/issues/3163) 和 [#3164](https://github.com/aimpact-inc/byok-sdk/issues/3164) 已关闭。[#3177](https://github.com/aimpact-inc/byok-sdk/pull/3177) 修复 Windows K8 测试等待，未放宽断言。[#3207](https://github.com/aimpact-inc/byok-sdk/pull/3207)（[`bcf12d2`](https://github.com/aimpact-inc/byok-sdk/commit/bcf12d29db38eec62cc53bc9bb9932ee1206dee6)）完成[真实模型复核](researches/2026-12-14-3147-3148-real-model-recheck.md)：[#3147](https://github.com/aimpact-inc/byok-sdk/issues/3147) 已关闭（`codex` `high`/`medium` 各 `0/14` 重复拉取、`claude` `2/2` 单次 `snapshotId` 重试恢复），[#3148](https://github.com/aimpact-inc/byok-sdk/issues/3148) 卡片周期数字拒答率由 `10.3%` 降至 `0.9%`；[#3222](https://github.com/aimpact-inc/byok-sdk/pull/3222)（[`82dabf3`](https://github.com/aimpact-inc/byok-sdk/commit/82dabf3919d0c6b8b96c0674453e493c7b11dbce)）以四重硬守卫关闭 `#3148`（仅放行金融时序卡 `own_binding` 精确绑定周期长度，不放松 `cited` 叙述与非金融目录） | [发布核验](#发布核验与下游接入)已对齐 10 个正式包和标签。保留首轮失败记录（`pi` DeepSeek 第二轮超时标未测） |
| 桌面打包与下游 [#3165](https://github.com/aimpact-inc/byok-sdk/issues/3165)（S2 · Windows 打包与 9 工具切流已通，待下游切版决策） | [正式包复验](researches/2026-12-13-3165-aiphabee-cutover.md#published-packages-and-tag)。下游预检列出 26 项待迁移。上游 Windows SEA `bundle-host.mjs` 修复已随 [#3198](https://github.com/aimpact-inc/byok-sdk/pull/3198) 合入 `main`（[`6382745`](https://github.com/aimpact-inc/byok-sdk/commit/63827454d8082f6f79c3a09fc6736f833bea1554)），回移至 AiphaBee [#2649](https://github.com/Ancienttwo/aiphabee/pull/2649)（`6bdcd2e0`）；集成 run [`49152082598`](https://github.com/Ancienttwo/aiphabee/actions/runs/49152082598) 中 **Windows 3/3 全绿**（macOS `app`/`nsh-test` 与签名 DMG 安装通过，仅打包 Host smoke 因 `kito-mini-desktop` `scratchRoot` 残留失败；Linux 三项受账单限制未调度，代码已有交叉绿证）。下游 [#2651](https://github.com/Ancienttwo/aiphabee/pull/2651)（`95ea91ce4`，堆叠于 `#2649`，CI **5/5 全绿**，未合并）完成 [#2628](https://github.com/Ancienttwo/aiphabee/issues/2628) 9 个共享行情工具切流至 `@byok-sdk/market-data@0.53.0`（净删 502 行、统一 `stock-sdk@2.5.0`），并确认原 2 项品牌 UI 测试（`Foreground` 导入 + 9rem `select.tsx`）已在 `#2647`/`#2649` 全绿 | [下游主线](https://github.com/Ancienttwo/aiphabee/blob/022fb50cce29c0dd191c8172739411bd5e690cee/desktop/UPSTREAM.json)仍锁 0.52.0，AiphaBee 0.53 PR（`#2647`/`#2648`/`#2649`/`#2651`）均未合入（继续固定 0.53.0 / schema 18 / Bridge 31）。待清理 `kito-mini-desktop` `scratchRoot` 残留、解除 Linux Actions 账单限制、由产品负责人确认旧数据处置并完成真机三端与回退验收 |
| 扩展开发套件 [#3166](https://github.com/aimpact-inc/byok-sdk/issues/3166)（S3 离线验收完成 · S4 离线完成、真实账号暂缓；公开面与 PDF 脱敏已收口） | [#3181](https://github.com/aimpact-inc/byok-sdk/pull/3181)（[`d3fe4b8`](https://github.com/aimpact-inc/byok-sdk/commit/d3fe4b8ac2c71506a9378c8da3909c3c86e2fd45)）与 [#3193](https://github.com/aimpact-inc/byok-sdk/pull/3193)（[`35664e4`](https://github.com/aimpact-inc/byok-sdk/commit/35664e48fe06a81c022c835082e7d14d30726a28)）完成 S3 便携夹具与 Notion 拆分（私有路径 `0` 处；桌面扩展 `264/264`、Notion 私测 `2/2`）、S4 固定 CLI 审计（无客户端幂等键和内置回读；两家现有的文件夹放置和子节点列表可组成 Host 专属文件夹精确回读（[开源调研](researches/2026-12-14-feishu-dingtalk-oss-integration.md)），待真实账号验证，以 0.53.0 裁定保留 schema 18 / Bridge 31、延后 [#3172](https://github.com/aimpact-inc/byok-sdk/pull/3172) 的 schema 19）、SQLite 离线恢复矩阵 `31/31` 与盲测 Run 2/2b（`77s`/`52s`，`16/16`）；[#3202](https://github.com/aimpact-inc/byok-sdk/pull/3202)（[`b1a5415`](https://github.com/aimpact-inc/byok-sdk/commit/b1a5415f9d0abd4b8c338a5eb5bf89e3f0bba1cb)）收口 `@byok-sdk/client` `@types/node` 依赖、6 项公开 Host 扩展类型与 `@byok-sdk/protocol/extension-preview` 单一真相源（独立空白安装全绿）；[#3210](https://github.com/aimpact-inc/byok-sdk/pull/3210)（[`1319867`](https://github.com/aimpact-inc/byok-sdk/commit/131986737892f1d3ee8e410252bb22ce426f90c3)）单摘 `#3172` 剩余 5 个 Drive/OneDrive PDF 渲染器异常脱敏文件（Schema 18 兼容，`#3172` 非 Schema-19 有价值改动已 100% 收口）；[#3208](https://github.com/aimpact-inc/byok-sdk/pull/3208)（[`6f219ab`](https://github.com/aimpact-inc/byok-sdk/commit/6f219abf5154a489e73a1dcbc2a4054eb6b4535e)）在[实证 §7](researches/2026-12-13-3166-s3-s4-evidence.md#live-account-verification-run-macos-arm64-2026-12-14) 记录 macOS arm64 真实飞书/钉钉实测（验证 10m 超时、飞书 `create_app`、钉钉 `needs_admin`，阶段 2 写入受飞书 `code 21001` 数据安全策略与钉钉未开 CLI 权限外部阻塞，远端 `0` 测试文档，记录 `npm 12.2.3` `allowScripts` 等 4 项真实缺陷并重申 schema 18） | **仍待补齐**：真实飞书、钉钉写入与丢回执核对（受外部组织策略阻塞已按决定暂缓，待有权限测试组织及 §7 的 4 项修复单开 issue 跟进）；文件夹列表回读实测；同账号丢回执后停在待核对（schema 18 重启后仍会重复创建）；原生 NSH UI 与签名安装验收 |
| 双 Host 与非金融 [#3167](https://github.com/aimpact-inc/byok-sdk/issues/3167)（S5 · 仓内离线闭环；S6 · W12 缺口收口与 W13 离线四基线完成） | 已有[托管示例](../examples/hosted-bot-collaboration/README.md)、AiphaBee 产品连接和 `examples/desktop-bot-app/extensions/starter.ts` 的 `renewals_due` 只读样例。[#3188](https://github.com/aimpact-inc/byok-sdk/pull/3188)（[`e26ad68`](https://github.com/aimpact-inc/byok-sdk/commit/e26ad688483c41f235334950a002ba3044add983)）合入 Topology H 能力隔离与 W10 租户隔离；[#3196](https://github.com/aimpact-inc/byok-sdk/pull/3196)（[`380baea`](https://github.com/aimpact-inc/byok-sdk/commit/380baea626945823fdccb4171e35c5ac503b08fa)）合入双 Host 共享声明；[#3200](https://github.com/aimpact-inc/byok-sdk/pull/3200)（[`be78e7c`](https://github.com/aimpact-inc/byok-sdk/commit/be78e7ce2a69d5d383c2525d08bf9a085563c7c7)）补齐 SaaS Host 租户连接/执行账号一致性与 W10 生命周期用例；[#3199](https://github.com/aimpact-inc/byok-sdk/pull/3199)（[`d138375`](https://github.com/aimpact-inc/byok-sdk/commit/d1383755a7ca508a84fc0c0e85ea92e758ceb7cf)）合入 Personal Host 断连门禁、W11 共存套件与 [S5 Path A 实证](researches/2026-12-13-3167-s5-dual-host-evidence.md)；[#3204](https://github.com/aimpact-inc/byok-sdk/pull/3204)（[`4927880`](https://github.com/aimpact-inc/byok-sdk/commit/49278804d18032f05854d5b3603d5327a8b51d2b)）记录 [W12 非金融 CRM 盲测](researches/2026-12-14-3167-w12-crm-blind-test.md)（`31m13s` / `16m59s`，0 核心改动）；[#3211](https://github.com/aimpact-inc/byok-sdk/pull/3211)（[`e9e47cb`](https://github.com/aimpact-inc/byok-sdk/commit/e9e47cbafb3c5d73cbb637d0b80f9c8f652cb746)）收口 W12 B1（非金融报告目录/连字符 ID 豁免/Markdown 表格导出）、B2（自定义 `confirmableExtensions`）、B6（`adapters`/`now` 无头注入）与 A2（`FORKING.md` 离线桌面 fork 指南），`0` `packages/**`/Bridge/Schema/Rust 改动；[W13 基线与回退实证](researches/2026-12-14-3167-w13-baseline-and-rollback.md)（`82dabf391`）通过全部四条离线基线（`basic` `108/108`、`desktop` `528/528`+打包 `36/36`+G6 `4/4`、Path A `29/29`、Path B `33/33`）、默认 vs 无行情 `host.cjs`（`-262,233 B`，退出码 `1`）及 SQLite 撤权/快照回退演练 | 真实 AiphaBee 0.53 `remote-bridge-v1` 外连中继联调仍受 `#3165` 阻塞；另待基于 `#3202`+`#3211` 重打包执行 W12 Run 3 外部盲测复验、Docker Postgres 实库复跑及真实飞书账号（已暂缓）；B3/B4 不在本轮范围，当前仍标桌面模板预览 |
| 企业机器人通道 [#3223](https://github.com/aimpact-inc/byok-sdk/issues/3223)（随重构引入 · 设计已定） | Owner 2026-12-14 决定；[开源与 Hermes 调研](researches/2026-12-14-feishu-dingtalk-oss-integration.md#8-hermes-agent-参照) | A 推送：飞书幂等键、钉钉 Stream + batchSend、channelContract 假平台契约与真机推送证据；B/C 按 #3223 门禁 |

<a id="13-周排期"></a>

## 六个 Sprint

每个 Sprint 预计 **2–3 天**。前置验收通过就进入下一批，外部条件齐备时六批约 **12–18 天**。准备工作可以并行，未验收的结果不能当作下一批的依据。没有正式包时可在副本移植，没有厂商账号时可重放模拟故障。缺哪份外部证据，就暂停对应的推广或删除。

| Sprint | 本批交付 | 解锁下一批的证据 |
| --- | --- | --- |
| **S1 · 交付 0.53** | **已完成。** 发布负责人按[发布清单](#发布核验与下游接入)验证最终提交。记录 basic、桌面、产品连接、托管调度四条路径的结果、权限、耗时与内存 | 确认模型样本（[#3207](https://github.com/aimpact-inc/byok-sdk/pull/3207) 已关闭 `#3147`，[#3222](https://github.com/aimpact-inc/byok-sdk/pull/3222) 已关闭 `#3148`）、完整矩阵和发布凭证。10 个正式包、标签、模板、Bridge 31 与升级清单可相互核对。下游两步升级检查能拒绝漏报和多报 |
| **S2 · AiphaBee 一次接入** | **Windows 打包与 9 工具切流已通，待下游切版决策。** 上游 Windows SEA 修复已随 [#3198](https://github.com/aimpact-inc/byok-sdk/pull/3198)（[`6382745`](https://github.com/aimpact-inc/byok-sdk/commit/63827454d8082f6f79c3a09fc6736f833bea1554)）合入并回移 AiphaBee [#2649](https://github.com/Ancienttwo/aiphabee/pull/2649)（`6bdcd2e0`），run [`49152082598`](https://github.com/Ancienttwo/aiphabee/actions/runs/49152082598) 中 Windows 3/3 全绿（macOS 仅 runner `scratchRoot` 残留影响打包 Host smoke；Linux 受 GitHub 账单限制未调度，代码已有交叉绿证）。下游 [#2651](https://github.com/Ancienttwo/aiphabee/pull/2651)（`95ea91ce4`，堆叠于 `#2649`，CI 5/5 全绿，未合并）完成 [#2628](https://github.com/Ancienttwo/aiphabee/issues/2628) 9 个共享行情工具切流至 `@byok-sdk/market-data@0.53.0`（净删 502 行、统一 `stock-sdk@2.5.0`），并确认 2 项品牌 UI 测试已在 `#2647`/`#2649` 全绿。下游主干仍锁 0.52.0（所有 AiphaBee PR 未合入，继续固定 0.53.0 / schema 18 / Bridge 31）。对照默认、无行情和产品构建。按[接入清单](#aiphabee-一次接入清单)完成品牌、报告与三端打包，验证内置命令优先、未知命令拒绝和 16 个工具名额边界 | 通过[装配决策](#三次决策)。记录保留历史与自愿重建两条数据路径。无行业扩展时仍可审批、取消、恢复和交付 |
| **S3 · 只读扩展与保存对照** | **离线验收完成（[#3181](https://github.com/aimpact-inc/byok-sdk/pull/3181)、[#3193](https://github.com/aimpact-inc/byok-sdk/pull/3193) 已合入）。** 落地只读预览、脱敏检查、`starter.ts`、`defaultSelected: false` 退场与便携夹具（`src/test/`、`scripts/testing/desktop/notion.test.ts`，私有路径依赖清零，桌面扩展 `264/264`）；完成行情与续约查询的独立绑定、`AbortSignal`、`snapshotSources` 与用户 MCP/产品工具/连接器隔离验证 | 只读扩展可独立移除。人、Bot、定时任务分别授权，试跑对外写入为零。按 [ADR-0088 D6](adr/ADR-0088-sdk-capability-extensions.md#d6-声明授权和执行分开)核对六个维度，缺 CLI 或 PDF 渲染器时提示补齐方式，无关工作继续（外部厂商实测并入 S4 真实账号清单） |
| **S4 · 验证恢复和独立接入** | **离线完成，真实账号受租户策略阻塞暂缓；公开面已收口。** 固定 CLI（`@larksuite/cli@1.0.101`、`dingtalk-workspace-cli@1.0.72`）审计确认无客户端幂等键和内置回读；两家现有的文件夹放置和子节点列表可组成 Host 专属文件夹精确回读（[开源调研](researches/2026-12-14-feishu-dingtalk-oss-integration.md)），待真实账号验证；在真实 SQLite（schema 18）重放中断、并发、换账号与撤权，连接器恢复 `31/31`；独立作者在空白环境完成 Run 1、修订 [`FORKING.md`](../examples/desktop-bot-app/FORKING.md) 并复验 Run 2/2b（盲测 `16/16`，耗时 `52s`）；[#3202](https://github.com/aimpact-inc/byok-sdk/pull/3202) 已收口 `@types/node`、公开 Host 扩展类型与 `@byok-sdk/protocol/extension-preview`；[#3208](https://github.com/aimpact-inc/byok-sdk/pull/3208) 记录飞书/钉钉真实环境运行（受飞书 `code 21001` 与钉钉未开 CLI 权限外部阻塞，按决定先暂缓） | 按[套件决策](#三次决策)与[S3–S4 证据](researches/2026-12-13-3166-s3-s4-evidence.md)记录结论：以当时验证的 0.53.0 为基线，已裁定保留 schema 18 与 Bridge 31、延后 `#3172` 的 schema 19（见[版本契约对照](#版本契约对照)），`#3208` 再次确认维持 schema 18；只读盲测已通过，**可按只读基准推进 S5–S6**，写入未通过：同账号丢回执并重启后，Bot 自动保存仍会再建一份，需人工核对远端 |
| **S5 · 双 Host 验收** | **仓内双路径离线闭环，真实外连中继待下游联调。** [#3188](https://github.com/aimpact-inc/byok-sdk/pull/3188)（[`e26ad68`](https://github.com/aimpact-inc/byok-sdk/commit/e26ad688483c41f235334950a002ba3044add983)）、[#3196](https://github.com/aimpact-inc/byok-sdk/pull/3196)（[`380baea`](https://github.com/aimpact-inc/byok-sdk/commit/380baea626945823fdccb4171e35c5ac503b08fa)，双 Host 共享声明）、[#3200](https://github.com/aimpact-inc/byok-sdk/pull/3200)（[`be78e7c`](https://github.com/aimpact-inc/byok-sdk/commit/be78e7ce2a69d5d383c2525d08bf9a085563c7c7)，SaaS Host 租户连接/执行账号一致性与 W10 生命周期用例）与 [#3199](https://github.com/aimpact-inc/byok-sdk/pull/3199)（[`d138375`](https://github.com/aimpact-inc/byok-sdk/commit/d1383755a7ca508a84fc0c0e85ea92e758ceb7cf)，Personal Host 断连门禁、W11 共存套件与 [Path A 实证](researches/2026-12-13-3167-s5-dual-host-evidence.md)）均已合入 `main`。同一声明走两条路径：Personal Host 经 AiphaBee `remote-bridge-v1` 接受网页请求（仓内已用模拟适配器验收，真实 AiphaBee 0.53 外连中继仍待下游联调）；SaaS Host 经 Topology H 调度配对 daemon，租户甲允许、乙拒绝，各自绑定连接 | 路径 A 重放断网、解绑、撤权、取消、丢回执，审批只处理一次，原 Host 恢复，本地工作继续（待补真实 AiphaBee 0.53 外连中继联调）。路径 B 验证租户隔离与账号一致性，设备不支持或缺连接时拒绝。各自通过才计入 S6 的适用范围 |
| **S5R · 企业机器人通道（与 S5 并行）** | **待启动。** 按 [#3223](https://github.com/aimpact-inc/byok-sdk/issues/3223) 先交付 A 推送：只发最终内容、Owner 显式开启并可撤销、unknown 不重发、密钥进 OS credential store。B 1:1 指令与审批按钮在 A 有真机证据后进入；企业微信在找到官方创建路径前只做调研 | 三家各自通过 channelContract 契约测试；飞书、钉钉各有一条真机推送证据（送达、手机提醒、同幂等键不重复、撤销后零发送）。通过后计入 S6 演示 |
| **S6 · 独立交付 CRM** | **W12 两轮盲测、W12 公开扩展缺口收口与 W13 离线四基线及回退演练已完成（当前标桌面模板预览）。** [#3204](https://github.com/aimpact-inc/byok-sdk/pull/3204)（[`4927880`](https://github.com/aimpact-inc/byok-sdk/commit/49278804d18032f05854d5b3603d5327a8b51d2b)）记录两轮独立作者从空项目做续约摘要盲测（`31m13s` / `16m59s`，0 核心改动）；[#3202](https://github.com/aimpact-inc/byok-sdk/pull/3202) 与 [#3211](https://github.com/aimpact-inc/byok-sdk/pull/3211)（[`e9e47cb`](https://github.com/aimpact-inc/byok-sdk/commit/e9e47cbafb3c5d73cbb637d0b80f9c8f652cb746)）已收口 B5 及 B1/B2/B6/A2（B3/B4 不在本轮范围）；[W13 实证](researches/2026-12-14-3167-w13-baseline-and-rollback.md)（`82dabf391`）完成四条离线基线回归、默认 vs 无行情 `host.cjs` 对照与 SQLite 撤权/快照回退演练 | 交付试用包、兼容矩阵、限制、接入与回退说明和[四维实测](#回归方法与四维对照)（详见 [W13 实证](researches/2026-12-14-3167-w13-baseline-and-rollback.md)）。未获准的写入只演示模拟结果。按双 Host 决策标明范围（当前桌面模板预览，待 W12 Run 3 外部盲测复验与真实外连中继联调），公开发布单独决定 |

## 三次决策

原 13 周计划的日期只作最迟复盘点。提前通过就推进，到期仍缺证据时记录阻塞项和可交付范围。旧任务中的 W1–W4 对应 S1–S2，W5–W8 对应 S3–S4，W10–W13 对应 S5–S6。重放失败样本和演练回退随批进行。

| 验收点与最迟复盘日 | 通过条件 | 缺证据或失败时 |
| --- | --- | --- |
| S2 装配 · 2027-01-08 | 默认、无行情和 AiphaBee 正式包构建分别通过。产品无需改启动与打包脚本，三端和数据回退有记录 | 保留已验证产品组合。只有隔离演练时 #3165 继续开放，标明缺的平台、依赖或产品决定 |
| S4 套件 · 2027-02-05 | 只读试用需独立复现、无私有依赖和权限扩大。两家 CLI 的真实保存分别验证授权、结果、回执和恢复，满足[写入条件](#3166-扩展开发套件的补充验收)后再评估迁移 | 缺独立复现时仅限内部试验。读写分开交付，未验证的写入停在人工核对，撤回未通过的存储改动。**2026-12-13 裁定（2026-12-14 `#3208` 重申）：** 只读盲测（Run 1–2b）与离线恢复矩阵已通过；两家固定 CLI 均缺幂等键与精确回读，真实账号又受外部组织策略阻塞暂缓，以 0.53.0 为基线保留 schema 18、Bridge 31，延后 schema 19，丢回执后的重复文档靠人工核对，按只读基准推进 S5–S6；`#3202` 已补齐独立安装与公开扩展入口。**2026-12-14 owner 批准：** 裁定不变；重开 schema 19 的条件改为两家真实账号证明 Host 专属文件夹 + 尝试标记的列表回读（见[开源调研](researches/2026-12-14-feishu-dingtalk-oss-integration.md) §5） |
| S6 双 Host · 2027-03-12 | 两条路径各自通过，跨租户泄漏、越权、重复写入与丢失成果均为零。CRM 仅依赖对外入口和产品配置，金融包、协调器、运行时适配器、Rust 外壳零改动 | 分项交付。托管未通过仅标桌面预览，缺独立作者证据仍为内部试验。单机结果只计入个人端 |

## 0.53 冻结范围

[正式升级清单](releases/host-upgrade-0.53.0.md)对应从 0.52.0 升级的 26 项破坏性变更和 8 项新增。保留 [#3154](https://github.com/aimpact-inc/byok-sdk/pull/3154) 的线程续做、[#3156](https://github.com/aimpact-inc/byok-sdk/pull/3156) 的话题持久化、[#3124](https://github.com/aimpact-inc/byok-sdk/pull/3124) 的报告改动和 #3168 的桌面装配结果。继续回归建 Bot 确认、群组决策与提醒、用户 MCP、网页成果和按 Bot 授权的保存。微信推送仍标注试用。

**0.54 预览单独验证。** 0.53 固定桌面 schema 18、Bridge 31。#3172 草稿用 schema 19，Bridge 仍写 31，渲染端方法从 184 个增至 186 个，新增 `feishu.prepareRetry` 和 `dingtalk.prepareRetry`。用仓库的 [Bridge 版本检查](../scripts/ci/check-bridge-version.mjs)复算，两个分支以 v0.52.0 为基线都能通过。以 0.53 的 Bridge 31 为基线检查 #3172 时，检查器要求版本 32。存储迁移和协议变更分别决策。只有后续保留这两个方法，才需要为它们同步升级 TypeScript Host 和 Rust shell、重新生成契约、写升级说明并验证旧版拒绝混用。AiphaBee 接入 0.53 无需采用预览库或新方法；经 [S4 固定 CLI 审计](researches/2026-12-13-3166-s3-s4-evidence.md#2-s4-pinned-vendor-cli-capability-audit)确认两家 CLI 均缺幂等键与精确回读后，[#3193](https://github.com/aimpact-inc/byok-sdk/pull/3193) 已延后 schema 19 与 #3172 的两个新方法。

### 版本契约对照

本表是各基线 HostStore schema 与 Bridge 版本的唯一记录，数值取自对应提交的 [`store.ts`](../examples/desktop-bot-app/src/host/store/store.ts) `SCHEMA_VERSION` 与 [`protocol.ts`](../examples/desktop-bot-app/src/bridge/protocol.ts) `BRIDGE_VERSION`（2026-12-14 核对）。S4“保留 Bridge 31”的裁定针对当时验证的 0.53.0 基线，不约束 `main` 后续的协议演进。

| 基线 | HostStore schema | Bridge | 说明 |
| --- | --- | --- | --- |
| 0.53.0 正式版（[`9112149e8`](https://github.com/aimpact-inc/byok-sdk/commit/9112149e82a60f954e62b108e9002070e8d226b8)） | 18 | 31 | S1 发布基线，S4 裁定据此验证 |
| SDK `main`（[`82dabf391`](https://github.com/aimpact-inc/byok-sdk/commit/82dabf3919d0c6b8b96c0674453e493c7b11dbce)） | 18 | 32 | [#3189](https://github.com/aimpact-inc/byok-sdk/pull/3189) 的手机远程控制（[ADR-0079](adr/ADR-0079-mobile-remote-control.md)）新增 5 个 `connect.mobile*` 渲染端方法，Bridge 升到 32。schema 编号不变，打开 0.53.0 的库时补建 `remote_phones` 表和 `mobile_remote_enabled` 标记 |
| AiphaBee 本次升级 | 18 | 31 | 固定 0.53.0 的包、模板与生成契约，不采用 `main` 的 Bridge 32 |
| [#3172](https://github.com/aimpact-inc/byok-sdk/pull/3172) 草稿（已延后） | 19 | 未定 | 暂不引入 schema 19。若以后保留 `prepareRetry`，以 `main` 为基线须在 Bridge 32 之上再升一版 |
| 0.54 开发者预览目标（[#3213](https://github.com/aimpact-inc/byok-sdk/issues/3213) / [#3214](https://github.com/aimpact-inc/byok-sdk/issues/3214) 进行中，未终验） | 19 | 32 | 正式 DDL 含 `routine_grants`、`remote_phones`、`mobile_remote_enabled`（排除 `#3172` `deliveries`，拒绝 `<=18` 与异构 19）；报告一次切至 `dynamic_report.v2` + 内建 `aimpact-inc/byok/data/v1`；Bridge 32 新增桌面专用 `extension.dryRun`/`routine.dryRun`/`routine.grants`/`routine.setGrant`；新增仅供测试的 `@byok-sdk/cloud/experimental/saas-host`；保留 `permissions.json` v2→v3 迁移（`#3135` 留 0.55） |

### AiphaBee 一次接入清单

[下游基线](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/package.json)固定在 SDK 0.52.0。验收时以 **同一发布提交的包、桌面源码和生成契约** 为准，不能混用几个 PR 的产物。 下游已合入 [Worker 保护](https://github.com/Ancienttwo/aiphabee/pull/2635)、[重连回读](https://github.com/Ancienttwo/aiphabee/pull/2636)和[两步升级检查](https://github.com/Ancienttwo/aiphabee/pull/2644)，三组保护都须保留。

| 接入面 | 0.52.0 下游现状 → 0.53 目标 | 一次验收 |
| --- | --- | --- |
| 包与公开 API | 移除 `@byok-sdk/ui-runtime` 依赖。嵌入端改用 `@byok-sdk/server` 的 `tasks.timeline`、`tasks.approvals` 和快照类型，删除对两种旧响应的本地回放。核对 [#3071](https://github.com/aimpact-inc/byok-sdk/issues/3071) 及运行时最低版本 | 在隔离副本按锁文件安装同批发布包，编译真实的 activity、conversation 和 threads 调用方，核对进度、审批及重连回读 |
| Bot 工作与协作 | `bot-turn-outcome.v4`、K8 账本 11、托管库 10、switch export 6。建 Bot 走确认卡。按 #3154 移除旧委派 API 和提示，执行线程用 `continue_thread`，跨 Bot 走受控转交 | 测试创建、取消、线程续做、关闭与重开、回报只消费一次。区分普通追问的 resume 与重开后的 fresh。旧账本和导出按各自格式规则处理 |
| 桌面 Bridge 与权限 | [Bridge 30](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/bridge/protocol.ts) → 31，Host 与 Rust shell 同包。权限文件 v2 → v3，保留 [#3134](https://github.com/aimpact-inc/byok-sdk/issues/3134) 的迁移。按 [#3135](https://github.com/aimpact-inc/byok-sdk/issues/3135) 的后续发版条件退役 | 从最终接口再生成契约，核对事件、报告返回值和删除字段。验证旧 allow/ask/deny、账号、计量、远程方法范围。Bridge 与 AiphaBee 的远程协议分别验收 |
| 报告与行情 | #3124 将 fin-ui-spec 0.2.1 升至 0.3.0，采用 gen-ui Host 0.1.2，更新报告布局导出和快照 `subject`。复用 [ADR-0075](adr/ADR-0075-market-data-toolset.md) 的 9 个共同工具 | 逐项核对参数、时间、来源、缺失数据、同任务引用与图表。下游保留专有工具、入站范围与 Excel。行为等价后才删下游副本 |
| 产品装配与写入 | [旧入口](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/supervise.ts)先处理产品命令。新入口内置命令优先，核对 `runArgvRole`、`createExtensions` 与 `connect`、`usage`、`productToolsets`、`reportExtensions`、`mcpToolRules` 的组合。核对 CLI 保存的账号、目标、格式、修订及回执 | 测试命令重名、打包后重入、Excel Wasm、默认选择、用户关闭、手动与自动保存。不确定的写入先人工核对，不自动补写 |
| 桌面数据 | [AiphaBee 存储 15](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/store/store.ts) → 新建 18，包含 #3156 的 `topic_decisions` 与 `topic_files` | 验证正式版本。使用空库、真实结构的 15 副本、含或不含两张话题表的 17 样本，核对拒绝、转换、权限、回执和回退。不得让下游先装 17 再升级 |

**下游回归入口。** 在 `bbcb968d` 的 `desktop` 下按字符串搜索 TypeScript 和 TSX 文件（含测试），`@byok-sdk/ui-runtime` 命中 3 个文件，`@byok-sdk/protocol/report-layout` 命中 18 个，`@byok-sdk/bot-collaboration` 命中 29 个。文件可能重叠，命中数量不等于必须修改的文件数。检查 [activity/domain.ts](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/activity/domain.ts) 的旧读取、[k8/conversation.ts](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/k8/conversation.ts) 的委派和 [reports/service.ts](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/reports/service.ts) 的报告处理。

<a id="发布前的集成与验收"></a>

### 发布核验与下游接入

**S1 发布证据。** `9112149e8` 的 [main CI](https://github.com/aimpact-inc/byok-sdk/actions/runs/49089906537/attempts/2) 和[完整发布验证](https://github.com/aimpact-inc/byok-sdk/actions/runs/49090072673/attempts/2)均在第二轮通过。前者首轮失败的是 [Windows Pi 启动测试](https://github.com/aimpact-inc/byok-sdk/actions/runs/49089906537/job/151003944569)，后者是 [Linux 基线](https://github.com/aimpact-inc/byok-sdk/actions/runs/49090072673/job/151004606399)。两次首轮的 Windows K8 均通过。SDK 的三端打包、NSH 与 npm 安装检查通过，AiphaBee 的签名包仍须单独验收。

2026-12-13 18:21（台北），[清单](../scripts/release/registry-expectations.json)中 10 个包的 npm `latest` 均为 0.53.0，含首次发布的 `@byok-sdk/market-data`。18:26 发布的 [v0.53.0](https://github.com/aimpact-inc/byok-sdk/releases/tag/v0.53.0) 标签指向 `9112149e8`。下游[升级器](https://github.com/Ancienttwo/aiphabee/blob/022fb50cce29c0dd191c8172739411bd5e690cee/scripts/update-byok-sdk.mjs#L44-L56)会先取新旧标签。只有 npm 包时它停在取标签，标签就绪后才列出与正式 CLI 一致的 26 项待迁移。两次均未替换旧安装。

1. **保留合入前的失败样本。** [#3173 第二次运行](https://github.com/aimpact-inc/byok-sdk/actions/runs/49084503692/attempts/2)已通过，含工作区和 macOS Intel。[Windows K8](https://github.com/aimpact-inc/byok-sdk/actions/runs/49084503692/job/150986836274) 首轮已通过。若同一用例再失败，保留现有超时与断言，按下列线索复现。
   - **原生组件。** [macOS Intel 测试步骤](https://github.com/aimpact-inc/byok-sdk/actions/runs/49084503692/job/150988036606)首轮退出码 16。需要完整日志定位到具体命令，不能仅凭退出码归因。
   - **客户端升级恢复。** [工作区检查](https://github.com/aimpact-inc/byok-sdk/actions/runs/49084503692/job/150986836310)首轮中，[进程中断测试](../packages/client/src/__tests__/lifecycle-installation.test.ts)按命令名等待结束后，[`recover()`](../packages/client/src/lifecycle/service-installation-operations.ts) 仍因进程组可能存活而返回 `upgrade_pending`。Linux 隔离对照中，临时子进程退出但尚未回收时，5/5 次命令名已消失、[进程组检查](../packages/client/src/adapters/process-tree.ts)仍判存活，回收后两者一致。该时间差尚未在失败环境证实。保留进程组未确认退出时禁止恢复或启动的保护。
2. **复核真实模型。** [#3146](https://github.com/aimpact-inc/byok-sdk/pull/3146) 的本地合并样本中，Claude Code 和 Codex 各 8/8 成稿、8/8 原位编辑、16/16 合格回报被消费。[#3144 记录](https://github.com/aimpact-inc/byok-sdk/issues/3144#issuecomment-7657958627)确认连续追问结果。在正式版复验时，每引擎各 4 英文、4 简中，普通追问零拒绝，每个合格回合仅消费一份回报，成稿与原位编辑各至少 7/8。单列 [#3147](https://github.com/aimpact-inc/byok-sdk/issues/3147) 重复快照和 [#3148](https://github.com/aimpact-inc/byok-sdk/issues/3148) 周期数字。未触发的失败路径不能记为恢复成功。**2026-12-14 复核（[#3207](https://github.com/aimpact-inc/byok-sdk/pull/3207)，[记录](researches/2026-12-14-3147-3148-real-model-recheck.md)）与收口（[#3222](https://github.com/aimpact-inc/byok-sdk/pull/3222)）：** `#3147` 已关闭（`codex` `high`/`medium` 各 `0/14`，`claude` 现场 `2/2` 单次 `snapshotId` 恢复）；`#3148` 卡片周期数字拒答率由 `10.3%` 降至 `0.9%`（`2/218`，仅 `pi` DeepSeek `price_chart` `2/27`，Pi 第二轮因上游 900s 超时记为未测），随后 `#3222`（`82dabf391`）以四重硬守卫关闭 `#3148`。
3. **固定正式版。** 按[发布流程](../deploy/runbooks/release-responsibility.md#release-checklist)保存 [`9112149e8` 的验证归档](https://github.com/aimpact-inc/byok-sdk/actions/runs/49090072673/artifacts/16666209659)和发布清单。用正式包执行 [`byok-agent upgrade check --from 0.52.0 --json`](upgrade-manifest.md)，逐项核对 `host-upgrade-0.53.0.md`。若更换候选，须在获准的 `main` 或 `release/*` 完整提交上重新验证，发布另行批准。
4. **下游只切一次。** 按[下游规程](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/AGENTS.md)从根目录执行 `npm run update:byok -- --version 0.53.0`。首次拒绝后保留旧依赖和锁文件，逐项移植同标签模板，更新 `UPSTREAM.json`，仅对完成的项目用 `--migrated` 复跑。以实际清单为准，核对类型、测试与回退。不叠加 [#2623](https://github.com/Ancienttwo/aiphabee/pull/2623) 的过渡副本。

**数据处置由 AiphaBee 产品负责人在 S2 切换前确认。** 记录哪些安装可接受空库重建、哪些必须保留历史。未作决定时只在副本演练，不默认清库。

按[存储规则](../examples/desktop-bot-app/src/host/store/fixtures/README.md)和 [ADR-0057 D11](adr/ADR-0057-bot-threads.md) 先停工作、备份并演练恢复。0.53 拒绝打开 schema 15。用户明确同意 **Start fresh** 后新建空库 18，重新配对、授权。需要原历史的安装保留原版和原库，等待直达导入方案。仅符合条件的预发布 17 可转换到 18，分别验证有无话题表、中断重试、占位、未导入的报告与缺失回执。K8 账本和托管库另建新库，重新导出 switch。回退时恢复匹配的程序、库、权限文件和 Agent 目录，另存新数据并核对远端结果。

## 并行开发分工

每条线在原 Issue 或 PR 留下提交、平台、样本、结果、未覆盖项和回退记录。对外必填字段、权限默认值、公开导出或持久格式有变化时，重新评估兼容性并复跑受影响的验收。

| 负责人 | 可以立即开始 | 完成条件与停止点 |
| --- | --- | --- |
| 发布负责人 · #3173 | 归档完整矩阵、最终变更集、模型样本及发布凭证 | 固定 `v0.53.0`，不将后续预览变更带入 S2 的升级基线 |
| 桌面与 AiphaBee · #3165 | 复用现有样本演练三端安装与回退。先做 [#2569](https://github.com/Ancienttwo/aiphabee/issues/2569) 的模板升级，再按 [#2628](https://github.com/Ancienttwo/aiphabee/issues/2628) 对照九个工具 | 保留 A 股、港股专有数据、Excel、Worker 和研究基准。替代实现逐项等价后才删副本，再以 [#2629](https://github.com/Ancienttwo/aiphabee/issues/2629) 验收同一报告的生成、修改、重开 |
| 扩展与连接器 · #3166 | 在 #3172 隔离副本评审声明、权限与恢复测试。S3–S4 比较原表与草稿，收集真实供应商证据 | 不把预览变成下游升级前置条件。若写入方案未通过，先交付只读试用，保留人工核对 |
| 托管与独立作者 · #3167 | 准备两租户、两连接、设备缺依赖与非金融样本，邀请未参与核心开发的人试用 | S4 确定试用范围后分别验收。路径 A 依赖可运行的 AiphaBee，路径 B 可独立准备 |

**相邻工作单独排期。** [#3171](https://github.com/aimpact-inc/byok-sdk/pull/3171)（`DESIGN.md` 设计文案）与 [#3185](https://github.com/aimpact-inc/byok-sdk/pull/3185)（移除公开 `OutcomePorts.committed` 并同步 API 快照与升级清单）均已合入 `main`；[#3170](https://github.com/aimpact-inc/byok-sdk/issues/3170) 仅剩 AiphaBee 0.53 续做适配待随下游切版关闭。[#3135](https://github.com/aimpact-inc/byok-sdk/issues/3135) 等含迁移的版本已发布、后续次版本准备中且 AiphaBee 已发布会写入 v3 的桌面版本，再删除 v2 读取器并验证拒读。

**S2 复验 NSH Design。** [#3176](https://github.com/aimpact-inc/byok-sdk/pull/3176) 已进入 0.53 正式模板，涉及下游改过的许可检查、对应测试和 NSH 打包脚本。[复验](researches/2026-12-13-3165-aiphabee-cutover.md#nsh-design-rehearsal)发现的 `Foreground` 导入与 9rem `select.tsx` 两项品牌 UI 测试已在下游 `#2647`/`#2649` 全绿（由 [#2651](https://github.com/Ancienttwo/aiphabee/pull/2651) 复核确认）。同步验证主题、保存菜单、Excel Wasm、`xlsx` 排除与完整许可清单。macOS CI 用 `BYOK_CI_MACOS_KEYCHAIN_PATH` 验证隔离。macOS、Windows 检查签名安装包和原生凭据，Linux 检查安装与密钥存储。三端分别对照开发模式与 SEA。

[手机线 #3078](https://github.com/aimpact-inc/byok-sdk/issues/3078) 的软件实现已全部合入 `main`：[设备存储 #3153](https://github.com/aimpact-inc/byok-sdk/pull/3153)（`111f27d9c`）、[模拟器记录 #3169](https://github.com/aimpact-inc/byok-sdk/pull/3169)（`7ec36df37`；草稿 [#3162](https://github.com/aimpact-inc/byok-sdk/pull/3162) 已关闭并由直连协议取代）、[E2EE 直连协议 #3186](https://github.com/aimpact-inc/byok-sdk/pull/3186)（`89d631ac0`，#3090）、[服务端限流 #3187](https://github.com/aimpact-inc/byok-sdk/pull/3187) 与 [桌面远程监听/Bridge 32 #3189](https://github.com/aimpact-inc/byok-sdk/pull/3189)（`2088b136b`，#3091）、[独立 NSH 0.9 手机端 #3203](https://github.com/aimpact-inc/byok-sdk/pull/3203)（`579c309e0`，#3092）及 [桌面端引导配置 #3206](https://github.com/aimpact-inc/byok-sdk/pull/3206)（`63a3eba3c`，#3093）。iOS 与 Android 真机、双 Host 仍分别验收。

## 三方基线

以 [SDK v0.52.0](https://github.com/aimpact-inc/byok-sdk/tree/v0.52.0/examples/desktop-bot-app) 为共同起点，对 [#3176 前的 SDK](https://github.com/aimpact-inc/byok-sdk/commit/9a3268d135b490e4db310eccf90889dad86b55d1) 的 `examples/desktop-bot-app` 和 [AiphaBee](https://github.com/Ancienttwo/aiphabee/tree/bbcb968df237e30ed915678815eda49775c17026/desktop) 的 `desktop` 执行 `git ls-tree -r <commit>:<directory>`。排除 node_modules、target、dist、build，按共同相对路径比较 blob ID。

| 观测 | 结论和局限 |
| --- | --- |
| SDK `9a3268d13` 有 791 个文件，下游 `bbcb968d` 有 664 个。三方共有 559 个路径，309 个未改、203 个仅 SDK 改、14 个仅下游改、33 个双方改 | [原始对照](researches/2026-12-13-3164-desktop-market-data.md#three-way-comparison)共有 585 个路径。新增和删除不计入重叠，33 个双方改动也不能当成冲突数 |
| 同法复算 [`9112149e8`](https://github.com/aimpact-inc/byok-sdk/tree/9112149e82a60f954e62b108e9002070e8d226b8/examples/desktop-bot-app) 共 674 个文件，三方共有 450 个路径，199 个未改、205 个仅 SDK 改、14 个仅下游改、32 个双方改 | 另有三个下游改过的文件在 SDK 已删除。除两份报告和组件测试外，本次还需处理 `nsh-app/src/ui/select.tsx`。路径变少不能证明维护成本下降 |
| [隔离移植](researches/2026-12-13-3165-aiphabee-cutover.md#what-the-counts-measure)中下游改过的上游文件 49 → 36，Host 8 → 3，打包脚本 5 → 0。产品测试原版 62/62，移植后 63/63，回退 62/62 | 还剩三处 Host 测试夹具导入。下游主线仍记录 49 个改动，实际升级后重计。保留现有 `productToolsetPolicy`，可选全集与初始默认值分开 |
| [行情装配实验](researches/2026-12-13-3164-desktop-market-data.md#isolated-desktop-measurements)每组 7 次，固定声明、扩展、无行情的 Linux 冷启动中位数为 2596.6、2691.6、2796.4 ms。无行情构建的专用命令返回 1 | 区间重叠，未证明提速。未测原生启动、首次任务和云端耗时。SDK `9a3268d13` 抽测 Host、行情、CLI、迁移与连接器共 103/103 通过 |
| [#3172 两家 CLI 实验](https://github.com/aimpact-inc/byok-sdk/blob/282605d19bc04b605a7447e829dacf37ba7feb9f/docs/researches/2026-12-13-3166-extension-preview.md#delivery-recovery-in-schema-19)从 schema 18 预览到 19，两连接竞争同一修订时获准替换次数各从 2 降至 1。两版重开均保留 3,500/3,500 份回执 | 一表变两表，生产 TypeScript 净增 187 行。7 组每 500 次本地首次保存的中位数从 408.40 升到 504.16 ms，区间重叠。仅测本地存储，未向供应商写入。本地互斥改善不足以批准 schema 19 |

## 交付目标

**目标**　验证一套下游可独立试用的扩展 SDK。沿用 TypeScript Host、Hono HTTP 入口与 Rust 原生组件。每项工作只有一个 Host 负责调度和恢复，任务终态以 SDK 执行记录为准。共享声明不共享凭据、租户数据或批准记录。

### S6 验收演示

1. **基础执行**　在无金融和报告保存扩展的桌面构建上运行基础任务，另跑 basic 作对照。验证审批、取消、重启后核对结果，缺少特定扩展只影响依赖它的工作。
2. **个人使用**　用户配置收盘研究，选择行情和飞书，预览要读取和写入的内容。试跑无外部写入。确认后保存报告，再修改同一份报告。关闭该 Bot 的自动保存后，手动保存仍可用。「需要你」经企业机器人推到手机，审批卡片只有 Owner 能点。
3. **厂商接入**　另一名开发者从空项目接入模拟 CRM 的「续约摘要」。同一份只读声明在个人和托管示例中运行。租户甲允许、乙拒绝，两者分别使用自己的连接。替换数据源不修改核心、运行时适配器或原生外壳。
4. **失败恢复**　模拟远端已保存但回执丢失、解绑和重启。能核对时只保留一份成果，不能核对时显示待确认。另一端不得重派任务。断开 SaaS 连接后独立的本地工作继续。

### #3166 扩展开发套件的补充验收

- **S3 复测退场（已完成）。** 对 `defaultSelected: false` 的工具依次手动选中、移除、重启、重装。普通任务和 Bot 设置保存照常进行，同名用户工具与冻结任务要求保留，重装须重新选择。[#3181](https://github.com/aimpact-inc/byok-sdk/pull/3181) 与 [#3193](https://github.com/aimpact-inc/byok-sdk/pull/3193) 已验证退场、`AbortSignal`、`snapshotSources` 与三类来源隔离（[证据](researches/2026-12-13-3166-s3-s4-evidence.md#1-s3-closure-read-only-extensions--portable-desktop-fixtures)）。
- **S3–S4 验证写入（离线模拟已完成，真实厂商账号受组织策略阻塞暂缓）。** 手动保存和 Bot 共享同账号回执，各自校验授权。关 Bot 后手动仍可用。A 的旧操作不能写到 B，B 另行授权的新操作应成功。对飞书、钉钉的测试账号分别注入远端成功后丢回执、超时、崩溃重启、并发、过期确认、换账号和撤权。逐次核对目标、修订、尝试、远端对象数和本地回执。结果未知时停在待核对，禁止按标题认领、自动重建或报告成功。离线真实 SQLite（schema 18）矩阵（`31/31`，含 `s4-recovery.test.ts` `12/12`）已通过：换账号或撤权后，排队中的旧操作不再写出，已完成的写入保留原账号回执。同账号丢回执后重启仍会重复创建，尚未满足“停在待核对”；[#3208](https://github.com/aimpact-inc/byok-sdk/pull/3208) 在[实测记录](researches/2026-12-13-3166-s3-s4-evidence.md#live-account-verification-run-macos-arm64-2026-12-14)确认 10m 超时、飞书 `create_app` 与钉钉 `needs_admin`，阶段 2 写入受飞书 `code 21001` 与钉钉组织未开 CLI 权限外部阻塞（远端 `0` 测试文档，已记录 4 项真实缺陷并先暂缓）。
- **S4 决定是否需要 schema 19（已裁定保留 schema 18）。** 两家供应商须分别证明能按账号、目标和本次操作精确读回，或用供应商认可的幂等键核对原结果。缺任一方的证据，保持 schema 18。即使两家通过，也须证明现有表无法满足已验证的需求，并演练迁移、中断重试和回退。仅本机双连接竞争、未来可能合表都不足以启动迁移。审计 `@larksuite/cli@1.0.101` 与 `dingtalk-workspace-cli@1.0.72` 均无客户端幂等键或无猜测精确回读（`idempotency=unknown`），以 0.53.0 为基线继续保留 schema 18 与 Bridge 31（[审计记录](researches/2026-12-13-3166-s3-s4-evidence.md#2-s4-pinned-vendor-cli-capability-audit)），[#3208](https://github.com/aimpact-inc/byok-sdk/pull/3208) 真实环境运行再次确认维持 schema 18。后续调研确认两家已固定版本均具备文件夹放置与子节点列表，可组成 Host 专属文件夹 + 尝试标记精确回读候选（[开源调研](researches/2026-12-14-feishu-dingtalk-oss-integration.md)），待两家真实账号验证，仍不得按标题搜索。
- **#3172 的人工重试只在草稿验证（已延后）。** 当前适配器无法精确读回首次写入。草稿允许本机用户核对目标不存在后确认重试一次，误判仍可能重复。换账号、过期、重启或同修订换尝试后旧确认均应失效。重试未启动须保留原待核对状态。`#3172` 69 个改动文件已完成分流，除独立单摘合入的 5 个 Drive/OneDrive PDF 渲染器异常脱敏文件（[#3210](https://github.com/aimpact-inc/byok-sdk/pull/3210)，[`1319867`](https://github.com/aimpact-inc/byok-sdk/commit/131986737892f1d3ee8e410252bb22ce426f90c3)，非 Schema-19 有价值改动已 100% 收口）外，schema 19 / Bridge 升版 / `prepareRetry` / UI 重试继续延后（[分流表](researches/2026-12-13-3166-s3-s4-evidence.md#4-s4-gate-ruling--pr-3172-69-file-triage)）。`#3172` 的 trusted adapter reconcile 可由文件夹列表回读承担，人工重试保留为回读不可用时的兜底。
- **S4 和 S6 分开盲测（S4 已完成，S6 W12 已完成两轮并收口缺口）。** 每次由未参与实现的作者或独立 Agent 从空环境开始，只提供已打包的 tarball 和公开文档。不得挂载源码仓、兄弟工作区、私有夹具或旧缓存。S4 运行只读样例、脱敏检查、试跑与契约测试，S6 独立交付 CRM。记录包摘要、命令、用时、求助、手改和缺失入口。任一步需要私有路径或额外口头指导，修正文档或交付包后在新环境重测。S4 Run 1（`195s`）暴露 [`FORKING.md`](../examples/desktop-bot-app/FORKING.md) 与公开类型缺口；修订文档后 Run 2（`77s`）及最终校对 Run 2b（`52s`，`16/16`）在零源码隔离环境下一次性通过（[盲测明细](researches/2026-12-13-3166-s3-s4-evidence.md#5-clean-room-blind-test-results--packaging-gap-inventory)）。S6 W12 两轮盲测（`31m13s` / `16m59s`）已由 [#3204](https://github.com/aimpact-inc/byok-sdk/pull/3204) 记录于[W12 盲测报告](researches/2026-12-14-3167-w12-crm-blind-test.md)（零核心改动，暴露 B1–B7 缺口；B5 与 B1/B2/B6/A2 已随 [#3202](https://github.com/aimpact-inc/byok-sdk/pull/3202) 与 [#3211](https://github.com/aimpact-inc/byok-sdk/pull/3211) 收口，待重打包做 Run 3 外部盲测复验）。
- **S4 先核对交付物（已完成且三项公开面缺口已在 `main` 收口）。** [隔离检查](researches/2026-12-13-3165-aiphabee-cutover.md#extension-package-boundary)确认 0.53 的十个包提供 MCP 服务入口，不含 [#3172 的桌面样例](https://github.com/aimpact-inc/byok-sdk/blob/282605d19bc04b605a7447e829dacf37ba7feb9f/examples/desktop-bot-app/extensions/starter.ts)。先试用带样例的独立归档，记录缺少的公开接口。无需为盲测改动 0.53 或新建 npm 包。登记的三项公开接口/打包缺口已全部随 [#3202](https://github.com/aimpact-inc/byok-sdk/pull/3202)（[`b1a5415`](https://github.com/aimpact-inc/byok-sdk/commit/b1a5415f9d0abd4b8c338a5eb5bf89e3f0bba1cb)）在 `main` 收口：`@byok-sdk/client` 声明 `@types/node` 依赖并导出 6 项桌面 Host 扩展类型，原模板 `preview.ts` 迁入 `@byok-sdk/protocol/extension-preview` 作为单一真相源（独立空白目录安装验证全绿，`0.53.0` 正式包维持不变）。
- **仓内回归独立保留（已完成）。** 复用[草稿的便携夹具](https://github.com/aimpact-inc/byok-sdk/blob/282605d19bc04b605a7447e829dacf37ba7feb9f/docs/researches/2026-12-13-3166-extension-preview.md#template-checks)，检查会话、widget 和行情用例不读 SDK 私有目录。Notion 私有协议测试留在 SDK 仓，不为测试增加公共导出。带模板源码的副本只算移植演练。桌面夹具已迁至 `examples/desktop-bot-app/src/test/`，Notion OAuth 私测已迁至 `scripts/testing/desktop/notion.test.ts`，`examples/desktop-bot-app/src/` 与 `extensions/` 私有路径引用为 `0`。

## 回归方法与四维对照

**先验证装配。** 用同一提交分别构建默认产品和无行情产品，比较启动命令、工具注册、设置页、任务输入、产物依赖和实际结果。无行情产品不应加载行情模块或响应其专用命令，工具面板不再判断行情专用 ID。分别使用空库和已在 `bots.toolsets` 中写入行情 ID 的库，验证普通任务及保存设置仍能完成。只有实际依赖行情的工作才提示缺失。恢复扩展后核对已关闭选项和旧成果。

**再验证保存。** 保留 [HostStore](../examples/desktop-bot-app/src/host/store/store.ts) 中 Drive 与 OneDrive 的 `artifact_saves`、飞书与钉钉的 `cli_artifact_saves`、Notion 的 `notion_saves`。对照 [CLI 保存](../examples/desktop-bot-app/src/host/cli-connectors/service.ts)在远端返回后才写回执的顺序，按 [ADR-0087](adr/ADR-0087-connector-switches-act-by-themselves.md#recovery-check-for-downstream-extensions) 在模拟服务重放丢回执场景。只有现有结构无法表达经验证的业务要求时才评估存储变更。

**样本**　桌面行情工具默认选中但可关闭，AiphaBee 金融工具必选且特定读取允许，Excel 必选但读取仍询问。再覆盖空集合、重名、保留名冲突、16 个名额已满、用户覆盖、重启及取消。下游 `selectableIds` 与上游 `defaults` 的含义不同。

**复测入口**　根目录运行 `bun ci` 和 `bun run build` 后，在 `examples/desktop-bot-app` 执行下列命令。两组用例覆盖范围不同，不能以通过数差值衡量收益。

```sh
# main 9a3268d13
bun run test --maxWorkers=1 src/host/host.test.ts src/host/market-data/market-data.test.ts src/host/cli-connectors src/host/store/migrate-18.test.ts src/host/connectors/connectors.test.ts

# PR 3172 282605d19
bun run test --maxWorkers=1 extensions src/host/market-data/market-data.test.ts src/host/cli-connectors src/host/store/deliveries.test.ts src/host/store/migrate-18.test.ts src/host/connectors/connectors.test.ts
```

**比较方法**　先以同一提交分别建立原版和候选副本。固定依赖、机器和测试数据，隔离临时目录与凭据。每个消费者只与自己原版比较。对确定性场景逐字段检查最终可用工具、默认项、调用决定、错误和脱敏展示。对本地耗时先预热，再交替重复测量，记录次数和波动。模型和网络耗时另报。没有实测的指标标为未测。

| 维度 | 基线与候选都要记录 | 决策原则 |
| --- | --- | --- |
| 复杂度 | 维护的声明数、接入一个工具改动的核心文件、公共接口、兼容分支和生成器 | 把下游与工具链一起计算。不设删行比例 |
| 性能 | 冷启动到首个任务、组合耗时、调用 P50/P95、峰值内存 | 先记录基线波动再约定可接受范围，显著退化需定位和复测 |
| 可靠性 | 成功与失败样本数、权限差异、重复写入、取消和重启后状态 | 对照中不允许权限扩大、结果误报或新增重复动作。未覆盖场景单列 |
| 维护成本 | 新作者接入耗时、跨仓库同步点、手改文件、测试与回退步骤 | 同时报告移植的一次性成本和下一次新增工具的成本 |

**回退**　每个变更独立提交。试验失败丢弃候选副本。接入后先恢复消费者固定版本和旧配置，再撤回共享实现。写入试验默认使用模拟服务。已发生的外部写入先按回执核对，代码回退不能消除远端结果。

## 范围控制

本轮不把插件市场、任意热加载、通用事件总线、新工作流语言、跨 Host 工作迁移、多 SaaS 同时接入、手机完整交付、VPS 自动部署或重写 Rust 后端列为验收条件。若进度不足，优先缩减供应商数量、可视化编辑和打包自动化，保留授权、恢复、租户隔离和回退验证。
