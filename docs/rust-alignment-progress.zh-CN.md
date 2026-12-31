# TS 版对齐 Rust 版 · 进度表

[总 issue #3499](https://github.com/aimpact-inc/byok-sdk/issues/3499) · [阶段 E #3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) · [ADR-0094](adr/ADR-0094-align-with-rust.md) · [接口映射表](../scripts/api-surface/public-name-map.tsv)

**核对时间：2026-12-31，基于 `origin/main` `b0baeb8d8`（`#3642`–`#3650` 均已合并）；本 PR 3 完成 0.58.0 发版前清理。** 换一台电脑接手时先读这一页。范围和验收以各 issue 为准，这里只记做到哪里、下一步做什么。PR 或 CI 的状态和这里不同时，以 GitHub 为准。合并一个改变进度的 PR 时，在同一个 PR 里更新这张表。

## 现在的位置

- 包按 Rust 的 crate 拆好了。Host 只剩一种 run 模型，入口是 `App` 和 `Runs`。Bot 协作是 `byok-bot-collaboration` 的移植，只有一个行存储。设备端已切换至 Rust 对齐面（`openDevice` 及各模块），无公开 legacy 别名，0.57.1 磁盘格式不变。
- `#3649`（`ecdae89d0`）与 `#3650`（`b0baeb8d8`）合并后，映射表共 535 行，完成 **506** 行，还差 **29** 行（全部为发布后 `#3602`/`#3603` 项：`bot-collaboration: 28`、`host: 1`；其余目标包均为 `0`）。
- 对照的 Rust 版本是 [`63597647`](https://github.com/aimpact-inc/byok-rust/commit/6359764729e6a04e3ac933ac3ca09e7027d13fa5)（2026-12-29）。
- npm 最新的正式版是 0.57.1。本 PR 3（删除 `scripts/stage-e/`、清除一次性 CI 放行、修复 OSV overrides `glob`/`js-yaml`/`minimatch`/`ws`）合并并跑通全量 CI 后，由 owner 发布 0.58.0。

## 各阶段

| 阶段 | 内容 | 状态 | issue 和 PR |
| --- | --- | --- | --- |
| 0 | 删掉没人用的功能 | 完成 | #3502 至 #3506 |
| A | CI 检查：包方向、状态规则、接口映射 | 完成 | #3507 至 #3511 |
| B | 修缺陷 | 完成 | #3512 至 #3518、#3527、#3557 至 #3559、#3561、#3563，[#3629](https://github.com/aimpact-inc/byok-sdk/pull/3629) |
| C | 切开反向引用 | 完成 | #3519 至 #3523 |
| D | 状态规则、按行存储、盯盘插件 | 完成 | #3524、#3525、#3549 |
| E1 | 拆包 | 完成 | [#3613](https://github.com/aimpact-inc/byok-sdk/pull/3613) |
| E2 | 接口映射表记录完成状态，CI 计数 | 完成 | #3608，[#3620](https://github.com/aimpact-inc/byok-sdk/pull/3620) |
| E3 | ID、`KeyStore`、`Service`、`./internal`、wire 的类型 | 完成 | [#3609](https://github.com/aimpact-inc/byok-sdk/issues/3609)。已合并 #3621 至 #3628、#3631 至 #3633、[#3642](https://github.com/aimpact-inc/byok-sdk/pull/3642)（`7e7d32e06`） |
| E4 | Host：只留一种 run 模型，入口是 `App` 和 `Runs` | 完成 | [#3611](https://github.com/aimpact-inc/byok-sdk/issues/3611)，[#3634](https://github.com/aimpact-inc/byok-sdk/pull/3634) |
| E5 | Bot：只留一个行存储，接口照 Rust | 完成 | [#3612](https://github.com/aimpact-inc/byok-sdk/issues/3612)，[#3634](https://github.com/aimpact-inc/byok-sdk/pull/3634) |
| 换基线 | 对照的 Rust 版本从 `7b8d5373` 换到 `63597647` | 完成 | [#3499 的登记](https://github.com/aimpact-inc/byok-sdk/issues/3499#issuecomment-8178925003) |
| E6 | 设备端：`Runtime` 和拆开的 `Daemon` | 完成 | [#3610](https://github.com/aimpact-inc/byok-sdk/issues/3610)。已合并 [#3643](https://github.com/aimpact-inc/byok-sdk/pull/3643) 至 [#3648](https://github.com/aimpact-inc/byok-sdk/pull/3648)（`10cf8d8b5`） |
| 发版前对齐 | `AccessToken`、`Schedule`/`AgentMessageInput`/`Work`/`Follower.preparation`/Unicode trim | 完成 | [#3649](https://github.com/aimpact-inc/byok-sdk/pull/3649)（`ecdae89d0`）、[#3650](https://github.com/aimpact-inc/byok-sdk/pull/3650)（`b0baeb8d8`） |
| 发版前清理 | 删除 `scripts/stage-e/`、清除一次性 CI 放行、OSV overrides（`glob`/`js-yaml`/`minimatch`/`ws`） | 本 PR 3 | [#3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) |
| 发布 | 0.58.0 | 待 PR 3 合并与全量 CI 通过，由 owner 发布 | [#3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) |
| 发布后 | 发件箱、工作分类、按额度选账号 | 不挡发布 | #3602、#3603、#3604 |

## 还差多少接口

按目标包统计映射表里 `open` 的行。目标包是 Rust 里的位置，不等于负责的 issue，分工见 [#3609 的决定](https://github.com/aimpact-inc/byok-sdk/issues/3609)。

`main`（`b0baeb8d8`）当前共 535 行，完成 **506** 行，还差 **29** 行（全部为发布后 `#3602`/`#3603` 项；`cli`、`device`、`kernel`、`platform`、`product`、`runtime`、`store`、`wire`、`worker` 均为 `0`）：

| 目标包 | 还差 |
| --- | ---: |
| bot-collaboration | 28 |
| host | 1 |
| **合计** | **29** |

重新计数：

```bash
node scripts/api-surface/public-name-map.mjs --summary
```

## 0.58.0 发布顺序

来自 `scripts/release/publish.mjs` 的 `topologicalOrder`（`platform` 上的可选 peer `@byok-sdk/cli` 不计入拓扑边）：

1. `@byok-sdk/kernel`
2. `@byok-sdk/market-data`
3. `@byok-sdk/platform`
4. `@byok-sdk/runtime`
5. `@byok-sdk/store`
6. `@byok-sdk/wire`
7. `@byok-sdk/device`
8. `@byok-sdk/host`
9. `@byok-sdk/watch-worker`
10. `@byok-sdk/worker`
11. `@byok-sdk/bot-collaboration`
12. `@byok-sdk/cli`

## 下一步

1. E3（#3609）已在 `#3642` 完成；E6（#3610）已在 `#3643`–`#3648` 完成；发版前对齐已在 `#3649`（`ecdae89d0`）和 `#3650`（`b0baeb8d8`）完成。
2. 合并本 PR 3（发版前清理与 OSV overrides），再对 owner 批准的提交跑一次完整的 CI（含 Linux `security-advisories.yml` `workflow_dispatch`）。
3. [#3615](https://github.com/aimpact-inc/byok-sdk/pull/3615) 已关闭（核对相对 `main` 无遗漏改动）。
4. owner 按上表 12 包顺序发布 0.58.0；npm 上要弃用的旧包写在 [#3526](https://github.com/aimpact-inc/byok-sdk/issues/3526) 2026-12-29 的评论里。

## Rust 在基线之后的变化

`63597647` 之后 Rust 还在改，这些不在现在的映射表里，下次换基线时一起处理。公开接口的变化先登记在 [#3499](https://github.com/aimpact-inc/byok-sdk/issues/3499)。

- 新的 crate `byok-channels`（Telegram 和 Discord），[byok-rust#448](https://github.com/aimpact-inc/byok-rust/pull/448)。
- 夜间整理的应用和回滚，[byok-rust#442](https://github.com/aimpact-inc/byok-rust/pull/442) 和 [#443](https://github.com/aimpact-inc/byok-rust/pull/443)。
- 列出 agent 的模型，[byok-rust#449](https://github.com/aimpact-inc/byok-rust/pull/449)。
- 只含别人的话的回合没有能改东西的工具，[byok-rust#454](https://github.com/aimpact-inc/byok-rust/pull/454)；汇报、停止的问题和没有配对的设备，[byok-rust#455](https://github.com/aimpact-inc/byok-rust/pull/455)。TS 在 #3634 里已经是这样。

换基线的步骤：

1. 把 Rust 在新提交的 `api.tsv` 整份复制到 `scripts/api-surface/byok-rust-api.tsv`。
2. 在 `scripts/api-surface/public-name-map.mjs` 更新 `commit` 和 `sha256`，在 `scripts/architecture/dependency-graph.mjs` 更新 `commit`。Rust 的 `architecture.toml` 变了的话，它的副本和 `sha256` 也要更新。有新的 crate 时（下次是 `byok-channels`），还要加进 `public-name-map.mjs` 的 `activeCrates`。
3. 运行 `node scripts/api-surface/public-name-map.mjs`，它会列出映射表要加和要删的行。
4. 方法和字段的变化不会让检查失败，要自己写进对应的 issue。

## 包结构和 Rust 的差别

- 10 个包同名：`kernel`、`wire`、`store`、`platform`、`runtime`、`worker`、`device`、`host`、`cli`、`bot-collaboration`。CI 按 Rust 的 `architecture.toml` 检查依赖方向，例外有 4 条，理由写在 [`dependency-graph.mjs`](../scripts/architecture/dependency-graph.mjs)。
- Rust 有、TS 没有：`remote` 和 `relay-wire`（手机连接桌面应用），以及基线之后的 `channels`。
- TS 有、Rust 没有：`market-data`、`watch-worker`，以及不发布的 `conformance` 和 `testkit`。

## 待定，等 owner 决定

| 问题 | 现状 |
| --- | --- |
| TS 要不要跟进 `remote`、`relay-wire`、`channels`、记忆候选排序、长文本落盘 | 未决定，见 #3499 |
| 硬链接，以及“一直允许”的 MCP 工具是否仍要询问 | 未决定。TS 先保留现有规则，见 [ADR-0094 第 2 节](adr/ADR-0094-align-with-rust.md) |

## 夜间 CI

12-30 的[夜间全量 CI](https://github.com/aimpact-inc/byok-sdk/actions/runs/52650211316) 没有失败的测试，但 4 个 macOS 任务没有等到机器被取消，所以整体算没通过。12-29 的那一次有一个测试超时。发布前要有一次全部通过。

偶发失败、原因还不明的测试：`packages/cli` 的 `config-check-runtime-environment.test.ts`（macOS，12-25 至 12-27 失败，之后通过），桌面示例的 `Threads.test.tsx`（#3144，超时过一次）。

## 在另一台电脑上接着做

1. Node 用 [`.node-version`](../.node-version) 的 24.22.3，Bun 用 `package.json` 里的 1.5.0。
2. `git clone` 后运行 `bun install --frozen-lockfile` 和 `bun run build`。
3. 先看 issue 里的认领和没合并的 PR，两边不要同时推同一个分支。
4. 每个 PR 提交前跑 [`CLAUDE.md`](../CLAUDE.md) 列出的检查，合并前要有 CI 通过和评审的记录。
