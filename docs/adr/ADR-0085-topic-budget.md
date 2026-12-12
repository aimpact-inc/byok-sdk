---
schemaVersion: archcontext.adr/v1
title: Per-topic token budgets enforced through K8 per-root budget policies
decidedAt: 2026-12-12
appliesTo:
  - capability.sdk.sdk-root
---

# ADR-0085: Per-topic token budgets enforced through K8 per-root budget policies

Tracks [#3049](https://github.com/aimpact-inc/byok-sdk/issues/3049) (item 9).

## Context

Desktop BBS topics (ADR-0080) coordinate work across one or more Bots by dispatching each owner post or Bot-to-Bot `@call` into a Bot's `main` thread as a K8 Turn root, which then fans out to child executor threads (`open_thread`, `message_thread`, `forward_to_thread`) and self-continuations (`continue_thread`, [ADR-0083](ADR-0083-remove-cross-bot-delegate.md)) under that same root. Owners need a per-topic spend limit that warns at 80% and stops work at 100% until raised or cleared.

## Decision

### 1. Spend unit: `'tokens'` across all runtimes

Neither `AgentEvent` (`type: 'usage'`) nor `TerminalInferenceUsage` carries a USD cost field for any runtime (subscription or API-key), and `usageOfExecution` never populated `cost` for real executions. Every runtime (`RUNTIME_IDS`: Pi, Claude, Codex, Agy) reports token counters on `TerminalInferenceUsage` (`docs/spec.md`). Topic budgets therefore account in `'tokens'`, and `TopicBudget.unit` is `'tokens'`.

`tokensOfTerminalUsage` in `@byok-sdk/bot-collaboration` extracts token counts honoring each runtime's native counter semantics without re-interpreting billing:

- **Pi** (`stepGranularity: 'step'`): sum `steps` using `totalTokens` or `inputTokens + outputTokens` (`inputTokens` already includes cache read and write counters).
- **Claude** (`turn_aggregate`): `inputTokens` is uncached input only, so sum `inputTokens + cachedInputTokens + cacheWriteInputTokens + outputTokens` when `totalTokens` is absent.
- **Codex, Agy** (`turn_aggregate`): sum `steps` using `totalTokens` or `inputTokens + outputTokens`; fall back to top-level `promptTokens + completionTokens` (plus `cachedInputTokens` for Claude) when `steps` is absent.

### 2. Enforcement authority: K8 per-root budget overrides

K8 remains the single execution budget authority — the desktop Host does not add a separate kill switch.

- `RootBudgetPolicy` gains `maxTokens?: number` (`>= 0`).
- `Budget` gains `spentTokens: number` and an optional persisted `policy?: RootBudgetPolicy` override merged over the Host-wide default `RootBudgetPolicy` via `effectiveRootBudget`.
- `BotCollaboration.setRootLimit(root, policy | null)` updates or clears an existing root's override in the ledger (skipped for retired roots) and triggers `process()`. `BotCollaboration.input` and `BotCollaboration.forward` accept an optional `rootBudget?: RootBudgetPolicy` on their `target` so new roots start with their cap in place before their first `process()`. `BotCollaboration.setRootBudget(policy)` stays the Host-wide default.
- `commitBotOutcomeInHost` settles the finished execution's duration and token usage into `state.budgets[root]` (idempotently via `settled[taskId]`) before `applyTurnOutcome` runs, so a Turn that crosses `maxTokens` immediately refuses its own `open_thread`, `message_thread`, `forward_to_thread`, and `continue_thread` actions with `budget_exhausted`.
- Exhausted roots also block queued Turns (`blocked` with `budget_exhausted`) and pause mailbox report flushes for that root until the override is raised or cleared.
- `BotCollaboration.rootBudgetSpent(root)` reads live `state.budgets[root]` or the archived K4 retention `'budgets'` row so long-lived topics keep full spend history after root retention.

### 3. Desktop Host topic budget projection and delivery hold

- Desktop Host store schema 17 (folded, no bump) adds `budget INTEGER CHECK (budget IS NULL OR budget > 0)` to `topics` (`null` = no budget, unchanged behavior).
- Bridge 31 (folded, no bump) adds the `topic` domain with owner-only `topic.setBudget({ topicId, budget })`, desktop-only on the remote bridge.
- Topic spend sums `bot.rootBudgetSpent(root).tokens` across every root mapped to the topic across all Bots.
- For a topic with limit $L$ and total spend $S$, each root $r$ with own spend $s_r$ receives K8 per-root cap $\max(0, L - (S - s_r))$, synchronized on `setBudget`, post/forward delivery, `recover()`, and reply scans.
- At $S \ge 80\%$ of $L$ (integer check $5S \ge 4L$), `TopicSummary` reports `status: 'needs_you'` and `reason: { kind: 'budget' }`, sorts first in `group.view`, and projects onto `BoardView.topicNeedsYou` (always present, `[]` when none; counted in `BoardView.needsYou`) for the overview inbox until raised below 80% or cleared.
- At $S \ge 100\%$ of $L$, `TopicService` leaves new owner posts and Bot `@call` forwards in `topic_posts` with `delivered = false` and releases them when `setBudget` raises or clears the limit.

## Consequences

- Multi-Bot topics share one token cap without teaching K8 about groups or topics; K8 only knows per-root limits.
- Concurrent roots under the same topic can overshoot the combined cap by at most the in-flight turns' token delta before the next Host sync tightens sibling roots (accepted trade-off for keeping K8 free of cross-root locks and avoiding mid-inference cancellation).
- Folded into the unreleased 0.53.0 bumps: desktop Host store stays schema 17, bridge stays 31, K8 ledger format stays 11.
