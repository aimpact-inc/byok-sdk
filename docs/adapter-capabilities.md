# Adapter capability qualification

This matrix describes BYOK's exposed adapter contract, not everything an
upstream CLI might support. The production authority remains the immutable
`RuntimeAdapter.descriptor.capabilities` snapshot in `@byok-sdk/client`.
This document and the conformance expectations are evidence of that contract;
they are not a second runtime-selection registry.

## Startup contract

`PreparedRuntimeOperation.start()` must resolve without waiting on anything a
first-turn tool call produces. The startup deadline bounds the normal start
path. Every `close()` during startup disposal has no bound. Memory calls still
pending when startup fails are rejected before the offer disposes its startup
owner, so that `close()` may drain them. Two closes run earlier, inside the
start path, and do not get that release: closing an incomplete session, and
memory-lane abort disposal, which waits for start to return.

## Model catalogs and usage

OpenCode, Grok, Claude, Codex, Antigravity and DSH model discovery, plus Grok,
Claude, Codex and Antigravity account usage and Antigravity sign-in, use the
public OAR package in an isolated reader worker. The worker receives only the
selected query and its filtered environment. BYOK probes the executable, caches
model catalogs and cancels the worker on an interrupted read. Usage is always
read afresh. A custom Grok, Claude or Codex spawn hook sees the version probe
and the reader worker, which starts the native query using OAR; Antigravity and
DSH route native launches through a one-shot local relay back to BYOK's process
owner so BYOK retains control over credentials, `--patch` overlays and temp
working directories.

A compiled Host
(a Node SEA or a Bun standalone executable) runs the worker, and the relays of
the OpenCode, Grok, Antigravity and DSH reader paths, in its own executable. Its entry
must call `runSdkReservedHelperCommand()` before it does anything else; it needs
no other file and no Node beside it. A bundle that Node runs starts them from
the installed `@byok-sdk/client`, so it keeps that package and its dependencies
on disk. Grok, Claude, Codex and DSH sessions retain the existing permission
and process ownership paths.

## Capability matrix

Generated from each adapter's capability constant
(`packages/client/src/adapters/<id>/<id>-capabilities.ts`) by
`bun run docs:capability-matrix`; do not edit the table by hand. The same values
are each adapter's `descriptor.capabilities`, and the daemon reports them per
runtime in `conn.hello` (`runtimes[].capabilities`, `harnesses[].capabilities`)
and in presence (`runtimes[].capabilities`), so a Host can read them before
dispatch. A runtime a daemon did not report, or a field an older daemon omits,
is unknown, not `no`.

`yes` for an isolation row is a guarantee the
[runtime contract suite](runtime-contract.md) checks: it refuses to skip a case
the descriptor declares. `yes (no source)` means the qualified runtime has no
source of that kind; the adapter's absent-sources record
(`<ID>_ABSENT_ISOLATION_SOURCES` in the same capability file) gives the source
location or official documentation, and the suite accepts the declaration only
with that evidence. `no` means the SDK makes no such guarantee; the
[isolation section](#user-level-configuration-and-session-isolation) says what
the runtime does instead. Where a runtime keeps a source out only behind an
adapter option, such as Claude's and Pi's `agentUserContext: 'excluded'`,
`yes` describes Agent tasks with that option set.

The image row shows the static adapter descriptor. Runtime detection also
projects OAR declarations for Codex, Claude, Grok and DSH. Antigravity, Cursor and
OpenCode negotiate image input when the ACP session opens. Ordinary Pi
checks the running model's image support before delivery.

<!-- generated:capability-matrix:start -->
| Capability | Wire field | agy | Claude | Codex | dsh | Grok | Cursor | OpenCode | Pi | Pi (`durableLane`) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Minimum version | — | `1.6.1` | `2.1.336` | `0.175.0` | `0.2.2-rc.1` | `1.0.112` | `none (fake-CLI)` | `1.19.5` | `1.9.1` | `1.9.1` |
| Resume a known native session | `resume` | yes | yes | yes | yes | yes | yes | yes | yes | no |
| Redirect the active turn | `steer` | yes | no | yes | yes | no | no | no | yes | no |
| Image input declared by descriptor | `images` | no | no | no | no | no | no | no | yes | no |
| Display-only message draft | `messageDraft` | yes | yes | yes | no | yes | yes | no | yes | yes |
| Task-scoped MCP toolsets | `mcpToolsets` | yes | yes | yes | yes | yes | yes | yes | yes | yes |
| Task-scoped Host skills | `skills` | yes | yes | yes | no | no | no | no | yes | no |
| Interactive approval channel | `approvalInteractive` | no | no | no | no | no | no | no | no | no |
| Tool authorization `auto` | `toolAuthorizationAuto` | no | yes | no | no | no | no | no | yes | yes |
| Prepared lane | `preparedLane` | no | no | no | no | no | no | no | yes | no |
| Durable worker lane | `durableLane` | no | no | no | no | no | no | no | no | yes |
| Keeps user-level instructions out | `isolation.userInstructions` | no | yes | yes | yes | yes | no | no | yes | no |
| Keeps the user output style out | `isolation.userOutputStyle` | yes (no source) | yes | no | yes | no | no | no | yes (no source) | no |
| Keeps user-level memory out | `isolation.userMemory` | no | yes | yes | yes (no source) | no | no | no | yes (no source) | no |
| Keeps user skills out | `isolation.userSkills` | no | no | no | yes | no | no | no | yes | no |
| Keeps user hook context out | `isolation.userHookContext` | no | no | no | no | no | no | no | yes | no |
| Keeps user MCP servers out | `isolation.userMcpServers` | no | yes | yes | yes | yes | no | no | no | no |
| Turns off the transcript store | `isolation.sessionPersistence` | no | yes | no | no | no | no | no | no | no |
<!-- generated:capability-matrix:end -->

### MCP toolset search

Search qualification additionally binds the installed version, host platform,
SDK launch mode and lane. The `mcpToolsets` capability above describes the
adapter's support for task-scoped toolsets.

| Runtime | Ordinary search qualification |
| --- | --- |
| dsh | `0.2.2-rc.1` on macOS arm64, SDK-built, `sandbox: 'danger-full-access'`, `BYOK_DSH_BIN` executable source, Node distribution helper and SDK authorization `all` |
| Pi | `1.9.1` on macOS arm64, SDK-built, `agentUserContext: 'inherit'`, default SDK launcher and bundled Pi entry, Node distribution helper and SDK authorization `auto` or `all` |
| Claude, Codex, Grok, agy, Cursor, OpenCode 1.x and 2.x | Closed |

The [runtime evidence](researches/2026-11-19-mcp-search-runtime-qualification.md)
records the exact launch conditions and the unavailable combinations.

## Pi background subagents in packaged products (#1589)

Bun-compiled executables with shipped install-root assets support native
background subagents and workflows through embedded Pi and pi-subagents 0.88.1.
The real executable's directory is the code anchor and has the binary's
filesystem trust. Symlinks are rejected; each process's dev/ino pins detect
in-process swaps before loading. They do not authenticate the runner against
host pins or detect replacement before process startup. G1 workflow-child
admission and child authorization retain the ordinary `auto` contract.

When install-root asset directories are absent, Bun still runs foreground
non-workflow subagents from configured Pi assets. Explicit async and all
workflow calls are refused up front. An ordinary default-async call may return
its upstream receipt, then fail as an async job with the same missing-assets
reason when reserved runner re-entry rejects it before loading code. Present
but invalid assets remain fatal; no other background root is selected.

Node SEA retains foreground subagents and explicitly refuses background
subagents and workflows: pi-subagents 0.88.1 resolves its runner through Node
and forks its supervisor on `process.execPath`; a SEA product cannot stand in
for Node. No executable alias or hardlink is created, so EXDEV/EPERM cannot
affect foreground startup. Node/Bun interpreter + bundle products also retain
foreground non-workflow children and refuse background runs and all workflows,
including `async:false`. The refusal names the working foreground mode and a
Bun-compiled product with shipped install-root assets. PATH is unchanged.

Bun workflows keep upstream's VM restrictions without Node's permission layer.
G1 and required child extensions remain; those tool-event checks do not police
arbitrary JavaScript APIs after a VM escape. Installed-package Node workflows
retain upstream's permission model. See [Pi subagents](spec.md#pi-subagents).

## Cursor implementation and qualification (#2514)

Enable the opt-in `cursor` harness by listing it in `runtimeAllowlist` or
by supplying a `CursorAdapter` to an embedded Host. Install Cursor Agent CLI
and run `cursor-agent login` as the device user. The SDK looks for a Host
executable override, then `BYOK_CURSOR_BIN`, `cursor-agent` on the runtime
`PATH`, and the installer location (`~/.local/bin/cursor-agent` on macOS and
Linux, `%LOCALAPPDATA%\cursor-agent\cursor-agent.exe` on Windows). It starts
`cursor-agent --force acp` with provider credentials and Cursor auth and
endpoint overrides stripped, including `CURSOR_WEBSITE_URL`. It uses the CLI's existing login and
never sends the ACP `authenticate` request. The `device-default` and
`adapter-model` selections use CLI model configuration and native effort
readback. Images are negotiated at session open. An unauthenticated model
read returns `{ kind: 'unauthenticated' }`. Cursor refuses Host-selected
service tiers and fallback in phase 1.

Phase 1 covers macOS and Linux with a fake Cursor CLI. The
[2026-12-05 pre-auth probe](researches/2026-11-30-cursor-agent-macos-arm64.md#2026-12-05-pre-auth-probe-and-shipped-cursor-fixes)
also verified `--version`, ACP `initialize`, `CURSOR_CONFIG_DIR` and `CURSOR_DATA_DIR` isolation,
fail-closed unauthenticated `session/new`, and owned process-tree disposal against the
installed `2026.09.18-9a7762b` binary on macOS arm64. Cursor stays `unqualified (fake-CLI)`
until an authenticated live model turn completes. Windows support is
implemented and awaits logged-in live qualification. The SDK launches the
native `.exe` directly or resolves a recognized npm `.cmd` shim without a
shell. A staged-promotion `.cmd` that requires `cmd.exe` is refused by the
shared launcher resolver.
Each execution isolates `CURSOR_CONFIG_DIR` and `CURSOR_DATA_DIR` inside the
SDK execution scratch directory (`0o700`, stripping ambient overrides while
keeping ambient CLI login discovery); model catalog reads (`listModels`) use an
isolated private temporary directory removed after child exit. When a sealed
canonical Agent home is present, `acp-sessions` is linked into
`<Agent home>/.byok/cursor/acp-sessions` so persisted sessions survive across
executions, and `sessionRef` resume validates the session segment and canonical
session directory before launch (failing closed without a sealed home). User rules,
skills, hooks, and MCP isolation flags remain false in phase 1, and CLI
configuration governs auto-update.

`CursorSession` builds on the shared `AcpDialect` (`AcpBaseSession` and
`AcpTurnBuffer`). Model configuration normalizes `'auto'` to `'default'` and
effort `'xhigh'` to `'extra-high'` before verifying native readback. Only tool
authorization `all` is admitted. Cursor runs shell tools in its CLI process
tree. Reverse terminal requests cannot start an SDK-hosted process.

`CursorAdapter` declares `mcpLoopbackGateway: true` and
`requiresMcpToolsetToolObservation: true`. Plain stdio task MCP servers with no
`env` or `approveTools` are forwarded directly on session creation and resume.
Any `McpHttpServerConfig` server, `HostReservedToolsetConfig` server with
`env`, or server with `approveTools` is wrapped by the daemon's per-task
`McpLoopbackGateway` (`127.0.0.1:0`, `/mcp/<256-bit-token>`), so Cursor
receives only zero-secret `{ type: 'http', url }` capability URLs.
`CursorAdapter` keeps its fail-closed `cursorMcpHasCredentials` check in
`prepare()` and `start()` to reject raw unproxied `env` or `headers`. MCP
events project `{ server, tool }`, structured `input`, and canonical
`CallToolResult` `output` (`{ content, structuredContent? }`) via
`mcpEventIdentities(..., 'cursor')`. MCP search remains unavailable.

`CURSOR_SESSIONLESS_REPLIES` in `cursor-acp-profile.ts` intercepts all five
ID-bearing sessionless reverse RPC requests. `cursor/create_plan` receives
`{ outcome: { outcome: 'rejected' } }` to avoid Cursor's fallback write under
`~/.cursor/plans`. `cursor/ask_question` receives
`{ outcome: { outcome: 'skipped' } }` to skip the question directly.
`cursor/update_todos`, `cursor/task`, and `cursor/generate_image` receive `{}`
because Cursor ignores their response bodies. Blocking `cursor/create_plan`
and `cursor/ask_question` requests (and unexpected
`session/request_permission` requests) still fail the turn closed if it ends
cleanly, even during an interrupt. When a
`session/request_permission` fallback offers option
`CURSOR_ASK_QUESTION_SKIP_OPTION_ID` (`__ask_question_skip__`), `cursorSession`
selects that skip option; all other permission requests receive `cancelled`.

The SDK owns the ACP process group and observes live descendants before
cancellation and disposal. On POSIX, Cursor can put shell tool processes
in separate groups. A detached background process can outlive cleanup if
it reparents before observation, or if the Host is killed abruptly before
it observes the process.
On Windows, the SDK assigns the ACP process to a kill-on-close Job Object
and disposes the owned tree when an active turn is interrupted or the session
closes.

### Logged-in Cursor qualification (#2579)

From a built checkout, run this with an installed Cursor Agent CLI and an
existing CLI login on the target device. Keep `node` on `PATH` for the shell
canary. On Windows, use the native `.exe` or a supported npm shim.

```sh
bun --no-env-file packages/client/src/__tests__/runtime-contract/cursor-live.ts
```

The command uses the SDK's allowlisted environment for status, admission, and
ACP execution. It runs up to three device-default prompts in a private
temporary workspace. It checks for an authenticated reply, an actual
`cursor/ask_question` request with a matching skip reply and a failed turn,
and disposal of the CLI and a shell canary observed alive before close.
On Windows the ACP session uses the SDK's Job Object path. The command also
checks that admission and startup refuse raw credentialed stdio and HTTP task
MCP configs before launch.

The JSON report includes the platform, architecture, parsed CLI version, and
check statuses. Cursor's ACP handshake exposes no model tool catalog. If the
question probe reaches ACP `end_turn` and the SDK emits `turn_end` without an
ask-question tool update, an ask-question request, or a permission request,
the report records `not offered by backend (Cursor CLI <version>)` for that
probe. This status leaves live question handling unverified. An observed
question requires the matching skip reply and a refused SDK turn. Any failed
or unrun check returns exit code 1. Record the report alongside the checkout
revision for each tested host.

## OpenCode implementation and qualification (#1538)

`OpenCodeAdapter` is an opt-in custom harness (`harnessId: 'opencode'`). Its
descriptor declares `platforms: ['darwin', 'win32']` (#1593); Linux stays
undeclared. `platforms` is OS-grained, so `darwin` covers both arches. The
native 2.3.0 free-model canary passed a first task and same-session resume on
macOS arm64, with process cleanup; a different workspace was refused. It did
not observe a permission request. The runtime contract (`opencode1` and
`opencode2` legs, see [Runtime contract suite](runtime-contract.md)) exercises
OpenCode 1.19.5 and 2.3.0 against a loopback provider: completion, resume with a
different workspace refused, permission refusal, cancellation of a running shell
tool, and no surviving OpenCode process after close. These passed on macOS
arm64 and Windows x64; the Windows legs run in CI (`opencode-real-windows`).
See the [2.3.0 evidence](researches/2026-11-13-opencode-2.3.0-qualification.md)
and [earlier platform evidence](researches/2026-11-09-opencode-platform-qualification.md).
The native ACP compatibility floors are v1 1.18.35 and v2 2.0.26. The
default version policy requires `1.19.5` or later (`OPENCODE_VERSION_POLICY`,
`minimumVersion: '1.19.5'`, the release the `opencode1` leg tests); versions below the minimum are refused as
`version_unsupported` with required upgrade advice, versions `>= 1.19.5` that pass the native floors are
allowed without a warning, and only a Host may declare `block`. Unrecognized
tokens still fail the executable compatibility gate.

Cleanup scope is SDK-owned state only: the owned processes and SDK scratch.
OpenCode's native session files are outside the SDK cleanup scope, and the
remote 24-hour scratch sweep was not observed.

Native qualification results and the distinction between native CLI
availability and adapter acceptance are recorded in the [PR 3 canary evidence](researches/2026-11-08-opencode-native-qualification.md).
An installed CLI, matching model readback or passing replay suite alone does
not enable onboarding. Every advertised OS/line combination needs completion,
resume and cwd refusal, permission refusal, cancellation and disposal evidence,
including no surviving `serve --service` process. A pre-output rate-limit
fallback that cannot be provoked honestly stays covered by replay only.

The Host can supply `runtimes.opencode.models`, an ordered list of native model
IDs, and an `executable` override. With a list, OpenCode advertises a default
and uses the first ID when the offer omits the model. An explicit model must
be on the configured list. Without a list, OpenCode advertises `adapter-model`
only and the runtime validates the offer's explicit ID. The adapter applies
the chosen model through ACP and checks the native readback before prompting.
For the configured default path, on an OAR rate limit confirmed by
OpenCode's native `provider.rate-limit` before text, reasoning or tool output, it retries once with the next
candidate after reaping the first process tree, resuming the same admitted native
session and verifying its model readback. It never creates a replacement
session; an unsupported resume or model switch preserves the rate-limit failure.
A non-terminal `error` diagnostic event contains a
JSON switch record with `event: "model_switch"`, `from`, `to` and
`reason: "rate_limited"`. A second rate limit or any preceding output prevents
another switch. Text-classified failure categories remain `unknown` in terminal
failure reporting, as for the other ACP adapters.

OpenCode runs in the device user's environment and owns its native session
store. The SDK does not read credentials, filter or rewrite user configuration,
provide a home, or proxy model traffic. All isolation fields are false.
A later turn resumes its native session in a new owned process; OAR refuses
resume if the original cwd is different or cannot be proved. The SDK owns no
persistent OpenCode transcript directory, so no SDK retention store is created.

OpenCode v1 declares steering at detection. OpenCode v2 exposes steering on
an opened session only if its ACP initialization advertises `_session/steering`.
The daemon gates incoming steers on the claim's pre-open declaration.
OpenCode enforces its own allow and deny rules. When it explicitly asks the
client for permission, the unattended ACP client cancels that request.
The daemon's `all` mode adds no preflight and conveys no new native grant.
The [npm OAR qualification probe](../packages/client/src/__tests__/runtime-contract/opencode-npm/README.md)
checks this boundary on fresh and resumed sessions. The shipping adapter loads
the public npm OAR runtime on demand. See the [Host upgrade notes](releases/host-upgrade-0.57.0.md#opencode-runtime).
Its [built adapter check](../packages/client/src/__tests__/runtime-contract/opencode-npm/README.md#built-adapter)
also exercises error classification, model switching and catalog cleanup without
vendored OAR inputs. Only a native provider rate limit can trigger a switch.
The [installed package check](../packages/client/src/__tests__/runtime-contract/opencode-npm/README.md#installed-package-and-windows)
installs the actual SDK tarballs and pairs a daemon in ESM, CommonJS and Node SEA Hosts.
An OpenCode interrupt bounds the wait for the native turn to end. It still
waits for process cleanup before returning. A timely cancellation stays
successful even when the Windows process tree takes longer to exit.
V1 retains OAR's session-local appended
persona overlay and cleanup; v2 refuses Agent-memory readers before execution
because that appended instruction channel is unavailable. Task-scoped Host MCP
servers are passed through ACP on each open, including resume and model fallback.
`OpenCodeAdapter` declares `mcpLoopbackGateway: true` and
`requiresMcpToolsetToolObservation: true`. Its session builds on shared
`AcpDialect` (`AcpBaseSession` and `AcpProjection`) and resolves admitted
`<server>_<tool>` and `mcp__<server>__<tool>` calls via
`mcpEventIdentities(..., 'opencode')`, projecting `{ server, tool }`,
structured `input`, and canonical `CallToolResult` `output`.
The loopback contract exercised a tool call and task isolation on OpenCode 1.19.5
and 2.3.0 on macOS arm64 and Windows x64; see the [qualification evidence](researches/2026-11-13-opencode-2.3.0-qualification.md). Native user MCP remains inherited.
V2 `execute` calls remain opaque without a proven
native tool identity; the SDK never derives MCP names from code. Child call IDs
carry the native child session id to avoid merging their calls with root calls.
On 2.3.0 the observed Host ID is `childSession:childSession:call`: OpenCode
prefixes the native ID and the SDK adds the record's child session ID again.
The ID remains opaque and unique, with the same value on use and result;
consumers correlate those events by ID equality.
Child text remains visible as progress with an `agentPath`. Only unattributed
progress contributes to the root summary and final answer. On 2.3 and
later, OAR declares OpenCode's child-session-updates capability, so a `task`
subagent's updates arrive on `opencode/session/child_update`; the adapter reads
them under the child's session id as above. A child update read after the root
prompt's answer delivers no event on either channel: the standard channel stops
sending the child then, and BYOK projects a `child_update` read then as
`opencode/session/child_update/after_answer` with no events, which the adapter
reports with a `console.warn` diagnostic (#2188). The turn stops reading at the
root `turn_ended`, and the process tree is disposed. The
[BYOK record observer](../packages/client/src/__tests__/runtime-contract/opencode-npm/README.md#child-updates-at-the-prompt-boundary)
tracks that boundary in the BYOK relay before asynchronous event delivery. The
[SDK live child-update run](researches/2026-11-14-opencode-2.3.0-live-child-update.md)
(#2182) drove the real OpenCode 2.3.0 binary through `OpenCodeAdapter` on macOS
arm64 with the local loopback OpenAI Chat provider. It observed successful child
tool use/result, excluded child text from progress, ended at the root turn end,
and reaped the process tree while another child's shell tool was still running.
It did not observe child frames after the root answer; the late-frame diagnostic
and non-delivery remain fixture evidence only (research §5). Usage fields
are emitted only when OAR supplies native counters.

Install the chosen line as an operator action. OpenCode v1 uses `opencode-ai`
on npm and `https://opencode.ai/install`; v2 uses `@opencode/cli` and
`https://opencode.ai/v2/install`. The installer locations collide at
`~/.opencode/bin/opencode`; choose and retain one line. Native Windows npm
command shims use the existing shell-free invocation resolver and owned job
lifecycle. Neither a Linux nor WSL run qualifies native Windows.
Current [upstream installation guidance](https://opencode.ai/docs/) recommends
a standalone v2 Windows CLI binary and does not support Windows package managers.
Retain the chosen line; do not overwrite a v1 installation to perform a v2 canary.

## Qualification notes

The [capability matrix](#capability-matrix) is the only comparison of what each
adapter declares. These notes are evidence of how the bundled adapters meet
those declarations, and of behavior the matrix does not cover; they are not a
second registry.

- Resume uses each runtime's exact native identity: Claude `--resume`, Codex
  `thread/resume`, Grok ACP `session/resume`, dsh `agents.resume` through the OAR
  bridge. A `followUp` after an idle turn stays in the same native session or
  thread on Claude, Codex, Grok and Pi. agy and dsh refuse it and a later
  turn resumes in a new process; Pi's durable lane refuses it too.
- Claude's own turns: when a background task ends while the session is idle,
  Claude starts a turn with a root `system/init` and no SDK prompt. A
  `followUp` sent during it is held by OAR and written when that turn ends
  (#1892). The own turn's `result` is a `turn_end` of its own, unlike Grok's;
  the held follow-up adds none. The runtime contract `ownTurn` case runs this
  on the qualified Claude: a background command's completion wakes Claude, the
  follow-up sent while that turn runs a blocking command reaches the model
  only after the turn's last tool result, and the session reports exactly
  three turn ends (task, own turn, follow-up).
- Codex steering targets the exact active `expectedTurnId`. An adapter without
  `steer` returns a typed rejection.
- A Codex release older than a method the vendored OAR needs (for example
  `thread/settings/update` before 0.133.0), or a `config.toml` Codex cannot
  read, fails the start as non-retryable, class `invalid_request`, with Codex's
  version and the first release that has the method, or Codex's own words.
- Message drafts come from Claude's `--include-partial-messages` text deltas,
  Codex `item/agentMessage/delta`, agy / Cursor / Grok ACP `text_delta` and Pi
  `text_delta` progress.
- Tool authorization `auto`: Claude gates through the SDK `PreToolUse`
  callback, confirmed by `hooks_applied`; Pi gates on the ordinary RPC lane
  with its native subagents, on the prepared lane and on the durable lane.
  Every other case, Grok's partial hosted-terminal coverage included, is
  declined before claim.
- No bundled adapter offers native session fork or rollback (the SDK `Session`
  has no such operation), the legacy boolean interactive approval, native
  approval or structured-question replies under default construction, or
  recovery of pending native interactions after a process restart. Browser or
  mobile reconnect is the Host's, not native session resume.
- Local native interaction opt-in: Claude relays structured AskUserQuestion
  only and passes other `can_use_tool` requests through as allow; Codex relays
  structured question IDs only, keeps `approvalPolicy: never` and refuses
  approval requests; Grok answers every permission request `cancelled`; dsh has
  no client for them, see the dsh section; Pi has none.
- Per-task loopback MCP gateway (`mcpLoopbackGateway: true`): all eight bundled
  adapters (`pi`, `claude`, `codex`, `agy`, `cursor`, `grok`, `opencode`, and
  `dsh`) declare `mcpLoopbackGateway: true`. For ordinary tasks, the daemon
  wraps `McpHttpServerConfig` servers, `HostReservedToolsetConfig` stdio
  servers with `env`, servers carrying non-empty `approveTools` on runtimes
  without native `mcpToolApprovals: true`, and servers under per-offer Host MCP
  permission mediation (`readerAttempt`, `disableNativeWriteTools`, or
  `DaemonOfferOptions.mcpToolRules` resolved for each task via
  `DaemonConfig.resolveOfferOptions`) behind a per-task `McpLoopbackGateway`
  (`127.0.0.1:0`, `/mcp/<256-bit-token>`). The CLI receives only zero-secret
  `{ type: 'http', url }` capability URLs. The gateway injects upstream `env`
  and `headers` in-process, has no `allowedTools` filter (it does not hide tools
  outside `approveTools` nor reject them with `-32602`), and instead mediates
  tools through the single per-tool Host permission layer (`HostMcpToolRule`;
  ADR-058 D1, ADR-065 D4a–D4b): on gateway-mediated direct servers every tool is
  listed on non-coordinator offers. With `disableNativeWriteTools`,
  the gateway exposes only `access: 'read'` tools.
  The
  `approveTools` entries become Host rules (`decision: 'allow'`) that run
  without asking when per-offer `mcpToolRules` are not supplied, and an
  unclassified call follows the Host's `onAsk` policy. On Codex, gateway-mediated
  servers (`mediatedMcpServers`) skip native `mcpToolApprovals` grants and get
  `default_tools_approval_mode = "approve"`, so the gateway alone lists and
  authorizes their tools (`codex.mcp.mediated`). The gateway also applies bounded
  `<= 16 MiB` Gemini JSON Schema normalization on `agy`, and aborts in-flight
  calls with `CREDENTIAL_ENDED` on revocation or teardown. Custom adapters
  lacking `mcpLoopbackGateway: true` decline HTTP MCP offers before claim.
- Shared `AcpDialect`: `AcpProjection`, `AcpBaseSession`,
  `verifyAdapterDetection`, and `startSessionWithCleanup`
  (`packages/client/src/adapters/acp-dialect.ts`) unify ACP and OAR projection,
  verified detection reuse, owned process-tree disposal, interrupt settlement,
  and startup and scratch cleanup across `agy`, `OpenCode`, `Cursor`, `Grok`, and
  `dsh`.
- MCP identity and `CallToolResult` projection across all eight bundled
  adapters (`tool_use.mcp`, `tool_use.input`, `tool_result.mcp`,
  `tool_result.output`):
  - `Pi` (ordinary, prepared, and durable lanes), `agy` (`mcp_<server>_<tool>`),
    `Cursor` (`mcp_<server>_<tool>` and `mcp__<server>__<tool>`), `Grok`
    (`<server>__<tool>`, `mcp__<server>__<tool>`, and explicit
    `use_tool` and `CallMcpTool` `{ server, tool }` envelopes via
    `resolveAdmittedMcpIdentity`), `OpenCode` (`<server>_<tool>` and
    `mcp__<server>__<tool>`), and `dsh` (`mcp__<server>__<tool>`) declare
    `requiresMcpToolsetToolObservation: true` and match exact admitted names
    via `mcpEventIdentities` (nullifying ambiguous flattened collisions, never
    splitting arbitrary labels).
  - `Claude` resolves exact identities from its `mcp_status` answer (matching
    configured stdio `command` and `args` or HTTP `url`) without an admission probe.
  - `Codex` projects native `mcpToolCall` `server` and `tool` for every server
    it runs, SDK helpers included.
  - All eight bundled adapters project MCP `tool_result.output` through
    `mcpCallToolResultOutput` into the canonical `CallToolResult` envelope
    `{ content, structuredContent? }`, preserving `snapshotRef` payloads in
    `readTaskMcpObservations`.
- Trajectory evidence: only ordinary Pi declares `event-stream`, and Pi with
  `durableLane: true` does not; Claude and Codex records are `unknown`.
- Process tree (POSIX): disposal ends a runtime's tool processes in process
  groups of their own after the root was killed from outside, if one of the
  once-a-second observations saw them while the root ran
  ([#1269](https://github.com/aimpact-inc/byok-sdk/issues/1269)).

By default Claude and Codex run YOLO
([ADR-037](adr/ADR-0037-minimal-guardrails.md)): Claude with
`--dangerously-skip-permissions`, Codex with `approvalPolicy: never`. Native
interaction opt-in relays questions only: Claude uses
`--permission-prompt-tool stdio --permission-mode acceptEdits` and passes every
non-question request through as allow; Codex keeps `approvalPolicy: never`.
Tool permission is solely the task's `auto | all` decision.

Every Claude session denies `EnterPlanMode` and `ExitPlanMode` through
`--disallowedTools`, including when native interactions are enabled. Claude
writes plan files under `~/.claude/plans/` (or `plans/` in its configured home),
outside the task workspace and Execution scratch. With native interactions,
the SDK automatically allows the `ExitPlanMode` permission request because it
is a non-question request, so it adds no Host approval gate.

With `DaemonOfferOptions.nativeArtifacts`, a `subscription` selection that may
write files also gets Claude Code's `Artifact` tool (`CLAUDE_CODE_ARTIFACT=1`).
A PreToolUse hook asks the Host about each page first, and the Host receives the
published HTML and its claude.ai address. The other artifact tools are denied
there. A Claude task that cannot use the mode (another selection, or no write
tools) is denied all of them. Other runtimes ignore the option.

Tool authorization `all` needs no adapter support: the daemon reminds from the
normalized `tool_use` stream for every runtime. Local task rules share the same
classifier in both modes: Always Ask upgrades a call to approval (`auto`) or a
reminder (`all`); Allow without Asking suppresses both, except for the
non-overridable credential/login-persistence sensitive-path floor. The resolver
accepts either a mode or `{ mode, rules }`, validates/copies/freezes it before
claim and re-resolves it on a resume offer. Pi (ordinary RPC with native
children, prepared and durable) and Claude use their existing gates; Codex,
Grok and dsh still decline `auto` before claim. Rules and audit metadata remain local; the
server wire protocol, Pi launch v8 and digest format are unchanged. No reviewer
model, natural-language matching, deny rule or new dependency is introduced.
The shared matcher has bounded wildcard syntax and identical Node/Bun results;
shell control/substitution syntax cannot activate allow. The sensitive-path
floor resolves home/nearest existing parents, recognizes darwin aliases and
folds case on darwin/win32. Suppressed high-risk calls retain local audit codes,
including in `all`; invalid-policy details stay out of wire decline reasons.
See the spec's
[Tool authorization](spec.md#tool-authorization-auto-and-all-1061) section for
the classifier and the honest limits (tool gate, not file scope or sandbox).

Pi is intentionally outside this qualification change. Existing Pi behavior
and its existing tests are unchanged; these notes do not downgrade its
already implemented capabilities or certify them without evidence. Custom
adapters must qualify their own descriptor and behavior. Sharing an upstream
runtime name or using a custom harness does not inherit another adapter's pass.
Trajectory evidence has its own Pi evidence; see
[Trajectory evidence](#trajectory-evidence).

## User-level configuration and session isolation

An Agent home sets the execution's working directory and projected persona; it
is not a promise that the runtime reads only that directory. The standard
[environment builder](../packages/client/src/runtime/environment.ts) gives it the
user's login-shell environment except `CLAUDECODE` and `BYOK_*` (#1095). Paths such as `HOME`,
`XDG_*`, `GROK_HOME` and `CODEX_HOME` are not reset by that builder. Task-scoped
MCP configuration, a fresh native session, folder trust and filesystem permission
modes address different concerns; none alone establishes persona isolation.

The sections below name, per runtime, the user-level instruction sources it
loads, whether the user's own MCP servers reach a task, the runtime's own
memory, and the per-process switch the CLI accepts, at the version each probe
used. The isolation rows of the [capability matrix](#capability-matrix) say
which of these the SDK keeps out, as checked by the runtime contract suite. The
[#634 evidence note](researches/2026-10-22-634-runtime-user-config.md) and the
[#871/#873 evidence note](researches/2026-10-24-871-873-claude-agent-user-context.md)
give the source lines, help output and probes. The SDK option is an adapter option: it applies
to every session that the adapter starts. A choice per task would need a new
wire field. The default is unchanged. The option guarantees only the
isolation bits the adapter declares `yes`.

### Claude: user-level configuration

The [Claude adapter](../packages/client/src/adapters/claude/claude-adapter.ts)
adds task MCP servers with `--mcp-config`. By default it keeps the user's
settings, deny rules, hooks, MCP servers, instruction files and auto memory. The evidence version is Claude Code 2.1.302;
the adapter pins no Claude version. Claude's
[Agent SDK features](https://code.claude.com/docs/en/agent-sdk/claude-code-features)
page lists what each setting source loads:

- `user`: `~/.claude/settings.json`, `~/.claude/CLAUDE.md`,
  `~/.claude/rules/*.md`, and the user skills, commands and subagents.
- `project`: `<cwd>/.claude/settings.json` and its hooks, and `CLAUDE.md` and
  `.claude/rules/*.md` in the cwd and in every parent directory.
- `local`: `CLAUDE.local.md` in the cwd and every parent directory, and
  `<cwd>/.claude/settings.local.json`.
- Always: managed policy, `~/.claude.json`, and auto memory unless
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` is set. A user `settings.json` `env`
  block wins over that process variable (probed).

Claude's `--setting-sources` flag selects these sources. The SDK has no option
for it, because a launch without the `user` source keeps the user instructions
for the usual Host layout and removes guardrails:

- The 2.1.302 memory loader looks for project files in every parent directory
  of the cwd. For an Agent home under `$HOME`, it then loads `~/CLAUDE.md`,
  `~/.claude/CLAUDE.md` and `~/.claude/rules/*.md` as project files. A local
  probe against a fake endpoint confirmed this.
- The launch drops the user's permission rules and hooks. Under the default
  `--dangerously-skip-permissions` these are the remaining guardrails.
- It drops the `env` block and `apiKeyHelper` of the user settings. If the
  provider login or `ANTHROPIC_BASE_URL` lives there, Claude cannot reach the
  provider.
- Managed policy and auto memory still load.

Claude's `claudeMdExcludes` setting takes glob patterns that match absolute
file paths, at any settings layer. In the local probe, `--settings` with
patterns for `~/.claude/CLAUDE.md` and `~/.claude/rules/**` removed those two
files and kept the user settings. `~/CLAUDE.md` still loaded, as a project
file. To remove every instruction file above the Agent home, the patterns
must name each parent directory. The paths also depend on `CLAUDE_CONFIG_DIR`
and on symlinks.

#### `agentUserContext`

`ClaudeAdapterOptions.agentUserContext: 'excluded'` gives an Agent task (a run
whose manifest has an `agentRef`, as every `task.offer` does) only SDK, Host
and Agent-home inputs. A run without an `agentRef` is unchanged: a parent
`CLAUDE.md` of a workspace is a real project instruction.
The default, `'inherit'`, sets nothing. The anchor is the sealed
`lease.canonicalHome`, never the cwd, so a memory reader in
`<home>/.byok/runs/<taskId>/` still loads the home's files through Claude's
parent walk. Under `excluded` an Agent task starts with:

- `--strict-mcp-config`, also when the task has no servers (then without
  `--mcp-config`). The task toolset servers and the SDK's own servers stay,
  because they are in the task's `--mcp-config`. The servers of
  `~/.claude.json` do not load (probed). Project `.mcp.json` servers, plugin
  servers and claude.ai connectors do not load either (inferred from the
  binary and its help text; not probed). With an enterprise
  `managed-mcp.json`, Claude exits at startup, as it already does for every
  launch with `--mcp-config`; the start then fails as an early exit.
- A `--settings` file, `claude-settings.json` (mode 0600) in the execution's
  SDK scratch directory, removed with it. Its `claudeMdExcludes` names
  `CLAUDE.md` and `rules/**` of the config directory (`CLAUDE_CONFIG_DIR`, else
  `.claude` in `HOME`, or in `USERPROFILE` on Windows) unless that directory,
  or its real path, lies inside the Agent home. It also names `CLAUDE.md`, `CLAUDE.local.md`,
  `.claude/CLAUDE.md` and `.claude/rules/**` of every directory strictly above
  the Agent home, up to but not including the filesystem root. Everything at
  and below the Agent home stays. Claude turns `\` into `/` before it
  matches, so the patterns use `/` and cannot escape glob syntax. In the
  directory part of a `rules/**` pattern, each of `( ) [ ] { } * ? ! @ + | ^ $`
  becomes `?`.
- In the same file, `env.CLAUDE_CODE_DISABLE_AUTO_MEMORY` set to `1`. The flag
  layer outranks a user `settings.json` `env` block. The process variable and
  `autoMemoryEnabled: false` do not (probed).
- In the same file, `outputStyle` set to `default`. It outranks a user
  `outputStyle`, so neither the style file's text nor the system-prompt
  section that refers to an output style reaches the model (probed on
  2.1.319, #1564).
- `--setting-sources` untouched. The user's settings, deny rules, hooks,
  `apiKeyHelper`, model and env still apply (probed for deny rules, a hook,
  model and env).

The start fails as a non-retryable `authority` failure, with a reason that
names no path, when the Agent manifest has no sealed absolute, normalized
`lease.canonicalHome`, when its cwd is not the home or inside it, or when
`CLAUDE_CONFIG_DIR` is set but not absolute.

The option affects new sessions only. In the probe, a session started without
it and resumed with it still carried the user instruction files and the auto
memory in its first history message. A Host that turns the option on should
start fresh Agent sessions (drop `sessionRef`).

Under `excluded` these still load and can reach the model:

- Output of the user's hooks that add context, such as SessionStart and
  UserPromptSubmit (probed on 2.1.319, #1564). Hooks merge across setting
  layers, so the flag layer cannot remove one event's hooks, and
  `allowManagedHooksOnly` takes effect only in managed policy. Dropping the `user` setting source also drops the
  guard hooks, such as PreToolUse, and the deny rules (see above);
  `disableAllHooks`, `--bare` and `--safe-mode` drop every hook (from the
  help text; not probed).
- The user's skills: their names, and depending on the frontmatter their
  descriptions, appear in the skill listing (probed on 2.1.319, #1564).
- The user's commands and subagents, installed plugins' skills and hooks, and
  managed policy, including a managed `CLAUDE.md`, which cannot be excluded.
  Not probed.

Claude declares `userInstructions`, `userOutputStyle` and `userMemory` for
`excluded`. The runtime contract suite checks each at the qualified version
with a marker that appears when inherited and is absent under `excluded`: a
user `<config>/CLAUDE.md`, a user `outputStyle`, and auto memory in
`<config>/projects/<cwd key>/memory/MEMORY.md`. A `CLAUDE.md` in a parent of
the Agent home is also asserted absent under `excluded`. No case covers the
user `rules/` directory. The Agent home's own
`.claude/settings.json` `outputStyle` is kept out too, because the flag
layer's `outputStyle: "default"` outranks it; the suite pins that.
`userSkills` and `userHookContext` are `no`, for the sources listed above.

On Windows the adapter writes the same patterns, and fixture tests cover a
win32 home. No Claude on Windows was probed: drive-letter case, `\\?\` paths and
junctions are unverified, so a Windows Host should check the result with its
own installation.

`createDaemon` builds the Claude adapter without options. A Host sets the
option on its own `ClaudeAdapter` through `createDaemonWithAdapters`.

### Codex: user-level configuration

A custom provider selects model routing, not all Codex network destinations.
Even with plugins disabled, eligible ChatGPT authentication can trigger a
separate authenticated cloud-config request. See [custom-provider background
services and evidence limits](researches/2026-10-28-codex-custom-provider-background-services.md).

The [Codex adapter](../packages/client/src/adapters/codex/codex-adapter.ts)
starts the user's app server with the supplied environment. Native config remains
in effect except for explicit adapter overrides such as sandbox and approval
policy; `sandboxMode: 'inherit'` leaves even that sandbox choice to native config.
Upstream documents user `config.toml` and global `AGENTS.override.md` / `AGENTS.md`
under `CODEX_HOME` (normally `~/.codex`), with project instruction discovery added
for the working directory. See [configuration](https://developers.openai.com/codex/config-basic)
and [instruction discovery](https://developers.openai.com/codex/guides/agents-md).

The Codex 0.160.0 app server always reads `$CODEX_HOME/AGENTS.override.md`,
else `$CODEX_HOME/AGENTS.md`, and puts it before the Agent home's `AGENTS.md`
in the same instruction block. No configuration key, flag or environment
variable turns that file off. `project_doc_max_bytes = 0` stops only the
project files. The `config`, `base_instructions` and `developer_instructions`
fields of `thread/start` and `thread/resume` do not remove the user file, and a
per-thread MCP override does not either. The only way to keep it out is a
different `CODEX_HOME`, which `agentUserContext` provides.

#### `agentUserContext` (Codex)

`CodexAdapterOptions.agentUserContext: 'excluded'` (or
`runtimes.codex.agentUserContext`) runs an Agent task (a run whose manifest
has an `agentRef`) with `CODEX_HOME` set to an SDK-owned directory,
`codex-home`, in the execution's scratch. A run without an `agentRef`, and the
default `'inherit'`, are unchanged.

The option controls which user context Codex loads: under `excluded`, the
user's `AGENTS.md` and memories do not reach the model. It is not a filesystem
boundary. The Agent's own tools can still read user files, and a path through
a linked directory, such as `codex-home/rules/../AGENTS.md`, resolves to the
user's file. Codex does not open such a path itself.

The directory starts with only symbolic links. These link to the user's
`CODEX_HOME` (`$CODEX_HOME`, else `~/.codex`), each one only when the user has
it:

- `auth.json`: the login. A ChatGPT login refresh writes through the link.
  Codex 0.160.0 opens the file through the link and writes it in place;
  0.167.0 and later resolve the link, write a temporary file beside the target
  and rename it onto the target, so the link stays and the user's file gets the
  new refresh token. From 0.169.0 the commit lock is also taken beside the
  resolved target, so the user's own Codex and the Agent task share it.
  Codex refuses to save to a hard-linked file (0.167.0, and on Windows too in
  0.169.0), so the SDK uses symbolic links only.
- `config.toml`: the user's model, provider, sandbox and other configuration,
  including its `developer_instructions`, still apply.
- `rules/` and `hooks.json`: the user's command rules and hooks are guardrails
  and are linked so that Codex can apply them. Whether a user hook runs under
  `excluded` was not probed.

These link to the Agent's own thread store, which the adapter creates in the
Agent home (`lease.canonicalHome`):

- `sessions/` to `<Agent home>/.byok/codex/sessions`, and `archived_sessions/`
  to `<Agent home>/.byok/codex/archived_sessions`. Each execution has a fresh
  `codex-home`, and a resume finds the thread through the rollout in this
  store, so a later task of the same Agent resumes its thread. The user's
  thread store is never linked: Codex cannot resume or list the user's
  threads. The adapter creates the store only through real directories inside
  the Agent home, and refuses the start when `.byok`, `.byok/codex` or the
  store is a symbolic link. The store is the `codex-session-store` retention class
  ([storage layout](host-local-storage-layout.md)): a rollout expires 31 days
  after its last write by default (`storage.retention.ttlMs['codex-session-store']`,
  at least `session-ledger` plus one day) and is kept while the thread's session ledger lives. A thread that keeps chatting stays
  resumable, and a thread a running task holds is never pruned. A resume of a
  pruned thread fails closed through the missing-thread path below.

A Bot that switches from `inherit` to `excluded` cannot resume the threads it
made under `inherit`, because they are in the user's thread store. Such a
resume fails closed through the existing missing-thread path, as a
non-retryable failure; start a new thread.

`AGENTS.md`, `AGENTS.override.md`, `skills/`, `memories/` and the plugin cache
stay out. The app server starts with `features.plugins = false`, as under
`agentUserMcpServers`, and with `features.memories = false`. The memory
setting matters even with `memories/` left out: with the user's
`[features] memories = true`, Codex runs a background memory agent that
extracts from the thread store, calls the user's provider and writes
`memories/` into the SDK home. Codex also loads user skills from
`$HOME/.agents/skills`, outside `CODEX_HOME`, so `isolation.userSkills` stays
`false`. User MCP servers in `config.toml` still start unless
`agentUserMcpServers` is also `excluded`.

Codex adds its own per-execution state to `codex-home` as it runs:
`state_5.sqlite`, `logs_2.sqlite`, `memories_1.sqlite`, `queue_1.sqlite`,
`goals_1.sqlite` and `thread_history_1.sqlite` with their `-wal` and `-shm`
files, `installation_id`, `.sandbox_migration`, `skills/.system`,
`shell_snapshots/`, `thread-writer-locks/` and `tmp/` (observed on 0.167.0).
They start empty, and the resume and isolation checks pass with them. The
session closes the app server before the scratch is released, and the release
removes the whole `sdk` directory, `codex-home` with these files included,
without following the links.

The start fails as a non-retryable `authority` failure when:

- The task has no sealed Agent home for its thread store, or its store path is
  not a real directory inside the Agent home (for example a symbolic link an
  earlier task left there). Reason: `codex Agent user context exclusion refused: the Agent home thread store is not a real directory inside the Agent home`.
- Codex's effective `cli_auth_credentials_store` (from `config/read`) is not
  `file`. A keyring entry is keyed by the `CODEX_HOME` path, so the SDK home
  would not find the login, and a keyring save deletes `auth.json`, which is the
  link. Reason: `codex Agent user context exclusion refused: cli_auth_credentials_store is <mode>; an SDK-owned CODEX_HOME supports file credentials only`.
- The user's `CODEX_HOME` does not exist, or has no `auth.json`. Without the
  link, a file-mode login would save `auth.json` in the SDK home and lose it
  at cleanup. Reason: `codex Agent user context exclusion refused: the user CODEX_HOME has no auth.json; log in to Codex with file credentials first`.
- On Windows, the account may not create symbolic links (`EPERM`: Developer
  Mode is off and the daemon is not an administrator) although detection
  allowed it, because the privilege changed after the probe described below.
  Reason: `codex Agent user context exclusion refused: Windows refused to create a symbolic link (EPERM); turn on Developer Mode, run the daemon as an administrator, or set agentUserContext to 'inherit' on this device`.
  Otherwise Windows behaves as the other platforms.

On Windows, `excluded` needs an account that can create symbolic links
(Developer Mode on, or the daemon running as an administrator). `auth.json`,
`config.toml` and `hooks.json` are files, and Windows has no unprivileged
alternative that keeps one login: a junction only links a directory, Codex
refuses a hard link, and a copy splits the refresh token. With
`agentUserContext: 'excluded'` on win32, `detect()` therefore creates one file
link in the OS temp directory, removes it, and keeps the answer for the
process. Without the privilege, detection refuses with
`agent_user_context_unavailable`, and every Codex task on this device is
declined before claim, including tasks without an `agentRef`: the decline
carries `runtimeUnavailable.cause: 'agent_user_context_unavailable'`,
`retryable: true` and the reason `agent_user_context_unavailable: runtime "codex" cannot keep user context out on this device. Windows refused to create a symbolic link (EPERM); turn on Developer Mode, run the daemon as an administrator, or set agentUserContext to 'inherit' on this device`.
To fix it, turn on Developer Mode, or set `agentUserContext` back to
`'inherit'` for this device, then restart the daemon: the refusal is kept for
the life of the process, so a change takes effect only at the next start. The keyring credential store is no alternative:
its entry is keyed by the `CODEX_HOME` path (above). Probed on Windows 11
(build 26100) with Codex 0.169.0, a standard account with Developer Mode on:
file links, directory links and the rename onto a resolved target work, and a
recursive removal of the SDK home does not follow its links (#2241).

The credential store check runs on the started app server, through
`config/read`, before the thread opens.

Probed on Codex 0.160.0 and 0.167.0 through the runtime contract suite with a
loopback provider and a placeholder login:

- The user `AGENTS.md` and memory summary reach the model under `inherit` and
  not under `excluded`, and the Agent home's `AGENTS.md` still does.
- A second execution resumes the first execution's thread from the Agent home
  store, its thread requests carry the first turn, and the user's
  `CODEX_HOME` gets no `sessions/` (`codex.resume.excluded`).
- With the user's memories on, no memory-agent request is made and no
  `memories/` is written in the SDK home (`codex.memoryPipeline.excluded`).
- No request leaves for another host.

A real ChatGPT token refresh was not run; the refresh write path comes from
the Codex source of both versions.

#### `agentUserMcpServers` (Codex)

`CodexAdapterOptions.agentUserMcpServers: 'excluded'` gives an Agent task (a
run whose manifest has an `agentRef`, as every `task.offer` does) only the
task's and the SDK's MCP servers. It changes MCP servers only; the user's
`AGENTS.md` still loads unless `agentUserContext` is also `excluded`. A run without an `agentRef`, and the default
`'inherit'`, are unchanged. The adapter works on the session's own
app server, through two caller-owned steps of the
[vendored session](../packages/client/vendor/oar/PROVENANCE.md):

- Before the thread opens, `config/read` for the task cwd lists the servers of
  the user and project `config.toml` layers. Each one that is not a task
  server gets `enabled = false` in the `thread/start` or `thread/resume`
  `config`, and the same `config` sets `features.apps = false` and
  `features.plugins = false`. A user server with the name of a task or SDK
  server refuses the start, because Codex would merge the user's `env`, `cwd`
  and tool filters into the task server.
- After the open, `mcpServerStatus/list` with the thread id reads the
  thread's servers back. Any server outside the task that is not `disabled`
  refuses the start. A plugin server is named with its plugin id, and is
  refused even when it has the name of a task server.

Codex keeps no MCP servers per thread, so a resume carries the same `config`:
the option also covers resumed threads. On a resume, Codex may start a queued
turn before the read-back. That turn already runs with the overrides, and a
failed read-back stops the app server.

`features.plugins = false` turns off the thread's plugins altogether, with
their skills and commands, not only their MCP servers. Plugin servers are not
in `config/read`'s `mcp_servers`, so the feature switch is the only per-thread
way to remove them.

Probed on Codex 0.160.0 and 0.164.0 in a synthetic `CODEX_HOME` with the
network denied: a user stdio server, a dotted name and a trusted project
server read back as `disabled`, a plugin server disappeared with either
`features.plugins = false` or `plugins."<id>".enabled = false`, and the
user's `model` and `sandbox_mode` still applied. The same overrides as launch
`-c` arguments did not disable the servers, and a quoted dotted key stopped the
app server, so the adapter does not use them. Connectors need a ChatGPT login
and were not probed: that `features.apps = false` removes them is inferred. If
Codex still starts its connector server (`codex_apps`), the read-back refuses
the start.

The start fails as a non-retryable `authority` failure, class `unknown`. The
reason names servers and plugin ids, never paths:

- `codex Agent user MCP server exclusion refused: user MCP servers share a name with task servers: <names>`
- `codex Agent thread still runs MCP servers outside the task: <names>`
- `codex Agent user MCP server exclusion refused: config/read returned no readable configuration`
- `codex Agent user MCP server exclusion refused: mcpServerStatus/list returned a reply it cannot read`
  (also for a cursor that does not end within 64 pages)

A failed `config/read` or `mcpServerStatus/list` request fails the open as any
other app-server error does.

`createDaemon` does not set the option. A Host sets it on its own
`CodexAdapter` through `createDaemonWithAdapters`.

### Grok: user-level configuration

ACP `terminal: false` does not hide Grok 1.0.52's native terminal tool. The SDK
does not provide a hidden-terminal mode; see the [qualified observation and
limits](researches/2026-10-28-grok-terminal-capability-boundary.md).

The [vendored launch profile](../packages/client/vendor/oar/runtimes/grok/session.ts)
uses `agent --always-approve --no-leader stdio`; the adapter forwards the task
environment. `grok agent` 1.0.52 has no flag for rule loading or folder trust.
Grok's [Project rules guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/12-project-rules.md)
loads these home sources wherever Grok starts:

- `$GROK_HOME/AGENTS.md` and `$GROK_HOME/rules/` (normally under `~/.grok/`).
- `~/.claude/CLAUDE.md` and `~/.claude/rules/`, under the
  `compat.claude.agents` and `compat.claude.rules` cells.
- `~/.cursor/AGENTS.md` and `~/.cursor/rules/`, under the
  `compat.cursor.agents` and `compat.cursor.rules` cells.
- Each `[paths] extra_rule_dirs` entry, also without folder trust.

Project `AGENTS.md` loading requires folder trust. In a trusted folder, the
`agents` and `rules` cells also cover the project `.claude/CLAUDE*.md`,
`.claude/rules/` and `.cursor/rules/`, and a top-level project `CLAUDE.md`
stays recognized (from the guide; not probed).

`GrokAdapterOptions.compatInstructions: 'disabled'` sets
`GROK_CLAUDE_AGENTS_ENABLED`, `GROK_CLAUDE_RULES_ENABLED`,
`GROK_CURSOR_AGENTS_ENABLED` and `GROK_CURSOR_RULES_ENABLED` to `0` on the
Grok agent process. Commands that Grok asks the client to run do not get
them. Children that Grok starts itself, such as stdio MCP servers and hooks,
may inherit them. The
[configuration guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/05-configuration.md)
puts an environment variable before `config.toml`, so the user's own
`compat` settings do not turn these cells on again (from the guide; not
probed). The default, `'inherit'`, sets nothing. With `'disabled'`, these
stay:

- `$GROK_HOME/AGENTS.md`, `$GROK_HOME/rules/` and `extra_rule_dirs`. No
  environment variable controls them, and the `GROK_CONFIG` overlay cannot set
  `paths` or `compat`.
- The Claude and Cursor `skills`, `hooks` and `mcps` cells, with their
  configured values.

`agentUserContext: 'excluded'` keeps these out of Agent tasks by moving
`GROK_HOME`; see below. Without it, Grok declares none of the five
user-context bits, with or without `compatInstructions: 'disabled'`. With the
four variables, `grok inspect --json` 1.0.52 lists the four Claude and Cursor
files as `disabled`; without them, as `enabled`. The probe ran in a synthetic
home with the network denied. `inspect` reports discovery, not prompt text.

#### `agentUserContext` (Grok)

`GrokAdapterOptions.agentUserContext: 'excluded'` (`runtimes.grok.agentUserContext`)
applies to Agent tasks (runs whose manifest has an `agentRef`); other runs and
the default `'inherit'` are unchanged. Under `excluded`, the Grok agent process
and its `grok inspect` probe run with `GROK_HOME` set to
`<execution scratch>/grok-home`. That directory holds symbolic links only, never
copies or hard links:

- to the user's `auth.json`, `config.toml`, `trusted_folders.toml` and `hooks/`,
  where present (the user `GROK_HOME` is `$GROK_HOME`, else `~/.grok`);
- `sessions/` to the Agent's own store, `<Agent home>/.byok/grok/sessions`,
  created so that every component inside the Agent home is a real directory.
  A later task of the same Agent resumes its session from there. A Bot switched
  from `inherit` cannot resume sessions it made in the user's store. The store
  is the `grok-session-store` retention class
  ([storage layout](host-local-storage-layout.md)): a session folder expires
  31 days after its newest write by default
  (`storage.retention.ttlMs['grok-session-store']`, at least `session-ledger`
  plus one day) and is kept while the session's ledger lives or a task of the
  Agent runs.

The user's `AGENTS.md`, `rules/`, `skills/`, memory, plugins, sessions and
other state stay out; Grok writes its own state (`settings_cache.json`,
`models_cache.json`, `agent_id` and others) into the SDK home, which the
scratch release removes without following links. Hosted terminal commands keep
the task environment. The option also sets the four Claude and Cursor `agents`
and `rules` variables of `compatInstructions: 'disabled'` on the agent process.
Grok then declares `isolation.userInstructions`; `userMemory`, `userSkills` and
`userHookContext` stay `false`.

`[paths] extra_rule_dirs` in the linked `config.toml` still loads. Before the
agent starts, the adapter reads `projectInstructions` from `grok inspect --json`
with the agent's environment and judges each `global` entry by its own marks: it
allows only a Claude or Cursor compatibility file that inspect marks
`vendor: 'claude' | 'cursor'`, `disabled: true` and `compatibilityStatus: 'disabled'`.
Every other `global` entry refuses the start, including partial or contradictory
marks. Probed on Grok 1.0.77 in a synthetic home with the network denied: an
`extra_rule_dirs` file, `$GROK_HOME/AGENTS.md` and `$GROK_HOME/rules/*` are
`global` entries without a vendor, also when `extra_rule_dirs` points into
`~/.claude`; `[paths]` in the `GROK_CONFIG` or `GROK_CONFIG_PATH` overlay
is ignored; a project `.grok/config.toml` in an untrusted folder adds none. The
runtime contract checks that `$GROK_HOME/AGENTS.md`, `$GROK_HOME/rules/` and
`~/.claude/CLAUDE.md` reach the model under `inherit` and not under
`excluded`.

The option controls which user context Grok loads; it is not a filesystem
boundary. The start fails as a non-retryable `authority` failure, class
`unknown`, with reasons that name no paths:

- `grok Agent user context exclusion refused: Grok still loads <n> user instruction file(s) outside the task, such as [paths] extra_rule_dirs`
- `grok Agent user context exclusion refused: grok inspect failed`
- `grok Agent user context exclusion refused: the task has no sealed Agent home for its session store`
- `grok Agent user context exclusion refused: the Agent home session store is not a real directory inside the Agent home`
- `grok Agent user context exclusion refused: the user GROK_HOME has no auth.json and XAI_API_KEY is not set`
- `grok Agent user context exclusion refused: the user GROK_HOME does not exist`
- `grok Agent user context exclusion refused: the SDK-owned GROK_HOME is not supported on Windows`, before any link is tried, until #2241 settles how a Windows account without symbolic-link privilege links the login

Whether a login refresh through the linked `auth.json` reaches the user's file
is being verified (#2239).

##### A login Grok writes over the link

If Grok writes a refreshed login over the `auth.json` link (a write by rename),
that file may be the only copy of the new credential. The SDK keeps it where
Grok wrote it and stops:

- **Where it is.** `<scratch root>/exec/<execution token>/sdk/grok-home/auth.json`,
  with the mode Grok gave it, in the execution directory (`0700`). The SDK
  detects it by `lstat` only, as a regular file at that one path; it never
  reads, copies, moves or deletes it, and never writes it to the user's
  `GROK_HOME`, because the user's own Grok may have refreshed meanwhile.
- **How it is reported.** The execution's release fails with a `cleanup`
  `RuntimeDisposalFailure` that names the path and keeps the scratch. Every
  retention pass then skips that one execution in its `exec-sdk` and
  `exec-runtime` sweeps and reports a `retention-failure` event with code
  `grok_login_preserved` and the `path`; other executions are reclaimed as
  usual.
- **What it blocks.** Every Grok task of the daemon (all executions under the
  same scratch root, `excluded` or not) refuses to start, as a non-retryable
  start failure:
  `grok start refused: a login Grok wrote over the linked auth.json is held at <path>; once you confirm which login to keep, move it back to the user GROK_HOME auth.json (~/.grok/auth.json by default) yourself or delete it, then log in to Grok again; until then every Grok task on this device refuses`.
- **How to resolve it.** Confirm which login to keep, then move the file back
  to `~/.grok/auth.json` yourself or delete it, then log in to Grok again. No
  SDK call or marker is needed: the next Grok start proceeds, and the next
  retention pass reclaims the execution. The SDK offers no API that resolves
  it for you.

#### `agentUserMcpServers` (Grok)

`GrokAdapterOptions.agentUserMcpServers: 'excluded'` applies to Agent tasks
(runs whose manifest has an `agentRef`, as every `task.offer` does); a run
without an `agentRef`, and the default `'inherit'`, are unchanged. Grok has no per-process switch for the servers of
`~/.grok/config.toml`, a project `.grok/config.toml` or `.mcp.json`, or
plugins, and `GROK_CONFIG` cannot set `disabled_mcp_servers`. So the adapter
turns off what it can and refuses the start when anything else is on:

- It sets `GROK_CLAUDE_MCPS_ENABLED`, `GROK_CURSOR_MCPS_ENABLED` and
  `GROK_MANAGED_MCPS_ENABLED` to `0` on the Grok agent process.
- Before the agent starts, it runs `grok inspect --json` with the agent's
  command, task cwd and environment, through the same `spawnFn`. The start
  fails if inspect lists an MCP server that is not `disabled`, or an enabled
  plugin that provides MCP servers, or if inspect fails, times out (5 s),
  prints more than 16 MiB or prints output the adapter cannot read.

A user who keeps all their servers in `~/.claude.json` or `~/.cursor/mcp.json`
can run Agent tasks; any enabled server in a Grok-native source stops them.
The Host reads which ones from the failure reason. Two sources are not
detected:

- A server turned on while the session runs: a project `.grok/config.toml`
  hot-reload, `/mcps` or `grok mcp enable`.
- Managed MCP that an administrator pins on: `managed_mcps.enabled` is a
  `pin` key, and offline inspect does not show managed servers.

`inspect` reports discovery. It over-reports in two places, which refuses
more, never less: a server in `disabled_mcp_servers` is listed without a
`disabled` mark, and a project `.mcp.json` in an untrusted folder is listed.
A plugin shows only how many servers it provides, so the reason names the
plugin. Inspect also extracts its user guide into `$GROK_HOME/docs/`, as
every Grok start does.

Probed on Grok 1.0.52 and 1.0.62 in a synthetic home with the network denied:
with the variables, `grok inspect --json` lists the `~/.claude.json` and
`~/.cursor/mcp.json` servers as `disabled`, and the `~/.grok/config.toml`,
project `.grok/config.toml` and `.mcp.json` servers and the plugin as before.

The start fails as a non-retryable `authority` failure, class `unknown`. The
reason names servers with their inspect source type, and plugins, never
paths:

- `grok Agent user MCP server exclusion refused: Grok still loads MCP servers outside the task: <name (source)>; enabled plugins provide MCP servers: <plugins>`
- `grok Agent user MCP server exclusion refused: grok inspect failed`

### Pi: user-level configuration

The ordinary [Pi RPC host](../packages/client/src/bin/pi-rpc-host.ts) deliberately
loads the user's extensions and skills beside SDK extensions. Its task MCP launch
file does not disable the normal resource loader or all ambient context sources.
Credential custody and environment filtering also do not establish prompt
isolation: the allowlisted environment retains home/config discovery paths.

Pi 1.9.1 reads its agent directory, `$PI_CODING_AGENT_DIR` or else
`~/.pi/agent`. From it, Pi loads a context file (`AGENTS.override.md`,
`AGENTS.md` or `CLAUDE.md`), `SYSTEM.md`, `APPEND_SYSTEM.md`, extensions,
prompts, themes and skills. It also loads skills from `~/.agents/skills`. The
context walk goes from the cwd up to the filesystem root and does not stop at
the git root. So an `AGENTS.md` or `CLAUDE.md` in `~` loads for an Agent home
below `~`. The SDK host accepts no Pi resource flag. The agent directory also
holds `auth.json`, `models.json` and the sessions. The SDK has an ordinary-Pi
option for user instructions: Agent tasks accept
`PiAdapterOptions.agentUserContext: 'excluded'` (see
[Pi explicitly authorized resources](#pi-explicitly-authorized-resources)).
`agentUserContext: 'excluded'` excludes user-level resources and the instruction
files of every directory above the Agent home. Instruction files in the Agent
home (`lease.canonicalHome`) itself and its subdirectories load as usual, the
same rule as Claude. Under `excluded` the settings are not project-trusted
(`projectTrusted: false` in `pi-session-runtime.ts`), so the Agent home's own
`.pi/SYSTEM.md` does not load either.

On the ordinary RPC lane Pi declares all five user-context bits for
`excluded`. The runtime contract suite checks three at Pi 1.9.1 with markers
that appear when inherited and are absent under `excluded`:

- `userInstructions`: `AGENTS.md`, `SYSTEM.md` and `APPEND_SYSTEM.md` in the
  agent directory.
- `userSkills`: the description of a skill in `<agentDir>/skills/` and in
  `~/.agents/skills/`.
- `userHookContext`: a user extension in `<agentDir>/extensions/` that adds a
  `before_agent_start` message.

`userOutputStyle` and `userMemory` read `yes (no source)`: Pi 1.9.1 has a fixed
system-prompt preamble with no style setting (themes only color the UI and the
HTML export), and no native memory. The same cases show that Host-authorized
task skills and `agentExtensionPaths` still reach the model under
`excluded`. Pi
has no user MCP configuration and no transcript switch, so `userMcpServers`
and `sessionPersistence` are `no`. The durable lane declares no isolation bit,
because Agent resources run only on the RPC lane (#1197).

The host bundles pi-web-access and rpiv-todo as replaceable extensions. When
another loaded extension registers one of their tool, command or flag names,
for example the user's own install of either package, Pi leaves the bundled
one out instead of failing the launch on the name conflict, and the host writes
a line to stderr naming it.

Pi also loads the extensions, skills and packages that `<agentDir>/settings.json`
lists. Under `excluded` that settings file is not read for resources: the host
gives Pi in-memory settings that carry only the model selection below, so none
of those entries load.

`excluded` keeps the model selection of the user's global Pi settings
(`defaultProvider`, `defaultModel`, `defaultThinkingLevel`; project settings are
not read). A new session without an explicit model must start on exactly that
default, which must name a model with configured auth. Otherwise the host exits
before any provider request, instead of taking whichever provider has a key. A
resumed session keeps the model its transcript recorded, and refuses to start
when that model is no longer available.

The [prepared Pi session](../packages/client/src/adapters/pi/prepared-session.ts)
is different: it uses in-memory settings and disables discovered extensions,
skills, prompt templates, themes and context files, supplying the sealed system
prompt and SDK extension explicitly. This is an existing prepared-execution
contract, not a toggle on ordinary Pi. The Host must put the intended Agent-home
persona into the prepared input; the disabled context loader does not load
`AGENTS.md` on the Host's behalf. Provider/auth/model resources and the durable Pi
lane have separate contracts; this does not certify an OS-level sandbox.

### dsh: user-level configuration

The [dsh adapter](../packages/client/src/adapters/dsh/dsh-adapter.ts) runs
every session in the Host's `home` as `DSH_HOME` and refuses `~/.dsh` and
anything below it. It drops ambient `DSH_*` variables and sets `DSH_HOME`,
`DSH_AGENTS_HOME` (an empty `byok-agents-home` directory in that root),
`DSH_PERMISSION_MODE` and `DSH_TELEMETRY_MODE=DISABLED` itself.

dsh 0.2.2-rc.1 reads user context from `$DSH_HOME/AGENTS.md`,
`$DSH_HOME/skills` and `$DSH_AGENTS_HOME/skills` (default `~/.agents/skills`),
and user MCP servers from the profile and home `cordis.patch.yml` files under
`DSH_HOME`. With the SDK root none of the user's own copies apply, so dsh needs
no option. Project context still loads: the workspace `AGENTS.md`/`CLAUDE.md`
(and `.local` overrides) and the project `.agents/skills`. The runtime contract
suite checks this with markers in `~/.dsh` and `~/.agents`. Positive controls
in the adapter's own root show that each source does reach the model there:
`AGENTS.md` in `DSH_HOME` (`userInstructions`), a `personaPrefix` in
`DSH_HOME/cordis.patch.yml` (`userOutputStyle`) and a skill in
`DSH_AGENTS_HOME` (`userSkills`). `userMemory` reads `yes (no source)`: dsh
0.2.2-rc.1 ships no memory package, and the memory MCP server its guide
describes is a user MCP server, which `userMcpServers` covers.
`userHookContext` is `no`: the dsh hook bridge is a separate package that
neither the npm install nor the ACP profile includes, so the suite cannot
exercise it without installing another package.

### agy: user-level configuration

The [agy adapter](../packages/client/src/adapters/antigravity/agy-adapter.ts)
runs on two lanes:

- **Native login lane (default, `device-default` / `subscription`)**: runs
  `agy acp --dangerously-skip-permissions --process-per-session --disable-telemetry`
  with the user's login-shell `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`,
  `XDG_*`, and `DBUS_SESSION_BUS_ADDRESS` intact, with no `GEMINI_HOME`, no
  `--gemini-dir` on ordinary starts, and no Gemini proxy, while stripping
  ambient provider credentials and
  `GEMINI_*`/`GOOGLE_*`/`AGY_*`/`ANTIGRAVITY_*` overrides and setting
  `AGY_CLI_DISABLE_AUTO_UPDATE=true`. agy uses its cached Google sign-in under
  `~/.gemini/antigravity-cli`. Because OAR has no verified separation of user
  configuration from agy's native login, user instructions
  (`~/.gemini/GEMINI.md`), user skills (`.gemini/config/skills/`), user hooks
  (`.gemini/config/hooks.json`), and user MCP servers
  (`.gemini/config/mcp_config.json`) are inherited. The adapter descriptor
  therefore declares `userInstructions`, `userSkills`, `userHookContext`, and
  `userMcpServers` as `false`. Native-lane conversations live in the user's own
  `~/.gemini/antigravity-cli` under the exempt `runtime-session-external`
  retention class: the SDK never brands, measures, or sweeps the user's native
  store. On macOS, a coordinator start (`disableNativeWriteTools: true`) uses
  `<Agent home>/.byok/agy` (`--gemini-dir`) and rewrites
  `antigravity-cli/settings.json` on every start with deny rules
  `write_file(*)` and `command(*)`, keeping the user's Google sign-in while
  refusing file writes and shell commands (including in subagents, swarm
  workers and scheduled jobs). Because agy reads that directory instead of
  `~/.gemini`, the user's `GEMINI.md`, skills, hooks, MCP servers and default
  model are not read there; agy has no search or folder-listing tool, so a
  coordinator has only `read_file` and MCP tools. Tested on agy 1.6.3 on macOS
  arm64 with Google sign-in; Linux and Windows sign-in and the keyed lane
  against real agy were not tested.
- **Keyed BYOK lane (optional, `byok`, when `home` and `resolveKey` are both
  configured)**: points `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and
  `GEMINI_HOME` into the Host's `home` and refuses the user's home and anything
  below `~/.gemini`. It drops ambient `GEMINI_*`, `GOOGLE_*`, `AGY_*` and
  `ANTIGRAVITY_*` variables and the `XDG_*` directory variables, because agy
  reads and removes `antigravity/credential-user-scope` in the user config
  directory. `DBUS_SESSION_BUS_ADDRESS` names a socket in the owned home that
  does not exist: agy looks for the session bus, and an address that cannot
  connect fails as on a host with no bus, without starting `dbus-launch`. Those
  directories also apply to every tool agy runs on the keyed lane (so git and
  `gh` read their config from the owned home, `systemctl --user` stops working
  without `XDG_RUNTIME_DIR`, and a Host that needs a git identity passes
  `GIT_AUTHOR_*`/`GIT_COMMITTER_*` through `runtimeEnvironment`; system-level
  git config, Windows Credential Manager, container sockets, and macOS keychain
  remain outside that boundary). On the keyed lane, user files under `~/.gemini`
  stay out of agy's process home and conversations are kept in `<home>/.gemini/antigravity-cli`,
  expired by the `agy-session-store` retention class (one owned agy home per
  daemon).

Project context loads on both lanes: agy reads `AGENTS.md`, `GEMINI.md` and
`.agents/AGENTS.md` from the workspace, and it walks up to a `.git` root.
`userOutputStyle` reads `yes (no source)`: the agy CLI reference lists no
response-style setting, `verbosity` only sets what the UI shows, and the 1.5.1
binary has none. `userMemory` is `no`: agy has no memory tool, and the store of
its default-off Knowledge Items could not be located, so the SDK makes no
guarantee. `sessionPersistence` is `no`: agy always persists conversations
below its home because resume needs them. The runtime contract suite continues
to exercise keyed-lane isolation (`userInstructions`, `userSkills`,
`userHookContext`, `userMcp`) with positive controls in the adapter's own home.

### Agent task session records

An Agent task runs in the Agent home, but a runtime may save the session
record elsewhere. Deleting the Agent home does not remove such a record. The
SDK does not delete runtime records itself: their paths follow each runtime's
own rules. Whether the SDK can turn a runtime's record off is the
`isolation.sessionPersistence` row of the [capability matrix](#capability-matrix);
for Claude it is `agentSessionPersistence: 'disabled'`, below.

| Runtime | Where an Agent task's session record goes |
| --- | --- |
| Claude | `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<encoded cwd>/<session>.jsonl`, outside the Agent home |
| Codex | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`, normally under `~/.codex`. Under `agentUserContext: 'excluded'`, an Agent task's rollouts are in `<Agent home>/.byok/codex/sessions/` instead |
| Grok | `$GROK_HOME/sessions/<encoded cwd>/<session id>/`, and the `sessions/session_search.sqlite` index, normally under `~/.grok`. Under `agentUserContext: 'excluded'`, an Agent task's sessions are in `<Agent home>/.byok/grok/sessions/` instead |
| Pi, ordinary, Pi login | The settings `sessionDir`, else `<agent dir>/sessions/--<encoded cwd>--/<time>_<id>.jsonl`. The agent directory is `$PI_CODING_AGENT_DIR`, else `~/.pi/agent` |
| Pi, ordinary, Keys profile | `DaemonConfig.piByokLauncher.sessionDir/<time>_<id>.jsonl`, one folder for every execution, which the Host chooses |
| Pi, prepared | None: the session is in memory |
| Pi, durable | `durable-<taskId>.sqlite` replica in the daemon store, disjoint from the Agent home, removed after its retention TTL; the lane recovers from it |
| dsh | `<home>/sessions/<encoded cwd>/<session id>/` in the Host's dsh root, kept so that `agents.resume` works; the adapter never removes it |
| agy, native login | `~/.gemini/antigravity-cli/conversations/<session id>.db` (plus `brain/` and `annotations/`), mixed with the user's own conversations (`runtime-session-external`, never swept by the SDK) |
| agy, keyed BYOK | `<home>/.gemini/antigravity-cli/conversations/<session id>.db` (plus `brain/` and `annotations/`) in the SDK-owned `home`, expired by `agy-session-store` |

What the upstream runtimes offer that the SDK does not use:

- Codex: the 0.164.0 app-server schema has `ephemeral` on `thread/start` (a
  thread that "should not be materialized on disk"), and `codex exec --help`
  lists `--ephemeral`. The [launch](../packages/client/vendor/oar/runtimes/codex/open.ts)
  does not send it. Inferred: 0.160.0 has the field, and an ephemeral thread
  leaves the other `CODEX_HOME` files alone.
- Grok: `grok` 1.0.62 has no persistence flag, and the `session/new` `_meta`
  keys of its agent-mode guide have none. From the 1.0.62 guide and local
  folders; not probed with an SDK session or on 1.0.52.
- Pi: Pi 1.9.1 has `SessionManager.inMemory` and the CLI flag `--no-session`
  ("Don't save session (ephemeral)"). The SDK
  [host](../packages/client/src/bin/pi-session-runtime.ts) opens a saved session
  and accepts no such flag.

#### `agentSessionPersistence`

`ClaudeAdapterOptions.agentSessionPersistence: 'disabled'` starts an Agent
task (a run whose manifest has an `agentRef`, as every `task.offer` does) with
`--no-session-persistence`. Claude 2.1.302
describes the flag as "sessions will not be saved to disk and cannot be
resumed", and it works only with `--print`, which the adapter always uses.
The adapter starts one Claude process per task, so the flag also covers every
follow-up of the task. The default, `'enabled'`, sets nothing, and other tasks
are unchanged.

Such a session cannot be resumed. With this option the descriptor declares
`resume: false`, and an offer carrying a `sessionRef` is declined before claim
with the non-retryable reason `runtime "claude" cannot resume a session`.

Auto memory also writes under `projects/<encoded cwd>/memory/`. This option
does not turn it off; `agentUserContext: 'excluded'` does, and the two
options apply together.

An offline probe of Claude 2.1.302 started `-p --input-format stream-json
--output-format stream-json --verbose` with a temporary `HOME` and
`CLAUDE_CONFIG_DIR`, an invalid `ANTHROPIC_API_KEY` and the network denied by
`sandbox-exec`. No request left the machine; Claude retried the API until the
probe killed it.

- Without the flag, `system/init` carried a `session_id`, and
  `projects/<encoded cwd>/<session>.jsonl` held the user message, the
  attachments and the API request bodies.
- With the flag, `system/init` still carried a `session_id`. Under
  `projects/` there was only an empty `<encoded cwd>/memory/` directory.
- With the flag and auto memory off (the `env` setting that
  `agentUserContext: 'excluded'` writes), there was no `projects/` directory.
- In every run, Claude also wrote `.claude.json` and its backup,
  `sessions/<pid>.json` (the process's cwd and session id) and a failed
  telemetry event under `telemetry/`, none with the instruction text. The
  probe killed the process, so whether a clean exit removes
  `sessions/<pid>.json` is not shown. No tool ran, so `file-history/` and
  `shell-snapshots/` stayed untested.

Fixture tests prove the launch flag, the follow-up on the same process and
the refusal.

As with `agentUserContext`, `createDaemon` builds the Claude adapter without
options. A Host sets this option on its own `ClaudeAdapter` through
`createDaemonWithAdapters`.

### Evidence and remaining qualification

Existing offline evidence includes `environment.test.ts` (environment inheritance),
`claude-adapter.test.ts` (additive MCP launch; under `agentUserContext:
'excluded'`, the strict MCP flag, the settings file and the refusals),
`claude-agent-user-context.test.ts` (exclude patterns for POSIX and win32
homes, a reader cwd, `CLAUDE_CONFIG_DIR`, glob syntax in a parent),
`grok-adapter.test.ts` (the
four variables reach the agent process only with
`compatInstructions: 'disabled'`, and never a hosted terminal command),
`pi-rpc-host.test.ts` (user resources beside SDK extensions),
`pi-prepared-tools.test.ts` (frozen tool surface). The
[evidence note](researches/2026-10-22-634-runtime-user-config.md) records the
pinned-version sources, the Claude loader reading, a local Claude probe
against a fake endpoint, and the `grok inspect` probe. The
[#871/#873 evidence note](researches/2026-10-24-871-873-claude-agent-user-context.md)
records a probe of Claude 2.1.302 with the `agentUserContext` flags in a
synthetic home: user markers and auto memory absent, Agent-home files present,
the user MCP server gone, and the deny rule and hook still in effect. These fixtures check
launch arguments and environment. They do not
prove an installed CLI's entire prompt contains no user rules. No provider
ran, and no global configuration changed.

The [runtime contract suite](runtime-contract.md) binds every isolation bit an
adapter declares `yes` to one of two things, against a loopback provider at the
qualified version:

- A live case. For a user-context bit, a synthetic marker in the user source
  is absent from the Agent task, and a positive control shows the marker does
  reach the model. The control differs by lane: Claude and Pi run the same
  adapter with the user context inherited; agy and dsh put the marker in the
  adapter's own home. `userMcpServers` is checked by whether a
  user MCP server starts (Claude, Codex, Grok and agy with a positive control,
  dsh without), and `sessionPersistence` by whether a transcript is
  written.
- An absent declaration, `yes (no source)`: no live case runs, and the
  evidence is the adapter's absent-sources record (Pi `userOutputStyle` and
  `userMemory`, dsh `userMemory`, agy `userOutputStyle`).

A `no` bit carries no guarantee, and the sources this section lists for it
still reach the model.
Only ordinary Pi declares all five user-context bits, so a Host that
needs an “Agent home only” session reads all five bits of the runtime it
dispatches to. The cases do not cover resume behavior or credential discovery,
and adding persona text alone does not establish isolation.

## Grok

`GrokAdapter` runs Grok Build over ACP: `grok agent --always-approve
--no-leader stdio`, through the vendored OAR Grok profile
(`packages/client/vendor/oar`). The ACP stack is a private entry that
loads at session start, so `@byok-sdk/client/adapters` carries no ACP
dependency.

- Identity: the descriptor id is `grok`. It is not a frozen wire runtime id,
  so a task selects it with the custom-harness identity (`harnessId: 'grok'`,
  server capability `custom-harness`), with `device-default` or `adapter-model`
  selection. When a model is selected (via `adapter-model` or the adapter's
  `model` option), the adapter passes `--model <id>` before `stdio` through
  OAR's `launchArgs` and confirms it via `session/set_model` on both fresh and
  resumed sessions; under `device-default` with no adapter default, `--model`
  is omitted so the user's Grok default stays in force.
- Ownership: the SDK spawns, adopts and reaps the agent process and every
  `terminal/create` command Grok asks the client to run. Each gets the explicit
  task environment. Retained records follow the one rule in
  [Retained records](#retained-records-1932).
- Permissions: Grok runs in its own approve-all mode. A permission request
  that still reaches the client (a user's own shell `ask` rule or `ask` hook)
  is answered `cancelled` and recorded. Grok 1.0.52 then ends the turn as
  cancelled and calls no model, so the task fails as semantic and
  non-retryable unless the SDK asked for the cancel. A `reject_once` answer
  ends the turn the same way. The SDK adds no second permission layer.
- MCP toolsets: `GrokAdapter` declares `mcpLoopbackGateway: true` and
  `requiresMcpToolsetToolObservation: true`, and builds its session on
  `AcpBaseSession`. Task stdio servers and zero-secret loopback HTTP gateway
  URLs go in the ACP `mcpServers` of `session/new` and `session/resume`.
- Closing reply: Grok streams text. The adapter emits one `progress` event per
  text run; a tool call or the turn end closes a run. The daemon publishes the
  last run as the closing reply when Grok does not call `send_agent_message`.
  Sub-agent sessions produce no events for the parent.
- Tool input and MCP projection: `tool_use.input` is the native `rawInput`
  object of the opening `tool_call` frame (or unwrapped `rawInput.arguments`
  for admitted `use_tool` and `CallMcpTool` calls). When that is not an object,
  `input` is left out. Admitted MCP calls carry `mcp: { server, tool }` via
  `mcpEventIdentities(..., 'grok')` or `resolveAdmittedMcpIdentity`, and unwrap
  `rawOutput.type === 'MCP'` (`OkayOutput` or `Error`) into canonical
  `CallToolResult` `tool_result.output`.
- Resume: ACP `session/resume` with the exact id. Its answer carries no id, so
  the resumed identity is the requested one by construction; the conformance
  identity-drift case does not apply. A missing session fails closed.
- Interrupt: `session/cancel`, then a wait for the cancelled prompt answer,
  bounded by `interruptTimeoutMs` (default 1000 ms). OAR still kills the
  process when Grok answers nothing for 10 s.
- Grok's own turns: Grok also runs turns no prompt started (a finished
  background command or sub-agent wakes the session). The vendored OAR
  profile names every SDK prompt and adopts any other Grok turn as the
  session's active turn. A follow-up sent during such a turn is held by OAR
  and sent when that turn closes, so the task turn starts later. An interrupt
  while it is held takes it back: Grok never receives it and the turn ends
  as cancelled. The end of Grok's own turn is not a task turn end; its text
  still reaches the event stream, and its token usage is reported with the
  next task turn. A Grok turn end while no turn is open fails the session as
  a non-retryable infrastructure failure. An interrupt sent before the
  follow-up's prompt is answered waits for that answer, so it takes the held
  input back instead of cancelling Grok's turn. The runtime contract `ownTurn`
  case runs this on the qualified Grok: a background command's completion
  wakes Grok, the follow-up sent during that turn reaches the model after it,
  and each model request's usage is reported once.
- Task turn end and Grok's next turn (#1942): Grok can end the task's prompt
  and start its own next turn before the SDK has published the prompt's
  answer, which waits for the notifications decoded before it. An interrupt
  in that interval sends no `session/cancel`, because the cancel names only
  the session and would stop Grok's own turn: once the prompt's answer is
  decoded, or a queue report names another running prompt, the interrupt
  waits for the task turn to close with its real outcome. This covers what
  the client can observe; the cancel itself is not atomic inside Grok.
  Known limit: when a Grok-own turn starts while the task turn before it is
  being published, its text can appear in that task turn's reply and its
  usage is reported with that task instead of the next. Totals are
  unchanged: no usage is lost or counted twice. This is reopened on a Host
  report of own-turn text inside a task's reply, or a Grok wire capture that
  shows own-turn output inside the publication of a completed task turn.
- Minimum version: 1.0.112, the version OAR 0.156.0 accepts for its native
  ACP contracts. Grok gates its own turns at 1.0.70, and OAR 0.99's native-turn
  wire evidence is 1.0.77. The 1.0.52 probes recorded elsewhere on this page
  were not repeated on 1.0.112 unless they say so; the runtime contract runs on
  1.0.112.
- Failure classes: a 429 is `quota` or `billing` when Grok's answer names a
  spending limit (Grok's free-usage code, or a provider error type such as
  `insufficient_quota`), otherwise `rate_limited`. A -32603 that carries the
  provider's `http_status` is classed by that status (402 is `billing`).
- Detection: `grok --version` (a `warn` verdict when it is not the qualified 1.0.97),
  `grok agent stdio --help` (else
  `refused: acp_unavailable`), and a login signal: `$GROK_HOME/auth.json`
  (default `~/.grok/auth.json`) exists, or `XAI_API_KEY` is set. The file is
  never read and no session opens.
- Agent memory: the daemon puts the memory guidance, including the
  memory-reader read-only rule, into the prompt text, so Grok receives it with
  each instruction. Grok's native project instruction discovery requires folder
  trust; canonical Agent-home cwd alone does not establish that trust. For a
  fresh strict-Agent session, the adapter reads only `AGENTS.md` from the sealed
  lease's canonical home and appends it through `session/new._meta.rules`.
  The file must be a stable regular UTF-8 file, at most 64 KiB; symlinks and
  unsafe reads fail with a non-retryable authority error. Missing/empty files
  add no rules. Reader sessions keep their sealed run cwd; ancestor and run
  directory instruction files are not scanned by this SDK injection. A fresh
  reader runs in `<home>/.byok/runs/<taskId>` and gets the home `AGENTS.md`.
  A resumed reader runs again in the run directory its handoff recorded,
  which must be a direct child of `<home>/.byok/runs/`.
  Persona-bearing Agent resume is refused with `grok Agent persona resume is
  not qualified`: append-only rules cannot safely be reapplied on resume.
  Ordinary non-Agent resume and Agent resume with no persona are unchanged.
  `grok-reader-persona.test.ts` runs these reader cases through the real
  `TaskRunner` and Agent home against the fake ACP agent.
  The adapter does not grant folder trust, change trust configuration, load
  hooks/skills, or replace Grok's built-in prompt. Synthetic ACP fixtures verify
  routing and unchanged launch policy, not model adherence or runtime trust
  semantics. Live persona and unchanged MCP/hooks trust acceptance remain
  pending (#628); no new Grok version is qualified by this change.
- Platforms: macOS and Linux. The descriptor declares
  `platforms: ['darwin', 'linux']`, so detection on Windows is refused with
  `platform_unsupported` and runs no probe, and a daemon dispatches no Grok
  task there. Windows has fixture evidence only. The `adapter-lifecycle-smoke`
  Windows leg runs `grok-windows-contract.test.ts`, which drives the adapter
  directly against the fake ACP agent behind a compiled launcher: one turn, a
  hosted terminal command with the task environment, `session/cancel`, and the
  end of the agent tree and of a hung terminal tree on close. Before Windows
  can join the descriptor, a live Windows run must show detection and the
  login signal with the real `grok.exe`; an ACP session with model selection,
  `_meta.rules` and resume; the shell lines that the real Grok sends, which run
  under `cmd.exe` (the fixture sends only a Node command line); and the end of
  the real agent's own child processes.

The fixture suite proves the adapter contract against a fake ACP agent. It is
not live certification. No live Grok run is part of CI.

## dsh adapter (custom harness)

`DshAdapter` (id `dsh`, #1258) runs DeepSeek Harness (`@deepseek-ai/dsh`, a
developer preview) through the vendored OAR dsh runtime. Each session runs one
`dsh --profile acp` process with the ACP protocol plugin off and OAR's private
bridge plugin on, and talks JSON lines over stdio. No ACP message is exchanged
and `@agentclientprotocol/sdk` does not load. It runs on the custom-harness path (`harnessId: 'dsh'`). It takes no dispatch selection.
`createDaemon` and `createRuntimeAdapters` build it when `runtimeAllowlist` lists
`dsh`. The embedded configuration requires `runtimes.dsh.home`, `model` and
`resolveKey`, with optional `sandbox` and `versionPolicy`.

- Model: `model` names `provider`, `model` and, for `custom`, `baseUrl`.
  `deepseek` selects the DeepSeek API route. `custom` declares an
  OpenAI-compatible route. Other ids select a dsh pi-ai catalog provider.
  The 0600 `--patch` overlay in execution scratch contains the route, the
  name `BYOK_DSH_PROVIDER_API_KEY` and the configured endpoint. `baseUrl`
  rejects credentials and query strings.
- Credentials: `resolveKey` supplies the API key just before every
  authenticated spawn. Only the dsh child receives the value in its env.
  The name matches dsh's tool-process environment scrub and is independent of
  `DEEPSEEK_API_KEY`, which dsh's `web_search` reads.
- Start: dsh validates the selected route when the session opens. The first
  request must then report that route and model; any other value fails closed
  as `authority`.
- Working directory: the process starts in the execution scratch directory,
  so dsh never loads a workspace `.env`. The workspace, realpath-resolved, is
  the session `cwd`. `TMPDIR` is the execution scratch too.
- Host toolsets: `DshAdapter` declares `mcpLoopbackGateway: true` and
  `requiresMcpToolsetToolObservation: true`, and builds its session on
  `AcpBaseSession`. dsh takes stdio entries with `command`, `args` and `env`,
  and `type: 'http'` entries with `url` and `headers` (including zero-secret
  loopback gateway URLs). OAR sends them over the
  bridge stdin after the bridge is ready, and the bridge mounts each MCP
  client in memory and checks it is active before the session opens; none
  reaches the launch patch, argv or the dsh process environment. A mount that
  fails closes the dsh process and fails the start; its message goes through
  the session credential redactor that all six OAR adapters share. Besides its
  credential-name, `Authorization` and URL-password rules, it registers every
  credential-shaped MCP `env` and header value and bare bearer token: eight
  or more characters with a digit or a character other than a letter, `/`,
  `-`, `_` or `.`. Each registered credential is redacted raw and with one or
  two levels of JSON escaping. Plain words such as `production` or
  `application/json` are not redacted, and neither is a value under eight
  characters, even when its name contains TOKEN or SECRET, unless it is inside
  a header or URL of eight or more characters. A name outside `[A-Za-z0-9_-]{1,32}` is declined
  before claim, without a retry. Entries are sent again on every resume.
  Admitted MCP calls matching `mcpEventIdentities` (`mcp__<server>__<tool>`)
  project `mcp: { server, tool }`, parsed `input`, and canonical
  `CallToolResult` `tool_result.output`.
- Permissions: `sandbox` selects `DSH_PERMISSION_MODE`. The default,
  `danger-full-access`, pairs with dsh approval `never`. `workspace-write` and
  `read-only` keep dsh's OS sandbox (seatbelt on macOS, bwrap or landlock on
  Linux). The bridge has no approval channel, so nothing waits on a human: a
  command the sandbox blocks fails with the OS error, and dsh refuses every
  escalation (`sandbox_permissions`) and returns it to the model as a tool
  error. The turn goes on either way. `auto` is declined before claim.
- Events: the adapter reads each native committed assistant message, so each
  `progress` is one message, the descriptor sets
  `progressMessageBoundary: 'event'` and declares no message draft.
  `tool_use.input` is the object parsed from dsh's complete native `arguments`
  string, never a display text, so tool authorization sees the whole input.
  Arguments that are not a JSON object fail the session as `authority`.
  `tool_result.output` carries the content blocks under `content`. `usage`
  carries the root and subagent billed tokens observed before the root turn
  ends, summed from OAR's per-session cumulative totals. Context occupancy
  stays root-only (`contextTokens`, `contextWindow`,
  `contextSource: 'provider'`).
- Turn end: an Attempt is one prompt on one process. dsh's subagents and
  background jobs outlive the turn, and when one finishes dsh opens a root turn
  with no prompt. So on the root turn end the session projects nothing more,
  closes dsh and disposes the owned process tree, and only then reports
  `turn_end` (`dsh.turnEnd`). Work started with `subagent` or `bash` with
  `run_in_background: true` stops there and its
  unfinished work is lost. This is not a failure: the model's own reply says it
  started them. `followUp` is refused; a later turn resumes in a new process
  (`dsh.resume`). After a resume dsh restarts neither: `list_agents` shows the
  subagent `[inactive]`, `job_list` is empty, and the model gets no notice. One
  narrow window remains: a background child that finishes between the root turn
  end and dsh handling the dispose can still start the unprompted turn, and that
  turn's tokens and tool calls reach no `usage` or `tool_use`.
- Failures: a failed turn's class comes from dsh's native code or status. A
  rate limit is a retryable `semantic` failure; the others are non-retryable.
  A resume of an unknown session or from another workspace is a typed refusal,
  reported as `authority`. A dsh process that ends on its own, before or after
  answering, is `runtime_exited`.
- Steering, interrupt and close: `steer` reaches the running turn's next model
  request (`dsh.steer`). An interrupt reads the process table, sends the native
  cancel and waits for the turn end, bounded by `interruptTimeoutMs`. `close()`
  asks dsh to dispose its sessions and flush its log, then disposes the owned
  process tree.
- Process tree: dsh runs each shell tool in its own process group. Closing
  the session reaps them (`dsh.close`). When the dsh root is killed from
  outside (SIGKILL, OOM), disposal ends the tool processes the owned process
  tree observed while the root ran (`dsh.sigkill`,
  [#1269](https://github.com/aimpact-inc/byok-sdk/issues/1269)); a tool started
  within one second of that kill is not seen.
- Detection: `dsh --version` (a `warn` verdict when it is not the qualified
  `0.2.2-rc.1`), then `dsh --profile acp --help`, which also writes the acp
  profile into a new root (else `refused: acp_unavailable`). The probe leaves
  the callback untouched and omits `authPresent`.
- Egress: the DeepSeek route sends `GET https://api.deepseek.com/models` when
  dsh boots with a key. That call is free, but it is traffic. The contract
  suite's custom route has no declared host.
- Platforms: macOS and Linux. dsh ships no win32 build of its native addon.

Evidence: `dsh-adapter.test.ts` (synthetic `fake-dsh.mjs`, offline) and the
[runtime contract suite](runtime-contract.md) against the real qualified dsh.
Locally on macOS with dsh 0.2.2-rc.1, every case passes, `dsh.close`
included; `dsh.sigkill` runs in CI. The design and probes are in
[the dsh adapter plan](researches/2026-11-01-dsh-adapter.md) and
[the bridge probe](researches/2026-11-06-oar-0.91.0-dsh-bridge.md).

## agy adapter

`AgyAdapter` (id `agy`, #1469, #2808) runs the Antigravity CLI over its native
ACP (`agy acp --dangerously-skip-permissions --process-per-session --disable-telemetry`,
plus `--gemini-dir <home>/.gemini` on the keyed BYOK lane) — one process per
Attempt, driven by the vendored OAR Antigravity profile, which loads lazily
through the private `#byok-acp-runtime` entry. `createDaemon` and
`createRuntimeAdapters` build it by default (and when `runtimeAllowlist` lists
`agy`). By default it runs on the user's own Google sign-in under native
`~/.gemini` and advertises `selectionModes: ['device-default', 'subscription']`
(model id optional: absent uses agy's own default model; present selects it via
ACP config). Configuring `runtimes.agy.home` and `resolveKey` together adds
`byok` (`byokProviderId: 'google'`), running keyed sessions in the SDK-owned
home behind the local Gemini proxy. The other options stay on the `AgyAdapter`
constructor.

- Credentials: on the native lane (`device-default` / `subscription`), agy uses
  its cached Google login under native `~/.gemini` with ambient provider
  credentials stripped. On the keyed (`byok`) lane, `resolveKey` supplies the
  Gemini API key just before each authenticated spawn. A missing or invalid key
  fails with non-retryable `auth`. agy passes its whole environment to
  `run_command` and stdio MCP children, so on the keyed lane the real key stays
  in the daemon process behind a per-process loopback proxy on `127.0.0.1`,
  started before agy and closed when agy exits. agy holds that address and a
  random per-session token as its `GEMINI_API_KEY`. The proxy refuses a request
  without the token, replaces the token with the real key, and forwards to
  `https://generativelanguage.googleapis.com`, whatever the request names. It
  stores and logs neither the key nor any body. A proxy that cannot start fails
  the task before agy starts, and that failure is retryable. `agy.keyIsolation`
  proves the key reaches the provider and neither a tool nor a stdio MCP server.
- Residual risk: during a session, commands and MCP servers agy starts can read
  the token and spend the user's quota through the proxy, on any path of the
  Gemini API, but they cannot take the key.
- Network proxy: the daemon's connection to Gemini honors `HTTP_PROXY`,
  `HTTPS_PROXY` and `NO_PROXY` from the runtime environment only, never the
  daemon's own environment. Only `http` and `https` proxy URLs work: `ALL_PROXY`
  is ignored, and a SOCKS URL means a direct connection. A malformed proxy URL
  fails the start, and no proxy URL appears in an error, because it may carry a
  password. agy itself never sends its loopback requests into a configured proxy.
- Login state: with no stored login, the measured model request carries only
  the API key, in `x-goog-api-key`, and no `Authorization` header. Whether agy
  switches to a stored Google login when one exists is not verified, and the
  APPDATA redirection does not affect Windows Credential Manager. Whether agy
  reads the macOS keychain was not checked, and the SDK does not isolate it.
- Host toolsets: `AgyAdapter` declares `mcpLoopbackGateway: true` and
  `requiresMcpToolsetToolObservation: true`, and builds on shared `AcpDialect`
  (`AcpProjection` and `AcpBaseSession`). Pre-admission observation lets tool
  events and authorization rules identify the server and tool; observation
  failures decline the offer before claim. For ordinary tasks, the daemon
  proxies `McpHttpServerConfig` servers, `HostReservedToolsetConfig` servers
  carrying `env`, and servers carrying `approveTools` through the per-task
  `McpLoopbackGateway` with `schemaDialect: 'gemini'`
  (`normalizeMcpToolSchemaForGemini`, capped at 16 MiB). agy receives only
  zero-secret `{ type: 'http', url }` capability URLs, keeping upstream secrets
  out of agy's persisted conversation database (botiverse/oar#392). Still never
  put tokens in plain stdio `args`.
- Instructions: a writer runs in the Agent home, where agy reads `AGENTS.md`
  itself, so nothing is appended. A `memory-reader` runs in
  `.byok/runs/<task>`, which agy does not read from, so the persona is
  appended, on every open because agy replaces its append on resume. If the home
  has `.git`, agy walks up to it and that reader sees the persona twice; agy has
  no root-marker option.
- Tools: MCP tools are `mcp_<server>_<tool>`, verbatim. `run_command`,
  `read_file`, `write_file` and `edit_file` spell their inputs `CommandLine` and
  `Path`, so the projection adds `command` and `path` for tool authorization.
  `tool_use.input` is otherwise the structured raw input of the opening frame,
  never OAR's capped text; a call without one has no input.
- Turn end: an Attempt is one prompt on one process. Subagents and schedules
  run in the background and report no ACP frame, so on `end_turn` the session
  closes agy and disposes the owned process tree before it reports `turn_end`.
  That includes a `run_command` with `IsDaemon`, which leaves the process group
  (`agy.turnEnd`). `followUp` is refused; a later turn resumes in a new process,
  and no wait is needed. Schedules die with the worker: none survived a kill,
  and on resume agy tells the model its background tasks were stopped. What a
  subagent did before the kill reaches no reminder and no audit.
- Permissions: agy still asks for a file outside its workspace, and a
  `cancelled` answer ends the turn as a success, so the adapter answers with an
  explicit option. A writer gets `allow_once`. A `memory-reader` gets
  `allow_once` for reads, `reject_once` for a write below the home outside its
  run directory, and `allow_once` otherwise. `--add-dir` is not used, because it
  would also allow those writes. agy ends the turn after `reject_once`, so that
  Attempt fails as non-retryable `semantic`. `run_command` is never asked.
  `auto` is declined before claim.
- Detection: `agy --version` must satisfy the default minimum version
  (`MINIMUM_AGY_VERSION`, currently `1.6.1`, and the OAR native ACP floor
  `1.5.0`); lower versions are refused as `version_unsupported`. When the caller
  asks for an auth check (`detect()`), the adapter probes native Google sign-in
  via the public OAR `authStatus` reader (`agy models`) without calling any BYOK
  `resolveKey`, reporting `authPresent: true` on `logged_in`, `authPresent: false`
  on `logged_out`, and omitting `authPresent` on `unknown` or a probe timeout
  (the installation stays available). A confirmed sign-in is reused for ten
  minutes per installation, so the daemon's periodic scan does not run the remote
  `agy models` every minute; a signed-out or unknown answer is never reused.
  Task admission (`checkAuth: false`) skips `agy models` and omits `authPresent`.
- Model listing and account usage use the public OAR readers. BYOK runs the CLI
  in the user's native state by default. With `home` and `resolveKey`, it runs
  against the SDK-owned home and proxy. OAR restores the model selection and
  requests cleanup of the catalog probe's conversation on supported versions.
  Login and usage readers get an empty home for optional account metadata probes.
  Only the CLI consults the selected account. Usage checks login through
  `agy models`, runs `/usage` after a confirmed login, and checks `/credits`
  when every model group is exhausted. A signed-out account returns `reauth_required`.
- Message drafts: `messageDraft: true`, backed by ACP `agent_message_chunk`
  (`text_delta`) updates emitted as `message_draft_delta` before the turn
  flushes its final `progress` event.
- Failures: the SDK preserves ACP authentication refusals and timed OAR quota
  notices. A class inferred from prose stays `unknown`. Resume needs `session/list` to
  confirm the saved cwd, else it fails as `authority`.
- Steering redirects the active turn through native ACP. agy reports no usage events.
- Egress: `--disable-telemetry` stops the session's calls to `play.googleapis.com`,
  and `AGY_CLI_DISABLE_AUTO_UPDATE=true` is always set. `agy models` (the sign-in
  check) takes no such flag and sends agy's telemetry to `play.googleapis.com`
  (agy 1.5.25); signed in, it also reaches Google's Code Assist endpoints.
- Platforms: macOS, Linux and Windows.

Evidence: the `AgyAdapter` cases in `grok-adapter.test.ts` (synthetic
`fake-acp-agent.mjs`, offline) and the [runtime contract suite](runtime-contract.md)
against the real qualified agy, including a Windows leg.

## Retained records (#1932)

One rule for Claude, Codex, Grok, agy, OpenCode and dsh. The adapter option
`maxRetainedBytes` (default 16 MiB) is the session kernel's retention limit.
When the native payloads it keeps pass the limit, the oldest are elided in
place: a frame loses its `native` and its tool input and output, and a runtime
request or its reply loses its `native`. Each elided record carries
`elided: true`. Elision runs after every observer has the complete record, so
live events, the closing reply and usage are unchanged, and the newest frame
keeps its payload. The task keeps running; exceeding the limit is not a
failure.

Text and reasoning have their own 16 MiB limit, with no option (#2056).
Past it, the oldest frames have their `text_delta` text and readable reasoning
text emptied and carry `elided: true`; the newest frame stays whole. The text
limit is a separate budget, so a task with much text does not elide native or
tool payloads earlier. Envelopes, `seq` and event kinds are kept. Before #1932,
Codex, Grok, agy, OpenCode and dsh counted their text toward
`maxRetainedBytes` and failed the task past it.

Limit: Grok classifies a failed prompt from the turn's retained frames. If more
than `maxRetainedBytes` of frame payload arrives between a failed
`retry_state` with `context_length` and the final error, the failure class
falls back to text classification and can be less specific than
`input_too_large`.

## Runtime accounts (ADR-066)

Claude declares `accounts: { configDirEnv: 'CLAUDE_CONFIG_DIR' }` and Codex
`accounts: { configDirEnv: 'CODEX_HOME' }`: each variable moves the runtime's
whole configuration and sign-in to another directory. The daemon publishes the
`accounts` bit on those harnesses and the `runtime-accounts` device flag, sets
the variable to a managed account's directory for an offer's `target.account`,
and passes `configDir` to `accountUsage` for that account's quota. Claude Code
2.1+ keeps a non-default directory's macOS keychain item under
`Claude Code-credentials-<first 8 hex of sha256(NFC(dir))>`. Other adapters run
one sign-in. agy reads its sign-in only below the OS home, so it has none.

## Codex and Claude service tiers

Both adapters declare `supportsServiceTier` and `supportsServiceTierFallback`.
The daemon publishes those as optional bits on the named harness and publishes
the `harness-service-tier` device flag when at least one selectable harness
supports it. Other adapters omit both bits.

Codex passes the exact tier to `thread/start` or `thread/resume` and verifies
the reply. Use `fast`, `default`, or a native tier ID offered by the model.
`CodexAdapter.listModels()` can return optional `serviceTierDetails` in
`serviceTiers` order with native labels and descriptions when available. Claude
accepts `fast` and `default`, sets its process-local `fastMode` setting, and
reads `fast_mode_state` from the SDK initialization reply. Claude's model
catalog lists `fast` when the model reports fast mode support.

`serviceTierFallback: 'default'` permits Codex's explicit default tier or
Claude's `off` or `cooldown` report for a requested `fast` tier. A missing or
unacceptable applied-tier readback fails start before the first prompt.
`service_tier` activity reports the applied tier and subsequent native tier
updates.

## Selection and platforms

A Host reads the device’s advertised harness inventory. For an adapter that
advertises `device-default`, `taskRuntimeTarget(descriptor)` from
`@byok-sdk/client/adapters` constructs
`{ lane: 'harness', harnessId: descriptor.id, selection: { mode: 'device-default' } }`.
For other advertised modes, the Host supplies the matching selection.
`descriptor.platforms` lists the supported `process.platform` values:
Claude, Codex, Pi, agy and Cursor declare macOS, Linux and Windows. Cursor on
Windows awaits logged-in live qualification. Grok, dsh and durable Pi declare
macOS and Linux. A descriptor without `platforms` has no platform
restriction. `observeRuntimeDetection` refuses an unsupported platform with
`platform_unsupported` before `detect()` runs, and `projectRuntimeObservation`
gives the same fields the daemon emits in its `runtimes-detected` event. Both
are in the transport-free `./adapters` entry. A refused adapter is not
advertised in `conn.hello`, so the cloud rejects a submit for that harness
before an offer exists. An explicit offer that does reach the daemon is
declined with a `platform_unsupported:` reason and `retryable: true`.
`@byok-sdk/client/testing` exports `fakeRuntimeAdapter(id, behavior)`, whose
descriptor is the real adapter's default descriptor.

On Windows, Claude and Codex find their command as cmd.exe does: PATH order,
then PATHEXT order (#763). They never search the current directory: a command
that is not on PATH gives `not-found`, and the spawn does not search either. A
native `.exe` or `.com` runs directly. npm installs both CLIs as `.cmd` shims,
and Windows cannot start a `.cmd` without cmd.exe. The adapters do not use a
shell, so cmd.exe never interprets a task argument. For an npm shim (cmd-shim
4.1.0 or later, npm 8 or later) of a `#!/usr/bin/env node` bin with no extra
node arguments, the adapter runs the shim's JavaScript entry with the node that
the shim selects: `node.exe` next to the shim, else `node` on PATH.
`BYOK_CLAUDE_BIN` and `BYOK_CODEX_BIN` can name a full `.cmd` path. Older npm
shims, pnpm and yarn shims, shims with node arguments, `#!/bin/sh` shims and
any other `.cmd` or `.bat` are refused as `not-executable`. A refusal names no
local path. Detection and launch use the same resolution. Evidence:
`adapter-task-smoke.mjs` installs fixture packages with the real npm on each
OS. It detects both runtimes through PATH and through the override variable,
and it runs and cancels their tasks through the shims.

## What the qualification suite proves

`packages/client/src/__tests__/adapter-capability-conformance.test.ts` runs the
same assertions for the actual Claude, Codex and Grok adapters. Its test-only runner
lives in `fixtures/adapter-capability-conformance.ts`; it uses the established
prepared-operation path and existing synthetic CLI fixtures. It adds no
production transport, provider dependency, or package dependency cycle.

The shared default-construction assertions require:

- Immutable descriptor facts matching the adapter's behavior.
- Resume through the native operation, with the exact original session ID.
  Claude must emit the real `--resume` argument; Codex must emit
  `thread/resume` and must not silently use `thread/start`.
- Rejection of missing native sessions and mismatched returned identities.
- A separate idle follow-up that retains the native session identity.
- Positive steering evidence using the active Codex turn ID, or Claude's
  typed `SteerUnsupportedError`. Queuing a later turn is not steering.
- No advertised or callable SDK fork/rollback operation.
- Rejection of `confirm` before binary resolution or subprocess invocation.
- Explicit failure of both legacy approve and reject requests when the
  adapter cannot support the interactive product lane.
- Idempotent disposal while a synthetic turn is still active.

The fixtures use an isolated temporary HOME and an explicit environment.
They do not call a model provider or use a real login. A passing fixture
test establishes adapter-contract regression coverage, not live vendor
certification. Codex's existing version admission and the adapter-specific
fixture suites remain necessary evidence; this runner does not replace them.

From the repository root, after the normal frozen dependency install and build:

```sh
cd packages/client
bun run test src/__tests__/adapter-capability-conformance.test.ts
```

The root-required build, typecheck, test, API-surface and version-authority
checks remain release gates. Running only the command above is not a full
repository pass.

## Opt-in native interaction evidence

Constructing a Claude or Codex adapter with `nativeInteractions.onRequest`
enables a local Host callback and `Session.interactions`. The callback receives
its response channel directly, including a request arriving before session startup
returns; a Host must not wait for startup to finish before answering that request.
Neither the remote
boolean approval protocol nor a browser/mobile transport is added. Hosts use
the callback's exact request ID and channel to submit typed answers, and may
read a pending snapshot in that same live process. Restarted/resumed processes
receive a new generation and cannot answer the old process's requests.

- Claude uses the official stdio initialize/can_use_tool protocol for
  AskUserQuestion; other requests are allowed at once without a Host prompt. It
  never emits persistent permission updates. Questions preserve exact question text,
  selected labels, multiple selections and free text. MCP elicitation requests
  (`form` and `url`) are declined at once, with or without `nativeInteractions`.
  Other unknown native controls, reused IDs and malformed requests dispose the
  process.
- Codex 0.160.0 keeps `approvalPolicy: never`; command/file approval requests
  are refused as unsupported. The adapter launches Codex with
  `-c features.default_mode_request_user_input=true`, so questions reach the
  Host outside plan mode; that needs Codex 0.107.0 or later (0.106.0 asks but
  never resolves the request, 0.105.0 ignores the flag). With `nativeInteractions`
  configured, `prepare()` rejects older versions or unrecognized version output
  with `runtime_unavailable`. Questions preserve native question IDs and answer
  arrays. Exact active-turn and resume-thread checks
  precede Host callbacks. Permissions profiles, dynamic tools and MCP
  elicitation remain unsupported. The SDK removes secret answers from the
  matching native tool output. For later model text, the session redactor
  recognizes free-text secrets of at least eight characters that are not
  path-like. A shorter or path-like secret is removed only from the matching
  tool output, and a later model repetition can be visible. A resumed
  session starts with a fresh redactor that has no answers from the earlier
  session.
- Native response writes have bounded acknowledged transport ownership.
  Duplicate equal answers join one result; conflicts/late answers cannot send
  another response. Native cancellation, timeouts, interrupts and process exit
  invalidate requests without converting them to steer text.

`structuredQuestions` describes the installed bridge capability. A task must
also expose the provider's question tool; the user's own agent configuration
can remove it. Native interactions never prompt for tool permission; that is
the task's `auto | all` decision.

The enabled-mode suites are `native-interactions.test.ts`,
`claude-native-interactions.test.ts`, `codex-native-interactions.test.ts`, and
`codex-native-write.test.ts`, with existing control/transport and OAR tests.
All are offline fixtures, not live-provider or desktop certification. Exact
inspected source revisions and hashes are in
[the native protocol inventory](researches/2026-10-06-native-interaction-sources.json).

## Native interaction qualification gate

The SDK interaction lifecycle may be tested independently of a provider
adapter. That does not qualify a provider wire mapping. Before an adapter can
advertise native approval or structured-question support, it needs verified
request and response schemas, exact native ID preservation, an explicit
supported decision set, and adapter tests showing a response reaches its
original native request. Unsupported request kinds must remain unsupported.

Qualification must also exercise cancellation, timeout, duplicate/late
responses, a closed or replaced session, and recovery of pending prompts
within a live session. A new process lifetime needs a new local generation
even if it resumes the same native session ID. A stored prompt or an old
browser form cannot authorize a reply in the replacement process.

Cross-process pending-interaction recovery and remote Host delivery are not
implemented by this matrix. Pending prompt display is not replay authority.
An approval answer is not a steer message. Follow-up text is not a structured
answer. Never substitute one operation to make an unsupported feature appear
to succeed.

## Trajectory evidence

`RuntimeAdapterDescriptor.trajectoryEvidence: 'event-stream'` declares
`Session.events` as the evidence source of the daemon's local execution record
(#553). The declaration states these facts:

- Every `tool_use` and `tool_result` carries its `toolCallId`.
- `turn_end` means that the runtime completed.
- `Session.evidence()` counts runtime output that the session could not turn
  into events: undecoded frames, unmapped frames, and tool results that the
  adapter made itself. The counts cover the whole session up to `close()`.
  The Session must implement `evidence()`, and returns zero counts when
  nothing was dropped.

An adapter without the declaration gets `unknown` records
(`source_not_declared`). A declaring adapter whose started Session has no
`evidence()` gets `unknown` records (`evidence_missing`); the task runs and
ends as usual. A declaration names the collection surface. It does
not prove that each run is complete. The record never changes the terminal or
a retry decision. Downstream read paths and display text are in section 7 of
the [downstream diagnostics guide](agent-diagnostics-integration.md).

- Pi: `PiAdapter` declares `event-stream`. With `durableLane: true` it does not
  declare it, because T0 did not verify the durable worker's own frames and
  respawn path. `PiSession.evidence()` counts stdout lines that are not a JSON
  object, an unterminated last line, and unmapped frame types. It reports no
  synthetic results. The evidence is the
  [Octop T0 note](researches/2026-10-20-octop-t0-pi-trajectory.md) and
  `pi-execution-record.test.ts`. T0 read the emit path of the pinned Pi 1.3.0,
  ran its core with a synthetic model stream, and replayed synthetic RPC
  records. No live Pi run or provider call is part of this evidence. A killed
  Pi process has no pairing guarantee. A run that a kill cuts short is
  `partial`.
- Claude and Codex: not declared. Slice T2 of #553 would add their counts.
  The owner decides on T2 after Pi verification.
- Custom adapters: declare only with your own evidence for the facts above.
  Treat the runtime's routine bookkeeping frames as expected, not unmapped.
  If you do not, every normal run is `partial`. A shared runtime name does not
  inherit the Pi declaration.

## Wrapping a Session

A Host that wraps an adapter or its `Session` (admission, ownership, audit,
metering) keeps the adapter's descriptor, so the wrapped Session must carry
every member that descriptor declares. The daemon binds those members once,
when `start()` returns, and never falls back to "no capability":

- `progressMessageBoundary: 'session'` (Claude) requires
  `Session.progressStartsMessage()`. Without it the daemon closes the session
  and fails the task at start with `runtime_session_incomplete`
  (`task.fail`, non-retryable, failure class `unknown`).
- `trajectoryEvidence: 'event-stream'` (Pi RPC lanes) requires
  `Session.evidence()`. Without it the task runs as usual, and its execution
  record is `unknown` (`evidence_missing`).

A wrapper also yields the inner event objects unchanged, because
`progressStartsMessage(event)` recognizes the objects its own `events`
yielded, and reads `sessionRef` from the live inner session rather than a
copy taken at start.

## Local admission declarations

Four adapter declarations are local facts the daemon reads instead of the
runtime id. None of them reaches the wire, and a custom adapter that shares a
built-in runtime name does not inherit them.

- `RuntimeAdapterDescriptor.coordinator?: 'tools-off' | 'prompt-only'`:
  declares whether and how the adapter serves coordinator (`main`) Turns
  (ADR-057 D2, ADR-064 D6).
  - `'tools-off'`: the daemon maps `coordinator: true` on the offer to
    `disableNativeWriteTools: true`, forwarded on
    `PreparedRuntimeOperation.resolveRuntimeLaunch` and
    `RuntimeOperationStartInput`. The adapter enforces the restriction
    natively while the daemon puts selected MCP servers behind a read-only
    `McpLoopbackGateway`. `ClaudeAdapter` (`--disallowedTools` removing
    `Write,Edit,MultiEdit,NotebookEdit,Bash,PowerShell,Task,Agent` plus
    `--strict-mcp-config`), ordinary `PiAdapter` (`byok.pi.rpc-launch` v13
    `disableNativeWriteTools: true`, excluding `write`/`edit`/`bash`/`powershell`,
    subagents and user extensions), `CodexAdapter`
    (`sandbox_mode="read-only"` excluding user MCP servers) and `AgyAdapter` on
    macOS (`--gemini-dir <Agent home>/.byok/agy` with `write_file(*)` and
    `command(*)` deny rules) declare `'tools-off'`.
  - `'prompt-only'`: `AgyAdapter` (`agy`) on Linux and Windows declares
    `'prompt-only'` (coordinator prompt, skills and post-run memory audit) and
    does not receive `disableNativeWriteTools: true` from the daemon.
  - Omitted (`undefined`): the daemon declines a `coordinator: true` offer
    before claim with non-retryable `coordinator_unsupported`. This applies to
    durable `PiAdapter`, `DshAdapter`, `GrokAdapter`, `CursorAdapter` and
    `OpenCodeAdapter`.
- `RuntimeAdapterDescriptor.readerResourceFolders: boolean`: declares whether
  ordinary `memory-reader` offers on this adapter admit
  `DaemonOfferOptions.resourceFolders` (up to 32 absolute paths outside the
  Agent home; ADR-057 D2). Each Git repository in `resourceFolders` is
  projected into a detached Git worktree at
  `<runDir>/.byok-resource-worktrees/<sha256(source)>` (with `core.hooksPath`
  disabled), reused on resume and reclaimed under the idle Agent-home lease
  after unpinning (`reclaimReleasedReaderWorktrees`). `ClaudeAdapter`
  (`--add-dir`), `CodexAdapter` (`workspace-write` writable roots excluding
  tmpdir/`/tmp` plus `additionalDirectories`), `AgyAdapter` (first
  projected Git worktree in Host order as primary `cwd` with no `--add-dir`;
  non-Git folders decline before claim with `unsupported_input` /
  `resource_folder_requires_git_on_agy`) and ordinary `PiAdapter` (writable
  roots in its internal Pi reader home guard while keeping the Agent home
  read-only) declare `true`. Durable `PiAdapter`, `DshAdapter`, `GrokAdapter`,
  `CursorAdapter` and `OpenCodeAdapter` declare `false`. Non-empty
  `resourceFolders` on a non-reader, prepared, or `readerResourceFolders: false`
  offer declines before claim with `unsupported_input`.
- `RuntimeAdapterDescriptor.providerProfileBinding: true`: the adapter runs an
  exact `byok-profile` dispatch selection. The daemon advertises
  `provider-profile-binding` only when such an adapter also opts into dispatch
  selection and the BYOK launcher is configured. `PiAdapter` declares it.
- `RuntimeAdapter.projectMcpEnvironment(env)`: the environment the adapter's
  task-scoped MCP servers receive. The admission-time MCP probes and helper
  preflights use the same value. Without it, MCP servers receive the task's
  runtime environment unchanged. `PiAdapter` keeps its directory selectors,
  `BYOK_PI_*` names and provider credentials out.

## Host-provided skills by runtime (#1846)

Register local `SKILL.md` files or directories and installed pack names in
`DaemonConfig.skills`. Select them for each Agent offer with `requiredSkills`
(or locally for ordinary local `memory-reader` offers via the
`cloudflareCli.skillId` a Host returns from `resolveOfferOptions`). The daemon resolves the requested IDs
from one snapshot and copies the verified files into the task's scratch
directory before claim:

- Ordinary `PiAdapter`: receives the selected directories as per-operation
  `additionalSkillPaths` (the internal Pi `memory-reader` home guard allows
  reads through the read-only `skills` root).
- `ClaudeAdapter`: receives an isolated per-session `--plugin-dir` staged
  inside the task's SDK scratch directory.
- `CodexAdapter` and `AgyAdapter` (`agy`): staged into
  `<workspace>/.agents/skills/byok-<projectionId>-<basename>` via
  `workspaceTaskSkills` and cleaned up when the execution scratch is released.

| Runtime lane | `capabilities.skills` |
| --- | --- |
| Pi ordinary RPC | yes |
| Claude | yes |
| Codex | yes |
| agy | yes |
| Pi prepared, durable and memory-only | no |
| dsh, Grok, Cursor and OpenCode | no |

The adapter declares `skills: true` after the
[runtime contract suite](runtime-contract.md) proves that a selected Host skill
reaches the model and an unselected one stays out. The daemon advertises
`skill-selection` when a configured adapter declares support. User skills
follow the runtime's existing `isolation.userSkills` behavior.

Use `installSkillPacks` to fill the content-addressed store for registry
`{ pack }` sources. See [Task-scoped skills](spec.md#task-scoped-skills) for
admission, lane restrictions and migration.

## References and ownership

- Source contract: `packages/client/src/types.ts`.
- Adapter evidence: `claude-adapter.test.ts` and `codex-adapter.test.ts`.
- MCP identity on tool events: `docs/protocol.md` §11.7 gives the source per
  adapter. Evidence: `mcp-event-identity.test.ts`,
  `claude-mcp-identity.test.ts` and `codex-events.test.ts`.
- Host recovery boundary: Host reconnect next step (`docs/researches/2026-10-06-host-reconnect-boundary.md`, untracked since #390).
- Architecture: [SDK architecture](architecture/sdk-architecture.md), especially
  the adapter and embedded server boundaries.
- Design reference: [T3 pinned revision](https://github.com/pingdotgg/t3code/tree/3e6b45028ceec5820dacb37dc3852470ebdc9411).
  The extraction adopts capability honesty and explicit lifecycle boundaries;
  it does not import a second agent runtime, WebSocket transport, or computer
  control surface.

### Pi explicitly authorized resources

Embedded Hosts can give Pi ordinary RPC Agent operations trusted executable
extensions using `PiAdapterOptions.agentExtensionPaths`, a list of absolute
local paths. This adapter option applies independently of `agentUserContext`
and `auto | all` tool authorization. The Host authorizes the extension code
and resources it registers. To select Host skills for each operation, use
the [task-scoped registry and selection](#host-provided-skills-by-runtime-1846).
