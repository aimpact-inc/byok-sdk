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
