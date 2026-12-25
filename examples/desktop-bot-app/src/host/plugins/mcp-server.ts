import { requestTaskAssertion } from '@byok-sdk/client/assertion-client';
import { McpServerToolError, serveMcpOverStdio } from '@byok-sdk/client/mcp-server';
import {
  CHECK_PLUGIN_FOLDER_INPUT_SCHEMA, CHECK_PLUGIN_FOLDER_TOOL, PLUGIN_CHECK_ROUTE,
  PLUGIN_CHECK_TOOLSET_AUDIENCE, PLUGIN_CHECK_TOOLSET_ID, type PluginCheckOutcome,
} from './creator-protocol.ts';

const unauthorized = () => new McpServerToolError(-32001, 'This task is not authorized to check plugin folders');
const unavailable = () => new McpServerToolError(-32002, 'The plugin check Host is unavailable');
const CHECK_DESCRIPTION = 'Checks an Agent Plugins 1.1.0 folder (or .claude-plugin/.codex-plugin/.cursor-plugin layout) in this Bot run directory or a linked folder (never .byok-resource-worktrees) and returns { ok, name, version, skills, servers, problems, digest }. Format: plugin.json with optional "$schema": "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", lowercase "name" ([a-z0-9.-]), optional displayName/version/description; optional skills/<id>/SKILL.md with YAML frontmatter whose name matches <id> and description; optional mcp.json/.mcp.json with optional "$schema": "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json" and "mcpServers" using type "streamable-http" (or vendor "http") only (https URL or loopback http, no static headers). Pass folder and digest to confirmable_action install_plugin once ok is true.';

export async function runPluginCheckMcpServer(args: readonly string[]): Promise<number> {
  const [serverUrl, contextFile] = args;
  if (serverUrl === undefined || args.length > 2) return 1;
  return new Promise(resolve => {
    serveMcpOverStdio({
      serverInfo: { name: PLUGIN_CHECK_TOOLSET_ID, version: '1' },
      tools: [{ name: CHECK_PLUGIN_FOLDER_TOOL, description: CHECK_DESCRIPTION, inputSchema: CHECK_PLUGIN_FOLDER_INPUT_SCHEMA }],
      callTool: async call => {
        if (call.name !== CHECK_PLUGIN_FOLDER_TOOL) throw new McpServerToolError(-32602, 'Unknown tool');
        if (contextFile === undefined) throw unauthorized();
        const issued = await requestTaskAssertion({ contextFile, audience: PLUGIN_CHECK_TOOLSET_AUDIENCE }).catch(() => undefined);
        if (!issued?.ok) throw unauthorized();
        let response: Response;
        let outcome: PluginCheckOutcome;
        try {
          response = await fetch(new URL(PLUGIN_CHECK_ROUTE, serverUrl), {
            method: 'POST', redirect: 'error', signal: call.signal, headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ assertion: issued.assertion, arguments: call.arguments ?? {} }),
          });
          if (!response.ok) throw response.status === 401 ? unauthorized() : unavailable();
          outcome = await response.json() as PluginCheckOutcome;
        } catch (error) { throw error instanceof McpServerToolError ? error : unavailable(); }
        return outcome.ok
          ? { content: [{ type: 'text', text: JSON.stringify(outcome.value) }], structuredContent: outcome.value as unknown as Record<string, unknown> }
          : { content: [{ type: 'text', text: JSON.stringify(outcome.failure) }], isError: true };
      },
      onClose: ({ kind }) => resolve(kind === 'eof' ? 0 : 1),
    });
  });
}
