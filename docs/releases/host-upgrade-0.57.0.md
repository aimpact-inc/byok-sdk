# Host upgrade to 0.57.0

This checklist covers the upgrade from 0.56.0 to 0.57.0 (nine breaking entries
and seven additive entries in `packages/client/upgrade-manifest.json`). Hosts on
an earlier release first follow the [0.56.0 checklist](host-upgrade-0.56.0.md)
and its predecessors.

**Wire v9 and core SDK local and Postgres store schemas carry forward unchanged
from 0.56.0.** Wire v9 (562 envelope and 46 HTTP vectors), server SQLite, daemon
journal (requiring `journal_envelope_task` from `0.43.0+`), keys profile store,
K8 ledger format 11, hosted collaboration store version 10, switch export
version 6, and Postgres migrations require no schema reset.

**Desktop forks including AiphaBee.** Rebuild and ship the JavaScript Host and
native Rust shell (`byok-shell`) together at **Bridge 35** (`#3290`, `#3291`,
`mcp-toolsets.json` v1 removal, next-message suggestion). Desktop `HostStore`
moves to **Schema 20** (`#3361`) with no automatic `19 -> 20` converter: back up
your 0.56.0 store before using **Start fresh**, which also clears the SDK store's device
enrollment and the phone pairings, so the device and phones pair again. Packaging the Host SEA now needs an
official Node >= 25.5 (`SEA_NODE`, `#3301`).

## OpenCode runtime

OpenCode now uses the published `@botiverse/oar` package. Remove `spawnFn` and
`nativeAssetRoot` from direct `OpenCodeAdapter` construction. Use `resolveBin`
or the runtime's `executable` setting to choose the CLI. OAR owns the process
tree. A custom spawn hook cannot intercept it. Other adapters retain their
existing native asset settings. OpenCode on Windows accepts a native executable
or a recognized global npm launcher; the launcher needs Node on the runtime PATH.

## Runtime processes in a packaged Host

OpenCode, Grok and Antigravity sessions, their model and usage reads and the
Claude model list use the published OAR package. The SDK starts its relays and
its model reader as processes of their own:

- **A Node SEA or a Bun standalone executable** runs them in its own executable
  and needs no other file and no `node` beside it. Build it with
  `byokSdkPackaging` and call `runSdkReservedHelperCommand()` first in the
  entry, before the Host reads its arguments or its environment. Without
  that call each read would start the Host again. Hosts that already follow the
  Pi packaging rules change nothing.
- **A bundle that Node runs** starts them from the installed
  `@byok-sdk/client`. Keep that package and its dependencies beside the bundle.

## Private file device credential custody

`@byok-sdk/client` supports explicit `0600` private JSON file custody for headless deployments via `deviceCredentials.filePath`:

- Mutually exclusive with `deviceCredentials.macosKeychainPath`; must be an absolute single-line path with no NUL byte, and must not reside inside `<hostStorageRoot>/agents/` or `storage.scratchRoot`.
- Covers device enrollment, staged pairing attempts, and E2EE device member entries in one `{ "version": 1, "entries": { "<service>/<account>": "<encoded>" } }` file, serialized per resolved path.
- Checks parent directory is not a symlink, refuses symlinks, non-regular files, wrong owner uid, group/other POSIX permission bits, and malformed JSON (without echoing file contents or secrets), hardens the parent directory to `0700`, and writes atomically with `0600` and `fsync`.
- Wired consistently through `createDaemonWithAdapters`, `readDeviceEnrollmentStatus`, `readDeviceEnrollmentIdentity`, `createStoredDeviceProofSigner`, `inspectDeviceEnrollmentClear`, and `clearDeviceEnrollment`.
- Selecting an OS keyring (default or `macosKeychainPath`) remains fail-closed with no silent file fallback when the keyring fails or locks.

`@byok-sdk/bot-collaboration/personal-host` adds `PersonalHostPaths.deviceCredentials` (`<storageRoot>/host/device-credentials.json`). On Linux, `openPersonalHost` configures `deviceCredentials: { filePath: paths.deviceCredentials }` by default when neither `options.deviceCredentials` nor `options.daemon?.deviceCredentials` is supplied.

No Host action is required for existing OS keyring deployments.

## Personal Host subpath export

`@byok-sdk/bot-collaboration` publishes `@byok-sdk/bot-collaboration/personal-host` for headless Personal Host composition:

- `openPersonalHost`, `PersonalHost`, `PersonalHostOptions`, `PersonalHostBotContext`, `PersonalHostPaths`, `PersonalHostPairingError`, `personalHostPaths`, `personalHostLedgerTenant`
- `filePortStore(file, damaged?)` with atomic temp-file + `sync` + hard-link + directory-sync publishing and an optional custom error factory (`PersonalHostOptions.portFileError`)
- `daemonRuntimeAccess` and `lateServerConsumers`

No Host action is required. Existing `@byok-sdk/bot-collaboration` entries are unchanged. Hosts that previously duplicated `filePortStore`, `daemonRuntimeAccess`, `lateServerConsumers`, or the `product:<productId>` K8 ledger tenant helper can import them directly from `@byok-sdk/bot-collaboration/personal-host`.

## Host turn compaction and retention

`@byok-sdk/bot-collaboration` adds additive lifecycle helpers for keeping `HostLedger` bounded without changing `K8_FORMAT = 11`:

- `BotCollaboration#compact({ now?, tombstoneRetentionMs? })`: atomically compacts settled, reported, projection-flushed Turn intents (including derived `:fresh` and `:account-N` keys), closed `BOT_DREAM` occurrence intents, and settled hook-only `BOT_DREAM` / `BOT_ROUTINE` occurrences. Skips write transactions when no targets are eligible and never touches caller `hostIntents`.
- `BotCollaboration#retainSettled({ now?, retentionMs? })`: retains live roots outside the ContextPack window whose Turns are settled and have no pending `bot-turn:<id>` projection in `ledger.outbox`. Skips write transactions when no roots are eligible.
- `PersonalHostOptions.deliverProjection`: optional sink. When provided and `bot(...).onOutbox` is omitted, a default `onOutbox` flushes each durable projection through `deliverProjection` before running `retainSettled()` and `compact()`. When neither is provided, `onOutbox` stays unset so durable projections remain pending in `outbox` and Turns are not compacted before delivery. Caller-supplied `onOutbox` handlers are preserved untouched.

No Host action is required. Existing callers that supply their own `onOutbox` keep their current behavior and may call `bot.retainSettled()` and `bot.compact()` after flushing projections. The desktop example's `Conversation#settle()` calls `compact()` in this release; see [Desktop HostStore Schema 20](#desktop-hoststore-schema-20-and-post-settlement-k4-compaction-3361).

## Desktop HostStore Schema 20 and post-settlement K4 compaction (#3361)

Desktop `HostStore` moves to schema **20** with no automatic `19 -> 20` converter:

- `turns` adds `task_id` (non-empty when set), `terminal_at`, `terminal_reason`, `decline_reason`, `todo_done`, and `todo_total` (paired non-negative integers with `todo_done <= todo_total`), plus index `turns_task (task_id)`.
- `assertSchema20Structure` verifies all 14 `turns` columns and both `routine_grants_routine` and `turns_task` indexes. Stores at schema `<= 19` (including schema 19) are refused unchanged with `new-path-repair` and require an explicit **Start fresh** (ADR-0057 D11); take a snapshot with the previous app first, and keep it for rollback. Heterogeneous schema-20 stores and future schemas (`>= 21`, including uncheckpointed WAL) are refused unchanged.
- `Conversation#deliver()` persists Turn execution/terminal facts alongside `bot-turn:` projections, and post-settlement views (`ConversationService` `#terminal` and `#progressByTurn`, `k8/domain.ts` `taskIdForTurn`, `Conversation#taskOwners` and `topicOfTask`, and `ThreadIndex` declined `blocked` reason) read stored facts so compacted K4 intents stay decoupled.
- `Conversation#settle()` calls `bot.compact({ now, tombstoneRetentionMs: RETENTION_MS })` after `flushProjections()`, `settleThreadCleanups()`, and root retention, ignoring abort, close, and `SwitchExportedError`.

Fork test note (AiphaBee): `examples/desktop-bot-app/src/host/widgets/widgets.test.ts` updates only lines 306 and 628 from `conversation.bot.core.intent(first.turnId)?.conclusion` to `conversation.bot.snapshot().turns[first.turnId]?.conclusion`, because settled Turns are now compacted out of K4 `intents`. The other five AiphaBee paths (`connect/domain.ts`, `connect/view-types.ts`, `tools/catalog-skills.ts`, `tools/catalog.ts`, `connect/remote-bridge.test.ts`) are untouched and unaffected.

**Host steps:** Take a snapshot with the 0.56.0 app and keep that app and its stores for rollback. Then confirm **Start fresh**: it moves the SDK store, the Host stores and the Agent homes aside, clears the moved SDK store's device enrollment so the device pairs again, and deletes the remote-control keys so paired phones pair again.

## Desktop Host SEA packaging (#3301)

`examples/desktop-bot-app` builds the Host SEA with `node --build-sea` instead of `postject` (`scripts/package/bundle-host.mjs`).

- The Node that makes the SEA must be an official Node release **>= 25.5**: `SEA_NODE`, or the Node that runs the script. That Node runs inside the packaged Host. CI uses Node 26.
- A packaging lane on Node 24 fails before it writes a Host.
- **Host steps:** Install an official Node >= 25.5 for packaging, or set `SEA_NODE` to one, and remove `postject` from a fork's `devDependencies`. The SDK packages keep `engines.node` `>=24.22.3`.

## Split @byok-sdk/bot-collaboration/testing/host from ./testing

`@byok-sdk/bot-collaboration/testing` now exports only pure conformance vectors and K4 fixtures (`policy`, `template`), matching the Worker-loadable `@byok-sdk/bot-collaboration/host-kit` closure (`724 KB` normalized bytes, no `@byok-sdk/client`, `@hono/node-server`, or Node process/filesystem builtins).

The local L test Host helpers have moved to the new `@byok-sdk/bot-collaboration/testing/host` subpath with no compatibility re-export on `./testing`:

- `openLTestHost`
- `ResultStubAdapter`
- `ResultStubSession`
- `type LTestHost`

Update local-Host test imports to:

```ts
import { openLTestHost, ResultStubAdapter, type LTestHost, type ResultStubSession } from '@byok-sdk/bot-collaboration/testing/host';
```

Keep vector and fixture imports (`commitVectors`, `seedCollaboration`, `SYNC_OPTIONS`, `policy`, `template`, etc.) on `@byok-sdk/bot-collaboration/testing`.

## Per-runtime client adapter subpaths

`@byok-sdk/client` adds 8 per-runtime subpath exports so Hosts embedding a subset of coding-agent runtimes can import only the adapters they use instead of the full `@byok-sdk/client/adapters` barrel:

- `@byok-sdk/client/adapters/claude` (`ClaudeAdapter`)
- `@byok-sdk/client/adapters/codex` (`CodexAdapter`)
- `@byok-sdk/client/adapters/pi` (`PiAdapter`)
- `@byok-sdk/client/adapters/agy` (`AgyAdapter`)
- `@byok-sdk/client/adapters/opencode` (`OpenCodeAdapter`)
- `@byok-sdk/client/adapters/dsh` (`DshAdapter`)
- `@byok-sdk/client/adapters/grok` (`GrokAdapter`)
- `@byok-sdk/client/adapters/cursor` (`CursorAdapter`)

No Host action is required; `@byok-sdk/client/adapters` and `@byok-sdk/client` remain unchanged. Hosts that want smaller single-adapter bundle closures can switch imports to the matching `@byok-sdk/client/adapters/<runtime>` subpath.

## Desktop Bridge 35

`examples/desktop-bot-app` moves `BRIDGE_VERSION` / `EXPECTED_BRIDGE_VERSION` from **34** to **35** (`bridge-contract.json`, `src/bridge/protocol.ts`, `native/byok-shell/src/contract.rs`; `#3290`, `#3291`). Rebuild and ship the JavaScript Host and the native Rust shell (`byok-shell`) together so the bridge contract matches.

- **Added methods & push event:** `thread.prepare` (desktop only), `product.call` (Web relay only for methods declared `remote: true`, never phones) and the `thread.prepared` push event, which the shell forwards like the connector auth events ([ADR-0091](../../adr/ADR-0091-fork-pages-and-prepared-conversations.md)).
- **Added method:** `settings.setNextPrompt { enabled }` (the next-message switch); `settings.get` and the settings methods' results gain `nextPrompt: { enabled }`, and a reply item may carry `suggestion`. `settings.json` without `nextPrompt` reads as on, so no file needs a step. A fork's own `ExecutionTemplate` instruction is unaffected; the Host adds `NEXT_PROMPT_GUIDANCE` to its catalog while the switch is on.
- **Forks:** no step unless you use the new slots. A fork that patched the sidebar or `Route` for its own page can move it to `brand/ui.ts` `pages` and its data reads to `extensions/host.ts` `productMethods`; `Route` gains `{ mode: "page"; page }`, so an exhaustive `switch` over `route().mode` in fork code needs that case.

## Require journal_envelope_task on daemon journals

The pre-0.43.0 compatibility exception (`OPTIONAL_JOURNAL_OBJECT`) in `@byok-sdk/client` `SqliteLocalTaskJournal` is removed.

- `SqliteLocalTaskJournal` now requires `index journal_envelope_task` on every existing `daemon.db` and no longer creates it on first open of an older journal.
- A daemon store written before `0.43.0` is refused before any write with `JournalUnavailableError`, leaving its files unchanged. Stores written by `0.43.0` or later already contain `journal_envelope_task` and open unchanged.
- **Host steps:** Daemon stores written before `0.43.0` must **Start fresh** — preserve or export any needed evidence, move the old daemon store directory aside, and pair or enroll on a fresh store.

## Desktop MCP toolsets v1 removal and Bridge 35

`examples/desktop-bot-app` removes the `host/mcp-toolsets.json` `schemaVersion < 2` retirement path (`mcp-toolsets.v1-retired.json`) and removes `ToolsetRegistryView.notice` (`'custom_tools_readd'`) from the settings bridge contract, moving `BRIDGE_VERSION` / `EXPECTED_BRIDGE_VERSION` from **34** to **35** (`src/bridge/protocol.ts`, `src/bridge/bridge-contract.json`, `native/byok-shell/src/contract.rs`).

- An earlier-version `host/mcp-toolsets.json` is left untouched on disk and stops Host startup with `McpToolsetsDamagedError` (`HostStoppedError`), matching other malformed files.
- **Host steps:** Rebuild and ship the JavaScript Host and native Rust shell (`byok-shell`) together at Bridge 35, and remove any renderer or fork handling of `ToolsetRegistryView.notice`. If an installation still has a `schemaVersion: 1` `host/mcp-toolsets.json`, confirm **Start fresh** or remove/replace that file before starting.

## Logical model helium and DeepSeek Flash high

`@byok-sdk/protocol` replaces the built-in `hydrogen` logical model profile in `LOGICAL_MODEL_IDS` and `MODEL_PROFILES` with `helium` (`agy` route `gemini-helium` at `xhigh` effort and `pi` route `google-ai-ultra/gemini-helium` at `xhigh` effort, `tier: 'fast'`, `quotaAccount: 'agy_gemini'`, capabilities `coding`, `vision`, `long_context`, `reasoning`, `tool_reliability`), and updates `deepseek-v4.1-flash` (`pi` route `magpie/group/deepseek-v4.1-flash`) to default `high` effort with `long_context` and `reasoning` capabilities.

- **Host steps:** Replace any Host template `logicalModelId: 'hydrogen'` reference with `'helium'`, and update any persisted provider overlay or thread configuration keying `'agy:hydrogen'` to `'agy:helium'`. Hosts deriving `<runtime>:<logicalModelId>` templates from `MODEL_PROFILES` now emit `agy:helium` automatically.

## Remove legacy Agent-home lease marker

The compatibility path for Agent-home lease markers and temp files written by SDK releases that recorded no `writer` is removed.

- `@byok-sdk/client` removes `'legacy-marker'` from `AgentHomeLeaseBlock` (via `AgentHomeLeaseWriterBlock`) and removes `LEGACY_LEASE_TEMP` handling for `agent-home.lease.<pid>-<seq>.tmp` files.
- A lease marker without a `writer` field is now rejected as corrupt (`AgentHomeLeaseCorruptError`), and `releaseAgentHomeLeases` / `doctor` no longer classify or automatically remove it as reclaimable.
- **Host steps:** Remove any branch handling `'legacy-marker'` on `AgentHomeLeaseBlock` (`AgentHomeLeaseHeldError.blockedBy` or `DeviceOperatorError.blockedBy`). If an Agent home still holds a pre-writer-record `agent-home.lease` file, confirm no process uses that home and delete the marker file (or remove it by name with `releaseAgentHomeLeases`).

## Claude native artifacts

`DaemonOfferOptions.nativeArtifacts` is optional, and a Host that does not set it sees no change. To use it, return `{ admit, published }` (`NativeArtifactHost`) from `resolveOfferOptions`:

- `admit({ html, url? })` runs before Claude publishes a page. Return a text to refuse it; Claude reads that text.
- `published({ html, url, title? })` receives the admitted HTML after the publish. Save it there.

It applies to Claude Code with a `subscription` selection on a task that may write files. Published pages are stored in the signed-in user's claude.ai account, so tell your users before you turn it on.
