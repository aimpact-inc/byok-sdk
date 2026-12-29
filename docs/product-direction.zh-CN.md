# 从 AiphaBee 到公版 App 的产品方向与重构指南

2026-12-13 · 产品方向 · [产品规格](spec.md) · [已完成的基础重构 #3094](https://github.com/aimpact-inc/byok-sdk/issues/3094) · [SDK 架构锐化长期方案](#s7-社区扩展)

> **SDK direction · 2026-12-13.** [ADR-0088](adr/ADR-0088-sdk-capability-extensions.md) records the goal of a reliable execution core with pluggable capabilities. Section 7 proposes a toolkit for end users composing workflows and SaaS developers shipping custom operations. The first experiment builds the desktop Host with and without market data, then checks downstream upgrade costs. No plugin API has shipped as part of this decision.

> **English summary.** This page records why the foundation refactor ([#3094](https://github.com/aimpact-inc/byok-sdk/issues/3094)) happens and where the product is heading. It adds no scope, release condition or public API: current scope, order and acceptance stay with the linked issues, accepted ADRs and [the product spec](spec.md). AiphaBee is the first real downstream. An ordinary user installs the desktop app, tells a Bot what they need, approves with a click and reviews the result, while their own computer acts as the first Host. The same generic Host, Bot collaboration, approval and delivery flow should later serve other SaaS products, open-source public desktop and phone apps, a user-owned server and community extensions. The phone first connects back to the user's own computer ([ADR-0079](adr/ADR-0079-mobile-remote-control.md), [#3078](https://github.com/aimpact-inc/byok-sdk/issues/3078)); guided cloud deployment comes later. Work goes to one owner Bot that returns one conclusion with evidence, which saves the user's attention without replacing authorization.

**给接手任务的 Agent**　先用 AiphaBee（AlphaB）把实际业务跑通。普通用户下载桌面软件，告诉 Bot 想做什么，点按授权，最后看结果、做判断。电脑在线时就是第一台服务器。让同一套能力以后可以用于其他 SaaS、公版桌面和手机、用户自己的服务器及社区扩展。

本页记录用户意图和取舍依据。**当前工作范围、顺序和验收沿用对应 Issue、已采纳的 ADR 与产品规格。** “以后”是产品方向，“建议”是可验证的提案，均不自动增加本轮交付、发版条件或公共 API。发生冲突时在原任务标明差异，由负责人裁定。只做拆分的任务保持行为不变。

[S1 路线与用户](#s1-路线与用户) · [S2 首个产品验证](#s2-首个产品验证) · [S3 重构取舍](#s3-重构取舍) · [S4 协作与注意力预算](#s4-协作与注意力预算) · [S5 授权与恢复](#s5-授权与恢复) · [S6 手机与部署](#s6-手机与部署) · [S7 社区扩展](#s7-社区扩展) · [S8 验收与证据](#s8-验收与证据) · [S9 任务入口](#s9-任务入口)

## S1 路线与用户

目标用户会用 AI，希望把工作交出去，很少愿意维护开发环境。优先服务已经有可用 Agent、运行时登录或模型 Key 的人。没有可用入口时，引导完成一种支持的登录或配置即可。首发不承诺在没有可用 Agent 或模型的情况下自动部署整套服务。

| 演进方向 | 用户能做什么 | 要证明什么 |
| --- | --- | --- |
| 现在，AiphaBee 优先 | 从 SaaS 和本地 App 发起真实金融研究，授权、收结果、追问 | 基础拆分后，用真实下游验证工具组合。手机按既有计划推进 |
| AiphaBee 整套产品发布后 | 使用开源公版桌面和手机 App。桌面运行 Host，手机先连接自己的电脑 | 拿掉特定品牌与业务，通用流程仍成立。手机无需自己跑编码 Agent |
| 形成持续运行需求后 | 手机引导把 Agent 部署到已有 VPS，或选择云服务器购买入口。可自带模型或选购模型额度 | 电脑关机后，云端具备的任务可继续运行。本地文件、浏览器等依赖离线设备的工作要说明限制 |
| 逐步开放创作工具 | 普通用户用对话组合工作流，社区开发者提供新能力 | 官方金融样板能被其他行业替换，复用相同的协作、授权和交付流程 |

表格只描述方向和每一步要证明的事。排期、阶段任务和延后目标记在 [S9](#s9-任务入口) 列出的父 Issue。

保留原有 SaaS 云端与本地设备组合。不同产品可选择不同的账号、服务和部署方式。购买选项属于产品层。普通的本地使用、已有模型和自备服务器路径都应有独立价值。

## S2 首个产品验证

**拿一件真实工作检验组合是否成立。** 例如用户说“每个交易日收盘后，看看我的自选股有哪些值得关注的变化。只有需要调整研究方向时再问我。”

1. 桌面 App 发现可用运行时。Main Bot 把意图整理成可确认的研究范围、数据来源、时间和交付方式。已有合适的 Bot 就复用，需要新建时按 [#3021](https://github.com/aimpact-inc/byok-sdk/issues/3021) 展示建议卡。
2. 用户点按必要授权。Host 核对真实能力与授权，执行已支持的操作。缺少连接时给出下一步，重试不重复建 Bot 或定时任务。
3. 负责 Bot 将研究拆进独立工作线程，按需要定向交给其他 Bot。执行器读取获准的数据、生成可核查的报告。金融样板标明数据时间、来源和缺口，不能把过期数据写成最新行情。
4. 用户回到原帖，看一份结论、依据和待决定项，必要时再展开过程。次日继续时能看到上次决定。研究授权不包含交易授权。
5. 后续接入手机时，同一事项在桌面处理后，手机刷新应呈现已处理。电脑离线时如实显示不可达。

这是跨阶段演示脚本。不同任务只验证自己涉及的步骤。把自选股换成客户名单、行情换成获准的数据源后，接收意图、委派、审批和交付仍应可复用。

## S3 重构取舍

先找现有入口。遇到产品或设备假设时，在已有组合处隔离差异。仅在第二种实际用法证明有共性后，才考虑新增包、公开接口或独立服务。

| 变化点 | 本轮触及时要保护的能力 | 留给实际需求出现时 |
| --- | --- | --- |
| 产品与账号 | 品牌、产品账号、金融业务、权益由下游组合。通用 Bot 不要求某个 SaaS 登录。产品自身仍可要求登录 | 第二个行业实现、不同计费方式 |
| Host 与外壳 | 窗口、电源、更新、进程监管归桌面外壳。任务、审批、Bot 状态由 Host 持有。拆分不改变现有退出语义 | 无图形界面启动、服务管理、跨机器迁移 |
| 接入与生命周期 | 一个 Host 可服务多个调用方。产品适配器脱离只结束自己的订阅和请求。Host 关闭才统一收尾 | 其他客户端与新的远端管理能力 |
| 业务动作与入口 | 按钮与授权后的 Bot 在适用处复用同一业务操作。入口权限可不同，结果以 Host 为准 | 新 UI 或插件通过批准的入口复用，禁止复制一套调度器 |
| Bot 与执行器 | Bot 保有职责和工作归属。线程承载上下文。按运行时实际能力选择工具与执行目标 | 替换模型、支持新执行设备，不承诺跨模型无损续接 |
| 协议与状态 | 分开处理本地随包发布的桥接、远程业务能力、设备协议和存储格式。共用任务事实与状态计算 | 手机、桌面、VPS 独立升级时再确定兼容窗口与迁移方案 |
| 可移植性 | 通用代码不依赖桌面窗口、特定产品密钥库或供应商。设备专属能力明确缺失或可用 | Linux 无人值守凭据、恢复与重启验证 |

**不要顺手扩大范围。** 本轮无需建设云控制台、完整无界面部署、多机调度、计费系统或插件市场。不要为了未来手机管理扩大今天的权限。产品内部方法继续留在应用侧，通用 SDK 只承载已确认的跨产品能力。历史路径按 [#3101](https://github.com/aimpact-inc/byok-sdk/issues/3101) 区分未发布格式与已经落在用户设备上的数据。

## S4 协作与注意力预算

用户的工作是表达意图、看证据和做判断。Bot 负责理解、拆解、指派和收口。用户无需调度多个 Coding Agent，也不必读一串执行日志。

- **信箱负责定向接收。** 按 [#3048](https://github.com/aimpact-inc/byok-sdk/issues/3048) 的 BBS 方案，未指定时交 Main Bot，指定时才把整帖投给相关 Bot。各 Bot 的 main 负责调度，具体工作在独立 thread。帖子按 root 关联结果，Host 从已有记录投影状态。避免广播给全体、轮流抢答和重复记录。
- **区分转发和委派。** BBS 的 Bot 间呼叫按该方案走受限转发，保留来源和权限，不把 Bot 的话当成人的授权。现有跨 Bot delegate 的去留见 [#3049](https://github.com/aimpact-inc/byok-sdk/issues/3049)，移除 Rooms 不等于移除信箱或委派。
- **建议一件事由一个负责 Bot 汇总。** 默认交付一条结论、可核查的证据、必要的分歧与下一步。过程可展开。跨天重开能看到已做决定、理由和当前阻塞。结果不足就标明待补充。
- **注意力预算是设计原则。** 与 Token、算力分开考虑。优先减少用户被迫切换上下文的次数。可自行处理的常规进度留在帖内，同一问题合并询问，有截止时间或阻塞多个任务的决定优先。预算不能代替授权，也不表示沉默即同意。

注意力指标沿用 [#3049 的对比验证建议](https://github.com/aimpact-inc/byok-sdk/issues/3049#issuecomment-7640813343)。已有的[按帖 Token 预算](adr/ADR-0085-topic-budget.md)和通知渠道各有职责。扩展方案不另建遥测或预算引擎。

## S5 授权与恢复

**下载 → 对话 → 点按授权 → 看结果。** 用户无需理解终端、MCP、端口或协议。Agent 可以解释和引导，确定性的 Host 操作负责检查、执行和回读，凭据由相应的受信任流程处理。

| 场景 | 用户应看到什么 | 需要避免什么 |
| --- | --- | --- |
| 首次配置或重试 | 已完成步骤、可用模型和一个明确动作 | 界面显示启用，实际仍被禁用 |
| 授权工具或连接服务 | 操作对象、作用范围、必要的后果，跳转受支持的授权流程 | 让用户把密钥、登录挑战或令牌贴进对话 |
| 批量确认 | 所见项目与实际提交一致 | 连屏幕外的建议也一起批准 |
| 中途关闭或断线 | 重开先查真实状态。结果未知时可核对 | 把未收到回执当作失败重做，或当作成功展示 |
| 费用、对外发送、删除等重要决定 | 目标、费用或影响、能否撤回，确认与拒绝 | 用图标隐藏影响，靠 Bot 自行扩大权限 |

界面用状态、视觉进度和一个清晰的主动作。让用户可以拒绝、稍后处理、查看依据。去掉实现细节时仍应保留作判断的必要信息。诊断面向需要排查的人。

## S6 手机与部署

**第一步是连回用户的电脑。** 按 [ADR-0079](adr/ADR-0079-mobile-remote-control.md) 和 [#3078 的更新决定](https://github.com/aimpact-inc/byok-sdk/issues/3078#issuecomment-7625063320) 执行。手机通过用户自己的连接访问 Host，配对信任独立于产品账号。通用直连路径不依赖厂商转发用户内容。其他 SaaS 的既有通道遵循各自契约。

- 桌面 Agent 引导连接，用户授权，Host 确认可达后再配对。手机首版仅使用获准的远程方法。不要暴露完整桌面桥接、登录材料或桌面管理能力。
- 手机优先看待判断事项和结果。回到前台先与 Host 对账，已在别端处理的卡不能再次生效。当前无后台推送承诺，手机关闭不表示任务取消。
- **第二步才是让手机引导云端部署。** 用户选择自己的 VPS 或可选购买入口，确认费用和位置，完成安装、模型授权与真实任务验证。只有执行环境、必要数据和定时任务已在服务器可用，才可称为全天运行。远程访问只解决连接问题。
- 购买云服务器和模型额度分别可选，供应商、结算、权益和价格留在产品层。云端阶段要验证的恢复与清理场景记在 [#3078](https://github.com/aimpact-inc/byok-sdk/issues/3078#issuecomment-7640814451)。

## S7 社区扩展

### SDK 架构锐化长期方案

**一个核心、两种 Host、统一扩展生态。** [ADR-0088 D5](adr/ADR-0088-sdk-capability-extensions.md#d5-personal-host-与-saas-host) 按管理权区分 Personal Host 与 SaaS Host。先验证用户独立工作和厂商按租户提供服务，再验证两者授权协作。每项工作只有一个 Host 负责调度和恢复。

**完成标准**　普通用户能把已有能力组合成自己的工作流。SaaS 厂商能用同一套 SDK 增加、替换、升级和移除行业能力，无需修改协调器、逐个修改运行时或复制整套 Host。移除行业扩展后，[基础示例](../examples/basic/README.md)的任务仍能完成。需要某个扩展的工作能说明为什么无法继续，已有结果仍可查看。

[ADR-0088](adr/ADR-0088-sdk-capability-extensions.md) 记录长期取舍。[当前规格](spec.md#host-extension-seams-without-a-plugin-api-1846) 说明今天的接入方式。以下方案按证据推进，不预定发版日期或公共 API。#3094 已完成基础拆分，后续重点验证扩展能否独立接入和退出。

[六个重构 Sprint](sdk-refactor-13-weeks.zh-CN.md#六个-sprint)按验收证据推进，每批预计 2–3 天。正式包、真实账号、双 Host 隔离和独立作者验收分别留证，日期只作复盘上限。[0.53 冻结范围](sdk-refactor-13-weeks.zh-CN.md#053-冻结范围)列出 AiphaBee 一次接入的条件。任务进度见 [#3161](https://github.com/aimpact-inc/byok-sdk/issues/3161)。

### 两种定制，一条工作路径

| 谁在定制 | 从哪里开始 | 怎样知道成功 |
| --- | --- | --- |
| 普通用户 | 对 Bot 说「交易日收盘后检查自选股，把报告存到飞书，有数据缺口再问我」。预览负责人、执行时间、读取范围、目标账号和需要确认的动作 | 先试跑且不对外写入，确认后开启，随后能改目标、暂停或移除。连接过期只需补足缺失步骤。换账号重新确认 |
| SaaS 厂商或个人开发者 | 参考官方样例增加「客户续约摘要」，接入 CRM 读取接口和报告保存渠道。声明输入、结果、错误、所需授权和支持的入口 | 用户点击和获准的 Bot 能调用同一业务操作。替换 CRM 供应商只改扩展与产品配置。未授权、断线、取消和重试有可检查的结果 |

AiphaBee 金融研究提供真实下游场景。客户续约只做可控的非金融样例，用来发现通用代码对金融、品牌或账号的隐含依赖。两者都要能回答「能力从哪里来，谁能用，为什么当前不可用，停用会影响什么」。

### 近期 · 验证产品能否独立装配桌面 Host

**两种构建已在 Linux 演练。** [产品扩展](../examples/desktop-bot-app/extensions/host.ts)装配行情工具、MCP 命令与快照来源。[桌面入口](../examples/desktop-bot-app/src/host/launch.ts)分派产品命令，[工具面板](../examples/desktop-bot-app/nsh-app/src/features/conversation/BotToolsPanel.tsx)按产品声明展示工具。保留[默认与无行情的对照](researches/2026-12-13-3164-desktop-market-data.md#packaged-role-check)，下一步用正式包验证下游在三端的装配与回退。

1. **参考产品。** 通过已有的 [Host 扩展入口](../examples/desktop-bot-app/extensions/host.ts)组合行情声明及 stdio 入口。保留默认选中、主动关闭、16 个名额已满时保留原选择、逐工具授权与同任务图表证据。重启不覆盖用户选择。
2. **无金融产品。** 同一 Host 基础实现只换产品配置和扩展。验证没有行情注册、命令、面板行或专属打包依赖。用该构建完成基础任务、取消、审批与恢复。已有工作仍要求行情时明确提示，既有结果仍可查看。另跑 [basic](../examples/basic/README.md) 作对照。
3. **下游产品。** 基于[0.53.0 正式包隔离演练](researches/2026-12-13-3165-aiphabee-cutover.md#published-packages-and-tag)复验 [AiphaBee 的金融和 Excel 工具](https://github.com/Ancienttwo/aiphabee/blob/bbcb968df237e30ed915678815eda49775c17026/desktop/aiphabee/index.ts)。保留金融必选且指定读取可免询问、Excel 必选且读取仍需询问的差异。核对账号、计量、远程连接、打包和升级时还需手改的文件。
4. **按证据提取。** [三方基线](sdk-refactor-13-weeks.zh-CN.md#三方基线)显示两份工具策略的差异来自上游演进。先检验下游能否直接采用新版本。分别比较可选全集和初始选中集合。只有两端能删除对应副本且维护成本下降时才提取公共实现。否则保留行为测试，回退到各自固定的版本。

### 中期 · 交付可独立使用的扩展开发套件

**两条集成路径分别验收。** 同一只读操作复用业务声明，各自绑定实际执行环境。只要其中一条路径缺少证据，就单独标明已验证的范围。

| 路径 | 谁调度和恢复 | 验证什么 |
| --- | --- | --- |
| A · Personal Host 连接产品 | AiphaBee 桌面端。网页通过[远程连接](https://github.com/Ancienttwo/aiphabee/blob/3161c9b5d815b62c1d7934deee134e58b1876559/desktop/aiphabee/remote-bridge.ts)访问获准的方法 | 网页和桌面共用原任务，批准只生效一次。中断、解绑或撤销各有明确结果，独立本地任务继续 |
| B · SaaS Host 调度设备 | [托管示例](../examples/hosted-bot-collaboration/README.md)维护租户状态并调度设备 daemon | 模拟租户甲允许、乙拒绝，设备不支持时给出原因。跨租户不共享身份、连接、批准或回执 |

[Worker 示例](../examples/hosted-bot-collaboration-worker/README.md)的本地验证不能证明云上部署和真实连接器已可用。每条路径都能独立撤回候选配置，保留原任务和回执。

参考 DSH 的[有序组合与配置检查](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/docs/architecture.md#profiles-and-bundles)和[插件开发教程](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/docs/cordis-tutorial/01-first-plugin.md)。套件覆盖从空项目到交付的完整过程。下表描述工具职责，具体命令和包划分待试点验证。

| 开发环节 | 作者获得什么 | 验收与退出 |
| --- | --- | --- |
| 建立样例 | 可运行的 TypeScript 最小项目、只读 MCP、带账号的 Connector、CLI 支撑的保存操作和用户可复用的组合模板 | 从干净项目接入一个新操作，无需修改 SDK 源码。移除样例后基础任务仍能执行 |
| 声明与组合 | 具名配置显式选择扩展。操作声明区分稳定 ID、版本、输入输出、实际效果、所需能力和可用入口。实现按需提供调用、取消、回读或释放接口 | 检查重名、缺依赖、版本和设备能力。无静默覆盖。错误指向来源，失败保留上一次有效配置 |
| 检查与试跑 | 输出脱敏的有效配置、能力来源、各入口可见性和不可用原因。复用现有诊断、任务观察和授权判定。用模拟账号和目标预览副作用 | 预览不产生外部写入。实际调用时重新核对权限。无法模拟的操作明确标记 |
| 契约测试 | 复用 testkit 与 conformance 的测试方式，提供模拟 Host、连接和回执。为人、Bot、定时触发分别重放相同输入 | 验证权限差异、取消、重复触发、撤销、换账号、未知结果、升级和重启。失败只撤回候选扩展 |
| 打包与交付 | 可检查的扩展版本、依赖和所需授权差异，附接入说明、测试结果与回退办法 | 厂商从独立项目交付固定版本。升级新增权限须重新确认。回退前验证旧版本能读取现有数据 |

**先用两种操作验证接口。** 仅支持读取的扩展无需实现登录、写入、订阅等空方法。下表是套件要表达的业务信息，字段名待定。

| 接口要回答的问题 | 读取行情 | 保存报告 |
| --- | --- | --- |
| 输入与结果 | 标的、周期 → 带来源、时间和缺口的数据 | 报告标识、修订、格式、目的地 → 账号范围内可核对的回执 |
| 谁可以发起 | 获准的工作线程。用于图表时仍需同任务证据 | 用户手动保存，或用户明确开启的 Bot 自动保存。两者复用业务操作，各自检查授权 |
| 怎样替换实现 | 由产品选择行情来源，MCP 负责工具调用 | 复用 [CLI 厂商适配器](../examples/desktop-bot-app/src/host/cli-connectors/vendors.ts)和[自动保存队列](../examples/desktop-bot-app/src/host/connectors/auto-save.ts)，用飞书和钉钉验证替换。保留 Drive 与 OneDrive 由渲染端生成 PDF 的差异 |
| 出错怎么办 | 无数据或来源变化时明示缺口，不把旧价格当新价格 | 同账号同目标重用回执。写入后断线先核对目标，账号变化则重新确认 |

**接入前检查环境。** 按 [ADR-0088 D6](adr/ADR-0088-sdk-capability-extensions.md#d6-声明授权和执行分开)分别核对执行位置、调用方式、资源、凭据归属、操作效果和恢复方式。例如保存 PDF 先检查渲染器，再检查目标账号的写权限。只在本机登录的 CLI 无法由云端直接调用。缺少设备绑定时说明缺什么，不能隐式换账号或将凭据搬到云端。

### 长期 · 用户和厂商可以独立演进

**共存验收。** 一个 Personal Host 分别连接两个 SaaS。断开其中一个后，另一个连接和独立任务仍能使用。模拟报告保存成功但回执丢失，重连后由原 Host 对账，确认只有一份远端成果。无法确认时显示待核对，不能在另一端重做。退出试点时移除测试连接，核对各端授权和既有结果。

1. 用户用对话或界面组合角色、Skill、触发条件、操作和成果。分享模板时只带逻辑引用。接收方在自己的 Host 选择账号、补足依赖并确认范围。插件文本、外部网页和生成的界面都不能自行授予操作权限。
2. 官方与下游使用同一套开发工具。由未参与 SDK 开发的人按公开说明完成非金融样例，记录仍需访问内部实现的步骤。核心无需识别新行业、新厂商或新增一组特例。
3. 验证停用、替换、升级和降级。停用后新任务不再选入，运行中的任务遵守已封存配置与实时撤销规则。停止订阅、释放资源，保留既有回执和待核对操作。恢复旧版不能重放已发生的外部写入。
4. 有真实分发需求时再选择第三方扩展的安装、版本兼容和隔离方式。无需先建设市场、通用热加载器、第二套调度器或通用事件总线。

### 技术选型和验证记录

**Rust 版通过下游验收之前，沿用 TypeScript Host、Hono HTTP 入口和 Rust 原生组件。** SDK 正在独立仓库用 Rust 重写，之后按它重构 TS 版，见 [ADR-0092](adr/ADR-0092-rust-rewrite-first-then-refactor.md)。[自托管 server](../packages/server/src/index.ts) 将设备请求交给共享协调内核。扩展面向业务操作与类型，HTTP、桌面 Bridge 和 MCP 各自转换输入输出。普通扩展作者无需依赖 Hono 上下文或修改 Rust 外壳。原生窗口、进程监管和依赖平台句柄语义的文件操作沿用 [ADR-0052](adr/ADR-0052-desktop-native-ui-nsh-mixed.md) 与 [ADR-0067](adr/ADR-0067-agent-memory-filesystem-helper-rust.md)。

遇到平台接口缺失、可复现的性能瓶颈或安装体积约束时，先对单个组件做同输入对照。记录启动到首个任务可用时间、峰值内存、P95 延迟、安装体积、构建签名和支持平台数，计入进程通信与跨平台发布成本。缺乏收益证据时沿用原实现。

每一阶段用相同版本、数据和权限设置比较基线与候选，同时报告无改善或退化的结果。

| 维度 | 对照指标 |
| --- | --- |
| 复杂度 | 接入一个工具需要维护的声明数、改动的核心文件和新增公共接口，包含下游与生成器 |
| 性能 | 冷启动与组合耗时、单次调用 P50/P95、内存、每份有效成果的工具调用数 |
| 可靠性 | 业务输出差异、授权差异、恢复后丢失或重复写入、取消与撤销后仍在运行的操作 |
| 维护成本 | 新作者接入用时、同时改动的仓库、升级时手工同步点、测试和回退步骤 |

扩大权限、误报成功、丢失成果或重复写入均须先解决。远程操作结果未知时，先回读或请用户核对。回退代码无法撤销已经发生的外部动作。

## S8 验收与证据

以下是回看产品意图的建议场景。选与当前改动相关的行，沿用原任务的测试和发布要求。文档列出场景不代表测试已经通过。

| 场景 | 可观察的结果 |
| --- | --- |
| AiphaBee 与通用配置分别启动 | 有品牌时完成真实业务，无产品适配器时通用 Bot 不依赖金融账号 |
| 拆分前后运行同一任务 | 输入归属、委派、审批、结果与取消语义保持。纯拆分保留已有断言和公共契约 |
| 产品连接断开 | Host 与其他获准客户端继续服务，退出 Host 后统一结束 |
| 发帖只指定一个 Bot | 未被指派的 Bot 不因广播生成回合。工作回到原帖，用户能找到负责人和下一步 |
| 重试首次设置、回复丢失或手机重连 | 用户看到真实状态，已完成操作不重复，未授权动作不发生 |
| 未来用户选择全天运行 | 关掉电脑仍能收到云端任务结果，依赖离线设备的工作明确等待。仅在云端阶段验证 |

执行 Agent 在原 PR 中可以用三句话交接：这次保护了哪个用户动作？哪项变化仍由产品或设备决定？用什么证据验证、哪些尚未验证？发现后续需求时回到父 Issue，不把路线图变成隐性依赖。

## S9 任务入口

范围、子任务和进度以 GitHub 为准。本页只列长期入口，子 Issue 和 PR 从父 Issue 进入。

| 工作 | 建议先读 | 父 Issue |
| --- | --- | --- |
| 基础重构、白标、构建与可移植 | [S3 重构取舍](#s3-重构取舍) | [#3094 Foundation refactor](https://github.com/aimpact-inc/byok-sdk/issues/3094) |
| 无头 Personal Host、恢复一致性与长历史性能 | [二期方案与验证依据](researches/2026-12-19-host-evolution.md) | [#3322 二期验证](https://github.com/aimpact-inc/byok-sdk/issues/3322) |
| TS 版对齐 Rust 版 | [进度表](rust-alignment-progress.zh-CN.md) · [ADR-0094](adr/ADR-0094-align-with-rust.md) | [#3499 总任务](https://github.com/aimpact-inc/byok-sdk/issues/3499) |
| SDK 工具套件与定制 | [S7 架构锐化方案](#s7-社区扩展) · [ADR-0088](adr/ADR-0088-sdk-capability-extensions.md) | [#3161 实施主线](https://github.com/aimpact-inc/byok-sdk/issues/3161) · [#1846 历史设计](https://github.com/aimpact-inc/byok-sdk/issues/1846) |
| 信箱、帖子与协作 | [S4 协作与注意力预算](#s4-协作与注意力预算) | [#3048 BBS 方案](https://github.com/aimpact-inc/byok-sdk/issues/3048) · [#3049 注意力后续](https://github.com/aimpact-inc/byok-sdk/issues/3049) |
| 首用、建 Bot 与确认 | [S5 授权与恢复](#s5-授权与恢复) | [#3021 Main Bot 建 Bot 确认卡](https://github.com/aimpact-inc/byok-sdk/issues/3021) |
| 手机、远程连接与部署 | [S6 手机与部署](#s6-手机与部署) | [#3078 Mobile remote control](https://github.com/aimpact-inc/byok-sdk/issues/3078) |

**阅读顺序**　产品取舍从本页开始。具体执行回到对应任务、[产品规格](spec.md) 和相关 ADR。无关的文档、测试或维护任务照原范围完成即可。
