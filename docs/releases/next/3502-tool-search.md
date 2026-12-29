## MCP tool search removed (#3502)

The device no longer replaces a toolset with the `tool_search` / `call_tool` pair of a hub process. Every selected toolset is mounted directly, which was the default. There is no compatibility alias.

- **Removed configuration:** `exposure` on `DaemonConfig.mcpToolsets.<id>` and `DaemonConfig.hostReservedToolsets.<id>` (`McpToolsetConfig.exposure`, `HostReservedToolsetConfig.exposure`), and the code `mcp_toolset_invalid_exposure` of `McpToolsetValidationError`.
- **Removed command and helper:** the `byok-mcp-hub` bin and the `mcp-hub` member of `SdkReservedHelperKind`.
- **Removed result field:** `toolsetServers[<server>].exposure` in the answer of `Daemon.readTaskMcpObservations()`.
- **Host steps:**
  1. Delete `exposure` from every toolset, also where it is `'direct'`. While `mcpToolsets.<id>.exposure` is there, the config file and `createDaemon` are refused with the issue `unknown_field` at that path. In `hostReservedToolsets`, and in a call to `reloadMcpToolsets()`, it fails with `McpToolsetValidationError` and code `mcp_toolset_forbidden_field`.
  2. If your Host stores toolset configurations, delete the stored `exposure` before the new version reads them. A definition without the field has the same `definitionRevision` as one with `exposure: 'direct'`.
  3. A toolset that used `'search'` now sends all of its tool definitions to the model. Split a large toolset into smaller ones and select only what a task needs.
  4. Delete checks of `toolsetServers[<server>].exposure`, branches on `mcp_toolset_invalid_exposure`, and any `byok-mcp-hub` or `mcp-hub` entry in your packaging. The server name `byoktools` has no special meaning now.
  5. It works when `byok-agent config check` takes the configuration and a task lists the tools of the toolset themselves.
