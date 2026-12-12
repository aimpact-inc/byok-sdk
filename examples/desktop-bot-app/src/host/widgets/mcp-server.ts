import { FIN_UI_LIMITS } from '@aimpact-inc/fin-ui-spec';
import { requestTaskAssertion } from '@byok-sdk/client/assertion-client';
import { McpServerToolError, serveMcpOverStdio, type McpServerToolCall } from '@byok-sdk/client/mcp-server';
import type { ToolOutcome } from '../../widgets/types.ts';
import {
  COMPOSE_REPORT_TOOL, encodeJson, PATCH_REPORT_INPUT_SCHEMA, PATCH_REPORT_TOOL, READ_REPORT_INPUT_SCHEMA, READ_REPORT_TOOL,
  RENDER_WIDGET_TOOL, REPORT_INPUT_SCHEMA, WIDGET_CATALOG, WIDGET_TOOL_ROUTES, WIDGET_TOOLSET_AUDIENCE, WIDGET_TOOLSET_ID,
} from './protocol.ts';

// Fixed texts: an error message reaches the engine, so it must not carry an assertion, a path or an argument.
const unauthorized = () => new McpServerToolError(-32001, 'This task is not authorized to use the widget toolset');
const unavailable = () => new McpServerToolError(-32002, 'The widget Host is unavailable');

/** Every call takes a new single-use assertion and sends one POST. Nothing is retried. */
async function callHost(call: McpServerToolCall, route: string, serverUrl: string, contextFile: string | undefined): Promise<ToolOutcome<unknown, string>> {
  if (contextFile === undefined) throw unauthorized();
  const issued = await requestTaskAssertion({ contextFile, audience: WIDGET_TOOLSET_AUDIENCE }).catch(() => undefined);
  if (!issued?.ok) throw unauthorized();
  let response: Response;
  try {
    response = await fetch(new URL(route, serverUrl), {
      method: 'POST', redirect: 'error', signal: call.signal, headers: { 'content-type': 'application/json' },
      body: `{"assertion":${JSON.stringify(issued.assertion)},"arguments":${encodeJson(call.arguments ?? {})}}`,
    });
    if (response.ok) return await response.json() as ToolOutcome<unknown, string>;
  } catch {
    throw unavailable();
  }
  throw response.status === 401 ? unauthorized() : unavailable();
}

/**
 * The stdio MCP server of the widget toolset. `args` is the Host's URL, then the context path that
 * the daemon appends in a task. A `tools/list` probe has no context path. Resolves with the exit code once the session
 * closes.
 */
export async function runWidgetMcpServer(args: readonly string[]): Promise<number> {
  const [serverUrl, contextFile] = args;
  if (serverUrl === undefined || args.length > 2) return 1;
  return new Promise(resolve => {
    serveMcpOverStdio({
      serverInfo: { name: WIDGET_TOOLSET_ID, version: '1' },
      tools: [{
        name: RENDER_WIDGET_TOOL,
        description: `Shows a widget to the user in this conversation. For data components that take snapshotRef, props carry no asOf or figures (optional title, size, layout, never code). Omit period counts in titles (use "Daily close"). Fetch each dataset once and reuse its snapshotRef for multiple cards. On SNAPSHOT_REF_AMBIGUOUS retry with the indicated snapshotId. Only metric_compare takes props.metrics (${FIN_UI_LIMITS.COMPARE_METRICS_MIN} to ${FIN_UI_LIMITS.COMPARE_METRICS_MAX} unique metric ids from the snapshot), and no other component accepts props.metrics. price_trend also takes optional overlay (ma, ema, boll, none) and indicator (none, macd, rsi, kdj); the chart computes them from the bars. Never draw a chart in text (ASCII art, block characters, or a chart in a code block): when no data tool result backs a finance widget, use metric_tiles, table or key_value. Returns its id and rev; pass the id as replaces to update that widget in place.`,
        inputSchema: WIDGET_CATALOG.inputSchema,
      }, {
        name: COMPOSE_REPORT_TOOL,
        description: `Lays out one report of sections, grids, tabs and cited commentary over data widgets of this turn. First render each data block with render_widget; then call compose_report once. Each block is { blockId, kind, binding: { widgetId } }: widgetId is an id that render_widget returned in this turn, and kind is that widget's component, which must be a data component. root is the id of the one element whose type is report_root, never a new id. An element has only id, type, props, children for a container, and an optional visibleWhen; every other field (citations, emphasis, blockId, filters) goes in props. To let the reader switch between views of one report (such as full year and half year), put one filter_bar directly under report_root and give the elements of each view visibleWhen { filter, in }. ${REPORT_INPUT_SCHEMA.description} Returns the report id and rev.`,
        inputSchema: REPORT_INPUT_SCHEMA,
      }, {
        name: PATCH_REPORT_TOOL,
        description: `Edits a visible report in this thread. Use read_report (omit reportId to list) for baseRev and indices. Ops run in order against spec. Add elements or blocks only at /elements/- or /blocks/-. Remove by index. Replace props, existing props fields or children lists. Add or remove subtitle and description. Add, replace or remove the whole { filter, in } at /elements/<i>/visibleWhen before deleting elements. Edit children or props/citations entries by index or append with -. Put additions and replacements before removals. Delete list entries highest index first. To add a block, render its data widget this turn, then add the block, its data_block and its mount in children in one patch. Remove mounts and citations for deleted blocks. Returns id and rev. On REPORT_REV_CONFLICT, read again before retrying. ${REPORT_INPUT_SCHEMA.description}`,
        inputSchema: PATCH_REPORT_INPUT_SCHEMA,
      }, {
        name: READ_REPORT_TOOL,
        description: 'Reads a visible report in this thread (id, revision, layout spec and block statuses with attempt counts). Omit reportId to list visible reports in this thread.',
        inputSchema: READ_REPORT_INPUT_SCHEMA,
      }],
      callTool: async call => {
        const route = Object.hasOwn(WIDGET_TOOL_ROUTES, call.name) ? WIDGET_TOOL_ROUTES[call.name as keyof typeof WIDGET_TOOL_ROUTES] : undefined;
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
