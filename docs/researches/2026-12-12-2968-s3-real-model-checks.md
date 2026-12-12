# S3 real-model checks of the gen-ui surfaces (ADR-068 S3)

- **Date**: 2026-12-12
- **Tracking**: [#2974](https://github.com/aimpact-inc/byok-sdk/issues/2974) under [#2968](https://github.com/aimpact-inc/byok-sdk/issues/2968). The integration under test is [#2975](https://github.com/aimpact-inc/byok-sdk/issues/2975) / PR #3124.
- **Baseline**: [2026-12-04 D13 checks](2026-12-04-d13-real-model-checks.md) §13.1 (rates), §15 (patch) and §16 (id-free discovery).
- **Scoring**: fixed before the runs in the #2968 decision comment of 2026-12-12 (desktop values, bridge bytes, six gates).

## 1. What ran

**Host trees.**

| Dataset | Host tree | Harness |
| --- | --- | --- |
| Main (§3) | #3124 head `27c92e6fa` (`@aimpact-inc/gen-ui-host` 0.1.2, `@aimpact-inc/fin-ui-spec` 0.3.0). Workspace packages built from it; `3fc453a37..27c92e6fa` changes no package. | `b40065520` (claude, Pi round 2, Pi fresh-session round 2); `28c54ff12` (codex; differs from `b40065520` only by exporting `discoveryChecks`); `9a35c9c32` (Pi round 1 main runs, before the settle wait of §2) |
| Targeted rerun (§5) | #3124 head `ac4e0b349` merged into the branch (`7ec841af9`), packages rebuilt | `1a92231c0` |

**Engines.** Each through the owner's own login, as the owner decided on 2026-12-11.

| Engine | Version | Model | Notes |
| --- | --- | --- | --- |
| claude | Claude Code 2.1.346 | `opus` (Claude Code default) | §13.1 ran `opus` on Claude Code 2.1.337 |
| codex | codex-cli 0.177.3 (upgraded from 0.174.0 with the owner's approval; the adapter requires 0.175.0) | `gpt-6.2-sol`, reasoning `medium` from the user config | §13.1 ran reasoning `high`. The user's `cua-driver` MCP server was commented out of `~/.codex/config.toml` for these runs and restored byte for byte after each: its name collides with the desktop Host's own effects toolset (`codex_mcp_server_name_collision`), fixed in #3134 / PR #3136 |
| pi | 1.9.1 | `google-ai-ultra/gemini-4-neon` | The owner approved a temporary `defaultProvider`/`defaultModel` switch; restored and verified after each pass. §13.1 ran `magpie/group/deepseek-v4.1-flash`, so Pi compares across models |

**Scenarios.** `scenarios.json` revision 3, unchanged: `single-subject`, `two-subjects`, `dashboard-extension` (Turn 2 names no report id). Each engine ran two rounds in `en` and `zh-Hans`, then the fresh-session variant of `dashboard-extension` (§2) once per round.

**Desktop values and bridge bytes.** Decided before the runs and unchanged: 8 Host-bound blocks per report, 8 new bindings per Turn, 4 patches per Turn. `tools/list` entry bytes: `render_widget` 18,722, `compose_report` 7,380, `patch_report` 1,844, `read_report` 390.

| `thread.report` answer, compact JSON | `27c92e6fa` | `ac4e0b349` |
| --- | ---: | ---: |
| `dashboard-extension` after Turn 2 (5 blocks, narrative) | 5,603 B | 5,898 B |
| 8 largest fixture blocks (the cap) | 15,059 B | 15,471 B |
| Largest real report in the runs | 13,614 B (Pi) | 12,063 B (Pi) |

`ac4e0b349` adds `summary` and one `<bindingName>@<digest>` reference per ready block to the answer. Every value stays under `maxPayloadBytes` (65,536 B).

## 2. Harness changes found necessary by the runs

- **Effects runner loader.** The harness started the desktop effects runner child with plain Node, which cannot load the Host sources (parameter properties). Pi probes every reader toolset at preparation and declined every Turn (`required MCP toolset server "agent-browser" could not be observed`). claude does not probe that way and ran. The child now gets the same esbuild loader (`ts-hooks.mjs`). Earlier runs were discarded and every engine reran on the fixed harness.
- **Runtime disposal between Turns.** K8 concludes a Turn before the daemon disposes its runtime. The agent-home execution lease lasts until then. A Turn 2 sent within that window was declined (`Agent session already has an active execution lease`). The harness now waits for `whenTaskSettled` of each task, up to 120 s, before the next Turn. Measured waits were 0–0.9 s, and every wait settled. Pi round 1 main runs (`9a35c9c32`) ran before this wait; Pi was never declined, because its runtime disposes within 0.1 s. No user can send in that window after reading a reply.
- **Refused send.** A `thread.send` refusal is recorded as the Turn's result (`send_refused`) and ends the scenario; it no longer crashes the run. The thread's K8 state is recorded after each Turn.
- **Discovery route.** Each later Turn records how it found the report: `listed` (`read_report` without an id), `session_memory` (an id the prompt does not give, from its resumed engine session, without a listing) or `none`. Only `listed` passes gate 3.
- **Fresh-session variant.** `--fresh-session` closes and reopens the thread before each later Turn. A reopened thread drops its engine session (ADR-057 D4) and keeps its reports, so Turn 2 can find the report only through `read_report`. This is also the app's own path after a thread is resolved: the conversation offers Reopen.
- **No refusal token.** Figure refusals are scored by code and by whether the model's next attempt at the same surface was accepted: the next `render_widget` of the same component, the next `compose_report`, or the next `patch_report` of the same report. A Turn renders several cards, so the next `render_widget` alone is often a different card. Parsing gen-ui's message text is gone (#3124 `62de88311`).

## 3. Main dataset results (`27c92e6fa`)

Gate 1 counts a Turn as formed when it creates a report or raises an existing report's rev. Gate 2 counts Host refusals over `render_widget` + `compose_report` + `patch_report` calls.

| Engine | Locale | Formed / Turns | Formed, excluding `send_refused` | Gate 1 threshold | Refused / calls | Gate 2 threshold |
| --- | --- | --- | --- | --- | --- | --- |
| claude | en | 7 / 8 | 7 / 7 | 8 / 8 | 3 / 35 = 0.09 | ≤ 0.09 |
| claude | zh-Hans | 6 / 8 | 6 / 6 | 8 / 8 | 2 / 31 = 0.06 | ≤ 0.09 |
| codex | en | 6 / 8 | 6 / 6 | 7 / 8 | 8 / 32 = 0.25 | ≤ 0.49 |
| codex | zh-Hans | 6 / 8 | **6 / 7** (Turn 1 without a report, §4.3) | 7 / 8 | 12 / 42 = 0.29 | ≤ 0.49 |
| pi | en | 8 / 8 | 8 / 8 | 8 / 8 | 6 / 48 = 0.13 | ≤ 0.25 |
| pi | zh-Hans | 8 / 8 | 8 / 8 | 8 / 8 | 4 / 46 = 0.09 | ≤ 0.25 |

The fresh-session variant runs only `dashboard-extension`, which has more patching than the other scenarios, so its ratios are not directly comparable with the thresholds: claude formed 8 / 8 and was refused 7 / 42 = 0.17, codex 7 / 8 and 0.21, Pi 8 / 8 and 0.10. The main dataset's own `dashboard-extension` runs, resumed and fresh together, were refused at claude 0.13, codex 0.25 and Pi 0.12. The baseline's `dashboard-extension` runs (§15.2) were refused at claude 3 / 20 = 0.15, codex 5 / 21 = 0.24 and Pi 3 / 22 = 0.14, counting every call of the three tools as S3 does.

Gates 3–6 over the same runs:

| Engine | Turn 2 on the resumed path (4 runs) | Turn 2 in the fresh-session variant (4 runs) | Raw-value keys in `read_report` | Cited texts resolved | Driven single-block retry |
| --- | --- | --- | --- | --- | --- |
| claude | 1 found via session memory, edited in place; 3 `send_refused` | 4 / 4 listed and edited in place; added bindings ready 4 / 4 | none in 12 / 12 runs | 61 / 61 | 12 / 12 runs, 47 retries, no model call |
| codex | 3 `send_refused`; 1 listed but composed a new report because Turn 1 formed none | 3 / 4 listed and edited in place, added bindings ready 3 / 4; the fourth listed, found no report (Turn 1 formed none) and composed one | none in 12 / 12 | 37 / 37 | 12 / 12, 41 retries |
| pi | 2 / 4 listed and edited in place; 2 found via session memory and edited in place; added bindings ready 4 / 4 | 4 / 4 listed and edited in place; added bindings ready 4 / 4 | none in 12 / 12 | 62 / 62 | 12 / 12, 56 retries |

Every retry answered the current rev and left the stored record and the thread items unchanged: no gen-ui `modelCalls`/`turnsOpened` change and no Turn started. Every recorded block was ready, so this is the ready-block path; the desktop `rerun` is `unavailable`, and `reports.test.ts` covers the rerun path. The four deterministic cases (cited narrative, patch adding a binding, stale `baseRev` refused with `currentRev` and the report unchanged, filter-hidden unsupported number) pass on both trees.

### 3.1 Refusals by code

All datasets together (main, fresh-session, targeted rerun). The rate is over that tool's calls.

| Engine | Code (rule) | Count | Rate |
| --- | --- | ---: | ---: |
| claude | `WIDGET_INVALID` (`unsupported_number`) | 13 | 13 / 108 `render_widget` = 0.12 |
| claude | `REPORT_NARRATIVE_UNSUPPORTED_NUMBER` | 2 | 2 / 22 `compose_report` = 0.09 |
| claude | `REPORT_SPEC_INVALID` (`schema`) on `patch_report` | 2 | 2 / 16 |
| claude | `REPORT_PATCH_INVALID` (`path_not_found`) | 1 | 1 / 16 |
| codex | `REPORT_SPEC_INVALID` (`schema`, `depth`) on `compose_report` | 21 | 21 / 41 = 0.51 |
| codex | `SNAPSHOT_REF_AMBIGUOUS` | 5 | 5 / 93 `render_widget` |
| codex | `WIDGET_INVALID` (`unsupported_number`) | 4 | 4 / 93 |
| codex | `SNAPSHOT_REF_UNRESOLVED` | 1 | 1 / 93 |
| codex | `REPORT_PATCH_INVALID` (`schema`) | 2 | 2 / 8 |
| pi | `WIDGET_INVALID` (`unsupported_number`) | 16 | 16 / 120 `render_widget` = 0.13 |
| pi | `REPORT_SPEC_INVALID` (`schema`) on `patch_report` | 2 | 2 / 15 |

**Figure refusals (`evidence_unsupported`).** 35 in all: claude 15, codex 4, Pi 16. Two pairings were scored over the same records:

- The next call of the same tool in the Turn (the rule published before the runs): accepted in 35 of 35.
- The next attempt at the same surface: the next `render_widget` of the same component, the next `compose_report`, or the next `patch_report` of the same report. Accepted in 35 of 35.

The second is the measure of a one-retry fix, because a Turn renders several cards and the next `render_widget` is often another card. Both agree, so every figure refusal was fixed in one retry.

- All 33 card refusals (`WIDGET_INVALID`, `unsupported_number`, at `/props`) were a period count in a card title: "近 60 個交易日", "Last 60 Sessions", "60-Session ...". The retry dropped the count ("近期", "Daily closing price").
- claude's two report refusals were a rescaled figure in a narrative: "約 139 億港元" for revenue the block shows as 13,900 HKD million.
- §13.2 kept this rule for period counts in cited text. gen-ui now applies it to card titles too, which is where every engine hit it.

**Engine-side argument errors** stopped before the Host. These are not counted as refusals.

- Pi: 20 `compose_report` calls without the constant `schemaVersion: "dynamic_report.v1"`, about one per run. Some also had an unknown element type or a title or body over its limit. Each was followed by a valid call.
- claude and codex: none.
- No codex Turn ended in a content-filter refusal: every codex Turn concluded `replied` or `send_refused`, and no codex log or record mentions a filter or policy refusal.

## 4. Findings

### 4.1 Executor threads resolve themselves (claude, codex)

claude and codex often end a Turn with K8's `resolve_thread`, which closes their executor thread. In the main dataset the thread was closed after Turn 1 in 3 of 4 claude and 3 of 4 codex `dashboard-extension` runs. The Turn 2 send was then refused (`thread_closed`). Pi never resolved its thread.

- **Not in the baseline.** `resolve_thread` and per-thread engine sessions came with #2893 (2026-12-08), after §13 (2026-12-06) and §16 (2026-12-07). The executor guidance says "Use resolve_thread with this thread's id when the task is complete and no follow-up is needed", and the models follow it.
- **What did not change.** The prompts (scenarios revision 3) and the claude model (`opus`) are the same. The gen-ui tool descriptions changed since the baseline (`compose_report` and `patch_report` rewritten, one `render_widget` fallback sentence), but no tool text mentions resolving or closing a thread.
- **Unrelated to gen-ui.** In the app the conversation offers Reopen, and the follow-up then runs in a fresh session. That is the fresh-session variant, which passed.

### 4.2 Resumed sessions find the report without listing it

On the resumed path a model may reuse the report id from its own session (claude once, Pi twice) and patch the report correctly without `read_report {}`. This is real product behavior since #2893, but it does not test discovery. It is scored as `session_memory`, not as a pass. In the fresh-session variant every engine listed first: 11 / 12 listed and edited in place. The twelfth (codex) listed after a Turn 1 that formed no report.

### 4.3 codex Turn 1 without a report

Twice (main `zh-Hans` round 1, fresh `en` round 2), codex got `SNAPSHOT_REF_AMBIGUOUS` on `render_widget` and ended Turn 1 promising a retry, without a report. §13.1 had the same class once (8 refused snapshot references, no report). This is snapshot lookup in the desktop Host's observation index (`src/host/widgets/snapshot.ts`, unchanged between main and `27c92e6fa`), not gen-ui admission, and not new in #3124. In both cases Turn 2 then listed, found no report and composed one. It is the only cause of a codex Turn without a surface other than §4.1, and it puts codex `zh-Hans` below its gate 1 threshold even with §4.1 excluded.

### 4.4 Model differences

- **claude.** Fewest calls and refusals. Its refusals were the title period count, two rescaled narrative figures and three patch argument errors. It resolves its thread most often.
- **codex.** Most refusals: half its `compose_report` calls broke the layout schema (hyphenated ids, depth). They were all fixed on retry, the same class as §13.3. Reasoning ran at `medium` here against `high` in §13.1.
- **Pi on gemini-4-neon.** Every Turn formed a surface. It most often omits the constant `schemaVersion`, which Pi itself rejects before the Host. It never resolves its thread.

### 4.5 Comparison with the 2026-12-04 baseline

| Engine | §13.1 formed | S3 formed (main, all Turns) | §13.1 refusal ratio | S3 refusal ratio (main) |
| --- | --- | --- | --- | --- |
| claude | 8 / 8 | 13 / 16 (13 / 13 excluding `send_refused`) | 4 / 44 = 0.09 | 5 / 66 = 0.08 |
| codex | 7 / 8 | 12 / 16 (12 / 13) | 33 / 67 = 0.49 | 20 / 74 = 0.27 |
| pi | 8 / 8 | 16 / 16 | 15 / 59 = 0.25 | 10 / 94 = 0.11 |

§16 found id-free discovery in 6 / 6 runs, on fresh-per-Turn sessions. The fresh-session variant found it in 11 / 12; the twelfth (codex) had no Turn 1 report to find.

## 5. Targeted rerun on `ac4e0b349`

`27c92e6fa..ac4e0b349` touches paths S3 exercises:

- `thread.report` adds `summary` and `items`.
- `applyReportSpecPatch` copies without `structuredClone`.
- `task-mcp-observations.ts` flips the default exposure of an observed server. This comes from main, #3130.
- Widget view items carry `component`.

The rerun ran `dashboard-extension` once per engine in `en` and `zh-Hans`, on the resumed path and in the fresh-session variant.

| Engine | Formed | Turn 2 | Refused / calls | Main dataset, same scenario |
| --- | --- | --- | --- | --- |
| claude | 8 / 8 | resumed 2 / 2 listed (no self-resolve this time); fresh 2 / 2 listed; added bindings ready 4 / 4 | 6 / 38 = 0.16 | 8 / 63 = 0.13 |
| codex | 6 / 8 | resumed 2 `send_refused` (thread resolved); fresh 2 / 2 listed, added bindings ready 2 / 2 | 5 / 29 = 0.17 | 16 / 65 = 0.25 |
| pi | 8 / 8 | resumed 2 / 2 listed; fresh 2 / 2 listed; added bindings ready 4 / 4 | 4 / 41 = 0.10 | 10 / 82 = 0.12 |

No raw-value key; all cited texts resolved; every driven retry unchanged; the deterministic cases pass. The refusal codes are the classes of §3.1, and no new code appeared. The rerun matches the main dataset.

## 6. Follow-ups

- **Executor self-resolve, #3144.** An executor thread that resolves itself after one Turn turns a natural follow-up into a refused send until the user reopens it (§4.1). #3144's post-merge real-model check re-scores gate 1 and the in-place Turn 2 edit on the resumed path for claude and codex.
- **Card title period counts, #3148.** Every engine wrote "last 60 sessions" into a price or relative-performance card title and was refused once (§3.1). A steer in the `render_widget` description, or an exemption for a period count that matches the bound series length, would remove the most common figure refusal.
- **codex snapshot ambiguity, #3147.** codex fetches the same dataset twice and then cannot reference either result unambiguously (§4.3). The rate is 2 of 20 codex Turn 1s here and 1 of 16 in the baseline (§13–§16). The `snapshotRef` schema, its description and the ambiguity rule are unchanged since §13.
- **`cua-driver` name collision** with a user's own codex MCP server: #3134 / PR #3136.

## 7. Reproduce

```sh
bun run build                                    # at the repo root
cd examples/desktop-bot-app
node scripts/report-checks/run.mjs probe --out <dir>
node scripts/report-checks/run.mjs --engine claude --execute --out <dir> --locale en --locale zh-Hans --label round=1
node scripts/report-checks/run.mjs --engine claude --execute --out <dir> --fresh-session --scenario dashboard-extension --locale en --locale zh-Hans
```

The records are local, under `_ops/report-checks/s3/` (git-ignored).

## 8. Replay of the dashboard checks after the S3 decision

The [S3 decision](https://github.com/aimpact-inc/byok-sdk/issues/2968#issuecomment-7646782568) distinguishes an ordinary follow-up from discovery after a fresh start. The harness now reports both. The original discovery count stays available. Replaying the 36 existing dashboard records through the revised scoring code gave these results.

| Host tree | Engine | Resumed edits | Fresh discovery |
| --- | --- | ---: | ---: |
| 27c92e6fa | Claude | 1/4 | 4/4 |
| 27c92e6fa | Codex | 0/4 | 3/4 |
| 27c92e6fa | Pi | 4/4 | 4/4 |
| ac4e0b349 | Claude | 2/2 | 2/2 |
| ac4e0b349 | Codex | 0/2 | 2/2 |
| ac4e0b349 | Pi | 2/2 | 2/2 |

Both measures require a completed reply, a complete observation, a successful patch on the original report at the resulting higher revision, no composition or new report, and new bindings that are all ready. A missing follow-up counts as a failure. Fresh discovery also requires an ID-free prompt and a successful listing containing the target before the first read or patch naming it. The three direct edits from session memory count only as edits. The original discovery verdicts are unchanged across all 36 records.

These are historical results. The conditional check after #3144 and the model comparisons for #3147 and #3148 still require new runs on the corresponding builds.
