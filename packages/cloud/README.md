# @byok-sdk/cloud

Stateless hosted BYOK HTTP handlers and an in-memory reference composition over
tenant-first `@byok-sdk/core` ports. It owns device-facing protocol/auth/policy
logic but no durable database or object-storage driver.

Pair it with `@byok-sdk/cloud-dataplane` for Postgres + R2 production storage.

`authenticateHostedDeviceAssertion()` is the hosted connector-binding auth
composition. It adapts the current `DeviceDirectory` row and `CloudCrypto` to
core's single-use authenticator; callers must inject a replay authority and
trusted deployment bindings. Create durable connector state only after it
returns a principal. OAuth refresh tokens and the resulting long-lived profile
remain host-owned and are never stored by this API.

```ts
const authenticated = await authenticateHostedDeviceAssertion(assertion, {
  devices,
  crypto,
  replay,
  clock,
  expected: { issuer, productId, audience: 'connector-binding' },
});
if (authenticated === undefined) throw new Error('unauthorized');
await connectorProfiles.bind(authenticated.device, providerLogin);
```

Hosted compositions name the toolsets on an Agent offer, which the device must
admit with `toolset-selection`:

```ts
await cloud.enqueueAgentOffer(tenantId, deviceId, {
  taskId,
  payload: {
    instruction: 'Research the account and prepare the next sales action.',
    runtime: 'claude',
    agentRef,
    sessionRef,
    requiredToolsets: ['crm.prospecting'],
  },
});
```

Unlike the live self-hosted coordinator, this stateless enqueue API cannot
infer current device capabilities; the host must route to a device known to
advertise `toolset-selection`. `listPresence(tenant)` includes the optional
`configuredToolsets` reported by each live daemon, so the host can narrow
candidate devices before enqueue. This is TTL-bounded discovery, not execution
authority: the daemon still resolves every required ID locally and declines
fail-closed if its configuration changed.

Reading a task's outcome goes through the same first terminal fact twice:
`readTerminalReceipt(tenant, taskId)` returns the stored envelope raw (after
`redactTasks` it throws `task_content_redacted`), and
`readTaskResult(tenant, taskId)` decodes that same receipt into a typed
`TerminalResult` — the state, plus `summary`/`sessionRef`/`artifactRefs`/
`document` on a completion or `reason`/`retryable` on a failure — projected
verbatim with no re-validation:

```ts
const result = await cloud.readTaskResult(tenantId, taskId);
if (result === undefined) {
  // No terminal fact and no Host cancellation yet. A decline is a terminal:
  // it reads back as `failed` with its `code`.
} else if (result.state === 'failed' && result.retryable) {
  // re-offer
}
```

`document` is absent, never null, when the daemon sent none; a receipt whose
stored body is not a terminal envelope throws `ByokCloudError` rather than
returning a best-effort shape.

Apache-2.0 licensed. Node.js 24.22.3 or newer.


## Immutable offer readback

`readTaskOffer(tenant, taskId)` reads the immutable offer receipt using the
TaskAttempt target and stable message identity. It validates the protocol
payload, target/Agent binding and delivered marker. Corrupt receipts throw;
missing attempt or missing offer receipt returns undefined. The returned
recordedAt is receipt time, not transport time; no mailbox sequence is invented.
A delivered=false read is not evidence that append never happened. Host-only
message context is a separate authority, not part of this offer projection.
The API's persistence is that of the injected receipts store: in-memory restart
and Postgres generic receipt retention are not upgraded by this read method.

## Mailbox wake composition

`createByokCloud` and `tenantStoresFor` require a `mailboxWake` port. It is a
lossy hint: mailbox reads remain the only event/cursor authority. A held poll
subscribes before its first read, re-reads after a hint or the fallback interval,
and closes its subscription on response, error or request abort. Every live
empty response follows a final read, including the replay-floor check.

`createInMemoryByokCloud` defaults to `createInProcessMailboxWake()` and exposes
that same instance as `mailboxWake` for hosts building tenant facades directly.
Direct compositions inject `createInProcessMailboxWake({ fallbackMs: 5_000 })`,
or the Node/Postgres listener from `@byok-sdk/cloud-dataplane`. The default
fallback is `DEFAULT_MAILBOX_WAKE_FALLBACK_MS` (5 seconds). There is no interval
option or alternate polling hold. Append and cancellation hints are emitted
only after their store commits; direct writes to naked stores rely on fallback.

## Hosted Host contract

A Topology H Host on Cloudflare Workers follows the
[hosted Host contract](../../docs/hosted-host-contract.md). It maps each task
state to a Host action. It also gives the rescan, wake, message consume, idle
cost and retention rules.

## Experimental Topology H SaaS Host (`@byok-sdk/cloud/experimental/saas-host`)

> **Experimental — integration tests only.** Explicitly import
> `@byok-sdk/cloud/experimental/saas-host` (`@experimental`). The root
> `@byok-sdk/cloud` entry exports no experimental SaaS Host symbols and keeps
> its runtime behavior unchanged.

`@byok-sdk/cloud/experimental/saas-host` extracts the platform-neutral Topology H
read-only capability inspection and multi-tenant orchestration layer over
`ByokCloud` and `@byok-sdk/protocol/extension-preview`:

- **State port (`SaasHostStore`):** async, tenant-first port covering only
  tenant capability grants, task ownership + pre-submit intent, and execution
  receipts. The default `ProcessLocalSaasHostStore` (`createProcessLocalSaasHostStore()`)
  is single-process, per-instance isolated, and non-durable; resetting memory
  fails closed (`task_not_found`) rather than claiming recovery. For durable
  multi-instance Topology H deployments, pair with `PostgresSaasHostStore`
  (`createPostgresSaasHostStore` from `@byok-sdk/cloud-dataplane` or
  `@byok-sdk/cloud-dataplane/runtime`, backed by `0044_saas_host_store.sql` and
  the canonical `[keyPrefix/]tenants/<tenantId>/objects/sha256/<hex>` object
  layout) so grants, ownership, pre-submit intent, and receipts survive restarts
  and serialize across stateless workers.
- **Host-owned credentials (`SaasHostAccountPort`):** account credentials stay
  strictly in the Host. The experimental entry queries only desensitized
  `DesensitizedTenantAccount` availability and exposes no credential-resolution
  API.
- **Read-only enforcement & dry-run parity:** `evaluateSaasHostEnvironment` and
  `dryRunOperation` refuse write operations (`effect !== 'read'`), desktop-only
  dependencies (`renderer`, `cli`, `filesystem`), and `device` credential
  custody with zero dispatches, zero tasks, and zero writes. `dispatchOperation`
  runs the same shared pre-dispatch admission check freshly with explicit
  Host-authenticated `tenant` and `actor`, verifying grants, account
  availability, baseline + declared device capabilities, harness requirements,
  presence toolset inventory, and account-bound `terminalProjection`, then
  atomically re-verifies the tenant grant under the store's grant fence when
  claiming task ownership.
- **In-memory cloud quota entitlement setup (`createInMemoryByokCloud`):**
  `createInMemoryByokCloud()` starts with no tenant storage entitlements, so
  `dispatchOperation` (`ByokCloud.submitAgentExecution`) refuses mailbox appends
  with `TaskOfferAppendRefusedError` (cause: `ByokCoreError`
  `storage_entitlement_missing`) until you seed a tenant entitlement:

  ```ts
  const { cloud, core } = createInMemoryByokCloud({ longPollHoldMs: 100 });
  await core.quota.writeEntitlement(tenant, {
    version: 1n,
    hardLimitBytes: 1_000_000_000n,
    maxObjectBytes: 100_000_000n,
    maxInlineBytes: 1_000_000n,
    mailboxLimitBytes: 100_000_000n,
    retentionPolicyId: 'test',
  });
  ```

  When `submitAgentExecution` throws a deterministic pre-commit refusal proving
  zero offer was appended (`TaskOfferAppendRefusedError` caused by
  `storage_entitlement_missing`, `storage_quota_exceeded`, or
  `storage_write_suspended`, or pre-enqueue `agent_capability_missing`,
  `invalid_request`, `agent_message_consumer_missing`, or
  `agent_message_sealed_consumer_missing`), `dispatchOperation` releases its
  freshly claimed `taskId` via `SaasHostStore.releaseTaskOwnership` so retrying
  the same `taskId` after fixing the precondition converges on one offer.
  Unknown or transport errors keep ownership claimed fail-closed
  (`task_outcome_conflict` on retry) so duplicate dispatch stays impossible.
  Because `claimTaskOwnership` persists pre-submit intent metadata before
  `submitAgentExecution`, another stateless worker calling `syncTenantOutcome`
  after a crash between `submitAgentExecution` and `putReceipt` recovers and
  settles the real cloud outcome without `task_not_found`.
- **Baseline device capabilities required by `submitAgentExecution`:** both
  `dryRunOperation` and `dispatchOperation` automatically enforce the exact
  device capabilities required by `ByokCloud.submitAgentExecution` (derived from
  `@byok-sdk/protocol`'s `requiredReceiverCapabilities('task.offer', ...)`),
  even if a declaration omits `requirements.deviceCapabilities`:
  - Always required for fresh execution with `egressPolicy`:
    `agent-home-contract`, `agent-egress-policy`, `agent-egress-reliable-ack`,
    and `agent-egress-fresh-session`.
  - Also required when `requiredToolsets` is non-empty (every `protocol: 'mcp'`
    operation or `extraRequiredToolsets`): `toolset-selection` (plus
    `extended-toolset-selection` when more than 16 toolsets are requested).
- **Account-bound projection & `result.document.accountLabel` verification:**
  whenever `requirements.account: true` or `accountId` is passed, both
  `dryRunOperation` and `dispatchOperation` require
  `terminalProjection: { mode: 'result-document', contract, schema }` and refuse
  with `tenant_account_unverified` if `terminalProjection` is omitted or set to
  `{ mode: 'none' }`. During `syncTenantOutcome`, a completed account-bound task
  must include a non-empty trimmed string at `result.document.accountLabel`
  matching the bound `DesensitizedTenantAccount.accountLabel`; missing or
  malformed `result.document.accountLabel` throws
  `SaasHostRefusalError('tenant_account_unverified')`, and a different label
  throws `SaasHostRefusalError('tenant_account_mismatch')`.
- **Mid-execution grant revocation semantics (`revokeTenantCapability`):**
  per ADR-0088 D5 (revoking future authorization and cancelling active tasks are
  distinct operations), `revokeTenantCapability(tenant, declarationId)` defaults
  to `cancelInFlight: false`: it atomically removes the grant under the store's
  grant fence so all subsequent `dryRunOperation` / `dispatchOperation` calls
  across every stateless worker immediately refuse (`tenant_capability_not_granted`),
  while already-admitted in-flight tasks continue unless explicitly cancelled.
  Pass `{ cancelInFlight: true, reason? }` when immediate kill-switch
  revocation is desired: the store atomically fences every unsettled task of
  `(tenant, declarationId)` across all workers and requests cancellation in
  `ByokCloud` (returning `cancelledTaskIds`, `alreadyTerminalTaskIds`, and
  `pendingCancelTaskIds`), preserving already-settled receipts untouched.
- **Cloud-only tests without `@byok-sdk/client`:** cloud-only SaaS Host
  integration tests require only `@byok-sdk/core`, `@byok-sdk/protocol`,
  `@byok-sdk/cloud`, and (for Postgres/R2 durability) `@byok-sdk/cloud-dataplane`
  plus `pg` — they do not need to install `@byok-sdk/client`.
- **Out of scope / remaining productionization gaps:** this entry provides
  **no** report UI, **no** desktop file saving, **no** production OAuth/account
  custody, **no** write-operation execution, and **no** cross-minor-version API
  stability guarantee.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).
