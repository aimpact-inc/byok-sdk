/**
 * What the Host and its widget MCP child share (ADR-053 D5, #3216). Plain Node loads the child in tests, so neither
 * this file nor `mcp-server.ts` statically imports Host composition code or `fin-ui` / `@aimpact-inc/fin-ui-spec`.
 */
import type { HostReservedToolsetConfig } from '@byok-sdk/client';
import { reportLayoutSpec, reportPatchInput } from '@byok-sdk/protocol/report-layout';
import { z } from 'zod';
import { CORE_WIDGET_CATALOG } from '../../widgets/spec.ts';

/** The single task-assertion audience that the desktop Host mints and verifies for its widget toolset. */
export const WIDGET_TOOLSET_AUDIENCE = 'byok-desktop-widgets' as const;
/** The reserved toolset id, and the name of its one server. No user toolset may use either. */
export const WIDGET_TOOLSET_ID = 'byok-desktop-widgets';
export const RENDER_WIDGET_TOOL = 'render_widget';
/** ADR-056 D3 / #3216: lays out a `dynamic_report.v2` report over Host-bound sources or pure narrative. */
export const COMPOSE_REPORT_TOOL = 'compose_report';
export const PATCH_REPORT_TOOL = 'patch_report';
export const READ_REPORT_TOOL = 'read_report';
/** The argv command under which the Host executable re-enters as the widget MCP server. */
export const WIDGET_MCP_COMMAND = 'byok-desktop-widgets-mcp';
export const WIDGET_ROUTE = '/desktop/widgets/render';
export const REPORT_ROUTE = '/desktop/widgets/report';
export const REPORT_PATCH_ROUTE = '/desktop/widgets/report-patch';
export const REPORT_READ_ROUTE = '/desktop/widgets/report-read';

export const WIDGET_TOOL_ROUTES = {
  [RENDER_WIDGET_TOOL]: WIDGET_ROUTE,
  [COMPOSE_REPORT_TOOL]: REPORT_ROUTE,
  [PATCH_REPORT_TOOL]: REPORT_PATCH_ROUTE,
  [READ_REPORT_TOOL]: REPORT_READ_ROUTE,
} as const;
export type WidgetToolRoute = (typeof WIDGET_TOOL_ROUTES)[keyof typeof WIDGET_TOOL_ROUTES];

/**
 * How every Bot Turn on every runtime presents figures (#2922): the Host adds it to the base instruction of each template
 * that requires the widget toolset, so main and every thread see it whatever runtime runs them.
 */
export const WIDGET_GUIDANCE = [
  `Widgets: this app shows widgets in the conversation through the ${RENDER_WIDGET_TOOL} tool (server ${WIDGET_TOOLSET_ID}).`,
  'The readers are everyday people, not analysts. Whenever an answer or report carries figures (prices, index levels, changes, rankings, comparisons, dates and amounts), show them in widgets, not in prose or bullet lists:',
  'the headline figures with their change as metric_tiles (2 to 4 tiles, value as text, delta with direction and sentiment, vs the earlier figure);',
  'items with figures, such as top gainers and losers, holdings, renewals or a comparison, as a table or Host-bound data_table;',
  'labelled facts such as the high, low, market status or as-of time as key_value.',
  'Set asOf on each base widget and name the source in its title or in a link widget. Snapshot-bound components (data_table and optional domain components taking snapshotRef) take only a data tool result of this turn; figures from web pages or search go in base widgets.',
  'Then write a short plain-language summary of what the figures mean, without repeating every number.',
  `If ${RENDER_WIDGET_TOOL} is not in your tool list, look it up with your tool search first. If it refuses the props, fix them and call it again. Never draw a chart in text.`,
].join(' ');

/** Default no-finance widget catalog (zero `fin-ui`). */
export const WIDGET_CATALOG = CORE_WIDGET_CATALOG;

/** The `inputSchema` of `compose_report`: L1's `dynamic_report.v2` layout spec with desktop authoring guidance. */
export const REPORT_INPUT_SCHEMA = {
  ...z.toJSONSchema(reportLayoutSpec, { io: 'input' }),
  description: 'In cited text, use only numbers and Host-typed identifiers a cited source shows. Pure narrative reports use sources: [] with zero tables, data_blocks, or unsupported numbers. Do not inject table rows or compute derived figures in prose.',
};
export const PATCH_REPORT_INPUT_SCHEMA = z.toJSONSchema(reportPatchInput, { io: 'input' });
export const READ_REPORT_INPUT = reportPatchInput.pick({ reportId: true }).partial();
export const READ_REPORT_INPUT_SCHEMA = z.toJSONSchema(READ_REPORT_INPUT, { io: 'input' });

/** How the daemon starts the widget MCP server, before the arguments that the Host and the daemon append. */
export interface WidgetServerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/** The reserved toolset definition. The daemon appends the context path after `serverUrl`, because of `taskContext`. */
export function widgetToolset({ command, args }: WidgetServerCommand, serverUrl: string): HostReservedToolsetConfig {
  return {
    exposure: 'direct',
    mcpServers: {
      [WIDGET_TOOLSET_ID]: { command, args: [...args, serverUrl], taskContext: true, approveTools: Object.keys(WIDGET_TOOL_ROUTES) },
    },
  };
}

/**
 * The JSON text of a value that `JSON.parse` made. The Host is the only validator, so it must see what the model sent:
 * `JSON.stringify` writes the `Infinity` of `1e999` as `null`, loses `-0`, and overflows the stack on deep nesting.
 */
export function encodeJson(value: unknown): string {
  const parts: string[] = [];
  const steps: ({ readonly text: string } | { readonly value: unknown })[] = [{ value }];
  for (let step = steps.pop(); step !== undefined; step = steps.pop()) {
    if ('text' in step) {
      parts.push(step.text);
      continue;
    }
    const node = step.value;
    if (Array.isArray(node)) {
      parts.push('[');
      steps.push({ text: ']' });
      for (let index = node.length - 1; index >= 0; index--) steps.push({ value: node[index] }, { text: index === 0 ? '' : ',' });
    } else if (typeof node === 'object' && node !== null) {
      const members = Object.entries(node);
      parts.push('{');
      steps.push({ text: '}' });
      for (let index = members.length - 1; index >= 0; index--) {
        const [key, member] = members[index]!;
        steps.push({ value: member }, { text: `${index === 0 ? '' : ','}${JSON.stringify(key)}:` });
      }
    } else if (typeof node === 'number' && !Number.isFinite(node)) {
      parts.push(node > 0 ? '1e999' : '-1e999');
    } else {
      parts.push(Object.is(node, -0) ? '-0' : JSON.stringify(node));
    }
  }
  return parts.join('');
}
