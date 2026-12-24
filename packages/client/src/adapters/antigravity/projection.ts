import type { AgentEvent } from '../../runtime-contract/types.js';
import { mcpEventIdentities, type McpEventIdentities } from '../../mcp/event-identity.js';
import type { McpToolsetToolObservation, MessageDraftDelta } from '../../types.js';
import { AcpProjection, type AcpTurnOutcome } from '../acp-dialect.js';

export type AgyTurnOutcome = AcpTurnOutcome;

/** Exact admitted agy names (`mcp_<server>_<tool>`), nullifying any collision. */
export function agyMcpEventIdentities(observation: McpToolsetToolObservation = {}): McpEventIdentities {
  return mcpEventIdentities(observation, {}, 'agy');
}

/** The SDK classifies a tool call by `command` and `path`, which agy spells `CommandLine` and `Path`. */
function agyToolInput(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  if (tool === 'run_command' && typeof input.CommandLine === 'string') return { ...input, command: input.CommandLine };
  if (['read_file', 'write_file', 'edit_file'].includes(tool) && typeof input.Path === 'string') return { ...input, path: input.Path };
  return input;
}

/** Projects ACP records per conversation. Only the root can settle the SDK turn. */
export class AgyProjection extends AcpProjection<AgentEvent | MessageDraftDelta> {
  constructor(rootSessionId: string, identities: McpEventIdentities) {
    super(rootSessionId, { runtime: 'agy', identities, input: agyToolInput, draft: true });
  }
}
