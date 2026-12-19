# R4a / R4b · MCP Startup Paths, 16-Slot Accounting, and Search Qualification

Evidence for [#3348](https://github.com/aimpact-inc/byok-sdk/issues/3348) (Refs [#3346](https://github.com/aimpact-inc/byok-sdk/issues/3346), [#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322)). Zero product code, adapter behavior, permission policy, or `SEARCH_RUNTIME_EVIDENCE` entries were modified by the original measurement; the plain-stdio gateway routing rows and Recommendation 1 were updated by [#3368](https://github.com/aimpact-inc/byok-sdk/issues/3368).

## Environment and Reproduction

- Base commit: `2f0e420cf92d9e72e81427cc8de5c0925a7d2266` (`origin/main`)
- Platform: `Darwin 25.5.0 arm64`
- Runtime: Node `v24.22.1`, Bun `1.4.5`, Vitest `5.1.0`
- Fixture: deterministic zero-network Node stdio MCP server generated in `os.tmpdir()` by [`r4a-mcp-startup-paths.test.ts`](../../packages/client/src/daemon/__tests__/r4a-mcp-startup-paths.test.ts), logging atomic JSONL receipts (`start`, `initialize`, `tools/list`, `tools/call`) with PID exit verification on teardown.
- Percentile definition: nearest-rank (`sorted[Math.ceil((p / 100) * n) - 1]`).

```sh
bun run --filter @byok-sdk/client build && bun run --filter @byok-sdk/client typecheck
cd packages/client && bunx vitest run src/daemon/__tests__/r4a-mcp-startup-paths.test.ts
```

Note on Hub tool names: issue #3348 refers conceptually to `mcp_search` + `mcp_call`; the actual exported wire tool names in [`packages/client/src/mcp/hub/protocol.ts`](../../packages/client/src/mcp/hub/protocol.ts) are `tool_search` and `call_tool` on the reserved `byoktools` server.

## Spawn Formulas

Let `N` = number of consecutive offers, `S` = configured stdio servers across the offer's required toolsets, `K` = distinct servers actually called per offer (`0 <= K <= S`), `C` = calls per called server per offer (`C >= 1`).

| Path | Admission Probes / Offer | Runtime / Gateway / Hub Spawns / Offer | Total OS Spawns (`N` offers) | Measured (`N`, `S`, `K`) |
| --- | ---: | ---: | --- | --- |
| Direct stdio (`mcpLoopbackGateway: false`, `requiresMcpToolsetToolObservation: false`) | `0` | `S` | `N * S` | `15` (`N=5, S=3, K=3`) |
| Direct stdio (`mcpLoopbackGateway: false`, `requiresMcpToolsetToolObservation: true`) | `S` (killed post-`tools/list`) | `S` | `2 * N * S` | `30` (`N=5, S=3, K=3`) |
| `McpLoopbackGateway` mediated/approved (`requiresMcpToolsetToolObservation: false`) | `0` | `K` (`S` if runtime lists all) | `N * K` | `15` (`N=5, S=3, K=3`) |
| `McpLoopbackGateway` mediated/approved (`requiresMcpToolsetToolObservation: true`) | `S` (warms cached gateway route) | `0` additional (reuses route) | `N * S` | `15` (`N=5, S=3, K=3`) |
| Plain unmediated stdio on `mcpLoopbackGateway: true`, `requiresMcpToolsetToolObservation: true`, no custom probe (post-[#3368](https://github.com/aimpact-inc/byok-sdk/issues/3368): gateway-wrapped) | `S` (warms cached gateway route) | `0` additional (reuses route) | `N * S` | `15` (`N=5, S=3, K=3`) |
| Plain unmediated stdio on `mcpLoopbackGateway: true`, `requiresMcpToolsetToolObservation: false` (still unwrapped) | `0` | `S` (runtime direct spawn) | `N * S` | `15` (`N=5, S=3, K=3`) |
| _Pre-#3368 baseline:_ plain unmediated stdio bypass, `requiresMcpToolsetToolObservation: true` | `S` (direct probe, killed) | `S` (runtime direct spawn) | `2 * N * S` | `6` (`N=1, S=3, K=3`) |
| `McpLoopbackGateway` + pooled Host `connection` | `0` extra (reuses client) | `0` after first offer | `1` per shared server | `1` (`N=5, S=1, C=3`, 15 calls) |
| MCP Hub in-process (`serveMcpHub`: `tool_search` + `call_tool`) | `0` | `S` discovery + `K` call | `N * (S + K)` (inner only) | `25` (`N=5, S=4, K=1`) |
| MCP Hub binary (`byok-mcp-hub.js`: `tool_search` + `call_tool`) | `0` | `1` hub + `S` discovery + `K` call | `N * (1 + S + K)` | `6` (`N=1, S=4, K=1`) |

Key mechanics verified directly against source:

1. **Gateway probe absorption ([`offer-runtime.ts:389`](../../packages/client/src/daemon/task-runner/offer-runtime.ts#L389)):** when a server is gateway-wrapped and no custom probe is injected, `probeMcpServer` connects to the loopback capability URL. That warms `route.httpServer` (`loopback-gateway.ts:291`), so the runtime's subsequent connect and calls reuse the same upstream child — cutting `2 * N * S` down to `N * S`.
2. **Unmediated plain stdio routing ([`offer-runtime.ts:326`](../../packages/client/src/daemon/task-runner/offer-runtime.ts#L326)):** before #3368, a `mcpLoopbackGateway: true` adapter without `mediateMcp`, `approveTools`, `env`, or HTTP config skipped the gateway and incurred `2 * N * S` spawns when `requiresMcpToolsetToolObservation` was `true`. Now `warmObservationViaGateway` (`needsToolsetObservation` and no injected `mcpToolsetToolsProbe`, the same condition as the probe target at line 389) keeps those servers gateway-wrapped with no policy, so admission probes warm the route and the runtime reuses it (`N * S`). Adapters that list tools themselves (`requiresMcpToolsetToolObservation: false`) and hosts injecting a custom probe keep plain stdio unwrapped. `mediatedMcpServers` is unchanged because it only grows when `permissions !== undefined`.
3. **Cross-offer `connection` reuse caveat ([`loopback-gateway.ts:313`](../../packages/client/src/mcp/loopback-gateway.ts#L313)):** route revocation calls `client.close()` on the `McpRemoteClient` returned by `connection.connect()`. Cross-offer process reuse therefore requires the Host's `McpToolsetConnection` to pool one shared `McpStdioClient` behind per-offer lease wrappers (`leaseCloses = 5`, `spawns = 1`).
4. **MCP Hub discovery caching ([`hub/catalog.ts:44-46`](../../packages/client/src/mcp/hub/catalog.ts#L44-L46), [`offer-runtime.ts:437-444`](../../packages/client/src/daemon/task-runner/offer-runtime.ts#L437-L444)):** admission synthesizes `byoktools` locally with `0` probe spawns, repeat `tool_search` within an Attempt adds `0` spawns, and `McpServerPool` reuses the `alpha` child across calls. However, `fingerprint()` binds the catalog to `binding.attemptId` (`scratch.token`), so every fresh Attempt re-spawns all `S` discovery children (concurrency bounded at `DISCOVERY_CONCURRENCY = 8`). On a single cold offer, Hub trades extra short-lived discovery forks for minimal outer tool schema footprint (2 tools instead of all tools across up to 256 servers) and fewer resident call-time processes (`K` instead of `S`).

### Shipped Adapter Flags

Read from `packages/client/src/adapters/*/*-adapter.ts` at base `2f0e420cf`:

| Adapter | `mcpLoopbackGateway` | `requiresMcpToolsetToolObservation` | `mcpToolApprovals` |
| --- | :---: | :---: | :---: |
| `claude` | `true` | unset (`false`) | unset |
| `codex` | `true` | unset (`false`) | `true` |
| `pi` | `true` | `true` | unset |
| `dsh` | `true` | `true` | unset |
| `agy` | `true` | `true` | unset |
| `grok` | `true` | `true` | unset |
| `cursor` | `true` | `true` | unset |
| `opencode` | `true` | `true` | unset |

All eight shipped adapters already declare `mcpLoopbackGateway: true`. The six adapters that set `requiresMcpToolsetToolObservation: true` paid the 2x spawn multiplier whenever plain stdio servers bypassed the gateway (`offer-runtime.ts:326`); after #3368 they run at `N * S`.

## Measured Latency Table

Values captured from the passing run of `bunx vitest run src/daemon/__tests__/r4a-mcp-startup-paths.test.ts` (11/11 passed, 7.10s test time, 7.79s total).

| Path | Spawns | `tools/list` | `offerToFirstCallMs` P50 / P95 | `connectToFirstCallMs` P50 / P95 | Warm Call P50 / P95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Direct stdio (`obs=false`, `S=3, N=5`) | `15` (`3/offer`) | `0` | `87.47 / 150.24 ms` (`n=5`) | `45.10 / 49.02 ms` (`n=15`) | n/a |
| Direct stdio (`obs=true`, `S=3, N=5`) | `30` (`6/offer`) | `15` | `135.56 / 177.21 ms` (`n=5`) | `45.47 / 57.27 ms` (`n=15`) | n/a |
| Gateway approved (`obs=false`, `S=3, N=5`) | `15` (`3/offer`) | `15` | `111.23 / 154.27 ms` (`n=5`) | `48.89 / 78.40 ms` (`n=15`) | `1.62 / 5.02 ms` (`n=30`) |
| Gateway approved (`obs=true`, `S=3, N=5`) | `15` (`3/offer`) | `15` | `126.21 / 155.27 ms` (`n=5`) | `4.15 / 6.35 ms` (`n=15`) | `1.39 / 5.44 ms` (`n=30`) |
| _Pre-#3368_ gateway plain bypass (`obs=true`, `S=3, N=1`) | `6` (`6/offer`) | n/a | n/a (count check) | n/a | n/a |
| Plain stdio, post-#3368 (`obs=true`, gateway-wrapped, `S=3, N=5`) | `15` (`3/offer`, `3` during first admission) | `15` | `95.58 / 126.25 ms` (`n=5`) | `2.19 / 3.51 ms` (`n=15`) | `0.75 / 1.11 ms` (`n=15`) |
| Plain stdio, post-#3368 (`obs=false`, unwrapped, `S=3, N=5`) | `15` (`3/offer`, `0` during admission) | `0` | `105.23 / 134.17 ms` (`n=5`) | `43.23 / 46.86 ms` (`n=15`) | `0.17 / 0.44 ms` (`n=15`, direct stdio) |
| Gateway reusable `connection` (`S=1, N=5, C=3`) | `1` total | n/a | Cold `133.09 ms` (`n=1`), Warm `64.83 / 92.83 ms` (`n=4`) | n/a | `1.34 / 4.28 ms` (`n=10`) |
| MCP Hub in-process (`S=4, K=1, N=5`) | `25` inner (`5/offer`) | `S` discovery/offer | Search+Call `99.32 / 104.89 ms` (`n=5`) | `tool_search` `52.89 / 55.54 ms`, first `call_tool` `48.08 / 51.39 ms` | `0.46 / 3.99 ms` (`n=5`) |
| MCP Hub binary (`byok-mcp-hub.js`, `S=4, K=1, N=1`) | `6` total (`1+4+1`) | `4` discovery | `336.33 ms` (`hubConnect 232.72 + search 60.29 + call 43.28`) | `call_tool` `43.28 ms` | n/a |

Observations:

- On direct stdio, `requiresMcpToolsetToolObservation: true` adds **+48.09 ms** P50 (`87.47 -> 135.56 ms`) and **2x child spawns** because probe children are discarded before runtime launch.
- On `McpLoopbackGateway` with `obs=true`, concurrent admission probes pre-warm all `S` gateway routes in parallel, so subsequent runtime `connectToFirstCallMs` drops from **48.89 ms** to **4.15 ms** P50 while keeping total spawns at **`1 * S`**.
- Post-#3368, plain stdio on `obs=true` adapters matches the gateway-approved row: spawns drop `30 -> 15` (`6 -> 3` per offer) and `connectToFirstCallMs` P50 drops `45.2 -> 2.19 ms` versus direct stdio with observation, while `offerToFirstCallMs` P50 improves `167.92 -> 95.58 ms` (same run, `N=5, S=3`). Warm calls pay one loopback HTTP hop (`0.75 ms` P50) instead of direct stdio.
- Pooled `connection`-backed reuse cuts warm offer `offerToFirstCallMs` in half (**133.09 -> 64.83 ms** P50) and eliminates every spawn after the first (`1` spawn across 5 offers / 15 calls).
- In-process Hub warm `call_tool` is **0.46 ms** P50 (no HTTP hop); gateway warm `call_tool` is **1.34–1.62 ms** P50 (loopback HTTP + JSON-RPC).

## 16-Slot Toolset Budget Accounting

Verified at every owning boundary:

| Boundary | Rule | Verified Result |
| --- | --- | --- |
| Wire capability gate ([`wire-additions.ts:88-92`](../../packages/protocol/src/wire-additions.ts#L88-L92)) | `requiredToolsets.length > 16` requires `extended-toolset-selection` | 16 toolsets (35 total tools: one 20-tool server + fifteen 1-tool servers) passes without the flag; 17 toolsets declines fail-closed (`offer_capability_missing`, `retryable: false`, 0 probe spawns, 0 runtime starts) |
| Wire schema cap ([`messages-common.ts:172-175`](../../packages/protocol/src/messages-common.ts#L172-L175)) | `ToolsetSelectionSchema` / `RequiredToolsetsSchema` `.max(17)` | 17 accepted; 18 rejected fail-closed |
| Registry per-toolset server cap ([`toolset-registry.ts:31`](../../packages/client/src/daemon/toolset-registry.ts#L31)) | `MAX_LOCAL_MCP_SERVERS_PER_TOOLSET = 16` | 16 servers accepted; 17 rejected with `McpToolsetValidationError('mcp_toolset_limit_exceeded')` |
| Registry configured toolset cap ([`messages-common.ts:85`](../../packages/protocol/src/messages-common.ts#L85)) | `CONFIGURED_TOOLSETS_MAX_ITEMS = 64` | Confirmed `64` (17 toolsets register cleanly) |
| Desktop Bot HostStore (reference, not imported by `@byok-sdk/client`) | 16 user-selected toolset slots per Bot | Covered by [`examples/desktop-bot-app/src/host/k8/conversation.test.ts:1073,1124`](../../examples/desktop-bot-app/src/host/k8/conversation.test.ts#L1073) (16 accepted; 17 throws `BridgeError` / `StoreFormatError`) |

Slots are strictly counted **per toolset**, never per individual tool exposed inside a toolset (one toolset with 20 tools occupies 1 slot, not 20).

## R4b Per-Runtime Search Qualification

Verified against [`search-runtime-evidence.ts`](../../packages/client/src/daemon/search-runtime-evidence.ts) and [`search-runtime-qualification.ts`](../../packages/client/src/daemon/search-runtime-qualification.ts):

- Qualified rows currently admitted in `SEARCH_RUNTIME_EVIDENCE` (both `platform: 'darwin'`, `arch: 'arm64'`, `lane: 'ordinary'`, `helper: 'dist-script'`):
  - `dsh`: `variant: 'sandbox=danger-full-access'`, `version: '0.2.2-rc.1'`, `executableSource: 'env'`
  - `pi`: `variant: 'agentUserContext=inherit,launcher=sdk'`, `version: '1.9.1'`, `executableSource: 'sdk-entry'`, `innerAttempts: true`
- `matchSearchRuntimeEvidence` rejects mismatched `version` (`pi 1.8.0`, `dsh 0.2.1`) and mismatched `executableSource` (`dsh` with `'path'`, `pi` with `'path'`) fail-closed (`undefined`).
- `searchRuntimeCandidates` rejects `codex`, mismatched isolation variants (`sandbox=workspace-write`), and non-`dist-script` helpers (`sdkHelperHost: { mode: 'self-executable' }`) fail-closed (`[]`). Non-`darwin/arm64` hosts also fail closed (`[]`).
- `projectSearchMcpEnvironment` strips `BYOK_*` (case-insensitive), `CLAUDECODE`, and `PROVIDER_CREDENTIAL_ENV_DENY_NAMES` entries (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CODEX_API_KEY`, `CURSOR_API_KEY`, `PI_PROVIDER_API_KEY`, `AWS_SECRET_ACCESS_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`), preserving ordinary variables (`PATH`, `CUSTOM_SAFE_FLAG`) and returning a frozen object.
- End-to-end `TaskRunner` declines unqualified runtimes (`claude`), unqualified versions (`pi 1.8.0`), and wrong `executableSource` (`pi 1.9.1` from `'env'`) fail-closed with `SEARCH_UNAVAILABLE_REASON` (`"MCP search exposure is unavailable on this device for the requested runtime or version"`, `retryable: true`, 0 spawns; `claude` declined before `detect()`). Qualified `pi 1.9.1` (`sdk-entry`) admits on `darwin/arm64` with `mcpServers: { byoktools }`.

## R4a / R4b Recommendations

1. **R4a — Done in #3368: plain stdio servers route through `McpLoopbackGateway` on `requiresMcpToolsetToolObservation: true` adapters** when no custom `mcpToolsetToolsProbe` is injected, eliminating the 2x spawn multiplier for `pi`, `dsh`, `agy`, `grok`, `cursor`, and `opencode` (`2 * N * S -> N * S`, measured `30 -> 15` at `N=5, S=3`). Hosts that inject a custom probe still pay `2 * N * S`, because that probe cannot be pointed at the gateway URL.
2. **R4a — Expose a Host-level pooled `McpToolsetConnection` helper** only if desktop profiling shows repeated cold startup of stateful/heavy MCP servers across consecutive offers. Document explicitly that `loopback-gateway.ts:313` calls `client.close()` on per-offer route revocation, so cross-offer pooling must hand out lease views rather than raw shared clients.
3. **R4a — Defer cross-Attempt Hub catalog caching until `S` grows large (> ~20 servers) or cold discovery dominates TTFT.** At `S = 4`, in-process `tool_search` is `52.89 ms` P50 (`byok-mcp-hub.js` cold connect `232.72 ms` is the larger share of `336.33 ms`). Keeping `attemptId` inside `catalog.ts:44-46` preserves strict Attempt isolation; optimizing hub binary startup (or reusing a verified daemon-owned helper) beats weakening catalog freshness.
4. **R4b — Keep fail-closed `SEARCH_RUNTIME_EVIDENCE` gating unchanged.** Expand rows only with full runtime-contract receipts (especially Linux/Windows x64 coverage and any `pi` / `dsh` version bump); do not synthesize compatibility fallbacks for unverified runtimes (`claude`, `codex`, `agy`, `grok`, `opencode`).
