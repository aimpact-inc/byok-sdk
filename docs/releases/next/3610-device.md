## Device parts A (#3610)

`@byok-sdk/device` now exports `Providers`, `Identity`, `DeviceRoot`, `Homes`, `HomeLease`, `Profiles`, `Assertions`, `TaskAssertions`, and `ToolAssertions` over the existing 0.57.1 SQLite, JSON, keychain, and Agent-home formats.

- **Additive in this slice:** existing `Daemon` and helper exports stay in place until the final `#3610` cutover PR.
- **0.57.1 compatibility:** `provider_profile` SQLite DDL, `device.json`, `DeviceCredentialBackend`, `AGENTS.md` / `.byok/applied-projection.json`, `daemon-owner.json`, and `owned-processes/` keep their existing formats for `desktop-way-back`.
- **Product helpers kept:** `Identity.pairEmbedded`, `Homes.pinReaderSessions`, and the `requestDeviceAssertion` / `requestTaskAssertion` control-socket clients remain available.

## Device parts B (#3610)

`@byok-sdk/device` now exports `Gateway`, `Serving`, `Limits`, `Tools`, `Definition`, `Permission`, `Grant`, `GrantHolder`, `GatePermission`, `StdioServer`, `RemoteServer`, `RemoteMcpStore`, `RemoteSecret`, `RemoteError`, `RemoteToolRequest`, `RemotePermission`, `Toolsets`, `Toolset`, `StdioToolset`, `RemoteToolset`, `HostTools`, `BadToolset`, `Skills`, `PinnedSkill`, and `SkillError` over the existing 0.57.1 MCP, toolset, plugin staging, and skill modules.

- **Additive in this slice:** existing `Daemon`, `SkillRegistry`, `McpToolsetRegistry`, `McpRemoteOAuth`, and `startMcpLoopbackGateway` exports stay in place until the final `#3610` cutover PR.
- **Permissions unchanged:** ADR-0094 §2 argument-based asking, single-tool deny (`createHostMcpPermissions`), ADR-0013 #4 read-only remote isolation (`RemoteServer.trustsReadOnlyHint() === false`), ADR-0013 #7 fixed-header refusal, and hard-link checks remain intact.
- **Documented differences & product helpers kept:** `serveMcpOverStdio` remains in `@byok-sdk/device/mcp-server`, and `requestToolAuthorization`, `readTaskMcpObservations`, and `mcpToolApprovalSummary` remain available.

## Runtime contract and adapter bridges (#3610)

`@byok-sdk/runtime` now exports the `#3610`-scoped `byok_runtime` contract (`Runtime`, `Descriptor`, `WITHOUT_ASKING`, `Found`, `Launch`, `Control`, `ControlError`, `OpenError`, `StillRunning`, `Unavailable`, `UnavailableCause`, `Event`, `TurnEnd`, `FailureClass`, `ToolGate`, `Verdict`, `ToolText`, `MAX_TOOL_TEXT`, `boundToolText`, `DiscoveredModel`, `Protocol`, `Provider`, `CacheRetention`, `FileRoot`, `Skill`, `McpServer`, `UserInput`, `PrepareInput`, `PreparedHistoryMessage`, `PreparedLaunch`, `PreparedOutput`, `PreparedRole`, `AccountConfig`, `AccountCredits`, `AccountIdentity`, `AccountStatus`, `AccountUsage`, `AccountUsageScope`, `AccountUsageWindow`, `checkLaunch`, `open`, `probe`, and helpers). All 7 adapters in `@byok-sdk/worker` expose `toRuntime(): Runtime`; `@byok-sdk/worker` exports `createRuntimes`, `@byok-sdk/worker/internal` exports `buildRuntimes`, `@byok-sdk/worker/testing` exports `fakeRuntime` and `FakeRuntimeBehavior`, and `@byok-sdk/device` re-exports the 9-field `DiscoveredModel` from `@byok-sdk/runtime`.

- **Additive in this slice:** legacy `RuntimeAdapter`, `Session`, `ToolCall`, `createRuntimeAdapters`, and `fakeRuntimeAdapter` stay in place until the final `#3610` cutover PR (colliding `Session` and `ToolCall` names stay in `packages/runtime/src/runtime.ts` until legacy types are removed).
- **Documented differences & permissions preserved:** `Runtime.prepare` keeps TS admission/compilation semantics rather than Rust's digest-only `prepare`; `PiModelApi` stays scoped to the 3 Pi wire APIs while `Protocol` adds `'google-generative-ai'`; `agy`, `opencode`, and `grok` keep `onlyWithoutAsking: true` to match actual TS behavior.
- **Temporary api-surface budgets:** `device/mcp-server*`, `worker/pi`, `worker/testing`, and the 3 `*/internal` entries carry exact-byte coexistence budgets until the final `#3610` cutover removes `runtime-bridge.ts`, `RuntimeAdapter`, and `fakeRuntimeAdapter`.
