import { HostSurfaceItem, type HostItemRecord, type RerunResult } from '@aimpact-inc/gen-ui-host';
import { botId } from '@byok-sdk/bot-collaboration/next';
import { translateReportSpec } from '../../reports/layout/report-layout-surface.ts';
import {
  REPORT_LIMITS,
  REPORT_SPEC_RULES,
  type ReportLayoutError,
  type ReportLayoutSpec,
  type ReportPatchOp,
  applyReportSpecPatch,
} from '../../reports/layout/report-layout.ts';
import {
  FILTERED_SPEC,
  INVALID_CASES,
  INVALID_PATCH_CASES,
  PATCH_SCENARIO,
  PURE_NARRATIVE_SPEC,
  VALID_SPEC,
} from '../../reports/layout/testing.ts';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DATA_CATALOG_ID, type DataTableSnapshot } from '../../widgets/data-table.ts';
import { ADDED, GOLDEN, LIVE_UPDATES } from '../../widgets/fixtures.ts';
import { WIDGET_LIMITS } from '../../widgets/limits.ts';
import { DATA_TABLE_WIDGET_COMPONENT, type ModelArgs } from '../../widgets/spec.ts';
import type { ReportToolOutcome } from '../../widgets/types.ts';
import { validateSnapshot } from '../../widgets/validate.ts';
import { reportMarkdown } from '../../widgets/report-markdown.ts';
import { DEFAULT_GENUI_RUNTIME, TASK_OBSERVATION_SOURCE } from '../genui/config.ts';
import {
  createFinanceGenUiConfig, FINANCE_CATALOG_ID, FINANCE_GENUI_RUNTIME, FINANCE_WIDGET_ASSEMBLY,
  financeReportExtensions, type FinanceModelArgs,
} from '../genui/finance-assembly.ts';
import { reportView } from '../genui/project.ts';
import { testCaller } from '../../test/report-store.test-support.ts';
import { type Caller, mainThread } from '../bots/contract.ts';
import { HostStore, StoreFormatError } from '../store/store.ts';
import { admitWidget, WidgetService, writeRenderedWidget } from '../widgets/service.ts';
import { defaultReportExtensions, hostStoreOutlet } from './defaults.ts';
import { SOURCE_REF_RULES, type ReportExtensions, type ResolvedReportSource, type SourceRefRule } from './extensions.ts';
import { composeReport, fieldPointer, genUiRuntimeOf, patchReport, readReport, ReportService, SHARE_HTML_MAX_BYTES } from './service.ts';
import { boundSourceOf, withUpgradeMounts } from './upgrade.ts';

const WRITER = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi' };
const CRITIC = { ...WRITER, id: 'critic', name: 'Critic' };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openStore(now?: () => number): Promise<{ store: HostStore; file: string; close: () => void }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'byok-report-'));
  const file = path.join(root, 'store.sqlite');
  const store = HostStore.open(file, now);
  let open = true;
  const close = () => { if (open) store.close(); open = false; };
  cleanups.push(() => rm(root, { recursive: true, force: true }), close);
  store.saveBot(WRITER);
  store.saveBot(CRITIC);
  return { store, file, close };
}

const turn = (id: string, bot = WRITER.id, rest?: Parameters<typeof testCaller>[2]): Caller => testCaller(bot, id, rest);
/** The owner cleared the thread after everything that a test has written. */
const cleared = () => ({ clearedAt: Date.now() + 60_000 });

const failureOf = <T>(outcome: ReportToolOutcome<T>) => {
  if (outcome.ok) throw new Error(`Expected a refusal, got ${JSON.stringify(outcome.value)}`);
  return outcome.failure;
};

/** The Host's refusal for an L1 structural error (ADR-056 D3, ADR-053 D6 body). */
function hostFailure(error: ReportLayoutError) {
  if (error.rule === 'schema') {
    const issues = error.issues.map(({ pointer, problem, expected }) => ({
      pointer, keyword: problem, message: expected === undefined ? expect.any(String) : expect.stringContaining(`; expected ${expected}`),
    }));
    return { error: error.code, reason: 'schema', issues, truncated: false };
  }
  return { error: error.code, reason: error.rule, issues: [{ pointer: fieldPointer(error.field), keyword: error.rule, message: expect.any(String) }], truncated: false };
}

// ---------------------------------------------------------------------------------------------------------------------
// A test registry over L1's golden fixtures: each opaque binding draws a fin-ui block admitted from a widget fixture,
// with snapshots that show the golden narrative's numbers.

const fixture = (name: string) => [...GOLDEN, ...ADDED].find(candidate => candidate.name === name)!;
const ofComponent = (component: string) => [...GOLDEN, ...ADDED].find(candidate => candidate.args.component === component && !('replaces' in candidate.args))!;

/** What a data block does not take from a widget's component: its identity and its binding. */
const WIDGET_OWN = new Set(['id', 'component', '@catalogId', 'snapshot']);

/** The fin-ui component, display props and snapshot that a finance widget of `args` draws. */
function drawn(args: FinanceModelArgs, payload: unknown): Omit<ResolvedReportSource, 'source'> {
  const selected = validateSnapshot(args, payload, [FINANCE_WIDGET_ASSEMBLY]);
  if (!selected.ok) throw new Error(`The fixture snapshot is refused: ${JSON.stringify(selected.failure)}`);
  const admitted = admitWidget(args, selected.value, { runtime: FINANCE_GENUI_RUNTIME, widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY] })('w1', undefined);
  if (!admitted.ok) throw new Error(`The fixture is refused: ${JSON.stringify(admitted.failure)}`);
  const { record } = admitted.value;
  const [componentId, bound] = Object.entries(record.hostBoundByComponentId)[0]!;
  const component = record.components.find(candidate => candidate.id === componentId)!;
  return {
    catalogId: FINANCE_CATALOG_ID,
    component: component.component,
    props: Object.fromEntries(Object.entries(component).filter(([key]) => !WIDGET_OWN.has(key))),
    snapshot: record.bindings[bound.bindingName]!.snapshotRoot,
    request: null,
  };
}

const SUBJECT = { code: '00700', name: '腾讯控股' };
const SNAPSHOT_REF = { server: 'findata', tool: 'get', input: {} };
const holders = (count: number, name = (index: number) => `Holder ${index}`) => ({
  asOf: '2026-11-28', subject: SUBJECT, totalHolders: count,
  holders: Array.from({ length: count }, (_, index) => ({ name: name(index), heldPercent: 10 + index, heldShares: 100 + index })),
});
const shareholding = (count: number) => drawn({ component: 'shareholding', props: {}, snapshotRef: SNAPSHOT_REF } as FinanceModelArgs, holders(count));
/** The widest shareholding fin-ui takes: 50 holders, each name 120 control characters, which JSON writes in six bytes each. */
const WIDE_HOLDERS = holders(50, index => `${index}`.padEnd(120, '\u0001'));

/** Revenue of 6,603亿 for FY2025 (statement), and revenue growth of 12.3% and a gross margin of 45.7% (comparison). */
const GOLDEN_SOURCES: Readonly<Record<string, Omit<ResolvedReportSource, 'source'>>> = (() => {
  const statement = fixture('w02'), compare = fixture('w01'), price = fixture('w05');
  const lines = structuredClone((statement.payload as { statement: { periods: { metrics: Record<string, number> }[] } }).statement);
  lines.periods[0]!.metrics.revenue = 6603;
  return {
    'host binding for revenue': drawn(statement.args as FinanceModelArgs, { statement: { ...lines, subject: SUBJECT, currency: 'CNY', unit: 'hundred_million' } }),
    'host binding for margin': drawn({ ...compare.args, props: { metrics: ['revenue_growth', 'gross_margin'] } } as FinanceModelArgs, { compare: {
      asOf: '2026-03-27', subject: SUBJECT, currency: 'CNY', unit: 'hundred_million', reportKind: 'income_statement',
      current: { periodEnd: '2025-12-31', periodType: 'FY' }, previous: { periodEnd: '2024-12-31', periodType: 'FY' },
      metrics: [{ id: 'revenue_growth', label: '营业额按年增长', kind: 'percent' }, { id: 'gross_margin', label: '毛利率', kind: 'percent' }],
      values: { revenue_growth: { current: 12.3, previous: 10.1 }, gross_margin: { current: 45.7, previous: 43.2 } },
    } }),
    'price history': drawn(price.args as FinanceModelArgs, price.payload),
  };
})();

const opaqueOf = (binding: unknown) => typeof binding === 'object' && binding !== null ? (binding as { opaque?: unknown }).opaque : undefined;

interface GoldenOptions {
  /** Sources by opaque binding, over the golden ones. */
  readonly sources?: Readonly<Record<string, Omit<ResolvedReportSource, 'source'>>>;
  readonly rerun?: ReportExtensions['registry']['rerun'];
}

function goldenExtensions(store: HostStore, options: GoldenOptions = {}): ReportExtensions {
  const sources = { ...GOLDEN_SOURCES, ...options.sources };
  return {
    registry: {
      kindClass: kind => ['statement_chart', 'metric_compare', 'price_chart'].includes(kind) ? 'host_bound' : kind === 'progress' ? 'model_filled' : undefined,
      sourceOf: source => source.sourceId,
      resolve: source => {
        const opaque = opaqueOf(source.binding);
        const draw = typeof opaque === 'string' && Object.hasOwn(sources, opaque) ? sources[opaque] : undefined;
        return draw ? { ok: true, value: { source: source.sourceId, ...draw } } : { ok: false, rule: 'source_ref_not_found' };
      },
      rerun: options.rerun ?? (async () => ({ kind: 'unavailable' })),
    },
    outlet: hostStoreOutlet(store),
    genui: createFinanceGenUiConfig(),
    widgetAssembly: FINANCE_WIDGET_ASSEMBLY,
  };
}

/**
 * The surface components that the spec translates to, with each source drawn as the test registry draws it: the
 * stored spec is the one authority of a report's layout, and its record is a deterministic projection of it.
 */
function componentsOf(spec: ReportLayoutSpec, sources: GoldenOptions['sources'] = {}) {
  const draws = { ...GOLDEN_SOURCES, ...sources };
  const translated = translateReportSpec(spec, source => {
    const draw = draws[opaqueOf(source.binding) as string]!;
    return { ok: true, catalogId: draw.catalogId, component: draw.component, props: draw.props };
  });
  if (!translated.ok) throw new Error(`The translator refused source ${translated.index}`);
  return translated.value.components;
}

describe('compose_report over the L1 golden fixtures', () => {
  it.each(INVALID_CASES)('refuses $name with the ADR-053 D6 body and writes nothing', async testCase => {
    const { store } = await openStore();
    const outcome = composeReport(testCase.build(VALID_SPEC), turn('t1'), goldenExtensions(store));
    expect(outcome).toEqual({ ok: false, failure: hostFailure(testCase.expected) });
    expect(store.reports(WRITER.id)).toEqual([]);
  });

  it('tells the model what each L1 spec rule asks for, one message per rule', async () => {
    const { store } = await openStore();
    const messages = new Map<string, string>();
    for (const testCase of INVALID_CASES) {
      if (testCase.expected.rule === 'schema') continue;
      const [issue] = failureOf(composeReport(testCase.build(VALID_SPEC), turn('t1'), goldenExtensions(store))).issues;
      messages.set(testCase.expected.rule, issue!.message);
    }
    expect([...messages.keys()].sort()).toEqual(REPORT_SPEC_RULES.filter(rule => rule !== 'schema' && rule !== 'forbidden_term').sort());
    expect(new Set(messages.values()).size).toBe(messages.size);
    expect(messages.get('root_not_report_root')).toBe('root must be the id of the one report_root element');
    expect(messages.get('depth')).toBe('The report may nest at most 4 levels, counting the report_root');
    for (const message of messages.values()) expect(message).not.toMatch(/breaks the/);
  });

  it('lists every field that the schema refuses, with what is wrong and what the schema takes', async () => {
    const { store } = await openStore();
    const spec = structuredClone(VALID_SPEC) as unknown as { elements: { props: Record<string, unknown>; [key: string]: unknown }[] };
    spec.elements[5]!.citations = spec.elements[5]!.props.citations;
    spec.elements[5]!.props.markdown = 42;
    spec.elements[0]!.props.title = 7;
    expect(failureOf(composeReport(spec, turn('t1'), goldenExtensions(store)))).toEqual({
      error: 'REPORT_SPEC_INVALID', reason: 'schema', truncated: false, issues: [
        { pointer: '/elements/0/props/title', keyword: 'type', message: 'This field has the wrong type; expected string' },
        { pointer: '/elements/5/props/markdown', keyword: 'type', message: 'This field has the wrong type; expected string' },
        { pointer: '/elements/5/citations', keyword: 'unknown', message: 'This object has no such field in the schema' },
      ],
    });
  });

  it('caps the schema issues at the tool failure limit and marks the rest truncated', async () => {
    const { store } = await openStore();
    const spec = structuredClone(VALID_SPEC) as unknown as { elements: { props: Record<string, unknown> }[] };
    for (let i = 0; i <= WIDGET_LIMITS.issues; i += 1) spec.elements[1]!.props[`extra_${i}`] = i;
    const failure = failureOf(composeReport(spec, turn('t1'), goldenExtensions(store)));
    expect(failure).toMatchObject({ error: 'REPORT_SPEC_INVALID', reason: 'schema', truncated: true });
    expect(failure.issues).toHaveLength(WIDGET_LIMITS.issues);
  });

  it('covers every L1 structural rule and every Host source rule with its own case', () => {
    const l1 = new Set<string>(INVALID_CASES.map(({ expected }) => expected.rule));
    // `forbidden_term` is the app's text check in gen-ui's config ("the Host's text and number checks" below).
    expect(REPORT_SPEC_RULES.filter(rule => !l1.has(rule))).toEqual(['forbidden_term']);
    // The source rules (incl. source_unknown_column) are covered in the registry & DataTable suites below.
    expect(SOURCE_REF_RULES).toHaveLength(9);
  });

  it('admits every golden spec and patch edit under the report item config', async () => {
    const { store } = await openStore();
    const extensions = goldenExtensions(store);
    let next = 0;
    const composed = (spec: unknown) => {
      const caller = turn(`t${++next}`);
      const outcome = composeReport(spec, caller, extensions);
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.failure));
      return { id: outcome.value.id, caller };
    };
    for (const spec of [VALID_SPEC, FILTERED_SPEC, PURE_NARRATIVE_SPEC]) {
      const { id } = composed(spec);
      expect(store.report(WRITER.id, id)).toMatchObject({ spec, record: { itemId: id, presentation: 'report', rev: 1 } });
    }
    for (const [name, ops] of Object.entries(PATCH_SCENARIO)) {
      // Removing the margin source takes its number out of the reading first.
      const edit = name === 'removeMargin' ? [...PATCH_SCENARIO.reviseReading, ...ops] : ops;
      const { id, caller } = composed(VALID_SPEC);
      expect([name, patchReport({ reportId: id, baseRev: 1, ops: edit }, caller, extensions)]).toEqual([name, { ok: true, value: { id, rev: 2 } }]);
    }
  });

  it('stores the spec as the one authority: its record draws exactly what the spec translates to, composed and patched', async () => {
    const { store } = await openStore();
    const extensions = goldenExtensions(store);
    expect(composeReport(VALID_SPEC, turn('t1'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
    const composed = store.report(WRITER.id, 'r1')!;
    expect(composed.spec).toEqual(VALID_SPEC);
    expect(composed.record.components).toEqual(componentsOf(composed.spec));
    expect(Object.keys(composed.record.bindings).sort()).toEqual(['s_margin', 's_revenue']);
    expect(patchReport({ reportId: 'r1', baseRev: 1, ops: [...PATCH_SCENARIO.addSource, ...PATCH_SCENARIO.title] }, turn('t2'), extensions))
      .toEqual({ ok: true, value: { id: 'r1', rev: 2 } });
    const patched = store.report(WRITER.id, 'r1')!;
    const applied = applyReportSpecPatch(VALID_SPEC, [...PATCH_SCENARIO.addSource, ...PATCH_SCENARIO.title]);
    if (!applied.ok) throw new Error(JSON.stringify(applied.error));
    expect(patched.spec).toEqual(applied.value);
    expect(patched.record.components).toEqual(componentsOf(patched.spec));
    // The sources the report held keep their pinned bindings; only the new one resolves.
    expect(patched.record.bindings.s_revenue).toEqual(composed.record.bindings.s_revenue);
    expect(patched.record.bindings.s_margin).toEqual(composed.record.bindings.s_margin);
    expect(patched.record.bindings.s_price?.snapshotRoot).toEqual(GOLDEN_SOURCES['price history']!.snapshot);
  });

  it.each([
    ['the report title', 'root', 'title', '/elements/0/props/title', 'Tencent 77'],
    ['the subtitle', 'root', 'subtitle', '/elements/0/props/subtitle', 'Covers 77 days'],
    ['a section description', 'profit', 'description', '/elements/1/props/description', 'Covers 77 days'],
    ['a narrative', 'reading', 'markdown', '/elements/5/props/markdown', 'Revenue 77.'],
  ] as const)('refuses a figure that no source shows in %s at that field, and says what to do instead', async (_name, elementId, field, pointer, text) => {
    const { store } = await openStore();
    const spec = applyReportSpecPatch(VALID_SPEC, [{ op: 'update_element', elementId, props: { [field]: text } }]);
    if (!spec.ok) throw new Error(JSON.stringify(spec.error));
    const [issue, ...rest] = failureOf(composeReport(spec.value, turn('t1'), goldenExtensions(store))).issues;
    expect(rest).toEqual([]);
    expect(issue).toMatchObject({ pointer, keyword: 'unsupported_number', message: expect.stringContaining('"77"') });
    expect(issue!.message).toContain('Cite the source that shows it in a narrative or callout; elsewhere move the figure into a bound table or data block, or drop it');
  });

  it('refuses a report with sources but no ready source as REPORT_NO_READY_BLOCK and spends no id', async () => {
    const { store } = await openStore();
    const empty = { 'host binding for revenue': shareholding(0), 'host binding for margin': shareholding(0) };
    // Without the reading: a narrative may cite only a source with data.
    const spec = applyReportSpecPatch(VALID_SPEC, [{ op: 'remove_element', elementId: 'reading' }]);
    if (!spec.ok) throw new Error(JSON.stringify(spec.error));
    expect(failureOf(composeReport(spec.value, turn('t1'), goldenExtensions(store, { sources: empty })))).toMatchObject({ error: 'REPORT_NO_READY_BLOCK' });
    expect(store.reports(WRITER.id)).toEqual([]);
    expect(composeReport(VALID_SPEC, turn('t1'), goldenExtensions(store))).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
  });

  it('answers WIDGET_TASK_INACTIVE before anything else when the turn of the task has ended', async () => {
    const { store } = await openStore();
    const extensions = goldenExtensions(store);
    const unexpected = () => { throw new Error('Only a report tool is called'); };
    const tools = new WidgetService({
      callers: { running: unexpected, verify: async () => ({ taskId: 'task', agent: { agentId: WRITER.id, profileRevision: '1' }, caller: null }) },
      daemon: { readTaskMcpObservations: unexpected, waitForTaskMcpObservations: unexpected },
      store, changed: unexpected,
      composeReport: (args, caller) => composeReport(args, caller, extensions),
      patchReport: (args, caller) => patchReport(args, caller, extensions),
      readReport: (args, caller) => readReport(args, caller, store, extensions),
    });
    for (const call of [tools.compose, tools.patch, tools.read]) {
      for (const args of [{ not: 'a spec' }, VALID_SPEC]) {
        const response = await call(new Request('http://127.0.0.1:1/', { method: 'POST', body: JSON.stringify({ assertion: 'checked', arguments: args }) }));
        expect(await response.json()).toMatchObject({ ok: false, failure: { error: 'WIDGET_TASK_INACTIVE' } });
      }
    }
    expect(store.reports(WRITER.id)).toEqual([]);
  });

  it('allows one report per Turn: REPORT_TURN_LIMIT', async () => {
    const { store } = await openStore();
    const extensions = goldenExtensions(store);
    expect(WIDGET_LIMITS.reportsPerTurn).toBe(1);
    expect(composeReport(VALID_SPEC, turn('t1'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
    expect(composeReport(VALID_SPEC, turn('t1'), extensions)).toEqual({ ok: false, failure: {
      error: 'REPORT_TURN_LIMIT', reason: 'reports-per-turn', issues: [{ pointer: '', keyword: 'reports-per-turn', message: expect.any(String) }], truncated: false,
    } });
    expect(composeReport(VALID_SPEC, turn('t2'), extensions)).toEqual({ ok: true, value: { id: 'r2', rev: 1 } });
    expect(store.reports(WRITER.id).map(({ id, turnId }) => [id, turnId])).toEqual([['r1', 't1'], ['r2', 't2']]);
  });

  it('keeps a model-filled kind out of the sources, before any number is judged', async () => {
    const { store } = await openStore();
    const spec = structuredClone(VALID_SPEC);
    spec.sources[1] = { ...spec.sources[1]!, kind: 'progress' };
    expect(failureOf(composeReport(spec, turn('t1'), goldenExtensions(store)))).toMatchObject({
      error: 'REPORT_SPEC_INVALID', reason: 'source_ref_model_filled', issues: [{ pointer: '/sources/1/kind' }],
    });
  });

  it('refuses a report over the payload limit as REPORT_PAYLOAD_LIMIT and spends no id', async () => {
    const { store } = await openStore();
    const wide = drawn({ component: 'shareholding', props: {}, snapshotRef: SNAPSHOT_REF } as FinanceModelArgs, WIDE_HOLDERS);
    const spec = applyReportSpecPatch(VALID_SPEC, PATCH_SCENARIO.addSource);
    if (!spec.ok) throw new Error(JSON.stringify(spec.error));
    const added = spec.value as ReportLayoutSpec;
    const narrow = { ...added, elements: added.elements.map(element => element.id === 'reading'
      ? { ...element, props: { markdown: '腾讯控股（00700）营业额约 6,603亿。', citations: ['s_revenue'] } } : element) } as ReportLayoutSpec;
    expect(failureOf(composeReport(narrow, turn('t1'), goldenExtensions(store, { sources: { 'host binding for margin': wide, 'price history': wide } })))).toEqual({
      error: 'REPORT_PAYLOAD_LIMIT', reason: 'payload_limit', issues: [{ pointer: '', keyword: 'payload_limit', message: 'The report is over the payload limit' }], truncated: false,
    });
    expect(store.reports(WRITER.id)).toEqual([]);
    expect(composeReport(narrow, turn('t1'), goldenExtensions(store, { sources: { 'host binding for margin': wide } }))).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
  });
});

// ---------------------------------------------------------------------------------------------------------------------

/** The golden spec whose reading cites only the revenue source, so the margin source may have no data. */
const READING_REVENUE = { ...structuredClone(VALID_SPEC), elements: VALID_SPEC.elements.map(element => element.id === 'reading'
  ? { ...element, props: { markdown: '腾讯控股（00700）营业额约 6,603亿。', citations: ['s_revenue'] } } : element) } as ReportLayoutSpec;

describe('single-block retry', () => {
  const ready = (count = 1): RerunResult => ({ kind: 'snapshot', snapshotRoot: holders(count), sourceId: TASK_OBSERVATION_SOURCE });
  /** A report whose margin block is a shareholding with no holders: `empty`, so the user may retry it. */
  async function composed(rerun: ReportExtensions['registry']['rerun'] = async () => ready(), spec = READING_REVENUE, more: GoldenOptions['sources'] = {}) {
    const { store, file } = await openStore();
    const extensions = goldenExtensions(store, { sources: { 'host binding for margin': shareholding(0), ...more }, rerun });
    expect(composeReport(spec, turn('t1'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
    const changed = vi.fn();
    const service = new ReportService({ store, extensions, changed });
    const retry = (componentId: string) => service.retryBlock({ botId: WRITER.id, itemKey: 'r1', componentId });
    const stored = () => store.report(WRITER.id, 'r1')!;
    return { store, file, extensions, service, retry, stored, changed };
  }

  it('retries only the block with no data, with no model call: the layout and the ready block stay byte-identical', async () => {
    const rerun = vi.fn(async () => ready());
    const { retry, stored, changed, store, service } = await composed(rerun);
    const before = stored();
    expect(before.record.statusByComponentId).toEqual({ revenue: 'ready', margin: 'empty' });

    expect(await retry('margin')).toEqual({ rev: 2 });
    expect(rerun).toHaveBeenCalledOnce();
    expect(rerun.mock.calls[0]).toEqual([
      expect.objectContaining({ componentId: 'margin', bindingName: 's_margin', component: 'Shareholding' }), 'a2', { botId: WRITER.id, turnId: 't1' },
    ]);
    expect(changed).toHaveBeenCalledOnce();
    const after = stored();
    expect(after.record.rev).toBe(2);
    expect(JSON.stringify(after.spec)).toBe(JSON.stringify(before.spec));
    expect(JSON.stringify(after.record.components)).toBe(JSON.stringify(before.record.components));
    expect(JSON.stringify(after.record.bindings.s_revenue)).toBe(JSON.stringify(before.record.bindings.s_revenue));
    expect(after.record.bindings.s_margin).toMatchObject({ status: 'ready', snapshotRoot: holders(1) });
    expect(after.record.bindings.s_margin!.attempts.map(({ attemptId, status }) => [attemptId, status])).toEqual([['a1', 'empty'], ['a2', 'ready']]);
    expect(service.read({ botId: WRITER.id, itemKey: 'r1' })).toMatchObject({ rev: 2, surface: { kind: 'surface' } });
    // A retry is no widget of the Turn: the widget table and its quota are untouched.
    expect(store.widgets(WRITER.id)).toEqual([]);
  });

  it.each<[string, RerunResult, string | null]>([
    ['an unavailable binding', { kind: 'unavailable' }, 'invalid_params:This block cannot be fetched again'],
    ['data the block does not take', { kind: 'snapshot', snapshotRoot: { holders: 'none' }, sourceId: TASK_OBSERVATION_SOURCE }, 'method_failed:The block\'s new data is not valid'],
    ['data from an untrusted source', { kind: 'snapshot', snapshotRoot: holders(1), sourceId: 'elsewhere' }, 'method_failed:The block\'s data source is not trusted'],
  ])('refuses a retry with %s and keeps the report', async (_name, result, refusal) => {
    const { retry, stored, changed } = await composed(async () => result);
    const before = stored();
    const error = await retry('margin').then(() => null, (caught: { code: string; message: string }) => `${caught.code}:${caught.message}`);
    expect(error).toBe(refusal);
    expect(stored()).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
  });

  it('answers a ready block with its current rev, and an unknown or non-block component as invalid_params, without a rerun', async () => {
    const rerun = vi.fn(async () => ready());
    const { retry, stored } = await composed(rerun);
    const before = stored();
    expect(await retry('revenue')).toEqual({ rev: 1 });
    for (const componentId of ['ghost', 'blocks']) {
      await expect(retry(componentId)).rejects.toMatchObject({ name: 'BridgeError', code: 'invalid_params', message: 'The report has no such block' });
    }
    expect(rerun).not.toHaveBeenCalled();
    expect(stored()).toEqual(before);
  });

  it('records a failed rerun as an attempt and stops at the attempt limit before it reruns again', async () => {
    const rerun = vi.fn(async (): Promise<RerunResult> => ({ kind: 'failed', failureCode: 'WIDGET_SOURCE_NOT_FOUND' }));
    const { retry, stored } = await composed(rerun);
    for (let rev = 2; rev <= REPORT_LIMITS.maxAttemptsPerBlock; rev++) expect(await retry('margin')).toEqual({ rev });
    expect(stored().record.bindings.s_margin!.attempts.map(({ attemptId, status }) => [attemptId, status]))
      .toEqual([['a1', 'empty'], ['a2', 'failed'], ['a3', 'failed'], ['a4', 'failed']]);
    expect(rerun).toHaveBeenCalledTimes(REPORT_LIMITS.maxAttemptsPerBlock - 1);
    await expect(retry('margin')).rejects.toMatchObject({ name: 'BridgeError', code: 'method_failed', message: 'This block has no retries left' });
    expect(rerun).toHaveBeenCalledTimes(REPORT_LIMITS.maxAttemptsPerBlock - 1);
    expect(stored().record.rev).toBe(REPORT_LIMITS.maxAttemptsPerBlock);
  });

  it('runs one retry per block at a time and answers a repeat with the same result', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const rerun = vi.fn(async () => { await gate; return ready(); });
    const { retry, stored, changed } = await composed(rerun);
    const first = retry('margin'), second = retry('margin');
    expect(second).toBe(first);
    release();
    expect(await Promise.all([first, second])).toEqual([{ rev: 2 }, { rev: 2 }]);
    expect(rerun).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledOnce();
    // Once ready, the block answers its rev again and reruns nothing.
    expect(await retry('margin')).toEqual({ rev: 2 });
    expect(rerun).toHaveBeenCalledOnce();
    expect(stored().record.bindings.s_margin!.attempts).toHaveLength(2);
  });

  it('applies concurrent retries of different blocks one after the other', async () => {
    const spec = structuredClone(READING_REVENUE);
    spec.sources.push({ sourceId: 's_extra', kind: 'price_chart', binding: { opaque: 'extra' } });
    (spec.elements[2] as { children: string[] }).children.push('extra');
    spec.elements.push({ id: 'extra', type: 'data_block', props: { sourceId: 's_extra', emphasis: 'compact' } });
    const { service, stored } = await composed(async () => ready(), spec, { extra: shareholding(0) });
    const revs = await Promise.all(['margin', 'extra'].map(componentId => service.retryBlock({ botId: WRITER.id, itemKey: 'r1', componentId })));
    expect(revs.map(({ rev }) => rev).sort()).toEqual([2, 3]);
    expect(stored().record.statusByComponentId).toEqual({ revenue: 'ready', margin: 'ready', extra: 'ready' });
  });

  it('refuses a retry past the payload limit as method_failed and keeps the report', async () => {
    const spec = structuredClone(READING_REVENUE);
    spec.sources.push({ sourceId: 's_extra', kind: 'price_chart', binding: { opaque: 'extra' } });
    (spec.elements[2] as { children: string[] }).children.push('extra');
    spec.elements.push({ id: 'extra', type: 'data_block', props: { sourceId: 's_extra', emphasis: 'compact' } });
    const wide: RerunResult = { kind: 'snapshot', snapshotRoot: WIDE_HOLDERS, sourceId: TASK_OBSERVATION_SOURCE };
    const { retry, stored, changed } = await composed(async () => wide, spec, { extra: shareholding(0) });
    expect(await retry('margin')).toEqual({ rev: 2 });
    const before = stored();
    changed.mockClear();
    await expect(retry('extra')).rejects.toMatchObject({ name: 'BridgeError', code: 'method_failed', message: 'The report is over the payload limit' });
    expect(stored()).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
  });

  it('answers binding_unavailable from the finance widget registry, which cannot rerun a binding (O3)', async () => {
    const { store, stored } = await composed();
    const before = stored();
    const changed = vi.fn();
    const service = new ReportService({ store, extensions: financeReportExtensions(store), changed });
    await expect(service.retryBlock({ botId: WRITER.id, itemKey: 'r1', componentId: 'margin' }))
      .rejects.toMatchObject({ name: 'BridgeError', code: 'invalid_params', message: 'This block cannot be fetched again' });
    expect(stored()).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
  });

  it('refuses an unknown report, another Bot\'s report and malformed params as invalid_params', async () => {
    const { service } = await composed();
    for (const params of [
      { botId: WRITER.id, itemKey: 'r2', componentId: 'margin' }, { botId: CRITIC.id, itemKey: 'r1', componentId: 'margin' },
      { botId: WRITER.id, itemKey: 'r01', componentId: 'margin' }, { botId: WRITER.id, itemKey: 'r1' }, null,
    ]) {
      await expect(service.retryBlock(params)).rejects.toMatchObject({ name: 'BridgeError', code: 'invalid_params' });
    }
    expect(() => service.read({ botId: CRITIC.id, itemKey: 'r1' })).toThrow(expect.objectContaining({ code: 'invalid_params', message: 'Unknown report for this Bot' }));
    expect(() => service.read({ botId: WRITER.id })).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  });

  it('applies the report revision ceiling only to model patches', async () => {
    const { file, store, service } = await composed();
    const db = new DatabaseSync(file);
    try {
      const { record } = db.prepare('SELECT record FROM reports WHERE id = 1').get() as { record: string };
      db.prepare('UPDATE reports SET record = ? WHERE id = 1').run(JSON.stringify({ ...JSON.parse(record) as object, rev: WIDGET_LIMITS.revsPerReport }));
    } finally { db.close(); }
    const extensions = goldenExtensions(store);
    expect(failureOf(patchReport({ reportId: 'r1', baseRev: WIDGET_LIMITS.revsPerReport, ops: PATCH_SCENARIO.title }, turn('t2'), extensions)))
      .toMatchObject({ error: 'REPORT_TURN_LIMIT', reason: 'revs-per-report' });
    await expect(service.retryBlock({ botId: WRITER.id, itemKey: 'r1', componentId: 'margin' })).resolves.toEqual({ rev: WIDGET_LIMITS.revsPerReport + 1 });
  });

  it.each(['retain', 'remove', 'rebind'] as const)('refuses an in-flight retry when a patch moves the report (%s its block)', async change => {
    let finish!: (result: RerunResult) => void;
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const { retry, stored, extensions } = await composed(() => { started(); return new Promise<RerunResult>(resolve => { finish = resolve; }); });
    const pending = retry('margin');
    await running;
    const remove: ReportPatchOp[] = [
      { op: 'set_children', elementId: 'profit', children: ['revenue', 'reading'] },
      { op: 'remove_element', elementId: 'margin' },
      { op: 'remove_element', elementId: 'blocks' },
      { op: 'remove_source', sourceId: 's_margin' },
    ];
    const t2 = turn('t2');
    expect(patchReport({ reportId: 'r1', baseRev: 1, ops: change === 'retain' ? PATCH_SCENARIO.title : remove }, t2, extensions).ok).toBe(true);
    if (change === 'rebind') {
      expect(patchReport({ reportId: 'r1', baseRev: 2, ops: [
        { op: 'add_source', source: { ...VALID_SPEC.sources[1]!, sourceId: 's_margin_2', binding: { opaque: 'host binding for margin' } } },
        { op: 'add_element', parentId: 'profit', element: { id: 'margin_2', type: 'data_block', props: { sourceId: 's_margin_2', emphasis: 'compact' } } },
      ] }, t2, extensions).ok).toBe(true);
    }
    const before = stored();
    finish(ready());
    // The rerun began on a rev that a patch has replaced; the user retries again on the report as it is now.
    await expect(pending).rejects.toMatchObject({ name: 'BridgeError', code: 'method_failed', message: 'The report changed while the block was fetched again' });
    expect(stored()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The public app's finance registry: finance widgets of the same Turn.

function render(store: HostStore, caller: Caller, args: ModelArgs, payload?: unknown): `w${number}` {
  const outcome = writeRenderedWidget(store, caller, args, payload, {
    runtime: FINANCE_GENUI_RUNTIME,
    widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY],
  });
  if (!outcome.ok) throw new Error(`The fixture did not render: ${JSON.stringify(outcome.failure)}`);
  return outcome.value.id;
}
const renderFixture = (store: HostStore, caller: Caller, name: string) => render(store, caller, fixture(name).args, fixture(name).payload);

interface Cite { readonly sourceId: string; readonly kind: string; readonly binding: unknown }
const cite = (sourceId: string, kind: string, widgetId: string): Cite => ({ sourceId, kind, binding: { widgetId } });

/** A report of `sources`, four to a section, and one narrative citing all of them. */
function reportOver(sources: readonly Cite[], markdown = 'The sources show the data.', title = 'Report'): ReportLayoutSpec {
  const sections = Array.from({ length: Math.ceil(sources.length / 4) }, (_, index) => sources.slice(index * 4, index * 4 + 4));
  return {
    schemaVersion: 'dynamic_report.v2', root: 'root',
    elements: [
      { id: 'root', type: 'report_root', props: { title, layout: 'report' }, children: [...sections.map((_, index) => `s${index}`), 'reading'] },
      ...sections.map((section, index) => ({ id: `s${index}`, type: 'section', props: { heading: 'Data' }, children: section.map(source => `d_${source.sourceId}`) })),
      ...sources.map(source => ({ id: `d_${source.sourceId}`, type: 'data_block', props: { sourceId: source.sourceId, emphasis: 'compact' } })),
      { id: 'reading', type: 'narrative', props: { markdown, citations: sources.map(source => source.sourceId) } },
    ],
    sources,
  } as ReportLayoutSpec;
}

const summaryOf = (store: HostStore, caller: Caller, id: string, extensions?: ReportExtensions) => {
  const read = readReport({}, caller, store, extensions ?? financeReportExtensions(store));
  if (!read.ok || !('reports' in read.value)) throw new Error('Expected the report list');
  return read.value.reports.find(report => report.id === id);
};

describe('sharing a report (ADR-0090 D7)', () => {
  async function shared(share?: ReportExtensions['share']) {
    const { store } = await openStore();
    const extensions = goldenExtensions(store, { sources: { 'host binding for margin': shareholding(0) } });
    expect(composeReport(READING_REVENUE, turn('t1'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
    const service = new ReportService({ store, extensions: share === undefined ? extensions : { ...extensions, share }, changed: vi.fn() });
    return { service, request: { botId: WRITER.id, itemKey: 'r1', rev: 1, target: 'link', title: 'Tencent', html: '<!DOCTYPE html><p>页</p>' } };
  }

  it('offers nothing and refuses every share without a fork extension', async () => {
    const { service, request } = await shared();
    expect(service.shareOffer()).toEqual({ destination: null, targets: [] });
    await expect(service.share(request)).rejects.toMatchObject({ name: 'BridgeError', code: 'invalid_params' });
  });

  it('hands the extension only the title, the rev and the page, and answers its https address', async () => {
    const share = vi.fn(async () => ({ url: 'https://share.example/r/abc' }));
    const { service, request } = await shared({ destination: 'share.example', targets: ['phone', 'link'], share });
    expect(service.shareOffer()).toEqual({ destination: 'share.example', targets: ['link', 'phone'] });
    expect(await service.share(request)).toEqual({ url: 'https://share.example/r/abc' });
    expect(share).toHaveBeenCalledWith({ target: 'link', snapshot: { title: 'Tencent', rev: 1, html: request.html } });
  });

  it('refuses a target not offered, a changed rev, an unknown report and an oversized page before sending anything', async () => {
    const share = vi.fn(async () => ({ url: 'https://share.example/r/abc' }));
    const { service, request } = await shared({ destination: 'share.example', targets: ['link'], share });
    for (const params of [
      { ...request, target: 'phone' }, { ...request, rev: 2 }, { ...request, itemKey: 'r2' }, { ...request, botId: CRITIC.id },
      { ...request, html: 'x'.repeat(SHARE_HTML_MAX_BYTES + 1) }, { ...request, html: '' }, null,
    ]) {
      await expect(service.share(params)).rejects.toMatchObject({ name: 'BridgeError', code: 'invalid_params' });
    }
    expect(share).not.toHaveBeenCalled();
  });

  it('answers the extension\'s failure and an address that is not https as method_failed', async () => {
    const failing = await shared({ destination: 'share.example', targets: ['link'], share: async () => { throw new Error('offline'); } });
    await expect(failing.service.share(failing.request)).rejects.toMatchObject({ code: 'method_failed', message: 'The report was not shared: offline' });
    const plain = await shared({ destination: 'share.example', targets: ['link'], share: async () => ({ url: 'http://share.example/r/abc' }) });
    await expect(plain.service.share(plain.request)).rejects.toMatchObject({ code: 'method_failed' });
  });

  it('offers nothing and refuses shares when destination is blank or targets contain no valid share target', async () => {
    const share = vi.fn(async () => ({ url: 'https://share.example/r/abc' }));
    const blankDest = await shared({ destination: '   ', targets: ['link'], share });
    expect(blankDest.service.shareOffer()).toEqual({ destination: null, targets: [] });
    await expect(blankDest.service.share(blankDest.request)).rejects.toMatchObject({ name: 'BridgeError', code: 'invalid_params' });

    const invalidTarget = await shared({ destination: 'share.example', targets: ['bogus' as never], share });
    expect(invalidTarget.service.shareOffer()).toEqual({ destination: null, targets: [] });
    await expect(invalidTarget.service.share({ ...invalidTarget.request, target: 'bogus' })).rejects.toMatchObject({ name: 'BridgeError', code: 'invalid_params' });
    expect(share).not.toHaveBeenCalled();
  });
});

describe('the finance widget source registry', () => {
  it('pins each cited finance widget\'s snapshot and draws its props, and lists its subjects', async () => {
    const { store } = await openStore();
    const t1 = turn('t1');
    const compare = renderFixture(store, t1, 'w01'), peers = renderFixture(store, t1, 'w08');
    expect(composeReport(reportOver([cite('s_compare', 'metric_compare', compare), cite('s_peers', 'peer_comparison', peers)]), t1, financeReportExtensions(store)))
      .toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
    const { record } = store.report(WRITER.id, 'r1')!;
    for (const [sourceId, widgetId] of [['s_compare', compare], ['s_peers', peers]] as const) {
      const widget = store.widgetSource(WRITER.id, widgetId, null)!.record;
      const [componentId, bound] = Object.entries(widget.hostBoundByComponentId)[0]!;
      const { id: _widgetComponent, snapshot: _widgetPath, ...widgetDraw } = widget.components.find(component => component.id === componentId)!;
      expect(record.bindings[sourceId]!.snapshotRoot).toEqual(widget.bindings[bound.bindingName]!.snapshotRoot);
      // The data_block draws the widget's component and display props at its own binding, in the spec's emphasis.
      const { id: _blockComponent, snapshot, layout, ...blockDraw } = record.components.find(component => component.id === `d_${sourceId}`)!;
      expect([blockDraw, snapshot, layout]).toEqual([widgetDraw, { '@path': `/bindings/${sourceId}` }, 'compact']);
    }
    expect(summaryOf(store, t1, 'r1')).toMatchObject({ subjects: ['HBLH', 'KWNE', 'PRLR', 'TMSQ', 'LNTU'], blockCount: 2, readyBlockCount: 2, degradedBlockCount: 0 });
  });

  it('refuses each source_ref rule at the source\'s kind or binding', async () => {
    const { store } = await openStore();
    const t1 = turn('t1'), t0 = turn('t0');
    const earlier = renderFixture(store, t0, 'w02');
    const elsewhere = renderFixture(store, turn('t9', CRITIC.id), 'w02');
    const compare = renderFixture(store, t1, 'w01');
    const progress = render(store, t1, ofComponent('progress').args);
    const extensions = financeReportExtensions(store);
    const refused = (sources: Cite[], caller = t1) => failureOf(composeReport(reportOver(sources), caller, extensions));
    const expectRule = (sources: Cite[], rule: SourceRefRule, pointer: string, caller = t1) =>
      expect(refused(sources, caller)).toEqual({ error: 'REPORT_SPEC_INVALID', reason: rule, issues: [{ pointer, keyword: rule, message: expect.any(String) }], truncated: false });
    const ok = cite('s_ok', 'metric_compare', compare);

    const unknownKind = refused([ok, cite('s_x', 'pie_chart', compare)]);
    expect(unknownKind).toEqual({
      error: 'REPORT_SPEC_INVALID',
      reason: 'source_ref_unknown_kind',
      issues: [{ pointer: '/sources/1/kind', keyword: 'source_ref_unknown_kind', message: expect.stringContaining('price_trend') }],
      truncated: false,
    });
    expect(unknownKind?.issues[0]?.message).toContain('{ "widgetId": "w<n>" }');
    // Model-filled kinds, an interactive one and `tabs` among them, are never report sources (O11).
    for (const kind of ['progress', 'key_value', 'choice', 'tabs', 'form', 'confirm_action']) expectRule([ok, cite('s_x', kind, progress)], 'source_ref_model_filled', '/sources/1/kind');
    for (const binding of [null, 'w1', { widgetId: 'x1' }, { widgetId: compare, rev: 1 }, { widgetId: 'w01' }]) {
      expectRule([ok, { sourceId: 's_x', kind: 'metric_compare', binding }], 'source_ref_binding', '/sources/1/binding');
    }
    expectRule([ok, cite('s_x', 'statement_chart', 'w99')], 'source_ref_not_found', '/sources/1/binding');
    // Another Bot's widget does not exist for this Bot.
    expectRule([ok, cite('s_x', 'statement_chart', elsewhere)], 'source_ref_not_found', '/sources/1/binding');
    expectRule([ok, cite('s_x', 'statement_chart', earlier)], 'source_ref_other_turn', '/sources/1/binding');
    expectRule([ok, cite('s_x', 'statement_chart', compare)], 'source_ref_kind_mismatch', '/sources/1/kind');
    // A base widget cited under a finance kind is a mismatch too.
    expectRule([ok, cite('s_x', 'metric_compare', progress)], 'source_ref_kind_mismatch', '/sources/1/kind');
    expectRule([ok, cite('s_x', 'metric_compare', compare)], 'source_ref_duplicate', '/sources/1/binding');
    // The first source that fails is reported; a structure error of L1 comes before any source rule.
    expectRule([cite('s_x', 'progress', progress), cite('s_y', 'statement_chart', 'w99')], 'source_ref_model_filled', '/sources/0/kind');
    const html = reportOver([cite('s_x', 'statement_chart', 'w99')], 'See <b>this</b>.');
    expect(failureOf(composeReport(html, t1, extensions))).toMatchObject({ reason: 'raw_html', issues: [{ pointer: '/elements/3/props/markdown' }] });
    // A bad reference is reported as itself, not as the unsupported number it would cause.
    expect(failureOf(composeReport(reportOver([cite('s_x', 'statement_chart', 'w99')], 'Revenue 48,210.'), t1, extensions)))
      .toMatchObject({ error: 'REPORT_SPEC_INVALID', reason: 'source_ref_not_found' });
    expect(store.reports(WRITER.id)).toEqual([]);
  });

  it('refuses a widget that a clear folded', async () => {
    const { store } = await openStore();
    const t1 = turn('t1');
    const compare = renderFixture(store, t1, 'w01');
    expect(failureOf(composeReport(reportOver([cite('s_x', 'metric_compare', compare)]), { ...t1, ...cleared() }, financeReportExtensions(store))))
      .toMatchObject({ error: 'REPORT_SPEC_INVALID', reason: 'source_ref_folded', issues: [{ pointer: '/sources/0/binding' }] });
  });

  it('cites as many sources as one Turn can render widgets', async () => {
    expect(REPORT_LIMITS.maxSources).toBeLessThanOrEqual(WIDGET_LIMITS.widgetsPerTurn);
    const { store } = await openStore();
    const t1 = turn('t1');
    const names = ['w01', 'w02', 'w03', 'w04', 'w05', 'w07', 'w08', 'w09'];
    const sources = names.map(name => cite(`s_${name}`, fixture(name).args.component, renderFixture(store, t1, name)));
    expect(sources).toHaveLength(REPORT_LIMITS.maxSources);
    expect(composeReport(reportOver(sources), t1, financeReportExtensions(store))).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
  });

  it('keeps the report content when a later Turn replaces a cited widget', async () => {
    const { store } = await openStore();
    const price = fixture('w05'), next = LIVE_UPDATES.find(update => update.name === 'w05 rev 2')!;
    const widgetId = render(store, turn('t1'), price.args, price.payload);
    expect(composeReport(reportOver([cite('s_price', 'price_chart', widgetId)]), turn('t1'), financeReportExtensions(store))).toMatchObject({ ok: true });
    const before = store.report(WRITER.id, 'r1')!;
    expect(render(store, turn('t2'), { ...next.args, replaces: widgetId } as ModelArgs, next.payload)).toBe(widgetId);
    expect(store.widgetSource(WRITER.id, widgetId, null)!.record.rev).toBe(2);
    expect(store.report(WRITER.id, 'r1')).toEqual(before);
    // The new rev is of another Turn now, so it cannot be cited from there either.
    expect(failureOf(composeReport(reportOver([cite('s_price', 'price_chart', widgetId)]), turn('t2'), financeReportExtensions(store))).reason).toBe('source_ref_other_turn');
  });
});

describe('report patches', () => {
  const args = (baseRev: number, ops: readonly ReportPatchOp[] = PATCH_SCENARIO.title) => ({ reportId: 'r1', baseRev, ops });

  it.each(INVALID_PATCH_CASES)('maps $name to the tool failure and keeps the stored report intact', async ({ input, expected }) => {
    const { store } = await openStore();
    const extensions = goldenExtensions(store);
    expect(composeReport(VALID_SPEC, turn('t1'), extensions).ok).toBe(true);
    const before = store.report(WRITER.id, 'r1');
    expect(failureOf(patchReport({ ...input as object, reportId: 'r1' }, turn('t2'), extensions))).toMatchObject({
      error: expected.code, reason: expected.rule,
      issues: expected.rule === 'schema'
        ? expected.issues.map(({ pointer, problem }) => ({ pointer, keyword: problem }))
        : [{ pointer: expected.rule === 'patch_bytes' ? '' : `/ops/${expected.opIndex}`, keyword: expected.rule }],
    });
    expect(store.report(WRITER.id, 'r1')).toEqual(before);
  });

  it('extends a report across Turns with pinned data and recomputes subjects when a source is removed', async () => {
    const { store } = await openStore();
    const t1 = turn('t1'), t2 = turn('t2');
    const extensions = financeReportExtensions(store);
    const price = renderFixture(store, t1, 'w05');
    expect(composeReport(reportOver([cite('s_price', 'price_chart', price)]), t1, extensions).ok).toBe(true);
    const before = store.report(WRITER.id, 'r1')!;
    const update = LIVE_UPDATES.find(candidate => candidate.name === 'w05 rev 2')!;
    render(store, t2, { ...update.args, replaces: price } as ModelArgs, update.payload);
    const peers = renderFixture(store, t2, 'w08');
    const add = (source: Cite): ReportPatchOp[] => [
      { op: 'add_source', source: source as never },
      { op: 'add_element', parentId: 's0', element: { id: 'peers', type: 'data_block', props: { sourceId: source.sourceId, emphasis: 'compact' } } },
    ];
    expect(failureOf(patchReport(args(1, add(cite('s_old', 'price_chart', price))), t2, extensions))).toMatchObject({
      reason: 'source_ref_other_turn',
    });
    expect(patchReport(args(1, add(cite('s_peers', 'peer_comparison', peers))), t2, extensions))
      .toEqual({ ok: true, value: { id: 'r1', rev: 2 } });
    const extended = store.report(WRITER.id, 'r1')!;
    expect(extended).toMatchObject({ turnId: before.turnId, at: before.at });
    expect(extended.record.bindings.s_price).toEqual(before.record.bindings.s_price);
    expect(summaryOf(store, t2, 'r1')!.subjects).toEqual(expect.arrayContaining(['HBLH', 'LNTU']));
    expect(patchReport(args(2, [
      { op: 'remove_element', elementId: 'peers' },
      { op: 'remove_source', sourceId: 's_peers' },
    ]), t2, extensions).ok).toBe(true);
    expect(store.report(WRITER.id, 'r1')!.record).toMatchObject({ rev: 3, bindings: { s_price: before.record.bindings.s_price } });
    expect(summaryOf(store, t2, 'r1')!.subjects).toEqual(summaryOf(store, t1, 'r1')!.subjects);
    expect(summaryOf(store, t2, 'r1')!.subjects).toEqual(['HBLH']);
    expect(composeReport(reportOver([cite('s_peers', 'peer_comparison', peers)]), t2, extensions))
      .toEqual({ ok: true, value: { id: 'r2', rev: 1 } });
  });

  it('checks retained and newly added sources for duplicates in the composing Turn', async () => {
    const { store } = await openStore();
    const caller = turn('t1');
    const extensions = financeReportExtensions(store);
    const widgetId = renderFixture(store, caller, 'w05');
    expect(composeReport(reportOver([cite('s_price', 'price_chart', widgetId)]), caller, extensions).ok).toBe(true);
    expect(failureOf(patchReport(args(1, [
      { op: 'add_source', source: cite('s_duplicate', 'price_chart', widgetId) as never },
      { op: 'add_element', parentId: 's0', element: { id: 'duplicate', type: 'data_block', props: { sourceId: 's_duplicate', emphasis: 'compact' } } },
    ]), caller, extensions))).toMatchObject({ reason: 'source_ref_duplicate', issues: [{ pointer: '/sources/1/binding' }] });
  });

  it('refuses missing, cross-Bot, cross-thread and folded reports uniformly for both model tools', async () => {
    const { store } = await openStore();
    const extensions = goldenExtensions(store);
    expect(composeReport(VALID_SPEC, turn('t1'), extensions).ok).toBe(true);
    const assertHidden = (reportId: string, caller: Caller) => {
      const refusal = failureOf(patchReport({ ...args(1), reportId }, caller, extensions));
      expect(refusal).toMatchObject({ error: 'REPORT_NOT_FOUND', issues: [{
        pointer: '/reportId', message: 'No visible report has this id; call read_report without reportId to list visible reports in this thread',
      }] });
      expect(failureOf(readReport({ reportId }, caller, store))).toEqual(refusal);
    };
    assertHidden('r2', turn('t2'));
    for (const caller of [turn('t2', CRITIC.id, { thread: mainThread(botId(WRITER.id)) }), turn('t2', WRITER.id, { thread: 'another-thread' })]) {
      assertHidden('r1', caller);
      expect(readReport({}, caller, store)).toEqual({ ok: true, value: { reports: [], truncated: false } });
    }
    const afterClear = turn('t2', WRITER.id, cleared());
    assertHidden('r1', afterClear);
    expect(readReport({}, afterClear, store)).toEqual({ ok: true, value: { reports: [], truncated: false } });
  });

  it('lists at most 20 reports from the newest on, then by numeric id, and flags any overflow', async () => {
    let now = 2;
    const { store } = await openStore(() => now);
    const extensions = goldenExtensions(store);
    for (let id = 1; id <= 20; id++) {
      expect(composeReport(VALID_SPEC, turn(`t${id}`), extensions)).toEqual({ ok: true, value: { id: `r${id}`, rev: 1 } });
    }
    const expected = Array.from({ length: 20 }, (_, i) => ({ id: `r${20 - i}` }));
    expect(readReport({}, turn('reader'), store, extensions)).toMatchObject({ ok: true, value: { reports: expected, truncated: false } });
    now = 1;
    expect(composeReport(VALID_SPEC, turn('older-turn'), extensions)).toEqual({ ok: true, value: { id: 'r21', rev: 1 } });
    expect(readReport({}, turn('reader'), store, extensions)).toMatchObject({ ok: true, value: { reports: expected, truncated: true } });
  });

  it('rejects unknown read_report arguments', async () => {
    const { store } = await openStore();
    expect(failureOf(readReport({ limit: 1 }, turn('reader'), store))).toMatchObject({ error: 'REPORT_SPEC_INVALID', reason: 'schema' });
  });

  it('leaves a refused patch\'s report, rev and quota unchanged, persists the Turn quota and checks it before revision conflicts', async () => {
    const { store, file, close } = await openStore();
    const caller = turn('t1');
    const extensions = goldenExtensions(store);
    expect(composeReport(VALID_SPEC, caller, extensions).ok).toBe(true);
    const before = store.report(WRITER.id, 'r1');
    // Without the margin block, its 12.3% in the reading has no source.
    expect(failureOf(patchReport(args(1, PATCH_SCENARIO.removeMargin), caller, extensions)).error).toBe('REPORT_NARRATIVE_UNSUPPORTED_NUMBER');
    expect(failureOf(patchReport(args(2), caller, extensions))).toMatchObject({ error: 'REPORT_REV_CONFLICT', currentRev: 1 });
    expect(store.report(WRITER.id, 'r1')).toEqual(before);
    for (let rev = 1; rev <= WIDGET_LIMITS.reportPatchesPerTurn; rev++) {
      expect(patchReport(args(rev), caller, extensions)).toEqual({ ok: true, value: { id: 'r1', rev: rev + 1 } });
    }
    close();
    const reopened = HostStore.open(file);
    cleanups.push(() => reopened.close());
    const next = goldenExtensions(reopened);
    expect(failureOf(patchReport(args(1), caller, next))).toMatchObject({ error: 'REPORT_TURN_LIMIT', reason: 'report-patches-per-turn' });
    expect(patchReport(args(WIDGET_LIMITS.reportPatchesPerTurn + 1), turn('t2'), next).ok).toBe(true);
  });

  it('refuses a patch whose new block takes the report past the payload limit, before committing it', async () => {
    const { store } = await openStore();
    const wide = drawn({ component: 'shareholding', props: {}, snapshotRef: SNAPSHOT_REF } as FinanceModelArgs, WIDE_HOLDERS);
    const extensions = goldenExtensions(store, { sources: { 'host binding for margin': wide, 'price history': wide } });
    expect(composeReport(READING_REVENUE, turn('t1'), extensions).ok).toBe(true);
    const before = store.report(WRITER.id, 'r1');
    expect(failureOf(patchReport(args(1, PATCH_SCENARIO.addSource), turn('t2'), extensions)).error).toBe('REPORT_PAYLOAD_LIMIT');
    expect(store.report(WRITER.id, 'r1')).toEqual(before);
  });

  it('refuses a patch that moves a stored source to another element id as REPORT_PATCH_INVALID at that element', async () => {
    const { store } = await openStore();
    const extensions = goldenExtensions(store);
    expect(composeReport(READING_REVENUE, turn('t1'), extensions).ok).toBe(true);
    const before = store.report(WRITER.id, 'r1');
    expect(failureOf(patchReport(args(1, [
      { op: 'remove_element', elementId: 'margin' },
      { op: 'add_element', parentId: 'blocks', element: { id: 'margin_2', type: 'data_block', props: { sourceId: 's_margin', emphasis: 'compact' } } },
    ]), turn('t2'), extensions))).toMatchObject({
      error: 'REPORT_PATCH_INVALID', reason: 'source_id_reused', issues: [{ pointer: '/elements/5', keyword: 'source_id_reused' }],
    });
    expect(store.report(WRITER.id, 'r1')).toEqual(before);
  });

  /**
   * Rewrites stored report r1 with a source drawn as `UpgradeRequired` where the spec mounts it, with no binding.
   */
  function upgradeStoredBlock(file: string, spec: ReportLayoutSpec, sourceId: string, sources: GoldenOptions['sources'] = {}) {
    const draws = { ...GOLDEN_SOURCES, ...sources };
    const drawOf = (sourceIdOf: string) => draws[opaqueOf(spec.sources.find(source => source.sourceId === sourceIdOf)!.binding) as string]!;
    const translated = translateReportSpec(spec, source => {
      const { component, props } = drawOf(source.sourceId);
      return { ok: true, catalogId: FINANCE_CATALOG_ID, component, props };
    });
    if (!translated.ok) throw new Error(`The translator refused source ${translated.index}`);
    const mounted = translated.value.components.find(component => boundSourceOf(component) === sourceId)!;
    const { components, bindings } = withUpgradeMounts(translated.value, new Map([
      [mounted.id as string, { missingCatalogId: FINANCE_CATALOG_ID, missingComponent: mounted.component as string }],
    ]));
    const created = HostSurfaceItem.create(FINANCE_GENUI_RUNTIME.itemConfig('r1', 'report', (_entry, name) => (
      { ok: true, snapshotRoot: drawOf(name).snapshot, sourceId: TASK_OBSERVATION_SOURCE })), { components, bindings });
    if (!created.ok) throw new Error(JSON.stringify(created.errors));
    const db = new DatabaseSync(file);
    db.prepare('UPDATE reports SET record = ? WHERE id = 1').run(JSON.stringify(created.item.record()));
    db.close();
  }

  it('keeps an upgrade-only source held across a patch when its element is named root under another report root', async () => {
    const { store, file } = await openStore();
    // The margin source's widget is gone by the patch, so only the stored report can still hold it.
    const retired = { 'retired margin': GOLDEN_SOURCES['host binding for margin']! };
    const spec = structuredClone(READING_REVENUE);
    spec.root = 'top';
    spec.elements[0]!.id = 'top';
    spec.elements[4]!.id = 'root';
    spec.elements[2] = { ...spec.elements[2], children: ['revenue', 'root'] } as ReportLayoutSpec['elements'][number];
    spec.sources[1] = { ...spec.sources[1]!, binding: { opaque: 'retired margin' } };
    expect(composeReport(spec, turn('t1'), goldenExtensions(store, { sources: retired })).ok).toBe(true);
    upgradeStoredBlock(file, spec, 's_margin', retired);
    expect(patchReport(args(1, [{ op: 'update_element', elementId: 'top', props: { title: 'Earnings overview' } }]), turn('t2'), goldenExtensions(store))).toEqual({ ok: true, value: { id: 'r1', rev: 2 } });
    expect(store.report(WRITER.id, 'r1')!.record.components).toContainEqual(expect.objectContaining({ id: 'Root', component: 'UpgradeRequired' }));
  });

  it('draws an element that takes an upgrade-only element\'s id as itself, so the spec and the record agree', async () => {
    const { store, file } = await openStore();
    const extensions = goldenExtensions(store);
    expect(composeReport(READING_REVENUE, turn('t1'), extensions).ok).toBe(true);
    upgradeStoredBlock(file, READING_REVENUE, 's_margin');
    expect(patchReport(args(1, [
      { op: 'remove_element', elementId: 'margin' },
      { op: 'add_element', parentId: 'blocks', element: { id: 'margin', type: 'narrative', props: { markdown: '营业额见左。', citations: ['s_revenue'] } } },
      { op: 'remove_source', sourceId: 's_margin' },
    ]), turn('t2'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 2 } });
    const { spec, record } = store.report(WRITER.id, 'r1')!;
    expect(spec.elements.find(element => element.id === 'margin')?.type).toBe('narrative');
    expect(record.components.find(component => component.id === 'margin')?.component).toBe('Narrative');
    expect(record.components.some(component => component.component === 'UpgradeRequired')).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The numbers and text a report may show are gen-ui's checks; this app supplies them through its item config
// (`genui/config.ts`): fin-ui's evidence and units, the subject-code exemption from the bound snapshot, the timeline's
// text evidence and `checkText`. gen-ui's and fin-ui's own fixtures cover the comparator and each adapter's evidence.

describe('the Host\'s text and number checks', () => {
  /** Each check composes in a Turn of its own, over that Turn's own renders of the same three widgets. */
  async function checker() {
    const { store } = await openStore();
    const statement = fixture('w02');
    // The exempt subject code comes from the bound snapshot only, never from model-written props (ADR-068 D3.5).
    const statementSnapshot = (statement.payload as { statement: object }).statement;
    let next = 0;
    return (markdown: string, only?: readonly string[]) => {
      const caller = turn(`t${++next}`);
      const sources = [
        cite('s_compare', 'metric_compare', renderFixture(store, caller, 'w01')),
        cite('s_peers', 'peer_comparison', renderFixture(store, caller, 'w08')),
        cite('s_statement', 'statement_chart', render(store, caller, statement.args, { statement: { ...statementSnapshot, subject: { code: '00700', name: 'Tencent' } } })),
      ].filter(source => only === undefined || only.includes(source.sourceId));
      const outcome = composeReport(reportOver(sources, markdown), caller, financeReportExtensions(store));
      if (outcome.ok) return null;
      expect(outcome.failure).toMatchObject({ error: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', reason: 'unsupported_number' });
      // The pointer names the narrative's markdown; the message names the number.
      expect(outcome.failure.issues[0]!.pointer).toMatch(/^\/elements\/\d+\/props\/markdown$/);
      return outcome.failure.issues[0]!.message;
    };
  }

  // metric_compare (HKD million): revenue 48,210 vs 44,875; net income 6,742 vs 6,105; gross margin 39.29% vs 37.93%.
  // peer_comparison: ROE 14.2% and P/E 11.4 for HBLH, five companies. statement_chart: subject code 00700 from its snapshot.
  it.each([
    ['plain, with separators and a trailing zero', 'Revenue 48,210 against 44,875; 48210.0 in full.'],
    ['rounded percent', 'Gross margin 39.3%, or 39%, after 37.9%.'],
    ['亿 of a million unit', 'Revenue 482.1亿.'],
    ['万 of a million unit', 'Net income 674,200万.'],
    ['bn', 'Revenue 48.2bn.'],
    ['m', 'Revenue 48,210m.'],
    ['k', 'Revenue 48,210,000k.'],
    ['倍', 'P/E 11.4倍.'],
    ['x', 'P/E 11.4x, ROE 14.2%.'],
    ['negative value written with its sign', 'TMSQ ROE -2.4%.'],
    ['dates, years and periods', 'FY2025 against FY2024, as of 2026-03-27 and 2025年12月; H1 and Q3.'],
    ['subject code', '腾讯控股（00700）'],
    ['ordinals and counts a cited block shows', '第3名，前5家，共 5 家公司。'],
    ['list markers', '1. Revenue\n2. Margin'],
  ])('accepts %s', async (_label, markdown) => {
    expect((await checker())(markdown)).toBeNull();
  });

  it.each([
    ['wrong rounding', 'Gross margin 39.4%.', '39.4%'],
    ['over-precise rounding', 'Gross margin 39.3%, then 39.30%.', '39.30%'],
    ['derived difference', 'Revenue grew by 3,335.', '3,335'],
    ['derived growth', 'Revenue grew 7.4%.', '7.4%'],
    ['wrong 亿', 'Revenue 482.2亿.', '482.2亿'],
    ['wrong 万', 'Net income 674,300万.', '674,300万'],
    ['wrong bn', 'Revenue 48.3bn.', '48.3bn'],
    ['wrong m', 'Revenue 48,211m.', '48,211m'],
    ['wrong k', 'Revenue 48,211,000k.', '48,211,000k'],
    ['wrong 倍', 'P/E 11.5倍.', '11.5倍'],
    ['wrong x', 'P/E 11.5x.', '11.5x'],
    ['a count of the subjects of all blocks, which no block shows', '共 6 家公司。', '6'],
    ['a sign the data does not have', 'Gross margin -39.3%.', '-39.3%'],
    ['a spoofed subject code that no bound snapshot has', '腾讯控股（00701）', '00701'],
    ['an unbound hyphenated identifier (no global hyphen-regex exemption)', 'Contract CTR-1001 carry revenue 48,210.', '-1001'],
    ['a bare negative integer', 'Net change -1001.', '-1001'],
    ['a spaced negative after letters', 'ARR -1001.', '-1001'],
    ['an attached negative percent', 'YoY-5%.', '-5%'],
    ['an attached negative decimal', 'ARR-5.2.', '-5.2'],
    ['an attached comma-grouped negative', 'ARR-1,000.', '-1,000'],
    ['an attached negative multiple', 'PE-15x.', '-15x'],
    ['a CJK-prefixed negative', '同比-5。', '-5'],
    ['a pure numeric subtraction', 'Spread 100-50.', '100'],
    ['a Unicode minus identifier lookalike', 'Contract CTR\u22121001.', '\u22121001'],
  ])('refuses %s', async (_label, markdown, token) => {
    expect((await checker())(markdown)).toContain(token);
  });

  it('takes evidence and the exempt subject code only from the cited sources', async () => {
    const check = await checker();
    expect(check('Revenue 48,210.', ['s_compare'])).toBeNull();
    expect(check('Revenue 48,210.', ['s_peers'])).toContain('48,210');
    expect(check('腾讯控股（00700）', ['s_compare'])).toContain('00700');
  });

  it('checks text that a filter hides like text that it shows', async () => {
    const { store } = await openStore();
    let next = 0;
    const compose = (markdown: string) => {
      const caller = turn(`t${++next}`);
      const spec = reportOver([cite('s_compare', 'metric_compare', renderFixture(store, caller, 'w01'))], 'Revenue 48,210.') as unknown as {
        elements: Record<string, unknown>[] & { 0: { children: string[] } };
      };
      spec.elements[0].children.unshift('filters');
      spec.elements[0].children.push('later');
      spec.elements.push(
        { id: 'filters', type: 'filter_bar', props: { filters: [{ id: 'period', label: 'Period', options: [{ value: 'fy', label: 'FY' }, { value: 'h1', label: 'H1' }], defaultValue: 'fy' }] } },
        { id: 'later', type: 'narrative', visibleWhen: { filter: 'period', in: ['h1'] }, props: { markdown, citations: ['s_compare'] } },
      );
      return composeReport(spec, caller, financeReportExtensions(store));
    };
    expect(failureOf(compose('Revenue 99,999.'))).toMatchObject({
      error: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', issues: [{ pointer: '/elements/5/props/markdown', message: expect.stringContaining('"99,999"') }],
    });
    expect(compose('Revenue 44,875.').ok).toBe(true);
  });

  // event_timeline w11: "HK$0.42 per share; ex-date 2026-12-12", "2.1M shares at HK$37.10–38.25 over 6 sessions",
  // "1 new share for every 10 held", "120M shares at HK$31.60, 4.8% discount".
  it('takes the numbers a cited timeline shows in its event text', async () => {
    const { store } = await openStore();
    let next = 0;
    const check = (markdown: string) => {
      const caller = turn(`t${++next}`);
      const outcome = composeReport(reportOver([cite('s_actions', 'event_timeline', renderFixture(store, caller, 'w11'))], markdown), caller, financeReportExtensions(store));
      return outcome.ok ? null : outcome.failure.issues[0]!.message;
    };
    expect(check('An interim dividend of HK$0.42 per share, ex on 2026-12-12; a final of HK$0.88.')).toBeNull();
    expect(check('Shares bought at HK$37.10–38.25 over 6 sessions; 1 new share for every 10 held.')).toBeNull();
    expect(check('A placing at HK$31.60, a 4.8% discount.')).toBeNull();
    expect(check('An interim dividend of HK$0.43 per share.')).toContain('0.43');
    expect(check('A placing at a 4.9% discount.')).toContain('4.9%');
    expect(check('The two dividends total HK$1.30.')).toContain('1.30');
  });

  it('refuses credential shapes as forbidden_term and never echoes them', async () => {
    const { store } = await openStore();
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    let next = 0;
    const compose = (markdown: string) => {
      const caller = turn(`t${++next}`);
      return composeReport(reportOver([cite('s_compare', 'metric_compare', renderFixture(store, caller, 'w01'))], markdown), caller, financeReportExtensions(store));
    };
    for (const [text, secret] of [[`Sign in with ${jwt}.`, jwt], ['Set ANTHROPIC_API_KEY=abc123 first.', 'abc123'], [`The key is sk-${'a'.repeat(24)}.`, 'a'.repeat(24)]] as const) {
      const failure = failureOf(compose(text));
      expect(failure).toEqual({
        error: 'REPORT_SPEC_INVALID', reason: 'forbidden_term',
        issues: [{ pointer: '/elements/3/props/markdown', keyword: 'forbidden_term', message: 'This text contains a term the app does not allow; rephrase it' }], truncated: false,
      });
      expect(JSON.stringify(failure)).not.toContain(secret);
    }
    for (const text of ['Revenue grew.', 'AiphaBee', '建议买入']) expect(compose(text).ok).toBe(true);
  });
});

describe('the store\'s reports table', () => {
  it('keeps a report under its Turn\'s thread', async () => {
    const { store } = await openStore(() => 7);
    const t1 = turn('t1');
    const compare = renderFixture(store, t1, 'w01');
    expect(composeReport(reportOver([cite('s_compare', 'metric_compare', compare)]), t1, financeReportExtensions(store))).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
    expect(store.reports(WRITER.id)).toMatchObject([{ id: 'r1', threadId: mainThread(botId(WRITER.id)), at: 7, record: { rev: 1 } }]);
  });

  it('refuses a store of schema 15 and says to start fresh', async () => {
    const { file, close } = await openStore();
    close();
    const old = new DatabaseSync(file);
    old.exec(`UPDATE meta SET value = 15 WHERE key = 'schema';`);
    old.close();
    expect(() => HostStore.open(file)).toThrow(StoreFormatError);
    expect(() => HostStore.open(file)).toThrow(/schema 15; this Host reads schema 21\. Start fresh/);
  });

  it('refuses a stored report whose spec or record is not its own', async () => {
    const { store, file } = await openStore();
    expect(composeReport(VALID_SPEC, turn('t1'), goldenExtensions(store))).toMatchObject({ ok: true });
    const db = new DatabaseSync(file);
    cleanups.push(() => { db.close(); });
    const row = db.prepare('SELECT spec, record FROM reports WHERE id = 1').get() as { spec: string; record: string };
    const record = JSON.parse(row.record) as Record<string, unknown>;
    for (const [column, broken] of [
      ['record', JSON.stringify({ ...record, itemId: 'r2' })],
      ['record', JSON.stringify({ ...record, presentation: 'card' })],
      ['record', '{'],
      ['spec', JSON.stringify({ ...JSON.parse(row.spec) as object, root: 7 })],
    ] as const) {
      db.prepare(`UPDATE reports SET ${column} = ? WHERE id = 1`).run(broken);
      expect(() => store.report(WRITER.id, 'r1')).toThrow(StoreFormatError);
      expect(() => store.reports(WRITER.id)).toThrow(StoreFormatError);
      db.prepare(`UPDATE reports SET ${column} = ? WHERE id = 1`).run(row[column]);
    }
    expect(store.report(WRITER.id, 'r1')).toMatchObject({ id: 'r1' });
  });
});

describe('non-finance custom report catalog and Markdown export', () => {
  const CRM_CATALOG_ID = 'example.com/crm/v1';
  const CRM_CATALOG = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://example.com/crm/v1/catalog.json',
    protocolVersion: '1.0',
    title: 'CRM Renewals',
    description: 'Non-finance CRM renewal blocks.',
    catalogId: CRM_CATALOG_ID,
    components: {
      RenewalTable: {
        type: 'object',
        description: 'Pinned renewal contract table.',
        metadata: {
          extensions: {
            com_aimpact_genui: {
              hostBound: true,
              dataProp: 'snapshot',
              evidence: ['/rows/*/arrUsd', '/rows/*/daysLeft'],
              citable: true,
              asOf: '/asOf',
            },
          },
        },
        properties: {
          component: { const: 'RenewalTable' },
          snapshot: { $ref: 'common_types.json#/$defs/DataBinding' },
          title: { type: 'string', minLength: 1 },
          layout: { type: 'string', enum: ['compact', 'full'] },
        },
        required: ['component', 'snapshot'],
        additionalProperties: false,
      },
    },
    functions: {},
    $defs: {},
  } as const;

  const CRM_SNAPSHOT = {
    asOf: '2026-12-14',
    title: 'Upcoming Renewals',
    columns: [
      { key: 'contractId', label: 'Contract' },
      { key: 'customer', label: 'Customer' },
      { key: 'arrUsd', label: 'ARR (USD)' },
      { key: 'daysLeft', label: 'Days Left' },
    ],
    rows: [
      { contractId: 'CTR-1001', customer: 'Acme | West', arrUsd: 120000, daysLeft: 7 },
      { contractId: 'CTR-2026-01', customer: 'Northwind', arrUsd: 45000, daysLeft: 14 },
    ],
  };

  function crmExtensions(store: HostStore, options?: { renderBlockMarkdown?: ReportExtensions['renderBlockMarkdown'] }): ReportExtensions {
    return {
      outlet: hostStoreOutlet(store),
      registry: {
        kindClass: kind => (kind === 'crm_renewals' ? 'host_bound' : undefined),
        sourceOf: source => (typeof (source.binding as { batch?: unknown })?.batch === 'string' ? (source.binding as { batch: string }).batch : undefined),
        resolve: source => {
          const batch = (source.binding as { batch?: unknown })?.batch;
          if (typeof batch !== 'string') return { ok: false, rule: 'source_ref_binding' };
          return {
            ok: true,
            value: {
              source: batch,
              catalogId: CRM_CATALOG_ID,
              component: 'RenewalTable',
              props: { title: 'Upcoming Renewals' },
              snapshot: CRM_SNAPSHOT,
              request: { batch },
            },
          };
        },
        rerun: async () => ({ kind: 'unavailable' }),
      },
      genui: {
        catalogs: [{
          catalog: CRM_CATALOG,
          rendererSupported: true,
          adapters: {
            RenewalTable: {
              validateSnapshot: raw => (typeof raw === 'object' && raw !== null && Array.isArray((raw as { rows?: unknown }).rows)
                ? { ok: true, value: raw } : { ok: false, error: 'invalid_crm_snapshot' }),
              deriveStatus: () => 'ready',
              extractEvidence: snapshot => ((snapshot as typeof CRM_SNAPSHOT).rows ?? []).flatMap(row => [
                { value: row.arrUsd, unit: 'plain' as const },
                { value: row.daysLeft, unit: 'plain' as const },
              ]),
              subjectCodes: snapshot => ((snapshot as typeof CRM_SNAPSHOT).rows ?? []).map(row => row.contractId),
              boundIdentifiers: snapshot => ((snapshot as typeof CRM_SNAPSHOT).rows ?? []).map(row => row.contractId),
            },
          },
        }],
      },
      ...(options?.renderBlockMarkdown === undefined ? {} : { renderBlockMarkdown: options.renderBlockMarkdown }),
    };
  }

  it('composes, patches, views, and reads a non-finance custom catalog report without finance coupling', async () => {
    const { store } = await openStore();
    const extensions = crmExtensions(store);
    const spec: ReportLayoutSpec = {
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'Weekly CRM Renewals', layout: 'report' }, children: ['sec'] },
        { id: 'sec', type: 'section', props: { heading: 'Expiring Contracts' }, children: ['tbl', 'note'] },
        { id: 'tbl', type: 'data_block', props: { sourceId: 's_crm', emphasis: 'primary' } },
        { id: 'note', type: 'narrative', props: { markdown: 'CTR-1001 ($120,000, 7 days) and CTR-2026-01 ($45,000, 14 days).', citations: ['s_crm'] } },
      ],
      sources: [{ sourceId: 's_crm', kind: 'crm_renewals', binding: { batch: 'wk-50' } }],
    };

    expect(composeReport(spec, turn('t1'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });

    // Unbacked figures remain strictly rejected on custom non-finance reports.
    const badPatch = patchReport({
      reportId: 'r1',
      baseRev: 1,
      ops: [{ op: 'update_element', elementId: 'note', props: { markdown: 'CTR-1001 owes $999,999.' } }],
    }, turn('t2'), extensions);
    expect(failureOf(badPatch)).toMatchObject({ error: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', reason: 'unsupported_number' });

    // Valid element-ID patch preserves the custom catalogId on the retained block.
    expect(patchReport({
      reportId: 'r1',
      baseRev: 1,
      ops: [{ op: 'update_element', elementId: 'note', props: { markdown: 'CTR-1001 ($120,000) renews in 7 days.' } }],
    }, turn('t2'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 2 } });

    const stored = store.report(WRITER.id, 'r1')!;
    expect(stored.record.hostBoundByComponentId['tbl']?.catalogId).toBe(CRM_CATALOG_ID);

    const runtime = genUiRuntimeOf(extensions);
    const onRefused = vi.fn();
    expect(reportView(stored, onRefused, runtime)).toMatchObject({
      kind: 'report', key: 'r1', rev: 2, title: 'Weekly CRM Renewals', subjects: ['CTR-1001', 'CTR-2026-01'],
      envelope: { blockCount: 1, readyBlockCount: 1, degradedBlockCount: 0 },
    });
    expect(onRefused).not.toHaveBeenCalled();

    const listed = readReport({}, turn('t2'), store, extensions);
    expect(listed.ok).toBe(true);
    if (listed.ok && 'reports' in listed.value) {
      expect(listed.value.reports[0]).toMatchObject({ id: 'r1', rev: 2, subjects: ['CTR-1001', 'CTR-2026-01'] });
    }

    const service = new ReportService({ store, extensions, changed: () => {} });
    const surfaceRead = service.read({ botId: WRITER.id, itemKey: 'r1' });
    expect(surfaceRead.rev).toBe(2);
    expect(surfaceRead.surface.kind).toBe('surface');

    // Default Markdown projection exports tabular blocks from both Host ReportRecord and UI ReportSurfaceRead.
    const fromRecord = reportMarkdown(stored);
    expect(fromRecord.title).toBe('Weekly CRM Renewals');
    expect(fromRecord.markdown).toContain('| Contract | Customer | ARR (USD) | Days Left |');
    expect(fromRecord.markdown).toContain('| CTR-1001 | Acme \\| West | 120000 | 7 |');
    expect(fromRecord.markdown).toContain('CTR-1001 ($120,000) renews in 7 days.');
    expect(reportMarkdown({ spec: surfaceRead.spec, surface: surfaceRead.surface }).markdown).toBe(fromRecord.markdown);

    // Custom renderBlockMarkdown overrides built-in formatting cleanly.
    const customMd = reportMarkdown(stored, {
      renderBlock: ctx => `> Custom CRM block ${ctx.sourceId} (${ctx.catalogId})`,
    });
    expect(customMd.markdown).toContain(`> Custom CRM block s_crm (${CRM_CATALOG_ID})`);
    expect(customMd.markdown).not.toContain('| Contract | Customer |');
  });

  it('refuses a custom report catalog whose catalogId collides with the built-in DataTable catalog', async () => {
    const { store } = await openStore();
    const colliding = crmExtensions(store);
    const bad: ReportExtensions = {
      ...colliding,
      genui: {
        catalogs: [{
          catalog: { ...CRM_CATALOG, catalogId: DATA_CATALOG_ID },
          adapters: colliding.genui!.catalogs![0]!.adapters,
        }],
      },
    };
    expect(() => genUiRuntimeOf(bad)).toThrow(/collides with an already registered catalog/);
  });

  it('exports KpiStrip blocks as GFM tables and omits non-tabular chart snapshots when finance assembly is enabled', async () => {
    const { store } = await openStore();
    const caller = turn('t1');
    const kpiSpec: ReportLayoutSpec = {
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'Mixed Report', layout: 'report' }, children: ['kpi', 'chart', 'note'] },
        { id: 'kpi', type: 'data_block', props: { sourceId: 's_kpi', emphasis: 'compact' } },
        { id: 'chart', type: 'data_block', props: { sourceId: 's_chart', emphasis: 'primary' } },
        { id: 'note', type: 'narrative', props: { markdown: 'Summary note.', citations: ['s_kpi'] } },
      ],
      sources: [
        { sourceId: 's_kpi', kind: 'kpi_strip', binding: { widgetId: renderFixture(store, caller, ofComponent('kpi_strip').name) } },
        { sourceId: 's_chart', kind: 'price_chart', binding: { widgetId: renderFixture(store, caller, ofComponent('price_chart').name) } },
      ],
    };
    expect(composeReport(kpiSpec, caller, financeReportExtensions(store)).ok).toBe(true);
    const md = reportMarkdown(store.report(WRITER.id, 'r1')!).markdown;
    expect(md).toContain('| Metric | Value |');
    expect(md).toContain('Summary note.');
    expect(md).not.toContain('"points"');
  });

  it('omits non-ready data blocks consistently across Host record and UI surface reportMarkdown paths', async () => {
    const { store } = await openStore();
    const base = crmExtensions(store);
    const degradedSnapshot = {
      asOf: '2026-12-14',
      title: 'Partial Renewals',
      columns: [{ key: 'contractId', label: 'Contract' }, { key: 'arrUsd', label: 'ARR (USD)' }],
      rows: [{ contractId: 'CTR-9999', arrUsd: 55000 }],
      degraded: true,
    };
    const extensions: ReportExtensions = {
      ...base,
      registry: {
        ...base.registry,
        resolve: source => {
          const batch = (source.binding as { batch?: unknown })?.batch;
          if (typeof batch !== 'string') return { ok: false, rule: 'source_ref_binding' };
          return {
            ok: true,
            value: {
              source: batch,
              catalogId: CRM_CATALOG_ID,
              component: 'RenewalTable',
              props: { title: batch === 'degraded' ? 'Partial Renewals' : 'Upcoming Renewals' },
              snapshot: batch === 'degraded' ? degradedSnapshot : CRM_SNAPSHOT,
              request: { batch },
            },
          };
        },
      },
      genui: {
        catalogs: [{
          ...base.genui!.catalogs![0]!,
          adapters: {
            RenewalTable: {
              ...base.genui!.catalogs![0]!.adapters.RenewalTable!,
              deriveStatus: snapshot => ((snapshot as { degraded?: boolean }).degraded ? 'partial' : 'ready'),
            },
          },
        }],
      },
    };
    const spec: ReportLayoutSpec = {
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'Partial Block Report', layout: 'report' }, children: ['ok', 'bad', 'note'] },
        { id: 'ok', type: 'data_block', props: { sourceId: 's_ready', emphasis: 'primary' } },
        { id: 'bad', type: 'data_block', props: { sourceId: 's_partial', emphasis: 'compact' } },
        { id: 'note', type: 'narrative', props: { markdown: 'Ready block CTR-1001 ($120,000).', citations: ['s_ready'] } },
      ],
      sources: [
        { sourceId: 's_ready', kind: 'crm_renewals', binding: { batch: 'ready' } },
        { sourceId: 's_partial', kind: 'crm_renewals', binding: { batch: 'degraded' } },
      ],
    };
    expect(composeReport(spec, turn('t1'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });

    const stored = store.report(WRITER.id, 'r1')!;
    const surfaceRead = new ReportService({ store, extensions, changed: () => {} }).read({ botId: WRITER.id, itemKey: 'r1' });
    expect(surfaceRead.summary).toMatchObject({ blockCount: 2, readyBlockCount: 1, degradedBlockCount: 1 });

    const fromRecord = reportMarkdown(stored).markdown;
    const fromSurface = reportMarkdown({ spec: surfaceRead.spec, surface: surfaceRead.surface }).markdown;
    expect(fromRecord).toContain('CTR-1001');
    expect(fromRecord).not.toContain('CTR-9999');
    expect(fromSurface).toBe(fromRecord);
    expect(fromSurface).not.toContain('CTR-9999');
  });

  it('degrades thread.report and read_report listing to upgrade_required after a custom catalog is uninstalled while keeping mutations fail-closed', async () => {
    const { store, file, close } = await openStore();
    const spec: ReportLayoutSpec = {
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'Weekly CRM Renewals', layout: 'report' }, children: ['sec'] },
        { id: 'sec', type: 'section', props: { heading: 'Expiring Contracts' }, children: ['tbl', 'note'] },
        { id: 'tbl', type: 'data_block', props: { sourceId: 's_crm', emphasis: 'primary' } },
        { id: 'note', type: 'narrative', props: { markdown: 'CTR-1001 ($120,000, 7 days).', citations: ['s_crm'] } },
      ],
      sources: [{ sourceId: 's_crm', kind: 'crm_renewals', binding: { batch: 'wk-50' } }],
    };
    expect(composeReport(spec, turn('t1'), crmExtensions(store))).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });

    // Reopen the persistent store after removing the custom CRM catalog.
    close();
    const reopened = HostStore.open(file);
    cleanups.push(() => reopened.close());
    const coreExtensions = defaultReportExtensions(reopened);
    const stored = reopened.report(WRITER.id, 'r1')!;

    const onRefused = vi.fn();
    expect(reportView(stored, onRefused, DEFAULT_GENUI_RUNTIME)).toMatchObject({
      kind: 'report', key: 'r1', rev: 1, title: 'Weekly CRM Renewals', envelope: null,
    });
    expect(onRefused).toHaveBeenCalledWith('catalog_not_installed');

    const service = new ReportService({ store: reopened, extensions: coreExtensions, changed: () => {} });
    expect(service.read({ botId: WRITER.id, itemKey: 'r1' })).toEqual({
      rev: 1,
      surface: {
        kind: 'upgrade_required',
        scope: 'envelope',
        reason: 'unknown_item_catalog',
        missingCatalogIds: [CRM_CATALOG_ID],
      },
      spec: stored.spec,
      summary: { blockCount: 1, readyBlockCount: 0, degradedBlockCount: 1, asOf: null },
      items: [],
    });

    const listed = readReport({}, turn('t2'), reopened, coreExtensions);
    expect(listed).toEqual({
      ok: true,
      value: {
        reports: [{
          id: 'r1', rev: 1, title: 'Weekly CRM Renewals', layout: 'report', subjects: [],
          blockCount: 1, readyBlockCount: 0, degradedBlockCount: 1,
        }],
        truncated: false,
      },
    });

    // Mutations and retries still fail closed when the catalog is uninstalled.
    expect(() => patchReport({
      reportId: 'r1',
      baseRev: 1,
      ops: [{ op: 'update_element', elementId: 'note', props: { markdown: 'Updated note.' } }],
    }, turn('t2'), coreExtensions)).toThrow(/no longer restores: catalog_not_installed/);
    await expect(service.retryBlock({ botId: WRITER.id, itemKey: 'r1', componentId: 'tbl' }))
      .rejects.toThrow(/no longer restores: catalog_not_installed/);
  });

  it('still fails closed in thread.report and read_report listing for genuinely corrupt stored records', async () => {
    const { store, file } = await openStore();
    const spec: ReportLayoutSpec = {
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'Weekly CRM Renewals', layout: 'report' }, children: ['tbl', 'note'] },
        { id: 'tbl', type: 'data_block', props: { sourceId: 's_crm', emphasis: 'primary' } },
        { id: 'note', type: 'narrative', props: { markdown: 'CTR-1001 ($120,000, 7 days).', citations: ['s_crm'] } },
      ],
      sources: [{ sourceId: 's_crm', kind: 'crm_renewals', binding: { batch: 'wk-50' } }],
    };
    expect(composeReport(spec, turn('t1'), crmExtensions(store))).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });

    const coreExtensions = defaultReportExtensions(store);
    const service = new ReportService({ store, extensions: coreExtensions, changed: () => {} });
    const db = new DatabaseSync(file);
    cleanups.push(() => { db.close(); });
    const original = (db.prepare('SELECT record FROM reports WHERE id = 1').get() as { record: string }).record;
    const base = JSON.parse(original) as HostItemRecord;

    const corruptVariants: readonly [string, Record<string, unknown>, RegExp][] = [
      ['invalid status value', { ...base, statusByComponentId: { tbl: 'bogus' } }, /no longer restores: schema_invalid/],
      ['missing binding for host-bound block', { ...base, bindings: {} }, /no longer restores: catalog_not_installed/],
      ['orphan binding without hostBoundByComponentId', { ...base, hostBoundByComponentId: {}, statusByComponentId: {} }, /no longer restores: catalog_not_installed/],
      ['component missing id', { ...base, components: base.components.map(c => (c.id === 'tbl' ? { component: c.component, '@catalogId': c['@catalogId'] } : c)) }, /no longer restores: catalog_not_installed/],
    ];
    for (const [label, mutated, pattern] of corruptVariants) {
      db.prepare('UPDATE reports SET record = ? WHERE id = 1').run(JSON.stringify(mutated));
      expect(() => service.read({ botId: WRITER.id, itemKey: 'r1' }), label).toThrow(pattern);
      expect(() => readReport({}, turn('t2'), store, coreExtensions), label).toThrow(pattern);
    }
    db.prepare('UPDATE reports SET record = ? WHERE id = 1').run(original);

    // Tampered installed-catalog record (unsupported number) also fails closed rather than degrading.
    const pureSpec: ReportLayoutSpec = {
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'Pure Note', layout: 'report' }, children: ['note'] },
        { id: 'note', type: 'narrative', props: { markdown: 'Plain summary without numbers.' } },
      ],
      sources: [],
    };
    expect(composeReport(pureSpec, turn('t2'), coreExtensions)).toEqual({ ok: true, value: { id: 'r2', rev: 1 } });
    const pureRow = JSON.parse((db.prepare('SELECT record FROM reports WHERE id = 2').get() as { record: string }).record) as HostItemRecord;
    db.prepare('UPDATE reports SET record = ? WHERE id = 2').run(JSON.stringify({
      ...pureRow,
      components: pureRow.components.map(c => (c.component === 'Narrative' ? { ...c, text: 'Unbacked 999999.' } : c)),
    }));
    expect(() => service.read({ botId: WRITER.id, itemKey: 'r2' })).toThrow(/no longer restores: evidence_unsupported/);
  });
});

describe('dynamic_report.v2 built-in DataTable, pure narrative, and zero-fin-ui proof (#3216)', () => {
  const RENEWALS_SNAPSHOT: DataTableSnapshot = {
    asOf: '2026-12-10',
    source: { label: 'Renewals API' },
    title: 'Expiring Contracts',
    columns: [
      { key: 'contract_id', label: 'Contract ID', type: 'identifier' },
      { key: 'customer', label: 'Customer', type: 'text' },
      { key: 'days_left', label: 'Days Left', type: 'number' },
      { key: 'amount', label: 'Amount', type: 'currency', unit: 'USD' },
    ],
    rows: [
      { contract_id: 'CTR-1001', customer: 'Acme | West', days_left: 5, amount: 120000 },
      { contract_id: 'CTR-2026-01', customer: 'Northwind', days_left: 14, amount: 45000 },
    ],
  };

  function renderDataTable(store: HostStore, caller: Caller, snapshot: DataTableSnapshot): string {
    const args: ModelArgs = {
      component: DATA_TABLE_WIDGET_COMPONENT,
      props: { title: snapshot.title },
      snapshotRef: { server: 'crm', tool: 'list_renewals', input: {} },
    };
    const outcome = writeRenderedWidget(store, caller, args, snapshot);
    if (!outcome.ok) throw new Error(`DataTable widget refused: ${JSON.stringify(outcome.failure)}`);
    return outcome.value.id;
  }

  function dataTableSpec(
    widgetId: string,
    markdown: string,
    columns: readonly string[] = ['contract_id', 'customer', 'days_left', 'amount'],
  ): ReportLayoutSpec {
    return {
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'Contract Renewals', layout: 'report' }, children: ['sec'] },
        { id: 'sec', type: 'section', props: { heading: 'Expiring Soon' }, children: ['tbl', 'note'] },
        {
          id: 'tbl',
          type: 'table',
          props: {
            sourceId: 's_renewals',
            columns: [...columns],
            emphasis: 'primary',
          },
        },
        { id: 'note', type: 'narrative', props: { markdown, citations: ['s_renewals'] } },
      ],
      sources: [{ sourceId: 's_renewals', kind: DATA_TABLE_WIDGET_COMPONENT, binding: { widgetId } }],
    };
  }

  it('accepts pure narrative reports with zero sources and refuses unbacked numbers in pure narratives', async () => {
    const { store } = await openStore();
    const extensions = defaultReportExtensions(store);

    expect(composeReport(PURE_NARRATIVE_SPEC, turn('t1'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
    const stored = store.report(WRITER.id, 'r1')!;
    expect(reportMarkdown(stored).markdown).toContain('请核对到期合同');
    expect(reportView(stored, () => {}, DEFAULT_GENUI_RUNTIME)).toMatchObject({
      kind: 'report', key: 'r1', rev: 1, envelope: { blockCount: 0, readyBlockCount: 0, degradedBlockCount: 0 },
    });

    const unsupported: ReportLayoutSpec = {
      ...PURE_NARRATIVE_SPEC,
      elements: PURE_NARRATIVE_SPEC.elements.map(el =>
        el.id === 'note' && el.type === 'narrative' ? { ...el, props: { markdown: '合同还有 99 天到期。' } } : el,
      ),
    };
    expect(failureOf(composeReport(unsupported, turn('t2'), extensions))).toMatchObject({
      error: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER',
      reason: 'unsupported_number',
    });
  });

  it('enforces exact Host-typed identifier and evidence rules on default no-finance DataTable reports', async () => {
    const { store, file, close } = await openStore();
    const extensions = defaultReportExtensions(store);
    const t1 = turn('t1');
    const widgetId = renderDataTable(store, t1, RENEWALS_SNAPSHOT);

    // Refuses uncited identifiers, negative amounts, superstrings, decimals, and unbacked figures (before spending t1's 1-report quota).
    for (const badText of [
      '合同 CTR-1002 还有 5 天到期。',
      '合同 CTR-1001 还有 99 天到期。',
      '扣款 -1001 美元。',
      '合同 CTR-10010 还有 5 天到期。',
      '合同 XCTR-1001 还有 5 天到期。',
      '合同 CTR-1001.5 还有 5 天到期。',
      '合同 CTR-1001% 还有 5 天到期。',
    ]) {
      expect(failureOf(composeReport(dataTableSpec(widgetId, badText), t1, extensions)), badText).toMatchObject({
        error: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER',
        reason: 'unsupported_number',
      });
    }

    // Refuses cross-turn widget reference.
    expect(failureOf(composeReport(dataTableSpec(widgetId, '合同 CTR-1001 还有 5 天到期。'), turn('t2'), extensions))).toMatchObject({
      error: 'REPORT_SPEC_INVALID',
      reason: 'source_ref_other_turn',
    });

    // Refuses unknown columns on compose_report.
    expect(failureOf(composeReport(dataTableSpec(widgetId, '请核对到期合同。', ['contract_id', 'ghost_col']), t1, extensions))).toMatchObject({
      error: 'REPORT_SPEC_INVALID',
      reason: 'source_unknown_column',
    });

    // Refuses model-filled rows on a table element, dynamic_report.v1 specs, and finance kinds on no-finance extensions.
    const okSpec = dataTableSpec(widgetId, '合同 CTR-1001 还有 5 天到期，CTR-2026-01 还有 14 天到期。');
    expect(failureOf(composeReport({
      ...okSpec,
      elements: okSpec.elements.map(el =>
        el.id === 'tbl' ? { ...el, props: { ...el.props, rows: [{ contract_id: 'CTR-1001' }] } } : el,
      ),
    }, t1, extensions))).toMatchObject({ error: 'REPORT_SPEC_INVALID', reason: 'schema' });

    expect(failureOf(composeReport({
      schemaVersion: 'dynamic_report.v1',
      root: 'root',
      elements: [{ id: 'root', type: 'report_root', props: { title: 'Legacy', layout: 'report' }, children: [] }],
      blocks: [],
    }, t1, extensions))).toMatchObject({
      error: 'REPORT_SPEC_INVALID',
      reason: 'schema',
      issues: expect.arrayContaining([
        expect.objectContaining({ pointer: '/schemaVersion', keyword: 'value' }),
      ]),
    });

    const noFinanceUnknown = failureOf(composeReport({
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'No Finance', layout: 'report' }, children: ['b'] },
        { id: 'b', type: 'data_block', props: { sourceId: 's_fin', emphasis: 'primary' } },
      ],
      sources: [{ sourceId: 's_fin', kind: 'metric_compare', binding: { widgetId } }],
    }, t1, extensions));
    expect(noFinanceUnknown).toMatchObject({ error: 'REPORT_SPEC_INVALID', reason: 'source_ref_unknown_kind' });
    expect(noFinanceUnknown?.issues[0]?.message).toContain('data_table');
    expect(noFinanceUnknown?.issues[0]?.message).not.toContain('price_trend');

    // Cited bound identifiers + backed evidence pass.
    expect(composeReport(okSpec, t1, extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });

    // Refuses unknown columns and legacy JSON Pointer ops on patch_report.
    expect(failureOf(patchReport({
      reportId: 'r1',
      baseRev: 1,
      ops: [{ op: 'update_element', elementId: 'tbl', props: { columns: ['contract_id', 'ghost_col'] } }],
    }, turn('t2'), extensions))).toMatchObject({
      error: 'REPORT_SPEC_INVALID',
      reason: 'source_unknown_column',
    });

    expect(failureOf(patchReport({
      reportId: 'r1',
      baseRev: 1,
      ops: [{ op: 'replace', path: '/elements/3/props/markdown', value: 'Legacy patch.' }],
    }, turn('t2'), extensions))).toMatchObject({ error: 'REPORT_PATCH_INVALID' });

    // Element-ID patch reorders columns and updates narrative; survives SQLite reopen and exports identically.
    expect(patchReport({
      reportId: 'r1',
      baseRev: 1,
      ops: [
        { op: 'update_element', elementId: 'tbl', props: { columns: ['days_left', 'contract_id', 'amount'] } },
        { op: 'update_element', elementId: 'note', props: { markdown: '重点跟进 CTR-1001（剩余 5 天）。' } },
      ],
    }, turn('t2'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 2 } });

    close();
    const reopened = HostStore.open(file);
    cleanups.push(() => reopened.close());
    const reopenedExt = defaultReportExtensions(reopened);
    const reopenedRecord = reopened.report(WRITER.id, 'r1')!;
    expect(reopenedRecord.record.rev).toBe(2);
    expect(reopenedRecord.record.hostBoundByComponentId['tbl']?.catalogId).toBe(DATA_CATALOG_ID);

    const surfaceRead = new ReportService({ store: reopened, extensions: reopenedExt, changed: () => {} })
      .read({ botId: WRITER.id, itemKey: 'r1' });
    expect(surfaceRead.rev).toBe(2);
    expect(surfaceRead.surface.kind).toBe('surface');

    const mdFromRecord = reportMarkdown(reopenedRecord);
    const mdFromSurface = reportMarkdown({ spec: surfaceRead.spec, surface: surfaceRead.surface });
    expect(mdFromRecord.markdown).toContain('| Days Left | Contract ID | Amount |');
    expect(mdFromRecord.markdown).toContain('| 5 | CTR-1001 | 120,000 USD |');
    expect(mdFromRecord.markdown).toContain('Renewals API');
    expect(mdFromRecord.markdown).toContain('重点跟进 CTR-1001（剩余 5 天）。');
    expect(mdFromSurface.markdown).toBe(mdFromRecord.markdown);
  });

  it('handles an empty Host-bound DataTable snapshot cleanly across compose, persist, and Markdown export', async () => {
    const { store } = await openStore();
    const extensions = defaultReportExtensions(store);
    const t1 = turn('t1');
    const emptySnapshot: DataTableSnapshot = {
      asOf: '2026-12-10',
      source: { label: 'Renewals API' },
      title: 'Overdue Contracts',
      columns: [
        { key: 'contract_id', label: 'Contract ID', type: 'identifier' },
        { key: 'days_overdue', label: 'Days Overdue', type: 'number' },
      ],
      rows: [],
    };
    const widgetId = renderDataTable(store, t1, emptySnapshot);
    expect(composeReport(dataTableSpec(widgetId, '当前无逾期合同。', ['contract_id', 'days_overdue']), t1, extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });
    const md = reportMarkdown(store.report(WRITER.id, 'r1')!).markdown;
    expect(md).toContain('| Contract ID | Days Overdue |');
    expect(md).toContain('_No rows._');
    expect(md).toContain('Renewals API');
  });

  it('validates declared table columns during non-finance DataTable retry and preserves provenance on valid rerun', async () => {
    const { store, file } = await openStore();
    const initialRetrySnapshot: DataTableSnapshot = {
      asOf: '2026-12-10',
      source: { label: 'Support Desk' },
      title: 'Escalations',
      columns: [
        { key: 'ticket_id', label: 'Ticket', type: 'identifier' },
        { key: 'owner', label: 'Owner', type: 'text' },
        { key: 'sla_hours', label: 'SLA (h)', type: 'number' },
      ],
      rows: [],
    };
    let nextRerun: RerunResult = { kind: 'unavailable' };
    const extensions: ReportExtensions = {
      outlet: hostStoreOutlet(store),
      registry: {
        kindClass: kind => (kind === DATA_TABLE_WIDGET_COMPONENT ? 'host_bound' : undefined),
        sourceOf: source => (typeof (source.binding as { feed?: unknown })?.feed === 'string' ? (source.binding as { feed: string }).feed : undefined),
        resolve: source => {
          const feed = (source.binding as { feed?: unknown })?.feed;
          if (typeof feed !== 'string') return { ok: false, rule: 'source_ref_binding' };
          return {
            ok: true,
            value: {
              source: feed,
              catalogId: DATA_CATALOG_ID,
              component: 'DataTable',
              props: {},
              snapshot: feed === 'primary' ? RENEWALS_SNAPSHOT : initialRetrySnapshot,
              request: { feed },
            },
          };
        },
        rerun: async () => nextRerun,
      },
    };
    const spec: ReportLayoutSpec = {
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'Renewals & Escalations', layout: 'report' }, children: ['primary_tbl', 'retry_tbl', 'note'] },
        { id: 'primary_tbl', type: 'table', props: { sourceId: 's_primary', columns: ['contract_id', 'days_left'], emphasis: 'primary' } },
        { id: 'retry_tbl', type: 'table', props: { sourceId: 's_retry', columns: ['ticket_id', 'owner', 'sla_hours'], emphasis: 'compact' } },
        { id: 'note', type: 'narrative', props: { markdown: '合同 CTR-1001 还有 5 天到期。', citations: ['s_primary'] } },
      ],
      sources: [
        { sourceId: 's_primary', kind: DATA_TABLE_WIDGET_COMPONENT, binding: { feed: 'primary' } },
        { sourceId: 's_retry', kind: DATA_TABLE_WIDGET_COMPONENT, binding: { feed: 'escalations' } },
      ],
    };

    expect(composeReport(spec, turn('t1'), extensions)).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });

    // Place `retry_tbl` (`s_retry`) in a degraded/retryable binding state (matching a partial initial fetch).
    const db = new DatabaseSync(file);
    cleanups.push(() => { db.close(); });
    const row = db.prepare('SELECT record FROM reports WHERE id = 1').get() as { record: string };
    const storedRecord = JSON.parse(row.record) as Record<string, unknown>;
    const bindings = storedRecord.bindings as Record<string, Record<string, unknown>>;
    const statusByComponentId = storedRecord.statusByComponentId as Record<string, string>;
    bindings.s_retry = {
      ...bindings.s_retry,
      status: 'partial',
      attempts: [{ attemptId: 'a1', status: 'partial', digest: bindings.s_retry!.digest }],
    };
    statusByComponentId.retry_tbl = 'partial';
    db.prepare('UPDATE reports SET record = ? WHERE id = 1').run(JSON.stringify(storedRecord));

    const changed = vi.fn();
    const service = new ReportService({ store, extensions, changed });
    const before = store.report(WRITER.id, 'r1')!;
    expect(before.record.statusByComponentId).toEqual({ primary_tbl: 'ready', retry_tbl: 'partial' });

    // Valid DataTableSnapshot missing the declared `sla_hours` column must be refused before commit.
    const missingColumnSnapshot: DataTableSnapshot = {
      asOf: '2026-12-14',
      source: { label: 'Support Desk' },
      title: 'Escalations',
      columns: [
        { key: 'ticket_id', label: 'Ticket', type: 'identifier' },
        { key: 'owner', label: 'Owner', type: 'text' },
      ],
      rows: [{ ticket_id: 'ESC-42', owner: 'Lin' }],
    };
    nextRerun = { kind: 'snapshot', snapshotRoot: missingColumnSnapshot, sourceId: TASK_OBSERVATION_SOURCE };
    await expect(service.retryBlock({ botId: WRITER.id, itemKey: 'r1', componentId: 'retry_tbl' })).rejects.toMatchObject({
      name: 'BridgeError',
      code: 'method_failed',
      message: "The block's new data is not valid",
    });
    expect(store.report(WRITER.id, 'r1')).toEqual(before);
    expect(changed).not.toHaveBeenCalled();

    // Valid DataTableSnapshot containing all declared columns commits rev 2 and preserves provenance & Markdown export.
    const validRerunSnapshot: DataTableSnapshot = {
      asOf: '2026-12-14',
      source: { label: 'Support Desk', ref: 'Region APAC' },
      title: 'Escalations',
      columns: [
        { key: 'ticket_id', label: 'Ticket', type: 'identifier' },
        { key: 'owner', label: 'Owner', type: 'text' },
        { key: 'sla_hours', label: 'SLA (h)', type: 'number' },
      ],
      rows: [{ ticket_id: 'ESC-42', owner: 'Lin', sla_hours: 4 }],
    };
    nextRerun = { kind: 'snapshot', snapshotRoot: validRerunSnapshot, sourceId: TASK_OBSERVATION_SOURCE };
    expect(await service.retryBlock({ botId: WRITER.id, itemKey: 'r1', componentId: 'retry_tbl' })).toEqual({ rev: 2 });
    expect(changed).toHaveBeenCalledOnce();

    const after = store.report(WRITER.id, 'r1')!;
    expect(after.record.rev).toBe(2);
    expect(after.record.statusByComponentId).toEqual({ primary_tbl: 'ready', retry_tbl: 'ready' });
    const surfaceRead = service.read({ botId: WRITER.id, itemKey: 'r1' });
    expect(surfaceRead.summary).toMatchObject({ blockCount: 2, readyBlockCount: 2, degradedBlockCount: 0 });
    const mdFromRecord = reportMarkdown(after).markdown;
    const mdFromSurface = reportMarkdown({ spec: surfaceRead.spec, surface: surfaceRead.surface }).markdown;
    expect(mdFromRecord).toContain('| Ticket | Owner | SLA (h) |');
    expect(mdFromRecord).toContain('| ESC-42 | Lin | 4 |');
    expect(mdFromRecord).toContain('Support Desk (Region APAC) · 2026-12-14');
    expect(mdFromSurface).toBe(mdFromRecord);
  });

  it('keeps fin-ui and @aimpact-inc/fin-ui-spec isolated to optional finance-assembly modules (static + runtime zero-load proof)', async () => {
    const desktopRoot = path.resolve(import.meta.dirname, '../../..');
    const scanDirs = [
      'src/widgets',
      'src/host/genui',
      'src/host/reports',
      'src/host/widgets',
      'nsh-app/src/features/conversation/genui',
    ];
    const allowedFinanceFiles = new Set([
      'src/host/genui/finance-assembly.ts',
      'nsh-app/src/features/conversation/genui/finance-assembly.tsx',
    ]);
    const forbiddenImport = /(?:^|\n)\s*(?:import|export)\b[^;\n]*(?:@aimpact-inc\/fin-ui-spec|['"]fin-ui(?:\/[^'"]*)?['"]|finance-assembly)|\b(?:import|require)\(\s*['"][^'"]*(?:fin-ui|finance-assembly)/;
    const violations: string[] = [];

    async function walk(relDir: string): Promise<void> {
      const entries = await readdir(path.join(desktopRoot, relDir), { withFileTypes: true });
      for (const entry of entries) {
        const rel = `${relDir}/${entry.name}`;
        if (entry.isDirectory()) {
          await walk(rel);
          continue;
        }
        if (!/\.(?:ts|tsx)$/.test(entry.name)) continue;
        if (/\.(?:test|fixture)\.tsx?$/.test(entry.name) || entry.name === 'fixtures.ts') continue;
        if (allowedFinanceFiles.has(rel)) continue;
        const content = await readFile(path.join(desktopRoot, rel), 'utf8');
        if (forbiddenImport.test(content)) violations.push(rel);
      }
    }

    for (const dir of scanDirs) await walk(dir);
    expect(violations).toEqual([]);

    // Fresh Node process with module.registerHooks throwing on any fin-ui / fin-ui-spec resolution.
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'byok-nofin-proof-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const dbFile = path.join(tmp, 'store.sqlite');
    const urls = {
      store: pathToFileURL(path.join(desktopRoot, 'src/host/store/store.ts')).href,
      widgetSvc: pathToFileURL(path.join(desktopRoot, 'src/host/widgets/service.ts')).href,
      defaults: pathToFileURL(path.join(desktopRoot, 'src/host/reports/defaults.ts')).href,
      reportSvc: pathToFileURL(path.join(desktopRoot, 'src/host/reports/service.ts')).href,
      markdown: pathToFileURL(path.join(desktopRoot, 'src/widgets/report-markdown.ts')).href,
    };
    const script = `
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (/fin-ui/.test(specifier)) throw new Error('FORBIDDEN_FIN_UI_SPECIFIER:' + specifier);
          const resolved = nextResolve(specifier, context);
          if (/fin-ui/.test(resolved.url)) throw new Error('FORBIDDEN_FIN_UI_URL:' + resolved.url);
          return resolved;
        },
      });
      const [{ HostStore }, { writeRenderedWidget }, { defaultReportExtensions }, { composeReport, patchReport, ReportService }, { reportMarkdown }] = await Promise.all([
        import(${JSON.stringify(urls.store)}),
        import(${JSON.stringify(urls.widgetSvc)}),
        import(${JSON.stringify(urls.defaults)}),
        import(${JSON.stringify(urls.reportSvc)}),
        import(${JSON.stringify(urls.markdown)}),
      ]);
      const store = HostStore.open(${JSON.stringify(dbFile)});
      store.saveBot({ id: 'writer', name: 'Writer', role: 'Ops', persona: 'Concise.', model: 'pi' });
      const turn = id => ({ bot: 'writer', thread: 'main/writer', turn: id, ordinal: 1, source: 'owner', authority: 'owner', clearedAt: null });
      const ext = defaultReportExtensions(store);
      const snapshot = {
        asOf: '2026-12-10',
        source: { label: 'Renewals API' },
        title: 'Expiring Contracts',
        columns: [
          { key: 'contract_id', label: 'Contract ID', type: 'identifier' },
          { key: 'days_left', label: 'Days Left', type: 'number' },
        ],
        rows: [{ contract_id: 'CTR-1001', days_left: 5 }],
      };
      const w = writeRenderedWidget(store, turn('t1'), { component: 'data_table', props: { title: 'Expiring' }, snapshotRef: { server: 'crm', tool: 'list', input: {} } }, snapshot);
      if (!w.ok) throw new Error('widget:' + JSON.stringify(w));
      const c = composeReport({
        schemaVersion: 'dynamic_report.v2',
        root: 'root',
        elements: [
          { id: 'root', type: 'report_root', props: { title: 'Renewals', layout: 'report' }, children: ['tbl', 'note'] },
          { id: 'tbl', type: 'table', props: { sourceId: 's_renewals', columns: ['contract_id', 'days_left'] } },
          { id: 'note', type: 'narrative', props: { markdown: 'CTR-1001 还有 5 天到期。', citations: ['s_renewals'] } },
        ],
        sources: [{ sourceId: 's_renewals', kind: 'data_table', binding: { widgetId: w.value.id } }],
      }, turn('t1'), ext);
      if (!c.ok) throw new Error('compose:' + JSON.stringify(c));
      const p = patchReport({
        reportId: c.value.id,
        baseRev: 1,
        ops: [{ op: 'update_element', elementId: 'tbl', props: { columns: ['days_left', 'contract_id'] } }],
      }, turn('t2'), ext);
      if (!p.ok) throw new Error('patch:' + JSON.stringify(p));
      const n = composeReport({
        schemaVersion: 'dynamic_report.v2',
        root: 'root',
        elements: [
          { id: 'root', type: 'report_root', props: { title: 'Memo', layout: 'report' }, children: ['note'] },
          { id: 'note', type: 'narrative', props: { markdown: '请核对到期合同。' } },
        ],
        sources: [],
      }, turn('t3'), ext);
      if (!n.ok) throw new Error('narrative:' + JSON.stringify(n));
      store.close();
      const reopened = HostStore.open(${JSON.stringify(dbFile)});
      const svc = new ReportService({ store: reopened, extensions: defaultReportExtensions(reopened), changed: () => {} });
      const read = svc.read({ botId: 'writer', itemKey: c.value.id });
      const md = reportMarkdown({ spec: read.spec, surface: read.surface });
      reopened.close();
      console.log(JSON.stringify({ rev: read.rev, hasReorderedCols: md.markdown.includes('| Days Left | Contract ID |'), pureNarrativeId: n.value.id }));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: desktopRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    expect(JSON.parse(stdout)).toEqual({ rev: 2, hasReorderedCols: true, pureNarrativeId: 'r2' });
  });
});
