/**
 * Deterministic S3 checks of the desktop report path without a Host (ADR-068 S3, #2974): the Host's own
 * `composeReport`, `patchReport` and `itemConfig` over fixture widgets admitted by `admitWidget`, with an in-memory
 * widget source and outlet in place of the Host store. It measures the bridge bytes of a full `thread.report` read and
 * asserts the cases no model run reaches on its own: a stale `baseRev`, a patch that adds a binding, a cited narrative
 * and a filter-hidden unsupported number.
 */
import { HostSurfaceItem, type HostItemRecord } from '@aimpact-inc/gen-ui-host';
import { REPORT_LIMITS, type ReportLayoutSpec } from '../../src/reports/layout/report-layout.ts';
import {
  createFinanceGenUiConfig, FINANCE_GENUI_RUNTIME, FINANCE_WIDGET_ASSEMBLY, financeWidgetSourceRegistry,
  FULL_WIDGET_CATALOG,
} from '../../src/host/genui/finance-assembly.ts';
import { reportRead } from '../../src/host/genui/project.ts';
import type { ReportExtensions } from '../../src/host/reports/extensions.ts';
import { composeReport, patchReport } from '../../src/host/reports/service.ts';
import type { ReportRecord, WidgetCaller, WidgetSource } from '../../src/host/store/types.ts';
import { admitWidget } from '../../src/host/widgets/service.ts';
import { WIDGET_LIMITS } from '../../src/widgets/limits.ts';
import { validateSnapshot, validateWidgetArgs } from '../../src/widgets/validate.ts';
import { callFixtureTool, FIXTURE_CODES, FIXTURE_TOOLS, FIXTURE_TOOLSET_ID, SNAPSHOT_POINTER } from './fixture-data.ts';

const BOT = 'probe-bot';
const TURN = 'probe-turn-1';

export interface FixtureCall { readonly tool: string; readonly input: Readonly<Record<string, unknown>> }

/** The widgets and reports of one probe Bot, in memory: what the Host store would hold after the calls. */
export class ProbeBot {
  readonly widgets = new Map<string, WidgetSource>();
  readonly reports = new Map<string, ReportRecord>();
  #turn = TURN;
  #widgetSeq = 0;
  #reportSeq = 0;

  get turn(): string { return this.#turn; }
  /** Starts the next Turn: a patch of this Turn may cite only this Turn's widgets. */
  nextTurn(): string { this.#turn = `probe-turn-${Number(this.#turn.slice('probe-turn-'.length)) + 1}`; return this.#turn; }

  readonly caller: WidgetCaller = {
    activeTurn: () => ({ id: this.#turn, botId: BOT, source: 'user', threadId: 'probe-thread' }) as ReturnType<WidgetCaller['activeTurn']>,
    inputRoot: () => undefined,
  };

  readonly extensions: ReportExtensions = {
    registry: financeWidgetSourceRegistry({ widgetSource: (botId, widgetId) => botId === BOT ? this.widgets.get(widgetId) : undefined }),
    genui: createFinanceGenUiConfig(),
    widgetAssembly: FINANCE_WIDGET_ASSEMBLY,
    outlet: {
      write: (caller, admit) => {
        const turn = caller.activeTurn()!;
        const id = `r${++this.#reportSeq}` as const;
        const admitted = admit(id, turn.id);
        if (!admitted.ok) { this.#reportSeq -= 1; return admitted; }
        this.reports.set(id, { ...admitted.value, id, botId: BOT, threadId: turn.threadId, turnId: turn.id, anchor: 0 });
        return { ok: true, value: { id, rev: admitted.value.record.rev } };
      },
      patch: (caller, key, admit) => {
        const turn = caller.activeTurn()!;
        const stored = this.reports.get(key);
        if (stored === undefined) throw new Error(`No probe report ${key}`);
        const admitted = admit(stored, turn.id);
        if (!admitted.ok) return admitted;
        this.reports.set(key, { ...stored, ...admitted.value });
        return { ok: true, value: { id: stored.id, rev: admitted.value.record.rev } };
      },
      update: () => { throw new Error('The probe drives no retry'); },
    },
  };

  /** One fixture data call and the `render_widget` call that pins its snapshot, admitted as the Host admits it. */
  render(call: FixtureCall): string {
    const tool = FIXTURE_TOOLS.find(({ name }) => name === call.tool)!;
    const result = callFixtureTool(call.tool, call.input) as { structuredContent: unknown };
    const props = tool.component === 'metric_compare' ? { metrics: ['revenue', 'parent_net_income', 'gross_margin'] } : {};
    const args = validateWidgetArgs({
      component: tool.component, props, snapshotRef: { server: FIXTURE_TOOLSET_ID, tool: call.tool, input: call.input, pointer: SNAPSHOT_POINTER },
    }, FULL_WIDGET_CATALOG);
    if (!args.ok) throw new Error(`${call.tool}: ${JSON.stringify(args.failure)}`);
    if (!('snapshotRef' in args.value)) throw new Error(`${call.tool} renders no finance widget`);
    const snapshot = validateSnapshot(args.value, result.structuredContent, [FINANCE_WIDGET_ASSEMBLY]);
    if (!snapshot.ok) throw new Error(`${call.tool}: ${JSON.stringify(snapshot.failure)}`);
    const id = `w${++this.#widgetSeq}` as const;
    const admitted = admitWidget(args.value, snapshot.value, { runtime: FINANCE_GENUI_RUNTIME, widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY] })(id, undefined);
    if (!admitted.ok) throw new Error(`${call.tool}: ${JSON.stringify(admitted.failure)}`);
    const { actions: _, ...source } = admitted.value;
    this.widgets.set(id, { ...source, turnId: this.#turn, folded: false, component: tool.component });
    return id;
  }

  compose(spec: unknown) { return composeReport(spec, this.caller, this.extensions); }
  patch(args: unknown) { return patchReport(args, this.caller, this.extensions); }
}

/** What `thread.report` answers for a stored report, through the Host's own `reportRead`. */
export function threadReportRead(report: ReportRecord) {
  const { record } = report;
  const restored = HostSurfaceItem.restore(
    FINANCE_GENUI_RUNTIME.itemConfig(record.itemId, 'report', () => ({ ok: false, reason: 'source_ref_binding' })),
    record,
  );
  if (!restored.ok) throw new Error(`Report ${record.itemId} does not restore: ${restored.errors[0]?.code}`);
  return reportRead(report, restored.item, FINANCE_GENUI_RUNTIME);
}

/** UTF-8 bytes of one bridge answer as the bridge writes it: one compact JSON value. */
export const bridgeBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** A report spec: one section with every widget as a data block, then under the root a narrative that cites `cite` (default every block). */
export function reportSpec(title: string, widgetIds: readonly string[], options: { layout?: 'report' | 'dashboard'; narrative?: string; cite?: readonly string[] } = {}): ReportLayoutSpec {
  const sources = widgetIds.map((widgetId, index) => ({
    sourceId: `s_${index + 1}`, kind: undefined as unknown as string, binding: { widgetId },
  }));
  return {
    schemaVersion: 'dynamic_report.v2', root: 'root',
    elements: [
      { id: 'root', type: 'report_root', props: { title, layout: options.layout ?? 'report' }, children: ['main', ...(options.narrative === undefined ? [] : ['reading'])] },
      { id: 'main', type: 'section', props: { heading: 'Overview' }, children: sources.map((_, index) => `d_${index + 1}`) },
      ...sources.map((source, index) => ({ id: `d_${index + 1}`, type: 'data_block', props: { sourceId: source.sourceId, emphasis: index === 0 ? 'primary' : 'compact' } })),
      ...(options.narrative === undefined ? [] : [{ id: 'reading', type: 'narrative', props: { markdown: options.narrative, citations: [...(options.cite ?? sources.map(({ sourceId }) => sourceId))] } }]),
    ],
    sources,
  } as unknown as ReportLayoutSpec;
}

/** Fills each source's kind from the widget it cites, as a model copies it from render_widget. */
function withKinds(bot: ProbeBot, spec: ReportLayoutSpec): ReportLayoutSpec {
  return { ...spec, sources: spec.sources.map(source => ({ ...source, kind: bot.widgets.get((source.binding as { widgetId: string }).widgetId)!.component })) };
}

const NARRATIVE = 'The fixture company kept its business mix through the period. The data blocks above carry every figure; this paragraph only describes their direction and adds no number of its own. '.repeat(3).trim();

/** The largest surface the scenarios ask for: `dashboard-extension` after Turn 2 (PRLR.FIX: summary, trend, price, shareholders, actions) with a narrative. */
export const SCENARIO_DASHBOARD: readonly FixtureCall[] = [
  { tool: 'get_financial_summary', input: { code: 'PRLR.FIX' } },
  { tool: 'get_financial_trend', input: { code: 'PRLR.FIX' } },
  { tool: 'get_price_history', input: { code: 'PRLR.FIX' } },
  { tool: 'get_shareholders', input: { code: 'PRLR.FIX' } },
  { tool: 'get_corporate_actions', input: { code: 'PRLR.FIX' } },
];

/** The fixture calls whose admitted cards are largest, one per call: the cap case fills `REPORT_LIMITS.maxSources` with them. */
export function largestFixtureCalls(count: number): FixtureCall[] {
  const codes = FIXTURE_CODES;
  const candidates: { call: FixtureCall; bytes: number }[] = [];
  for (const tool of FIXTURE_TOOLS) {
    const inputs = tool.name === 'get_metric_table' ? [{ codes }] : tool.name === 'get_relative_performance' ? [{ codes: codes.slice(0, 3) }] : codes.map(code => ({ code }));
    for (const input of inputs) {
      const answer = callFixtureTool(tool.name, input) as { isError?: boolean; structuredContent?: unknown } | undefined;
      if (answer === undefined || answer.isError === true) continue;
      candidates.push({ call: { tool: tool.name, input }, bytes: bridgeBytes(answer.structuredContent) });
    }
  }
  return candidates.sort((a, b) => b.bytes - a.bytes).slice(0, count).map(({ call }) => call);
}

export interface BridgeMeasurement {
  readonly name: string;
  readonly blocks: number;
  /** `thread.report`'s answer (`rev`, `surface`, `summary`, `items`) as compact JSON. */
  readonly threadReportBytes: number;
  /** The largest single widget card's renderer read in the same Bot, for comparison. */
  readonly largestCardBytes: number;
}

function measure(name: string, title: string, calls: readonly FixtureCall[], layout: 'report' | 'dashboard'): BridgeMeasurement {
  const bot = new ProbeBot();
  const ids = calls.map(call => bot.render(call));
  const composed = bot.compose(withKinds(bot, reportSpec(title, ids, { layout, narrative: NARRATIVE })));
  if (!composed.ok) throw new Error(`${name}: ${JSON.stringify(composed.failure)}`);
  const report = bot.reports.get(composed.value.id)!;
  const cards = [...bot.widgets.values()].map(({ record: card }) => {
    const restored = HostSurfaceItem.restore(FINANCE_GENUI_RUNTIME.itemConfig(card.itemId, 'card', () => ({ ok: false, reason: 'unresolved' })), card);
    if (!restored.ok) throw new Error(`Card ${card.itemId} does not restore`);
    return bridgeBytes(restored.item.readForRenderer(FINANCE_GENUI_RUNTIME.rendererCatalogIds));
  });
  return { name, blocks: calls.length, threadReportBytes: bridgeBytes(threadReportRead(report)), largestCardBytes: Math.max(...cards) };
}

/** The full-snapshot bridge bytes of the largest scenario surface and of a report at the block cap. */
export function measureBridgeBytes(): BridgeMeasurement[] {
  return [
    measure('dashboard-extension Turn 2', 'Pearl River Logistics dashboard', SCENARIO_DASHBOARD, 'dashboard'),
    measure(`cap: ${REPORT_LIMITS.maxSources} largest fixture blocks`, 'Fixture block cap', largestFixtureCalls(REPORT_LIMITS.maxSources), 'dashboard'),
  ];
}

/** The desktop values S3 posts: Host-bound components per report and new bindings per Turn. */
export const DESKTOP_VALUES = {
  maxHostBoundBlocksPerReport: REPORT_LIMITS.maxSources,
  newBindingsPerTurn: WIDGET_LIMITS.widgetsPerTurn,
  reportPatchesPerTurn: WIDGET_LIMITS.reportPatchesPerTurn,
  maxPayloadBytes: REPORT_LIMITS.maxPayloadBytes,
} as const;

// The deterministic cases

export interface CaseResult {
  readonly id: string;
  readonly pass: boolean;
  readonly detail: Readonly<Record<string, unknown>>;
}

/** A number one cited block pins, written as the comparator reads it. */
function pinnedFigure(record: HostItemRecord, bindingName: string): string {
  const evidence = record.bindings[bindingName]?.evidence.find(({ value }) => Number.isFinite(value) && Math.abs(value) >= 1);
  if (evidence === undefined) throw new Error(`Binding ${bindingName} pins no usable evidence`);
  return evidence.unit === 'percent' ? `${evidence.value}%` : String(evidence.value);
}

/** Runs every deterministic case on one fresh probe Bot: compose (cited narrative), patch with a new binding, stale rev, hidden number. */
export function runDeterministicCases(): CaseResult[] {
  const results: CaseResult[] = [];
  const bot = new ProbeBot();
  const first = [bot.render(SCENARIO_DASHBOARD[0]!), bot.render(SCENARIO_DASHBOARD[1]!)];

  // Cited narrative over a ready block: compose without the narrative to read the pinned figure, then cite it.
  const draft = new ProbeBot();
  const draftIds = [draft.render(SCENARIO_DASHBOARD[0]!), draft.render(SCENARIO_DASHBOARD[1]!)];
  const drafted = draft.compose(withKinds(draft, reportSpec('PRLR.FIX', draftIds)));
  if (!drafted.ok) throw new Error(`draft: ${JSON.stringify(drafted.failure)}`);
  const figure = pinnedFigure(draft.reports.get(drafted.value.id)!.record, 's_1');
  const cited = bot.compose(withKinds(bot, reportSpec('PRLR.FIX', first, { narrative: `The summary block shows ${figure} for the latest year.`, cite: ['s_1'] })));
  const composedRecord = cited.ok ? bot.reports.get(cited.value.id)!.record : undefined;
  results.push({
    id: 'cited-narrative', pass: cited.ok && composedRecord!.bindings.s_1?.status === 'ready' && (composedRecord!.bindings.s_1?.evidence.length ?? 0) > 0,
    detail: cited.ok ? { figure, status: composedRecord!.bindings.s_1?.status, evidence: composedRecord!.bindings.s_1?.evidence.length } : { figure, refusal: cited.failure },
  });
  if (!cited.ok) return results;
  const key = cited.value.id;

  // Edit by baseRev that adds a binding: a new Turn renders one widget and a patch adds its source.
  bot.nextTurn();
  const added = bot.render(SCENARIO_DASHBOARD[2]!);
  const before = bot.reports.get(key)!;
  const patched = bot.patch({
    reportId: key, baseRev: before.record.rev,
    ops: [
      { op: 'add_source', source: { sourceId: 's_3', kind: 'price_chart', binding: { widgetId: added } } },
      { op: 'add_element', parentId: 'main', element: { id: 'd_3', type: 'data_block', props: { sourceId: 's_3', emphasis: 'compact' } } },
    ],
  });
  const afterPatch = bot.reports.get(key)!;
  const read = threadReportRead(afterPatch);
  const boundIds = read.surface.kind === 'surface'
    ? read.surface.createSurface.createSurface.components.filter(component => (component.snapshot as { '@path'?: string } | undefined)?.['@path'] === '/bindings/s_3').map(({ id }) => id)
    : [];
  results.push({
    id: 'patch-adds-binding',
    pass: patched.ok && afterPatch.record.rev === before.record.rev + 1 && afterPatch.record.bindings.s_3?.status === 'ready' && boundIds.length === 1,
    detail: patched.ok ? { rev: afterPatch.record.rev, status: afterPatch.record.bindings.s_3?.status, boundComponents: boundIds } : { refusal: patched.failure },
  });

  // Stale baseRev: refused with the current rev, report unchanged.
  const current = bot.reports.get(key)!;
  const snapshot = JSON.stringify(current);
  const stale = bot.patch({ reportId: key, baseRev: current.record.rev - 1, ops: [{ op: 'update_element', elementId: 'root', props: { title: 'PRLR.FIX dashboard' } }] });
  results.push({
    id: 'stale-base-rev',
    pass: !stale.ok && stale.failure.error === 'REPORT_REV_CONFLICT' && (stale.failure as { currentRev?: number }).currentRev === current.record.rev
      && JSON.stringify(bot.reports.get(key)) === snapshot,
    detail: stale.ok ? { unexpected: 'accepted' } : { error: stale.failure.error, currentRev: (stale.failure as { currentRev?: number }).currentRev, unchanged: JSON.stringify(bot.reports.get(key)) === snapshot },
  });

  // Filter-hidden text with an unsupported number: a filter bar whose default hides the narrative; still refused.
  const hidden = bot.patch({
    reportId: key, baseRev: current.record.rev,
    ops: [
      {
        op: 'add_element', parentId: 'root', index: 0,
        element: {
          id: 'filters', type: 'filter_bar',
          props: { filters: [{ id: 'view', label: 'View', options: [{ value: 'all', label: 'All' }, { value: 'notes', label: 'Notes' }], defaultValue: 'all' }] },
        },
      },
      {
        op: 'add_element', parentId: 'root',
        element: {
          id: 'hidden_note', type: 'narrative', visibleWhen: { filter: 'view', in: ['notes'] },
          props: { markdown: 'In the notes view the summary block shows 987.65% growth.', citations: ['s_1'] },
        },
      },
    ],
  });
  results.push({
    id: 'filter-hidden-unsupported-number',
    pass: !hidden.ok && hidden.failure.error === 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER' && JSON.stringify(bot.reports.get(key)) === snapshot,
    detail: hidden.ok ? { unexpected: 'accepted' } : { error: hidden.failure.error, rule: hidden.failure.reason, issue: hidden.failure.issues[0] },
  });
  return results;
}
