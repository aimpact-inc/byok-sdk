import { requestTaskAssertion } from '@byok-sdk/client/assertion-client';
import { McpServerToolError, serveMcpOverStdio, type McpServerToolCall } from '@byok-sdk/client/mcp-server';
import { buildWidgetCatalog, CORE_WIDGET_CATALOG, DATA_TABLE_WIDGET_COMPONENT, type WidgetDomainAssembly } from '../../widgets/spec.ts';
import type { ToolOutcome } from '../../widgets/types.ts';
import {
  COMPOSE_REPORT_TOOL, encodeJson, PATCH_REPORT_INPUT_SCHEMA, PATCH_REPORT_TOOL, READ_REPORT_INPUT_SCHEMA, READ_REPORT_TOOL,
  RENDER_WIDGET_TOOL, REPORT_INPUT_SCHEMA, WIDGET_TOOL_ROUTES, WIDGET_TOOLSET_AUDIENCE, WIDGET_TOOLSET_ID,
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

const BASE_RENDER_DESCRIPTION = 'Shows a widget to the user in this conversation. For data components that take snapshotRef (such as data_table), props carry no asOf or figures (optional title, columns, layout). Omit period counts in titles (use "Daily close"). Fetch each dataset once and reuse its snapshotRef for multiple cards. On SNAPSHOT_REF_AMBIGUOUS retry with the indicated snapshotId. Never draw a chart in text (ASCII art, block characters, or a chart in a code block): when no data tool result backs a snapshot widget, use metric_tiles, table or key_value. Returns its id and rev; pass the id as replaces to update that widget in place.';

/**
 * The stdio MCP server of the widget toolset. `args` is the Host's URL, then the context path that the daemon appends
 * in a task. A `tools/list` probe has no context path. Carries zero `fin-ui` / `@aimpact-inc/fin-ui-spec` references;
 * optional domain assemblies (such as `FINANCE_WIDGET_ASSEMBLY`) are passed in by the product Host entrypoint.
 */
export async function runWidgetMcpServer(
  args: readonly string[],
  assemblies: readonly WidgetDomainAssembly[] = [],
): Promise<number> {
  const [serverUrl, contextFile] = args;
  if (serverUrl === undefined || args.length > 2) return 1;

  const catalog = assemblies.length === 0 ? CORE_WIDGET_CATALOG : buildWidgetCatalog(assemblies);
  const extraGuidance = assemblies.map(assembly => assembly.toolGuidance).filter(Boolean).join(' ');
  const renderDescription = extraGuidance === '' ? BASE_RENDER_DESCRIPTION : `${BASE_RENDER_DESCRIPTION} ${extraGuidance}`;
  const domainKinds = assemblies.flatMap(assembly => assembly.components.map(component => component.name));
  const reportSourceGuidance = domainKinds.length === 0
    ? `Each sources[] entry binds a Host-bound widget rendered via ${RENDER_WIDGET_TOOL} in this turn: { sourceId: "s_<name>", kind: "${DATA_TABLE_WIDGET_COMPONENT}", binding: { widgetId: "w<n>" } }, mounted by a table element (declaring sourceId and ordered column keys only, never rows). Model-filled base widgets (table, metric_tiles, key_value, progress, etc.) cannot back sources[].`
    : `Each sources[] entry binds a Host-bound widget rendered via ${RENDER_WIDGET_TOOL} in this turn using { sourceId: "s_<name>", kind: "<widget component>", binding: { widgetId: "w<n>" } }: mount kind "${DATA_TABLE_WIDGET_COMPONENT}" with a table element (declaring sourceId and ordered column keys only, never rows), or mount kind in [${domainKinds.join(', ')}] with a data_block element. Model-filled base widgets (table, metric_tiles, key_value, progress, etc.) cannot back sources[].`;

  return new Promise(resolve => {
    serveMcpOverStdio({
      serverInfo: { name: WIDGET_TOOLSET_ID, version: '1' },
      tools: [{
        name: RENDER_WIDGET_TOOL,
        description: renderDescription,
        inputSchema: catalog.inputSchema,
      }, {
        name: COMPOSE_REPORT_TOOL,
        description: `Lays out one dynamic_report.v2 report of sections, grids, tabs, tables, data blocks, and cited commentary. ${reportSourceGuidance} For pure narrative reports without data, set sources: [] and omit citations/tables/data_blocks. root is the id of the one report_root element. Put optional visibleWhen { filter, in } on elements controlled by a root filter_bar. ${REPORT_INPUT_SCHEMA.description} Returns the report id and rev.`,
        inputSchema: REPORT_INPUT_SCHEMA,
      }, {
        name: PATCH_REPORT_TOOL,
        description: `Edits a visible dynamic_report.v2 report by elementId and sourceId (no JSON Pointer paths). Call read_report first for baseRev, elementIds, and sourceIds. Ops run in order: update_element (shallow partial props patch; null clears optional fields; visibleWhen sets/clears visibility; forbids changing sourceId), set_children, add_element (with parentId and optional index), remove_element (cannot remove root), add_source (must use a new sourceId), remove_source. ${reportSourceGuidance} Returns id and rev. On REPORT_REV_CONFLICT, call read_report again before retrying. ${REPORT_INPUT_SCHEMA.description}`,
        inputSchema: PATCH_REPORT_INPUT_SCHEMA,
      }, {
        name: READ_REPORT_TOOL,
        description: 'Reads a visible report in this thread (id, revision, dynamic_report.v2 layout spec, and source statuses with attempt counts). Omit reportId to list visible reports in this thread.',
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
