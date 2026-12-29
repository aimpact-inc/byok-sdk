# Desktop Bot app (private example)

A desktop reference app that SaaS teams fork: a native NSH Mixed shell
(`longbridge/nsh`, ADR-052) that supervises a BYOK Host child process. It is
private and never published. Design: #1499 and #2457.

## Run

```sh
bun install
bun run build
bun run --filter @byok-sdk/example-desktop-bot-app dev
```

`dev` bundles the Host (`build:host`, `dist/host/host.cjs`) and runs the NSH app
through `scripts/nsh.mjs`, which installs the pinned NSH CLI (`scripts/nsh-pin.json`)
and runs it in `nsh-app/`. `node scripts/nsh.mjs test` runs the headless UI tests,
and `bun run --filter @byok-sdk/example-desktop-bot-app package` builds the
platform packages (`scripts/package/nsh-package.mjs`).

## Processes

| Part | Code | Loads |
| --- | --- | --- |
| UI | `nsh-app/` (TSX under NSH's QuickJS runtime) | no SDK code; runs under `Policy::harden` with the capabilities in `nsh-app/capabilities.expected.json` |
| Adapter | `nsh-app/ext/byok-nsh-adapter/` | the Rust `#[module]` the UI calls as `ByokShell`; wires `byok-shell` into NSH |
| Shell | `native/byok-shell/` | UI-agnostic Rust: bridge client, Host supervision, custody, recovery, maintenance lock, keep-awake |
| Host child | `src/host/` | the SDK; runs under the `node` on `PATH` in dev and as a SEA in a package |

## Bridge

`src/bridge/protocol.ts` declares the bridge and `src/bridge/bridge-contract.json` is
generated from it (`scripts/generate-bridge-contract.mjs`); `byok-shell` reads that
contract. The shell talks to the Host over the child's stdin and stdout, one JSON
message per line; the Host writes diagnostics to stderr only.

- `hello` is the first call. Shell and Host ship in one app version, so `BRIDGE_VERSION`
  must match exactly: the Host replies `bridge_version_mismatch` and exits 1, and the
  shell kills a Host that answers with another version. There is no negotiation.
  In this repository the version moves at most once per release: the first bridge
  change after a release sets `BRIDGE_VERSION` and the shell's
  `EXPECTED_BRIDGE_VERSION` to that release's version plus one, and later changes
  keep it (`scripts/ci/check-bridge-version.mjs`). Test hosts echo the shell's
  `hello` version instead of naming a number.
- The shell forwards a UI call to the Host only for the contract's `rendererMethods`.
  `hello` and `shutdown` are the shell's alone. Methods in `mainMethods` (login item,
  pickers, `keys.*`, `shell.*`) are answered by the shell and never reach the Host.
  Params are validated once, by the handler that answers the method.
- A refusal reaches the UI with its code: `nsh-app/src/bridge.ts` turns it into a
  `BridgeCallError` (`src/bridge/error.ts`). Any other error is `method_failed`. UI code
  branches on `code`, never on the message.
- The Host pushes `{ "event": "state" }` lines (no id) after every change: `starting`,
  `running` with its active work count, or `stopped` with a reason. It pushes the same
  state again when a domain's views changed (`HostContext.changed`), so each domain's
  view is read again after the hint.
- The shell turns those pushes, and its own `restarting`/`failed` view, into a bare
  hint for the UI (`ByokShell.onStateHint`), at most one per 50 ms burst. The hint
  carries nothing: the UI reads its views again. While the shell restarts the Host, a
  read rejects with `host_exited`.
- Domains add methods without editing the bridge. A domain declares its methods
  (`<domain>.<verb>`) and its allowlists in `src/bridge/domains/<domain>.ts`, and its Host
  handlers in `src/host/<domain>/domain.ts`. `protocol.ts` composes the method types and
  the allowlists, and `src/host/domains.ts` composes the handlers. Handlers validate their
  own params and refuse them with `invalid_params`; that error, or a failing handler
  (`method_failed`), answers only the one call. Domain methods exist only while the Host
  runs; before that, and once shutdown begins, they are `unknown_method`.
- On quit, the shell sends `shutdown`. A Host still running 10 s later is killed.

## Host

`src/host/supervise.ts` is the Host entry. It calls `runSdkReservedHelperCommand()`
first, so the SDK can re-enter the same executable for its helpers, then serves the
bridge and composes the Host after the shell's hello (`src/host/compose.ts`):

- Before any store opens, `src/host/precheck.ts` runs `inspectDaemonStores`,
  `inspectSqliteStore`, `inspectProviderProfileStore`, `inspectHostStore` and
  `inspectLedger`. A verdict other than `accepted` or `absent` stops the Host
  with the store and its reason. Nothing is repaired automatically.
- The embedded server runs on SQLite (`<hostStorageRoot>/host/server.sqlite`) behind
  `listenLoopback`; its port is claimed once in `<hostStorageRoot>/host/loopback-port`.
- The daemon comes from `createDaemonWithAdapters` with `createRuntimeAdapters`. Each
  runtime takes `runtimes.<id>.runtimeEnvironment` from the login shell, because a
  desktop app starts without it; Pi gets no `PI_PACKAGE_DIR`.
- The SDK hosting values (helper re-entry, Pi package, native and Agent memory helper
  assets) come from `resolveSdkHosting` on the directory of the Host executable, where
  `scripts/package/bundle-host.mjs` writes the SDK assets in dev and in a package. A
  missing asset stops the Host with the missing paths.
- Pairing is `daemon.pairEmbedded(server)` before every start: a fresh store pairs
  against an empty server, a paired store whose device the server lists goes on, and any
  other state stops the Host with the refusal reason, as does a halt at start.
- Wakes and Agent messages the server delivers before the conversation opens wait for
  it; one still waiting when the Host closes is refused and retried on the next run.
- The model catalog is one entry per runtime adapter the Host composed whose descriptor
  takes a `device-default` selection (id = adapter id, in `brand.config.ts` `models` order,
  unlisted ones last), then one Pi entry `pi:<profile_ref>` per keys profile that has
  `pi_model`, pinned to that profile (`catalogEntryFor`, lane
  `byok-profile`). The enabled profile is not read as a default. The catalog is built from
  the keys store at Host start and rebuilt after each custody receipt and provider-list
  Reload. Reconciliation reads persisted profiles without repeating a key write; while
  no Host is running, a key change returns its receipt, Reload only lists them, and the
  next start loads the catalog. Both
  custody and the following Host refresh have 30-second deadlines. A custody timeout
  ends only the shell's wait: the custody child keeps running and holds the
  configuration lock until its OS credential write has settled (`security` on macOS and
  `secret-tool` on Linux run as its child processes; Windows writes in process), so a
  late write cannot land after a newer change commits. Until then another key change is
  refused as busy, with a hint to answer a pending system unlock prompt or restart the
  computer. Quitting the app does not kill it. A provider list takes no lock and
  writes nothing, so a list that times out is killed and reports that nothing changed. A custody timeout may have saved the change; `catalog_refresh_timeout` after a receipt confirms the
  save but leaves Host application unconfirmed. Reload rebuilds the catalog from
  whatever was committed. A timeout during the key write itself can leave the provider
  marked as an unfinished key change, which stays unusable until its key is entered
  again. Residual risk: if something outside the app kills only the custody child while
  its `security` or `secret-tool` process keeps running, the lock is released early and
  that process's write can still land after a newer change.

A stopped Host keeps answering `status` with its reason and is not restarted. It still
answers `settings.exportDiagnostics`, with the daemon config it would have run with.
The window reads the shell's view of the Host (`shell.state`): starting, running,
restarting with its reason, stopped or failed. While the Host is stopped, the window
offers the recovery actions that `native/byok-shell/src/recovery.rs` runs (#1499 D3, D4):
- diagnostics export;
- restoring the complete update snapshot of this version (only while the Host is stopped);
- start fresh, after a store precheck or embedded pairing refusal. Start fresh moves the SDK store,
  the Host stores with their snapshots, and the Agent homes aside. It then clears the
  old device enrollment through the Host executable (`src/host/recovery.ts`). After
  `store_not_bound`, the action explicitly clears the other store's OS enrollment
  so the next launch can pair. A refused clear moves everything back.

The shell runs one action at a time. Each action stops the Host first and relaunches the app
afterwards, after a failure too. Nothing deletes a store. A Host
that exits unasked is restarted with backoff (1 s, doubling to 30 s; back to 1 s after
a minute of running). While the Host reports active work, the shell keeps the computer
awake (`native/byok-shell/src/power.rs`).

The app stays in the tray when its last window closes; the tray menu shows the window,
the Host's active tasks or why it is not running, and quits (which stops the Host). The
login item is the OS's own setting: the shell answers `settings.loginItem` and
`settings.setLoginItem` from it, and Linux has none (`supported: false`). The tray icons in `nsh-app/assets/tray/` are drawn for
this app; macOS uses the `Template` images.

The Settings page (`nsh-app/src/features/`) shows the device, runtimes, clock skew
and the SDK doctor as the Host projects them, and runs the doctor on open and on
Refresh only. It edits which AI tidies the memory of the Bots (each Bot's own
settings say whether and when), the login item, and exports the diagnostics bundle to a file the Host names.

## Security baseline

- The UI runs under `Policy::harden` with exactly the capabilities in
  `nsh-app/capabilities.expected.json`: no `process`, `fs` or `network`.
  `node scripts/nsh.mjs verify-capabilities` checks the built app against that file, and
  `verify-bundle` checks that the UI bundle imports no Node builtin or SDK package.
- A link opens in the system browser only through `openUrl` with an https origin from
  `brand.config.ts` `externalOrigins`.
- The Host child gets the app's environment without the variables that would redirect
  its runtime (`native/byok-shell/src/env.rs`).

## White label

`brand.config.ts` is the Host + UI white-label entry (product name and id, external link origins, base instruction, role presets, first-run seeding and model catalog). UI-only brand files live under the fork-owned `nsh-app/brand/` directory (`ui.ts` for bundled fonts, optional sidebar mark and optional Bot avatars, `assets/` for brand font and image files, and `locales/` for brand string overlays).
[FORKING.md](FORKING.md) covers a downstream fork: what to copy, what to rebrand, the
roster and history authority seam, SDK upgrades and the update feed.
