# #3326 外部写入恢复契约：飞书与钉钉离线故障矩阵

关联议题：[#3326](https://github.com/aimpact-inc/byok-sdk/issues/3326)（R6a）、Epic [#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322)、真实账号验收 [#3166](https://github.com/aimpact-inc/byok-sdk/issues/3166)、前序调研 `docs/researches/2026-12-14-feishu-dingtalk-oss-integration.md`。

本次全部离线完成：复用 `s4-recovery.test.ts` 的两个模拟 CLI（`lark-cli`、`dws`）和真实 SQLite 文件，不连任何厂商服务，不新增生产表、Bridge 方法或公开写入 API。HostStore 仍是 schema 19。真实账号的写入回读继续由 #3166 负责。

## 1. 结论

1. **现状缺口已复现。** 生产 `CliConnectorService` 在“远端已写、回执未落”的三种情况下都会在同一账号上再建一份：进程在回执提交前退出（既有 S4 用例）、超时后厂商才完成（late completion）、`dws` 建档成功却返回 `doc_create_missing_node_id`（write-then-error）。`write-recovery.test.ts` 第一项用例在一次运行里得到 3 份同名文档。
2. **离线原型满足契约。** 测试内原型（`write-recovery.test-support.ts`）用“意图账本 + Host 文件夹内的尝试标记回读 + 所有者确认”实现：未知结果自动重写 0 次、误报成功 0 次；两家各 14 项隔离试验全部通过。
3. **未过迁移闸门，保留现有格式。** 所有者在 #3166 设定的条件是“两家真实回读都跑通，并证明现有表不够用”。钉钉的文件夹列举已在真机验证，飞书因企业策略 21001 尚无真机回读；所以本期不提新表、不改 schema 19，原型只留在测试里。

## 2. 契约原型

| 部分 | 做法 |
| --- | --- |
| 意图账本 | 测试专用 SQLite 表 `experiment_write_attempts`（独立文件，不进 HostStore）。写远端前在 `BEGIN IMMEDIATE` 里登记一行 `in_flight`，同一目标（Host、连接器、账号、文件夹、artifact、格式）同时只允许一行未结。重启时 `in_flight` 一律改为 `unknown`。 |
| 尝试标记 | 标记取 attempt id 的 SHA-256 前 8 位，写进新建对象的名字：`标题 · 标记`（上传为 `标题 · 标记.格式`）。新建只发生在 Host 专用文件夹里。 |
| 回读 | 只读。列 Host 文件夹的直接子项，按标记匹配：恰好 1 个且已完成 → 写回执并结清；0 个、多个、未完成、列举失败、账号不同 → 停在 `pending_confirmation` 并记原因。每次触发都会重新回读，迟到可见的结果会在下一次触发时自动结清。 |
| 更新 | 更新沿用生产 `vendor.document` / `vendor.upload`。更新结果未知时没有内容回读可用，直接停在 `update_unverifiable`，不重试。 |
| 所有者确认 | 只接受当前未结尝试的 id，且要重新检查授权和账号。`discard` 放弃该尝试，下一次保存开新尝试；`adopt` 只接受该尝试记录的远端 id，或在 Host 文件夹里存在且已完成的对象。旧 id 一律 `stale_attempt`。 |
| 授权 | 手动、Bot、Routine 各带自己的授权检查。撤权只拦新写入；回读不写任何东西，撤权后仍可把 `unknown` 结清，不会把未知改成失败。 |

## 3. 故障矩阵（两家各跑一遍）

“远端对象”指该账号下的文档或文件数；“写入”指 `+create`、`+update`、`+upload` 调用次数。

| # | 场景 | 现状（生产代码） | 原型结果 | 远端对象 / 写入 | 归类 |
| --- | --- | --- | --- | --- | --- |
| 1 | 远端写完、回执提交前进程退出，重启 | 同账号再建一份 | 重启把尝试改为 `unknown`，回读到唯一标记后结清，回执指向原对象 | 1 / 1 | 可自动恢复 |
| 2 | 超时后厂商才完成（late completion） | 无回执，下次再建 | 同一次调用里回读结清 | 1 / 1 | 可自动恢复 |
| 3 | 建档成功但返回错误（`doc_create_missing_node_id`） | 无回执，下次再建 | 回读结清 | 1 / 1 | 可自动恢复 |
| 4 | 厂商确实没写（建档直接失败） | 报错，下次重建 | 0 命中 → `pending_confirmation(zero_hits)`；新修订、手动保存都不再写；所有者 discard 后才开新尝试 | 0；discard 后 1 / 2 | 安全停止 |
| 5 | 0 命中之后对象才在列表里出现（列举延迟） | 不适用 | 下次触发回读结清原尝试，不另建 | 1 / 1 | 可自动恢复 |
| 6 | 异步提交未完成（`complete:false`） | 不适用 | `async_incomplete`，完成后下次触发结清 | 1 / 1 | 可自动恢复 |
| 7 | 列举失败 | 不适用 | `readback_failed`，可列举后结清 | 1 / 1 | 可自动恢复 |
| 8 | 对象被移出 Host 文件夹 | 不适用 | `zero_hits`；`adopt` 该 id 被拒（不在文件夹） | 1 / 1 | 安全停止 |
| 9 | 对象被改名，标记丢失 | 不适用 | `zero_hits`，不认领 | 1 / 1 | 安全停止 |
| 10 | 对象被复制，两个同标记 | 不适用 | `multiple_hits`；所有者 adopt 指定的一个后结清 | 2 / 1 | 安全停止 |
| 11 | 文件夹里已有同标题的他人文档 | 不适用 | 不按标题认领，只按标记 | 不变 | 安全停止 |
| 12 | 更新结果未知 | 无回执可依据 | `update_unverifiable`，后续修订不再写；所有者 adopt 后继续 | 1 / 1 次更新 | 安全停止 |
| 13 | 上传（新建）中途退出 | 同账号再传一份 | 按 `标题 · 标记.格式` 回读结清 | 1 / 1 | 可自动恢复 |
| 14 | 覆盖上传结果未知 | 无回执可依据 | `update_unverifiable`，不再覆盖 | 1 / 2 | 安全停止 |
| 15 | 同一 Host 手动与 Bot 同时触发 | 串行，第二次复用回执 | 同上 | 1 / 1 | 无冲突 |
| 16 | 两个 Host 共用账本，同一目标并发 | 不适用 | 第二个看到 `in_flight`，返回 `attempt_in_flight` | 1 / 1 | 无冲突 |
| 17 | 尝试账号 A 未结时切到账号 B | B 各写各的 | A 的尝试标 `account_changed`，确认被拒；B 只在 B 上建一份；切回 A 后回读结清 | A 1、B 1 / 2 | 可自动恢复 |
| 18 | 账号登出 | 跳过 | `not_connected`，账本不动 | 不变 | 安全停止 |
| 19 | 撤销 Bot 开关或 Routine 授权 | 跳过 | 新写入 `not_authorized`；回读仍可结清 `unknown` | 不变 | 安全停止 |
| 20 | 用旧 attempt id 确认 | 不适用 | `stale_attempt`，不改任何东西 | 不变 | 安全停止 |

“安全停止”的共同点：远端是否已有对象无法由 Host 自己证明，所以既不重写，也不记成功，只留一个待确认项。“可自动恢复”的共同点：同一账号、同一 Host 文件夹里恰好一个带本次标记且已完成的对象。

## 4. 各家证据

| 能力 | 钉钉 `dws` | 飞书 `lark-cli` |
| --- | --- | --- |
| 在指定文件夹建文档 | `doc +create --folder`，2026-12-16 真机 6/6（#3166 评论 7764797368） | `docs +create --parent-token`，按源码核对，未真机 |
| 上传到指定文件夹 | `drive +upload --folder` | `drive +upload --folder-token`，未真机 |
| 列文件夹直接子项 | `doc +list --folder --page-all`，真机验证；移出文件夹后 0 命中 | `api GET /open-apis/drive/v1/files`（`folder_token`），未真机 |
| 同名对象 | 真机：同名再建得到新 nodeId，名字自动加 `(1)` | 未核实 |
| 客户端幂等键 | 建档、上传都没有 | 建档、上传都没有 |
| 改名 | `drive +rename` 真机可用 | 未核实 |
| 真机阻塞 | 无 | 用户登录被企业策略 21001 拦下 |

模拟 CLI 按上表的参数形状实现：钉钉用 `--folder` 并对同名子项自动加 `(n)`，飞书用 `--parent-token` / `--folder-token`，列举返回各自的 JSON 形状。离线结果只说明契约逻辑成立，不代表飞书真机行为。

## 5. 剩余阻塞

1. **飞书真机回读。** 21001 解除前，飞书的文件夹列举、名字保留、列举延迟都未核实（#3166）。
2. **更新没有内容回读。** 两家都没有按修订号或内容哈希比对的只读接口；更新未知只能交给所有者。若以后能读回内容，可把场景 12、14 改成可自动恢复。
3. **标记留在标题里。** 结清后去掉标记需要一次改名写入（钉钉 `drive +rename` 可用，飞书未核实），改名本身也是外部写入，要单独过契约。
4. **Host 文件夹的创建与归属。** 原型假定文件夹已存在且只有 Host 往里写；谁建、建在哪个账号、被删后怎么办，还没定。
5. **账本落在哪里。** 原型用独立测试文件；进产品需要新表或新格式，按 #3166 的闸门暂不做。

## 6. 历史数据

- 现有 `cli_artifact_saves` 回执保持原样，不回填、不改写。原型只读这张表并按原有接口写入。
- 已经出现的重复文档无法离线判断哪份是“正本”，不做自动清理；需要时由所有者在厂商侧删除。
- 没有回执的历史保存，在引入账本前没有尝试记录，也就没有标记可回读；只能当作新保存处理，这与现状一致。

## 7. 回滚

本次只加测试和文档：`fake-vendor-cli.test-support.ts`（由 `s4-recovery.test.ts` 抽出）、`write-recovery.test-support.ts`、`write-recovery.test.ts` 和本报告。没有产品代码、存储格式或公开导出的变化，回滚就是还原这个 PR。

## 8. 复现

```sh
cd examples/desktop-bot-app
bun run test src/host/cli-connectors/
```

Windows 下跳过（模拟 CLI 依赖 shebang 脚本），与 `s4-recovery.test.ts` 一致。
