## Agents follow the user's own rules by default (#3557)

Until now every agent ran without asking: Claude Code with `--dangerously-skip-permissions`, Codex with `approvalPolicy: never` and `danger-full-access`. Now each agent follows the user's own rules for it, and a call that it would ask about is refused at once. The turn goes on. `DaemonConfig.runWithoutAsking` brings the old behavior back, and it is off by default.

| Agent | Off (default) | On |
| --- | --- | --- |
| Claude Code | `acceptEdits` in the working folder and in folders shared for writing; the device adds its MCP servers, web pages and reads of the Agent home and the shared folders | `--dangerously-skip-permissions` |
| Codex | the user's approval policy and sandbox; `workspace-write` on the working folder, without the system `/tmp`, if they chose no sandbox | `approvalPolicy: never` and `danger-full-access` |
| Grok | not used | as before |
| dsh | `workspace-write` | `danger-full-access` |
| OpenCode | not used | as before: its default allows every tool, and it refuses what the user's own rules ask |
| agy | not used, except for a main chat on macOS | as before |

A read-only turn (the main chat of a Bot) keeps its reads, web pages, connectors and memory. Claude Code now refuses there each tool that the SDK neither names nor denies, such as `RemoteTrigger` or `CronCreate`. Pi does not change.

- **Host steps:**
  1. Decide where the user makes this choice. A config file takes `"runWithoutAsking": true`, which holds from the next start. A product that embeds the daemon passes a function that returns its own stored setting, and the daemon calls it for each offer: `runWithoutAsking: () => settings.runWithoutAsking`. Only `true` means on. Do not turn it on for the user, and do not set it from anything that a server sends. Tell the user that the setting does not cover the built-in agent (Pi) until #3559: `toolAuthorization` decides about its commands, and `all` runs them without asking.
  2. Remove `danger-full-access` from `codexSandbox` and from `runtimes.dsh.sandbox`. The configuration is refused while it is there, and the error names `runWithoutAsking`.
  3. A device whose only agents are agy, Grok or OpenCode takes no tasks until the user turns the setting on. The offer is declined before the claim with `tool_authorization_unsupported`, not retryable. `config check`, `runtimes` and `doctor` say why. A Host that uses `daemonRuntimeAccess` gives a Bot no thread on such an agent: the thread takes another model, and a picked model is shown as `unavailable`. `Daemon.status().runWithoutAsking` is the present value. A hosted Host cannot see it yet and gets the decline.
  4. A session goes on only under the choice it was started with. A resume after a change is declined before the claim with `reader_session_unavailable`, not retryable, for a writer too. Sessions from before this release count as on, so with the setting off each open thread starts a new session once. `@byok-sdk/bot-collaboration` does this by itself. A Host that sends `session: { mode: 'resume' }` on its own must answer this decline with `session: { mode: 'fresh' }`.
  5. `toolAuthorization: 'auto'` can now only make Claude Code stricter. A call that `auto` lets through still meets the user's own rules. A call that a person has just approved skips only the question that Claude Code would ask: the user's deny and ask rules still hold.
  6. Claude Code and Codex load no settings from the Agent home while the setting is off, and Claude Code never does in a read-only turn: no `.claude/` folder, `.mcp.json` or `.codex/`. The home's `CLAUDE.md`, or else its `AGENTS.md`, still arrives. For Claude Code it must be a regular UTF-8 file of at most 64 KiB, and its `@` imports are not followed, so write the full text into it. A `workspaceRoot` that the user chose does not change.
  7. **Windows.** Codex has no sandbox there without `windows.sandbox` in the user's `config.toml`. Without it Codex asks before each command and each file change, also in the working folder, and each is refused. Measured in aimpact-inc/byok-rust#267. A dream of a Bot on Codex therefore changes no memory page there and still ends as a success. Tell the user to turn the setting on, or to choose `windows.sandbox` themselves; the decision about a default is open in that issue.
  8. A custom adapter reads `withoutAsking` from its start input and from the input of `resolveRuntimeLaunch`. Without it, the agent must follow the user's own rules and refuse what it would ask. An adapter that cannot do that sets `onlyWithoutAsking: true` in its descriptor, and the daemon does not use it while the setting is off. `readOnlyFolders` names the folders that the task may read outside its working folder.
