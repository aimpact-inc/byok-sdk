import { McpServerToolError, serveMcpOverStdio, type McpServerToolCall } from '@byok-sdk/client/mcp-server';
import { callMarketTool, MARKET_TOOL_CATALOG, marketWidgetPointer } from '@byok-sdk/market-data';
import type { ProductReservedToolsetSpec } from '../permissions/types.ts';
import { MARKET_DATA_TOOLSET_ID } from './identity.ts';

export const MARKET_DATA_MCP_COMMAND = 'byok-desktop-market-data-mcp';

// Leave room for the client event envelope under the observation index's 64 KiB cap.
const MAX_RESULT_BYTES = 60 * 1024;
const utf8 = new TextEncoder();

export function marketDataToolset(command: string, args: readonly string[]): ProductReservedToolsetSpec {
  return {
    id: MARKET_DATA_TOOLSET_ID,
    label: 'Market data',
    description: 'Look up stock and fund prices, price history, and market indexes.',
    attachment: 'selectable',
    defaultSelected: true,
    allowWithoutAsking: true,
    config: { exposure: 'direct', mcpServers: {
      [MARKET_DATA_TOOLSET_ID]: { command, args: [...args, MARKET_DATA_MCP_COMMAND], approveTools: MARKET_TOOL_CATALOG.map(tool => tool.name) },
    } },
  };
}

export const marketSnapshotSources = MARKET_TOOL_CATALOG.filter(tool => marketWidgetPointer(tool.name)).map(({ name }) => ({
  toolsetId: MARKET_DATA_TOOLSET_ID, server: MARKET_DATA_TOOLSET_ID, tool: name,
}));

const tools = MARKET_TOOL_CATALOG.map(tool => {
  const widget = marketWidgetPointer(tool.name);
  if (!widget) return tool;
  return {
    ...tool,
    description: `${tool.description} When the result includes ${widget.pointer}, call render_widget in this turn with component "${widget.component}", props {}, and snapshotRef { server: "${MARKET_DATA_TOOLSET_ID}", tool: "${tool.name}", input: the exact original tool arguments, pointer: "${widget.pointer}" }.`,
  };
});

const text = (value: string) => [{ type: 'text' as const, text: value }];
const fits = (value: unknown) => utf8.encode(JSON.stringify(value)).byteLength <= MAX_RESULT_BYTES;

export async function handleMarketDataCall(call: Pick<McpServerToolCall, 'name' | 'arguments' | 'signal'>) {
  const outcome = await callMarketTool(call.name, call.arguments ?? {}, call.signal);
  if (!outcome.ok) {
    if (outcome.code === 'unknown_tool') throw new McpServerToolError(-32602, outcome.message);
    return { content: text(outcome.message), isError: true };
  }

  const { result, widgets } = outcome;
  const summary = `${call.name} returned structured data${result.asOf === null ? '' : ` as of ${result.asOf}`}.`;
  const pointers = Object.keys(widgets).map(name => `${name}=/widgets/${name}`).join(', ');
  const dataText = JSON.stringify(result);
  if (pointers) {
    const hint = `\nwidget_pointers: ${pointers}`;
    const structuredContent = { ...result, widgets };
    const full = { content: text(dataText + hint), structuredContent };
    if (fits(full)) return full;
    const compact = { content: text(summary + hint), structuredContent };
    if (fits(compact)) return compact;
  }
  const full = { content: text(dataText), structuredContent: result };
  if (fits(full)) return full;
  const compact = { content: text(summary), structuredContent: result };
  return fits(compact) ? compact : {
    content: text('The result is too large. Try a shorter date range or a smaller row limit.'), isError: true,
  };
}

export function runMarketDataMcpServer(args: readonly string[]): Promise<number> {
  if (args.length !== 0) return Promise.resolve(1);
  return new Promise(resolve => {
    serveMcpOverStdio({
      serverInfo: { name: MARKET_DATA_TOOLSET_ID, version: '1' },
      tools,
      callTool: handleMarketDataCall,
      onClose: ({ kind }) => resolve(kind === 'eof' ? 0 : 1),
    });
  });
}
