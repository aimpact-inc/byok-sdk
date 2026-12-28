## Stage E package topology

Stage E (#3526) replaces the 7 legacy split packages (`@byok-sdk/core`, `@byok-sdk/protocol`, `@byok-sdk/keys`, `@byok-sdk/client`, `@byok-sdk/cloud`, `@byok-sdk/cloud-dataplane`, `@byok-sdk/server`) with 9 packages aligned 1:1 with the `byok-rust` crate graph, alongside the 3 retained product packages (`@byok-sdk/bot-collaboration`, `@byok-sdk/market-data`, `@byok-sdk/watch-worker`):

| Legacy package | Stage E package(s) |
| --- | --- |
| `@byok-sdk/core` | `@byok-sdk/kernel` (leaf contracts/rules), `@byok-sdk/store` (ports/in-memory/SQLite), `@byok-sdk/wire` (crypto/sealed-payload/direct-channel) |
| `@byok-sdk/protocol` | `@byok-sdk/wire` (and `./constants`, `./crypto`, `./sealed-payload`, `./direct-channel`, `./agent-memory`) |
| `@byok-sdk/keys` | `@byok-sdk/runtime` (`./provider-profile` neutral entry), `@byok-sdk/device` (SQLite profile store & credential custody), `@byok-sdk/cli` (`byok-pi-provider-launcher` bin) |
| `@byok-sdk/client` | `@byok-sdk/platform` (OS/service/koffi/helper), `@byok-sdk/runtime` (adapter contracts), `@byok-sdk/worker` (concrete runtime adapters & Pi pin), `@byok-sdk/device` (daemon/Agent home/MCP/control), `@byok-sdk/cli` (`byok-agent` & helper bins, `./packaging`) |
| `@byok-sdk/cloud` | `@byok-sdk/host` (Worker-safe coordination kernel root + `./experimental/saas-host`) |
| `@byok-sdk/cloud-dataplane` | `@byok-sdk/store/postgres` (Worker/Node Postgres & R2 stores) and `@byok-sdk/store/postgres/migrate` (Node migrations) |
| `@byok-sdk/server` | `@byok-sdk/host/node` (embedded Node server & `HostLedger`), `@byok-sdk/host` (portable execution-core model), `@byok-sdk/store/sqlite` (SQLite stores) |

Host migration steps:

1. Update `package.json` dependencies from the dissolved package names to the target Stage E packages above.
2. Move Node-only host and bot-collaboration composition imports (`createByokServer`, `HostLedger`, `BotCollaboration`, `connectPersonalHostBot`) to `@byok-sdk/host/node` and `@byok-sdk/bot-collaboration/node`; keep Worker consumers on the neutral roots (`@byok-sdk/kernel`, `@byok-sdk/wire`, `@byok-sdk/runtime/provider-profile`, `@byok-sdk/store`, `@byok-sdk/store/postgres`, `@byok-sdk/host`, `@byok-sdk/bot-collaboration`).
3. Install `@byok-sdk/cli` for operator commands (`byok-agent`, `byok-pi-*`, `byok-agent-*-mcp`). A Host that embeds `@byok-sdk/device` with `createDaemonWithAdapters` needs it too, because the daemon and the Pi adapter start its helper scripts; a single-file product sets `sdkHelperHost` instead. `@byok-sdk/cli` installs and runs without `@byok-sdk/bot-collaboration`.
4. Update any direct imports of Stage E aligned Rust-named symbols in `@byok-sdk/kernel` and `@byok-sdk/bot-collaboration` (`Kind`, `ACTIVE_THREADS_MAX`, `Deed`, `Row`, `Standing`, etc.).

### Behavior to check in a Host

- **Input preparation with your own adapter list.** `createDaemonWithAdapters` takes the input compiler from the `PiAdapter` in the list. A list with no `PiAdapter`, or with a wrapper object around it, cannot prepare input. With `inputPreparation` configured, `daemon.start()` then fails with a clear error. Pass `inputPreparationCompiler` in that case. Older versions used the Pi compiler for every list.
- **Bot model profiles.** The SDK ships no model catalog. A `BotExecutionTemplate` with only `logicalModelId` is now unclassified, so it gets no new work by itself. Set `modelProfile` on the template.
- **Dead-letter replay.** `PostgresCloudCleanup` needs `rebindEnvelopeSeq` from `@byok-sdk/host` to run `replayDeadLetter`. Without it the call throws `cleanup_invalid_input`.

### Worker declaration boundary

Stage E preview consumers should call `checkExistingDurableReplica(file, probe)` on a disposable replica copy. It opens and closes the existing replica inside Worker. It rejects invalid replicas without creating a database. The preview exports `openLocalDurableStorage`, `openExistingLocalDurableStorage` and `closeLocalDurableStorage` are now internal. The persisted format is unchanged.

The test-only symbols `PREPARED_HOST_ASSISTANT_PROVENANCE`, `PreparedRequestError`, `PreparedSessionError` and `buildPreparedTranscriptMessages` leave the Worker root. `createPreparedGate` and `registerPreparedProvider` leave `@byok-sdk/worker/pi-runtime-host`. Applications should use the public input preparation compiler and runtime host operations. The Pi-specific model, message and storage types stay inside Worker.

### Test-only imports in the Stage E preview

The preview removes 339 test-only exports from CLI, Device, Host, Kernel, Platform, Runtime, Store, Wire and Worker. Applications should use the supported package entries listed above. For example, derive the daemon listener type from `Parameters<Daemon['subscribe']>[0]`. Workspace tests import implementation details from their source modules. Those source paths are private and are unavailable in the npm packages.

The CLI still loads `runPiPreparedHost` and `runPiRpcHost` dynamically from `@byok-sdk/worker/pi-runtime-host`. Both remain available at that entry.
