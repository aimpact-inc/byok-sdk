---
schemaVersion: archcontext.adr/v1
title: 决定卡写明能否撤回与到期默认；完成须带证据
decidedAt: 2026-12-12
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
---

# ADR-0082：决定卡写明能否撤回与到期默认；完成须带证据

追踪 [#3049](https://github.com/aimpact-inc/byok-sdk/issues/3049)（第 5a、6 项）。

## 决策

### 1. `ask_user` `single_choice` 决定卡标明可撤回性与到期默认

- `bot-turn-outcome.v4` 的 `AskUserAction`（`answerKind: 'single_choice'` 分支）新增必填字段 `undoable: boolean` 与可选字段 `expires?: { minutes: integer (5..10080), default: string }`。
- `bot-turn-outcome-contract` 在 `validateBotTurnOutcomeContract` 中增加 `default-not-option` 校验（位于 `/ask_user/expires/default`），要求 `expires.default` 必须是 `options[].id` 之一，与 `recommended-not-option` 同源校验。
- K8 在记录带 `expires` 的问题时，按 Host 时钟在 `Question` 上写入 `expiresAt = now + minutes * 60_000`。
- 回答写入（无论 owner 主动回答还是到期自动回答）统一走 `recordQuestionAnswer`：在 `Question` 上同时记录 `answer`、`answeredBy: 'owner' | 'expiry'` 与 `answeredAt: number`（Host 时钟 `now`），插入同 `id = hash(['answer', question.id])` 的 `answer` Turn（`request` JSON 携带 `answeredBy`），并发布 `question:<id>:answered` 投影。
- owner 本人的回答是一次 owner 输入：`answer` Turn 自成新 root，带 owner authority。到期默认是提问那个 Turn 的延续：`answer` Turn 沿用它的 root（含预算）与 authority，不算 owner 输入，也不按 owner 输入排队优先。
- 到期自动回答复用 K8 既有的定时与恢复路径：`questionDue` 并入 `collaborationDue`，`expireQuestions` 在 `syncHead` 中于 Turn freeze 之前执行。Host 重启后 `recover()` 会立即补答已逾期的问题。Owner 在到期前的回答获胜；到期回答幂等，后续相同回答不覆盖 `answeredBy` 与 `answeredAt`，不同回答按既有规则拒绝（`Answer identity conflict`）。已关闭问题/线程及已归档/挂起 Bot 的问题不参与到期调度，避免空转。
- 确认卡（`confirmable_action` `Card`）在 `decide` 转为 `confirmed` 或 `rejected` 时记录 `decidedAt: number`（Host 时钟 `now`），重复同决定保持原时间戳不变，逾期/拒绝的决定不写 `decidedAt`。

### 2. `resolve_thread` 的证据校验；Bot 不再宣告完成

- `ResolveThreadAction` 新增必填字段 `evidence: Array<{ kind: 'link' | 'diff' | 'test' | 'file'; ref: string (1..200 code points); note?: string (1..80 code points) }>`，数组长度 `1..3`（单次 outcome 的 `resolveThreadMaxItems` 保持 4）。`bot-turn-outcome.v4` Schema 与契约（含 `blank-text`）在边界一次校验并拒绝无证据或空白证据的 `resolve_thread`，K8 不存储它（见下一项）。
- 由 [#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144) 修订（[ADR-057](./ADR-0057-bot-threads.md) D7）：K8 不向任何角色提供 `resolve_thread`，模型仍返回的项（带证据也一样）以 `not_own_thread` 拒绝，所以证据只在协议边界校验、从不存储：没有 `Thread.evidence`、`ThreadFacts.evidence`，桌面 `ThreadSummary.evidence` 也不存在。桌面的线程证据界面（对话中的证据列表、线程卡片上的证据标记）随之移除。线程只由 owner 关闭或由 Host 空闲自动关闭；执行者线程的结论与核查材料经 D6 回报交给 `main` 与 owner。
- `RESULT_OUTCOME_MAX_BYTES` 保持 128 KiB（`131_072`）不变。将每条 `resolve_thread` 的证据收紧为最多 3 项、`ref` ≤ 200 码点、`note` ≤ 80 码点后，按 `resultOutcomeMaxBytes`（6 字节/码点最坏 JSON 转义上界）测得最大 `mainBot` outcome 上界为 `124,130` 字节，在 128 KiB 上限下保留 `6,942` 字节余量，可同时容纳同一版 schema 新增的其他动作（如 `propose_rule`）。

### 3. Host 投影、模型提示与桌面 Bridge

- K8 的 `ThreadFacts`（`threadFacts` 与 `stateThreadFacts`）通过 `questionFacts: ThreadQuestionFact[]` 暴露每条问题的 `undoable`、`expiresAt`、`default`、`answer`、`answeredBy`、`answeredAt`，通过 `cardFacts: ThreadCardFact[]` 暴露每张确认卡的 `state`、`expiresAt`、`decidedAt`、`conclusion`，供桌面 Host 与群组决定记录（#3049 后续工作项）直接读取，无需从账本反推时间戳。
- 桌面 Host 将上述字段透出到既有 `board.view` 结构：`QuestionChoice` 增加 `undoable`、`expiresAt?`、`default?`；`ConversationItem`（`question`）增加 `expiresAt?`、`answeredBy?`、`answeredAt?`；`CardItem` 增加 `decidedAt?`；`phone-sanitize` 按白名单同步透传。
- 更新 protocol 字段描述与 K8 的 `COORDINATOR_SYSTEM_PROMPT` / `EXECUTOR_SYSTEM_PROMPT`，要求模型如实填写 `undoable`、仅在存在合理默认值时设置 `expires`。两种角色的提示都不提 `resolve_thread`，也不要求「带证据结束线程」（[#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144)）。

## 约束与不变量

- **Bot 不能宣告完成**：保护「完成声明可核查」的不变量。原规则是 Bot 不带证据不能宣告完成；[#3144](https://github.com/aimpact-inc/byok-sdk/issues/3144) 之后 Bot 根本不能宣告完成（[ADR-057](./ADR-0057-bot-threads.md) D7），宣告完成只属于 owner。下游 Bot 要交出完成结论时，把链接、diff、测试输出或产出文件写进回报（[ADR-057](./ADR-0057-bot-threads.md) D6），由 owner 核查后关闭线程，或等 Host 空闲自动关闭。协议仍要求 `resolve_thread` 带 1–3 项证据，只为让旧模型的输出照常通过解析。
- **禁止 `single_choice` 省略 `undoable` 或填写不在选项中的 `expires.default`**：保护「用户做决定前明确后果与默认路径」的不变量。下游 Bot 在生成 `single_choice` 时显式声明 `undoable`，不需要自动超时时直接省略 `expires` 字段即可。

## 发布与格式版本

本次所有变更并入尚未发布的 0.53.0 升级，不再次递增任何版本号：Outcome 保持 `bot-turn-outcome.v4`，K8 账本格式保持 11，托管存储保持 10，switch export 保持 6，桌面 Host 库保持 schema 17，shell/Host bridge 保持 31。不提供迁移路径（沿用 ADR-057 D9 start-fresh 规则）。
