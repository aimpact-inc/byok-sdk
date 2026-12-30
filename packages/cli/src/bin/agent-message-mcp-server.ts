import { AGENT_MESSAGE_TOOL_NAME } from '@byok-sdk/runtime/internal';
import {
  type McpServerToolCall,
  type McpServerToolDefinition,
  McpServerToolError,
  serveMcpOverStdio,
} from '@byok-sdk/device/mcp-server';

export interface AgentMessageMcpDeps {
  publish(input: { body: string }): Promise<{ messageId: string; state: string }>;
}

/** The exact tool this server advertises. The JSON Schema literal is product authority and reaches the peer verbatim. */
export const AGENT_MESSAGE_TOOLS: readonly McpServerToolDefinition[] = [
  {
    name: AGENT_MESSAGE_TOOL_NAME,
    description:
      'Send the single user-visible Agent reply for this exact task. Routing identity and the content type are supplied by the authenticated task context.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['body'],
      properties: {
        body: { type: 'string', minLength: 1 },
      },
    },
  },
];

const SERVER_INFO = { name: 'byok-agent-message-mcp', version: '0.0.1' };

/**
 * One `tools/call`, returning the JSON-RPC `result` payload. Envelope, framing
 * and protocol faults belong to `../mcp-server`; the input contract below —
 * body only, no routing identity from the model — is this server's and stays
 * here.
 */
export async function handleAgentMessageToolCall(
  call: McpServerToolCall,
  deps: AgentMessageMcpDeps,
): Promise<Record<string, unknown>> {
  if (call.name !== AGENT_MESSAGE_TOOL_NAME) throw new McpServerToolError(-32602, 'unknown Agent message tool');
  const record = call.arguments;
  if (record === undefined) throw new McpServerToolError(-32602, 'message input must be an object');
  if (Object.keys(record).some((key) => key !== 'body') || typeof record.body !== 'string' || record.body.length === 0) {
    throw new McpServerToolError(-32602, 'message input accepts only a non-empty body');
  }
  try {
    const receipt = await deps.publish({ body: record.body });
    return { content: [{ type: 'text', text: JSON.stringify(receipt) }] };
  } catch (error) {
    throw new McpServerToolError(-32000, error instanceof Error ? error.message : String(error));
  }
}

export function serveAgentMessageMcpOverStdio(input: { deps: AgentMessageMcpDeps; stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream }): void {
  serveMcpOverStdio({
    serverInfo: SERVER_INFO,
    tools: AGENT_MESSAGE_TOOLS,
    callTool: (call) => handleAgentMessageToolCall(call, input.deps),
    input: input.stdin,
    output: input.stdout,
  });
}
