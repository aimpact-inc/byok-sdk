# R10 · `@byok-sdk/bot-collaboration/testing` Closure Split: Pure Conformance Vectors vs Local Host

Evidence for [#3371](https://github.com/aimpact-inc/byok-sdk/issues/3371) (parent [#3367](https://github.com/aimpact-inc/byok-sdk/issues/3367), refs [#3322](https://github.com/aimpact-inc/byok-sdk/issues/3322), [`2026-12-19-host-evolution.md`](./2026-12-19-host-evolution.md)). Base commit: `origin/main` @ `1e34771bfc8c2853d8d555b16f7eb2f0ed554074` (release train `0.56.0`). Zero product files, `package.json`, `src/testing.ts`, or `api-surface/*` entries were modified.

## Reproduction

```sh
bun run --filter @byok-sdk/bot-collaboration build && bun run --filter @byok-sdk/bot-collaboration typecheck
cd packages/bot-collaboration && R10_MEASUREMENTS=/tmp/r10-measurements.json bunx vitest run src/__tests__/r10-testing-entry-closure.test.ts
bun run check:api-surface && bun run check:version-authority
```

[`packages/bot-collaboration/src/__tests__/r10-testing-entry-closure.test.ts`](../../packages/bot-collaboration/src/__tests__/r10-testing-entry-closure.test.ts) (~12 s, 7 tests) invokes `scripts/api-surface/entry-closure.mjs` `createWalker` and `scripts/api-surface/module-scan.mjs` directly, cleans temporary build directories in `afterEach`, and writes the full measurement JSON when `R10_MEASUREMENTS` is set.

## Executive Verdict

**Recommend splitting `@byok-sdk/bot-collaboration/testing` into pure conformance vectors (`./testing`) and local Host integration (`./testing/host`), sequenced immediately after PR #3366 (`examples/desktop-bot-app`) merges.**

1. **81.9% workspace closure reduction for pure vector consumers:** Separating `l-test-host.test-support.ts` (`openLTestHost`, `ResultStubAdapter`, `ResultStubSession`, `type LTestHost`) drops the vector surface from **4,001,680 normalized B** (`4,002,003 raw B`; budget `4,379,060 B`) to **724,293 normalized B** (`724,323 raw B`, `-3,277,387 B`).
2. **Exact alignment with `@byok-sdk/bot-collaboration/host-kit`'s Worker envelope:** Candidate A (`vectors`) has the **exact same** `bareImports` (13 specifiers), `thirdParty` (`['@cfworker/json-schema', 'zod']`), and `nodeBuiltins` (`{ workspace: ['async_hooks', 'crypto'], thirdParty: [] }`) as `@byok-sdk/bot-collaboration/host-kit` (budget `778,992 B`, `forbidden: ['fs', 'path']`). It completely drops `@byok-sdk/client` (`2,684,799 B`, 67.1% of current), `@byok-sdk/cloud` (`319,634 B`), root `@byok-sdk/server`, `@hono/node-server`, `@modelcontextprotocol/client`, `hono`, `pkce-challenge`, all 14 lazy runtime imports, and all process/filesystem/network Node builtins (`child_process`, `readline`, `worker_threads`, `fs`, `http`, `net`, `os`, `zlib`).
3. **Clean `workerd` resolution:** Under `esbuild` with `conditions: ['workerd']` (matching `runtimeSmokeImports`), Candidate A (`vectors`) hits **0 unmatched export condition boundaries** and reaches only `async_hooks` and `crypto`. By contrast, `current` and Candidate B (`host`) hit **2 unmatched condition packages** (`@byok-sdk/core/system-tool` declared `types, node`; `pkce-challenge` declared `types, browser, node`) and 41 Node builtins including `child_process`, `readline`, and `worker_threads`.
4. **32 of 35 repository import sites are already pure:** Auditing every reference in the repository shows 35 active import sites: **32** import only pure vectors/fixtures (`27` in `examples/hosted-bot-collaboration`, `3` in `examples/hosted-bot-collaboration-worker`, `1` in `deploy/runbooks/workers-acceptance.md`, `1` in `packages/bot-collaboration/README.md`) and **only 3** import local Host symbols — all inside `examples/desktop-bot-app/**` (`host.test.ts`, `channel-contract.test.ts`, `result-runtime.test-support.ts`). Keeping `./testing` as the pure vector surface and moving the local Host exports to `./testing/host` leaves 32/35 consumers untouched and requires editing only those 3 `desktop-bot-app` test files after #3366 lands.

## Measurement Method

`packages/bot-collaboration/tsup.config.ts` builds all five package entries together with `splitting: true` so shared error classes (`CommitConflict`, `RetentionRefused`, `RetiredIdentityError`, `TeamModeError`) preserve `instanceof` identity between Host entries and `./testing`. Because `createWalker` traverses relative `./chunk-*.js` edges inside `dist/`, building a synthetic single entry in isolation would omit shared chunk boundaries and distort normalized bytes.

To preserve exact `check:api-surface` semantics without touching product files, the test builds two temporary workspace-shaped package layouts in `os.tmpdir()` alongside the four non-testing entries (`index.ts`, `host-kit.ts`, `personal-host.ts`, `rules/index.ts`) using the package's `tsup` settings and externalized runtime/peer dependencies:

- **`current`**: shipped `packages/bot-collaboration/dist/testing.js` walked directly via `manifestEntries(root)`.
- **`control`**: today's five entries rebuilt in `os.tmpdir()`. Dependency package bytes and `bareImports` match `current` identically (`@byok-sdk/bot-collaboration` differs by `1 B` from chunk hash naming: `300,912 B` vs `300,913 B`), proving layout comparability.
- **`Candidate A (vectors)`**: re-exports every value symbol of `src/testing.ts` except `l-test-host.test-support.ts`:
  - `commit-vectors.test-support`: `cardCallVectors`, `cardVectors`, `coalesceVectors`, `commitVectors`, `homeVectors`, `seedCollaboration`, `SYNC_OPTIONS`, `syncVectors`, `VECTOR_NOW`
  - `delivery-vectors.test-support`: `deliveryVectors`, `FINAL_BODY`, `replyToken`
  - `k4-fixtures.test-support`: `policy`, `template`
  - `retention-vectors.test-support`: `RETENTION_NOW`, `retentionVectors`
  - `routine-vectors.test-support`: `routineVectors`
  - `thread-lifecycle-vectors.test-support`: `threadLifecycleVectors`
- **`Candidate A2 (fixtures)`**: `policy`, `template` from `k4-fixtures.test-support.ts` alone (`import type` only for `AgentEgressPolicy` and `ExecutionTemplate`).
- **`Candidate B (host)`**: `openLTestHost`, `ResultStubAdapter`, `ResultStubSession` from `l-test-host.test-support.ts`.

## Closure Comparison

| Surface | Raw Bytes | Normalized Bytes | Delta vs `current` | Proposed +10% Budget | Third-Party Count | Workspace Builtin Specs | `workerd` Unmatched Conditions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `current` (`dist/testing.js`) | `4,002,003` | **`4,001,680`** | baseline (`budget 4,379,060 B`; `+11,414 B` vs `3,990,266 B` in `host-evolution.md`) | `4,379,060` (existing) | `9` | `28` | `@byok-sdk/core/system-tool`, `pkce-challenge` |
| `control` (5-entry tmp rebuild) | `4,002,002` | `4,001,679` | `-1 B` (`0.00%`) | — | `9` | `28` | `@byok-sdk/core/system-tool`, `pkce-challenge` |
| **Candidate A (`vectors`)** | `724,323` | **`724,293`** | **`-3,277,387 B` (`-81.90%`)** | **`796,723`** | **`2`** | **`2` (`async_hooks`, `crypto`)** | **none (`[]`)** |
| Candidate A2 (`k4-fixtures` only) | `990` | `990` | `-4,000,690 B` (`-99.98%`) | — | `0` | `0` | none (`[]`) |
| **Candidate B (`host`)** | `3,672,445` | **`3,672,122`** | `-329,558 B` (`-8.24%`) | **`4,039,335`** | `9` | `28` | `@byok-sdk/core/system-tool`, `pkce-challenge` |

### Per-Workspace-Package Normalized Byte Fan-Out

| Workspace Package | `current` | Candidate A (`vectors`) | Candidate B (`host`) | Candidate A2 (`fixtures`) | Why Moved / Retained |
| --- | ---: | ---: | ---: | ---: | --- |
| `@byok-sdk/bot-collaboration` | `300,913` | `294,101` | `8,041` | `990` | Vector suites + K8 rules/schema stay in A; `l-test-host` + `k4-fixtures` (`policy`) are `8,041 B` in B |
| `@byok-sdk/client` | `2,684,799` | `0` | `2,684,799` | `0` | 67.09% of `current`; reached exclusively by `l-test-host` (`createDaemonWithAdapters`, `buildRuntimeEnvironment`) |
| `@byok-sdk/cloud` | `319,634` | `0` | `319,634` | `0` | Reached via root `@byok-sdk/server` (`createByokServer`) in `l-test-host` |
| `@byok-sdk/core` | `187,462` | `106,685` | `187,462` | `0` | A drops `./crypto`, `./provider-model`, `./sealed-payload`, `./system-tool`; retains root + `./sqlite-node` via `./execution-core` |
| `@byok-sdk/protocol` | `218,911` | `218,911` | `182,799` | `0` | A uses root, `./agent-memory`, `./constants`, `./watch` (`36,112 B`); B omits `./watch` |
| `@byok-sdk/server` | `289,961` | `104,596` | `289,387` | `0` | A imports only `./execution-core` + `./execution-core/canonical` (`574 B`), dropping root `@byok-sdk/server` and `#byok-embedded-blob-storage` |
| **Total** | **`4,001,680`** | **`724,293`** | **`3,672,122`** | **`990`** | Sum matches `createWalker` `normalizedBytes` |

### Dependency, Builtin, Lazy-Import, and Codegen Breakdown

| Fact Field | `current` (`dist/testing.js`) | Candidate A (`vectors`) | Candidate B (`host`) |
| --- | --- | --- | --- |
| `bareImports` (non-builtin) | `#byok-core-errors`, `#byok-embedded-blob-storage`, `#byok-mcp-server`, `#byok-mcp-server-http`, `#byok-runtime-detection`, `#byok-runtime-environment`, `@byok-sdk/client`, `@byok-sdk/cloud`, `@byok-sdk/core`, `@byok-sdk/core/crypto`, `@byok-sdk/core/provider-model`, `@byok-sdk/core/sealed-payload`, `@byok-sdk/core/sqlite-node`, `@byok-sdk/core/system-tool`, `@byok-sdk/protocol`, `@byok-sdk/protocol/agent-memory`, `@byok-sdk/protocol/constants`, `@byok-sdk/protocol/watch`, `@byok-sdk/server`, `@byok-sdk/server/execution-core`, `@byok-sdk/server/execution-core/canonical`, `@cfworker/json-schema`, `@hono/node-server`, `@modelcontextprotocol/client`, `@modelcontextprotocol/client/validators/cf-worker`, `hono`, `zod` | `#byok-core-errors`, `@byok-sdk/core`, `@byok-sdk/core/sqlite-node`, `@byok-sdk/protocol`, `@byok-sdk/protocol/agent-memory`, `@byok-sdk/protocol/constants`, `@byok-sdk/protocol/watch`, `@byok-sdk/server/execution-core`, `@byok-sdk/server/execution-core/canonical`, `@cfworker/json-schema`, `zod` | Same as `current` minus `@byok-sdk/protocol/watch` and `@byok-sdk/server/execution-core/canonical` |
| `thirdParty` | `@cfworker/json-schema`, `@hono/node-server`, `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, `eventsource`, `eventsource-parser`, `hono`, `pkce-challenge`, `zod` | `@cfworker/json-schema`, `zod` | Same 9 packages as `current` |
| `lazyImports` | `#byok-acp-runtime`, `#byok-mcp-hub-runtime`, `#byok-oar-readers`, `#byok-pi-runtime-host`, `./input-image-upload.js`, `@earendil-works/chord/context`, `@earendil-works/pi-ai`, `@earendil-works/pi-ai/api/openai-completions`, `@earendil-works/pi-ai/providers/model-schema`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-durable/storage/sqlite`, `@earendil-works/pi-durable/storage/sqlite/node`, `koffi`, `node:http` | `[]` | Same 14 specifiers as `current` |
| `nodeBuiltins.workspace` | `async_hooks`, `child_process`, `crypto`, `fs`, `fs/promises`, `http`, `node:async_hooks`, `node:child_process`, `node:crypto`, `node:fs`, `node:fs/promises`, `node:http`, `node:https`, `node:module`, `node:net`, `node:os`, `node:path`, `node:stream`, `node:string_decoder`, `node:timers/promises`, `node:url`, `node:util`, `node:worker_threads`, `node:zlib`, `os`, `path`, `readline`, `util` (28 specifiers) | `async_hooks`, `crypto` | Same 28 specifiers as `current` |
| `nodeBuiltins.thirdParty` | `node:crypto`, `node:http`, `node:http2`, `node:stream` | `[]` | Same 4 strings as `current` |
| `codegen` rules | `Function constructor` (`zod` JIT), `Function reference` (`zod`) | `Function reference` (`zod` v4 util) | `Function constructor`, `Function reference` |

Note on `k4-fixtures.test-support.ts` and `@byok-sdk/server/execution-core`:
- `k4-fixtures.test-support.ts` uses `import type { AgentEgressPolicy } from '@byok-sdk/client'` and `import type { ExecutionTemplate } from '@byok-sdk/server/execution-core'`, emitting `990 B` of pure object literal data (`policy`, `template`) with zero runtime imports (`Candidate A2`). Isolating `k4-fixtures` into a separate entry saves nothing beyond keeping it in `vectors`.
- `commit-vectors`, `retention-vectors`, and `routine-vectors` import `{ hash }`, `MIN_TOMBSTONE_RETENTION_MS`, and `taskId` from `@byok-sdk/server/execution-core` (rather than `@byok-sdk/server/execution-core/canonical`), which brings in `@byok-sdk/core/sqlite-node` (`5,134 B`). Because `sqlite-node` exports `"default": "./dist/sqlite-node.js"` and defers `process.getBuiltinModule("node:sqlite")` / `process.getBuiltinModule("node:fs")` until function invocation, it adds zero static `fs`/`sqlite` builtin imports and matches `@byok-sdk/bot-collaboration/host-kit`'s existing Worker-safe contract.

## `workerd` Compatibility Probe (`conditions: ['workerd']`)

Probing each built entry with `esbuild` (`platform: 'neutral'`, `conditions: ['workerd']`, `treeShaking: false`, matching `runtimeSmokeImports` in `scripts/api-surface/entry-closure.mjs`):

| Check | Candidate A (`vectors`) | `current` / Candidate B (`host`) |
| --- | --- | --- |
| Unmatched package export conditions | **None (`[]`)** | **`@byok-sdk/core/system-tool`** (declared `types, node`, imported by `@byok-sdk/client`) and **`pkce-challenge`** (declared `types, browser, node`, imported by `@modelcontextprotocol/client`) |
| Reachable Node builtins | `async_hooks` (`@byok-sdk/server`), `crypto` (`@byok-sdk/bot-collaboration`, `@byok-sdk/core`, `@byok-sdk/server`) | 41 builtins: `assert`, `async_hooks`, `buffer`, `child_process`, `console`, `constants`, `crypto`, `diagnostics_channel`, `dns`, `dns/promises`, `events`, `fs`, `fs/promises`, `http`, `http2`, `https`, `module`, `net`, `os`, `path`, `perf_hooks`, `process`, `querystring`, `readline`, `readline/promises`, `sqlite`, `stream`, `stream/promises`, `stream/web`, `string_decoder`, `timers`, `timers/promises`, `tls`, `tty`, `url`, `util`, `util/types`, `v8`, `vm`, `worker_threads`, `zlib` |
| Unimplemented `workerd` `nodejs_compat` blockers (`child_process`, `readline`, `worker_threads`) | **None (`[]`)** | All three (`child_process` in `@byok-sdk/bot-collaboration` + `@byok-sdk/client`; `readline` in `@byok-sdk/bot-collaboration`; `worker_threads` in `@byok-sdk/client`) |

Today `examples/hosted-bot-collaboration-worker` runs its Vitest suite on Node, while bundling `@byok-sdk/bot-collaboration/host-kit` and `./rules` into the Worker. Splitting `./testing` brings the conformance vectors into the exact same `workerd`-bundleable tier as `./host-kit`.

## Repository Consumer Audit (Point-in-Time Snapshot @ `1e34771bf`)

Every repository file referencing `@byok-sdk/bot-collaboration/testing` outside generated/historical ledgers (`CHANGELOG.md`, `api-surface/*`, `docs/api-surface.md`, `docs/researches/*`, `packages/client/upgrade-history/*`, `scripts/release/upgrade-manifest/*`), scanned via `esbuild` (`verbatimModuleSyntax`) + `scripts/api-surface/module-scan.mjs` (`scanModule`) + `acorn.tokenizer` across static, type-only, namespace, re-export, dynamic `import()`, `require()`, and fenced Markdown / shell-heredoc JS snippets:

| Consumer Path | Imported Value / Type Symbols | Classification |
| --- | --- | --- |
| `deploy/runbooks/workers-acceptance.md` | `seedCollaboration` | Pure vector / fixture (doc snippet) |
| `packages/bot-collaboration/README.md` | `commitVectors` | Pure vector (doc snippet) |
| `examples/hosted-bot-collaboration-worker/src/two-devices.test.ts` | `seedCollaboration` | Pure vector / fixture |
| `examples/hosted-bot-collaboration-worker/src/worker.test-support.ts` | `seedCollaboration` | Pure vector / fixture |
| `examples/hosted-bot-collaboration-worker/src/worker.test.ts` | `seedCollaboration` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/binding.test.ts` | `seedCollaboration`, `SYNC_OPTIONS` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/cards.test.ts` | `CardCallSubject`, `cardCallVectors`, `seedCollaboration`, `SYNC_OPTIONS`, `SyncIntentRecord`, `VECTOR_NOW` | Pure vector |
| `examples/hosted-bot-collaboration/src/coalesce.test.ts` | `CoalesceSubject`, `coalesceVectors`, `seedCollaboration`, `SYNC_OPTIONS`, `SyncIntentRecord`, `VECTOR_NOW` | Pure vector |
| `examples/hosted-bot-collaboration/src/compaction.test.ts` | `seedCollaboration`, `SYNC_OPTIONS` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/delivery-contract.test.ts` | `DeliverySubject`, `deliveryVectors`, `FINAL_BODY`, `replyToken`, `seedCollaboration`, `SYNC_OPTIONS` | Pure vector |
| `examples/hosted-bot-collaboration/src/device-hold.test.ts` | `seedCollaboration`, `SYNC_OPTIONS`, `VECTOR_NOW` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/due.test.ts` | `seedCollaboration`, `SYNC_OPTIONS`, `VECTOR_NOW` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/entry.test.ts` | `seedCollaboration`, `SYNC_OPTIONS`, `VECTOR_NOW` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/homes.test.ts` | `HomeCalls`, `HomeSubject`, `homeVectors`, `seedCollaboration`, `SYNC_OPTIONS`, `SyncIntentRecord`, `VECTOR_NOW` | Pure vector |
| `examples/hosted-bot-collaboration/src/host-intents.test.ts` | `seedCollaboration`, `SYNC_OPTIONS` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/host-jobs.test.ts` | `seedCollaboration`, `SYNC_OPTIONS` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/inbound.test.ts` | `seedCollaboration`, `SYNC_OPTIONS`, `VECTOR_NOW` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/k8-entry.test.ts` | `commitVectors` | Pure vector |
| `examples/hosted-bot-collaboration/src/layout.test.ts` | `seedCollaboration` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/memory-subject.test-support.ts` | `CommitSubject`, `seedCollaboration`, `SeedTeam`, `VECTOR_NOW` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/messages.test.ts` | `seedCollaboration` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/reconcile.test.ts` | `seedCollaboration`, `SYNC_OPTIONS` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/retention.test.ts` | `RETENTION_NOW`, `RetentionSubject`, `retentionVectors`, `seedCollaboration`, `SYNC_OPTIONS` | Pure vector |
| `examples/hosted-bot-collaboration/src/routine-contract.test.ts` | `OccurrenceRow`, `RoutineSubject`, `routineVectors`, `SYNC_OPTIONS` | Pure vector |
| `examples/hosted-bot-collaboration/src/routines.test.ts` | `seedCollaboration`, `SYNC_OPTIONS` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/scheduler.test.ts` | `seedCollaboration`, `SYNC_OPTIONS` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/sealed-routines.test.ts` | `seedCollaboration`, `SYNC_OPTIONS` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/sender.test.ts` | `seedCollaboration`, `SYNC_OPTIONS` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/store.test.ts` | `CommitSubject`, `commitVectors`, `seedCollaboration`, `SeedTeam`, `SYNC_OPTIONS` | Pure vector |
| `examples/hosted-bot-collaboration/src/switch-export.test.ts` | `seedCollaboration`, `SYNC_OPTIONS`, `VECTOR_NOW` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/switch.test.ts` | `seedCollaboration`, `SYNC_OPTIONS`, `VECTOR_NOW` | Pure vector / fixture |
| `examples/hosted-bot-collaboration/src/sync.test.ts` | `CardSubject`, `cardVectors`, `seedCollaboration`, `SYNC_OPTIONS`, `SyncIntentRecord`, `SyncSubject`, `syncVectors` | Pure vector |
| `examples/desktop-bot-app/src/host/host.test.ts` | `ResultStubAdapter` | **Local Host** |
| `examples/desktop-bot-app/src/test/result-runtime.test-support.ts` | `ResultStubAdapter` | **Local Host** |
| `examples/desktop-bot-app/src/host/im-adapter/channel-contract.test.ts` | `openLTestHost`, `ResultStubAdapter`, `template`, `LTestHost`, `ResultStubSession` | **Local Host + pure (`template`)** |
| `scripts/release/pack-and-smoke.mjs:292` | *(comment only; runtime smoke reads `api-surface/entries.json`)* | Release smoke comment |

**Snapshot summary (`1e34771bf`):** 35 active import sites = **32 pure-only** + **3 local-Host** (100% confined to `examples/desktop-bot-app`). Notably, `policy` and `threadLifecycleVectors` have zero external repo consumers outside `packages/bot-collaboration` itself (`policy` is consumed internally by `l-test-host.test-support.ts`). Rather than pinning the `35 / 32 / 3` snapshot file count, `r10-testing-entry-closure.test.ts` enforces the durable invariants: every imported/re-exported symbol must exist on `dist/testing.d.ts`, and local Host symbols or whole-surface (`import * as`, `export * from`, `import()`, `require()`) edges are rejected outside `examples/desktop-bot-app/`.

## Concrete Recommendation & Cutover Checklist

**Decision:** Split `@byok-sdk/bot-collaboration/testing` in a dedicated authority-cutover PR **after PR #3366 merges** (so `examples/desktop-bot-app` has a single writer), with **no compatibility re-export** on `./testing`:

- Keep **`@byok-sdk/bot-collaboration/testing`** as the pure conformance vector and K4 fixture surface (`724,293 normalized B`, budget `~796,723 B`, `nodeBuiltins.forbidden: ['fs', 'path']`, `thirdParty: ['@cfworker/json-schema', 'zod']`).
- Add **`@byok-sdk/bot-collaboration/testing/host`** (`src/testing-host.ts` -> `dist/testing-host.js`) exporting `openLTestHost`, `ResultStubAdapter`, `ResultStubSession`, and `type LTestHost` (`3,672,122 normalized B`, budget `~4,039,335 B`), built in the same `tsup.config.ts` `entry` array so `splitting: true` preserves single-class `instanceof` identity across all six package entries.

### Cutover Checklist (post-#3366)

1. Confirm PR #3366 is merged and `examples/desktop-bot-app/**` has no active conflicting writer.
2. Create `packages/bot-collaboration/src/testing-host.ts` exporting `{ openLTestHost, ResultStubAdapter, ResultStubSession, type LTestHost } from './l-test-host.test-support.js'`, and remove that export line from `packages/bot-collaboration/src/testing.ts` (single authority; no re-export).
3. Add `src/testing-host.ts` to `packages/bot-collaboration/tsup.config.ts` `entry` and `packages/bot-collaboration/tsconfig.build.json` `files`; add `"./testing/host": { "types": "./dist/testing-host.d.ts", "import": "./dist/testing-host.js" }` to `packages/bot-collaboration/package.json` `exports`.
4. Author `@byok-sdk/bot-collaboration/testing/host` policy and tighten `@byok-sdk/bot-collaboration/testing` policy (`budgetBytes: 796723`, `thirdParty: ['@cfworker/json-schema', 'zod']`, `nodeBuiltins: { workspace: true, thirdParty: false, forbidden: ['fs', 'path'] }`) in `api-surface/entries.json`, then run `bun run check:api-surface -- --update` to update `api-surface/entries.json`, `api-surface/bot-collaboration.d.ts`, and `docs/api-surface.md`.
5. Migrate the 3 `examples/desktop-bot-app` files (`src/host/host.test.ts`, `src/test/result-runtime.test-support.ts`, `src/host/im-adapter/channel-contract.test.ts`; keeping `template` on `@byok-sdk/bot-collaboration/testing` in `channel-contract.test.ts`) and update `packages/bot-collaboration/README.md` + `scripts/release/pack-and-smoke.mjs:292` comment.
6. Record the breaking public entry split in the release upgrade manifest (`docs/releases/next/` / `scripts/release/upgrade-manifest/`) per release-train rules.
7. Simplify `r10-testing-entry-closure.test.ts` to assert the real `manifestEntries(root)` invariants on `@byok-sdk/bot-collaboration/testing` and `@byok-sdk/bot-collaboration/testing/host`, and run full required checks (`bun run build`, `bun run typecheck`, `bun run test`, `bun run check:api-surface`, `bun run check:version-authority`).

## Cutover Status (`#3381`)

Executed on branch `feat/3381-testing-host-subpath`: `openLTestHost`, `ResultStubAdapter`, `ResultStubSession`, and `type LTestHost` moved exclusively to `@byok-sdk/bot-collaboration/testing/host` (`src/testing-host.ts`), `./testing` tightened to the `host-kit` Worker envelope (`budgetBytes: 796723`, `forbidden: ['fs', 'path']`), all 3 `examples/desktop-bot-app` test imports migrated, and `r10-testing-entry-closure.test.ts` updated to assert the shipped `manifestEntries(root)` closures and both subpath consumer boundaries directly.
