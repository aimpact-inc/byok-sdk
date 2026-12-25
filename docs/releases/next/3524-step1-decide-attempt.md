## Attempt transitions follow decideAttempt

Every task-attempt transition in `@byok-sdk/cloud`, `@byok-sdk/server`, and `@byok-sdk/cloud-dataplane` now runs inside a single database transaction through the pure `@byok-sdk/core` `decideAttempt` kernel, aligning TypeScript with `byok-rust` (`attempt.json`, zero behavioral differences) without any database schema migration:

- **Host steps:**
  - `ByokCloud.cancelTask` / `ByokServer.tasks.cancel` now throws `ByokCloudError` with `code: 'task_already_settled'` when the task already settled via a device terminal or cloud retirement (repeating cancellation on an already host-cancelled task remains idempotent). Catch `task_already_settled` if your Host treats late cancel races as no-ops (`ExperimentalSaasHost` and `HostExecutionCore` already do).
  - Cancelling an unclaimed attempt now keeps `TaskAttempt.status === 'cancel_requested'` (with `cancellation` set) until a device terminal or `abandonTask`/retirement settles it; `readTaskResult` and `TaskSnapshot.state` continue to report `'cancelled'` / `'Cancelled'` immediately. Call `abandonTask` before `redactTasks` if you redact an unclaimed cancelled task that never received a device report.
  - Conflicting second terminals, post-claim `task.decline`, and post-cancel or post-settlement `task.claim` / `task.started` envelopes are now refused with wire `state_conflict` instead of silently succeeding.
  - Custom `TaskAttemptStore` implementations must add `applyCommand(tenant, input)` executing the single-transaction read-decide-write via `decideStoredAttempt`.
