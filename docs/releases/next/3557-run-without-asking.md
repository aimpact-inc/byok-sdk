## Agents follow the user's own rules by default (#3557)

Until now every agent ran without asking: Claude Code with `--dangerously-skip-permissions`, Codex with `approvalPolicy: never` and `danger-full-access`. Now each agent follows the user's own rules for it, and a call that it would ask about is refused at once. The turn goes on. `DaemonConfig.runWithoutAsking` brings the old behavior back, and it is off by default.

| Agent | Off (default) | On |
| --- | --- | --- |
| Claude Code | `acceptEdits` in the working folder and in folders shared for writing; the device adds its MCP servers, web pages and reads of the Agent home and the shared folders | `--dangerously-skip-permissions` |
| Codex | the user's approval policy and sandbox; `workspace-write` on the working folder if they chose no sandbox | `approvalPolicy: never` and `danger-full-access` |
| Grok | `--permission-mode dontAsk` | `--always-approve` |
| dsh | `workspace-write` | `danger-full-access` |
| OpenCode | as before | as before: it still refuses what it would ask |
| agy | not used, except for a main chat on macOS | as before |

A read-only turn (the main chat of a Bot) and Pi do not change.

- **Host steps:**
  1. Decide where the user makes this choice. A config file takes `"runWithoutAsking": true`, which holds from the next start. A product that embeds the daemon passes a function that returns its own stored setting, and the daemon calls it for each offer: `runWithoutAsking: () => settings.runWithoutAsking`. Only `true` means on. Do not turn it on for the user, and do not set it from anything that a server sends. Tell the user that the setting does not cover the built-in agent (Pi) until #3559: `toolAuthorization` decides about its commands, and `all` runs them without asking.
  2. Remove `danger-full-access` from `codexSandbox` and from `runtimes.dsh.sandbox`. The configuration is refused while it is there, and the error names `runWithoutAsking`.
  3. A device whose only agent is agy takes no tasks until the user turns the setting on. The offer is declined before the claim with `tool_authorization_unsupported`, not retryable. `config check`, `runtimes` and `doctor` say why.
  4. A session goes on only under the choice it was started with. A resume after a change is declined before the claim with `reader_session_unavailable`, not retryable, for a writer too. Sessions from before this release count as on, so with the setting off each open thread starts a new session once. `@byok-sdk/bot-collaboration` does this by itself. A Host that sends `session: { mode: 'resume' }` on its own must answer this decline with `session: { mode: 'fresh' }`.
  5. `toolAuthorization: 'auto'` can now only make Claude Code stricter. A call that `auto` lets through still meets the user's own rules. A call that a person has just approved skips only the question that Claude Code would ask: the user's deny and ask rules still hold.
  6. A custom adapter reads `withoutAsking` from its start input and from the input of `resolveRuntimeLaunch`. Without it, the agent must follow the user's own rules and refuse what it would ask. An adapter that cannot do that sets `onlyWithoutAsking: true` in its descriptor, and the daemon does not use it while the setting is off. `readOnlyFolders` names the folders that the task may read outside its working folder.
