# S5 Path A (W11) Personal Host Coexistence Evidence (#3167, ADR-0088 D5)

This document records the Path A (W11 Personal Host + paired product-account SaaS
coexistence) hardening and acceptance evidence on branch
`feat/s5-dual-host-validation` at base commit `94f893283`
(`94f8932832acd98dc96d8aa080d3fb3bc478e012`).

Local checks ran on Darwin arm64, Node `v24.18.0`, and Bun `1.4.5`, keeping
`HostStore` `SCHEMA_VERSION = 18`
([`store.ts`](../../examples/desktop-bot-app/src/host/store/store.ts#L78)),
`BRIDGE_VERSION = 32`
([`protocol.ts`](../../examples/desktop-bot-app/src/bridge/protocol.ts#L44)),
and zero edits under `packages/**`.

## Baseline & Contracts

| Item | Value / Scope | Authority |
| --- | --- | --- |
| Branch / Base | `feat/s5-dual-host-validation` on `origin/main` `94f893283` | `git rev-parse HEAD` |
| Local toolchain | Darwin arm64, Node `v24.18.0`, Bun `1.4.5` | Local verification run |
| Desktop persistence | `HostStore` `SCHEMA_VERSION = 18` | [`store.ts`](../../examples/desktop-bot-app/src/host/store/store.ts#L78) |
| Desktop bridge wire | `BRIDGE_VERSION = 32` | [`protocol.ts`](../../examples/desktop-bot-app/src/bridge/protocol.ts#L44) |
| Published SDK surface | Zero `packages/**` diff; API surface goldens match `0.53.0` | `node scripts/api-surface/check-api-surface.mjs`, `bun run check:version-authority` |
| Shared declaration | `starter.ts` `renewals` (`example-renewals` / `renewals_due`) | [`starter.ts`](../../examples/desktop-bot-app/extensions/starter.ts#L6-L7), [ADR-0088](../adr/ADR-0088-sdk-capability-extensions.md) |

## Path A (W11 · Personal Host + AiphaBee-Style SaaS)

### Host-Level Account-State Gate (`remote-bridge.ts` + `compose.ts`)

- [`remote-bridge.ts`](../../examples/desktop-bot-app/src/host/connect/remote-bridge.ts#L240-L304):
  Added `ScopeRemoteBridgeOptions` (`isAllowed?: () => boolean`, `deniedMessage?: string`)
  and an optional third `options` argument to `scopeRemoteBridgeHost(host, signal, options)`,
  preserving the two-argument signature and aborted-signal precedence. When
  `options?.isAllowed` returns `false` or throws:
  - `call(...)` fails closed immediately before dispatch with
    `{ ok: false, code: 'method_failed', message: deniedMessage }`;
  - in-flight calls started while allowed re-check `isAllowed` before returning and
    fail closed if revoked before completion;
  - `subscribe(...)` suppresses pushed `state`, `changed`, and `draft` events while
    the gate is closed, resuming live delivery on the existing subscription once the
    gate opens again.
- [`compose.ts`](../../examples/desktop-bot-app/src/host/compose.ts#L759-L776):
  In `composeHost`, wired `attachRemoteBridge` through
  `scopeRemoteBridgeHost(bridge.host, adapterSignal, ...)` with
  `isAllowed: () => account.status().state === 'connected'` and
  `deniedMessage: 'Product account connection is disconnected or requires re-authentication.'`.
  This enforces the disconnect/re-authentication gate at the Personal Host boundary
  regardless of adapter behavior ([changelog fragment](../changelog.d/3167-remote-bridge-gate.fixed.md)).
- [`docs/spec.md`](../spec.md#L6297-L6348):
  Documented the fail-closed `connected`-only call and event gate under the ADR-065
  section and aligned the bridge version reference (`BRIDGE_VERSION = 32`, introduced
  in version 29).

### Unit & W11 Coexistence Acceptance Suites

1. **Unit gate in [`remote-bridge.test.ts`](../../examples/desktop-bot-app/src/host/connect/remote-bridge.test.ts#L97-L186)**
   (**15/15 passed**): Extended the existing remote-bridge suite to verify fail-closed
   denial when `isAllowed()` returns `false` or throws, in-flight result suppression on
   mid-call revocation, suppression of pushed `state`/`changed`/`draft` events while
   sibling subscribers continue receiving them, resumption on re-allow, and
   aborted-signal precedence.
2. **Integration suite in [`w11-personal-host-coexistence.test.ts`](../../examples/desktop-bot-app/src/host/connect/w11-personal-host-coexistence.test.ts)**
   (5 cases) runs on a real composed Personal Host (`composeHost` + `@byok-sdk/server` +
   `Daemon` + K8 `BotCollaboration` + on-disk SQLite + `RemoteBridgeHost` +
   `InboundMcpService` + `CliConnectorService`) with an **in-process simulated**
   `ProductAccountAdapter`, `DesktopResultRuntime`, and fake `lark-cli`:
   - **Case 1 (Shared `starter.ts` `renewals` declaration, selectable MCP mounting & Web RPC boundary)**:
     Validates `inspectOperation` on the real [`starter.ts`](../../examples/desktop-bot-app/extensions/starter.ts#L6-L7)
     `renewals` declaration across `person` / `bot` / `routine` grants (`missing-runtime`,
     `binding-mismatch`); mounts the `example-renewals` selectable stdio MCP toolset via
     `starterExtension.createExtensions(...)`; executes connected Web relay RPCs (`status`,
     `board.view`, `usage.view`, `thread.send` invoking `renewals_due`); and enforces
     `remote_method_forbidden` + `setupHint` on privileged desktop methods (`connect.accountUnpair`,
     `bot.setConnector`, `feishu.save`, `settings.toolsets`, `permissions.setToolDecision`).
   - **Case 2 (Network loss, local continuity & reconnect idempotency)**: Transitions
     `relayState` to `'offline'` and aborts an in-flight Web `usage.view` request while
     local Personal Host executes a turn, creates a report (`render_widget` +
     `compose_report`), and records turn usage; on reconnect (`relayState: 'connected'`),
     Web reads back authoritative `board.view`, `thread.report`, and `usage.view`, replays
     `thread.send` with the same `actionId` idempotently (`0` duplicate starts), and fails
     closed on conflicting arguments for the same `actionId`.
   - **Case 3 (Unpair, `reauth_required`, event suppression, inbound MCP revocation & local continuity)**:
     Triggers `connect.accountUnpair` ([ADR-0065 D2a](../adr/ADR-0065-desktop-bridge-domains-connect-usage-permissions.md))
     and `reauth_required` (`token_revoked`), verifying `adapterHost` fails closed with `0`
     calls reaching `ConversationService.view`/`send` or `HostStore.recordInput` and `0`
     leaked `state`/`changed`/`draft` push events while an unscoped sibling subscriber on
     `host.remoteBridge` observes all three event kinds during ongoing local Personal Host
     tasks; verifies reconnect readback and resumed `changed` push delivery (`thread.markViewed`);
     and verifies `connect.mcpCreateKey` + `connect.mcpRevokeKey` denies revoked bearer
     tokens (`401`, audited in `connect.mcpCallLog`) while local tasks continue unaffected.
   - **Case 4 (Single-execution Web/Desktop approvals & Web cancellation)**: Covers
     sequential duplicates, concurrent same-decision races, and concurrent conflicting
     Web-vs-Desktop races for both `activity.approve` / `activity.reject` and
     `thread.decideCard` (`create_bot` cards), plus Web `thread.cancel` settling an active
     Turn as `cancelled` identically on Web and Desktop with `0` re-dispatch.
   - **Case 5 (Lost save receipt & real on-disk SQLite Host restart recovery)**: Skipped on
     `win32` (`it.skipIf(process.platform === 'win32')` due to the POSIX executable fake
     `lark-cli` shim); across three `composeHost` restarts against real on-disk
     `store.sqlite`, proves committed `cli_artifact_saves` receipts survive restart and
     update `doc-1` in place (`+update`), proves a simulated crash before
     `putCliArtifactSave` SQLite commit leaves remote `doc-2` unrecorded locally while
     restart recovers all Bots, history, reports, and `actionId` idempotency with `0`
     duplicate Turns or re-dispatch, and proves Account B (`ou_acct_b`, even with a
     pre-existing same-title doc) never claims Account A's lost or committed receipt.

## Verified Checks vs External Live-Environment Limits

### Local Verification on `feat/s5-dual-host-validation` (Darwin arm64)

- `bun run build`: exit `0`
- `bun run --cwd examples/desktop-bot-app typecheck`: exit `0`
- `node scripts/api-surface/check-api-surface.mjs`: exit `0`
- `bun run check:version-authority`: exit `0` (`0.53.0`)
- `node scripts/ci/check-bridge-version.mjs`: exit `0` (`[bridge-version] ok`)
- `node --test scripts/ci/select-impact.test.mjs scripts/ci/permanent-skips.test.mjs`: exit `0` (**76/76 passed**)
- `node --test scripts/docs/*.test.mjs`: exit `0` (**15/15 passed**)
- `git diff --check`: exit `0`
- `node scripts/ci/check-tmpdir-leaks.mjs snapshot` + `verify`: exit `0` (**0 leaked `byok-*` entries**)
- `examples/desktop-bot-app` targeted tests:
  - `src/host/connect/remote-bridge.test.ts`: **15/15 passed**
  - `src/host/connect/mobile-remote.test.ts`: **9/9 passed**
  - `src/host/connect/w11-personal-host-coexistence.test.ts`: Cases 1, 2, 4, 5 passed
    locally, and Case 3's unpair, `reauth_required`, `state`/`changed`/`draft` push
    suppression, and reconnect recovery passed locally. Case 3's inbound MCP HTTP probe
    (and untouched `src/host/host.test.ts` inbound MCP HTTP test) hit local macOS
    `/usr/sbin/lsof` latency (`2.0–26.5s` exceeding the `1_500ms` timeout in
    `packages/server/src/loopback.ts#L94`, returning HTTP `403`); full cross-platform
    execution of all 4 suites (`w11-personal-host-coexistence.test.ts`,
    `remote-bridge.test.ts`, `mobile-remote.test.ts`, `host.test.ts`) is verified by
    GitHub Actions CI on the PR before merge.

### Explicitly Not Covered (External / Live Dependencies)

| Area | What ran here (in-process / simulated) | What remains external |
| --- | --- | --- |
| AiphaBee Web/Cloud relay | In-process simulated `ProductAccountAdapter` calling `scopeRemoteBridgeHost` | Real AiphaBee `0.53` desktop build + live `remote-bridge-v1` E2EE relay + AiphaBee Web/Cloud backend (still blocked on S2 [`#3165`](https://github.com/aimpact-inc/byok-sdk/issues/3165) / [S2 cutover evidence](./2026-12-13-3165-aiphabee-cutover.md)) |
| Connectors & OS custody | Fake `lark-cli` (POSIX), `InMemoryDeviceCredentialBackend`, `DesktopResultRuntime` | Live Feishu/DingTalk SaaS APIs, real OS keychain/credential stores, NSH native UI, and signed installers |

## Rollback

1. Revert the PR commit on `main` (restoring `examples/desktop-bot-app/src/host/compose.ts`,
   `examples/desktop-bot-app/src/host/connect/remote-bridge.ts`,
   `examples/desktop-bot-app/src/host/connect/remote-bridge.test.ts`, and `docs/spec.md`,
   and removing `examples/desktop-bot-app/src/host/connect/w11-personal-host-coexistence.test.ts`,
   `docs/changelog.d/3167-remote-bridge-gate.fixed.md`, and this evidence document).
2. Because `HostStore` stayed at `SCHEMA_VERSION = 18`, `BRIDGE_VERSION` stayed at `32`,
   and `packages/**` had zero changes, rollback requires no SQLite migration, no wire
   downgrade, and no published package bump.
