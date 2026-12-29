# TS 版对齐 Rust 版 · 进度表

[总 issue #3499](https://github.com/aimpact-inc/byok-sdk/issues/3499) · [阶段 E #3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) · [ADR-0094](adr/ADR-0094-align-with-rust.md) · [接口映射表](../scripts/api-surface/public-name-map.tsv)

**核对时间：2026-12-29 08:15（UTC），`main` 在 `42e49f7c2`。** 换一台电脑接手时先读这一页。范围和验收以各 issue 为准，这里只记做到哪里、下一步做什么。PR 或 CI 的状态和这里不同时，以 GitHub 为准。合并一个改变进度的 PR 时，在同一个 PR 里更新这张表。

## 现在的位置

- 包已经按 Rust 的 crate 拆好，2026-12-28 随 [#3613](https://github.com/aimpact-inc/byok-sdk/pull/3613) 进入 `main`。
- 公开接口还没对齐完。430 个要改形状的接口，`main` 上完成 77 个，还差 353 个。
- npm 最新的正式版是 0.57.1。0.58.0 等 #3609 至 #3612 全部完成后再发，用户只改一次 import。
- Rust 已经就绪，新的对照基线是 [`63597647`](https://github.com/aimpact-inc/byok-rust/commit/6359764729e6a04e3ac933ac3ca09e7027d13fa5)（2026-12-29），登记在 [#3499](https://github.com/aimpact-inc/byok-sdk/issues/3499#issuecomment-8178925003)。TS 代码里现在固定的还是 `7b8d5373`（2026-12-27），换基线是 E3 和 E4 之间单独的一步，见[换 Rust 基线](#换-rust-基线)。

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
| E3 | ID、`KeyStore`、`Service`、`./internal`、wire 的类型 | **进行中** | [#3609](https://github.com/aimpact-inc/byok-sdk/issues/3609)。已合并 #3621 至 #3625，未合并的见[没合并的 PR](#没合并的-pr) |
| 换基线 | 对照的 Rust 版本从 `7b8d5373` 换到 `63597647` | 未开始。等 E3 的 PR 合完，**在 E4 开始之前做** | [#3499](https://github.com/aimpact-inc/byok-sdk/issues/3499#issuecomment-8178925003) |
| E4 | Host：只留一种 run 模型，入口是 `App` 和 `Runs` | 未开始，等换基线 | [#3611](https://github.com/aimpact-inc/byok-sdk/issues/3611) |
| E5 | Bot：只留一个行存储，接口照 Rust | 未开始，叠在 E4 上，和 E4 一起合入 | [#3612](https://github.com/aimpact-inc/byok-sdk/issues/3612) |
| E6 | 设备端：`Runtime` 和拆开的 `Daemon` | 未开始，等 E5 | [#3610](https://github.com/aimpact-inc/byok-sdk/issues/3610) |
| 发布 | 0.58.0 | 等 E3 至 E6，由 owner 发布 | [#3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) |
| 发布后 | 发件箱、工作分类、按额度选账号 | 不挡发布 | #3602、#3603、#3604 |

## 还差多少接口

按目标包统计映射表里 `open` 的行。第二列是下面 6 个叠着的 PR 全部合并以后的数。

| 目标包 | `main` | #3633 合并后 |
| --- | ---: | ---: |
| wire | 95 | 21 |
| device | 86 | 86 |
| bot-collaboration | 76 | 76 |
| store | 30 | 30 |
| host | 28 | 28 |
| kernel | 19 | 19 |
| runtime | 14 | 16 |
| platform | 5 | 5 |
| **合计** | **353** | **281** |

`cli` 和 `worker` 没有 `open` 的行。目标包是 Rust 里的位置，不等于负责的 issue，分工见 [#3609 的决定](https://github.com/aimpact-inc/byok-sdk/issues/3609)。重新计数：

```bash
node scripts/api-surface/public-name-map.mjs --summary
```

## 没合并的 PR

六个 PR 一个叠一个，base 都写 `main`，所以后面的 diff 会带上前面的改动。按这个顺序合并：

| 顺序 | PR | 分支 | 状态 | 合并后还差 |
| ---: | --- | --- | --- | ---: |
| 1 | [#3626](https://github.com/aimpact-inc/byok-sdk/pull/3626) | `refactor/3609-wire-member` | **评审中。** 第一轮有一份没通过，两个 P1 已在 `5c9ba6252` 修改，等 CI 通过后做第二轮 | 329 |
| 2 | [#3627](https://github.com/aimpact-inc/byok-sdk/pull/3627) | `refactor/3609-wire-direct` | 草稿，未评审 | 313 |
| 3 | [#3628](https://github.com/aimpact-inc/byok-sdk/pull/3628) | `refactor/3609-wire-sealed` | 草稿，未评审 | 311 |
| 4 | [#3631](https://github.com/aimpact-inc/byok-sdk/pull/3631) | `refactor/3609-wire-result` | 草稿，未评审 | 307 |
| 5 | [#3632](https://github.com/aimpact-inc/byok-sdk/pull/3632) | `refactor/3609-wire-readings` | 草稿，未评审 | 294 |
| 6 | [#3633](https://github.com/aimpact-inc/byok-sdk/pull/3633) | `refactor/3609-wire-proof` | 草稿，未评审 | 281 |

核对时这六个 PR 最新提交的 CI 都还没跑完。

不在这一叠里的：

- [#3629](https://github.com/aimpact-inc/byok-sdk/pull/3629)（`fix/3499-cancel-during-start`）：修取消竞态。CI 通过，评审记录是通过，可以单独先合。和 `main`、#3633 都没有冲突。
- [#3615](https://github.com/aimpact-inc/byok-sdk/pull/3615)：目标是拆包用的旧集成分支 `refactor/3526-stage-e-packages`，不进 `main`。拆包已经走 #3613 进了 `main`，核对没有遗漏后可以关闭。

### 合并一个以后怎样更新下一个

`main` 用 squash 合并。直接把 `main` 合进下一个分支会有大量冲突：模拟 #3625 合并后更新 #3626，有 23 个文件冲突。先合入前一个分支的最后一个提交，再把 squash 提交记成已合并，就没有这些冲突：

```bash
# 例：#3626 刚合并，SQUASH 是它在 main 上的提交
git fetch origin
git switch refactor/3609-wire-direct
git merge "$SQUASH^"                         # main 上在它之前的改动
git merge origin/refactor/3609-wire-member   # 前一个分支的最后一个提交
git merge -s ours "$SQUASH"                  # 内容已经有了，只记录关系
git merge origin/main                        # 在它之后的改动
```

`-s ours` 会丢掉对方的内容，所以前两步不能省。#3627 现在还缺 #3626 的最后一个提交 `5c9ba6252`，合进去没有冲突，再往上合到 #3628 时有 1 个文件冲突。前一个分支合并后先不要删，更新完下一个再删。

## 换 Rust 基线

从 `7b8d5373` 换到 `63597647`，单独一个 PR。时间定在 #3609 的 PR 合完之后、#3611 开始之前：新增的接口几乎都在 Bot 和设备端，正是 #3612 和 #3610 要做的部分；和 #3609 同时做，会和叠着的 PR 改到同一份映射表。

`api.tsv` 新增 43 行（Bot 20、设备 19、runtime 4），删除 5 行，其余不变。`architecture.toml` 没有变，包结构不用调整。

Rust 的全量 CI 在它的前一个提交 `6f795f1f` 上全部通过。`63597647` 自己的 [Linux 检查](https://github.com/aimpact-inc/byok-rust/actions/runs/52477410195)核对时还在跑，换之前先看结果。

1. 把 Rust 在这个提交的 `api.tsv` 整份复制到 `scripts/api-surface/byok-rust-api.tsv`。
2. 在 `scripts/api-surface/public-name-map.mjs` 更新 `commit` 和 `sha256`。新的 SHA-256 是 `0c39759b89cc3ba6b290f283a8afa7739b9df22ebae4c0b8ff03db4799ae49ae`。
3. 在 `scripts/architecture/dependency-graph.mjs` 更新 `commit`。文件内容和 `sha256` 不变。
4. 改映射表。2026-12-29 在 `main` 上试换过一次，检查器要求加 6 行、删 2 行：

   | 改动 | Rust 名字 |
   | --- | --- |
   | 加 `Rust only` 行 | `rules` 和 `rules::memory` 下的 `can_promote`、`PromotionConfirmation`，共 4 行；`byok_device::runtimes::Consent`；`byok_runtime::WITHOUT_ASKING` |
   | 删 | `rules` 和 `rules::memory` 下的 `can_auto_promote_global`，共 2 行 |

5. 方法和字段的变化不会让检查失败，要自己写进对应的 issue。#3610：`Runtimes::with_consent` 取代 `TaskAdmission::with_consent`，另有 `with_search_gate`、`request_mcp_approval` 等。#3612：`Holder::Main`、`DreamRecord::report`、`Product::main_uses_task_tools`。完整说明在 [#3499](https://github.com/aimpact-inc/byok-sdk/issues/3499) 2026-12-28 至 12-29 的登记里。

byok-rust#418（夜间整理的应用和回滚）以后可能再加接口。它默认关闭，不用等，改之前会先在 #3499 登记。

## 下一步

1. 合并 #3629。#3626 等 CI 通过后做第二轮评审，通过后合并。
2. 按上面的步骤依次更新、评审、合并 #3627、#3628、#3631、#3632、#3633。
3. 收尾 #3609：六个 PR 合完后，`wire` 还有 21 行 `open`，主要是 `Envelope` 的编码和解码、`DecodeError`、`PayloadError`，以及 `runtime` 里的几个 wire 类型。会改变字节或文字的不改，在映射表里记成差别。分组和理由在 [#3609](https://github.com/aimpact-inc/byok-sdk/issues/3609) 2026-12-28 的决定里。
4. [换 Rust 基线](#换-rust-基线)到 `63597647`。
5. 开始 #3611，#3612 叠在它上面，两个一起进 `main`。这一步改存储，风险最大：
   - owner 已定从空数据库开始，不写迁移。代码不删旧库，打不开时要说明怎么办。
   - `TaskAttemptStore` 和 `MailboxStore` 的替换也移到这里。
   - 动手前先在 #3611 写明这些放到哪里，Rust 的 `AttemptStore` 没有对应方法：信箱用量和配额、`expirePending`、`closeStream` 和 `reopenStream`、`readMessage`、保留期。
6. 做 #3610。它和 #3611、#3612 会改到同一批示例文件，不能同时做。
7. 发布前让夜间全量 CI 和 macOS 全套测试通过，再由 owner 发布 0.58.0。发布顺序和 npm 上要弃用的旧包写在 [#3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) 2026-12-29 的评论里。

## 包结构和 Rust 的差别

- 10 个包同名：`kernel`、`wire`、`store`、`platform`、`runtime`、`worker`、`device`、`host`、`cli`、`bot-collaboration`。CI 按 Rust 的 `architecture.toml` 检查依赖方向，例外有 4 条，理由写在 [`dependency-graph.mjs`](../scripts/architecture/dependency-graph.mjs)。
- Rust 有、TS 没有：`remote` 和 `relay-wire`（手机连接桌面应用）。
- TS 有、Rust 没有：`market-data`、`watch-worker`，以及不发布的 `conformance` 和 `testkit`。
- 包里面的文件划分还和 Rust 不同，随 #3609 至 #3612 调整。

## 待定，等 owner 决定

| 问题 | 现状 |
| --- | --- |
| TS 要不要跟进 `remote` 和 `relay-wire`、记忆候选排序、长文本落盘 | 未决定，见 #3499 |
| 硬链接，以及“一直允许”的 MCP 工具是否仍要询问 | 未决定。TS 先保留现有规则，见 [ADR-0094 第 2 节](adr/ADR-0094-align-with-rust.md) |

## 已知的失败测试

`main` 在 `42e49f7c2` 的 [push CI](https://github.com/aimpact-inc/byok-sdk/actions/runs/52466199329) 核对时还在排队。前一个提交 `e1e1d0f0d` 的 push CI [通过](https://github.com/aimpact-inc/byok-sdk/actions/runs/52352986522)，[夜间全量 CI](https://github.com/aimpact-inc/byok-sdk/actions/runs/52434277601) 没通过：一个测试超时，另有 6 个 macOS 任务没有等到机器。#3625 合并前的 7 个晚上，夜间 CI 都没通过。

| 测试 | 现象 | 状态 |
| --- | --- | --- |
| `packages/host/src/__tests__/sqlite-approval-restart.test.ts`，approve 用例 | 12-29 夜间 CI 超过 5 秒上限，平时约 0.15 秒 | 原因不明 |
| `examples/host-execution-core/src/unclaimed-expiry.test.ts:87` | 偶发：已取消，5 秒内会话没有被中断 | #3629 修了一个会造成同样现象的竞态，是否就是原因没有证实 |
| `packages/bot-collaboration/src/__tests__/r8a-dream-contention.test.ts:732` | 同上，在 Windows 上出现过 | 同上 |
| `pi-host-payload.test.ts` | 偶发：模型给了两个最终回复，任务只报告一个 | 断言太严，#3629 已改 |
| `config-check-runtime-environment.test.ts` 的 3 个用例 | macOS 全套测试在 12-25 至 12-27 失败，12-29 通过 | 原因不明 |
| 桌面示例的 `Threads.test.tsx`（#3144） | 在 #3625 的 CI 超时一次，重跑通过 | 原因不明 |

其他只失败过一次的测试，列在 [#3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) 2026-12-29 的评论里。

## 在另一台电脑上接着做

1. Node 用 [`.node-version`](../.node-version) 的 24.22.3，Bun 用 `package.json` 里的 1.5.0。
2. `git clone` 后运行 `bun install --frozen-lockfile` 和 `bun run build`。
3. #3609 在 issue 里已经由另一个会话认领，核对时它还在推送 #3626 至 #3633。先停掉它，确认没有未推送的提交，再在 issue 里写一条新的认领。两边不要同时推同一个分支。
4. 每个 PR 提交前跑 [`CLAUDE.md`](../CLAUDE.md) 列出的检查，合并前要有 CI 通过和两份评审的记录，做法照 #3625 里的评论。
