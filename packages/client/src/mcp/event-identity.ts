import type { AgentEvent } from '../runtime-contract/types.js';
import { SDK_RESERVED_MCP_TOOL_NAMES } from '../sdk-reserved-mcp.js';
import type { McpToolsetToolObservation } from '../types.js';
import { projectMcpTools, qualifiedMcpToolName } from './projection.js';

export type McpEventIdentity = NonNullable<Extract<AgentEvent, { type: 'tool_use' }>['mcp']>;
export type McpEventIdentities = ReadonlyMap<string, McpEventIdentity>;
export type McpEventNameFormat = 'double-underscore' | 'agy' | 'opencode' | 'grok';

function namesForFormat(format: McpEventNameFormat, server: string, tool: string): readonly string[] {
  const canonical = qualifiedMcpToolName(server, tool);
  switch (format) {
    case 'double-underscore': return [canonical];
    case 'agy': return [`mcp_${server}_${tool}`];
    case 'opencode': return [`${server}_${tool}`, canonical];
    case 'grok': return [`${server}__${tool}`, canonical];
  }
}

/**
 * Exact admitted names, never split an arbitrary runtime label (names may contain `_`/`__`).
 * Any flattened name shared by two distinct `(server, tool)` pairs is nullified.
 */
export function mcpEventIdentities(
  observation: McpToolsetToolObservation = {},
  servers: Readonly<Record<string, unknown>> = {},
  format: McpEventNameFormat = 'double-underscore',
): McpEventIdentities {
  const byName = new Map<string, McpEventIdentity | null>();
  const register = (name: string, identity: McpEventIdentity): void => {
    const existing = byName.get(name);
    if (existing === undefined) byName.set(name, identity);
    else if (existing !== null && (existing.server !== identity.server || existing.tool !== identity.tool)) {
      byName.set(name, null);
    }
  };
  if (format === 'double-underscore') {
    for (const projected of projectMcpTools(observation)) {
      const identity = Object.freeze({ server: projected.serverName, tool: projected.toolName });
      for (const name of namesForFormat(format, projected.serverName, projected.toolName)) register(name, identity);
    }
  } else {
    for (const [serverName, entry] of Object.entries(observation)) {
      for (const tool of entry.tools) {
        const identity = Object.freeze({ server: serverName, tool: tool.name });
        for (const name of namesForFormat(format, serverName, tool.name)) register(name, identity);
      }
    }
  }
  for (const [server, tools] of Object.entries(SDK_RESERVED_MCP_TOOL_NAMES)) {
    if (servers[server] !== undefined) {
      for (const tool of tools) byName.set(tool, Object.freeze({ server, tool }));
    }
  }
  return new Map([...byName].filter((entry): entry is [string, McpEventIdentity] => entry[1] !== null));
}

/** Resolve an explicit `{ server, tool }` call (e.g. Grok `use_tool`/`CallMcpTool`) only when admitted. */
export function resolveAdmittedMcpIdentity(
  observation: McpToolsetToolObservation | undefined,
  server: unknown,
  tool: unknown,
): McpEventIdentity | undefined {
  if (observation === undefined || typeof server !== 'string' || typeof tool !== 'string') return undefined;
  const entry = Object.hasOwn(observation, server) ? observation[server] : undefined;
  if (entry === undefined || !entry.tools.some(candidate => candidate.name === tool)) return undefined;
  return Object.freeze({ server, tool });
}
