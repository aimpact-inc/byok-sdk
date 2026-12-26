import { requestTaskAssertion } from '@byok-sdk/device';
import {
  type McpServerToolCall,
  McpServerToolError,
  serveMcpOverStdio,
} from '@byok-sdk/device/mcp-server';
import {
  OUTLOOK_AGENDA_INPUT_SCHEMA, OUTLOOK_AGENDA_TOOL, OUTLOOK_CREATE_DRAFT_INPUT_SCHEMA, OUTLOOK_CREATE_DRAFT_TOOL,
  OUTLOOK_LIMITS, OUTLOOK_TOOL_ROUTES, OUTLOOK_TOOLSET_AUDIENCE, OUTLOOK_TOOLSET_ID, type OutlookOutcome,
} from './protocol.ts';

// Fixed texts: an error message reaches the engine, so it must not carry an assertion, a path or an argument.
const unauthorized = () => new McpServerToolError(-32001, 'This task is not authorized to use the outlook toolset');
const unavailable = () => new McpServerToolError(-32002, 'The outlook Host is unavailable');

/** Every call takes a new single-use assertion and sends one POST. Nothing is retried. */
async function callHost(
  call: McpServerToolCall,
  route: string,
  serverUrl: string,
  contextFile: string | undefined,
): Promise<OutlookOutcome<unknown>> {
  if (contextFile === undefined) throw unauthorized();
  const issued = await requestTaskAssertion({ contextFile, audience: OUTLOOK_TOOLSET_AUDIENCE }).catch(() => undefined);
  if (!issued?.ok) throw unauthorized();
  let response: Response;
  try {
    response = await fetch(new URL(route, serverUrl), {
      method: 'POST',
      redirect: 'error',
      signal: call.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assertion: issued.assertion, arguments: call.arguments ?? {} }),
    });
    if (response.ok) return await response.json() as OutlookOutcome<unknown>;
  } catch {
    throw unavailable();
  }
  throw response.status === 401 ? unauthorized() : unavailable();
}

/**
 * The stdio MCP server of the Outlook toolset. `args` is the Host's URL, then the task context path appended by
 * the daemon in a task (absent during a `tools/list` probe). Resolves with the exit code once stdin closes.
 */
export async function runOutlookMcpServer(args: readonly string[]): Promise<number> {
  const [serverUrl, contextFile] = args;
  if (serverUrl === undefined || args.length > 2) return 1;
  return new Promise(resolve => {
    serveMcpOverStdio({
      serverInfo: { name: OUTLOOK_TOOLSET_ID, version: '1' },
      tools: [{
        name: OUTLOOK_CREATE_DRAFT_TOOL,
        description: `Creates a draft email in the owner's Outlook Drafts folder (never sends; the owner reviews and sends from Outlook). Accepts optional to (at most ${OUTLOOK_LIMITS.maxRecipients} email addresses), subject (at most ${OUTLOOK_LIMITS.maxSubjectChars} characters), and body (Markdown, at most ${OUTLOOK_LIMITS.maxBodyBytes} UTF-8 bytes). Returns { webLink } when Outlook provides one.`,
        inputSchema: OUTLOOK_CREATE_DRAFT_INPUT_SCHEMA,
      }, {
        name: OUTLOOK_AGENDA_TOOL,
        description: `Reads events from the owner's default Outlook calendar between from and to (ISO-8601 date or datetime with timezone offset, span at most ${OUTLOOK_LIMITS.maxAgendaDays} days). Returns { events }.`,
        inputSchema: OUTLOOK_AGENDA_INPUT_SCHEMA,
      }],
      callTool: async call => {
        const route = Object.hasOwn(OUTLOOK_TOOL_ROUTES, call.name)
          ? OUTLOOK_TOOL_ROUTES[call.name as keyof typeof OUTLOOK_TOOL_ROUTES]
          : undefined;
        if (route === undefined) throw new McpServerToolError(-32602, 'Unknown tool');
        const outcome = await callHost(call, route, serverUrl, contextFile);
        return outcome.ok
          ? { content: [{ type: 'text', text: JSON.stringify(outcome.value) }], structuredContent: outcome.value as Record<string, unknown> }
          : { content: [{ type: 'text', text: JSON.stringify(outcome.failure) }], isError: true };
      },
      onClose: ({ kind }) => resolve(kind === 'eof' ? 0 : 1),
    });
  });
}
