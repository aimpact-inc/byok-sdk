---
schemaVersion: archcontext.adr/v1
title: "SDK 工作核心、可插拔能力与扩展开发套件"
decidedAt: 2026-12-12
appliesTo:
  - capability.sdk.sdk-root
  - component.sdk.client-execution
  - component.desktop.host
---

# ADR-0088 SDK 工作核心、可插拔能力与扩展开发套件

**顶层决定：一个核心、两种 Host、统一扩展生态。** Personal Host 由用户管理，SaaS Host 由厂商按租户管理。两者共享工作核心与扩展契约，各自管理状态和授权。两者的协作边界见 [D5](#d5-personal-host-与-saas-host)。

[实施跟踪 #3161](https://github.com/aimpact-inc/byok-sdk/issues/3161) · [季度验证与退出条件](../sdk-refactor-13-weeks.zh-CN.md) · [当前桌面接入方式](../spec.md#host-extension-seams-without-a-plugin-api-1846)

2026-12-12，Owner 确认产品方向。承接 [#1836](https://github.com/aimpact-inc/byok-sdk/issues/1836) 与 [#1846](https://github.com/aimpact-inc/byok-sdk/issues/1846) 的组合问题，结合 [#3083](https://github.com/aimpact-inc/byok-sdk/issues/3083) 的白标入口和 [#3062](https://github.com/aimpact-inc/byok-sdk/issues/3062) 的连接器实践。当前接口见[产品规格](../spec.md#host-extension-seams-without-a-plugin-api-1846)，分期和验收见[架构锐化方案](../product-direction.zh-CN.md#s7-社区扩展)。

**版本记录，2026-12-14（2026-12-18 同步）。** S4 门禁保留 HostStore schema 18 与 Bridge 31 的裁定，针对的是当时验证的 0.53.0 基线。后续 `0.54.0`–`0.56.0` 已演进至 HostStore schema 19、Bridge 32 → 34（[#3165](https://github.com/aimpact-inc/byok-sdk/issues/3165)、[#3167](https://github.com/aimpact-inc/byok-sdk/issues/3167)、[#3273](https://github.com/aimpact-inc/byok-sdk/issues/3273) 已关闭；[#3166](https://github.com/aimpact-inc/byok-sdk/issues/3166) 与 [#3223](https://github.com/aimpact-inc/byok-sdk/issues/3223) 仍在 [#3161](https://github.com/aimpact-inc/byok-sdk/issues/3161) 下跟踪）。各基线版本只在[版本契约对照](../sdk-refactor-13-weeks.zh-CN.md#版本契约对照)维护。

## 为什么重新裁定

2026 年 11 月，#1846 只有一个产品工具集组合方，决定先用 Host 本地声明，等第二个消费者出现再评估 SDK 接口。现在桌面参考应用用同一类声明接入[行情](../../examples/desktop-bot-app/src/host/market-data/mcp-server.ts)，AiphaBee 用它接入[金融工具](https://github.com/Ancienttwo/aiphabee/blob/3161c9b5d815b62c1d7934deee134e58b1876559/desktop/aiphabee/finance.ts)和 [Excel](https://github.com/Ancienttwo/aiphabee/blob/3161c9b5d815b62c1d7934deee134e58b1876559/desktop/aiphabee/excel.ts)。两份组合代码已经分别演进。这个证据足以重开工具集组合问题，尚不能证明所有扩展都需要同一套生命周期。

**本次决定把可插拔能力与 SDK 工具套件列为长期交付目标。** #1846 对当时实现范围的说明仍然有效。这里确定职责和产品边界，具体包名、接口签名、加载方式、分发协议与发布时间留给后续验证。本次没有发布插件 API。

## D1 核心保证工作能完成

在一个有可用运行时、必要存储和授权的 Host 上，去掉行业扩展后，仍能接收任务、确认权限、执行、观察进度、取消、恢复并交付结果。执行者和存储实现可以替换，任务归属、最终状态和恢复语义必须保持一致。沿用 [ADR-0046](ADR-0046-bot-shape-agent-unit.md) 的 Agent 身份和单 writer 约束。需要 Bot 的产品可以组合协作包，基础任务无需先建 Bot 或绑定某个 SaaS 账号。

这里的核心是一组行为保证，横跨现有包。产品通过 Host 选择领域工具、账号、品牌和交付渠道。只有依赖某项扩展的工作才要求它可用。缺少必要能力时明确说明缺什么、谁能处理，不静默换账号、换工具或省略步骤。

共享到哪一层由消费者验证。桌面端的 [Conversation 与本机 SQLite 事务](../../examples/desktop-bot-app/FORKING.md#3-your-saas-as-the-roster-and-history-authority)和[托管示例的 Postgres 事务](https://github.com/aimpact-inc/byok-sdk/tree/v0.57.1/examples/hosted-bot-collaboration)（0.57.1 之后由 `@byok-sdk/store` 提供）各自维护提交顺序与恢复。先共用现有包和行为测试。提取实现时，两个消费者都要能删除对应副本，且各自在失败与重启后仍能读回正确结果。

## D2 扩展声明能力，Host 组合与授权

| 可替换的部分 | 扩展提供什么 | 现有入口及必须保留的边界 |
| --- | --- | --- |
| Runtime | 执行、恢复及实际支持的能力 | `RuntimeAdapter` 和 `createDaemonWithAdapters`。设备从适配器和配置推导能力，插件不能自行承诺支持 |
| MCP 工具集 | 工具描述、输入输出及服务绑定 | [ADR-0065 D4](ADR-0065-desktop-bridge-domains-connect-usage-permissions.md) 的产品声明、[ADR-0081](ADR-0081-connected-user-toolsets.md) 的用户连接分开管理。任务沿用逻辑 ID。参见[行情工具集](ADR-0086-market-data-toolset.md) |
| Connector | 连接状态、实际授权范围、业务操作和结果回执 | [ADR-0087](ADR-0087-connector-switches-act-by-themselves.md)。登录一次、按服务和 Bot 决定可用范围 |
| CLI | 具体程序的受控操作和结果转换 | [ADR-0077](ADR-0077-desktop-feishu-dingtalk-cli-connectors.md) 的厂商 CLI 可以支撑连接器。外部操作继续遵守 [ADR-0058](ADR-0058-external-effect-tools.md) |
| Skill、角色和工作流 | 如何组合已有操作、何时触发和如何交付 | [按运行时核对 Skill 支持](../adapter-capabilities.md#host-provided-skills-by-runtime-1846)。说明文字或模板不能赋予权限 |

这些维度可以组合。飞书保存报告是一个业务动作，飞书连接负责账号，厂商 CLI 执行写入。仅在需要给模型直接调用时才考虑 MCP 入口。一个动作无需分别实现成三套业务逻辑。反过来，供外部应用调用的入站 MCP 仍按自己的调用方与范围授权，安装出站工具不会自动发布入站接口。

## D3 人与 Bot 复用动作，保留不同授权

同一动作的输入校验、业务执行、结果和回执尽量共用。人通过按钮或受支持的客户端发起，Bot 通过已获准的任务或自动化发起。Host 根据真实入口确认调用者、账号、目标、任务范围和当前许可。扩展可声明需要的权限，不能批准自己，也不能把人的一次操作变成 Bot 的长期授权。手机只使用 [ADR-0079](ADR-0079-mobile-remote-control.md) 允许的远程方法。

例如同一账号下，用户手动将报告存到飞书，之后允许 Bot 自动保存新修订。两次保存沿用同一份远端文档的回执。关掉 Bot 开关后，手动保存仍可用。切换账号不得沿用旧账号的回执。结果未知时保留待核对状态，避免重复写入。连接、选择、逐工具权限和重要动作确认分别保护不同决定。

## D4 定制是两类使用者都能完成的工作

- **用户**能从已有能力组合自己的功能，理解授权和触发条件，试用、修改、暂停并移除自己的组合。Bot 可以提出建议，用户保留决定权。
- **SaaS 开发者和扩展作者**能用 SDK 工具套件声明、实现、组合、检查、测试和交付扩展，替换供应商时复用任务、权限、恢复及结果处理。官方样例也要走可供下游使用的接口。

参考 [DeepSeek Harness 的 profile、bundle 和可撤销注册](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/docs/architecture.md#profiles-and-bundles)。对 BYOK，组合结果应能检查来源、有效范围和缺失依赖，停用应能撤回后续使用并保留已有成果。用户配置已有能力、加载第三方代码、授予账号权限是三件独立的事。现有注册表重载只更新支持的配置，仍遵守任务快照和连接撤销规则。是否采用 Cordis、运行期加载或插件市场需独立决策。

## D5 Personal Host 与 SaaS Host

2026-12-12，Owner 确认两种 Host 共用同一套 SDK。判断一个 Host 属于哪种形态，先问谁管理它、谁决定可用的扩展和数据范围。部署地点、客户端外观、数据库和模型付费方式都不能单独决定归属。

| 决策 | Personal Host | SaaS Host |
| --- | --- | --- |
| 管理者 | 用户管理自己的工作环境，可独立使用，也可授权连接产品 | 厂商运营服务，在租户范围内管理身份、权益与策略 |
| 工作状态 | 管理个人工作、记忆与交付记录。用户自己的电脑或自管 VPS 都可承担这一角色 | 管理服务受理的工作与租户记录。使用用户设备执行时，仍受该设备的能力和授权约束 |
| 扩展选择 | 用户在设备支持和授权范围内组合能力，决定哪些 Bot 可以使用 | 厂商提供可用扩展，租户按策略选择。厂商配置不能替用户授予个人设备权限 |

**共用工作语义，各自持有状态。** 两种形态复用 D1 的任务语义和 D2–D4 的扩展契约。账号、存储、唤醒方式、可用扩展及产品策略在 Host 组合时选择。避免分叉成两套 SDK。共享扩展定义不共享用户凭据、租户数据、账本或批准记录。一个扩展可以只支持某种环境，例如依赖本机桌面的操作。缺少能力时按 D1 返回明确原因。

**区分管理权与执行拓扑。** [Topology L](../host-execution-core.md#1-ownership-and-topology) 将内嵌服务和 daemon 放在设备上。[Topology H](../hosted-host-contract.md) 由托管服务协调设备上的 daemon，该路径无需设备再运行一个 Host。两者描述现有执行路径。SaaS Host 向配对设备派发任务，不代表该设备运行 Personal Host。个人把 Host 部署在自管 VPS 也不会自动成为 SaaS 厂商。自管部署的安装和全天运行仍按 [#3078](https://github.com/aimpact-inc/byok-sdk/issues/3078) 分期验证。

**共存时，每项工作只有一个负责调度和恢复的 Host。** 在受理时明确工作归属，SDK 执行记录仍是该次任务终态的依据。另一端通过获准的服务或客户端入口提交请求、查看结果和传递决定。断线重连先核对原任务与回执，不能因为没收到答复就再次派发或改由另一端接管。

- **个人发起研究。** Personal Host 维护收盘研究计划并生成报告。AiphaBee 可按授权提供行情和权益校验。断开产品连接后，依赖该数据的步骤提示缺少连接，其他本地任务仍可继续。产品账号解绑按 [ADR-0065 D2a](ADR-0065-desktop-bridge-domains-connect-usage-permissions.md) 处理。
- **厂商受理任务。** SaaS Host 维护租户内的工作请求，按现有托管契约向设备派发。若桌面和网页都展示同一审批，处理一次后其他入口回读结果，不额外创建个人任务。手机仍是 [ADR-0079](ADR-0079-mobile-remote-control.md) 规定的受限客户端。

一个 Personal Host 连接多个 SaaS 属于长期目标。每条连接独立授权、撤销与核对结果。连接中断、明确撤权、取消任务和迁移工作归属是不同操作。本决定不引入跨 Host 自动迁移、共享数据库、新的远程接口或云端代执行承诺。

## D6 声明、授权和执行分开

扩展作者说明业务动作需要什么。Host 组合时检查依赖与冲突，调用时根据实际入口、租户、账号、任务和设备重新核对权限。检查工具可以读取脱敏声明和缺失原因，无需启动工具或取得凭据。用户导入的配置不能向协调器注册可执行代码。

| 必须分清的问题 | 实例与约束 |
| --- | --- |
| 谁执行，如何调用 | SaaS Host 可以调度设备任务。设备使用本地 CLI、stdio MCP 或获准的 HTTP 服务。仅凭 MCP 或 HTTP 无法判断执行地点。 |
| 需要哪些资源，谁持有凭据 | 飞书文档写入需要已登录的厂商 CLI。Drive 报告 PDF 还需要渲染器。未具备这些条件时说明缺少哪一步，保留已有成果，不改用另一端的身份。 |
| 会产生什么效果，如何恢复 | 只读行情保留同任务证据。写入按账号和目标核对回执，结果未知时禁止盲目再写。仅能创建草稿的操作不能扩展为发送。 |

产品可通过已有受信任的 Host 接口组合厂商适配器。给模型的工具沿用受控服务入口，任务只引用逻辑 ID。连接型用户工具仍按 [ADR-0081](ADR-0081-connected-user-toolsets.md) 使用任务级网关。开发者可以在另一种环境提供满足同一业务契约的实现，须独立验证其授权、取消和恢复。这里不固定字段名、位置枚举、新传输协议或插件加载器。
