## Host turn compaction and retention

`@byok-sdk/bot-collaboration` adds additive lifecycle helpers for keeping `HostLedger` bounded without changing `K8_FORMAT = 11`:

- `BotCollaboration#compact({ now?, tombstoneRetentionMs? })`: atomically compacts settled, reported, projection-flushed Turn intents (including derived `:fresh` and `:account-N` keys), closed `BOT_DREAM` occurrence intents, and settled hook-only `BOT_DREAM` / `BOT_ROUTINE` occurrences. Skips write transactions when no targets are eligible and never touches caller `hostIntents`.
- `BotCollaboration#retainSettled({ now?, retentionMs? })`: retains live roots outside the ContextPack window whose Turns are settled and have no pending `bot-turn:<id>` projection in `ledger.outbox`. Skips write transactions when no roots are eligible.
- `PersonalHostOptions.deliverProjection`: optional sink. When provided and `bot(...).onOutbox` is omitted, a default `onOutbox` flushes each durable projection through `deliverProjection` before running `retainSettled()` and `compact()`. When neither is provided, `onOutbox` stays unset so durable projections remain pending in `outbox` and Turns are not compacted before delivery. Caller-supplied `onOutbox` handlers are preserved untouched.

No Host action is required. Existing callers that supply their own `onOutbox` keep their current behavior and may call `bot.retainSettled()` and `bot.compact()` after flushing projections. Desktop `Conversation#settle()` wiring is tracked separately in #3361 until Desktop stops reading compacted K4 intents for ended-Turn views.
