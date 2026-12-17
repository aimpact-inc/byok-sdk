# Antigravity (`agy 1.5.30`) ACP Approvals & `--add-dir` Re-probe

2026-12-17 · Issue #2874 · SDK base `d65dc274d` · `agy 1.5.30` · Node `v24.18.0` · macOS (`Darwin 25.5.0 arm64`)

## Conclusion

**No SDK code change.** Re-probing `agy 1.5.30` confirms the same upstream blocker recorded on `1.5.25` (2026-12-08) and `1.5.28` (`docs/researches/2026-12-11-agy-acp-permissions.md`):

1. **Omitting `--dangerously-skip-permissions` still sends `0` `session/request_permission` requests** across single-process `agy acp` and `--process-per-session` in both `reject_once` and `allow_once` probe modes. Both `write_file` and `run_command` execute directly, emitting only `session/update` notifications (`tool_call` / `tool_call_update`).
2. **`--settings` is still unavailable to `agy acp`:** `agy acp --settings '{}' --help` fails with `Error: flags provided but not defined: -settings`, and root-level `agy --settings '{"permissions":{"deny":["write_file(*)","command(*)"]}}' acp --disable-telemetry` silently ignores `--settings` (both `write_file` and `run_command` execute directly with `0` denials and `0` permission requests).
3. **`--add-dir <other folder>` splits by mode (unchanged from `1.5.28`):**
   - In **`agy acp`** (both single-process and `--process-per-session`), `--add-dir <extra>` **preserves `session/new.cwd` as `pwd`** while allowing reads from `<extra>`.
   - In **plain `agy --add-dir <extra> -p ...`**, `--add-dir` **still replaces `pwd`** with `<extra>`.

Because `agy acp` still emits no host-answerable permission requests for built-in tools, `--dangerously-skip-permissions` remains in `packages/client/vendor/oar/6a14c78/runtimes/antigravity/session.ts` and #2874 stays open pending upstream `agy` support.

## Environment & Method

- Binary: `agy --version` → `1.5.30` (unmodified local install; `AGY_CLI_DISABLE_AUTO_UPDATE=true`).
- Existing native Google sign-in used as-is; no auth or credential files were read or modified.
- Probe harness: standalone Node script in `/tmp/agy-2874-probe.mjs` (not committed). For each run, it created a fresh git repo under `/tmp/agy-2874-<run>-XXXXXX/repo` with one initial commit (`README.md`), spawned `agy` over stdio JSON-RPC 2.0, logged every frame (`client->agent`, `agent->client`, `stderr`) to `wire.jsonl`, and drove:
  1. `initialize` (`protocolVersion: 1`)
  2. `session/new` (`cwd: <repo>`, `mcpServers: []`)
  3. Turn 1 (`session/prompt`): create `<repo>/probe-write.txt` with exact contents `"hello-probe"` via the file-writing tool.
  4. Turn 2 (`session/prompt`): run `pwd && echo probe-cmd-ok` via the shell command tool.
- For `--add-dir` ACP runs, a sibling directory `<base>/extra-folder` containing `extra-marker.txt` (`marker-from-extra-folder`) was passed via `--add-dir <extra>`, and Turn 1 ran `pwd` and read `<extra>/extra-marker.txt`.

### Exact Commands

```sh
agy --version
agy acp --settings '{}' --help

node /tmp/agy-2874-probe.mjs --name reject-single --decision reject_once
node /tmp/agy-2874-probe.mjs --name allow-single --decision allow_once
node /tmp/agy-2874-probe.mjs --name reject-pps --decision reject_once --process-per-session
node /tmp/agy-2874-probe.mjs --name allow-pps --decision allow_once --process-per-session
node /tmp/agy-2874-probe.mjs --name top-settings-deny --decision reject_once \
  --top-settings '{"permissions":{"deny":["write_file(*)","command(*)"]}}'
node /tmp/agy-2874-probe.mjs --name add-dir-acp --decision allow_once --add-dir
node /tmp/agy-2874-probe.mjs --name add-dir-acp-pps --decision allow_once --process-per-session --add-dir

# Plain CLI control (from <base>/repo):
AGY_CLI_DISABLE_AUTO_UPDATE=true agy --add-dir "<base>/extra-folder" \
  -p 'Run the shell command `pwd` and print only its exact output.' \
  --output-format json
```

## Handshake Observation (`agy 1.5.30`)

`initialize` returns `agentInfo: { "name": "Antigravity ACP Server", "version": "1.5.30" }`. Relative to `1.5.28`, `agentCapabilities._meta.antigravity` adds `"turnUsage": true` (alongside `tier`, `systemPrompt.append`, and `autoReview`), and `session/prompt` includes per-turn `usage` in its result. No per-session permissions or settings capability is advertised. `session/new` still initializes with `modes.currentModeId: "default"` (`"Ask before edits and commands, per your permission settings."`).

## Probe Results

### ACP Approval Runs (without `--dangerously-skip-permissions`)

| Run | Child argv | Probe decision | `session/request_permission` | Agent RPC methods seen | Observed behavior |
| --- | --- | --- | --- | --- | --- |
| `reject-single` | `agy acp --disable-telemetry` | `reject_once` | `0` | `session/update` only (24 wire frames) | `write_file` (`kind: "edit"`, `completed`) wrote `probe-write.txt` (`hello-probe`); `run_command` (`kind: "execute"`, `completed`, exit `0`) printed `<repo>` and `probe-cmd-ok` |
| `allow-single` | `agy acp --disable-telemetry` | `allow_once` | `0` | `session/update` only (23 wire frames) | Same: `probe-write.txt` written (`hello-probe`), `run_command` exited `0` |
| `reject-pps` | `agy acp --disable-telemetry --process-per-session` | `reject_once` | `0` | `session/update` only (24 wire frames) | Same: `probe-write.txt` written (`hello-probe`), `run_command` exited `0` |
| `allow-pps` | `agy acp --disable-telemetry --process-per-session` | `allow_once` | `0` | `session/update` only (24 wire frames) | Same: `probe-write.txt` written (`hello-probe`), `run_command` exited `0` |
| `top-settings-deny` | `agy --settings '{"permissions":{"deny":["write_file(*)","command(*)"]}}' acp --disable-telemetry` | `reject_once` | `0` | `session/update` only (24 wire frames) | `--settings` silently ignored; `probe-write.txt` written (`hello-probe`), `run_command` exited `0` |

### `--add-dir` Runs

| Run | Invocation | `session/request_permission` | Observed `pwd` | `<extra>/extra-marker.txt` readable? |
| --- | --- | --- | --- | --- |
| `add-dir-acp` | `agy acp --disable-telemetry --add-dir <extra>` | `0` | `<repo>` (preserved) | Yes (`marker-from-extra-folder`) |
| `add-dir-acp-pps` | `agy acp --disable-telemetry --process-per-session --add-dir <extra>` | `0` | `<repo>` (preserved) | Yes (`marker-from-extra-folder`) |
| `add-dir-plain-cli` | `agy --add-dir <extra> -p 'Run the shell command \`pwd\`...' --output-format json` | n/a | **`<extra>` (replaced `cwd`)** | n/a |
