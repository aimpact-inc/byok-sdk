# BYOK SDK 0.54 发布方案 · 双 Host 与扩展开发者预览

[发布任务 #3213](https://github.com/aimpact-inc/byok-sdk/issues/3213) · [重构路线图](sdk-refactor-13-weeks.zh-CN.md) · [版本契约对照](sdk-refactor-13-weeks.zh-CN.md#版本契约对照) · [ADR-0088](adr/ADR-0088-sdk-capability-extensions.md)

**从 [#3214](https://github.com/aimpact-inc/byok-sdk/issues/3214) 开始。** 本文定义 0.54 的交付目标与验收条件。具体接口由对应 Issue 评审，已发布能力以[产品规格](spec.md)和正式发行记录为准。

独立作者只声明一次 `example-renewals/renewals_due`。Personal Host 按周读取合同，生成可修订的报告，用户在桌面确认后保存本地副本。测试用 SaaS Host 读取同一声明，按租户授权并派发给已配对的设备。CRM 全程只读。两端不共享账号、许可、回执或账本，每份工作只有一个 Host 负责调度与恢复。

## 工作顺序

[W12 两轮盲测](researches/2026-12-14-3167-w12-crm-blind-test.md) 已验证桌面模板中的安装、升级和移除。0.54 将按计划独立授权（B3）和必要的试跑入口（B4）一起纳入交付。对照 [#3211](https://github.com/aimpact-inc/byok-sdk/pull/3211) 复用目录、确认动作、无头测试与离线安装工作，按新契约改造受影响的调用方。

| 任务 | 前置任务 | 交付及完成依据 |
|---|---|---|
| [P0-0 · #3214](https://github.com/aimpact-inc/byok-sdk/issues/3214) 契约评审 | 无 | 确定公共声明、存储格式、报告与补丁、Bridge 和实验入口。每项给出正常与拒绝样本 |
| [P0-1 · #3215](https://github.com/aimpact-inc/byok-sdk/issues/3215) 授权 | #3214 | 独立授予和撤销。试跑与真正到期的计划共用一套裁决逻辑 |
| [P0-2 · #3216](https://github.com/aimpact-inc/byok-sdk/issues/3216) 报告 | #3214 | 新协议覆盖生成、修改、重开、展示与导出，无金融扩展时也能交付表格 |
| [P0-3 · #3217](https://github.com/aimpact-inc/byok-sdk/issues/3217) 确认卡 | #3214 | 用户看清本次操作及目标，确认后只保存指定修订一次 |
| [P0-H · #3218](https://github.com/aimpact-inc/byok-sdk/issues/3218) 托管测试入口 | #3214 | 从公开包导入并验证租户隔离、设备调度、撤权和结果核对 |
| [P0-4 · #3220](https://github.com/aimpact-inc/byok-sdk/issues/3220) 发行验收 | #3215、#3216、#3217、#3218 | 独立作者从同一批发行物复跑两端，提交 W13 对照和回退证据 |

## P0-0 契约评审清单

由一位集成负责人协调[公共类型](../packages/client/src/host-extensions.ts)、[桌面入口](../examples/desktop-bot-app/src/host/launch.ts)、[装配](../examples/desktop-bot-app/src/host/compose.ts)、Bridge 和生成文件。四条实现线在评审后并行。每次切换公共格式时同时更新真实消费者，避免合入无法构建的中间版本。

### HostStore 与授权

- **一次切换至 HostStore 19。** 新库纳入 `routine_grants`、`remote_phones` 和 `mobile_remote_enabled`，去掉开库补表与旧库转换分支。预检和打开时都核对版本、格式标记及表结构。[#3172](https://github.com/aimpact-inc/byok-sdk/pull/3172) 的同号草案使用另一套投递表，必须明确拒绝。
- **按职责存储。** `permissions.json` v3 维护设备全局工具决策。HostStore 持有 Bot 与计划许可。K8 负责计划定义和实际触发版本。按 Bot、计划、扩展和操作唯一定位许可，绑定定义版本、数据源、账号、目标、读取范围与授权修订。只保存必要的主体引用与摘要。
- **按真实入口判断。** 手动确认不授予长期权限。自动执行需要全局策略、所属 Bot 和当前计划同时允许，且实际操作只读。试跑不派发、不调用工具、不改变许可、不写文件。执行时重读权限，撤权、换号、改版、暂停或身份不明均停止。

**拒绝样本**　同一 Bot 的计划甲获准后，计划乙仍被拒。试跑后撤销甲的权限，重启并推进到期时间，两条计划都不执行。旧界面提交的授权修订不能覆盖新决定。

### 桌面 Bridge 与扩展装配

[Bridge 32](../examples/desktop-bot-app/src/bridge/bridge-contract.json) 已包含手机相关方法。相对 0.53 的 Bridge 31 只升一次。下列为评审清单，需一起核对 TypeScript、Rust、生成契约、远程范围和错版拒绝。

| 拟用接口 | 入口与行为 |
|---|---|
| `extension.dryRun`、`routine.dryRun` | 桌面 Owner 检查当前权限和依赖，得到脱敏范围、拒绝原因与处理人。预览不构成批准 |
| `routine.grants`、`routine.setGrant` | 桌面 Owner 查看、授予或撤销。授予校验当前定义、范围和预期修订，冲突时重新读取 |
| `thread.decideCard` | 复用确认卡入口，按实际客户端与动作检查权限 |
| `routine.create`、`routine.runNow` | 只作为官方无头测试辅助操作。通过真实创建与调度路径推进到期，不新增生产 Bridge 直接执行入口 |

扩展声明只描述能力与展示要求。账号、执行器和审批由 Host 管理。静态声明与 `createExtensions` 互斥。模拟适配器与可控时钟只允许从测试装配注入。

### 报告与本地确认

只交付 `dynamic_report.v2`。协议、补丁、工具说明、JSON Schema、固定测试样本、Host、NSH 与下游同步替换。移除 v1 运行时读写、转换、别名和降级逻辑。

| 样本 | 应通过 | 应拒绝 |
|---|---|---|
| 纯文字 | 无来源的“请核对到期合同” | 无来源的“还有 99 天” |
| 数据报告 | `table` 选择同一 Bot、同一轮任务的快照及列。引用中的 `CTR-1001` 和 5 天与实际记录一致 | 模型自填行、跨轮引用、虚构编号或天数、将编号中的数字用作负金额 |
| 修订与交付 | 按报告 ID、基础修订和元素 ID 修改摘要或列顺序。重开、Markdown、CSV、HTML 与打印保留数据和来源 | 过期补丁、替换引用、缺组件却返回空白成功 |

Host 注册表按块提供目录和受信字段类型。通用构建使用固定的快照表格组件。`standard.Table` 接受模型填值，不能直接当作证据来源。金融适配器按需装配，用新协议回归行情图表与数值核验。

确认卡展示操作、脱敏目标、报告修订、关键参数与风险。复用 `ConfirmableSpec` 和 `CardConnector`，新动作禁止常驻放行，手机和远程 Web 不得代批。拒绝、过期或执行前取消不生成文件。执行中取消、超时或重启时沿用[原有终态语义](../packages/bot-collaboration/src/rules/cards.ts)，结果不明先核对成果，迟到回报不能触发重放。

### 测试用 SaaS Host

仅显式导入 `@byok-sdk/cloud/experimental/saas-host`，标注 `@experimental`。保留现有十个公开包，根入口不暴露或启动测试服务。默认单进程、内存状态，仅限测试数据。

[现有示例](../examples/hosted-bot-collaboration/src/capability-extension.ts) 使用 Node 专属依赖并持有实例状态。提取平台中立的检查与编排，将授权、任务归属、回执放入最小存储端口。账号绑定由 Host 核验，凭据不出 Host。示例改为使用同一子路径，删除重复实现。保留 [cloud 的依赖与无状态检查](../packages/cloud/src/__tests__/constraints.test.ts)。

## 发行验收与回退

1. **固定同一候选。** 按[发布规程](../deploy/runbooks/release-responsibility.md#release-checklist) 验证获准的完整 SHA。使用 `build:release` 生成十包与模板，核对原生 helper、CJS 资源、离线依赖、ESM 和独立 TypeScript 严格编译。从 0.52.0 与 0.53.0 分别检查升级清单，覆盖新库、报告、`OutcomePorts.committed` 移除和 Grok 最低版本 1.0.112。
2. **独立复跑。** 两次从干净目录开始，只提供发行物与手册。记录用时、求助、失败和手改范围。扩展作者对协调核心、金融包、运行时适配器与 Rust 外壳的改动均须为零。
3. **个人端走完七步。** 安装 → 建立周度查询 → 授权并试跑 → 到期读取合同 → 生成与修订报告 → 桌面确认保存本地 → 换源、升级和移除。
4. **托管端独立验收。** 核对声明摘要一致。甲获准、乙拒绝，乙获准后只用自己的连接与设备。验证缺少能力时拒绝、试跑零派发、真实配对设备读取、撤权、取消和丢通知后按原任务核对。模拟结果单列。
5. **下游只切一次。** AiphaBee 复用 0.53 已验证的移植成果，直接从 0.52 对齐同批 0.54 包、模板和生成契约。三端打包、九个共用行情工具、金融报告与真实中继由下游独立验收。
6. **隔离旧数据。** 新版本拒绝旧工作区，保持原文件不变。用户明确选择 Start fresh 后创建新环境，重新配对、授权、建计划。回退时封存新成果，使用原程序和原工作区。不得把新旧数据混合或自动清库。

W13 按[四维对照](sdk-refactor-13-weeks.zh-CN.md#回归方法与四维对照)分别记录 basic、无行业扩展桌面、Personal 连接和 SaaS 调度。出现越权、串租户、重复执行、试跑产生副作用、报告丢失证据或旧数据被改写时，停止交付并修复。

**范围外**　飞书、钉钉的真实写入和丢回执验证继续暂缓。手机远控按实验性功能标注。生产托管、多实例恢复、手机真机和下游正式上线分别验收，不能凭本次预览宣称已完成。
