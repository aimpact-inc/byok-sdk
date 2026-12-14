# W13 Four-Baseline Regression, Rollback Drill & 4D Snapshot (#3167, #3161)

This note records the W13 four-baseline verification, default vs omitted `host.cjs` comparison,
isolated SQLite extension-removal and snapshot-restore rollback drill, and four-dimension snapshot
executed on `origin/main` at [`82dabf391`](https://github.com/aimpact-inc/byok-sdk/commit/82dabf3919d0c6b8b96c0674453e493c7b11dbce)
after Wave 1 (`#3196`, `#3198`, `#3199`, `#3200`, `#3202`, `#3203`, `#3204`, `#3205`, `#3206`,
`#3207`, `#3208`) and Wave 2 (`#3209`, `#3210`, `#3211`, `#3222`) landed.

## 1. Environment & Contract Anchors

| Item | Value |
| --- | --- |
| Base commit | `82dabf3919d0c6b8b96c0674453e493c7b11dbce` (`origin/main`) |
| Platform & toolchain | macOS `Darwin arm64`, Node `v24.18.0`, Bun `1.4.5`, TypeScript `7.0.2`, Vitest `5.1.0`, esbuild `0.28.1` |
| Desktop store & bridge | `HostStore` `SCHEMA_VERSION = 18` ([`store.ts`](../../examples/desktop-bot-app/src/host/store/store.ts#L78)), `BRIDGE_VERSION = 32` ([`protocol.ts`](../../examples/desktop-bot-app/src/bridge/protocol.ts#L44)) |
| Release train authority | `0.53.0` (`packages/core/package.json`); AiphaBee cutover remains pinned to `0.53.0` / Schema `18` / Bridge `31` |
| Isolation | Clean worktree `/tmp/byok-w13-final`, fresh `bun install --frozen-lockfile` + `bun run build` (`28s`), rollback/CJS drills in `/tmp/byok-w13-drill` (removed after run), zero product code edits |

## 2. Four-Baseline Verification Matrix

| Baseline | Commands Executed | Result | Duration | Notes |
| --- | --- | --- | ---: | --- |
| **1. `examples/basic`** | `bun run --cwd examples/basic typecheck` + `test` | **PASS** (`6/6` files, **`108/108`** tests) | `32.84s` | `page-runtimes` (`7`), `goal-btw-close` (`7`), `task-events-route` (`5`), `quickstart-smoke` (`1`), `goal-btw` (`33`), `clarification` (`55`) |
| **2. `examples/desktop-bot-app`** | `typecheck` + targeted Vitest (`--maxWorkers=1`, 11 suites) + `node --test scripts/package/{nsh-package,license-gate}.test.mjs` + `scripts/report-checks/run.mjs probe` | **PASS** (Vitest **`11/11` files, `528/528`** tests; package **`36/36`**; G6 probe **`4/4`**) | `160.50s` (Vitest) + `0.54s` (pkg) | Covers `extensions/{preview,starter}` (`16`), `market-data` (`10`), `reports` (`135`), `host/widgets` (`57`), `widgets` (`176`), `k8/conversation` (`89`), `s4-recovery` (`12`), `drive` (`16`), `microsoft` (`13`), `series-period-exemption` (`4`). G6 bridge bytes: `dashboard-extension` Turn 2 = `7,616 B` (5 blocks), 8-block cap = `17,651 B` |
| **3. Personal Host (Path A)** | `vitest run --maxWorkers=1 src/host/connect/{remote-bridge,w11-personal-host-coexistence,mobile-remote}.test.ts` | **PASS** (`3/3` files, **`29/29`** tests) | `28.43s` | `remote-bridge` (`15`), `w11-personal-host-coexistence` (`5`), `mobile-remote` (`9`); zero macOS `lsof` retries needed in this run |
| **4. SaaS Host (Path B / Topology H)** | `examples/hosted-bot-collaboration` & `-worker` `typecheck` + `hosted-bot-collaboration` `test -- --maxWorkers=1` | **PASS (offline)** (`6` passed, `26` Postgres skipped; **`33` passed, `489` skipped**) | `27.38s` | `w10-saas-host-isolation.test.ts` **`7/7` PASS** (shared declaration, two-tenant isolation, account consistency, revocation, cancel, lost-notification reconciliation); `26` dataplane files skipped because Docker Postgres was not started |

### Repo Contract Gates (`82dabf391`)

| Gate | Command | Outcome |
| --- | --- | --- |
| Public API surface | `bun run check:api-surface` | **PASS** — `10` package goldens match built declarations (`@byok-sdk/protocol/extension-preview`: `4,090 / 4,499` normalized bytes) |
| Version authority | `bun run check:version-authority` | **PASS** — `README.md`, `README.zh-CN.md`, and `docs/spec.md` align with `0.53.0` and mapped OAR minimums |
| Upgrade manifest | `bun run check:upgrade-manifest` | **PASS** — `0.53.0 -> 0.53.0, 3753 items` (notes breaking entries `remove-outcome-ports-committed` and `oar-0152-runtime-minimums` require the next release after `0.53.0` to be a `MINOR`) |
| Bridge version guard | `node scripts/ci/check-bridge-version.mjs` | **PASS** — `[bridge-version] ok` |

## 3. Default vs No-Market-Data `host.cjs` Comparison

Built `examples/desktop-bot-app/src/host/supervise.ts` into `/tmp/byok-w13-drill/` via
`buildHostExecutable({ format: 'cjs' })` first with the default `extensions/host.ts`, then with
`extensions/host.ts` temporarily replaced by `export default {};` (restored immediately in
`finally` and verified clean via `git status -s`). Each output was invoked as
`node <bundle> byok-desktop-market-data-mcp` with stdio JSON-RPC `initialize`,
`notifications/initialized`, and `tools/list` inside an isolated `HOME` and
`BYOK_HOST_STORAGE_ROOT`:

| Variant (`82dabf391`, macOS arm64, Node `v24.18.0`, esbuild `0.28.1`) | `host.cjs` bytes | esbuild metafile inputs | `market-data` inputs | `byok-desktop-market-data-mcp` exit / tools |
| --- | ---: | ---: | ---: | --- |
| Default `extensions/host.ts` | `36,098,131` | `3,689` | `3` | exit `0` / **`9`** tools |
| Omitted (`export default {};`) | `35,835,898` | `3,676` | **`0`** | exit **`1`** / **`0`** tools |
| **Delta (omitted vs default)** | **`-262,233`** | **`-13`** | **`-3`** | Unknown role refused without entering supervision |

## 4. Isolated Extension-Removal & SQLite Backup-Restore Rollback Drill

Executed in `/tmp/byok-w13-drill/rollback/` against real on-disk `HostStore` (`SCHEMA_VERSION = 18`)
and [`src/recovery/stores.ts`](../../examples/desktop-bot-app/src/recovery/stores.ts)
(`snapshotStores`, `completeSnapshot`, `restoreSnapshot`, `asideSets`):

1. **Pre-removal state & snapshot:** Opened `host.sqlite` (Schema 18), created Bot `research` with
   `toolsets: ['market-data', 'user-crm']`, ran `syncDefaultToolsets(['market-data'], ['market-data'])`,
   stored a Feishu CLI receipt (`artifactId: 'research/r1'`, `format: 'markdown'`,
   `id: 'doc-w13-1'`, `rev: 1`), wrote SDK store marker `pre-removal-sdk-state`, closed SQLite, and
   captured snapshot `0.53.0-w13-pre-removal` (`completeSnapshot` verified `true`).
2. **Extension removal across restart:** Reopened `host.sqlite` with no market-data defaults or
   selectable entries (`syncDefaultToolsets([], [])`) and updated SDK store marker to
   `post-removal-sdk-state`:
   - `research.toolsets` automatically detached `'market-data'` to `['user-crm']` while preserving
     the unrelated user toolset;
   - Historical `cli_artifact_saves` receipt remained intact and readable (`id: 'doc-w13-1'`,
     `rev: 1`).
3. **Snapshot rollback (`restoreSnapshot`):** Executed
   `restoreSnapshot(layout, '0.53.0-w13-pre-removal', '2026-12-14T06-40-00.000Z')` and reopened
   `host.sqlite`:
   - `research.toolsets` restored to `['market-data', 'user-crm']`;
   - Historical receipt preserved (`id: 'doc-w13-1'`, `rev: 1`);
   - SDK store marker restored to `pre-removal-sdk-state`;
   - Post-removal stores were preserved aside without deletion (`asideSets` reported `1` stamp
     containing `2` directories, including `host.aside-2026-12-14T06-40-00.000Z`).

## 5. Four-Dimension Snapshot (S6 / W13 Criteria)

| Dimension | Measured Snapshot at `82dabf391` | Notes & Unmeasured Items |
| --- | --- | --- |
| **Complexity** | `10` public npm packages (`70` entries in `api-surface/entries.json`; `31,190` `.d.ts` lines / `4,394` export lines across `api-surface/*.d.ts`). Adding/removing a desktop extension edits only `extensions/host.ts` + product config (`0` core edits; default `3,689` → omitted `3,676` bundle inputs). Downstream AiphaBee `#2651` (`95ea91ce4`, unmerged, stacked on `#2649`) cut over all 9 shared market-data tools to `@byok-sdk/market-data@0.53.0` with net `-502` lines (`+451/-953`). | Three-way path overlap with AiphaBee `main` remains on `0.52.0` until downstream cutover PRs merge. |
| **Performance** | `host.cjs` bundle drops `-262,233` bytes (`36,098,131` → `35,835,898`) when `market-data` is omitted. Prior 7-round Linux cold-start/composition/RSS medians remain recorded in [2026-12-13-3164-desktop-market-data.md](2026-12-13-3164-desktop-market-data.md#isolated-desktop-measurements). | Fresh multi-round cold-start/P50/P95/RSS microbenchmarks, native shell startup, SEA packaging, and real network/model latency were **not re-measured** in this run. |
| **Reliability** | All four offline baselines green: `basic` `108/108`, `desktop` targeted `528/528` + package `36/36` + G6 probe `4/4`, Path A `29/29`, Path B `33/33` (`w10` `7/7`, `26` Postgres suites skipped). Omitted build rejects retired command with exit `1`. Rollback drill preserved historical receipt across removal and restored pre-removal Bot/SDK state with zero deletion. `#3148` closed (`#3222`); Drive/OneDrive PDF renderer error redaction landed (`#3210`). | Live external relay, live Feishu/DingTalk writes, and Docker Postgres dataplane were not executed here (see §6). |
| **Maintenance cost** | Wave 1 (`#3202`) closed `@types/node`, 6 public Host extension types, and `@byok-sdk/protocol/extension-preview`. Wave 2 (`#3211`) closed W12 non-finance report catalog / hyphenated ID / Markdown table export (B1), custom `confirmableExtensions` (B2), `adapters`/`now` headless test hooks (B6), and `FORKING.md` offline fork docs (A2) with `0` `packages/**`, Bridge, Schema, or Rust edits. Prior W12 clean-room blind-test timings before `#3202`/`#3211`: `31m 13s` (Run 1) → `16m 59s` (Run 2). | Clean-room W12 Run 3 blind retest against a repacked `#3202`+`#3211` archive is **not yet run** (see §6). |

## 6. Unverified External Boundaries (Explicitly Open)

1. **Live AiphaBee `0.53` `remote-bridge-v1` external relay (Path A / `#3165`):** Path A verification
   used an in-process `ProductAccountAdapter`; real web-to-desktop relay remains gated on AiphaBee
   0.53 cutover (`#2647`/`#2648`/`#2649`/`#2651` remain unmerged pending product owner data
   disposition decision, `kito-mini-desktop` `scratchRoot` cleanup, and Linux Actions billing limit).
2. **Live Feishu (`lark-cli`) & DingTalk (`dws`) write/fault-injection suite (S4 / `#3166`):**
   Parked per owner decision after [`#3208`](https://github.com/aimpact-inc/byok-sdk/pull/3208)
   recorded external tenant policy blocks (`code: 21001` on Feishu, `needs_admin` on DingTalk) and
   four provisioning/auth findings in
   [2026-12-13-3166-s3-s4-evidence.md §7](2026-12-13-3166-s3-s4-evidence.md#live-account-verification-run-macos-arm64-2026-12-14).
3. **W12 Run 3 external clean-room blind retest (S6 / `#3167`):** `#3202` and `#3211` landed and
   passed full in-repo + CI suites (including end-to-end non-finance B1+B2+B6 Host tests), but a
   third clean-room blind-author run against newly packed tarballs has not yet been executed; B3
   (per-routine grant store) and B4 (`routine.create`/`runNow`/`dryRun` bridge RPCs) remain out of
   scope for this wave.
4. **Docker Postgres dataplane suites (Path B):** Skipped `26` test files (`489` tests) locally
   because `docker compose -f docker-compose.test.yml` was not running (covered in GitHub PR CI
   `dataplane suites against real Postgres`).
5. **Physical iOS / Android mobile devices & signed native desktop installers:** Software slices
   (`#3186`, `#3187`, `#3189`, `#3203`, `#3206`) and AiphaBee Windows 3/3 CI (`49152082598`) passed,
   while physical-device mobile sessions and signed release installers remain separate verification
   items.
