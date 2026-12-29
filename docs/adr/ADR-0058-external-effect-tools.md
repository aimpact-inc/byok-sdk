---
schemaVersion: archcontext.adr/v1
title: 外部操作工具：agent-browser、Cua Driver 与 cf 默认接入各运行时，统一按工具权限与确认卡治理，保留 Bot 浏览器 profile 与执行进程隔离
decidedAt: 2026-12-04
appliesTo:
  - capability.sdk.sdk-root
  - component.sdk.client-approvals
  - component.sdk.client-execution
---

# ADR-058：外部操作工具

> **被 [ADR-0095](./ADR-0095-web-sourced-figures.md) 修订 D1、D3**（2026-12-27，[#3614](https://github.com/aimpact-inc/byok-sdk/pull/3614)，尚未实现）：`byok-desktop-browser` 增加读取工具 `read_web_source`，由执行进程在不带登录的独立会话里读取公开网页与 PDF。站点首次授权与逐工具权限不变。
> **修订**（2026-12-29，[ADR-0094](ADR-0094-align-with-rust.md) 第 1 节第 7 条）：D2 的 connector 换成 Host 扩展里的 action（`check`、`run`、`find`），见 [spec](../spec.md#k8-confirmation-card-connector-adr-058-d2)。`settleCard`、`prepareCard` 和 `connector.start` 已删除。

> **来源与追踪**：[#2709](https://github.com/Ancienttwo/byok-sdk/issues/2709)，总 issue [#2707](https://github.com/Ancienttwo/byok-sdk/issues/2707)。Worker 模板、触发配置和命中送达由 [#2710](https://github.com/Ancienttwo/byok-sdk/issues/2710) 的 [ADR-059](./ADR-0059-watch-triggers.md) 决定，本 ADR 规定浏览器、桌面、Cloudflare 及其他外部操作工具的接入方式、权限模型、进程隔离与凭据边界。
> **承接**：[ADR-052](./ADR-0052-desktop-native-ui-nsh-mixed.md)（禁止 WebView；Host 与 custody 是独立 OS 进程；凭据方案 A）、[ADR-057](./ADR-0057-bot-threads.md)（线程、`threadStatus`）。[ADR-053](./ADR-0053-chat-dynamic-widgets.md) D8 和 [ADR-056](./ADR-0056-desktop-dynamic-reports.md) 的 `images: false` 不变。
> **修订 2026-12-07（[#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856)）**：依据 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856)（R1、R2c 及 Owner 2026-12-07 决定）更新外部工具接入方式、单层按工具权限模型、Cua Driver 唯一桌面后端、原生 CLI 登录与 device-code 优先原则，以及 Cloudflare `cf` CLI 登录流程。
> **被 [ADR-0073](./ADR-0073-desktop-in-app-browser.md) 修订（2026-12-11）**：D4 的「浏览器按 Bot 隔离」改为所有 Bot 共用一份浏览器资料，可以从用户的常用浏览器导入登录（ADR-0073 D1、D6）。D6「不启用浏览器实时推流」与「不采用的方案」中的「实时推流」不再成立：Bot 正在用的页面以实时画面显示在右侧面板的网页页签里（ADR-0073 D2）。D6 的规范 PNG 与保护的不变量不变。
> **修订 2026-12-12（[#3134](https://github.com/aimpact-inc/byok-sdk/issues/3134)）**：D1 中 Host 注入的两个任务 MCP server 改用 Host 自有名 `byok-desktop-browser`、`byok-desktop-computer`，不再沿用厂商名 `agent-browser`、`cua-driver`；`Settings › MCP` 的拒绝名单加上这两个新名；`host/permissions.json` 升到 `schemaVersion: 3`，Host 启动时把 v2 文件里旧名下的逐工具决定一次性改写到新名。后端身份（`serverInfo.name`、`backend`、最低版本、安装文件名）仍是厂商名。
> **修订 2026-12-15（[#3135](https://github.com/aimpact-inc/byok-sdk/issues/3135)）**：`v0.54.0` 已发布且下游桌面 Host 已切到 `schemaVersion: 3`，移除 `host/permissions.json` 的一次性 v2 读取与改写路径；v2 文件现按不支持格式原样拒绝（`PermissionsDamagedError` → Host 停止）。
> **补充说明**：D6 对 ADR-052 D2 的截图解码修订保持生效（已记入 ADR-052 修订一节）。
> **修订 2026-12-26（[#3524](https://github.com/aimpact-inc/byok-sdk/issues/3524) Step 4b，对齐 [ADR-0094](ADR-0094-align-with-rust.md) / `byok-rust` Bot 规则 7、13 与 T31）**：D2 改为① 卡片批准后 24 小时未启动（`CARD_APPROVAL_START_MS`）直接以 `not_run`（`too_late`）结束且不再执行；② `Unknown` 结果接受连接器 `find`（`CardConnector.find` / `recordCardLaterOutcome`）查到的**第一个**迟到结果且不新开 Turn，超过 24 小时（`CARD_UNKNOWN_FIND_MS`）仍未查到则收口为 `not_found_out`；③ 卡片结算/取消/拒绝与 `action_result` Turn 在单次提交内原子完成（移除 `decisionReported` 与独立 `reportCardDecisions` 扫描）。

## 1. 背景

Bot 的执行线程需要操作浏览器、操作桌面应用、管理用户 Cloudflare 账号上的 Worker 与触发器，以及调用用户启用的其他外部连接器。这类外部操作跨越多个 runtime（Claude Code、Codex、agy、Pi），核心约束有五个：

- **权限必须跨运行时一致。** 各 runtime 自带的审批机制不统一（例如 Pi 忽略 `approveTools`，不同 runtime 的交互式授权策略不同）。工具授权和风险确认不能依赖某一个 runtime 的实现，必须由 Host 作为唯一权威。
- **默认可用，同时守住高风险动作。** 浏览器、桌面控制和 Cloudflare CLI 需要在每个支持的 runtime 上开箱即用，但对写操作、首次访问站点或应用、以及支付、提交、发布、删除等不可逆动作必须经过 owner 确认。
- **浏览器隔离不能只靠命名约定。** `agent-browser` 的 `session`、`namespace` 参数可被调用方传入覆盖，浏览器 daemon 与 Chrome 在 MCP 进程退出后仍可能存活。不同 Bot 的登录态必须严格隔离，进程生命周期必须受 Host 托管。
- **K8 的 pass 不能同步等待外部效果。** 外部操作耗时不可预期，K8 确认卡的 connector 必须异步接手并在完成后回调结算，不能阻塞其他 Bot 或线程的输入与送达。
- **凭据不进模型，Shell 不扩大不安全解析面。** Cloudflare 账号凭据和数据源 API 密钥不能暴露给模型或写入账本。桌面端禁止 WebView（ADR-052 D2），NSH 的 `fs.read` 能力为空，预览截图必须经独立进程规范化后再交给 Shell 显示。

## 2. 决定

**D1. 默认工具接入与单层按工具权限模型。**

**适用范围（2026-12-12，[ADR-0088 D2–D3](ADR-0088-sdk-capability-extensions.md)）**。下列默认项属于桌面产品的组合选择。下游可通过 Host 选择自己的工具，沿用同一套逐工具判断。接入新实现时分别说明调用者、操作对象和实际效果，保留原来的授权与确认要求。把 CLI 包成 MCP、增加工具描述或启用 Skill 都不能改变一次操作的权限。厂商 CLI 也可以由 Host 在已授权的业务动作内调用，参见 [ADR-0077](ADR-0077-desktop-feishu-dingtalk-cli-connectors.md)。

- **三类内置外部工具直接挂给执行者线程 Turn**：
  - **浏览器**：`agent-browser`（配合 Chrome for Testing），以任务 MCP server `byok-desktop-browser` 注入每个 runtime（Claude Code、Codex、agy、Pi）的任务 MCP 配置。
  - **桌面控制**：Cua Driver（通过 `cua-driver mcp` 走 stdio，覆盖 macOS、Windows、Linux），以任务 MCP server `byok-desktop-computer` 注入每个 runtime 的任务 MCP 配置。
  - **Cloudflare**：`cf` CLI 预装在 `PATH` 上，并附一份简短的技能/工具说明（写入各 runtime 原生技能目录或任务提示），让每个 runtime 知道何时与如何使用。
- **默认配置就绪。** `cf` CLI、`agent-browser` 和 Cua Driver 在 Claude Code、Codex、agy、Pi 上默认配置好，用户无需手动开启或逐个登记；浏览器与电脑操作各有一个默认打开的开关，程序由 Host 自己安装（D7）。
- **用户启用的 MCP 工具集直接可用。** 用户为 Bot 启用的 MCP 连接器工具集均可由线程 Turn 使用，统一走下文的按工具权限；`Settings › MCP` 管理用户 MCP 连接器，并拒绝未受控的 `agent-browser`、`cua-driver`、旧 `agent-desktop`，以及在 Host 之外运行、报出 `byok-desktop-browser` 或 `byok-desktop-computer` 的 Host 自家代理（`mcp_toolset_external_effect_server`），引导在 `Settings › Browser and computer` 配置内置浏览器与桌面后端。
- **任务 MCP server 名归 Host 所有（[#3134](https://github.com/aimpact-inc/byok-sdk/issues/3134)）。** 两个受控代理的 toolset id 与 server 名是 `byok-desktop-browser`、`byok-desktop-computer`，任何厂商都不用这两个名字；按工具权限的键 `<server>/<tool>` 也用这两个名字。
  - **保护的不变量**：运行时看到的同名 MCP server 只有 Host 的受控代理一个。Codex 会把各配置层里同名的 `mcp_servers` 表深度合并，用户自己的 `command`/`env` 会混进受控代理，codex 适配器因此拒绝启动；Claude Code、agy 在 `inherit` 下同时加载用户自己的 MCP server，同名时哪个生效没有保证，用户那一份不经过 Host 网关与 runner，逐工具决定和高风险确认都管不到它。
  - **下游如何在此限制内完成同样的事**：用户照常在自己的 codex、Claude Code、agy 里配置 `cua-driver`、`agent-browser`，与 Host 的任务 server 并存；Bot 经 Host 名下的代理使用浏览器与桌面。新增 Host 注入的 MCP server 时同样取 `byok-desktop-*` 这类 Host 自有名，不借用厂商名。
- **角色边界。** 按 [#2856](https://github.com/Ancienttwo/byok-sdk/issues/2856) R1，`main` 协调者只保留只读能力与调度动作；浏览器、桌面、Cloudflare 写操作及写类连接器工具挂给执行者线程 Turn。
- **每个工具一层权限：`allow` / `ask` / `deny`。**
  - 按 Owner 2026-12-07 决定，Host 在所有 runtime 对每个 MCP 工具和 Host 提供的工具（浏览器、桌面、连接器）执行 `allow` / `ask` / `deny`。原生 shell 和文件工具在 Claude Code、Pi 上由 Host 执行权限策略，在 Codex、agy 上由 runtime 自身的沙盒或模式约束。Codex、agy 经 shell 执行的 `cf` 写操作不会被 Host 的 `ask` 拦截。
  - 读操作默认 `allow`；写操作默认 `ask`；被设为 `deny` 的工具在执行前直接拒绝。
  - **浏览器按站点首次授权**：首次访问某个站点（origin）时触发 `ask` 一次；owner 批准后，该站点上的常规后续操作按授权放行。
  - **桌面按应用首次授权**：首次操作某个桌面应用时触发 `ask` 一次；owner 批准后，该应用上的常规后续操作按授权放行。
  - **高风险与不可逆动作每次都问**：支付、提交、发布、删除及其他不可逆操作，无论对应站点或应用是否已获授权，每次调用都必须 `ask`。
  - **`ask` 复用现有确认卡。** 不引入第二套审批界面。触发 `ask` 时在所属线程呈现确认卡，清晰写明目标（站点、应用、Cloudflare 资源或工具名）、操作摘要与影响。owner 批准后放行执行；拒绝或超时则向 Turn 返回结构化拒绝，不执行外部动作。
  - **网页端派到设备执行时，网页或本地任一处批准（owner 2026-12-07 决定）。** 托管 Host（Topology H，例如 AiphaBee 网页）把线程 Turn 派到用户已配对的设备执行时，同一张确认卡同时出现在网页和设备上的本地 app，经现有端到端加密通道下发；owner 在任一端批准或拒绝即结算，另一端随之关闭。设备上的 Host 照常给 runtime 注入本 D1 的默认工具并执行权限检查。保护的不变量：批准只来自 owner 本人的已认证会话，卡片内容与结算结果不以明文经过后端；下游让用户在手机上远程批准时，用同一张卡，不另做审批通道。
- **agy 资源文件夹。** 按 Host 提供的顺序取第一个资源文件夹的线程 git worktree 作为 cwd，不传 `--add-dir`。含非 git 资源文件夹的 offer 在 claim 前拒绝。
- **外部内容作为数据。** 网页文本、无障碍树和外部工具返回内容进入上下文时带数据标记，不作为 owner 指令，不能绕过权限检查或提升 Turn 的 `authority`。

**D2. 线程状态、终止与两段 connector 契约。**

- **归属线程。** 确认卡与工具审批归属发起它的线程。等待 owner 确认时线程状态为 `needs_you`（线程并行执行，不阻塞 `main` 或同 Bot 的其他线程）；外部操作执行中时线程状态为 `working`，原因写明正在执行的外部操作摘要。
- **关闭线程。** `closeThread` 时立即中止本线程正在执行的外部操作与待批确认卡，未完成的卡片按结果未知结算。
- **K8 两段 connector。** 走 K8 `confirmable_action` 的动作（包括 [ADR-059](./ADR-0059-watch-triggers.md) 的 Watch 管理分支、Cloudflare 写操作卡片和 `send_message` 等）统一采用两段 connector 契约：
  - `start(card, signal)`：在 `connectorStartTimeoutMs`（默认 5 秒）内返回表示已接手；抛错则卡片按失败结算。
  - `settleCard(cardId, { result } | { error })`：动作完成后由 connector 调用，K8 在单个写事务里结算卡片、发布投影并提交 `action_result` Turn（移除 `decisionReported` 延迟扫描）。
  - `cancelCard(cardId)`：owner 取消时中止 `start` 收到的 `signal`，之后到达的 `settleCard` 被拒，卡片在单次提交里按结果未知结算并生成 `action_result` Turn。
  - `ConfirmableSpec` 声明必填 `runDeadlineMs`（1 秒到 15 分钟），超时未结算按 `CONNECTOR_OUTCOME_UNKNOWN` 结算；批准后超过 24 小时（`CARD_APPROVAL_START_MS`）仍未启动的卡片直接以 `not_run`（`too_late`）结束，不再启动。
  - **迟到结果查询（规则 13，T31）**：处于 `unknown` 且 `later: open` 的卡片，connector 可选实现 `find(card)` 并在 24 小时窗口（`CARD_UNKNOWN_FIND_MS`）内查回实际结果；K8 记录**第一个**查到的结果（`recordCardLaterOutcome`），不新开 Turn，后续重复或更晚的查询忽略；超过 24 小时仍未查明则收口为 `not_found_out`。
  - 最多调用一次语义不变：claim 先于 `start` 提交；Host 重启后的第一个 pass 将重启前正在执行的卡片按结果未知结算，不会重复调用。

**D3. 执行进程隔离与会话生命周期。**

- **独立 runner 进程边界。** 浏览器（`agent-browser`）与桌面（`cua-driver mcp`）由独立的隔离执行进程（`byok-effects-runner`，位于独立进程组，Windows 上为 kill-on-close Job Object）托管，向各 runtime 暴露受控的 MCP 入口。
  - **保护的不变量**：① 第三方浏览器/桌面二进制及其原始输出、原始截图在隔离进程内解析，不进入持有 Host 权限或 Shell UI 的进程；② 模型传入的工具参数无法覆盖 Bot 的浏览器 `session`、`namespace` 与 `profile` 目录；③ 外部工具子进程和浏览器 daemon 的生命周期受 Host 托管，不遗留孤儿进程；④ 执行进程不持有任何密钥，环境变量按 `FOREIGN_RUNTIME_VARIABLES` 过滤（ADR-052 D2）。
  - **下游如何在此限制内完成同样的事**：下游通过 Host 注入的受控 MCP 入口接入 `agent-browser` 与 `cua-driver mcp`，由 runner 根据 `botId` 在进程侧绑定会话和目录，并执行 D1 的权限拦截与 D6 的截图规范化，不在模型可见参数里开放 profile 路径或跨 Bot 会话选择。
- **工具面校验。** runner 启动底层 MCP server 后通过 `tools/list` 核对所需工具名存在；缺失即拒绝执行并给出明确的版本不符错误，替代硬编码版本白名单。
- **会话租约与清理。**
  - 每个 Bot 最多维护一个浏览器会话，整个 Host 最多维护一个桌面会话；同一会话在租约内复用，避免重复冷启动。
  - 会话在以下任一情况结束：最后一次操作结束后空闲 10 分钟；owner 在 Preview 中主动关闭；Bot 被删除；Host 退出。
  - Windows 上由 kill-on-close Job Object 在内核级结束整棵会话进程树。POSIX 上因 `agent-browser` 的 daemon 会 `setsid()` 脱离进程组并自行管理生命周期，Host 在启动（`bind`）、新会话启动前和会话结束后通过 `agent-browser` CLI `close` 请求关闭归属本 Host 私有 `0700` `runtimeRoot` 的残留 session，等 socket 消失后再删目录；Host 不扫描进程表也不强杀 daemon，未响应的 daemon 交由其 `idleTimeout`（≤ 11 分钟）自行退出。

**D4. 浏览器资料与唯一桌面后端。**

> **已由 ADR-0073 D1 修订**（Owner 2026-12-11）：所有 Bot 共用一份浏览器资料 `<hostStorageRoot>/host/effects/browser/profile`；可以按 ADR-0073 D6 从常用浏览器导入登录；改写同一页签的动作按序执行，不同页签可并行。下面按 Bot 隔离的一条已不再成立，保留供追溯；模型参数不能覆盖 `session`、`namespace`、`profile` 的约束不变。

- **浏览器按 Bot 隔离。** 每个 Bot 在 Host 存储根下拥有独立的浏览器 profile 目录（`<hostStorageRoot>/host/effects/browser/bot-<botId>/profile`），`agent-browser` 的 `session` 与 `namespace` 固定由 `botId` 哈希推导为 `b` 加 `sha256(botId)` 前 16 位十六进制字符（以满足 POSIX 104 字节 `sun_path` 长度上限，且模型参数不可覆盖）。
  - **保护的不变量**：不同 Bot 的 cookie、本地存储和登录状态彼此完全隔离，防止一个 Bot 访问另一个 Bot 的已登录会话。
  - **下游如何在此限制内完成同样的事**：同一 Bot 下的多个线程共享该 Bot 的浏览器登录状态（浏览器设置页需明确提示）；需要不同账号或隔离登录态的任务分配给不同 Bot。profile 从空白开始，不导入用户日常浏览器的 cookie，不 auto-connect 用户浏览器；删除 Bot 时一并删除其 profile 目录。
  - 同一个 Bot 的浏览器会话按序处理修改页面的操作，避免两个线程同时改写同一页面状态；不同 Bot 的浏览器操作可并行执行。
- **桌面全局一份、串行执行。** 宿主只有一个用户桌面会话，因此整个 Host 同一时刻最多执行一个桌面写操作，其余排队并在线程状态中显示排队原因。桌面授权卡与高风险确认卡明确写明「将以你的身份操作 `<应用>`」。
- **唯一桌面后端：Cua Driver。** 桌面后端只保留 Cua Driver 一套，通过 `cua-driver mcp`（stdio）支持 macOS、Windows 和 Linux；macOS 使用 `--direct`，让桌面后端留在 runner 的进程树内，不维护多套桌面后端，也不做运行时切换。

**D5. 原生 CLI 登录原则、device-code 优先与 Cloudflare 接入（`cf` CLI）。**

- **原生 CLI 登录优先（长期原则）。** 每个工具或连接器只要有自己的原生 CLI 登录（`<tool> auth login`，支持设备码或浏览器批准），就用它完成认证；应用和 SDK 不为它保存 token，账号凭据由该 CLI 自行保存与管理。只有工具本身没有原生登录时，才允许经凭据托管保存 token。Cloudflare 经 `cf auth login` 是第一个例子。
- **device-code 流程优先。** 很多 CLI 支持从另一台设备完成授权（device-code 流程）。只要 CLI 提供这个流程，Host 就优先走它：以 device-code 模式运行 CLI 的登录（例如 `cf auth login --no-browser`），在应用里显示授权链接、一次性码和二维码，用户在手机或另一台电脑上批准。桌面、无界面和云端 Host 走同一条路径；本机浏览器批准只是有条件时的便利选项。
- **这两条保护的不变量。** 账号的密码、2FA 和长期 token 只在服务方自己的登录页与 CLI 里出现，应用、SDK、Host 进程、账本和模型都拿不到，因此本系统泄露也不会暴露这些凭据。批准发生在用户自己的设备上，服务方原有的 2FA 照常生效。下游需要接一个新工具时，先查它有没有原生登录和 device-code 流程，有就用；没有时才走凭据托管，并在接入说明里写明原因。
- **Cloudflare 接入：引导注册登录与预装。** 应用引导用户注册和登录 Cloudflare，并在安装时预装 `cf` CLI（`npm install --global cf`）。`cf` 需要 Node 运行时（`cloudflare.config.ts` 不支持 Bun）。
- **Cloudflare 登录流程（默认 device-code，免用户 API token）。**
  - 默认走 `cf auth login --no-browser` 的 device-code 流程：Host 启动该命令并在应用里显示授权链接、一次性码和二维码，用户在手机或另一台电脑上批准；桌面、无界面和云端 Host 走同一条路径。
  - 本机有浏览器时，可按需提供 `cf auth login`（打开本机浏览器批准）作为便利选项。
  - 用户不需要在 Cloudflare 控制台创建或粘贴任何 API token；只有无人值守的 CI 环境使用 `CLOUDFLARE_API_TOKEN`。
- **连接状态页。** `Settings › Connectors › Cloudflare` 通过 `cf auth whoami` 显示当前登录状态和账号信息，提供登录、重新登录与退出入口，不提供 token 输入框。
- **凭据归属与保护的不变量。**
  - `cf` 自行保存和管理账号登录凭据（不复用 Wrangler 登录）；应用、Host 账本、ContextPack、提示词和模型工具输出均不保存也不包含 Cloudflare 凭据，模型永远看不到。
  - **Worker 侧 secret 保留并继续隔离**：
    - 数据源 API 密钥（无原生 CLI 登录）和 Watch Worker 管理路由的 admin key 经现有 custody 流程存入 OS 凭据库（TSX 掩码输入 → Shell → 一次性 custody 子进程 → OS 凭据库，ADR-052 D2 方案 A），由 custody 进程调用 `cf` 直接写成 Worker secret；原始密钥值不进入 Host 内存，也不进入模型上下文。
    - `inbox key` 由 Host 生成并保存，用于出站拉取 Watch 收件箱（[ADR-059](./ADR-0059-watch-triggers.md) D6）；写入 Worker 时仅把它的 SHA-256 哈希经 `cf` 写为 Worker secret。
  - **保护的不变量**：① 应用和 SDK 不为具备原生 CLI 登录的工具持有或转发账号 token，缩小凭据托管面；② 即使发生提示词注入或模型输出泄露，模型也无法读取或外泄用户的 Cloudflare 账号凭据、数据源 API 密钥或 Worker admin key。
  - **下游如何在此限制内完成同样的事**：集成带原生 CLI 登录的工具或连接器时，优先以 device-code 模式调用 `<tool> auth login` 并在应用内展示链接、一次性码与二维码（有本机浏览器时可附本机打开选项），通过 CLI 状态命令（如 `cf auth whoami`）读取登录态；仅对无原生登录的外部数据源密钥和 Worker admin key 走 custody 表单并由 custody 进程经 `cf` 写入 Worker secret，回执中只含密钥就绪状态，不含密钥值。
- **权限与断开。**
  - Cloudflare 的读操作（检查登录态、查看 Worker 状态、列举资源等）默认 `allow`；经 custody / 确认卡路径及 Claude Code、Pi 原生 shell 发起的写操作（部署/升级 Worker、写入/删除 Worker secret、修改/删除触发配置、断开连接等）默认 `ask`，走现有确认卡；按 D1 边界，Codex、agy 经原生 shell 执行的 `cf` 写操作由 runtime 自身沙盒或模式约束，不经 Host `ask` 拦截。
  - 断开 Cloudflare 时清除本地绑定记录、`inbox key` 和 custody 中的 Worker admin key，停止拉取命中，并提供退出 `cf` 登录与前往 Cloudflare 控制台删除 Worker 的链接。

**D6. 预览与规范化截图（沿用 ADR-052 D2 修订）。**

- Preview 页签按线程展示外部操作记录与截图。浏览器的实时画面不在 Preview，而在右侧面板的网页页签里（ADR-0073）：画面在 WebView 的网页进程里解码，不进 Shell 进程。
- **执行进程内规范化。** 执行进程用内存安全解码器读取工具返回的原始截图，缩放到不超过 1280×800，并用固定参数重编码为规范 PNG（8 位 RGBA、无辅助块、单张不超过 2 MiB）。非 PNG/JPEG、超尺寸或超字节的输入直接丢弃，该步标为「无截图」；SVG 从不接受。
- **Host 不解码，Shell 只解码规范 PNG。** Host 按线程保存规范化后的字节并按 id 交给 Shell；Shell 仅通过 `EffectShot` 组件用 NSH `Image` 渲染这些字节，`fs.read` 能力保持为空。模型生成的图片、网页原图与 Markdown 图片均不到达此组件，ADR-053 D8 和 ADR-056 的 `images: false` 保持不变。
- **保护的不变量**：页面或第三方二进制控制的原始图片容器不进入 Host 与 Shell 的进程内解析面（ADR-052 D2 修订）。下游展示外部操作截图时，均在隔离执行进程内重编码为规范 PNG 后再按 id 交付 Shell。

**D7. 分发与许可。**

- 应用安装时预装 `cf` CLI（`npm install --global cf`，需 Node），并将 `agent-browser`（+ Chrome for Testing）与 `cua-driver` 经受控代理 `byok-desktop-browser`、`byok-desktop-computer` 默认注册进各 runtime 的任务 MCP 配置；Windows 上使用原生可执行文件路径，不使用 `.cmd` 垫片。
- **浏览器与电脑操作的程序由 Host 自己安装，用户不登记任何路径（owner 2026-12-07 决定，[#2882](https://github.com/Ancienttwo/byok-sdk/issues/2882)）。** 对应开关打开时，Host 在后台下载浏览器与桌面后端的原生程序，放在 `<hostStorageRoot>/tools/<kind>`（不在 `host/` 下，存储快照与恢复不复制它们）；浏览器另运行一次 `agent-browser install` 把 Chrome for Testing 下载到同一目录。Cua Driver 使用官方 GitHub Release 的原生程序与 SHA-256 摘要。版本取发布方的最新版，低于 runner 适配的最低版本即拒绝，新版照用，由 D3 的 `tools/list` 核对兜底。安装在临时目录完成、最后写入 `installed.json` 再改名就位，半成品永不被使用；同一类程序同时只有一次安装，首次 MCP 调用会等待安装结束；安装失败时调用返回错误，后续调用或设置页的「重试」会重新安装。
  - **保护的不变量**：Host 只运行与发布方摘要一致的程序（npm registry 的 `sha512` integrity，或发布方给出的 SHA-256），下载中被替换或截断的文件不会被执行。
  - **下游如何在此限制内完成同样的事**：新接入的后端只要有带摘要的发布渠道，就按同样方式由 Host 下载、校验、就位；没有可校验摘要的渠道不接入。
- **设置只有两个开关。** `Settings` 里只提供「让 Bot 使用浏览器」与「让 Bot 操作电脑」两个开关，默认打开；不想要就关掉。关闭后不再向 Turn 提供该能力，并结束对应会话。每个开关下显示程序状态：准备中、可以使用、失败（可重试）或本平台不支持。界面不出现程序名、文件路径或命令。
- **macOS 授权引导。** 电脑操作在 macOS 上需要「辅助功能」（读取并操作其他应用）与「屏幕录制」（Preview 截图），两项都记在本应用名下，因此由 app 进程自己检查和申请：申请时先把本应用列入对应面板再直接打开该面板，用户只需打开开关；设置页实时显示两项是否已允许。没有授权时，桌面调用返回 `needs_permission`，设置页提供打开系统设置的入口，而不是笼统的「在某一步停止」。
- 许可：`agent-browser` 为 Apache-2.0；Cua Driver 核心为 MIT。`cua-perception` 扩展为 AGPL，**不打包、不调用、不作为依赖**。
- 发布检查保留许可扫描：构建产物中出现任何 AGPL 组件即失败。

**D8. 对下游的限制汇总。**

| 限制 | 保护的不变量 | 下游如何在此限制内完成同样的事 |
| --- | --- | --- |
| 浏览器、桌面与用户启用的 MCP 工具统一走 Host 单层权限（`allow` / `ask` / `deny`）；原生 shell 与文件工具（含经 shell 调用的 `cf`）在 Claude Code、Pi 上由 Host 门禁执行，在 Codex、agy 上由 runtime 沙盒/模式约束；写操作默认 `ask`，站点/应用首次问一次，支付、提交、发布、删除等不可逆动作每次都问，复用现有确认卡 | MCP 与 Host 提供工具的授权及高风险确认只有一个跨运行时成立的权威，原生工具边界如实声明 | 为 MCP 与 Host 工具配置 Host 权限策略并复用现有确认卡（`Daemon.requestToolAuthorization`）；不依赖具体 runtime 的专有审批开关，也不另造第二套审批 UI |
| 浏览器资料由隔离 runner 托管（所有 Bot 共用一份，ADR-0073 D1）；桌面经唯一后端 `cua-driver mcp` 托管并全局串行化 | 模型参数改不了浏览器会话与资料；第三方二进制的原始解析与进程生命周期不污染 Host 与 Shell | 通过 Host 管理的 runner 入口向各 runtime 注入 MCP 配置，由 runner 按 botId 绑定页签和 session，资料共用，不向模型暴露原始路径或跨 Bot 会话参数 |
| K8 卡片执行统一采用两段 connector 契约（`start` + `settleCard` + `cancelCard`） | K8 的 `pass()` 不阻塞等待外部效果 | 短动作在 `start` 内完成后立即调用 `settleCard` |
| 具备原生 CLI 登录的工具或连接器一律走原生登录且优先 device-code 流程（如 Cloudflare 默认走 `cf auth login --no-browser`，应用和 SDK 不保存 token）；仅无原生登录的密钥（如 Worker 数据源密钥与 admin key）经 custody 进程保存并写入，不进 Host 内存与模型 | 应用和 SDK 不扩大账号 token 托管面；模型和提示词注入无法读取或外泄账号凭据、数据源密钥或 Worker admin key；桌面、无界面与云端 Host 走同一认证路径 | 在应用内展示 device-code 授权链接、一次性码和二维码（有本机浏览器时提供本机打开便利项），通过 `cf auth whoami` 等状态命令展示登录态；仅对无原生登录的密钥走 custody 表单与 custody 进程经 `cf` 下发 Worker secret |
| 预览不嵌 WebView，Shell 仅解码隔离进程重编码的规范 PNG | 不向 Shell 暴露网页渲染面或任意原始图片解析面（ADR-052 D2） | 截图统一在执行进程内缩放并重编码为规范 PNG 后按 id 交付 Shell |

## 3. 原则核对

**唯一事实来源。**

- 外部工具授权只有一个权威：Host 的单层工具权限策略（`allow` / `ask` / `deny`）与现有确认卡（D1）。
- K8 确认卡结果只有一个来源：`settleCard` 或 `runDeadlineMs` 截止结算（D2）。
- 浏览器 `session`、`namespace`、`profile` 参数只有一个构造者：隔离执行进程（D3、D4）。
- 桌面后端只有一套：Cua Driver（`cua-driver mcp`，D4）。
- 具备原生 CLI 登录的工具账号凭据只由对应 CLI 自行管理（如 Cloudflare 由 `cf` 管理），无原生登录的 Worker 数据源密钥与 admin key 只由 OS 凭据库加 custody 进程持有（D5）。
- 到达 Shell 的外部截图只有一种格式：执行进程编码的规范 PNG（D6）。

**第一性原理。** 用户要的是「Bot 能在各个 runtime 上顺畅地用浏览器、桌面、Cloudflare 和其他工具干活，同时高风险动作必须经我确认、凭据不泄露、不同 Bot 的登录态不串」。顺畅意味着默认配置就绪且常规交互按站点/应用授权放行，安全意味着权限由 Host 单一裁决、高风险和不可逆动作逐次确认、第三方进程与浏览器 profile 隔离、凭据留在 `cf` 与 custody 侧不进模型。

## 4. 后果与验收

- **好处。**
  - 线程 Turn 可在 Claude Code、Codex、agy、Pi 上开箱使用浏览器、桌面和 Cloudflare，无需用户手工折腾 token 或逐一配置。
  - 权限与确认体验在所有 runtime 上一致，且因线程并行执行，等待确认不阻塞 `main` 或同 Bot 的其他线程。
  - Cua Driver 一套后端同时覆盖 macOS、Windows 和 Linux，减少跨平台维护面。
  - 浏览器 profile 隔离、runner 生命周期清理、凭据隔离与 Shell PNG 解析面边界全部保留。
- **代价与残余风险。**
  - 首次访问新站点、新应用及所有高风险/不可逆操作仍需 owner 确认。
  - `cf` CLI 位于线程可调用路径上时，custody / 确认卡路径及 Claude Code、Pi 原生 shell 由 Host 权限门禁拦截写操作，Codex、agy 原生 shell 由 runtime 自身沙盒/模式约束，全运行时依赖 `cf` 自身凭据存储与环境变量过滤保证模型无法读取凭据文件或环境变量。
  - 桌面全局串行化意味着同一时间只能执行一个桌面写操作。
- **验收要点。**
  1. **跨运行时默认可用**：Claude Code、Codex、agy、Pi 上线程 Turn 默认注入 `byok-desktop-browser`、`byok-desktop-computer` MCP 配置与 `PATH` 上的 `cf`（附说明），无需用户开启。
  2. **权限与确认卡**：Host 对所有 runtime 的 MCP 与 Host 提供工具执行 `allow` / `ask` / `deny`（原生 shell/文件工具在 Claude Code、Pi 上走 Host 门禁，Codex、agy 走 runtime 沙盒/模式）；读操作默认 `allow`，写操作默认 `ask`；浏览器首次访问站点、桌面首次操作应用各问一次后放行（持久化于 `host/external-operations.json` `schemaVersion: 1` 的 `grants`）；支付、提交、发布、删除等不可逆动作每次必出确认；拒绝或超时返回结构化拒绝且不执行动作。
  3. **浏览器隔离与生命周期**：不同 Bot 的 `agent-browser` 调用使用各自 `bot-<botId>/profile` 目录与哈希推导的 `session`/`namespace`，模型参数无法覆盖 session/profile，cookie 互不可见；会话空闲、关闭、删除 Bot 与 Host 退出后 macOS/Windows/Linux 无残留孤儿进程。
  4. **桌面跨平台**：`cua-driver mcp` 在 macOS、Windows、Linux 上正常工作；macOS 打包应用的辅助功能与屏幕录制 TCC 归属本应用；并发桌面操作正确排队。
  5. **原生 CLI 登录与 Cloudflare 凭据隔离**：默认走 `cf auth login --no-browser` 在应用内展示授权链接、一次性码和二维码（有本机浏览器时可选 `cf auth login`），应用与 SDK 不保存 Cloudflare token；Settings 显示 `cf auth whoami` 且无 token 输入；custody 仅保存数据源 API 密钥与 Worker `admin key`；custody/确认卡及 Claude Code、Pi 写操作默认 `ask`；用哨兵值验证数据源密钥经 custody 调用 `cf` 写入 Worker 后，Host 内存快照、日志、账本和 ContextPack 中均无哨兵值。
  6. **两段 connector**：长耗时确认卡执行期间不阻塞其他 Bot 或线程的输入与送达；超时按结果未知结算，`cancelCard` 可中止。
  7. **截图与许可**：Shell 只收到规范 PNG，执行进程拒绝 SVG 和超限图片；构建产物许可扫描确认无 AGPL（`cua-perception`）组件。

## 5. 不采用的方案

- **仅靠各 runtime 自带的审批开关（`approveTools` / `auto`）。** Pi 忽略 `approveTools`，各 runtime 审批语义不一致，无法形成统一权限权威。
- **封闭的固定步数卡片脚本作为唯一浏览器/桌面入口。** 每次常规浏览和观察都要逐段确认，无法流畅完成真实网页和桌面任务。
- **为具备原生 CLI 登录的工具保存用户手工创建的 API token。** 既扩大应用与 SDK 的凭据托管面，又增加用户配置门槛；优先走 `<tool> auth login` 的 device-code 流程（如 `cf auth login --no-browser`，有本机浏览器时附本机打开便利项），桌面、无界面与云端 Host 共享同一条安全路径。
- **并存多套桌面后端并允许运行时切换。** 维护两套驱动和两套跨平台验收，违反单一事实来源。
- **让 WebView 直接打开外部网站，或让 Host/Shell 直接解码原始截图。** 违反 ADR-052 D2，并把外部渲染/解码风险引入高权限进程。实时画面按 ADR-0073 D2 只在本机查看页里显示。
- **打包或调用 Cua 的 `cua-perception`。** AGPL 许可不兼容。

## Deferred

- 按线程隔离的浏览器 profile（#2707 已列）。
- 把截图交给有视觉能力的模型。
- 浏览器实时推流显示。
