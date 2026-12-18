## Per-runtime client adapter subpaths

`@byok-sdk/client` adds 8 per-runtime subpath exports so Hosts embedding a subset of coding-agent runtimes can import only the adapters they use instead of the full `@byok-sdk/client/adapters` barrel:

- `@byok-sdk/client/adapters/claude` (`ClaudeAdapter`)
- `@byok-sdk/client/adapters/codex` (`CodexAdapter`)
- `@byok-sdk/client/adapters/pi` (`PiAdapter`)
- `@byok-sdk/client/adapters/agy` (`AgyAdapter`)
- `@byok-sdk/client/adapters/opencode` (`OpenCodeAdapter`)
- `@byok-sdk/client/adapters/dsh` (`DshAdapter`)
- `@byok-sdk/client/adapters/grok` (`GrokAdapter`)
- `@byok-sdk/client/adapters/cursor` (`CursorAdapter`)

No Host action is required; `@byok-sdk/client/adapters` and `@byok-sdk/client` remain unchanged. Hosts that want smaller single-adapter bundle closures can switch imports to the matching `@byok-sdk/client/adapters/<runtime>` subpath.
