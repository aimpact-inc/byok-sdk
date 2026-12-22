/**
 * The plugin gateway (manifest proposal D3): the client the task's loopback MCP gateway gets for a plugin http
 * toolset. The manifest is the only tool definition: the model sees the declared tools with their declared
 * descriptions and input schemas, and a call reaches the server only after its arguments match the declared schema.
 * The remote server's own descriptions, schemas and extra tools never leave this file.
 */
import type { HostMcpToolRule, McpRemoteClient } from '@byok-sdk/client';
import type {
  CompiledPluginProfile, CompiledPluginWriteBinding, CompiledUserPluginToolset,
} from '@byok-sdk/client/plugin-profile';
import { validateResultOutcome } from '@byok-sdk/protocol';
import { EXTERNAL_EFFECT_SERVER_NAMES } from '../settings/mcp-identify.ts';

type Tool = Awaited<ReturnType<McpRemoteClient['listTools']>>[number];
type CallToolResult = Awaited<ReturnType<McpRemoteClient['callTool']>>;

/** The contract compile checks tool fixtures with: a non-SDK id, so only the input schema applies. */
const TOOL_INPUT_CONTRACT = 'plugin.tool-input';

/** Why a binding cannot be used. Each has its own status, so the plugin's page can say what to do next. */
export type PluginBindingBlock = 'tools_missing' | 'sign_in_required' | 'secret_missing' | 'secret_refused' | 'external_effect_server' | 'unreachable';

export class PluginBindingError extends Error {
  constructor(readonly reason: PluginBindingBlock, readonly missingTools: readonly string[] = [], options?: ErrorOptions) {
    super(reason === 'tools_missing' ? `The plugin server no longer offers ${missingTools.join(', ')}` : `The plugin server cannot be used: ${reason}`, options);
    this.name = 'PluginBindingError';
  }
}

/** Each http toolset's tools come only from its manifest, so a refused call never reaches the server. */
function refusal(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * Check the remote server against the manifest and return the client the task gateway projects. Every declared
 * tool must be on the remote `tools/list`, or the binding is blocked. `signal` is the binding's lifetime: it aborts
 * every call this client forwards.
 */
export async function bindPluginToolset(
  toolset: CompiledUserPluginToolset, upstream: McpRemoteClient, signal: AbortSignal,
): Promise<McpRemoteClient> {
  // The same refusal a server added by address gets (ADR-058): browser and desktop control run only in the Host's runner.
  if ((EXTERNAL_EFFECT_SERVER_NAMES as readonly string[]).includes(upstream.serverInfo().name)) throw new PluginBindingError('external_effect_server');
  const remote = new Map((await upstream.listTools(signal)).map(tool => [tool.name, tool]));
  signal.throwIfAborted();
  const missing = toolset.tools.filter(tool => !remote.has(tool.tool)).map(tool => tool.tool);
  if (missing.length > 0) throw new PluginBindingError('tools_missing', missing);
  const declared = new Map(toolset.tools.map(tool => [tool.tool, tool]));
  const projected: readonly Tool[] = Object.freeze(toolset.tools.map(tool => Object.freeze({
    name: tool.tool, description: tool.description, inputSchema: structuredClone(tool.inputSchema) as Tool['inputSchema'],
  })));
  return {
    serverInfo: () => ({ name: toolset.serverName, version: toolset.contentDigest }),
    listTools: async () => projected,
    async callTool(name, args, options) {
      const tool = declared.get(name);
      if (tool === undefined) return refusal(`${name} is not a tool of this plugin.`);
      const checked = validateResultOutcome({ contract: TOOL_INPUT_CONTRACT, schema: tool.inputSchema }, args ?? {});
      if (!checked.ok) {
        const issues = checked.issues.map(issue => `${issue.pointer || '/'} ${issue.keyword}: ${issue.message}`).join('; ');
        return refusal(`The arguments do not match the input schema of ${name}: ${issues}`);
      }
      return upstream.callTool(name, checked.canonical as Readonly<Record<string, unknown>>, {
        signal: options?.signal === undefined ? signal : AbortSignal.any([options.signal, signal]),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        // The definition the server listed, so the MCP client neither refreshes it nor replays the call.
        toolDefinition: remote.get(name)!,
      });
    },
    close: () => upstream.close(),
  };
}

/**
 * The Host MCP rules of one plugin toolset, taken from its compiled generation. Compile classifies each tool with
 * the policy it was given: a read the Host reviewed is `access: 'read'`, any other read is a write that asks, and a
 * write asks. A generation that breaks this, gives a plugin tool an allow rule, or lacks a write's confirmable
 * binding is refused here, so a plugin never gets a product-level allow.
 */
export function pluginToolRules(
  toolset: CompiledUserPluginToolset, profile: Pick<CompiledPluginProfile, 'hostDeclarations' | 'writeBindings'>,
): readonly HostMcpToolRule[] {
  const refuse = (detail: string): never => {
    throw new TypeError(`Plugin toolset ${toolset.toolsetId} ${detail}`);
  };
  if (toolset.serverName !== toolset.toolsetId || toolset.attachment !== 'selectable') refuse('is not a selectable user connection');
  const own = profile.hostDeclarations.mcpToolRules.filter(rule => rule.server === toolset.serverName);
  for (const rule of own) {
    if (!toolset.tools.some(tool => tool.tool === rule.tool)) refuse(`has a rule for undeclared tool ${rule.tool}`);
  }
  return Object.freeze(toolset.tools.map(tool => {
    const rules = own.filter(rule => rule.tool === tool.tool);
    if (rules.length !== 1) refuse(`needs exactly one rule for ${tool.tool}`);
    const rule = rules[0]!;
    const reviewedRead = rule.access === 'read' && rule.decision === undefined;
    const asks = rule.decision === 'ask' && (rule.access === 'write' || rule.access === 'high-risk');
    if (tool.effect === 'read' ? !(reviewedRead || (asks && rule.access === 'write')) : !asks) {
      refuse(`has a rule for ${tool.tool} that does not ask`);
    }
    if (tool.effect === 'write' && !profile.writeBindings.some(write =>
      write.connectionId === toolset.connectionId && write.toolsetId === toolset.toolsetId && write.tool === tool.tool)) {
      refuse(`has no confirmable binding for ${tool.tool}`);
    }
    return rule;
  }));
}

/**
 * The read-back of one write: the write's read-back tool with the write's own idempotency key. The caller sends it
 * through the connection the write used, so the read is under the same account and against the same target.
 */
export function readBackRequest(
  toolset: CompiledUserPluginToolset, write: CompiledPluginWriteBinding, writeArguments: Readonly<Record<string, unknown>>,
): { readonly tool: string; readonly arguments: Readonly<Record<string, unknown>> } {
  if (write.connectionId !== toolset.connectionId || write.toolsetId !== toolset.toolsetId) {
    throw new TypeError('A write is read back only through the connection it used');
  }
  if (write.recovery !== 'read-back' || write.readback === undefined || write.idempotencyKeyField === undefined) {
    throw new TypeError('This write is checked by a person, not read back');
  }
  const key = writeArguments[write.idempotencyKeyField];
  if (key === undefined) throw new TypeError('The write carried no idempotency key');
  return { tool: write.readback.tool, arguments: { [write.idempotencyKeyField]: key } };
}
