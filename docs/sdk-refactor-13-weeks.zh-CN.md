# BYOK SDK 三个月重构方案

[父任务 #3161](https://github.com/aimpact-inc/byok-sdk/issues/3161) · [ADR-0088](adr/ADR-0088-sdk-capability-extensions.md) · [产品方向 S7](product-direction.zh-CN.md#s7-社区扩展) · [现行接口](spec.md#host-extension-seams-without-a-plugin-api-1846) · [13 周排期](#13-周排期)

**2026-12-13 复盘。先让 AiphaBee 用正式包完成一次升级。** 0.53 的集成已合入，最新正式版仍为 [v0.52.0](https://github.com/aimpact-inc/byok-sdk/releases/tag/v0.52.0)。下一步用同一套包、桌面模板和生成契约复验产品。扩展开发套件已有草稿，可以并行评审，不能把它的存储与 Bridge 变更带进 0.53。

## 进度与缺口

| 工作 | 已有证据 | 下一份验收证据 |
| --- | --- | --- |
| 0.53 集成与行情装配 | [#3168](https://github.com/aimpact-inc/byok-sdk/pull/3168) 已合入，[#3163](https://github.com/aimpact-inc/byok-sdk/issues/3163) 和 [#3164](https://github.com/aimpact-inc/byok-sdk/issues/3164) 已关闭。[#3177](https://github.com/aimpact-inc/byok-sdk/pull/3177) 修复 Windows K8 测试等待，未放宽断言 | [#3173](https://github.com/aimpact-inc/byok-sdk/pull/3173) 的 `1e2c9392e` 已含该修复，处于发版准备阶段。核对带正式版本号的最终提交、完整发布验证与实际发布记录 |
| 桌面打包与下游 [#3165](https://github.com/aimpact-inc/byok-sdk/issues/3165) | [隔离演练](researches/2026-12-13-3165-aiphabee-cutover.md)通过 Linux CJS 与 SEA、模拟账号和数据回退。AiphaBee 已合入 [Worker 保护](https://github.com/Ancienttwo/aiphabee/pull/2635)、[重连回读](https://github.com/Ancienttwo/aiphabee/pull/2636)和[两步升级检查](https://github.com/Ancienttwo/aiphabee/pull/2644) | [下游主线](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/UPSTREAM.json)仍锁 0.52.0。用正式包补验三端打包、原生凭据、真实报告和回退，由 #3165 跟踪 |
| 扩展开发套件 [#3166](https://github.com/aimpact-inc/byok-sdk/issues/3166) | [#3172 草稿](https://github.com/aimpact-inc/byok-sdk/pull/3172)已有只读模板、脱敏检查、三类授权试跑、可选工具退场和两家 CLI 首次保存恢复。复测 `282605d19` 的 8 个测试文件，116/116 通过 | 分开评审可复用的声明与写入迁移。补独立作者、原生交互和实际供应商验证。桌面示例尚未形成公共插件 API |
| 双 Host 与非金融 [#3167](https://github.com/aimpact-inc/byok-sdk/issues/3167) | 已有[托管示例](../examples/hosted-bot-collaboration/README.md)、AiphaBee 产品连接和草稿中的 `renewals_due` 样例 | 缺同一声明的双租户隔离、个人连接断线恢复、独立作者交付 CRM 全流程。三项分别记录结论 |

## 13 周排期

2026-12-14 至 2027-03-12，共六个双周 Sprint，W9 单留缓冲。日期用于复盘，发版按证据推进。若 0.53 延后，继续做隔离测试、评审和样本准备。正式包、真实下游与独立作者验收顺延，缺项在决策日列明。

| Sprint | 第一周交付 | 第二周交付 |
| --- | --- | --- |
| **1 · 解除接入阻塞** | **W1 12/14–12/18** 发布负责人分开跟踪[候选 CI 失败](#发布前的集成与验收)，核对同一候选的版本、升级清单和模型样本。记录 basic、桌面、产品连接、托管调度四条路径的任务结果、权限、耗时与内存 | **W2 12/21–12/25** 桌面团队重放默认与无行情构建、已选工具退场和 16 个名额边界。AiphaBee 验证升级检查能拒绝遗漏或多报的迁移项，正式包可用即启动两步切换 |
| **2 · 验收真实下游** | **W3 12/28–01/01** 在 macOS、Windows、Linux 比较开发模式和 SEA，验证内置命令优先、未知命令拒绝、Excel Wasm、许可证及 `xlsx` 排除。macOS CI 配置隔离的 `BYOK_CI_MACOS_KEYCHAIN_PATH` 并验证隔离。只盘点回执，不改表 | **W4 01/04–01/08** 复核登录、计量、金融与 Excel 权限、远程回读、三端打包与回退。记录真实手改点。无行业扩展时仍能审批、取消、恢复与交付。按 1/8 条件判断 #3165 |
| **3 · 从声明到首次写入** | **W5 01/11–01/15** 复用 #3172 的模板。用行情和续约查询验证无凭据声明、独立绑定、取消、同任务证据和退场。区分用户 MCP、产品工具与连接引用 | **W6 01/18–01/22** 飞书手动保存与 Bot 队列复用同一操作。按 [ADR-0088 D6](adr/ADR-0088-sdk-capability-extensions.md#d6-声明授权和执行分开)核对执行位置、协议、资源、凭据归属、效果和恢复。缺 CLI 或 PDF 渲染器时说明由谁补齐，无关任务继续 |
| **4 · 验证恢复和可移植性** | **W7 01/25–01/29** 钉钉复跑同一组中断、并发、过期确认、换账号和撤权用例。记录远端对象数、回执、耗时与回退。决定是否接受 schema 19 和配套 Bridge 变更 | **W8 02/01–02/05** 第二名开发者从干净目录用打包依赖运行 TypeScript 样例、脱敏检查和契约测试。人、Bot、定时任务分别授权，同一操作试跑外部写入为零。按 2/5 条件限定试用范围 |
| **缓冲** | **W9 02/08–02/12** 春节缓冲，重放失败样本，核对已切换消费者和回退路径 | 不安排关键交付。没有替代验证的旧路径继续保留 |
| **5 · 两种 Host 分别验收** | **W10 02/15–02/19** 路径 B。SaaS Host 通过 Topology H 调度配对 daemon。与个人示例共用声明，租户甲允许、乙拒绝，分别绑定连接。设备不支持或缺连接时明确拒绝 | **W11 02/22–02/26** 路径 A。AiphaBee 网页经 `remote-bridge-v1` 访问 Personal Host。断网、解绑、撤权、取消和丢回执分别重放。审批只处理一次，原 Host 恢复，无关本地工作继续 |
| **6 · 验证可独立交付** | **W12 03/01–03/05** 非核心作者将只读样例扩展成 CRM 续约摘要，完成安装、授权、试跑、执行、审批保存、替换来源、升级与移除。记录用时和私有源码依赖 | **W13 03/08–03/12** 重跑四条基线、契约与下游回归，演练回退。交付试用包、兼容矩阵、限制、接入和回退说明、四维实测。公开发布单独决定 |

## 三次决策

| 时间 | 通过条件 | 缺证据或失败时 |
| --- | --- | --- |
| 1/8 · 装配 | 默认、无行情和 AiphaBee 正式包构建分别通过。产品无需改启动与打包脚本，三端和数据回退有记录 | 保留已验证产品组合。若只有隔离演练，#3165 继续开放，明确哪个平台或依赖未通过 |
| 2/5 · 套件 | 一个读操作和两个 CLI 的保存复用既有授权与执行，独立作者复现，权限未扩大，无静默重复写入、误报成功或成果丢失 | 声明可单独试用。未验证的写入保留人工核对，撤回未通过的存储改动。若缺独立复现，仅限内部试验 |
| 3/12 · 双 Host | 两条路径各自通过，跨租户泄漏、越权、重复写入与丢失成果均为零。CRM 仅依赖对外入口和产品配置，金融包、协调器、运行时适配器、Rust 外壳零改动 | 分项交付。托管未通过仅标桌面预览，缺独立作者证据仍为内部试验。不得以单机成功代替托管验收 |

## 0.53 冻结范围

[候选升级清单](https://github.com/aimpact-inc/byok-sdk/blob/1e2c9392e774f4623862caae3641cb3848faa454/docs/releases/host-upgrade-0.53.0.md)对应从 0.52.0 升级的 26 项破坏性变更和 8 项新增。保留 [#3154](https://github.com/aimpact-inc/byok-sdk/pull/3154) 的线程续做、[#3156](https://github.com/aimpact-inc/byok-sdk/pull/3156) 的话题持久化、[#3124](https://github.com/aimpact-inc/byok-sdk/pull/3124) 的报告改动和 #3168 的桌面装配结果。继续回归建 Bot 确认、群组决策与提醒、用户 MCP、网页成果和按 Bot 授权的保存。微信推送仍标注试用。

**0.54 预览单独验证。** 0.53 固定桌面 schema 18、Bridge 31。#3172 草稿用 schema 19，Bridge 仍写 31，渲染端方法从 184 个增至 186 个，新增 `feishu.prepareRetry` 和 `dingtalk.prepareRetry`。用仓库的 [Bridge 版本检查](../scripts/ci/check-bridge-version.mjs)复算，两个分支以 v0.52.0 为基线都能通过。以 0.53 候选为基线检查 #3172 时，检查器要求版本 32。若保留该方案，等 0.53 发布后再将 TypeScript Host 和 Rust shell 同步升到 32，重新生成契约、写升级说明并验证旧版拒绝混用。AiphaBee 接入 0.53 无需采用预览库或新方法。

### AiphaBee 一次接入清单

[下游基线](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/package.json)固定在 SDK 0.52.0。验收时以**同一候选 SHA 的包、桌面源码和生成契约**为准，不能混用几个 PR 的产物。

| 接入面 | 0.52.0 下游现状 → 0.53 目标 | 一次验收 |
| --- | --- | --- |
| 包与公开 API | 移除 `@byok-sdk/ui-runtime` 依赖。嵌入端改用 `@byok-sdk/server` 的 `tasks.timeline`、`tasks.approvals` 和快照类型，删除对两种旧响应的本地回放。核对 [#3071](https://github.com/aimpact-inc/byok-sdk/issues/3071) 及运行时最低版本 | 在隔离副本按锁文件安装同批发布包，编译真实的 activity、conversation 和 threads 调用方，核对进度、审批及重连回读 |
| Bot 工作与协作 | `bot-turn-outcome.v4`、K8 账本 11、托管库 10、switch export 6。建 Bot 走确认卡。按 #3154 移除旧委派 API 和提示，执行线程用 `continue_thread`，跨 Bot 走受控转交 | 测试创建、取消、线程续做、关闭与重开、回报只消费一次。区分普通追问的 resume 与重开后的 fresh。旧账本和导出按各自格式规则处理 |
| 桌面 Bridge 与权限 | [Bridge 30](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/bridge/protocol.ts) → 31，Host 与 Rust shell 同包。权限文件 v2 → v3，保留 [#3134](https://github.com/aimpact-inc/byok-sdk/issues/3134) 的迁移。按 [#3135](https://github.com/aimpact-inc/byok-sdk/issues/3135) 的后续发版条件退役 | 从最终接口再生成契约，核对事件、报告返回值和删除字段。验证旧 allow/ask/deny、账号、计量、远程方法范围。Bridge 与 AiphaBee 的远程协议分别验收 |
| 报告与行情 | #3124 将 fin-ui-spec 0.2.1 升至 0.3.0，采用 gen-ui Host 0.1.2，更新报告布局导出和快照 `subject`。复用 [ADR-0075](adr/ADR-0075-market-data-toolset.md) 的 9 个共同工具 | 逐项核对参数、时间、来源、缺失数据、同任务引用与图表。下游保留专有工具、入站范围与 Excel。行为等价后才删下游副本 |
| 产品装配与写入 | [旧入口](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/supervise.ts)先处理产品命令。新入口内置命令优先，核对 `runArgvRole`、`createExtensions` 与 `connect`、`usage`、`productToolsets`、`reportExtensions`、`mcpToolRules` 的组合。核对 CLI 保存的账号、目标、格式、修订及回执 | 测试命令重名、打包后重入、Excel Wasm、默认选择、用户关闭、手动与自动保存。不确定的写入先人工核对，不自动补写 |
| 桌面数据 | [AiphaBee 存储 15](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/store/store.ts) → 新建 18，包含 #3156 的 `topic_decisions` 与 `topic_files` | 验证正式版本。使用空库、真实结构的 15 副本、含或不含两张话题表的 17 样本，核对拒绝、转换、权限、回执和回退。不得让下游先装 17 再升级 |

**下游回归入口。** 在 `bbcb968d` 的 `desktop` 下按字符串搜索 TypeScript 和 TSX 文件（含测试），`@byok-sdk/ui-runtime` 命中 3 个文件，`@byok-sdk/protocol/report-layout` 命中 18 个，`@byok-sdk/bot-collaboration` 命中 29 个。文件可能重叠，命中数量不等于必须修改的文件数。检查 [activity/domain.ts](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/activity/domain.ts) 的旧读取、[k8/conversation.ts](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/k8/conversation.ts) 的委派和 [reports/service.ts](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/src/host/reports/service.ts) 的报告处理。

### 发布前的集成与验收

1. **查清候选 CI。** [#3173 此轮运行](https://github.com/aimpact-inc/byok-sdk/actions/runs/49084503692)的 [Windows K8](https://github.com/aimpact-inc/byok-sdk/actions/runs/49084503692/job/150986836274) 已通过。各失败项分别记录命令、复现条件和处置后的通过记录，保留现有超时和断言。
   - **原生组件。** [macOS Intel 测试步骤](https://github.com/aimpact-inc/byok-sdk/actions/runs/49084503692/job/150988036606)退出码 16。需要完整日志定位到具体命令，不能仅凭退出码归因。
   - **客户端升级恢复。** [工作区检查](https://github.com/aimpact-inc/byok-sdk/actions/runs/49084503692/job/150986836310)中，[进程中断测试](../packages/client/src/__tests__/lifecycle-installation.test.ts)按命令名等待结束后，[`recover()`](../packages/client/src/lifecycle/service-installation-operations.ts) 仍因进程组可能存活而返回 `upgrade_pending`。Linux 隔离对照中，临时子进程退出但尚未回收时，5/5 次命令名已消失、[进程组检查](../packages/client/src/adapters/process-tree.ts)仍判存活，回收后两者一致。需在失败环境核对这一时间差。保留进程组未确认退出时禁止恢复或启动的保护。
2. **复核真实模型。** [#3146](https://github.com/aimpact-inc/byok-sdk/pull/3146) 的本地合并样本中，Claude Code 和 Codex 各 8/8 成稿、8/8 原位编辑、16/16 合格回报被消费。按 [#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144) 在冻结候选复验，每引擎各 4 英文、4 简中，普通追问零拒绝，每个合格回合仅消费一份回报，成稿与原位编辑各至少 7/8。单列 [#3147](https://github.com/aimpact-inc/byok-sdk/issues/3147) 重复快照和 [#3148](https://github.com/aimpact-inc/byok-sdk/issues/3148) 周期数字。未触发的失败路径不能记为恢复成功。
3. **验证最终提交。** [旧验证](https://github.com/aimpact-inc/byok-sdk/actions/runs/49020321825)的包版本仍是 0.52.0。按[发布流程](../deploy/runbooks/release-responsibility.md#release-checklist)在获准的 `main` 或 `release/*` 完整提交上运行 Release Validation，核对 10 个包、首次发布的 `@byok-sdk/market-data`、API、打包产物和 `host-upgrade-0.53.0.md`。用该批产物执行 [`byok-agent upgrade check --from 0.52.0 --json`](upgrade-manifest.md)。换提交重新验证。发布需另行批准。
4. **下游只切一次。** 正式包和标签齐备后，按[下游规程](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/AGENTS.md)从根目录执行 `npm run update:byok -- --version 0.53.0`。首次拒绝后保留旧依赖和锁文件，逐项移植同标签模板，更新 `UPSTREAM.json`，仅对完成的项目用 `--migrated` 复跑。以实际清单为准，核对类型、测试与回退。不叠加 [#2623](https://github.com/Ancienttwo/aiphabee/pull/2623) 的过渡副本。

**数据处置。** 按[存储规则](../examples/desktop-bot-app/src/host/store/fixtures/README.md)和 [ADR-0057 D11](adr/ADR-0057-bot-threads.md) 先停工作、备份并演练恢复。15 拒绝打开。用户明确同意 **Start fresh** 后新建空库 18，重新配对、授权。需要原历史的安装保留原版和原库，等待直达导入方案。仅符合条件的预发布 17 可转换到 18，分别验证有无话题表、中断重试、占位、未导入的报告与缺失回执。K8 账本和托管库另建新库，重新导出 switch。回退时恢复匹配的程序、库、权限文件和 Agent 目录，另存新数据并核对远端结果。

## 并行开发分工

每条线在原 Issue 或 PR 留下提交、平台、样本、结果、未覆盖项和回退记录。对外必填字段、权限默认值、公开导出或持久格式有变化时，重新评估兼容性并复跑受影响的验收。

| 负责人 | 可以立即开始 | 完成条件与停止点 |
| --- | --- | --- |
| 发布负责人 · #3173 | 核对失败步骤、最终变更集和模型样本。隔离后续功能 | 交付同一提交的验证记录、升级清单和发布凭证。未发布时下游只在副本演练 |
| 桌面与 AiphaBee · #3165 | 复用现有样本演练三端安装与回退。先做 [#2569](https://github.com/Ancienttwo/aiphabee/issues/2569) 的模板升级，再按 [#2628](https://github.com/Ancienttwo/aiphabee/issues/2628) 对照九个工具 | 保留 A 股、港股专有数据、Excel、Worker 和研究基准。替代实现逐项等价后才删副本，再以 [#2629](https://github.com/Ancienttwo/aiphabee/issues/2629) 验收同一报告的生成、修改、重开 |
| 扩展与连接器 · #3166 | 在 #3172 隔离副本评审声明、权限与恢复测试。W6–W7 比较原表与 schema 19 的恢复行为 | 不把预览变成下游升级前置条件。若写入方案未通过，先交付只读试用，保留人工核对 |
| 托管与独立作者 · #3167 | 准备两租户、两连接、设备缺依赖与非金融样本，邀请未参与核心开发的人试用 | W8 确定可试用范围后分别验收两种 Host。W11 依赖可运行的 AiphaBee，W10 可独立进行 |

**相邻工作单独排期。** [#3171](https://github.com/aimpact-inc/byok-sdk/pull/3171) 只处理 [#3170](https://github.com/aimpact-inc/byok-sdk/issues/3170) 的设计文案。下游续做适配随 0.53 验收。删除公开的 `OutcomePorts.committed` 需先核对调用方，再同步更新 API 快照和升级清单。[#3135](https://github.com/aimpact-inc/byok-sdk/issues/3135) 等含迁移的版本已发布、后续次版本准备中且 AiphaBee 已发布会写入 v3 的桌面版本，再删除 v2 读取器并验证拒读。

[#3176](https://github.com/aimpact-inc/byok-sdk/pull/3176) 的 NSH 组件替换独立验证。[本轮改动](https://github.com/aimpact-inc/byok-sdk/commit/821878a39e850cb672ba2b564b67a7e9715fec07)涉及下游改过的 5 个打包文件中的 3 个，分别是许可检查、对应测试和 NSH 打包脚本。若最终模板包含这批改动，复测许可清单、Wasm 打包、保存菜单和品牌主题，再核对能否移除下游分叉。

[手机线 #3078](https://github.com/aimpact-inc/byok-sdk/issues/3078) 的[设备存储 #3153](https://github.com/aimpact-inc/byok-sdk/pull/3153) 已合入 `111f27d9c`。桌面模板与下方复盘基线一致。[身份与密钥接口 #3162](https://github.com/aimpact-inc/byok-sdk/pull/3162) 和[模拟器记录 #3169](https://github.com/aimpact-inc/byok-sdk/pull/3169) 仍在评审。完整直连会话、iOS 和 Android 真机、双 Host 分别验收。

## 三方基线

以 [SDK v0.52.0](https://github.com/aimpact-inc/byok-sdk/tree/v0.52.0/examples/desktop-bot-app) 为共同起点，对 [SDK 主线](https://github.com/aimpact-inc/byok-sdk/commit/9a3268d135b490e4db310eccf90889dad86b55d1) 的 `examples/desktop-bot-app` 和 [AiphaBee](https://github.com/Ancienttwo/aiphabee/tree/bbcb968df237e30ed915678815eda49775c17026/desktop) 的 `desktop` 执行 `git ls-tree -r <commit>:<directory>`。排除 node_modules、target、dist、build，按共同相对路径比较 blob ID。

| 观测 | 结论和局限 |
| --- | --- |
| SDK `9a3268d13` 有 791 个文件，下游 `bbcb968d` 有 664 个。三方共有 559 个路径，309 个未改、203 个仅 SDK 改、14 个仅下游改、33 个双方改 | [原始对照](researches/2026-12-13-3164-desktop-market-data.md#three-way-comparison)共有 585 个路径。新增和删除不计入重叠，33 个双方改动也不能当成冲突数 |
| [隔离移植](researches/2026-12-13-3165-aiphabee-cutover.md#what-the-counts-measure)中下游改过的上游文件 49 → 36，Host 8 → 3，打包脚本 5 → 0。产品测试原版 62/62，移植后 63/63，回退 62/62 | 还剩三处 Host 测试夹具导入。下游主线仍记录 49 个改动，实际升级后重计。保留现有 `productToolsetPolicy`，可选全集与初始默认值分开 |
| [行情装配实验](researches/2026-12-13-3164-desktop-market-data.md#isolated-desktop-measurements)每组 7 次，固定声明、扩展、无行情的 Linux 冷启动中位数为 2596.6、2691.6、2796.4 ms。无行情构建的专用命令返回 1 | 区间重叠，未证明提速。未测原生启动、首次任务和云端耗时。SDK 主线本次抽测 Host、行情、CLI、迁移与连接器共 103/103 通过 |
| [#3172 两家 CLI 实验](https://github.com/aimpact-inc/byok-sdk/blob/282605d19bc04b605a7447e829dacf37ba7feb9f/docs/researches/2026-12-13-3166-extension-preview.md#delivery-recovery-in-schema-19)从 schema 18 预览到 19，两连接竞争同一修订时获准替换次数各从 2 降至 1。两版重开均保留 3,500/3,500 份回执 | 一表变两表，生产 TypeScript 净增 187 行。7 组每 500 次本地首次保存的中位数从 408.40 升到 504.16 ms，区间重叠。仅测本地存储，未向供应商写入。W7 决定是否值得承担迁移和维护成本 |

## 季度交付

**目标**　验证一套下游可独立试用的扩展 SDK。沿用 TypeScript Host、Hono HTTP 入口与 Rust 原生组件。每项工作只有一个 Host 负责调度和恢复，任务终态以 SDK 执行记录为准。共享声明不共享凭据、租户数据或批准记录。

### 3 月 12 日的验收演示

1. **基础执行**　在无金融和报告保存扩展的桌面构建上运行基础任务，另跑 basic 作对照。验证审批、取消、重启后核对结果，缺少特定扩展只影响依赖它的工作。
2. **个人使用**　用户配置收盘研究，选择行情和飞书，预览要读取和写入的内容。试跑无外部写入。确认后保存报告，再修改同一份报告。关闭该 Bot 的自动保存后，手动保存仍可用。
3. **厂商接入**　另一名开发者从空项目接入模拟 CRM 的「续约摘要」。同一份只读声明在个人和托管示例中运行。租户甲允许、乙拒绝，两者分别使用自己的连接。替换数据源不修改核心、运行时适配器或原生外壳。
4. **失败恢复**　模拟远端已保存但回执丢失、解绑和重启。能核对时只保留一份成果，不能核对时显示待确认。另一端不得重派任务。断开 SaaS 连接后独立的本地工作继续。

### #3166 扩展开发套件的补充验收

- **W5 复测退场。** 对 `defaultSelected: false` 的工具依次手动选中、移除、重启、重装。普通任务和 Bot 设置保存照常进行，同名用户工具与冻结任务要求保留，重装须重新选择。
- **W6–W7 验证写入边界。** 手动保存和 Bot 共享同账号回执，各自校验授权。关 Bot 后手动仍可用。A 的旧操作不能写到 B，B 另行授权的新操作应成功。当前飞书和钉钉适配器无法精确读回首次写入，结果未知时暂停，不能按标题认领或自动重建。仅本机用户核对目标不存在后可确认重试一次，误判仍可能造成重复。验证换账号、过期、重启和同修订换尝试后旧确认均无效，人工重试未启动也须保留原待核对状态。
- **W8 复测独立项目。** 复用[草稿的便携夹具](https://github.com/aimpact-inc/byok-sdk/blob/282605d19bc04b605a7447e829dacf37ba7feb9f/docs/researches/2026-12-13-3166-extension-preview.md#template-checks)，验证独立副本的会话、widget 和行情测试不读 SDK 私有目录。Notion 私有协议测试留在 SDK 仓内执行。记录作者仍需访问的私有文件，避免为了测试新增公共导出。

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

本季度不把插件市场、任意热加载、通用事件总线、新工作流语言、跨 Host 工作迁移、多 SaaS 同时接入、手机完整交付、VPS 自动部署或重写 Rust 后端列为验收条件。若进度不足，优先缩减供应商数量、可视化编辑和打包自动化，保留授权、恢复、租户隔离和回退验证。
