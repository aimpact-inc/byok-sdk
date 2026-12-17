# Host upgrade to 0.56.0

This checklist covers the upgrade from 0.55.0 to 0.56.0 (two breaking entries
and one additive entry in `packages/client/upgrade-manifest.json`). Hosts on
an earlier release first follow the [0.55.0 checklist](host-upgrade-0.55.0.md)
and its predecessors.

**Local core SDK stores and desktop HostStore Schema 19 carry forward unchanged
from 0.55.0.** Wire v9 (562 envelope and 46 HTTP vectors), server SQLite,
daemon journal, keys profile store, K8 ledger format 11, hosted collaboration
store version 10, switch export version 6, and desktop `HostStore` Schema 19
require no schema reset. Hosted Postgres deployments apply forward-only
migration `0044_saas_host_store.sql` (adding three tenant-first tables for
`PostgresSaasHostStore` and updating `TENANT_ERASURE_TABLES`).

**Desktop forks including AiphaBee.** Rebuild and ship the JavaScript Host and
native Rust shell (`byok-shell`) together at **Bridge 34** on pinned NSH
`v0.10.0` (`138a434`), aligned with `nsh-design` `0.5.0`, `nsh-gen-ui` `0.6.0`,
`fin-ui` `0.9.0`, and `@aimpact-inc/gen-ui-host` `0.6.0`.

## Durable Topology H SaaS Host store and multi-instance revocation

`@byok-sdk/cloud-dataplane` (both `.` and Worker-safe `./runtime`) adds `PostgresSaasHostStore` (`createPostgresSaasHostStore`, `DEFAULT_SAAS_HOST_INLINE_RESULT_LIMIT_BYTES`, `PostgresSaasHostStoreOptions`) backed by forward-only migration `deploy/sql/0044_saas_host_store.sql` and canonical R2/S3 object storage (`[keyPrefix/]tenants/<tenantId>/objects/sha256/<hex>`) (`#3273`, `#3287`):

- **Host steps (Postgres):** Apply `deploy/sql/0044_saas_host_store.sql` via `migrate(pool, migrationsDir())` before running `PostgresTenantErasure` or `PostgresSaasHostStore`. Existing tables and rows are untouched; `TENANT_ERASURE_TABLES` now includes `saas_host_execution_receipt`, `saas_host_task_ownership`, and `saas_host_capability_grant`.
- **Multi-instance concurrency & crash recovery (`@byok-sdk/cloud/experimental/saas-host`):** `SaasHostStore` gains atomic grant-checked ownership claims (`SaasHostTaskOwnershipClaimInput` + `'grant_missing' | 'grant_disabled'`), pre-submit durable task intent (`getTaskIntent?`, `SaasHostTaskIntent`), atomic grant revocation fencing (`revokeGrant?`, `SaasHostGrantRevocation`), and first-terminal-wins settlement (`settleReceipt?`, `SaasHostReceiptSettleResult`). Both `InMemorySaasHostStore` and `PostgresSaasHostStore` implement the full contract.
- **Mid-run revocation semantics (`revokeTenantCapability`):** Defaults to `cancelInFlight: false` (ADR-0088 D5: stops future admission across all workers without cancelling in-flight tasks). Passing `{ cancelInFlight: true, reason? }` atomically fences and cancels unsettled tasks across all instances while preserving already-settled receipts, returning `RevokeTenantCapabilityResult`.

## Desktop Bridge 34

`examples/desktop-bot-app` moves `BRIDGE_VERSION` / `EXPECTED_BRIDGE_VERSION` from **33** to **34** (`bridge-contract.json`, `src/bridge/protocol.ts`, and `native/byok-shell/src/contract.rs`; `#3223`, `#3286`, `#3295`). Rebuild and ship the JavaScript Host and native Rust shell (`byok-shell`) together so the bridge contract matches.

- **Added methods & push events (`#3286`):** `wecomRobot.{view,connect,probe,cancel,disconnect,sendToSelf}`, the `wecomRobot.auth` push event, `wecom_robot` in `imPush.enable`, and `dingtalkRobot` `needs_admin` status for unified 3-vendor dual guidance ("create a free personal org / ask an admin") across Feishu, DingTalk, and WeCom (all IM push and robot methods remain desktop-owner-only on remote bridges).
- **Desktop domain UI plugins & mobile wire projection (`#3275`, `#3285`):** forks registering a custom `GenUiDomainUiPlugin` (`examples/desktop-bot-app/nsh-app/src/features/conversation/genui/domain-plugin.ts`) may provide optional `inlineHeight?(component)` for lone-block natural-height charts (omitted for cards and tables) alongside `printFigure` (`{ svg, tables }`). `PhoneConversationItem` (`src/host/connect/mobile-protocol.ts`) strips desktop-only `brief`, `update`, `working.gathered`, and `report.gathering` fields from mobile remote views.
- **Pinned NSH `v0.10.0` & Rust UI stack (`#3284`, `#3294`, `#3295`):** desktop and mobile upgrade the pinned NSH CLI and Rust extension crates (`byok-nsh-adapter`, `byok-keychain`) from `v0.9.0` to stable `v0.10.0` (`138a434`), desktop upgrades to `nsh-extra` `0.10.0`, `nsh-design` `0.5.0`, `nsh-gen-ui` `0.6.0`, `fin-ui` `0.9.0` (including `heat-low`/`heat-high` heatmap tokens), and `@aimpact-inc/gen-ui-host` `0.6.0`, and mobile pins `nsh-design` to `v0.5.0` (`89464d89a3b6adb9d4d0a94631eaa5cd2b9ac12e`). ADR-052 D2/D5 updater guards now also reject signed `extensions` roots.
