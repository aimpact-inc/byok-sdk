## The packages have the names of byok-rust (`#3526`)

`@byok-sdk/core`, `protocol`, `keys`, `client`, `cloud`, `cloud-dataplane` and `server` are gone, without an alias and without
a package that forwards. This concerns every product. `@byok-sdk/bot-collaboration`, `market-data` and `watch-worker` keep
their names.

| Import of 0.57 | Now |
| --- | --- |
| `@byok-sdk/client` | `@byok-sdk/cli` (`createDaemon`, `checkDaemonConfig`, the service installation, `byok-agent`), `@byok-sdk/device` (the daemon, Agent homes, MCP), `@byok-sdk/worker` (the adapters of the AI programs), `@byok-sdk/runtime` (what an adapter implements), `@byok-sdk/platform` (credentials, the background service) |
| `@byok-sdk/client/adapters`, `./adapters/<name>` | the adapter and its options: `@byok-sdk/worker/<name>`. `createRuntimeAdapters`: `@byok-sdk/worker`. What an adapter implements, with `CodexSandboxSetting`, `DshSandboxMode` and `PiByokLauncherConfig`: `@byok-sdk/runtime`. The process of a runtime and its temporary files: `@byok-sdk/platform` |
| `@byok-sdk/client/agent-memory`, `./assertion-client`, `./host-layout`, `./mcp-server`, `./mcp-server/http` | the same entries of `@byok-sdk/device` |
| `@byok-sdk/client/packaging` | `@byok-sdk/cli/packaging` |
| `@byok-sdk/client/testing` | `@byok-sdk/worker/testing` has all of it |
| `@byok-sdk/protocol` | `@byok-sdk/wire`; the types of an AI program and its events are in `@byok-sdk/runtime` |
| `@byok-sdk/protocol/constants`, `./agent-memory` | the same entries of `@byok-sdk/wire` |
| `@byok-sdk/protocol/extension-preview` | `@byok-sdk/host` |
| `@byok-sdk/protocol/watch` | `@byok-sdk/watch-worker/contract`, see "Price watch extracted into a composable plugin" |
| `@byok-sdk/protocol/report-layout` | gone. Copy `examples/desktop-bot-app/src/reports/layout` |
| `@byok-sdk/core` | `@byok-sdk/kernel` (ids, hashes, the rules of a run), `@byok-sdk/store` (what a store implements), `@byok-sdk/wire` |
| `@byok-sdk/core/crypto`, `./direct-channel`, `./sealed-payload` | the same entries of `@byok-sdk/wire` |
| `@byok-sdk/core/provider-model`, `./sqlite-node`, `./system-tool` | `@byok-sdk/runtime`, `@byok-sdk/store/sqlite`, `resolveSystemTool` of `@byok-sdk/platform` |
| `@byok-sdk/keys` | `@byok-sdk/device` (`ProviderRegistry`, the stores of profiles), `@byok-sdk/runtime` (the profile and its schema, also as `./provider-profile` without Node), `@byok-sdk/platform` (the key store), `@byok-sdk/cli` (`runPiProviderLauncher`) |
| `@byok-sdk/keys/model-route`, `./pi-catalog` | gone. Copy `examples/desktop-bot-app/src/keys` |
| `@byok-sdk/cloud`, `@byok-sdk/server` | `@byok-sdk/host`, `@byok-sdk/host/node`, `@byok-sdk/store/sqlite` |
| `@byok-sdk/cloud-dataplane` | `@byok-sdk/store/postgres`, `@byok-sdk/store/postgres/migrate` |

**Host steps**

1. Replace the packages in `package.json`, all in one version.
2. Compose the Host anew, as "The Host is `App` and `Runs`" says. For the Bots, follow "Bots with the rules of byok-rust".
3. Change the imports, with the table above and the names below.
4. Install `@byok-sdk/cli` for the commands `byok-agent`, `byok-pi-*` and `byok-agent-*-mcp`. A Host that embeds
   `@byok-sdk/device` with `createDaemonWithAdapters` needs it too, because the daemon and the Pi adapter start its helper
   scripts. A product in a single file sets `sdkHelperHost` instead.
5. In code that runs without Node, such as a Worker, do not import `@byok-sdk/cli`, `device`, `worker`, `platform`, the root
   of `@byok-sdk/runtime`, `@byok-sdk/host/node`, `@byok-sdk/store/sqlite`, `@byok-sdk/store/postgres/migrate` or
   `@byok-sdk/watch-worker/host`. They need Node, and the other entries do not.
6. Do not import `./internal` of a package. It has no promise and changes without a note.

It works when your lockfile has no package of the left column, the typecheck passes, `byok-agent config check` takes the
configuration of the device, and a short task ends as completed.

**Names that changed**

| 0.57 | Now |
| --- | --- |
| `MacOsKeychainSecretStore`, `WindowsCredentialManagerSecretStore`, `LinuxSecretServiceSecretStore` | `openKeyStore({ servicePrefix })` of `@byok-sdk/platform`. The stored keys stay where they are |
| `SecretStore`, `InMemorySecretStore` | `KeyStore`, `InMemoryKeyStore`, with `read` for `get` and `write` for `set` |
| `createServiceLifecycle`, `ServiceLifecycle` | `createService`, `Service` of `@byok-sdk/platform`. An installed service needs no new installation |
| `createHostDirectChannelSession`, `createClientDirectChannelSession` | `HostSession`, `PhoneSession` of `@byok-sdk/wire/direct-channel`. A paired phone stays paired |
| `encodeQrPairingPayload`, `createPairingRequest`, `redeemPairingRequest` | `QrPayload`, `PendingPairing`, `redeem` |
| `MemberChainState` and its functions, `MemberKeyBundleV1`, the pairing functions of a member | `MemberChain`, `MemberKeys`, `MemberBundle`, `PairingVerification` of `@byok-sdk/wire/sealed-payload` |
| `sealContent`, `openSealedContent`, a scope key as bytes | `Sealer`, `Opener`, `ScopeKey`, see "Sealed content version 2" |

The CHANGELOG entries with `#3609` name each old call with its new one.

**Names that are gone**

- Names that only the SDK itself or its tests used are not public any more. When you need the type of one, take it from a
  public function, for example `Parameters<Daemon['subscribe']>[0]` for the listener of a daemon.
- The errors of a pairing (`PairingCodeRejectedError`, `PairingBusyError`, `PairingSupersededError`,
  `PairingInputInvalidError`, `PairingAttemptRefusedError`) are thrown as before, but you cannot import them. Compare
  `error.name`.
- `resetDeviceCursor` is only the command `byok-agent doctor --repair reset-cursor --yes`.
- For `releaseAgentHomeLeases`, call `releaseStoreLeases` of the result of `agentServiceInstallation`. For one store without a
  service, `releaseAgentHomeLeaseMarkers(hostStorageRoot, stableAgentHomeOwnerId(DeviceStore.resolveDir(productId, storeDir), productId))`
  of `@byok-sdk/device` removes the markers. It does not check that the daemon ended, so make sure of it first.
- `claimServiceLifecycleOwner`, `inspectDeviceEnrollmentClear`, `upgradeRuntime`, `checkSuggestedRuntimeVersion` and
  `checkProviderKey` have no replacement.
- The SDK has no list of models and vendors: `MODEL_PROFILES`, `mergeModelProfile` and `MODEL_PROVIDER_VENDORS` are gone. The
  desktop template has its own, `examples/desktop-bot-app/src/host/keys/model-profiles.ts` and
  `examples/desktop-bot-app/src/keys/provider-catalog.ts`.

**Input preparation with your own list of adapters.** `createDaemonWithAdapters` takes the input compiler from the
`PiAdapter` in the list. A list without one, or with an object around it, cannot prepare input: with `inputPreparation` in the
configuration, `daemon.start()` then fails with a clear error. Pass `inputPreparationCompiler` in that case. 0.57 used the Pi
compiler for every list.
