# TS 版对齐 Rust 版 · 进度表

[总 issue #3499](https://github.com/aimpact-inc/byok-sdk/issues/3499) · [阶段 E #3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) · [ADR-0094](adr/ADR-0094-align-with-rust.md) · [接口映射表](../scripts/api-surface/public-name-map.tsv)

**核对时间：2026-12-29（UTC），`main` 在 `e1e1d0f0d`。** 换一台电脑接手时先读这一页。范围和验收以各 issue 为准，这里只记做到哪里、下一步做什么。PR 或 CI 的状态和这里不同时，以 GitHub 为准。合并一个改变进度的 PR 时，在同一个 PR 里更新这张表。

## 现在的位置

- 包已经按 Rust 的 crate 拆好，2026-12-28 随 [#3613](https://github.com/aimpact-inc/byok-sdk/pull/3613) 进入 `main`。
- 公开接口还没对齐完。430 个要改形状的接口，`main` 上完成 77 个，还差 353 个。
- npm 最新的正式版是 0.57.1。0.58.0 等 #3609 至 #3612 全部完成后再发，用户只改一次 import。
- 对照的 Rust 版本是 [`7b8d5373`](https://github.com/aimpact-inc/byok-rust/commit/7b8d53736a5bdd725ce811db6bd07d11d9ae24d6)（2026-12-27）。

## 各阶段

| 阶段 | 内容 | 状态 | issue 和 PR |
| --- | --- | --- | --- |
| 0 | 删掉没人用的功能 | 完成 | #3502 至 #3506 |
| A | CI 检查：包方向、状态规则、接口映射 | 完成 | #3507 至 #3511 |
| B | 修缺陷 | issue 都已关闭。后来发现的取消竞态由 [#3629](https://github.com/aimpact-inc/byok-sdk/pull/3629) 修，未合并 | #3512 至 #3518、#3527、#3557 至 #3559、#3561、#3563 |
| C | 切开反向引用 | 完成 | #3519 至 #3523 |
| D | 状态规则、按行存储、盯盘插件 | issue 都已关闭。产品路径还没用上新的 run 模型，由 #3611 和 #3612 补完 | #3524、#3525、#3549 |
| E1 | 拆包 | 完成 | [#3613](https://github.com/aimpact-inc/byok-sdk/pull/3613) |
| E2 | 接口映射表记录完成状态，CI 计数 | 完成 | #3608，[#3620](https://github.com/aimpact-inc/byok-sdk/pull/3620) |
| E3 | ID、`KeyStore`、`Service`、`./internal`、wire 的类型 | **进行中** | [#3609](https://github.com/aimpact-inc/byok-sdk/issues/3609)。已合并 #3621 至 #3624，未合并的见下一节 |
| E4 | Host：只留一种 run 模型，入口是 `App` 和 `Runs` | 未开始，等 E3 | [#3611](https://github.com/aimpact-inc/byok-sdk/issues/3611) |
| E5 | Bot：只留一个行存储，接口照 Rust | 未开始，叠在 E4 上，和 E4 一起合入 | [#3612](https://github.com/aimpact-inc/byok-sdk/issues/3612) |
| E6 | 设备端：`Runtime` 和拆开的 `Daemon` | 未开始，等 E5 | [#3610](https://github.com/aimpact-inc/byok-sdk/issues/3610) |
| 发布 | 0.58.0 | 等 E3 至 E6，由 owner 发布 | [#3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) |
| 发布后 | 发件箱、工作分类、按额度选账号 | 不挡发布 | #3602、#3603、#3604 |

## 还差多少接口

按目标包统计映射表里 `open` 的行。第二列是下面 4 个叠着的 PR 全部合并以后的数。

| 目标包 | `main` | #3628 合并后 |
| --- | ---: | ---: |
| wire | 95 | 53 |
| device | 86 | 86 |
| bot-collaboration | 76 | 76 |
| store | 30 | 30 |
| host | 28 | 28 |
| kernel | 19 | 19 |
| runtime | 14 | 14 |
| platform | 5 | 5 |
| **合计** | **353** | **311** |

`cli` 和 `worker` 没有 `open` 的行。目标包是 Rust 里的位置，不等于负责的 issue，分工见 [#3609 的决定](https://github.com/aimpact-inc/byok-sdk/issues/3609)。重新计数：

```bash
node scripts/api-surface/public-name-map.mjs --summary
```

## 没合并的 PR

四个 PR 一个叠一个，base 都写 `main`，所以后面的 diff 会带上前面的改动。按这个顺序合并：

| 顺序 | PR | 分支 | 状态 | 做完以后 |
| ---: | --- | --- | --- | --- |
| 1 | [#3625](https://github.com/aimpact-inc/byok-sdk/pull/3625) | `refactor/3609-sibling-names` | CI 和两份评审都通过。**等 owner 批准合并，并批准 `platform/internal` 的大小上限从 23,344 升到 213,706 字节** | 353 |
| 2 | [#3626](https://github.com/aimpact-inc/byok-sdk/pull/3626) | `refactor/3609-wire-member` | 草稿，CI 通过，未评审 | 329 |
| 3 | [#3627](https://github.com/aimpact-inc/byok-sdk/pull/3627) | `refactor/3609-wire-direct` | 草稿，CI 通过，未评审 | 313 |
| 4 | [#3628](https://github.com/aimpact-inc/byok-sdk/pull/3628) | `refactor/3609-wire-sealed` | 草稿，CI 通过，未评审 | 311 |

不在这一叠里的：

- [#3629](https://github.com/aimpact-inc/byok-sdk/pull/3629)（`fix/3499-cancel-during-start`）：修取消竞态，CI 通过，可以单独先合。和 #3625、#3628 都没有冲突。
- [#3615](https://github.com/aimpact-inc/byok-sdk/pull/3615)：目标是拆包用的旧集成分支 `refactor/3526-stage-e-packages`，不进 `main`。拆包已经走 #3613 进了 `main`，核对没有遗漏后可以关闭。

### 合并一个以后怎样更新下一个

`main` 用 squash 合并。直接把 `main` 合进下一个分支会有大量冲突：2026-12-29 模拟 #3625 合并后更新 #3626，有 23 个文件冲突。先合入前一个分支的最后一个提交，再把 squash 提交记成已合并，就没有冲突：

```bash
# 例：#3625 刚合并，SQUASH 是它在 main 上的提交
git fetch origin
git switch refactor/3609-wire-member
git merge "$SQUASH^"                             # main 上在它之前的改动
git merge origin/refactor/3609-sibling-names     # 前一个分支的最后一个提交
git merge -s ours "$SQUASH"                      # 内容已经有了，只记录关系
git merge origin/main                            # 在它之后的改动
```

`-s ours` 会丢掉对方的内容，所以前两步不能省。#3626 现在还缺 #3625 的最后一个提交 `fdb84d77a`。前一个分支合并后先不要删，更新完下一个再删。

## 下一步

1. 请 owner 决定 #3625。合并 #3629 和 #3625。
2. 按上一节更新 #3626、#3627、#3628，逐个评审、合并。
3. 做完 #3609 剩下的 wire 接口：`proof::Envelope`、`Schedule`、`ResultSchema`、`ResultContract`、`FailureReason`、`DecodeError`。会改变字节或文字的不改，在映射表里记成差别。分组和理由在 [#3609](https://github.com/aimpact-inc/byok-sdk/issues/3609) 2026-12-28 的决定里。
4. 开始 #3611，#3612 叠在它上面，两个一起进 `main`。这一步改存储，风险最大：
   - owner 已定从空数据库开始，不写迁移。代码不删旧库，打不开时要说明怎么办。
   - `TaskAttemptStore` 和 `MailboxStore` 的替换也移到这里。
   - 动手前先在 #3611 写明这些放到哪里，Rust 的 `AttemptStore` 没有对应方法：信箱用量和配额、`expirePending`、`closeStream` 和 `reopenStream`、`readMessage`、保留期。
5. 做 #3610。它和 #3611、#3612 会改到同一批示例文件，不能同时做。
6. 发布前跑完整矩阵和 macOS 全套测试，再由 owner 发布 0.58.0。

## 包结构和 Rust 的差别

- 10 个包同名：`kernel`、`wire`、`store`、`platform`、`runtime`、`worker`、`device`、`host`、`cli`、`bot-collaboration`。CI 按 Rust 的 `architecture.toml` 检查依赖方向，例外有 4 条，理由写在 [`dependency-graph.mjs`](../scripts/architecture/dependency-graph.mjs)。
- Rust 有、TS 没有：`remote` 和 `relay-wire`（手机连接桌面应用）。
- TS 有、Rust 没有：`market-data`、`watch-worker`，以及不发布的 `conformance` 和 `testkit`。
- 包里面的文件划分还和 Rust 不同，随 #3609 至 #3612 调整。

## 待定，等 owner 决定

| 问题 | 现状 |
| --- | --- |
| #3625 能否合并，大小上限能否提高 | 见上面的 PR 表 |
| 对照的 Rust 版本要不要在 #3610 之前更新一次 | #3526 现在写的是发布前不再动。`7b8d5373` 之后到 `fd1b71e`，Rust 合入 25 个提交，`api.tsv` 新增 25 行、删除 1 行，多数在设备端。Rust 还有 #366、#434、#436 没合并。建议等它们有结果后更新一次，**尚未决定** |
| TS 要不要跟进 `remote` 和 `relay-wire`、记忆候选排序、长文本落盘 | 未决定，见 #3499 |
| 硬链接，以及“一直允许”的 MCP 工具是否仍要询问 | 未决定。TS 先保留现有规则，见 [ADR-0094 第 2 节](adr/ADR-0094-align-with-rust.md) |

## 已知的失败测试

`main` 最近一次 push CI（`e1e1d0f0d`）[通过](https://github.com/aimpact-inc/byok-sdk/actions/runs/52352986522)，同一个提交的[夜间全量 CI](https://github.com/aimpact-inc/byok-sdk/actions/runs/52434277601) 没通过。那次 macOS 全套客户端测试是通过的，但有 6 个 macOS 任务被取消，没有结果。

| 测试 | 现象 | 状态 |
| --- | --- | --- |
| `packages/host/src/__tests__/sqlite-approval-restart.test.ts`，approve 用例 | 夜间 CI 超过 5 秒上限，整个任务失败 | 原因未查，没有对应的 issue |
| `examples/host-execution-core/src/unclaimed-expiry.test.ts:87` | 偶发：已取消，5 秒内会话没有被中断 | #3629 修了一个会造成同样现象的竞态，是否就是原因没有证实 |
| `packages/bot-collaboration/src/__tests__/r8a-dream-contention.test.ts:732` | 同上，在 Windows 上出现过 | 同上 |
| 桌面示例的 `Threads.test.tsx`（#3144） | 在 #3625 的 CI 超时一次，重跑通过 | 原因不明 |

## 在另一台电脑上接着做

1. Node 用 [`.node-version`](../.node-version) 的 24.22.3，Bun 用 `package.json` 里的 1.5.0。
2. `git clone` 后运行 `bun install --frozen-lockfile` 和 `bun run build`。
3. #3609 在 issue 里已经由另一个会话认领。先停掉它，确认没有未推送的提交，再在 issue 里写一条新的认领。两边不要同时推同一个分支。
4. 每个 PR 提交前跑 [`CLAUDE.md`](../CLAUDE.md) 列出的检查，合并前要有 CI 通过和两份评审的记录，做法照 #3625 里的评论。
