# Antigravity worker-exit start failure live verification (#3252)

Date: 2026-12-16. SDK base: `6faa8ea07` (`main`, after PR #3282 merged; `release/0.55.0` candidate at `6fe741325`, vendoring OAR `0.154.0` at `packages/client/vendor/oar/6a14c78/`). Test and evidence work only — no production code, vendored OAR bytes, public API, or wire format changed.

## 1. Existing CI run audit

Before this verification, real `agy` legs ran after PR #3253 (`b5f29fdde`, OAR `0.154.0`) merged on 2026-12-15T07:21Z:

| Workflow / Ref | Run | Commit | Job | Real `agy` version | Result | Worker-exit path reached? |
| --- | --- | --- | --- | --- | --- | --- |
| PR #3253 (`chore/oar-0.154.0`) | `49457860982` | `23e90678e` | `runtime contract (agy, minimum)` (Linux) + `agy adapter against real agy on Windows` | `1.5.25` | Pass (16 passed, 5 skipped) | No (normal open/resume only) |
| Scheduled CI nightly (`main`) | `49567465997` | `c0e79273` | `runtime contract (agy, minimum)` (Linux) + `agy adapter against real agy on Windows` | `1.5.25` | Pass | No |
| Runtime contract nightly (`main`) | `49717287620` | `d5f20810` | `runtime contract (agy, latest)` (Linux) | `1.5.31` | Pass (16 passed, 5 skipped) | No |
| Release validation `workflow_dispatch` (`release/0.55.0`) | `49730097168` | `a1f1b97cb` | `runtime contract (agy, minimum)` (Linux) + `agy adapter against real agy on Windows` (all 74 jobs) | `1.5.25` | Pass (16 passed, 5 skipped) | No |
| Runtime contract nightly `workflow_dispatch` (PR #3282, merged at `6faa8ea07`) | `49756748575` | `e17666e11` | `runtime contract (agy, latest)` (Linux) | `1.5.32` | Pass (17 passed, 5 skipped) | `session/new` only (`startPreparedOperation`; skipped `1.5.25`, `session/list`, `session/resume`, and Daemon/Server Host readback) |

Note: `release/0.55.0` advanced from `a1f1b97cb` to `6fe741325` (including #3276, #3280, #3281, and #3283). Issue #3252 was closed at 2026-12-16T08:58:44Z referencing run `49756748575`, and PR #3282 merged into `main` at `6faa8ea07` (`2026-12-16T12:04:24Z`). This branch builds on `6faa8ea07` to cover `1.5.25` + `1.5.32`, all three open RPCs, process-tree reap, live + offline Daemon/Server Host readback, and the Phase-A Go startup wording race.

## 2. Triggerability and real binary behavior (`1.5.25` minimum vs `1.5.32` latest)

Tested locally on Linux `6.18.65` x86_64, Node `v24.22.3`, Bun `1.4.5`, against official checksum-verified archives installed via `scripts/ci/runtime-contract-install.mjs`, with loopback Gemini provider (zero external model spend, zero real credentials):

- **Minimum `agy 1.5.25`**: unpacked `antigravity` SHA-256 `f3eb9b40b736feb411c086e41f2bb314af91470c60d4fe1973125482f983e449`.
- **Latest `agy 1.5.32`**: archive SHA-512 `f6ad9a71…25545`, unpacked `antigravity` SHA-256 `810cd92324540c2299b72c291ff4fb10c2f688aa7cfbd4291be5ec030aec41a0`.

### Natural vs external trigger

As upstream OAR #1502 (`experiments/antigravity-worker-exit/README.md`) measured, lowering file-descriptor limits down to 16 still opens sessions normally, so no natural resource failure reproduces deterministically in CI. Triggering the path requires externally `SIGKILL`ing the per-session worker (`antigravity acp --worker`) spawned below the front process (`antigravity acp --dangerously-skip-permissions --process-per-session …`) while the target open RPC (`session/new`, `session/list`, or `session/resume`) is in flight and keeping the front process alive so it returns JSON-RPC `-32603`.

### Both `1.5.25` and `1.5.32` carry identical Go format strings

Inspecting both binaries confirms `1.5.25` does **not** predate the worker-exit wording — both `1.5.25` and `1.5.32` contain the exact same Go format templates:

- `Failed to start a %s process: %v` (`session/list`)
- `Failed to start a %s process for the session: %v` (`session/new`, `session/resume`)
- `The %s process serving this session exited unexpectedly` (once serving)
- `worker exited`

Live ACP probes confirmed all four worker-exit phases on both `1.5.25` and `1.5.32`:

| Phase | When `--worker` receives `SIGKILL` | Observed JSON-RPC `-32603` message (`1.5.25` & `1.5.32`) | OAR `0.154.0` `antigravityOpenFailure` | Host `failure.class` |
| --- | --- | --- | --- | --- |
| A | During startup, Go `cmd.Wait()` wins race against `initialize` RPC EOF (~17% of kills on `1.5.32`; also observed on `1.5.25`) | `Failed to start a Antigravity process[ for the session]: worker exited` | **Misses** (`null` — regex requires `: initialize: worker exited (code -32603)`) | `unknown` (`retryable: true`) |
| B | During startup, `initialize` RPC EOF wins race (~83% of kills) | `Failed to start a Antigravity process[ for the session]: initialize: worker exited (code -32603)` | **Matches** → `RuntimeFailureError('runtime_exited')` | `runtime_exited` (`retryable: true`) |
| C | After worker internal `initialize`, while serving `session/new` / `session/list` / `session/resume` | `The Antigravity process serving this session exited unexpectedly` | **Matches** → `RuntimeFailureError('runtime_exited')` | `runtime_exited` (`retryable: true`) |
| D | After `session/new` returns, during `session/set_config_option` (`model`) | `The Antigravity process serving this session exited unexpectedly` | **Misses** (`null` — `step !== "open"`, method not in `OPEN_METHODS`) | `unknown` (`retryable: true`) |

## 3. End-to-end Host start-failure projection (live verified)

When `antigravityOpenFailure` matches (Phases B and C), the full path through the SDK and embedded server is:

1. `antigravityOpenFailure` (`packages/client/vendor/oar/6a14c78/runtimes/antigravity/open-failure.ts`) returns `RuntimeFailureError('runtime_exited', boundedReason, { cause: { method, native } })`.
2. `openAcpRuntimeSession` (`shared/acp/session.ts:319-322`) kills the front process (`child.exitedOnItsOwn === false`) and redacts credentials while preserving `RuntimeFailureError`.
3. `AgyAdapter.start()` (`packages/client/src/adapters/antigravity/agy-adapter.ts:426`) closes the session and loopback Gemini proxy and calls `runtimeStartFailure(..., { classify: oarStartClassifier(acp), exitedOnItsOwn: false, runtime: 'agy' })`, producing `RuntimeExecutionFailure { phase: 'start', retry: 'retryable', failure: { class: 'runtime_exited' }, message }`.
4. `TaskRunner` (`packages/client/src/daemon/task-runner/offer-launch.ts:858-872`, `finish.ts:410-414`) projects `projectRuntimeBoundaryFailure(err, 'start')` (`contractViolation: false`) and sends wire envelope `task.fail` with `executor: { id: 'agy' }`, `retryable: true`, `failure: { class: 'runtime_exited' }`, and the redacted reason.
5. `@byok-sdk/server` (`packages/server/src/snapshot.ts:59-75`) projects `server.byok.tasks.get(taskId)` as `state: 'Failed'` with `result: { state: 'Failed', retryable: true, failure: { class: 'runtime_exited' }, reason }`. In `execution-core` (`packages/server/src/execution-core/core.ts:888`), `retryable: true` enters retry backoff when `retryFailures` is enabled; in desktop UI (`examples/desktop-bot-app/nsh-app/src/statusCopy.ts:74`), `runtime_exited` maps to `failure.runtime_exited`.

### Verbatim live captures from `agy.contract.ts`

Both `minimum 1.5.25` and `latest 1.5.32` ran the full `agy.contract.ts` suite (**18 passed | 5 skipped (23)** on each):

- **`agy 1.5.25` (`agy.workerExitStart`)**:
  - `session/new` (attempt 1): `RuntimeExecutionFailure { phase: "start", retry: "retryable", failure: { class: "runtime_exited" }, message: "Failed to start a Antigravity process for the session: initialize: worker exited (code -32603)" }`.
  - `session/list` (attempt 1): `RuntimeExecutionFailure { phase: "start", retry: "retryable", failure: { class: "runtime_exited" }, message: "Failed to start a Antigravity process: initialize: worker exited (code -32603)" }`.
  - `session/resume` (attempt 2): attempt 1 hit Phase A (`"Failed to start a Antigravity process for the session: worker exited"` → `unknown`), logged in `shortWordingObserved`; attempt 2 hit Phase B → `RuntimeExecutionFailure { phase: "start", retry: "retryable", failure: { class: "runtime_exited" }, message: "Failed to start a Antigravity process for the session: initialize: worker exited (code -32603)" }`. All observed front and pre-existing `session/list` worker PIDs exited cleanly (`expectProcessNotLive`).
- **`agy 1.5.25` (`agy.workerExitHost` through real `createDaemonWithAdapters` + `startRealServer`)**:
  - `hostResult`: `{"state":"Failed","reason":"Failed to start a Antigravity process for the session: initialize: worker exited (code -32603)","retryable":true,"failure":{"class":"runtime_exited"}}`
  - `deviceTerminal`: `task.fail` with `executor: { id: "agy" }`, `retryable: true`, `failure: { class: "runtime_exited" }`.
- **`agy 1.5.32` (`agy.workerExitStart` + `agy.workerExitHost`)**:
  - All 3 open methods (`session/new`, `session/list`, `session/resume`) and the real `Daemon` + `Server` Host readback passed on attempt 1 with the exact same `retryable: true`, `failure: { class: "runtime_exited" }` shape and zero surviving processes.

## 4. Follow-up findings for upstream OAR (`botiverse/oar`)

Do not duplicate Antigravity error regexes inside `AgyAdapter` (single source of truth stays in upstream OAR's `runtimes/antigravity/open-failure.ts`). Two concrete gaps were observed live and should be fixed upstream in `botiverse/oar` and pulled in on the next OAR bump:

1. **Phase A short startup wording (~17% Go `cmd.Wait()` race on `1.5.25` and `1.5.32`)**: `WORKER_EXITED` in `runtimes/antigravity/open-failure.ts:16` should also match `^Failed to start a Antigravity process(?: for the session)?: worker exited$` (in addition to `: initialize: worker exited (code -32603)`). Without this, real early worker deaths fall back to `failure.class: 'unknown'`, and single-shot killer tests like PR #3282 (`6faa8ea07`) will flake in nightly CI.
2. **Phase D worker death during model configuration (`session/set_config_option`)**: `antigravityOpenFailure` ignores `step === "model"`, so a worker death between `session/new` and model confirmation falls back to `unknown` rather than `runtime_exited`.

## 5. CI verification commands

After merging onto the target branch:

- PR / targeted CI automatically runs `runtime contract (agy, minimum)` on Linux (`1.5.25`, now covering `agy.workerExitStart` and `agy.workerExitHost`).
- Manual nightly dispatch on `latest` (`1.5.32+`):
  ```sh
  gh workflow run runtime-contract-nightly.yml -R aimpact-inc/byok-sdk --ref <branch>
  ```
- Exact-SHA release validation on `release/0.55.0` (or `main`):
  ```sh
  gh workflow run ci.yml -R aimpact-inc/byok-sdk --ref release/0.55.0 -f release_sha=<40-char-sha>
  ```
