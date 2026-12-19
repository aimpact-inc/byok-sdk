## Desktop HostStore Schema 20 and post-settlement K4 compaction (#3361)

Desktop `HostStore` moves to schema **20** with no automatic `19 -> 20` converter:

- `turns` adds `task_id` (non-empty when set), `terminal_at`, `terminal_reason`, `decline_reason`, `todo_done`, and `todo_total` (paired non-negative integers with `todo_done <= todo_total`), plus index `turns_task (task_id)`.
- `assertSchema20Structure` verifies all 14 `turns` columns and both `routine_grants_routine` and `turns_task` indexes. Stores at schema `<= 19` (including schema 19) are refused unchanged with `new-path-repair` and require an explicit **Start fresh** (ADR-0057 D11); take a snapshot with the previous app first, and keep it for rollback. Heterogeneous schema-20 stores and future schemas (`>= 21`, including uncheckpointed WAL) are refused unchanged.
- `Conversation#deliver()` persists Turn execution/terminal facts alongside `bot-turn:` projections, and post-settlement views (`ConversationService` `#terminal` and `#progressByTurn`, `k8/domain.ts` `taskIdForTurn`, `Conversation#taskOwners` and `topicOfTask`, and `ThreadIndex` declined `blocked` reason) read stored facts so compacted K4 intents stay decoupled.
- `Conversation#settle()` calls `bot.compact({ now, tombstoneRetentionMs: RETENTION_MS })` after `flushProjections()`, `settleThreadCleanups()`, and root retention, ignoring abort, close, and `SwitchExportedError`.

Fork test note (AiphaBee): `examples/desktop-bot-app/src/host/widgets/widgets.test.ts` updates only lines 306 and 628 from `conversation.bot.core.intent(first.turnId)?.conclusion` to `conversation.bot.snapshot().turns[first.turnId]?.conclusion`, because settled Turns are now compacted out of K4 `intents`. The other five AiphaBee paths (`connect/domain.ts`, `connect/view-types.ts`, `tools/catalog-skills.ts`, `tools/catalog.ts`, `connect/remote-bridge.test.ts`) are untouched and unaffected.
