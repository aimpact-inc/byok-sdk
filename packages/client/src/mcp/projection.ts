import { compareCodeUnits } from '../util/compare-code-units.js';
import {
  InputPreparationCompileError,
  mcpToolObservationFingerprint,
  nativeToolObservationFingerprint,
} from '../runtime-contract/prepared-input.js';
import { McpAuthorityError } from './authority-error.js';
import {
  GRANTABLE_MCP_SERVER_NAME,
  type McpServerObservation,
  type McpToolsetServerObservation,
} from './observation.js';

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

function assertUniqueQualifiedNames(
  observation: Iterable<readonly [string, McpServerObservation]>,
): void {
  const qualifiedNames = new Set<string>();
  for (const [serverName, server] of observation) {
    for (const tool of server.tools) {
      const name = qualifiedMcpToolName(serverName, tool.name);
      if (qualifiedNames.has(name)) {
        throw new McpAuthorityError(`duplicate MCP runtime tool name ${JSON.stringify(name)}`);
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

export interface ToolExecutorsRequest {
  /** The daemon's frozen observation, keyed by projected server name. */
  readonly observation: Readonly<Record<string, McpToolsetServerObservation>>;
  /** `toolsetId` -> the registry's definition revision for it. Every observed toolset must appear. */
  readonly toolsetDefinitionRevisions: Readonly<Record<string, string>>;
  /** Pi's own tools, in the order they are registered. */
  readonly nativeTools: readonly { readonly name: string; readonly parameters: unknown }[];
  readonly runtimeIdentity: string;
}

export interface ToolExecutorsResult {
  /** Keyed by the model-visible tool name, exactly as the native manifest expects. */
  readonly toolExecutors: Readonly<Record<string, string>>;
}

/** Build the `toolExecutors` map a prepared input is compiled with, from one observation. */
export async function buildToolExecutorsFromObservation(
  request: ToolExecutorsRequest,
): Promise<ToolExecutorsResult> {
  const toolExecutors: Record<string, string> = {};
  for (const tool of request.nativeTools) {
    toolExecutors[tool.name] = await nativeToolObservationFingerprint({
      toolName: tool.name,
      parameters: tool.parameters,
      runtimeIdentity: request.runtimeIdentity,
    });
  }
  let projected: readonly McpToolProjection[];
  try {
    projected = projectMcpTools(request.observation);
  } catch (error) {
    if (error instanceof McpAuthorityError) throw new InputPreparationCompileError(error.message);
    throw error;
  }
  for (const tool of projected) {
    const server = request.observation[tool.serverName]!;
    const toolsetDefinitionRevision = request.toolsetDefinitionRevisions[tool.toolsetId];
    if (toolsetDefinitionRevision === undefined) {
      throw new InputPreparationCompileError(
        `toolset ${JSON.stringify(tool.toolsetId)} has no definition revision; its tools cannot be fingerprinted`,
      );
    }
    toolExecutors[qualifiedMcpToolName(tool.serverName, tool.toolName)] = await mcpToolObservationFingerprint({
      toolsetId: tool.toolsetId,
      toolsetDefinitionRevision,
      serverName: tool.serverName,
      serverInfo: server.serverInfo,
      protocolVersion: server.protocolVersion,
      toolName: tool.toolName,
      inputSchema: tool.inputSchema,
      runtimeIdentity: request.runtimeIdentity,
    });
  }
  return Object.freeze({ toolExecutors: Object.freeze(toolExecutors) });
}
