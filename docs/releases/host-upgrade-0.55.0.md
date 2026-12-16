# Host upgrade to 0.55.0

This checklist covers the upgrade from 0.54.0 to 0.55.0 (four breaking entries
and six additive entries in `packages/client/upgrade-manifest.json`). Hosts on
an earlier release first follow the [0.54.0 checklist](host-upgrade-0.54.0.md)
and its predecessors; in particular, Hosts still on `permissions.json`
`schemaVersion: 2` must migrate through 0.53.0 or 0.54.0 (or rewrite to v3)
before opening 0.55.0.

**Core SDK stores and desktop HostStore Schema 19 carry forward without a schema
reset from 0.54.0.** Wire v9 (562 envelope and 46 HTTP vectors), server SQLite,
daemon journal, keys profile store, K8 ledger format 11, hosted collaboration
store version 10, switch export version 6, and desktop `HostStore` Schema 19
require no schema reset. Hosted Postgres deployments apply forward-only
migration `0044_saas_host_store.sql` (adding three tenant-first tables for
`PostgresSaasHostStore` and updating `TENANT_ERASURE_TABLES`).

**Desktop forks including AiphaBee.** Rebuild and ship the JavaScript Host and
native Rust shell (`byok-shell`) together at **Bridge 33**, verify
`permissions.json` is already v3, and pass
`hostIdentity(brand).secretServicePrefix` into `platformSecretStore`.

## Remove desktop permissions.json v2 reader

The one-shot `host/permissions.json` `schemaVersion: 2 -> 3` migration reader introduced in `v0.53.0` (`#3134`) is removed (`#3135`).

- `examples/desktop-bot-app` now accepts only `schemaVersion: 3` in `host/permissions.json`.
- A `schemaVersion: 2` file is left untouched on disk and refused at Host startup with `PermissionsDamagedError` (`HostStoppedError`), matching other unsupported formats.
- **Host steps:** Upgrade through `v0.53.0` or `v0.54.0` first (which rewrites v2 to v3 once on startup), use `Start fresh` to move the old Host directory aside, or rewrite `schemaVersion` to `3` with `agent-browser/` renamed to `byok-desktop-browser/` and `cua-driver/` renamed to `byok-desktop-computer/`.

## Desktop local data profiles (BYOK_PROFILE)

`examples/desktop-bot-app` adds `BYOK_PROFILE=<name>` (#3262). A named profile gives a development or test build its own Host data folder, SDK store, device enrollment and OS credential prefix. Without the variable, every path and credential entry is unchanged, so installed apps keep their data and need no migration.

- **Host steps:** fork code that calls `platformSecretStore` (`src/host/keys/secret-store.ts`) must pass `secretServicePrefix`, now a required option. Pass `hostIdentity(brand).secretServicePrefix` from `src/host/identity.ts`; for the default profile it is `undefined`, which keeps the SDK default prefix.
- Run a test build beside the installed app by starting the packaged runner directly with `BYOK_PROFILE=<name>`, as described in `examples/desktop-bot-app/FORKING.md` ("Test builds beside the installed app"). `bun run dev` is not shown to pass the variable to the Host.

## Desktop Bridge 33

`examples/desktop-bot-app` moves `BRIDGE_VERSION` / `EXPECTED_BRIDGE_VERSION` from **32** to **33** (`bridge-contract.json`, `byok-shell` `contract.rs`, `bridge.rs`, and `custody.rs`; `#3223`, `#3265`). Rebuild and ship the JavaScript Host and native Rust shell (`byok-shell`) together so the bridge contract matches.

- **Removed methods:** `dingtalk.sendToSelf` (`#3223`, replaced by enterprise internal app robot push + durable `ImPushOutbox`) and `settings.saveToolset` (`#3265`; neither the renderer nor a paired phone can save a command toolset — Host code saves one in process via `ComposedHost.toolsets.saveToolset`).
- **Added methods & push events:** `tools.prepareAddress` (`#3265`), `dingtalkRobot.{view,connect,probe,cancel,disconnect,sendToSelf}` (adding `needs_admin` status for unified 3-vendor dual guidance), `wecomRobot.{view,connect,probe,cancel,disconnect,sendToSelf}`, `imPush.{view,enable,revoke,resend}` (`imPush.enable` accepts `feishu`, `dingtalk_robot`, and `wecom_robot`), and the `dingtalkRobot.auth` / `wecomRobot.auth` push events (`#3223`, `#3286`, desktop-owner-only on remote bridges); `thread.shareOffer` and `thread.share` (`#3275`, desktop only and denied to remote and phone callers; the public desktop offers no share target until a fork supplies `ReportExtensions.share`).
- **Changed method routing:** `feishu.sendToSelf` now takes `{ deliveryId, text }` and routes through `ImPushOutbox` with a deterministic `--idempotency-key`, returning `ImPushDeliveryResult`.
- **Desktop domain UI plugins (`GenUiDomainUiPlugin`, `#3275`, `#3285`):** forks registering a custom `GenUiDomainUiPlugin` (`examples/desktop-bot-app/nsh-app/src/features/conversation/genui/domain-plugin.ts`) replace `renderChartSvg` with `printFigure` (`{ svg, tables }`) for print and read-only share pages, and may provide optional `inlineHeight?(component)` for lone-block natural-height charts (omitted for cards and tables).

## Experimental SaaS Host admission parity and pre-commit ownership release

`@byok-sdk/cloud/experimental/saas-host` fixes three integration-test ergonomics and admission-drift issues without changing root `@byok-sdk/cloud`:

- **Pre-commit ownership release (`SaasHostStore.releaseTaskOwnership?` / `InMemorySaasHostStore.releaseTaskOwnership`):** `dispatchOperation` releases freshly claimed `taskId` ownership only when `ByokCloud.submitAgentExecution` throws a deterministic pre-commit refusal proving zero offer was appended (`TaskOfferAppendRefusedError` caused by `storage_entitlement_missing`, `storage_quota_exceeded`, or `storage_write_suspended`, or pre-enqueue `agent_capability_missing`, `invalid_request`, `agent_message_consumer_missing`, or `agent_message_sealed_consumer_missing`), so retrying the same `taskId` after fixing the precondition converges on one offer. Unknown/transport errors and `DeviceRetiredError` retain ownership fail-closed.
- **`dryRunOperation` / `dispatchOperation` admission parity:** Both methods now share the exact same pre-dispatch check for account-bound `terminalProjection: { mode: 'result-document', ... }` (`tenant_account_unverified`) and automatically enforce baseline `submitAgentExecution` device capabilities derived from `@byok-sdk/protocol`'s `requiredReceiverCapabilities('task.offer', ...)`.
- **Documentation (`packages/cloud/README.md`):** Documents `createInMemoryByokCloud()` tenant quota entitlement setup (`core.quota.writeEntitlement`), required baseline device capabilities, `result.document.accountLabel` verification (`tenant_account_unverified` / `tenant_account_mismatch`), and mid-execution `revokeTenantCapability` scope.

## Durable Topology H SaaS Host store and multi-instance revocation

`@byok-sdk/cloud-dataplane` (both `.` and Worker-safe `./runtime`) adds `PostgresSaasHostStore` (`createPostgresSaasHostStore`, `DEFAULT_SAAS_HOST_INLINE_RESULT_LIMIT_BYTES`, `PostgresSaasHostStoreOptions`) backed by forward-only migration `deploy/sql/0044_saas_host_store.sql` and canonical R2/S3 object storage (`[keyPrefix/]tenants/<tenantId>/objects/sha256/<hex>`) (#3273):

- **Host steps (Postgres):** Apply `deploy/sql/0044_saas_host_store.sql` via `migrate(pool, migrationsDir())` before running `PostgresTenantErasure` or `PostgresSaasHostStore`. Existing tables and rows are untouched; `TENANT_ERASURE_TABLES` now includes `saas_host_execution_receipt`, `saas_host_task_ownership`, and `saas_host_capability_grant`.
- **Multi-instance concurrency & crash recovery (`@byok-sdk/cloud/experimental/saas-host`):** `SaasHostStore` gains atomic grant-checked ownership claims (`SaasHostTaskOwnershipClaimInput` + `'grant_missing' | 'grant_disabled'`), pre-submit durable task intent (`getTaskIntent?`), atomic grant revocation fencing (`revokeGrant?`), and first-terminal-wins settlement (`settleReceipt?`). Both `InMemorySaasHostStore` and `PostgresSaasHostStore` implement the full contract.
- **Mid-run revocation semantics (`revokeTenantCapability`):** Defaults to `cancelInFlight: false` (ADR-0088 D5: stops future admission across all workers without cancelling in-flight tasks). Passing `{ cancelInFlight: true, reason? }` atomically fences and cancels unsettled tasks across all instances while preserving already-settled receipts, returning `RevokeTenantCapabilityResult`.
