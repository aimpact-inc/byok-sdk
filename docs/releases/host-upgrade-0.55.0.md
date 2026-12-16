# Host upgrade to 0.55.0

This checklist covers the upgrade from 0.54.0 to 0.55.0 (three breaking entries
and five additive entries in `packages/client/upgrade-manifest.json`). Hosts on
an earlier release first follow the [0.54.0 checklist](host-upgrade-0.54.0.md)
and its predecessors; in particular, Hosts still on `permissions.json`
`schemaVersion: 2` must migrate through 0.53.0 or 0.54.0 (or rewrite to v3)
before opening 0.55.0.

**Core SDK stores and desktop HostStore Schema 19 carry forward unchanged from
0.54.0.** Wire v9 (562 envelope and 46 HTTP vectors), server SQLite, daemon
journal, keys profile store, K8 ledger format 11, hosted collaboration store
version 10, switch export version 6, Postgres migrations, and desktop
`HostStore` Schema 19 require no schema reset.

**Desktop forks including AiphaBee.** Rebuild and ship the JavaScript Host and
native Rust shell (`byok-shell`) together at **Bridge 33**, verify
`permissions.json` is already v3, and pass
`hostIdentity(brand).secretServicePrefix` into `platformSecretStore`. Note that
`dsh@latest` (`0.3.0-rc.2`) session-log suppression is currently unverified
(`#3267`; see [0.55.0 release notes](v0.55.0.md#known-issues-and-scope-boundaries)).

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
- **Added methods & push events:** `tools.prepareAddress` (`#3265`), `dingtalkRobot.{view,connect,probe,cancel,disconnect,sendToSelf}`, `imPush.{view,enable,revoke,resend}`, and the `dingtalkRobot.auth` push event (`#3223`, desktop-owner-only on remote bridges); `thread.shareOffer` and `thread.share` (`#3275`, desktop only and denied to remote and phone callers; the public desktop offers no share target until a fork supplies `ReportExtensions.share`).
- **Changed method routing:** `feishu.sendToSelf` now takes `{ deliveryId, text }` and routes through `ImPushOutbox` with a deterministic `--idempotency-key`, returning `ImPushDeliveryResult`.

## Experimental SaaS Host admission parity and pre-commit ownership release

`@byok-sdk/cloud/experimental/saas-host` fixes three integration-test ergonomics and admission-drift issues without changing root `@byok-sdk/cloud`:

- **Pre-commit ownership release (`SaasHostStore.releaseTaskOwnership?` / `InMemorySaasHostStore.releaseTaskOwnership`):** `dispatchOperation` releases freshly claimed `taskId` ownership only when `ByokCloud.submitAgentExecution` throws a deterministic pre-commit refusal proving zero offer was appended (`TaskOfferAppendRefusedError` caused by `storage_entitlement_missing`, `storage_quota_exceeded`, or `storage_write_suspended`, or pre-enqueue `agent_capability_missing`, `invalid_request`, `agent_message_consumer_missing`, or `agent_message_sealed_consumer_missing`), so retrying the same `taskId` after fixing the precondition converges on one offer. Unknown/transport errors and `DeviceRetiredError` retain ownership fail-closed.
- **`dryRunOperation` / `dispatchOperation` admission parity:** Both methods now share the exact same pre-dispatch check for account-bound `terminalProjection: { mode: 'result-document', ... }` (`tenant_account_unverified`) and automatically enforce baseline `submitAgentExecution` device capabilities derived from `@byok-sdk/protocol`'s `requiredReceiverCapabilities('task.offer', ...)`.
- **Documentation (`packages/cloud/README.md`):** Documents `createInMemoryByokCloud()` tenant quota entitlement setup (`core.quota.writeEntitlement`), required baseline device capabilities, `result.document.accountLabel` verification (`tenant_account_unverified` / `tenant_account_mismatch`), and mid-execution `revokeTenantCapability` scope.
