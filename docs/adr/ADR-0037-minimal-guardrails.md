---
schemaVersion: archcontext.adr/v1
title: "最小 guardrail，继承用户自己的 agent 配置"
decidedAt: 2026-10-07
appliesTo:
  - capability.sdk.sdk-root
---
# ADR-037：最小 guardrail，继承用户自己的 agent 配置

> **来源**：owner 于 2026-10-07 批准的内部计划 `plans/plan-20261007-1340-minimal-guardrails.md`（未纳入版本库；owner rulings 1–6，open items D1–D8）。
> **取代**：`sdk-architecture.md` §9.2「Permission bypass：REJECTED」、附录 A 的 ADR-011（runtime policy 必须精确表达，否则 fail-closed）与 ADR-015（runtime permission bypass / yolo flag）。
> **范围**：本 ADR 记录已经落地的决策。实现在 slices 1–5 的五个 commit 中（见文末）。本 ADR 不授权发布、推送或下游迁移。

## Context

SDK 把 Host 桥接到用户本机自己的 agent：Claude Code、Codex 与 Pi。每个 agent 都有自己的 guardrail 与自己的配置。例如 Claude 的 `~/.claude` settings、deny rules、sandbox 与 hooks，Codex 的 `config.toml`，Pi 的 agentDir 与 extensions。

旧设计在这些 agent 之上加了第二层 guardrail：`PermissionPolicy`（`auto/confirm/readonly/plan`）、三个 permission mapper、MCP readonly 过滤与 per-tool grants、Claude `--strict-mcp-config`、per-runtime env allowlist 与 key 剥离、egress sanitizer 与 `metadata-status` 默认投影、trusted launch cwd、tool/runtime implementation identity 与 attestation、Pi installation observation、Pi subagent custody 与 external-CLI custody、loader env deny。

第二层有三个问题：

- 它与 agent 自己的 guardrail 冲突。SDK 覆盖了用户的 MCP、sandbox 与 extension 配置，所以用户的规则不再生效。
- 无人值守的 session 中没有人回答审批提示。审批 gate 只会让 session 挂起，不会带来安全。
- 在 YOLO session 中，agent 已经有同一 OS user 的写权限。所以 launch cwd、loader deny 与 extension 隔离不再保护任何东西。

参考实现 OAR v0.29.0（`f1a2b88`）。SDK 现已改用公开 npm 包 `@botiverse/oar`（见 [ADR-0093](./ADR-0093-runtimes-from-published-oar.md)）。下面的引用指 v0.29.0：

- 「Sessions run YOLO by default … a gate is a hang, not safety. A host wanting isolation opts in」（`contracts/session.ts:90-99`）。
- 「The library is mechanism; the host chooses the policy」（`docs/spec/subagents.md:81`）。
- runtime 不能执行的选项被拒绝，不被丢弃（`contracts/session.ts:107`）。
- 继承完整环境；只移除 `CLAUDECODE`。
- 不传 `--mcp-config`、`--tools`、`--agents` 或 setting-source flags；继承用户配置（`docs/runtimes/claude.md:278-283`、`codex.md:198`）。
- Codex：`approvalPolicy: never`；sandbox 默认 `danger-full-access`；`OAR_CODEX_SANDBOX=inherit` 让 `config.toml` 生效。
- Pi：只预信任 session cwd。
- 没有可执行文件哈希或 attestation。版本只在 login 处有下限。
- Subagents：depth（默认 1）与 running（默认 4）上限，超限返回 typed refusal。

## Decision

Owner rulings（2026-10-07）：

1. Agent 版本只读取，不作为 gate（已在 `9acb5c66` 完成）。
2. 从 task offer 删除 `PermissionPolicy`。协议版本升级。
3. 删除 `readonly` 与 `plan` task intent。
4. Agent 默认按用户自己的规则运行，没有人回答的请求一律拒绝。只有本机用户能让 agent 不经询问地运行（`DaemonConfig.runWithoutAsking`，默认关）。2026-12-24 修订，原裁定是 YOLO。
5. 继承用户自己的限制配置：sandbox、allow/deny rules、MCP 配置、extensions、`~/.claude`、`config.toml`、Pi agentDir。SDK 不预设用户 agent 的配置方式。
6. 最小原则：只有当一个 gate 保护 SDK 拥有、而 agent 看不到的不变量时，才保留它。

Owner 对 open items 的决定（2026-10-07）：

- **D1 Codex sandbox**（2026-12-24 修订）：默认沿用用户 `config.toml` 的审批策略与 sandbox；用户两者都没选 sandbox（`sandbox_mode` 与 `default_permissions`）时，给工作目录 `workspace-write`（不含系统 `/tmp`）。用户打开 `runWithoutAsking` 后是 `approvalPolicy: never` 加 `danger-full-access`，即使用户配置了 `sandbox_mode` 也一样。用户自定的规则仍然有效，见 [2026-12-24 的决定](https://github.com/aimpact-inc/byok-rust/issues/267#issuecomment-8031344811)。Host 的 `codexSandbox` 只能取 `read-only`、`workspace-write` 或 `inherit`。
- **D2 环境**：跟随 OAR。继承完整环境，移除 `CLAUDECODE`；#399 owner-approved amendment：最后覆盖 `TMPDIR`/`TEMP`/`TMP` 到该 Execution 的受管 runtime 目录，保留默认 24 小时 disposal 后 TTL，不限制 detached shell 语义。保留 `BYOK_*` deny（SDK key custody）。
- **D3 API keys**：跟随 OAR。Claude 与 Codex 不剥离 provider key。Pi BYOK lane 保留它的 key custody。
- **D4 Agent egress**：跟随 OAR（「nothing gated, nothing dropped」）。记录原样发给 Host。删除 egress sanitizer 与默认内容省略。保留 spool 与 backpressure。
- **D5 MCP `tools/list` probe**：只为 Pi 保留。
- **D6 Prepared lane**：保留功能，删除它的 attestation 绑定。
- **D7 Attestation**：删除整个 stack。
- **D8 Pi cwd trust**（2026-12-24 修订，#3559）：跟随 OAR，在 `runWithoutAsking` 打开或带有 `toolAuthorization` 时预信任 session cwd，加载项目 `.pi/extensions`。在 `runWithoutAsking` 关闭且没有 `toolAuthorization` 时，cwd 按 untrusted 处理，不加载项目设置/扩展，也不加载 `pi-subagents`（含用户安装的 `pi-subagents` 包），以免在命令被拒绝时绕过 gate 执行项目代码或无 gate 子进程。

每个 agent 的目标形态：

| Agent | SDK 设置 | 从用户继承 |
| --- | --- | --- |
| Workspace | cwd = 用户指定的 workspace（`workspaceRoot` / task `workspaceDir`）或 Agent home | — |
| Claude | 默认 `--permission-mode acceptEdits --permission-prompts none`，加上本机已经给出的 allow rules；`runWithoutAsking` 打开时 `--dangerously-skip-permissions` | `~/.claude`（settings、allow/ask/deny rules、sandbox、MCP、hooks） |
| Codex | 默认只在用户没选 sandbox 时给 `workspace-write`（不含系统 `/tmp`）；`runWithoutAsking` 打开时 `approvalPolicy: never` 加 `danger-full-access` | `config.toml`（审批策略与 sandbox） |
| Grok | 只在 `runWithoutAsking` 打开时使用：`--always-approve` | 用户自己的规则 |
| dsh | 默认 `workspace-write`；打开时 `danger-full-access` | — |
| OpenCode | 只在 `runWithoutAsking` 打开时使用；它提出的请求都答 `cancelled` | 用户自己的 `permission` 配置 |
| agy | 只在 `runWithoutAsking` 打开时使用；关闭时 offer 在 claim 前以 `tool_authorization_unsupported` 拒绝，macOS 主对话除外（它有自己的 deny rules） | — |
| Pi | 默认（无 `toolAuthorization`）：拒绝命令，`write`/`edit` 限于工作目录和可写共享目录（拒 symlink、hardlink、`.byok`），`read` 与网页开放（`read` 目录列出条目），不信任项目配置/扩展且不加载 `pi-subagents`；`runWithoutAsking` 打开时预信任 session cwd 并放行全部工具 | agentDir、用户级 extensions、skills |

只读 Turn（Bot 主对话）在两档下相同：Claude 用 `default` 模式并去掉写工具，SDK 没有点名也没有禁用的工具（例如 `RemoteTrigger`、`CronCreate`）会被拒绝，Codex 用 `approvalPolicy: never` 加 `read-only`。

Native-interaction 模式是 Host 显式 opt-in 的本地 seam：只转发结构化问题。Claude 用 `--permission-prompt-tool stdio --permission-mode acceptEdits`，非 `AskUserQuestion` 的 `can_use_tool` 只在 `runWithoutAsking` 打开时 allow，否则 deny；Codex 的原生 approval 请求按该请求自己的 schema 答拒绝（不恢复双闸）。

## Consequences

**SDK 仍然拥有的不变量（Keep）**：

- Toolset registry：Host 只发送逻辑 toolset id；command 与 env 留在 operator 的本地配置中（Host 到本机 exec 的边界）。
- SDK 保留的 MCP 名称与 helper preflight。
- Host content-read gate（Host 对 workspace、transcript、artifact 的读取）。
- Path-mutation gate、Agent-home 单写者 lease、Git workspace lease。
- Process-tree / Job Object kill，duration 与 output 上限。POSIX 残留与 OAR 相同：父进程在 SDK 读进程表之前已退出的进程被 init 收养，SDK 不结束它（例如 Claude 与 Pi 在独立 session 中执行 `cmd &` 留下的后台进程）。
- Audit log 脱敏。
- BYOK provider key custody：`BYOK_*` env deny，daemon 中没有 provider key，Pi BYOK key 投影目录。

**现在由用户与 agent 负责的事项**：

- 文件系统与网络限制，由用户自己的 agent 规则决定。SDK 不再拒绝 `network:false`、`readonly`、`plan` 或 `confirm`，因为这些字段已经不存在。需要隔离的 Host 或用户要使用 agent 自己的 sandbox、deny rules，或者 OS 边界（容器、VM、单独的 OS user）。
- 用户 MCP 配置、extension、skill 与 hook 的内容。它们按用户的配置加载。
- 环境中的 secret。task child 继承 daemon 的完整环境（只移除 `CLAUDECODE` 与 `BYOK_*`），包括 provider API key 与 `NODE_OPTIONS`、`LD_*`、`DYLD_*` 等 loader 变量。
- Agent egress 的内容。SDK 不过滤、不脱敏、不省略。Host 决定保存与展示什么。
- 运行时可执行文件的来源。SDK 不对 tool 或 runtime 可执行文件做哈希或 attestation。

**运维注意事项**：

- 以 root 运行且 `runWithoutAsking` 打开时，Claude 拒绝 `--dangerously-skip-permissions`，除非环境标记了 sandbox。要在 daemon 实际使用的 OS user 上验证。
- 协议从 v1 升到 v2，没有 v1 reader。server 与 client 必须一起升级。升级前要排空 v1 mailbox 行。
- Input-preparation record 升到 version 10。prepared binding 与 surface digest 升到 v3，Pi MCP fingerprint 升到 v2。在此之前准备的 record 会以 `preparation_tool_binding_digest_mismatch` decline，需要重新准备。
- `createDaemon` 对已删除的配置键抛错：`permissionDefaults`、`mcpLaunchCwd`、`agentEgress.sanitizer`、`toolImplementationAuthority`。
- `@byok-sdk/implementation-identity` 退役，后续 train 不再发布它。
- 去掉 launch-cwd guard 后，同一 uid 的代码可以在 session cwd 放置 `bunfig.toml` preload。`runWithoutAsking` 打开时 agent 本来就能运行任何命令，这不增加新的权限。关闭时 agent 能写 session cwd，但不能随意运行命令，所以这样一个文件会让它在下一次启动时得到执行；SDK 不防这条路径。
- 已安装的 Pi closure 只读取，不做哈希 gate（2026-10-07，上游 1.1.0 发布后）。prepared lane 的 runtime identity 来自 SDK pin。release check 只精确检查五个 direct pin，四个 indirect 包只记录版本。

## Implementation

| Slice | Commit | 内容 |
| --- | --- | --- |
| 1 | `9c6df0fc` | 删除 `PermissionPolicy`、`permissionModes`、mapper、mode admission、MCP readonly 过滤、per-tool grants；`PROTOCOL_VERSION` 1 → 2；Claude 使用 `--dangerously-skip-permissions` |
| 2 | `f625f36b` | 继承用户配置：删除 Claude `--strict-mcp-config`、Pi `noExtensions`/`noSkills`；`codexSandbox`；完整环境；Claude/Codex 不剥离 key |
| 3 | `64c55c20` | Agent egress 原样发给 Host；删除 sanitizer 与 `metadata-status` |
| 4 | `cf1979cc` | 删除 trusted launch cwd 与 MCP launcher wrapper；Pi 预信任 session cwd |
| 5 | `dc44c994` | 删除 attestation stack、Pi installation observation、custody 与 external-CLI custody、loader env deny；简化 prepared lane |

## Status

**Accepted（owner，2026-10-07）**。已实现于 slices 1–5。取代 `sdk-architecture.md` §9.2、ADR-011 与 ADR-015。

## 修订说明（2026-10-13）

- 来源行引用的计划 `plans/plan-20261007-1340-minimal-guardrails.md` 在 #390 后不再跟踪，来源行已改为纯文本路径。决策以本 ADR 正文为准。

## 修订说明（2026-12-24，#3557）

Owner 决定跟随 Rust：agent 默认不再绕过用户自己的规则，裁定 4、D1 与形态表已按此改写。

- **为什么能改**：Context 里“没有人回答的审批会让 session 挂起”仍然成立，所以默认档从不等人，agent 要问的调用当场拒绝，Turn 继续。
- **谁能打开**：只有本机用户。Offer 没有这个字段，control socket 没有这个方法，`resolveOfferOptions` 与 `Daemon` 也没有入口。嵌入 daemon 的产品传一个函数，自己的设置文件仍是唯一保存处。值按 offer 读一次，运行中的任务保持开始时的值。
- **本机已经给出的东西照常可用**：设备加的 MCP server、Agent home 与共享文件夹的读取、网页，以及工作目录与可写共享文件夹里的写入。用户自己的 deny 与 ask 规则优先。
- **SDK gate 只会更严**：`auto` 放行的调用仍由 Claude 自己的规则决定；有人刚批准的调用、本机 artifact 规则点名的调用，只免去 Claude 本来要问的那一次，用户的 deny 与 ask 规则照样生效。
- **续接**：session handoff 记下开始时的值，换了档的续接在 claim 前以 `reader_session_unavailable` 拒绝，由 Host 开新 session。没有记录的旧 session 按“打开”算。只读 Turn 与 Pi 不检查，只读续接保留原来的记录。
- **不能守住用户规则的 agent**：agy、Grok 与 OpenCode 在关闭时不使用（`onlyWithoutAsking`）。Grok 1.0.112 的 `agent stdio` 不遵守 `dontAsk`；OpenCode 默认允许一切，而 SDK 能加的每一层配置都排在用户全局配置之后，会反过来盖住用户的规则。证据见 `docs/adapter-capabilities.md`。
- **Agent home 里的配置不是用户的规则**：同一个 home 可以有多个 agent 写入，所以无论开关在哪一档，只读 Turn 也一样，都不加载那里的配置。Claude 用 `--setting-sources=user`，连订阅任务之前的 `auth status` 也带上；Codex 用 `-c projects={...}` 把 home 标为 untrusted。不标的话，Codex 只要能写这个目录，就会在用户的 `config.toml` 里写上信任它，再加载里面的 `.codex/`（Codex 0.179.0 实测，byok-rust#281）。人设文件由 SDK 自己传入。daemon 的每个任务都在 Agent home 里运行；只有直接调用 adapter、没有 `agentRef` 的运行保留所在目录的配置。Pi 在 `runWithoutAsking` 关闭且无 `toolAuthorization` 时按 untrusted 处理 cwd（不加载项目 `.pi/extensions`、设置或 `pi-subagents`）；在 `runWithoutAsking` 打开时按 D8 预信任目录，除非 Host 设 `runtimes.pi.agentUserContext: 'excluded'`；agy 没有已知的选项。OpenCode 会加载 home 里的 `opencode.json`、`opencode.jsonc` 与 `.opencode/`，Grok 会加载用户在 Grok 里信任过的目录的 `.grok/config.toml`；这两个只在开关打开时运行，SDK 不另设防护。
- **Codex 用用户现在的值**：审批策略、审阅者、sandbox 或 permission profile 在每次续接时都重新传入，项目层的值不算用户的选择。
- **Windows 上的 Codex**：用户配置里没有 `windows.sandbox` 时，它对每条命令和每次文件改动都要询问，工作目录里也一样，于是全部被拒绝；Bot 的 dream 什么也没写，仍以成功结束（byok-rust#267 实测）。所以关闭时，用户没有选过，SDK 就选 `unelevated`：不需要管理员权限，写不出工作目录，但挡不住命令联网。Host 设 `inherit` 时不加。
- **Pi 同样受开关控制（#3559，对齐 byok-rust#291）**：Pi 没有内置权限模式。`runWithoutAsking` 关闭且没有交互式 `toolAuthorization` 时，SDK 在普通 RPC 与 durable lane 上挂上无人值守 gate：`bash`/`powershell` 当场拒绝并返回失败结果（`"The user of this device does not let agents run commands without asking. To see what is in a folder, read the folder."`），Turn 继续，工具列表不变；`write`/`edit` 仅限工作目录和用户共享出来可写的目录，拒绝含 symlink、hardlink、`.byok` 或 `file:` URL 的路径，也拒绝其中任何一层的 `.git` 与 `.agents`（不分大小写；文件系统会当成同一个目录的写法也算，例如 Linux 上 FAT 卷的 `GIT~1` 和 `.git.`；owner，2026-12-27，#3605）：`.git` 里的钩子和设置会在以后有人运行 `git` 时生效，`.agents/skills` 会进入以后的 Codex 会话，那时开关管不到；`read`、网页、MCP 工具与用户级扩展保持开放；`read` 目录时列出条目（含隐藏项，排序，目录以 `/` 结尾，不递归、不跟随 link，上限 100,000 条，受 `offset`/`limit` 限制；拒绝命令时去掉 >50 KB 单行的 `Use bash: sed` 提示）；并且不信任项目配置/扩展、不加载 `pi-subagents`。代价与 `byok-rust` ADR-0004 一致：关闭时 Pi 无法通过 shell 搜索、移动或删除文件（含不带 `byokagentmemory` MCP 的夜间记忆整理，与 `memoryLane` 现状一致；带 `byokagentmemory` 的普通 `read-write` 任务仍可通过 `memory_save` 的 `delete` 删除记忆页）。`.git` 与 `.agents` 的检查只看名字：macOS 在 exFAT 上会把 U+F000 到 U+F0FF 的一些字符读成点或去掉，所以路径里带这些字符的名字一律拒绝；它也挡不住在工作目录里拼出一个 `git` 会当成裸仓库的目录；`.codex` 仍可写。`runWithoutAsking` 打开、只读 Turn、`memoryLane` 与带 `toolAuthorization` 的 Bot 线程保持不变。
