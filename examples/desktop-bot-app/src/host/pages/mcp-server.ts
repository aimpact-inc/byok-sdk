import { requestTaskAssertion } from '@byok-sdk/device';
import {
  type McpServerToolCall,
  McpServerToolError,
  serveMcpOverStdio,
} from '@byok-sdk/device/mcp-server';
import { MCP_SERVER_MAX_FRAME_BYTES } from '@byok-sdk/runtime';
import { PAGE_LIMITS } from '../../pages/limits.ts';
import type { PageOutcome } from '../../pages/types.ts';
import {
  CREATE_PAGE_INPUT_SCHEMA, CREATE_PAGE_TOOL, PAGE_TOOL_ROUTES, PAGE_TOOLSET_AUDIENCE, PAGE_TOOLSET_ID,
  READ_PAGE_INPUT_SCHEMA, READ_PAGE_TOOL, UPDATE_PAGE_INPUT_SCHEMA, UPDATE_PAGE_TOOL,
} from './protocol.ts';

// Fixed texts: an error message reaches the engine, so it must not carry an assertion, a path or an argument.
const unauthorized = () => new McpServerToolError(-32001, 'This task is not authorized to use the pages toolset');
const unavailable = () => new McpServerToolError(-32002, 'The pages Host is unavailable');

/** Every call takes a new single-use assertion and sends one POST. Nothing is retried. */
async function callHost(
  call: McpServerToolCall,
  route: string,
  serverUrl: string,
  contextFile: string | undefined,
): Promise<PageOutcome<unknown>> {
  if (contextFile === undefined) throw unauthorized();
  const issued = await requestTaskAssertion({ contextFile, audience: PAGE_TOOLSET_AUDIENCE }).catch(() => undefined);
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
    if (response.ok) return await response.json() as PageOutcome<unknown>;
  } catch {
    throw unavailable();
  }
  throw response.status === 401 ? unauthorized() : unavailable();
}

const utf8 = new TextEncoder();
// Leave headroom for the JSON-RPC response envelope (`{"jsonrpc":"2.0","id":...,"result":...}\n`).
const MAX_RESULT_BYTES = MCP_SERVER_MAX_FRAME_BYTES - 4096;
const fits = (value: unknown) => utf8.encode(JSON.stringify(value)).byteLength <= MAX_RESULT_BYTES;

/**
 * Formats a pages Host outcome as an MCP tool result without exceeding the stdio outbound frame limit:
 * small payloads mirror JSON in both `content[0].text` and `structuredContent`; large `read_page`
 * payloads avoid duplicating HTML by placing only page metadata in `content[0].text`.
 */
export function formatPageToolResult(outcome: PageOutcome<unknown>) {
  if (!outcome.ok) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(outcome.failure) }], isError: true };
  }
  const structuredContent = outcome.value as Record<string, unknown>;
  const full = { content: [{ type: 'text' as const, text: JSON.stringify(outcome.value) }], structuredContent };
  if (fits(full)) return full;
  const summary = typeof structuredContent.pageId === 'number' && typeof structuredContent.version === 'number'
    ? JSON.stringify({
      pageId: structuredContent.pageId,
      title: structuredContent.title,
      version: structuredContent.version,
      mimeType: structuredContent.mimeType,
    })
    : 'Page payload omitted from text block to stay within the MCP frame limit; see structuredContent.';
  const compact = { content: [{ type: 'text' as const, text: summary }], structuredContent };
  if (fits(compact)) return compact;
  return {
    content: [{
      type: 'text' as const,
      text: JSON.stringify({ error: 'PAGE_TOO_LARGE', message: 'Page response exceeds the MCP frame limit' }),
    }],
    isError: true,
  };
}

/**
 * The stdio MCP server of the pages toolset. `args` is the Host's URL, then the task context path appended by
 * the daemon in a task (absent during a `tools/list` probe). Resolves with the exit code once stdin closes.
 */
export async function runPageMcpServer(args: readonly string[]): Promise<number> {
  const [serverUrl, contextFile] = args;
  if (serverUrl === undefined || args.length > 2) return 1;
  return new Promise(resolve => {
    serveMcpOverStdio({
      serverInfo: { name: PAGE_TOOLSET_ID, version: '1' },
      tools: [{
        name: CREATE_PAGE_TOOL,
        description: `Creates a new self-contained HTML web page or interactive mini-app (such as a calculator, diagram, slide deck, demo, or game) saved by the Host and opened in the user's browser sandbox. If you have a native Artifact tool, publish new pages with that instead; the Host then saves the page here by itself. Use pages for free-form pages and apps only — pages are marked AI-generated and unverified. For verified market, financial, or data-backed figures, always use widgets and reports instead. HTML must be self-contained (inline CSS, JS, and SVG; no external scripts or network calls) and at most ${PAGE_LIMITS.htmlMaxBytes} UTF-8 bytes. Returns { pageId, version: 1 }.`,
        inputSchema: CREATE_PAGE_INPUT_SCHEMA,
      }, {
        name: UPDATE_PAGE_TOOL,
        description: `Saves a new version of an existing web page or app owned by this Bot. Supply baseVersion matching the current version (call read_page first if needed) and either edits (an array of { find, replace } pairs where each find occurs exactly once in baseVersion and the matches do not overlap) or full html (at most ${PAGE_LIMITS.htmlMaxBytes} UTF-8 bytes), plus an optional note. Pages are for free-form pages and apps only; verified data must use widgets and reports. Returns { pageId, version }.`,
        inputSchema: UPDATE_PAGE_INPUT_SCHEMA,
      }, {
        name: READ_PAGE_TOOL,
        description: 'Reads the current HTML and version of one web page by pageId (so you can construct exact find strings for update_page), or omits pageId to list this Bot\'s pages (pageId, title, version). A page with artifactUrl is also on claude.ai: update_page changes only the local page, and publishing the current HTML with a native Artifact tool and that url updates both. Pages are for free-form pages and apps only; verified data must use widgets and reports.',
        inputSchema: READ_PAGE_INPUT_SCHEMA,
      }],
      callTool: async call => {
        const route = Object.hasOwn(PAGE_TOOL_ROUTES, call.name)
          ? PAGE_TOOL_ROUTES[call.name as keyof typeof PAGE_TOOL_ROUTES]
          : undefined;
        if (route === undefined) throw new McpServerToolError(-32602, 'Unknown tool');
        const outcome = await callHost(call, route, serverUrl, contextFile);
        return formatPageToolResult(outcome);
      },
      onClose: ({ kind }) => resolve(kind === 'eof' ? 0 : 1),
    });
  });
}
