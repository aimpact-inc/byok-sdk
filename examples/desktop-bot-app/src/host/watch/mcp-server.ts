import { requestTaskAssertion } from '@byok-sdk/device';
import { type McpServerToolCall, McpServerToolError, serveMcpOverStdio } from '@byok-sdk/device/mcp-server';
import { WATCH_LIST_ROUTE, WATCH_LIST_TOOL, WATCH_TOOLSET_AUDIENCE, WATCH_TOOLSET_ID, type WatchListOutcome } from '../bots/watch-tool.ts';

// The model reads these texts, so they never hold an assertion, a path or an argument.
const unauthorized = () => new McpServerToolError(-32001, 'This task is not authorized to list watches');
const unavailable = () => new McpServerToolError(-32002, 'The watch Host is unavailable');

/** Each call takes a new assertion, because one works only once, and sends one request. */
async function askHost(call: McpServerToolCall, serverUrl: string, contextFile: string | undefined): Promise<WatchListOutcome> {
  if (contextFile === undefined) throw unauthorized();
  const issued = await requestTaskAssertion({ contextFile, audience: WATCH_TOOLSET_AUDIENCE }).catch(() => undefined);
  if (!issued?.ok) throw unauthorized();
  let response: Response;
  try {
    response = await fetch(new URL(WATCH_LIST_ROUTE, serverUrl), {
      method: 'POST',
      redirect: 'error',
      signal: call.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assertion: issued.assertion, arguments: call.arguments ?? {} }),
    });
    if (response.ok) return await response.json() as WatchListOutcome;
  } catch {
    throw unavailable();
  }
  throw response.status === 401 ? unauthorized() : unavailable();
}

/**
 * The MCP server of the watch toolset over stdio. `args` is the URL of the Host, then the path of the task context, which
 * the daemon adds in a task. Resolves with the exit code once stdin closes.
 */
export async function runWatchMcpServer(args: readonly string[]): Promise<number> {
  const [serverUrl, contextFile] = args;
  if (serverUrl === undefined || args.length > 2) return 1;
  return new Promise(resolve => {
    serveMcpOverStdio({
      serverInfo: { name: WATCH_TOOLSET_ID, version: '1' },
      tools: [{
        name: WATCH_LIST_TOOL,
        description: 'Lists your watches with their ids, state and last value, the data sources with their params and whether their keys are there, and the state of the Cloudflare connection. Takes no arguments and changes nothing.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      }],
      callTool: async call => {
        if (call.name !== WATCH_LIST_TOOL) throw new McpServerToolError(-32602, 'Unknown tool');
        const outcome = await askHost(call, serverUrl, contextFile);
        return outcome.ok
          ? { content: [{ type: 'text', text: JSON.stringify(outcome.value) }], structuredContent: outcome.value }
          : { content: [{ type: 'text', text: JSON.stringify(outcome.failure) }], isError: true };
      },
      onClose: ({ kind }) => resolve(kind === 'eof' ? 0 : 1),
    });
  });
}
