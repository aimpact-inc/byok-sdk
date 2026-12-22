# Runtime contract suite

Runtime CLIs release on their own schedules. The runtime contract suite
(#1103) runs every adapter against a real installed CLI and checks the
behavior the SDK depends on. Model traffic goes to a loopback provider on
`127.0.0.1`, so no credential or paid call is used (the #1058 and #1072
pattern).

## Cases

Each adapter file under `packages/client/src/__tests__/runtime-contract/`
binds every case either to a check or to an explicit skip with a reason. A
missing case is a type error. An adapter cannot skip a case for a capability
its descriptor advertises: `mcpToolsets`, `messageDraft`,
`toolAuthorizationAuto`, and each `isolation` guarantee (`userInstructions`,
`userOutputStyle`, `userMemory`, `userSkills`, `userHookContext`,
`userMcpServers`, `sessionPersistence`).

A user-context bit (the first five) can instead be declared absent: the
runtime has no such source. The case is then bound to `absent(evidence)`, and
the evidence must be that bit's entry in the adapter's absent-sources record
(`<ID>_ABSENT_ISOLATION_SOURCES` in its capability file): a source location in
the minimum version or an official documentation link. The suite accepts the
declaration only when the descriptor advertises the bit, the evidence is
non-empty and equal to the record entry, and every record entry has its absent
case. The capability matrix shows such a bit as `yes (no source)`. A bit
declared `true` with neither a check nor absent evidence fails the suite.

| Case | Checks |
| --- | --- |
| `detect.version` | `detect()` is available. The suite reads the version text itself, so a broken adapter parser fails here. It also checks the effective version-policy verdict (`allow` for any version `>= minimumVersion`), and that the `conn.hello`/`presence` projection reduces that verdict to `{ state: 'allow', minimumVersion }` without leaking a local `matched` spec. |
| `detect.auth.*` | Runtimes that inspect local auth report `authPresent` for the credential sources they support. agy reports `authPresent` from its native login (`agy models`) without calling the embedded Host's `resolveKey`, and omits it on task admission (`checkAuth: false`). dsh omits `authPresent` and detects without calling `resolveKey`. |
| `mcp.submitResult` | A Host MCP server's `submit_result` call reaches the server, including through deferred-tool mechanisms (Claude `ToolSearch`, Grok `search_tool`/`use_tool`, OpenCode Code Mode `search`, Antigravity `call_mcp_tool`). |
| `instructions.project` | The project instruction file (AGENTS.md, or CLAUDE.md for Claude) reaches the model. |
| `isolation.userInstructions`, `.userOutputStyle`, `.userMemory`, `.userSkills`, `.userHookContext` | In an Agent task with user context excluded, a marker in that user source (instruction file, output style, memory store, skill name, description or body, hook output) does not reach the model. A positive control shows the marker does reach the model: the same adapter with the user context inherited (Claude, Pi), or the marker in the adapter's own home (agy, dsh). A bit declared absent runs no case; its evidence is the absent-sources record (see above). |
| `isolation.userMcp` | With user MCP servers excluded, a user-configured MCP server is not started. Claude, Codex and Grok show it starts when inherited, and agy that a server in its own home is offered; dsh asserts only that it does not start. |
| `isolation.sessionPersistence` | With session persistence disabled, no transcript is written; a persisted session writes one as the positive control (Claude). |
| `drafts` | Streamed text reaches the Agent message draft, either as `message_draft_delta` events or as `progress` deltas, using the daemon's own rule. |
| `gate.auto` | The `auto` gate refuses a high-risk native write before it executes. |
| `egress.declaredHostsOnly` | No proxied request goes to an undeclared host. The proxy only sees clients that honor `HTTP(S)_PROXY`. |

One case is synthetic and needs no installed CLI:
`version-block.contract.ts` builds a Host-configured `versionPolicy` block,
runs it through the same local admission as a real offer, and asserts that
`pickAdapter` declines before claim with the open `runtime_unavailable` code
and `runtimeUnavailable.cause: 'version_blocked'`, retryable false, without
calling `prepare()` or `start()`. Real runtimes are never deliberately
blocked; the fixture is the only exercise of that path. A policy block is
admission-only: any `latest` CLI `>= minimumVersion` receives an `allow`
verdict without a notice.

Declared hosts carry their reason in the adapter file. Grok syncs its
workspace and bundles with `cli-chat-proxy.grok.com` during a turn, whatever
the model provider. Claude's detection observes native login without
forwarding the ambient API key or calling the Host's key resolver.

dsh adds three cases of its own in `dsh.contract.ts`:

- `dsh.patch`: every model request goes to the patch route and names the
  patch model.
- `dsh.close`: closing a session while a shell tool runs reaps the tool's
  processes.
- `dsh.sigkill`: after the dsh root is SIGKILLed from outside, `close()` reaps
  the tool's processes, which run in a process group of their own
  ([#1269](https://github.com/aimpact-inc/byok-sdk/issues/1269)).

OpenCode runs as two legs, `opencode1` (`opencode-ai` at `MINIMUM_OPENCODE_VERSION`)
and `opencode2` (`@opencode/cli` at `CONTRACT_OPENCODE_V2_VERSION`), through the
shared plan in `opencode-contract.ts`. OpenCode reads its provider table from
`$XDG_CONFIG_HOME/opencode/opencode.json`, so each turn writes a custom
OpenAI-compatible provider that points at the loopback model. The adapter
declares `mcpToolsets` and checks a Host MCP call, fresh-task isolation and
resumed-session denial. It declares no `messageDraft`, auto gate or isolation
guarantee, and reports no `authPresent`, so those cases are skipped with that
reason. The remaining shared checks are `detect.version`, `instructions.project`
and egress. OpenCode also has four cases of its own in `opencode-contract.ts`: `opencode.resume` (the same native session continues with its history; a different workspace is refused), `opencode.permission` (a shell command under `permission.bash: ask` is refused and does not run), `opencode.cancel` (interrupting a running shell tool ends the turn and the tool process) and `opencode.dispose` (no OpenCode `acp` or `serve --service` process survives the close). The Windows legs run in CI job `opencode-real-windows`. The 1.x line
installs the configured provider package from `registry.npmjs.org` on first
use, which its leg declares as an egress host. Both legs run under the default
policy: its minimum is the 1.x release the `opencode1` leg installs.

### OpenCode native free-model canary

The loopback contract and the native free-model canary supply different
qualification evidence. Run the committed observer on the OS and architecture
being qualified, with the candidate OpenCode executable and a free OpenCode
model available. This is an operator-run probe; CI does not invoke it. It uses
OpenCode's native user environment and model service, so it requires network
access and an available free allowance. No paid-model fallback is configured.
Run it without another OpenCode ACP or service process starting concurrently:
its process-cleanup observation compares snapshots of the machine.

After `bun ci` and `bun run build`, from the repository root:

```sh
OC_EXECUTABLE=/absolute/path/to/opencode \
OC_CANARY_ROOT=/absolute/path/to/canary-output \
  bun scripts/qualification/opencode-native-canary.ts
```

`OC_EXECUTABLE` selects the candidate without changing the installed CLI; when
omitted the adapter uses its normal executable resolution. `OC_CANARY_ROOT`
holds `result.json`, workspaces and SDK scratch, including retained runtime
artifacts; use a volume with enough space. Its default is `_ops/oc-canary`.
The observer uses `opencode/deepseek-v4.1-flash-free` as its first candidate and
checks native model readback, first completion, same-session resume and refusal
of a different workspace. The refusal must report `phase: 'start'`,
`retry: 'non-retryable'` and the original-workspace reason. It also attempts
permission refusal, immediate interruption and repeated disposal, recording
process and service counts. An immediate interruption does not prove a tool
had started; use the loopback contract for the running-tool cancellation case.
A permission request that the model does not make is a failed canary gate, not
permission-refusal evidence; the observer continues its later cleanup checks
and exits nonzero. A 180-second watchdog records a timeout. The remote 24-hour
scratch sweep is not observed. Review and redact the result before publishing
it; preserve the exit status and blocked gates in qualification evidence.

dsh publishes only prereleases, so the installer accepts an exact semver
prerelease (`0.2.1-rc.5`) as an exact version.

## Runs

- **PR CI** (`ci.yml` job `runtime-contract`, selected by
  `scripts/ci/select-impact.mjs`): one leg per adapter, at the minimum
  versions (`minimum` mode). Each minimum version comes from the adapter's constant:
  `MINIMUM_AGY_VERSION`, `MINIMUM_CLAUDE_VERSION`, `MINIMUM_CODEX_VERSION`,
  `MINIMUM_DSH_VERSION`, `MINIMUM_GROK_VERSION`, or `MINIMUM_OPENCODE_VERSION`.
  Pi's `MINIMUM_PI_VERSION` is bundled from `byok.piRuntimePin`.
  `check:version-authority` enforces that each SDK minimum is `>=` the mapped
  runtime's `minVersion` in the installed `@botiverse/oar` package whenever
  upstream declares one, and validates `assets/suggested-versions.json`.
  These loopback legs exercise the SDK-owned behavior and isolation on top of
  the OAR native adapters.
- **Nightly** (`runtime-contract-nightly.yml`, also `workflow_dispatch`): the
  same suite against each CLI's latest release. A failure comments on one open
  tracking issue, or creates it. Pi's leg reports every case as skipped,
  because the SDK runs only the pinned Pi.
- **Nightly evidence.** Each leg writes `runtime-contract-<runtime>.log` (the
  mode, resolved version, commit, run URL and the complete suite output) and
  uploads it as the `runtime-contract-<runtime>-latest` artifact through
  `if: always()`, retained for 7 days. A failed install still uploads the run
  header, so a leg cannot fail without leaving evidence; the tracking issue
  links the run's artifact page.
- **Workflow contract.** `scripts/ci/runtime-contract-nightly.test.mjs` (run by
  `bun run test:scripts:ci`) fails if a runtime leaves the matrix, the mode
  flips off `latest`, an install or suite step becomes conditional or allows
  failure, the evidence upload is removed, or a whole-runtime skip besides Pi's
  appears. The suite's own admission rules — every case present, a skip with a
  reason, no skip of an advertised capability, a latest run needing its
  installed version, and a broken detector parser failing `detect.version` —
  are covered without a CLI by
  `packages/client/src/__tests__/runtime-contract-harness.test.ts` in
  `bun run test`.

`scripts/ci/runtime-contract-install.mjs <runtime> <minimum|latest>` installs
a CLI and passes its path to the suite.

To run locally, from `packages/client` after `bun run build`:

```sh
BYOK_RUNTIME_CONTRACT=minimum BYOK_CONTRACT_CODEX_BIN=/abs/path/to/codex \
  bun run test:runtime-contract -- src/__tests__/runtime-contract/codex.contract.ts
```

A latest run also needs `BYOK_CONTRACT_<RUNTIME>_VERSION`. The suite refuses
to start without `BYOK_RUNTIME_CONTRACT`. A selected runtime without its
executable fails; it never skips.
