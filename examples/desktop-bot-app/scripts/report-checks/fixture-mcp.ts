/**
 * The stdio MCP server of the report checks' canned finance data (`fixture-data.ts`). Deterministic, no network and
 * no state: the daemon starts it like any user toolset server, with plain Node.
 *
 *   node scripts/report-checks/fixture-mcp.ts
 */
import { McpServerToolError, serveMcpOverStdio } from '@byok-sdk/device/mcp-server';
import { callFixtureTool, FIXTURE_TOOLS, FIXTURE_TOOLSET_ID } from './fixture-data.ts';

serveMcpOverStdio({
  serverInfo: { name: FIXTURE_TOOLSET_ID, version: '1' },
  tools: FIXTURE_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema, annotations: { readOnlyHint: true } })),
  callTool: async call => {
    const result = callFixtureTool(call.name, call.arguments);
    if (result === undefined) throw new McpServerToolError(-32602, 'Unknown tool');
    return result;
  },
  onClose: ({ kind }) => process.exit(kind === 'eof' ? 0 : 1),
});
