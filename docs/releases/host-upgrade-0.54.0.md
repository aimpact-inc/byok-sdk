# Host upgrade to 0.54.0

This checklist covers the upgrade from 0.53.0 to 0.54.0 (**Dual-Host +
Extension SDK Developer Preview**, [#3213](https://github.com/aimpact-inc/byok-sdk/issues/3213)).
Hosts on 0.52.0 or earlier first review the
[0.53.0 checklist](host-upgrade-0.53.0.md) and its predecessors; `permissions.json`
automatic `v2 -> v3` migration remains intact in 0.54.0 so downstream Hosts can
cut over from 0.52.0 to 0.54.0 in one step (`#3135` stays open and is deferred
to 0.55).

**Core SDK stores carry forward from 0.53.0.** Wire v9 (562 envelope and 46
HTTP vectors), server SQLite, daemon journal, keys profile store, K8 ledger
format 11, hosted collaboration store version 10, switch export version 6, and
Postgres migrations are unchanged from 0.53.0. Drain active work and keep a
tested copy of your prior build, stores, permissions file, and Agent homes for
rollback.

**Desktop forks including AiphaBee.** Read
[HostStore Schema 19 and per-routine grants](#desktop-hoststore-schema-19-and-per-routine-grants-3215)
and [Dynamic report v2 cutover and optional fin-ui assembly](#dynamic-report-v2-cutover-and-optional-fin-ui-assembly-3216)
before opening 0.54.0. Rebuild and ship the Host and Rust shell (`byok-shell`)
together at **Bridge 32** (replacing 0.53.0 Bridge 31). Back up existing
workspaces before confirming explicit **Start fresh** for Schema 19; the
`17 -> 18` converter is removed and schema `<= 18` or heterogeneous schema-19
stores are refused with zero byte mutations. Wire
`DaemonOfferOptions.authorizeMcpToolCall` for fail-closed per-call live MCP
authorization and keep extension confirmation cards desktop-owner-only.

**Preview, experimental, and deferred scope boundaries:**

- **`@byok-sdk/cloud/experimental/saas-host`** is **experimental and test-only**
  (single-process, default in-memory, read-only operations only; no durable
  store, cross-instance recovery, report UI, or cross-minor API stability).
- **Mobile remote control** (`connect.mobile*`, QR pairing,
  `@byok-sdk/core/direct-channel`) is **preview-only** (software verified;
  physical iOS/Android devices unverified). **Tailscale** is simulated in tests
  and **Cloudflare** remote CLI/relay is unavailable in offline verification.
- **Deferred to 0.55:** Feishu (`lark-cli`) and DingTalk (`dws`) live writes
  and `#3172` `deliveries` recovery, physical mobile device acceptance, live
  real product relay (`remote-bridge-v1`) integration, production SaaS Host
  persistence/scaling, and `permissions.json` v2 retirement (`#3135`).

## Remove unused committed from OutcomePorts (#3170)

`@byok-sdk/bot-collaboration` removes the unused `committed` port from `OutcomePorts` (no Bot Turn outcome reads committed K4 intents after removing cross-Bot `delegate` and model `resolve_thread`; `IntentRows` stays on `SyncFacts`, `turnCancelAnswer`, and `CommandPorts.intents`):

- **`OutcomePorts` / `CommandPorts['outcome']`:** Drop the `committed` field anywhere a Host adapter or test subject constructs `OutcomePorts` or `CommandPorts['outcome']`.
- **`botOutcomePorts`:** Returns `OutcomePorts` (`NonNullable<CommandPorts['outcome']>`) directly instead of `Omit<OutcomePorts, 'committed'>`; callers pass its return value directly as `outcome` without supplying `committed`.

## Desktop HostStore Schema 19 and per-routine grants (#3215)

- `examples/desktop-bot-app` moves `HostStore` directly to **Schema 19**, adding the `routine_grants` table and formalizing `remote_phones` and `meta.mobile_remote_enabled` in the base DDL (no on-open table patching).
- The one-shot `17 -> 18` converter (`migrate-18.ts`) is removed, and no `18 -> 19` converter is added. Existing schema `<= 18` stores (including schema 18), heterogeneous schema-19 stores (such as `#3172`-shaped stores containing `deliveries`), corrupted stores, and future schema `>= 20` stores are refused without mutating the source files. Take a snapshot with the previous app before choosing **Start fresh**, and keep the previous app bundle + store directory together for rollback.
- `permissions.json` remains at `schemaVersion: 3` with automatic `v2 -> v3` migration preserved for downstream `0.52 -> 0.54` upgrades (`#3135` deferred).
- Desktop Bridge stays at **Bridge 32** (vs `v0.53.0` Bridge 31) and adds four desktop-owner-only methods — `extension.dryRun`, `routine.dryRun`, `routine.grants`, and `routine.setGrant` — denied on both paired mobile clients and remote Web relays with `remote_method_forbidden` (`setupHint: 'settings.permissions'`). Rebuild and ship the Rust shell (`byok-shell`) and Host together so `bridge-contract.json` matches.
- Scheduled routine Turns (`Turn.source === 'routine'` + K4 `occurrence.{routineId, definitionVersion}`) now require an active, version-matched, binding-digest-matched read grant in `routine_grants` re-verified before every MCP tool call. Owner manual messages inside a routine thread (`Turn.source === 'user'`) remain governed by normal interactive Bot/owner rules.

## Dynamic report v2 cutover and optional fin-ui assembly (#3216)

- `@byok-sdk/protocol/report-layout` and `@byok-sdk/protocol/report-layout/testing` cut over atomically from `dynamic_report.v1` to `dynamic_report.v2` with no runtime `v1` compatibility shim:
  - Replace top-level `blocks` (`blockId: "b_..."`) with `sources` (`sourceId: "s_..."`, allowing `sources: []` for pure narrative reports), `data_block.props.blockId` with `data_block.props.sourceId`, and `citations` with `sourceId` references.
  - Add the Host-bound `table` element (`{ type: "table", props: { sourceId, columns, title?, emphasis? } }`) backed by the built-in desktop generic catalog `aimpact-inc/byok/data/v1` (`DataTable`); model-filled table rows remain forbidden.
  - Replace JSON Pointer patch operations (`add`/`remove`/`replace` with `path`) with element-ID operations (`add_element`, `update_element`, `remove_element`, `set_children`, `add_source`, `remove_source`). `dynamic_report.v1` specs and legacy JSON Pointer patches are refused.
  - Update `translateReportSpec` callbacks to return explicit `{ catalogId, component, props }` per source (no implicit finance catalog fallback).
- Desktop Host and NSH UI isolate all `fin-ui` and `@aimpact-inc/fin-ui-spec` imports behind a single optional assembly module (`src/host/genui/finance-assembly.ts` on Host; `nsh-app/src/features/conversation/genui/finance-assembly.tsx` in NSH).
  - Non-finance desktop builds use `defaultReportExtensions(store)` and the built-in `aimpact-inc/byok/data/v1#DataTable` catalog with zero `fin-ui` load while retaining full compose, element-ID patch, reopen, render, Data tab, Markdown, CSV, and HTML/Print export.
  - Finance-enabled desktop builds opt in via `financeReportExtensions` (Host) and `registerFinanceUiPlugin()` (NSH).
  - Narrative identifier exemption replaces the global hyphen-token regex with exact boundary-checked matching against Host-typed `identifier` columns on cited bound snapshots.

## Experimental Topology H SaaS Host test entry (#3218)

`@byok-sdk/cloud` adds the explicit `@experimental` subpath `@byok-sdk/cloud/experimental/saas-host` for single-process, default in-memory Topology H SaaS Host integration tests. Root `@byok-sdk/cloud` exports and default runtime behavior are unchanged.

- **State & credential separation:** `SaasHostStore` holds only tenant capability grants, task ownership, and execution receipts (defaulting to per-instance `InMemorySaasHostStore`). Account credentials remain strictly inside the Host behind the desensitized read-only `SaasHostAccountPort`; no credential-resolution interface is exported.
- **Read-only scope & productionization gaps:** Only read-only `@byok-sdk/protocol/extension-preview` operations are admitted; write operations, desktop-only dependencies (`renderer`, `cli`, `filesystem`), and `device` credential custody are refused before dispatch. This experimental entry provides no report UI, no desktop file save, no durable store, no cross-instance recovery (resetting memory fails closed with `task_not_found`), and no cross-minor-version API stability guarantee.

## OAR 0.152.0

- Update Grok to `1.0.112` or later on every device. Older CLIs are refused at detection with `version_unsupported`, and `Daemon.status()` names the upgrade command (`npm install -g @xai-official/grok`).
- Hosts can read optional `RuntimeModelEntry.effortDetails` (`{ id, displayName?, description? }[]`) from Codex model listings when reasoning levels carry `displayName` or `description`.
- `suggestedRuntimeVersions.runtimes.codex` moves from `0.166.0` to `0.177.3` (GPT-6.3 Astra).
- Antigravity `listModels()` deletes its temporary conversation via `agy conversations clean --yes <uuid>` on `agy >= 1.5.19` within the remaining query deadline (skipped when `GEMINI_HOME` points outside `HOME/.gemini`).
- Windows process-table inspection now reads processes via `WINDOWS_PROCESS_TABLE_SCRIPT` (`System.Management` `[wmisearcher]`).
