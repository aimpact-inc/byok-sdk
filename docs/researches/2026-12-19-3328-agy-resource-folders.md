# agy 资源目录与 `--add-dir` 资格记录（R5a）

2026-12-19 · [#3328](https://github.com/aimpact-inc/byok-sdk/issues/3328) · Epic [#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322) · 基线 `bbafa4d` · PR [#3341](https://github.com/aimpact-inc/byok-sdk/pull/3341)

本记录只做资格验证，不改适配器、准入、能力声明、auto、tools-off、原生权限或用户许可。启用改动另行审查。[#2874](https://github.com/aimpact-inc/byok-sdk/issues/2874) 继续跟踪原生权限。

## 结论

1. 产品路径今天只给 agy 一个目录：Host 的第一个写入资源目录（投影成本次运行的 Git worktree）就是 agy 的 cwd，argv 里没有 `--add-dir`。实测 `pwd` 等于该目录，路径含空格也成立。
2. agy 1.5.25（Linux x64，`acp --process-per-session`）在 `--add-dir` 下保留 `session/new.cwd`，续接也保留。这与 [1.5.30 macOS arm64 记录](2026-12-17-2874-agy-acp-approvals.md)一致，OAR 对 1.5.0 的“附加目录替换 cwd”拒绝说明已不适用于最低支持版本。
3. 在产品使用的 `--dangerously-skip-permissions` 下，`--add-dir` 对访问没有可观察的作用：不传它时，`read_file` 同样能读 cwd 外的 Git worktree 和非 Git 目录，权限请求均为 0 次。续接时去掉某个 `--add-dir`，该目录仍可读。因此 `--add-dir` 不是授权边界，也不能用来撤销目录；可读额外目录不能证明文件系统隔离。
4. agy 不校验 `--add-dir` 的值：不存在的路径、相对路径和普通文件都被静默接受，会话照常运行。任何启用都必须由 SDK 先校验，现有 Host 准入（绝对路径、realpath、目录、在 Agent home 之外）已覆盖这一点。
5. `read_file` 只接受绝对路径，相对路径返回 `must be an absolute path`。相对路径只在 shell 命令里按 cwd 解析。
6. Host 不再授予原先的第一个目录时，续接会落到运行目录，SDK 在启动阶段拒绝（non-retryable，`lives in <root>/primary%20repo and this runtime resumes it only there`），不会在别处打开旧会话。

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

## SDK 路径与边界（代码与守护进程测试）

[agent-home-readers.test.ts](../../packages/client/src/__tests__/agent-home-readers.test.ts) 固定以下行为：

- 准入：最多 32 个目录，必须是绝对路径且 access 为 read 或 write，否则 `invalid_request`；只有 reader、非 prepared、且描述符声明 `readerResourceFolders` 的运行时接受资源目录。
- agy 要求每个资源目录本身是 Git 根（读目录也一样）；非 Git 目录和 Git 仓库的子目录在认领前以 `resource_folder_requires_git_on_agy` 拒绝。
- 写入 Git 目录投影为运行目录下的 linked worktree，并成为 agy 的 cwd。
- 读目录不进入 agy 的 argv，文件范围守卫只用于 Pi，所以 agy 上的读目录不会到达任何地方（agy 的 shell 本来就能读操作系统用户可读的路径）。

## 可支持的组合与前置条件

| 组合 | 现状 |
| --- | --- |
| reader 任务，一个写入 Git 根（或 worktree），含空格路径，续接 | 支持，实测 |
| 无效、相对、Agent home 内的目录 | 认领前拒绝 |
| 非 Git 目录、Git 子目录 | 认领前拒绝（保留，原因见下） |
| 撤销第一个目录后续接 | 启动拒绝 |
| 两个以上写入目录 | 准入通过，但第二个起被适配器静默丢弃：缺口 |
| 读目录 | 必须是 Git 根，却不会传给 agy：缺口 |

保留非 Git 拒绝的原因：去掉它的前提是改适配器把目录交给 agy，而 `--add-dir` 在跳过权限模式下不提供访问边界，也不能撤销，能力声明不能写成“隔离的多目录”。启用改动若只为让 agy 知道这些目录，前置条件是：SDK 先校验目录；不改变 cwd（已在 1.5.25 Linux、1.5.30 macOS 实测）；能力说明写明无隔离、无撤销；Desktop 上传文件目录（非 Git 读目录）随之可用。

## 发现的缺口（未修，待单独决定）

1. 多个写入目录在 agy 上只有第一个生效，其余静默丢弃。应在准入时明确拒绝，或在启用 `--add-dir` 后传入。
2. 读目录在 agy 上要求 Git 却从不传给 agy。Desktop 的 [botResourceFolders](../../examples/desktop-bot-app/src/host/resources/service.ts) 会把上传文件目录作为读目录加入，因此带上传文件的 agy Bot 会被拒绝。
3. 撤销第一个目录后的续接失败类别是 `unknown`，原因文本里含本地路径。

## 未覆盖

- macOS arm64 与最新版本：同一组用例可在 Mac 上运行，同样走 loopback 提供方，不需要登录：
  `GITHUB_ENV=$(mktemp) node scripts/ci/runtime-contract-install.mjs agy latest`，导出该文件里的变量后运行
  `BYOK_RUNTIME_CONTRACT=latest bun run --filter @byok-sdk/client test:runtime-contract -- src/__tests__/runtime-contract/agy.contract.ts -t '#3328'`（最低版本用 `minimum`）。合并后 Linux 最新版本由夜间作业覆盖。
- 原生登录通道（device-default）未测；目录行为预计与 BYOK 通道相同，但未实测。
- Windows：用例在 Windows 跳过（用 POSIX shell 记录 cwd）。
- 不去掉 `--dangerously-skip-permissions` 时的行为由 #2874 跟踪。
