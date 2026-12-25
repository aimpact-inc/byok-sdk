## Single-commit offer acceptance and terminal settlement

Offer acceptance and terminal settlement in `@byok-sdk/cloud`, `@byok-sdk/server`, and `@byok-sdk/cloud-dataplane` now execute as single atomic store transactions without any database schema migration:

- **Host steps:**
  - `ByokCloud` offer enqueue lanes (`enqueueAgentOffer`, `enqueuePreparedOffer`, `enqueueAgentEgressOffer`, `submitAgentExecution`, `submitSealedAgentExecution`) commit the attempt row, optional sealed ciphertext reference pin, immutable `task-offer:` receipt, optional `agent-message-offer:` receipt, and limited mailbox row together through `TaskAttemptStore.acceptOffer`. When mailbox admission fails or the target device is retired, the transaction rolls back completely — no `offered` attempt, no `delivered: false` offer receipt, no `task-offer-delivered:` marker, and no leaked blob reference remain, so Hosts can retry the `taskId` once admission succeeds without cancelling an orphan attempt.
  - `readTaskOffer` no longer reads `task-offer-delivered:` receipts; every readable offer has `delivered: true`.
  - Device terminal settlement commits `decideAttempt`, the canonical terminal receipt, any new sealed ciphertext reference pin, the attempt row update, and Agent message draft cleanup atomically through `TaskAttemptStore.settleAttempt`.
  - Custom `TaskAttemptStore` implementations must add `acceptOffer(tenant, input)` and `settleAttempt(tenant, input)`.
