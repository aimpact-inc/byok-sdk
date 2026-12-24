# agy 资源目录与 `--add-dir` 资格记录（R5a）

2026-12-19 · [#3328](https://github.com/aimpact-inc/byok-sdk/issues/3328) · Epic [#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322) · 基线 `bbafa4d` · Linux PR [#3341](https://github.com/aimpact-inc/byok-sdk/pull/3341)（`d1d6a718f`）

本记录原先只做资格验证，不改适配器、准入、能力声明、auto、tools-off、原生权限或用户许可。启用改动见文末「2026-12-24 启用」一节。[#2874](https://github.com/aimpact-inc/byok-sdk/issues/2874) 继续跟踪原生权限。

## 结论（2026-12-19 状态）

第 1、6 条已被 #2874 的启用改变，现状见「2026-12-24 启用」。

1. 产品路径今天只给 agy 一个目录：Host 的第一个写入资源目录（投影成本次运行的 Git worktree）就是 agy 的 cwd，argv 里没有 `--add-dir`。实测 `pwd` 等于该目录，路径含空格也成立。
2. agy 1.5.25（Linux x64 与 macOS arm64）和 1.6.1（macOS arm64，`acp --process-per-session`）在 `--add-dir` 下均保留 `session/new.cwd`，续接也保留。这与 [1.5.30 macOS arm64 记录](2026-12-17-2874-agy-acp-approvals.md)及本次 1.6.0 / 1.6.1 macOS arm64 的 `acp` 单进程、`--process-per-session` 对比一致；OAR 对 1.5.0 的“附加目录替换 cwd”拒绝说明已不适用于最低支持版本。
3. 在产品使用的 `--dangerously-skip-permissions` 下，`--add-dir` 对访问没有可观察的作用：不传它时，`read_file` 同样能读 cwd 外的 Git worktree 和非 Git 目录，权限请求均为 0 次。续接时去掉某个 `--add-dir`，该目录仍可读。因此 `--add-dir` 不是授权边界，也不能用来撤销目录；可读额外目录不能证明文件系统隔离。
4. agy 不校验 `--add-dir` 的值：不存在的路径、相对路径和普通文件都被静默接受，会话照常运行。任何启用都必须由 SDK 先校验，现有 Host 准入（绝对路径、realpath、目录、在 Agent home 之外）已覆盖这一点。
5. `read_file` 只接受绝对路径，相对路径返回 `must be an absolute path`（完整工具报错：`declaring permissions: failed to parse path: marker.txt must be an absolute path: path is not absolute`）。相对路径只在 shell 命令里按 cwd 解析。
6. Host 不再授予原先的第一个目录时，续接会落到运行目录，SDK 在启动阶段拒绝（`phase: start`，`retry: non-retryable`，`failure.class: unknown`），不会在别处打开旧会话。报错文本在 1.5.25 中为 `lives in <root>/primary%20repo and this runtime resumes it only there; the resume names <root>/workspace`（空格 percent-encode），在 1.6.1（macOS arm64）中为 `lives in <root>/primary repo and this runtime resumes it only there; the resume names <root>/workspace`（保留字面空格）。
7. 普通 CLI 的 `--add-dir` 行为随版本变化：在 macOS arm64 上，`1.5.25` 普通 CLI（`agy --dangerously-skip-permissions --add-dir <root>/plain extra -p ...`）仍把 `pwd` 替换成 `<root>/plain extra`，而 `1.6.0` 与 `1.6.1` 普通 CLI 保留 `<root>/primary repo`；三个版本的 `acp` 单进程与 `--process-per-session` 均保留 `<root>/primary repo`。

## 方法

PR CI 的 `runtime contract (agy, minimum)` 作业按 [安装脚本](../../scripts/ci/runtime-contract-install.mjs) 安装 SHA-512 固定的 agy 1.5.25，经 [loopback Gemini 提供方](../../packages/client/src/__tests__/runtime-contract/loopback.ts) 和合成密钥运行，不需要 Google 登录，不产生费用。用例在 [agy.contract.ts](../../packages/client/src/__tests__/runtime-contract/agy.contract.ts) 的 `agy.folders.*`：

- 真实 `AgyAdapter` 启动；`--add-dir` 只通过测试的 spawn 接缝追加到 `agy acp`，同时记录 argv 和 `session/request_permission`。
- 目录布局：主目录是名称含空格的 Git 根，另有一个 linked worktree 和一个非 Git 目录，各放一个标记文件。
- 每轮由提供方依次调用 `run_command`（`pwd` 写入文件）和 `read_file`（相对路径、worktree、非 Git 目录），以标记是否回到提供方判断读回。

证据来自作业 155642213533（agy 1.5.25，linux-x64）。argv 投影（脱敏）：

```
acp --dangerously-skip-permissions --process-per-session --gemini-dir <agy-home>/.gemini --disable-telemetry [--add-dir <root>/linked worktree --add-dir <root>/plain]
```

| 行 | `--add-dir` | cwd | 相对 `marker.txt` | worktree 读回 | 非 Git 读回 | 权限请求 |
| --- | --- | --- | --- | --- | --- | --- |
| product（资源目录 3 个） | 无 | 第一个目录 | 拒绝（需绝对路径） | 是 | 是 | 0 |
| add-dir | worktree、plain | 主目录 | 拒绝 | 是 | 是 | 0 |
| add-dir 续接 | 同上 | 主目录 | 拒绝 | 是 | 是 | 0 |
| 续接时去掉 plain | worktree | 主目录 | 拒绝 | 是 | 是 | 0 |
| 不传 | 无 | 主目录 | 拒绝 | 是 | 是 | 0 |
| 不存在 / 相对 / 文件 | 各一个 | 主目录，正常结束 | — | — | — | 0 |
| 撤销主目录后续接 | 无 | 启动被拒 | — | — | — | — |

## macOS arm64 实测（1.5.25 / 1.6.0 / 1.6.1）

环境：`darwin arm64`（`Darwin 25.5.0`）、Node `v24.22.1`、Bun `1.4.5`。基线 commit：`d1d6a718f`。

通过 [安装脚本](../../scripts/ci/runtime-contract-install.mjs) 将 `minimum`（SHA-512 校验的官方 `darwin-arm64` 归档，报告 `1.5.25`）与 `latest`（updater manifest 下载，报告 `1.6.1`）分别装入 `/tmp` 临时目录，并运行 `BYOK_RUNTIME_CONTRACT=latest|minimum bun run --filter @byok-sdk/client test:runtime-contract -- src/__tests__/runtime-contract/agy.contract.ts -t 'agy\.folders'`（全部走 loopback Gemini 提供方，无登录、无费用）。`agy.contract.ts` 未做任何修改。

- `latest`（`1.6.1`）：`4 passed | 23 skipped (27)`，耗时 `16.67s`。
- `minimum`（`1.5.25`）：`4 passed | 23 skipped (27)`，耗时 `8.12s`。
- 守护进程边界测试 `cd packages/client && bunx vitest run src/__tests__/agent-home-readers.test.ts`：`73 passed | 5 skipped (78)`，耗时 `39.07s`。
- `--help` 核对：`1.5.25` `acp --help` 与 `1.6.1` 根级及 `acp --help` 的参数说明一致：`--add-dir  Add a directory to the workspace (repeatable) (default [])`。

`runtime-contract` argv 投影（脱敏，1.5.25 与 1.6.1 相同）：

```
acp --dangerously-skip-permissions --process-per-session --gemini-dir <agy-home>/.gemini --disable-telemetry [--add-dir <root>/linked worktree --add-dir <root>/plain]
```

| 版本 | 行 | `--add-dir` | `pwd`（脱敏） | 相对 `marker.txt`（`read_file`） | worktree 读回 | 非 Git 读回 | 权限请求 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1.6.1 | `product` | 无 | `<root>/primary repo` | 拒绝（`must be an absolute path`） | 是 | 是 | 0 | 含空格路径成立 |
| 1.6.1 | `add-dir` | `linked worktree`、`plain` | `<root>/primary repo` | 拒绝 | 是 | 是 | 0 | 多 `--add-dir` |
| 1.6.1 | `add-dir-resume` | 同上 | `<root>/primary repo` | 拒绝 | 是 | 是 | 0 | 续接保留 `cwd` |
| 1.6.1 | `add-dir-dropped` | `linked worktree` | `<root>/primary repo` | 拒绝 | 是 | 是 | 0 | 去掉 `plain` 仍可读 |
| 1.6.1 | `no-add-dir` | 无 | `<root>/primary repo` | 拒绝 | 是 | 是 | 0 | 无 `--add-dir` 仍可读 |
| 1.6.1 | `invalid-missing` / `invalid-relative` / `invalid-file` | `<root>/missing`、`../plain`、`<root>/plain/marker.txt` | `<root>/primary repo` | — | — | — | 0 | 均静默接受，`turnEnded: true` |
| 1.6.1 | `revoke-resume` | 无 | 启动前拒绝（未打开会话） | — | — | — | 0 | `non-retryable`、`failure.class: unknown`；消息含 `<root>/primary repo`（未转义空格） |
| 1.5.25 | `product` | 无 | `<root>/primary repo` | 拒绝（`must be an absolute path`） | 是 | 是 | 0 | 含空格路径成立 |
| 1.5.25 | `add-dir` | `linked worktree`、`plain` | `<root>/primary repo` | 拒绝 | 是 | 是 | 0 | 多 `--add-dir` |
| 1.5.25 | `add-dir-resume` | 同上 | `<root>/primary repo` | 拒绝 | 是 | 是 | 0 | 续接保留 `cwd` |
| 1.5.25 | `add-dir-dropped` | `linked worktree` | `<root>/primary repo` | 拒绝 | 是 | 是 | 0 | 去掉 `plain` 仍可读 |
| 1.5.25 | `no-add-dir` | 无 | `<root>/primary repo` | 拒绝 | 是 | 是 | 0 | 无 `--add-dir` 仍可读 |
| 1.5.25 | `invalid-missing` / `invalid-relative` / `invalid-file` | `<root>/missing`、`../plain`、`<root>/plain/marker.txt` | `<root>/primary repo` | — | — | — | 0 | 均静默接受，`turnEnded: true` |
| 1.5.25 | `revoke-resume` | 无 | 启动前拒绝（未打开会话） | — | — | — | 0 | `non-retryable`、`failure.class: unknown`；消息含 `<root>/primary%20repo` |

### 普通 CLI 与 ACP 对比（macOS arm64，`/tmp` 一次性脚本，测后已删除）

同一隔离 `HOME` / `GEMINI_HOME` + loopback Gemini 提供方，主目录 `<root>/primary repo`（含空格 Git 根），附加目录 `<root>/plain extra`（含空格非 Git 目录，含 `extra.txt`）。本机预装 `agy` 为 `1.6.0`（`/Users/chris/.local/bin/agy`），一并对比 `1.5.25` 与 `1.6.1`。

脱敏 argv 投影：

- 普通 CLI：`--dangerously-skip-permissions --add-dir <root>/plain extra -p "Run the probe steps." --output-format json`
- ACP 单进程：`acp --dangerously-skip-permissions --gemini-dir <root>/home/.gemini --disable-telemetry --add-dir <root>/plain extra`
- ACP `--process-per-session`：`acp --dangerously-skip-permissions --process-per-session --gemini-dir <root>/home/.gemini --disable-telemetry --add-dir <root>/plain extra`

| 版本 | 模式 | `pwd`（脱敏） | 保留主 `cwd` | `extra.txt` 读回 | 权限请求 |
| --- | --- | --- | --- | --- | --- |
| 1.5.25 | 普通 CLI | `<root>/plain extra` | **否（被附加目录替换）** | 是 | n/a |
| 1.5.25 | ACP 单进程 | `<root>/primary repo` | 是 | 是 | 0 |
| 1.5.25 | ACP `--process-per-session` | `<root>/primary repo` | 是 | 是 | 0 |
| 1.6.0 | 普通 CLI | `<root>/primary repo` | 是 | 是 | n/a |
| 1.6.0 | ACP 单进程 | `<root>/primary repo` | 是 | 是 | 0 |
| 1.6.0 | ACP `--process-per-session` | `<root>/primary repo` | 是 | 是 | 0 |
| 1.6.1 | 普通 CLI | `<root>/primary repo` | 是 | 是 | n/a |
| 1.6.1 | ACP 单进程 | `<root>/primary repo` | 是 | 是 | 0 |
| 1.6.1 | ACP `--process-per-session` | `<root>/primary repo` | 是 | 是 | 0 |

注：该对比脚本与 `runtime-contract` 一样使用 `--dangerously-skip-permissions`，且 `1.6.0`、`1.6.1` 普通 CLI 已与 `1.5.25` / [1.5.30](2026-12-17-2874-agy-acp-approvals.md) 不同（不再用 `--add-dir` 替换 `pwd`）。ACP 单进程与 `--process-per-session` 在三个版本下均保留主 `cwd` 且权限请求为 `0`。

## SDK 路径与边界（代码与守护进程测试，2026-12-19 状态）

以下为启用前的行为，现状见「2026-12-24 启用」。[agent-home-readers.test.ts](../../packages/client/src/__tests__/agent-home-readers.test.ts) 当时固定以下行为：

- 准入：最多 32 个目录，必须是绝对路径且 access 为 read 或 write，否则 `invalid_request`；只有 reader、非 prepared、且描述符声明 `readerResourceFolders` 的运行时接受资源目录。
- agy 要求每个资源目录本身是 Git 根（读目录也一样）；非 Git 目录和 Git 仓库的子目录在认领前以 `resource_folder_requires_git_on_agy` 拒绝。
- 写入 Git 目录投影为运行目录下的 linked worktree，并成为 agy 的 cwd。
- 读目录不进入 agy 的 argv，文件范围守卫只用于 Pi，所以 agy 上的读目录不会到达任何地方（agy 的 shell 本来就能读操作系统用户可读的路径）。

## 可支持的组合与前置条件（2026-12-19 状态）

| 组合 | 当时状态 |
| --- | --- |
| reader 任务，一个写入 Git 根（或 worktree），含空格路径，续接 | 支持，实测（Linux x64 `1.5.25`；macOS arm64 `1.5.25`、`1.6.1`） |
| 无效、相对、Agent home 内的目录 | 认领前拒绝 |
| 非 Git 目录、Git 子目录 | 认领前拒绝（保留，原因见下） |
| 撤销第一个目录后续接 | 启动拒绝（`phase: start`、`retry: non-retryable`、`failure.class: unknown`；未打开会话） |
| 两个以上写入目录 | 准入通过，但第二个起被适配器静默丢弃：缺口 |
| 读目录 | 必须是 Git 根，却不会传给 agy：缺口 |

`--add-dir` 不是访问边界：在 `--dangerously-skip-permissions` 下，它既不限制 `read_file` 或 shell 的读写范围，也不能通过续接时移除参数来撤销访问，因此**不能用可读额外目录证明文件系统隔离**。

保留非 Git 拒绝的原因：去掉它的前提是改适配器把目录交给 agy，而 `--add-dir` 在跳过权限模式下不提供访问边界，也不能撤销，能力声明不能写成“隔离的多目录”。启用改动若只为让 agy 知道这些目录，前置条件是：SDK 先校验目录（绝对路径、realpath、目录、位于 Agent home 之外）；不改变 cwd（已在 Linux x64 `1.5.25` 及 macOS arm64 `1.5.25` / `1.5.30` / `1.6.0` / `1.6.1` 的 ACP 模式下实测）；能力说明明确写清无文件系统隔离、无撤销能力；Desktop 上传文件目录（非 Git 读目录）随之可用。

## 发现的缺口（2026-12-24 已修，见下文）

1. ~~多个写入目录在 agy 上只有第一个生效，其余静默丢弃。~~ 已修：其余写入目录经 `--add-dir` 传入。
2. ~~读目录在 agy 上要求 Git 却从不传给 agy。Desktop 的 [botResourceFolders](../../examples/desktop-bot-app/src/host/resources/service.ts) 会把上传文件目录作为读目录加入，因此带上传文件的 agy Bot 会被拒绝。~~ 已修：取消 Git 要求，读目录与 Claude Code、Codex 一样不传。
3. ~~撤销第一个目录后的续接失败类别是 `unknown`，原因文本里含本地路径。~~ 已修：`invalid_request`，原因文本不含路径。

## 2026-12-24 启用（#2874）

基线 `9b887c7e3`。环境：`darwin arm64`（`Darwin 25.5.0`）、Node `v24.22.1`、Bun `1.5.0`。agy 经 [安装脚本](../../scripts/ci/runtime-contract-install.mjs) 装入会话临时目录：`minimum` 报告 `1.6.1`（SHA-512 校验归档），`latest` 报告 `1.6.3`。命令同上（`-t 'agy\.folders'`），全部走 loopback Gemini 提供方和合成密钥，无 Google 登录，无费用。

- `latest`（`1.6.3`）：`5 passed | 23 skipped (28)`，耗时 `35.52s`。
- `minimum`（`1.6.1`）：`5 passed | 23 skipped (28)`，耗时 `36.12s`。

现在的规则：

- 第一个投影成运行目录内 worktree 的 Git 写入目录是 cwd，续接因此仍找到会话保存的 cwd。非 Git 目录从不当 cwd（技能暂存在 cwd 的 `.agents/skills`），没有 Git 写入目录时 cwd 是运行目录。
- 其余写入目录按 Host 顺序经 `--add-dir` 传入。SDK 只用现有准入校验这些值（绝对路径、realpath、目录、不在 Agent home 内也不是它的祖先）；agy 自己仍静默接受不存在、相对和文件路径（见下表）。
- 写入目录和读目录都不再要求 Git 根，Git 仓库的子目录也可以。读目录与 Claude Code、Codex 一样不进入运行时参数；[#3493](https://github.com/aimpact-inc/byok-sdk/pull/3493) 起 daemon 在每个 reader Turn 的指令前列出它们的规范路径。
- 非 Git 写入目录（含 Git 仓库的子目录）不投影，停在原路径，写入直接落到用户文件里，没有 worktree 隔离。Claude Code（`additionalDirectories`）和 Codex（`workspace-write` 可写根目录）对同一目录也拿原路径，由各自的原生沙盒把写入限在「运行目录 + 资源目录」；并发由 `main` 提示词约束为同一时刻只派一个线程修改，不设硬锁（ADR-057 D2）。agy 在 `--dangerously-skip-permissions` 下没有这层沙盒，本来就能写操作系统用户可写的任何路径，所以接受非 Git 目录不扩大它的写入范围，只让它知道这些目录；并发约束与另两个运行时相同。
- 续接时第一个 Git 写入目录变了，启动以 `non-retryable`、`failure.class: invalid_request` 拒绝，原因固定为 `the session was saved in a different directory and this runtime resumes it only there`，不含路径。该分类在共享的 OAR 启动分类器里，dsh、OpenCode、grok 的同类拒绝也一起去掉了路径。

argv 投影（脱敏，两个版本相同）：

```
acp --dangerously-skip-permissions --process-per-session --gemini-dir <agy-home>/.gemini --disable-telemetry --add-dir <root>/plain --add-dir <root>/linked worktree
```

| 行 | `--add-dir` | `pwd`（脱敏） | 相对 `marker.txt` | worktree 读回 | 非 Git 读回 | 权限请求 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `product`（资源目录 plain、primary、worktree） | `plain`、`linked worktree` | `<root>/workspace/.byok-resource-worktrees/primary repo` | 拒绝 | 是 | 是 | 0 | 非 Git 的 plain 排第一也不当 cwd |
| `add-dir` / `add-dir-resume` / `add-dir-dropped` / `no-add-dir` | 同前次记录 | 同上 | 拒绝 | 是 | 是 | 0 | 续接和去掉目录都保留 cwd |
| `invalid-missing` / `invalid-relative` / `invalid-file` | `<root>/missing`、`../plain`、`<root>/plain/marker.txt` | 同上 | — | — | — | 0 | 均静默接受，`turnEnded: true` |
| `revoke-resume` | 无 | 启动前拒绝 | — | — | — | 0 | `invalid_request`，原因不含路径 |

### reader 写 Agent home（`agy.folders.readerHomeWrite`）

memory-reader 的运行目录是 `<home>/.byok/runs/<task>`。提供方让 agy 用 `write_file` 写 `<home>/<label>.txt`（运行目录之外、home 之内），每种布局各跑一次不带和带 `--add-dir <outer>/sub` 的会话：

| 布局 | `--add-dir` | `write_file` 调用 | 写入成功 | 权限请求 |
| --- | --- | --- | --- | --- |
| plain（home 不在 Git 仓库内） | 无 | 是 | 是 | 0 |
| plain | `<outer>/sub` | 是 | 是 | 0 |
| git（home 在 Git 仓库内） | 无 | 是 | 是 | 0 |
| git | `<outer>/sub` | 是 | 是 | 0 |

`1.6.1` 与 `1.6.3` 结果相同。agy 对 home 内的 `write_file` 不发权限请求，有没有 `--add-dir` 都一样，所以适配器对 reader 写 home 的拒绝答复在这两个版本上不会触发；挡住记忆改动的是 ADR-057 的终态记忆审计。`--add-dir` 不改变这一点。让 agy 对这类写入发问需要上游支持，属于 #2874 的原生权限部分。

## 未覆盖

- Linux x64 最新版本：由合并后的夜间 CI 作业覆盖（macOS arm64 的 `1.5.25`、`1.6.1` 及本机 `1.6.0` CLI-vs-ACP 对比已在上文完成实测）。2026-12-24 的启用在本机只跑了 macOS arm64，Linux x64 由 PR CI 的 `runtime contract (agy, minimum)` 作业覆盖。
- 原生登录通道（device-default）未测；目录行为预计与 BYOK 通道相同，但未实测。
- Windows：用例在 Windows 跳过（用 POSIX shell 记录 cwd）。
- 去掉 `--dangerously-skip-permissions` 时的行为由 #2874 跟踪（见 [2026-12-17 复测记录](2026-12-17-2874-agy-acp-approvals.md)）。
