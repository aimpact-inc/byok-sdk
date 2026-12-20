import { compareCodeUnits } from '../util/compare-code-units.js';
import { McpAuthorityError } from './authority-error.js';
import { GRANTABLE_MCP_SERVER_NAME } from '../mcp-names.js';
import type { McpServerObservation, McpToolsetServerObservation } from './observation.js';

/**
 * One model-visible MCP tool, in vocabulary no runtime owns.
 *
 * This is the single shape both consumers project from: the ordinary Pi
 * extension turns it into a registered Pi tool, and the prepared launch entry
 * turns it into a frozen native tool plus its executor identity. Neither
 * re-derives anything from a server — if the two could each decide what the
 * tool set is, "the prepared session sees what the ordinary session sees"
 * would be a coincidence rather than a property.
 */
export interface McpToolProjection {
  readonly toolsetId: string;
  readonly serverName: string;
  readonly toolName: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

/**
 * The name one MCP tool is known by inside a runtime.
 *
 * `mcp__<server>__<tool>` is the name claude and codex give an MCP tool, so
 * pi registering the same string keeps one name per tool across all three
 * runtimes instead of a per-runtime dialect. Names may contain `__`;
 * {@link projectMcpTools} rejects collisions across the complete observation
 * before either consumer registers tools or builds executor bindings.
 */
export function qualifiedMcpToolName(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`;
}

export class McpQualifiedToolNameCollisionError extends McpAuthorityError {}

/** Validate the runtime names shared by Pi direct projection and the hub catalog. */
export function assertUniqueQualifiedNames(
  observation: Iterable<readonly [string, McpServerObservation]>,
): void {
  const qualifiedNames = new Set<string>();
  for (const [serverName, server] of observation) {
    for (const tool of server.tools) {
      const name = qualifiedMcpToolName(serverName, tool.name);
      if (qualifiedNames.has(name)) {
        throw new McpQualifiedToolNameCollisionError(`duplicate MCP runtime tool name ${JSON.stringify(name)}`);
      }
      qualifiedNames.add(name);
    }
  }
}

/**
 * Order every observed tool into the ONE canonical sequence.
 *
 * `(toolsetId, serverName, toolName)` by UTF-16 code unit — the same ordering
 * `toolset-registry.ts` digests its server list with. Order is load-bearing
 * twice over: it is the order the model is shown the tools in, which feeds the
 * system prompt bytes, and it is the order the frozen tool manifest binds. Two
 * machines that disagreed about it would produce two different prepared
 * digests for the same toolset.
 */
export function projectMcpTools(
  observation: Readonly<Record<string, McpToolsetServerObservation>>,
): readonly McpToolProjection[] {
  assertUniqueQualifiedNames(Object.entries(observation));
  const projections: McpToolProjection[] = [];
  for (const [serverName, server] of Object.entries(observation)) {
    if (!GRANTABLE_MCP_SERVER_NAME.test(serverName)) {
      throw new McpAuthorityError(
        `observed MCP server name ${JSON.stringify(serverName)} cannot be expressed as a runtime tool name`,
      );
    }
    for (const tool of server.tools) {
      projections.push(Object.freeze({
        toolsetId: server.toolsetId,
        serverName,
        toolName: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
    }
  }
  return Object.freeze(projections.sort((left, right) =>
    compareCodeUnits(left.toolsetId, right.toolsetId)
    || compareCodeUnits(left.serverName, right.serverName)
    || compareCodeUnits(left.toolName, right.toolName)));
}
