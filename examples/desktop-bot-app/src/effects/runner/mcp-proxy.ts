/**
 * Controlled stdio MCP proxy spawned by the daemon's `McpLoopbackGateway` via `hostReservedToolsets`
 * (`byok-effects-runner mcp <browser|desktop> <serverUrl> [contextFile]`, ADR-058 D1, D3).
 *
 * Advertises only the sanitized tool schemas from `src/effects/protocol.ts` (never exposing browser `session`,
 * `namespace`, or `profile`). Every `tools/call` mints a single-use task assertion through `requestTaskAssertion`
 * and forwards the call to the Host's loopback effects route.
 */
import { requestTaskAssertion } from '@byok-sdk/device';
import {
  type McpServerToolCall,
  type McpServerToolDefinition,
  McpServerToolError,
  serveMcpOverStdio,
} from '@byok-sdk/device/mcp-server';
import {
  BROWSER_TOOLSET_ID, BROWSER_TOOL_SPECS, DESKTOP_TOOLSET_ID, DESKTOP_TOOL_SPECS,
  EFFECTS_BROWSER_ROUTE, EFFECTS_DESKTOP_ROUTE, EFFECTS_TOOLSET_AUDIENCE, type EffectKind, type EffectToolSpec,
} from '../protocol.ts';

const unauthorized = () => new McpServerToolError(-32001, 'This task is not authorized to use external operation tools');
const unavailable = () => new McpServerToolError(-32002, 'The external operations Host is unavailable');

interface HostCallResponse {
  readonly ok: boolean;
  readonly text: string;
  readonly code?: string;
  readonly structuredContent?: Record<string, unknown>;
}

function mcpDefinitions(specs: Readonly<Record<string, EffectToolSpec>>): readonly McpServerToolDefinition[] {
  return Object.values(specs).map(spec => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
  }));
}

async function callHost(
  call: McpServerToolCall,
  route: string,
  serverUrl: string,
  contextFile: string | undefined,
): Promise<HostCallResponse> {
  if (contextFile === undefined) throw unauthorized();
  const issued = await requestTaskAssertion({ contextFile, audience: EFFECTS_TOOLSET_AUDIENCE }).catch(() => undefined);
  if (!issued?.ok) throw unauthorized();
  let response: Response;
  try {
    response = await fetch(new URL(route, serverUrl), {
      method: 'POST',
      redirect: 'error',
      signal: call.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assertion: issued.assertion,
        tool: call.name,
        arguments: call.arguments ?? {},
      }),
    });
    if (response.ok) return await response.json() as HostCallResponse;
  } catch {
    throw unavailable();
  }
  throw response.status === 401 ? unauthorized() : unavailable();
}

/** Serves the controlled browser or desktop MCP endpoint over stdio until EOF or close. */
export async function runEffectsMcpProxy(args: readonly string[]): Promise<number> {
  const [kindRaw, serverUrl, contextFile] = args;
  if ((kindRaw !== 'browser' && kindRaw !== 'desktop') || serverUrl === undefined || args.length > 3) return 2;
  const kind: EffectKind = kindRaw;
  const specs = kind === 'browser' ? BROWSER_TOOL_SPECS : DESKTOP_TOOL_SPECS;
  const route = kind === 'browser' ? EFFECTS_BROWSER_ROUTE : EFFECTS_DESKTOP_ROUTE;
  const serverName = kind === 'browser' ? BROWSER_TOOLSET_ID : DESKTOP_TOOLSET_ID;

  return new Promise(resolve => {
    serveMcpOverStdio({
      serverInfo: { name: serverName, version: '1' },
      tools: mcpDefinitions(specs),
      callTool: async call => {
        if (!Object.hasOwn(specs, call.name)) throw new McpServerToolError(-32602, `Unknown tool ${JSON.stringify(call.name)}`);
        const result = await callHost(call, route, serverUrl, contextFile);
        return result.ok
          ? {
              content: [{ type: 'text', text: result.text }],
              ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
              isError: false,
            }
          : {
              content: [{ type: 'text', text: result.text }],
              structuredContent: result.structuredContent ?? { code: result.code ?? 'tool_failed', reason: result.text },
              isError: true,
            };
      },
      onClose: ({ kind: closeKind }) => resolve(closeKind === 'eof' ? 0 : 1),
    });
  });
}
