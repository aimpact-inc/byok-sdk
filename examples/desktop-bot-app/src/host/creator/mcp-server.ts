import { requestTaskAssertion } from '@byok-sdk/client/assertion-client';
import {
  MCP_SERVER_MAX_FRAME_BYTES, McpServerToolError, serveMcpOverStdio, type McpServerToolCall,
} from '@byok-sdk/client/mcp-server';
import type { CreatorOutcome, CreatorRole } from './protocol.ts';

// Fixed texts: an error message reaches the engine, so it must not carry an assertion, a path or an argument.
const unauthorized = () => new McpServerToolError(-32001, 'This task is not authorized to use the Creator toolset');
const unavailable = () => new McpServerToolError(-32002, 'The Creator Host is unavailable');

/** Every call takes a new single-use assertion and sends one POST. Nothing is retried. */
async function callHost(
  role: CreatorRole,
  call: McpServerToolCall,
  serverUrl: string,
  contextFile: string | undefined,
): Promise<CreatorOutcome> {
  if (contextFile === undefined) throw unauthorized();
  const issued = await requestTaskAssertion({ contextFile, audience: role.audience }).catch(() => undefined);
  if (!issued?.ok) throw unauthorized();
  let response: Response;
  try {
    response = await fetch(new URL(role.route, serverUrl), {
      method: 'POST',
      redirect: 'error',
      signal: call.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assertion: issued.assertion, tool: call.name, arguments: call.arguments ?? {} }),
    });
    if (response.ok) return await response.json() as CreatorOutcome;
  } catch {
    throw unavailable();
  }
  throw response.status === 401 ? unauthorized() : unavailable();
}

const utf8 = new TextEncoder();
// Leave headroom for the JSON-RPC response envelope (`{"jsonrpc":"2.0","id":...,"result":...}\n`).
const MAX_RESULT_BYTES = MCP_SERVER_MAX_FRAME_BYTES - 4096;

/**
 * An MCP tool result for a Host outcome: the value as JSON text and as `structuredContent`, or only as text when both
 * would not fit one frame. The Host bounds its answers, so the last case is a Host fault, said plainly.
 */
export function formatCreatorToolResult(outcome: CreatorOutcome) {
  if (!outcome.ok) return { content: [{ type: 'text' as const, text: JSON.stringify(outcome.failure) }], isError: true };
  const text = JSON.stringify(outcome.value);
  const full = { content: [{ type: 'text' as const, text }], structuredContent: outcome.value as Record<string, unknown> };
  if (utf8.encode(JSON.stringify(full)).byteLength <= MAX_RESULT_BYTES) return full;
  if (utf8.encode(text).byteLength <= MAX_RESULT_BYTES) return { content: [{ type: 'text' as const, text }] };
  return { content: [{ type: 'text' as const, text: 'The answer is too large to return; ask for less.' }], isError: true };
}

/**
 * The stdio MCP server of one Creator role. `args` is the Host's URL, then the task context path appended by the daemon
 * in a task (absent during a `tools/list` probe). Resolves with the exit code once stdin closes.
 */
export async function runCreatorMcpServer(role: CreatorRole, args: readonly string[]): Promise<number> {
  const [serverUrl, contextFile] = args;
  if (serverUrl === undefined || args.length > 2) return 1;
  const tools = new Set(role.tools.map(tool => tool.name));
  return new Promise(resolve => {
    serveMcpOverStdio({
      serverInfo: { name: role.server, version: '1' },
      tools: role.tools.map(({ name, description, inputSchema, access }) => ({
        name, description, inputSchema, annotations: { readOnlyHint: access === 'read', openWorldHint: false },
      })),
      callTool: async call => {
        if (!tools.has(call.name)) throw new McpServerToolError(-32602, 'Unknown tool');
        return formatCreatorToolResult(await callHost(role, call, serverUrl, contextFile));
      },
      onClose: ({ kind }) => resolve(kind === 'eof' ? 0 : 1),
    });
  });
}
