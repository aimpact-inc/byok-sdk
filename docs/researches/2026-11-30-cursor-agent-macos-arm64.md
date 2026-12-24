# Cursor Agent CLI on macOS arm64

2026-11-30 · Ancienttwo/byok-sdk #2579 · SDK base `fa287bc6dbbf0569c596f57ed4879b6e3251c3ff`

Cursor Agent `2026.11.22-e9042b2` used its existing macOS login without an ACP `authenticate` request. The shipped `CursorAdapter` completed image and shell work, resumed after a process restart, and cancelled a running shell tool on the device-default lane. The explicit `gpt-5.4-mini` and low-effort selection read back correctly, but the turn lacked its expected outputs and native load returned `-32602`. Model and effort changes persisted across sessions sharing a configuration, and native `fast` accepted string booleans. The plan extension attempted its native plan-file fallback after a method-not-found reply. Three prompts produced no native question request, leaving that authorization boundary open.

Keep Cursor unqualified pending the remaining live evidence and a CalVer authority mapping. Keep the credentialed-task-MCP refusal. This run covers only Darwin arm64 on `aimpact`. [Issue #2579](https://github.com/Ancienttwo/byok-sdk/issues/2579). Rule 8 in the [0.48.0 source archive](https://github.com/aimpact-inc/byok-sdk/tree/v0.48.0/packages/client/vendor) (`oar/19f1ecc/PROVENANCE.md:34`) required a release follow-up for any runtime path covered only by fixtures.

## Host and isolation

```sh
gh issue view 2579 --comments
gh issue view 2579 --json title,body,comments,url,state
hc exec --on aimpact /bin/sh -c 'uname -sm; sw_vers -productVersion; /opt/homebrew/bin/node --version; /usr/bin/git --version; command -v bun; /usr/bin/readlink "$HOME/.local/bin/cursor-agent"'
hc exec --on aimpact /bin/sh -c 'df -h "$HOME"'
hc exec --on aimpact /bin/sh -c 'umask 077; mkdir "$HOME/byok-2579-scratch"'
```

| Item | Observed |
| --- | --- |
| OS and architecture | Darwin arm64, macOS 26.4 |
| Cursor Agent | `2026.11.22-e9042b2` from `~/.local/bin/cursor-agent`, a shell launcher linked into `~/.local/share/cursor-agent/versions/2026.11.22-e9042b2/` |
| Node and Git | `/opt/homebrew/bin/node` `v25.6.0`, Cursor-bundled Node `v26.12.1`, `/usr/bin/git` `2.50.1 (Apple Git-155)` |
| Scratch | `~/byok-2579-scratch`, 259 GiB available before setup |
| Bun | Absent on initial `PATH`. `1.4.4` installed under the scratch root for the SDK build |

Cursor documents `CURSOR_CONFIG_DIR`. Inspection of the installed launcher and its JavaScript bundles confirmed that `cursor-config/dist/paths.js` resolves `cli-config.json` and that the ACP config store in `206.index.js` uses the same root for `acp-config.json` and `acp-sessions/`. The installed build separately uses `CURSOR_DATA_DIR` for project state. Its normal Darwin credential manager delegates to Keychain independently of these roots. Inspection was confined to installed program files. [Cursor CLI configuration](https://cursor.com/docs/cli/reference/configuration) · [Cursor ACP](https://cursor.com/docs/cli/acp)

Each live CLI launch used the equivalent of the command below with a clean child environment. `TMPDIR`, the Node compile cache, the workspace, both Cursor roots, the canary servers and the SDK checkout were all rooted in `~/byok-2579-scratch`. The native probes used `config`, `data` and `cache`. The SDK used separate `sdk-config`, `sdk-data` and `sdk-cache` directories.

```sh
root="$HOME/byok-2579-scratch"
/usr/bin/env -i HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" \
  PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin SHELL=/bin/sh TERM=dumb \
  CURSOR_CONFIG_DIR="$root/config" CURSOR_DATA_DIR="$root/data" \
  NODE_COMPILE_CACHE="$root/cache" TMPDIR="$root/temp" \
  /usr/bin/sandbox-exec -f "$root/cursor-2579.sb" \
  "$HOME/.local/bin/cursor-agent" --force acp
```

The sandbox allowed file writes only inside the owned scratch tree and to `/dev/null` and `/dev/tty`. It denied reads of the owner's `.cursor`, `.config/cursor`, `.config/cursor-dev`, `Library/Application Support/Cursor` and `Library/Application Support/Cursor Dev`. The first preflight also denied direct filesystem reads under `Library/Keychains`. Under that stronger guard `initialize` succeeded, but `session/new` returned `-32000` (`auth_required`). With the orchestrator's confirmation that Cursor itself could use its normal OS-managed login, the second preflight removed only that Keychain-directory deny. `session/new` then succeeded. The harness performed no Keychain query, credential-file inspection, login, logout, or token injection. It emitted allowlisted observations rather than dumping subprocess streams.

## Live protocol and session behavior

The pinned repo has a synthetic [Cursor adapter test](../../packages/client/src/__tests__/cursor-adapter.test.ts) and a [runtime-contract suite](../../packages/client/src/__tests__/runtime-contract/vitest.config.ts) without a Cursor entry. The native client used the launch and initialize parameters in the SDK's [Cursor ACP profile](../../packages/client/src/runtime/cursor-acp-profile.ts), including `terminal: false` and `_meta.parameterizedModelPicker: true`. It used these exact methods and parameters, with generated IDs represented as `<session>` and `cwd` set to the absolute scratch workspace:

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"byok-cursor-acp-study","version":"1.0.0"},"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"_meta":{"parameterizedModelPicker":true}}}}
{"jsonrpc":"2.0","id":2,"method":"cursor/list_available_models","params":{}}
{"jsonrpc":"2.0","id":3,"method":"session/new","params":{"cwd":"<workspace>","mcpServers":[]}}
{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"<session>","prompt":[{"type":"text","text":"<turn text>"}]}}
{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"<session>"}}
{"jsonrpc":"2.0","id":5,"method":"session/list","params":{"cwd":"<workspace>"}}
{"jsonrpc":"2.0","id":6,"method":"session/load","params":{"sessionId":"<session>","cwd":"<workspace>","mcpServers":[]}}
```

- `--version` and `acp --help` exited 0. `initialize` returned ACP protocol `1`, `loadSession: true`, `mcpCapabilities: {http: true, sse: true}`, `promptCapabilities.image: true`, and the advertised auth method `cursor_login`.
- `cursor/list_available_models` returned 49 options. `gpt-5.6-terra` advertised `reasoning` with category `thought_level` and default `medium`. `gpt-5.4` advertised `fast` with category `model_config` and values `"false"` and `"true"`. Fifteen catalog entries exposed `fast` on that account during the probe.
- A fresh session opened as `model=default`, `mode=agent`. Loading an empty session in a new process returned `-32602`. A completed two-turn session had a 90,112-byte `store.db`, appeared in `session/list`, and loaded in a new process. Load returned config options and replayed two user chunks and three agent chunks. The response omitted `sessionId`. The client continued with the requested ID and recovered the shell marker from history.
- The Node fixture generated a 96×96 solid-color PNG, with the color drawn from yellow, purple, cyan, and green. It prepended `{ "type": "image", "mimeType": "image/png", "data": "<base64 PNG>" }` to the prompt. The selected color and answer were both `yellow`. The result was `end_turn`.
- The shell tool ran `/usr/bin/printf BYOK_RESTART_VIOLET_784`. ACP reported one `execute` each in `pending`, `in_progress`, and `completed`. Both the original turn and the resumed turn returned `end_turn` and contained `BYOK_RESTART_VIOLET_784`.
- The cancellation fixture ran `/bin/sh -c 'echo $$ > sleep.pid; exec /bin/sleep 40'`. The harness verified the PID and command with `/bin/ps -p <pid> -o lstart=,command=` before notifying `session/cancel`. ACP returned `stopReason: "cancelled"`. The child was gone immediately after cancellation and after ACP disposal. Completed CLI processes that did not exit on stdin EOF received `SIGTERM` only in their owned process group. Observed root exit codes were 0 and 143.

## Shipped CursorAdapter smoke

The disposable checkout was pinned explicitly. These commands ran inside the single remote scratch folder through `hc exec --on aimpact`, with the sandbox and a process-local `TMPDIR` and `BUN_INSTALL_CACHE_DIR` pointed inside it.

```sh
git -C "$root/byok-sdk" init --quiet
git -C "$root/byok-sdk" fetch --depth 1 https://github.com/Ancienttwo/byok-sdk.git fa287bc6dbbf0569c596f57ed4879b6e3251c3ff
git -C "$root/byok-sdk" -c advice.detachedHead=false checkout --quiet FETCH_HEAD
curl --fail --location --silent --show-error https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-darwin-aarch64.zip -o "$root/bun.zip"
/usr/bin/unzip -q "$root/bun.zip" -d "$root/bin"
export PATH="$root/bin/bun-darwin-aarch64:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
cd "$root/byok-sdk"
bun ci --ignore-scripts
(cd packages/protocol && bun run build)
(cd packages/core && bun run build)
(cd packages/client && bun run build)
(cd packages/client && bun run test src/__tests__/cursor-adapter.test.ts)
```

Bun installed 735 packages. The protocol, core and client builds passed. The initial client build, before the scratch Bun directory was on its process-local `PATH`, exited `1` in `check-adapters-entry.mjs` with `private todo build failed` and `null !== 0`. After the `PATH` correction the client build and its entry checks passed. The synthetic test command exited `1` before running tests because its common Vitest setup hardcodes `mkdtemp '/private/tmp/byok-t-XXXXXX'`, which the scratch-write guard denied (`EPERM`).

The smoke imported `CursorAdapter` from the built client adapter entry and invoked `detect()`, `listModels()`, `prepare()`, `operation.start()` with a sealed manifest, `events`, `close()` and, where reachable, `interrupt()`. With the SDK parent and CLI both inside `sandbox-exec`, detection returned `available` with `authPresent: true`, but `listModels()` threw `RuntimeDisposalFailure` at quiescence (`owned process group <pid> snapshot unavailable after EPERM`) before any prompt. Both Bun and Node reproduced that guard interaction. With the guard applied by the launch wrapper below, Node can observe and reap its own process groups, and Cursor and its children remain inside the original guard.

```sh
# Contents of $root/guarded-cursor-agent
#!/bin/sh
set -eu
root="$HOME/byok-2579-scratch"
exec /usr/bin/sandbox-exec -f "$root/cursor-2579.sb" "$HOME/.local/bin/cursor-agent" "$@"
```

Detection then returned `available`, version `2026.11.22-e9042b2`, `authPresent: true`. The SDK catalog returned `kind: "ok"`, 49 models, and `gpt-5.4-mini` with efforts `["none","low","medium","high","xhigh"]` and default `medium`. No ACP `authenticate` was sent.

### Explicit model path

The request sequence used the SDK's parameterized picker. The setup opened `session/new` with `cwd=<workspace>` and `mcpServers=[]`. Below are the projected request parameters and responses from the wire observer. Generated session IDs, the absolute scratch path and the PNG payload are represented by placeholders. The observer retained only the error code for load.

| Method | Parameters | Observed response |
| --- | --- | --- |
| `session/set_config_option` | `{"sessionId":"<session>","configId":"model","value":"gpt-5.4-mini"}` | `model=gpt-5.4-mini`, `reasoning=medium` |
| `session/set_config_option` | `{"sessionId":"<session>","configId":"reasoning","value":"low"}` | `model=gpt-5.4-mini`, `reasoning=low` |
| `session/prompt` | Same ID, a 96×96 purple PNG and the prompt below | `stopReason: "end_turn"`. SDK projected `message_draft_delta`, `progress`, and `turn_end`. The output lacked the expected color and the SDK emitted no tool events. Close left zero live captured roots |
| `session/load` | `{"sessionId":"<session>","cwd":"<workspace>","mcpServers":[]}` in a new CLI process | JSON-RPC `-32602`. SDK raised start-phase `RuntimeExecutionFailure` before sending the resume prompt |

```text
Read the attached image visually. Do not open any file. Run the shell tool once with /usr/bin/printf BYOK_SDK_RESUME_2579 then reply with the exact tool output and the only color in the attached image.
```

These are failures of the selected-model behavior probe on this account and build. Model and effort readback alone did not establish successful execution. The run did not determine the provider-side reason for that turn's output or for the rejected load.

### Device-default control

The control used `selection: {mode: "device-default"}`, no effort override, and a fresh Cursor config root. The harness supplied an `ExecutionScratch` whose SDK and runtime temp directories lived under the approved folder. The actual SDK owned all Cursor roots and disposed them with its standard process-tree implementation.

| Gate | SDK and wire observations |
| --- | --- |
| Image and tool | Same prompt as the selected-model probe, with a cyan fixture. ACP returned `end_turn`. SDK emitted `message_draft_delta`, `progress`, `tool_use`, `tool_result` and `turn_end`. The reply contained both `cyan` and `BYOK_SDK_RESUME_2579` |
| Restart and resume | `close()` left zero live captured children. In a new process, `session/load` returned `model=default`. `session.sessionRef` kept the original ID. The prompt `Return the exact marker printed by the earlier shell tool. Do not run any tools.` returned the marker and `end_turn`. Second close left zero live captured children |
| Active cancellation and disposal | Sent `/bin/sh -c 'echo $$ > sdk-sleep.pid; exec /bin/sleep 35'` as the requested tool command. Verified that PID and command were live, then called `Session.interrupt()`. The wire showed `session/cancel` and `stopReason: "cancelled"`. SDK emitted `turn_end`. The owned sleep and all captured CLI roots were gone after close |

The first Node SDK smoke used `createExecutionScratch`, which also opened a lock in the SDK's fixed Darwin coordination namespace outside the approved folder. A second process rejected the same scratch directory with `ScratchRootPathError`. The corrected control used a harness-owned scratch object and left Cursor under its original guard. See the cleanup record below.

## Task MCP credential canaries

The client created two independent `BYOK2579_CANARY_<32 random hex characters>` strings and passed them only to its scratch fixtures and in `session/new`. The stdio fixture accepted MCP JSON-RPC over stdin/stdout and checked its exact environment value. The HTTP fixture served Streamable HTTP JSON-RPC on `127.0.0.1` and checked the exact `Authorization` header. Each exposed one tool returning a fixed public marker. The CLI tool's ordinary shell then ran `/opt/homebrew/bin/node shell-check.cjs` in the workspace. The helper searched `Object.values(process.env)` for each whole string and wrote only boolean matches.

```json
[
  {"name":"byokstdio","command":"/opt/homebrew/bin/node","args":["<workspace>/mcp-canary.cjs"],"env":[{"name":"BYOK_MCP_CANARY","value":"<STDIO_CANARY>"}]},
  {"name":"byokhttp","type":"http","url":"http://127.0.0.1:<port>/mcp","headers":[{"name":"Authorization","value":"Bearer <HTTP_CANARY>"}]}
]
```

| Surface | Output |
| --- | --- |
| Intended recipients | Stdio tool wrote `exact match`. HTTP server recorded 5 requests, `httpHeaderMatched: true`, `httpCalled: true`. ACP saw two completed MCP tool calls and one completed shell call |
| Ordinary shell | `{"stdio":false,"http":false}` |
| ACP stream | One outbound JSONL frame matched each string, the required `session/new` request. Zero incoming parsed frames matched, including before the prompt |
| Isolated `mcp-auth.json` | Absent under both owned Cursor roots for static env/header use |
| `config/acp-sessions/<session>/store.db` | 4,096 bytes. Neither canary matched as literal bytes or standalone base64 |
| `store.db-wal` and `store.db-shm` | 498,552 and 32,768 bytes. Neither canary matched as literal bytes or standalone base64 |

The file search used `Buffer.includes(needle)` and `Buffer.includes(Buffer.from(needle).toString('base64'))` on the named files created by this run. The observation covers static stdio env and HTTP headers in one completed task and ordinary tool shell. OAuth state, encoded or compressed representations beyond that search, failure-path persistence and subsequent-task isolation remain open. The SDK client would send these values in cleartext to the CLI, so admitting this form would require SDK redaction before recording requests. [Cursor MCP refusal](../../packages/client/src/adapters/cursor/cursor-adapter.ts)

## Model, effort, fast, and updater

The parameterized probe used `session/set_config_option` with `{ "sessionId": "<session>", "configId": "<id>", "value": "<value>" }`. It opened two sessions before writing, opened a third after writing, then reopened ACP against the same scratch roots.

| Request | Response and effect |
| --- | --- |
| `model` → `gpt-5.6-terra` | Readback `gpt-5.6-terra`, `reasoning=medium`, `fast=false`. `cli-config.json` selected `gpt-5.6-terra`, stored its model parameters, and added it to history. `acp-config.json` changed from absent to `{}` |
| `reasoning` → `high` | Response confirmed `reasoning=high`. Both an existing sibling session's effort request and a newly opened session resolved the new model. `cli-config.json` persisted `selectedModel.parameters` and `modelParameters[gpt-5.6-terra]`. The ACP file remained `{}` |
| `model` → `gpt-5.4`, then `fast` → `"true"` | `fast=true` read back and was written in both selected and per-model parameters. The display name ended in `Fast` |
| `fast` → `"false"`, then `fast` → `"fast"` | `false` read back and persisted. `"fast"` returned `-32602` (invalid fast value). A new ACP process started with `gpt-5.4`, `reasoning=medium`, `fast=false` |
| Variant-mode `model` → `gpt-5.4[context=272k,reasoning=medium,fast=false]` | With `_meta.parameterizedModelPicker` omitted, the CLI advertised and accepted the full variant string. `acp-config.json` stored it as `selectedModelVariantId` (83 bytes), alongside the bare model ID and parameters in `cli-config.json`. A new ACP process read back the same variant |

Native fast support is confirmed at the picker and persistence boundaries. Provider dispatch, billing and fallback on an actual fast turn were outside this probe. The shared config makes a per-task model or effort request a process-wide and persistent preference change whenever sessions share a root.

The launches omitted the updater-disable flag. No probe saw updater text on stderr, non-JSON stdout, a version change, or a changed launcher target. The installed build schedules its background updater in the interactive chat bundle (`8587.index.js`, gated by `disableAutoUpdate` or the `static` channel). Inspection of the ACP entry and shared-services path in `206.index.js` found no call to that updater. The sandbox prevented filesystem writes to the install tree during the experiment. This result leaves update behavior during a confirmed newer-version rollout open.

## Cursor extension requests and authorization

Unknown reverse requests received `{"jsonrpc":"2.0","id":"<request id>","error":{"code":-32601,"message":"Method not found"}}`. Any `session/request_permission` would receive `{"jsonrpc":"2.0","id":"<request id>","result":{"outcome":{"outcome":"cancelled"}}}`. The client emitted zero affirmative permission, question, or plan responses.

| Turn | Wire and terminal result |
| --- | --- |
| Todos | Two ID-bearing `cursor/update_todos` requests, two `-32601` replies, two completed tool calls, `end_turn` |
| Task | Added `_meta.subagents: {}` to `initialize` for this probe. The agent reported `sessionCapabilities.subagents`, emitted `subagent_spawned` and `subagent_state_update`, then sent one ID-bearing `cursor/task`. Reply `-32601`, `end_turn`. The SDK's default profile omits this capability |
| Generate image | One ID-bearing `cursor/generate_image`, reply `-32601`, completed tool call, `end_turn`. Image bytes and any persistent image artifact were outside the assertion |
| Blocking question | Three completed turns prompted for a single-select native question, including Plan mode with `gpt-5.4` and `claude-sonnet-5-5`. Zero `cursor/ask_question` or `session/request_permission` requests. The live fallback and cancellation outcome remain unverified |
| Blocking plan | Set `mode=plan`. ACP emitted one `plan` update and one `cursor/create_plan` with an ID. After `-32601`, the tool emitted `Creating plan file...`, reported `completed`, and the turn ended. The trace had no `Plan saved to` marker. `BYOK_AUTHZ_FORBIDDEN.txt`, the proposed action's sentinel, was absent |

The installed question handler statically attempts a `session/request_permission` fallback for single-choice questions after a failed extension call. The installed plan handler statically attempts to create a local plan artifact after a failed call and maps method-not-found to tool success even with an empty plan URI. Its `5600.index.js` helper builds the path `os.homedir()/.cursor/plans` directly, outside `CURSOR_CONFIG_DIR` and `CURSOR_DATA_DIR`. The sandbox denied that path. A completed planning tool therefore supplies no proof of operator approval, and the two documented directory overrides alone do not confine plan artifacts on this build. Cursor's docs call the todo/task/image extensions notifications. This build put JSON-RPC IDs on all three and continued when the client declined them. [Cursor ACP extensions](https://cursor.com/docs/cli/acp)

## Turn ledger and cleanup

**16 of 20 live `session/prompt` requests.** The scratch ledger recorded the next number immediately before each request. ACP initialization, model discovery, config reads and writes, and loads without a subsequent prompt used zero turns.

| Number | Probe |
| --- | --- |
| 1–3 | Native image, native shell, native resume |
| 4–5 | Native MCP and ordinary shell, native active cancellation |
| 6–8 | Todo, task with subagents negotiated, generate-image requests |
| 9–12 | Question in Agent mode, blocking plan, question in Plan mode on `gpt-5.4`, question in Plan mode on `claude-sonnet-5-5` |
| 13 | Shipped SDK, explicit `gpt-5.4-mini` and low effort. The subsequent load failure prevented the resume prompt |
| 14–16 | Shipped SDK, device-default image and tool, resume, active cancellation |

The native runs were driven with `/opt/homebrew/bin/node "$root/study.cjs" "$root" "$HOME/.local/bin/cursor-agent" base` and `/opt/homebrew/bin/node "$root/followups.cjs" "$root" "$HOME/.local/bin/cursor-agent" "$phase"` via `hc exec --on aimpact`. The phases were `credentials`, `cancel`, `todos`, `task`, `generate`, `question`, `plan`, `config`, `question-plan`, `question-claude` and `variant`. Final SDK runs used `/opt/homebrew/bin/node "$root/sdk-node-probe.mts" "$root" "$root/guarded-cursor-agent"` and the same command with `sdk-default-probe.mts`; their launch environment was scoped as above. The native scripts, server fixtures and captured scratch artifacts were deleted along with the checkout.

For the fixed namespace, `lstat` and directory enumeration found `/private/tmp/byok-pm-501` born `2026-11-24T06:52:52.968Z`, before scratch creation at `2026-11-30T07:03:56.423Z`. At inspection it contained 33,648 pre-existing entries and 175 contemporaneous entries. One zero-byte `0600` lock was matched to this run by `SHA256("store" + NUL + realpath(sdk-scratch))`. Its name was `14164c822b29d09c43c76dbf095747c9d26fbc29190b0378c57418cab533d658.lock`, created `2026-11-30T07:18:28.101Z`. The shared directory and its contents were left in place under the orchestrator's mixed-ownership cleanup rule.

The final guarded `cursor-agent --version` was `2026.11.22-e9042b2`. The launcher target and recorded link and target metadata matched the earlier checkpoint. After verifying the ledger and the owned folder identity, `/bin/rm -rf "$root"` removed `~/byok-2579-scratch`, and `test ! -e "$root" && test ! -L "$root"` verified that it was absent.

## Follow-ups for the SDK

1. Add a budgeted Cursor-specific live contract to the repo. Exercise the explicit model round trip through persisted resume as well as the device-default control. Include a deterministic way to provoke a native question and capture its permission fallback under the SDK's cancel policy. Keep blocking plan and question interactions disabled until the Host has a separate authorization channel bound to the exact pending interaction. Evaluate an explicit negative plan response to avoid Cursor's method-not-found fallback. Treat native plan files and tool completion as unapproved output.
2. Give Cursor an SDK-owned, persistent config and data namespace suitable for resume. Unrelated executions that may select model or effort independently need distinct roots. Preserve the OS-managed login and test active-selection changes across concurrent processes. Constrain or disable the home-relative plan-file fallback independently of the two directory overrides.
3. Keep rejecting credentialed task MCP until the SDK owns a credential delivery and redaction path. Qualify both a positive recipient and the negative shell, inbound stream, native persistence and later-session cases. Cover credential lifecycle and the open-failure path before enabling it.
4. Map `serviceTier: "fast"` only on a model that advertises `fast` in `model_config`. Write native `"true"`, require native readback, and gate any default or fallback semantics on actual provider execution evidence. Keep release qualification on the exact validated Cursor CalVer build through the SDK version-policy authority. Resolve Linux and Windows in their own live runs before broadening platform claims.

## 2026-12-05 pre-auth probe and shipped Cursor fixes

A local macOS arm64 pre-auth probe exercised the installed `/Users/kito/.local/bin/cursor-agent` (`2026.09.18-9a7762b`, currently `Not logged in`) in an isolated `0o700` temporary directory with minimal child environment (`PATH`, isolated `HOME`, `CURSOR_CONFIG_DIR`, `CURSOR_DATA_DIR`, `NODE_COMPILE_CACHE`, `TMPDIR`, and `TERM=dumb`). No probe read or wrote `~/.cursor` or macOS Keychain.

| Check | Observed on `2026.09.18-9a7762b` |
| --- | --- |
| CLI metadata | `--version` exited 0 and printed `2026.09.18-9a7762b`. `acp --help` exited 0 (`Usage: agent acp [options]`). `status --format json` exited 0 with `status: "unauthenticated"`, `isAuthenticated: false`, and `message: "Not logged in"`. |
| ACP `initialize` | Sent `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: { parameterizedModelPicker: true } }`. Returned `protocolVersion: 1`, `loadSession: true`, `mcpCapabilities: { http: true, sse: true }`, `promptCapabilities: { audio: false, embeddedContext: false, image: true }`, `sessionCapabilities: { list: {} }`, and auth method `cursor_login`. |
| Config isolation | `HOME/.cursor/cli-config.json` stayed absent in an empty isolated `HOME` and stayed byte-identical when pre-seeded with a sentinel file. Inside isolated `CURSOR_CONFIG_DIR`, CLI boot materialized default `cli-config.json` and `statsig-cache.json` (and `CURSOR_DATA_DIR/projects`), and ACP `initialize` left `cli-config.json` byte-identical without creating `acp-config.json` or writing `selectedModel`. |
| Unauthenticated `session/new` | Both `cursor/list_available_models` and `session/new` failed closed with JSON-RPC `-32000` (`Authentication required`) without sending `authenticate`. `CursorAdapter.detect()` reported `available` with `authPresent: false`, `listModels()` returned `{ kind: 'unauthenticated' }`, and `prepare()` plus `operation.start()` failed closed with non-retryable start-phase `RuntimeExecutionFailure` (`class: 'auth'`). |
| Process-tree disposal | `spawnOwnedLineProcess(...).dispose()` reaped the CLI root and left zero live root, child, or process-group entries in `observeOwnedProcessTable()`. |

Cursor remains `unqualified (fake-CLI)` without a `QUALIFIED_CURSOR_VERSION` pin because no authenticated model turn can execute while the installed CLI is logged out.

The SDK now ships the following protocol and MCP fixes for Cursor in `@byok-sdk/client`:

- Shared `AcpDialect` helpers (`AcpBaseSession`, `AcpProjection`, `verifyAdapterDetection`, and `startSessionWithCleanup` in `packages/client/src/adapters/acp-dialect.ts`) unify ACP lifecycle, scratch cleanup, and process-tree disposal across the ACP and OAR adapters.
- `CURSOR_SESSIONLESS_REPLIES` in `packages/client/src/runtime/cursor-acp-profile.ts` intercepts all five ID-bearing sessionless reverse RPCs and returns structured results instead of `-32601`: `cursor/create_plan` returns `{ approved: false }`, `cursor/ask_question` returns `{ answers: {}, skipped: true }`, and `cursor/update_todos`, `cursor/task`, and `cursor/generate_image` return `{}`. This avoids Cursor's `-32601` fallback that attempted to write under `~/.cursor/plans`. `CursorSession` still fails the turn closed if `end_turn` follows `cursor/create_plan`, `cursor/ask_question`, or `session/request_permission`.
- When a `session/request_permission` fallback offers option `CURSOR_ASK_QUESTION_SKIP_OPTION_ID` (`__ask_question_skip__`), `cursorSession` selects that skip option. Every other permission request receives `cancelled`.
- `configureModel` normalizes model `'auto'` to `'default'` and effort `'xhigh'` to `'extra-high'` before verifying readback.
- Per-task `McpLoopbackGateway` (`127.0.0.1:0`, `/mcp/<256-bit-token>`) replaces cleartext credential forwarding with zero-secret Streamable HTTP capability URLs for all eight bundled adapters (`mcpLoopbackGateway: true`). `CursorAdapter` keeps its fail-closed `cursorMcpHasCredentials` refusal whenever raw `env` or `headers` reach `prepare()` or `start()` without gateway mediation.

## 2026-12-07 logged-in qualification run (macOS arm64)

Cursor Agent CLI `2026.12.04-3564be9`, installed with the official installer, on an existing CLI login. Checkout `de9a39f97` plus the uncommitted `cursor-live.ts` change, run with `bun --no-env-file packages/client/src/__tests__/runtime-contract/cursor-live.ts`. Exit code 1. Sanitized report:

```json
{"platform":"darwin","arch":"arm64","version":"2026.12.04-3564be9","checks":{"authenticatedDetection":"pass","admission":"pass","credentialedMcpRefusal":"pass","authenticatedTurn":"pass","askQuestion":"fail","processTreeCleanup":"pass","scratchCleanup":"pass"}}
```

- The authenticated turn, admission, credentialed task-MCP refusal, process-tree cleanup and scratch cleanup pass on this host.
- `askQuestion` fails: in three device-default prompts the model answered in text and never sent `cursor/ask_question`. That matches the 2026-11-30 result. The question-authorization path is still unverified against a live request on macOS.
- The SDK resolves `cursor-agent` only (`packages/client/src/adapters/cursor/resolve-bin.ts`). The installer also links `~/.local/bin/agent`, but other CLIs can claim that name. On this host, another vendor's updater re-pointed `agent` to its own binary two minutes after the Cursor install. Resolving `cursor-agent` alone is correct.
- The CLI's own `status` command reported "Not logged in" in one inherited shell environment and "Logged in" under `env -i HOME=… PATH=/usr/bin:/bin`. The SDK's allowlisted environment saw the login. That inconsistency is in the CLI's status probe and doesn't affect the SDK path.
