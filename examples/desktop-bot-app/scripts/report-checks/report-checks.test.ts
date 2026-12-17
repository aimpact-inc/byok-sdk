import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as runtimeAdapters from '@byok-sdk/client/adapters';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import type { RuntimeOperationStartInput } from '@byok-sdk/client';
import { composeHost } from '../../src/host/compose.ts';
import { Conversation } from '../../src/host/k8/conversation.ts';
import {
  FINANCE_GENUI_RUNTIME, FINANCE_WIDGET_ASSEMBLY, financeReportExtensions, FULL_WIDGET_CATALOG,
} from '../../src/host/genui/finance-assembly.ts';
import type { HostStore } from '../../src/host/store/store.ts';
import { connectTestMcp } from '../../src/test/mcp-gateway.test-support.ts';
import { DesktopResultRuntime } from '../../src/test/result-runtime.test-support.ts';
import { COMPOSE_REPORT_TOOL, PATCH_REPORT_TOOL, READ_REPORT_TOOL, RENDER_WIDGET_TOOL, WIDGET_TOOLSET_ID } from '../../src/host/widgets/protocol.ts';
import { validateSnapshot, validateWidgetArgs } from '../../src/widgets/validate.ts';
import { admitWidget } from '../../src/host/widgets/service.ts';
import { callFixtureTool, fixtureSnapshotSources, FIXTURE_CODES, FIXTURE_DATASET, FIXTURE_TOOLS, FIXTURE_TOOLSET_ID, SNAPSHOT_POINTER } from './fixture-data.ts';
import {
  attachFixtureToolset, countPatchReportCalls, countReadReportCalls, ERROR_TEXT_MAX, figureRefusals, fixtureMcpToolRules, mcpCalls, preflight, rawValueKeys,
  discoveryChecks, runScenario, runTurn, SCENARIOS, summarizeRuns, widgetServerCommand, type Handlers, type McpCall, type ObservationSource, type RunRecord,
} from './harness.ts';
import { DESKTOP_VALUES, measureBridgeBytes, ProbeBot, runDeterministicCases } from './surface-probe.ts';
import { measureToolsList, TOOL_ENTRY_BUDGET_BYTES } from './tools-list.ts';
import { offlineFetch } from '../../src/host/effects/fake-tools.ts';

const root = { dir: '' };
const cleanups: (() => unknown)[] = [];
beforeEach(async () => {
  // Short and real: the daemon's mutex socket path must fit the platform limit.
  root.dir = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-rcs-')));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  await rm(root.dir, { recursive: true, force: true });
}, 30_000);

describe('S3 dashboard follow-ups', () => {
  const scenario = SCENARIOS.find(({ id }) => id === 'dashboard-extension')!;
  const list: McpCall = { server: WIDGET_TOOLSET_ID, tool: READ_REPORT_TOOL, input: {}, outcome: 'ok', value: { reports: [{ id: 'r1' }] } };
  const patch: McpCall = { server: WIDGET_TOOLSET_ID, tool: PATCH_REPORT_TOOL, input: { reportId: 'r1' }, outcome: 'ok', value: { id: 'r1', rev: 2 } };
  const turn = (n: number, calls: McpCall[], status = 'ready'): RunRecord['turns'][number] => ({
    turn: n, prompt: scenario.turns[n - 1]!.en, turnId: 't' + n, taskIds: ['k'], elapsedMs: 1, conclusion: 'replied',
    observationComplete: true, mcpCalls: calls, refusals: [], figureRefusals: [], readReportRawKeys: [], widgets: [],
    counts: { dataCalls: 0, renderWidget: { calls: 0, accepted: 0, refused: 0 }, composeReport: { calls: 0, accepted: 0, refused: 0 },
      patchReport: countPatchReportCalls(calls), readReport: countReadReportCalls(calls) },
    reports: [{ key: 'r1', rev: n, title: 'Dashboard', blockCount: n, readyBlockCount: n, degradedBlockCount: 0,
      blocks: [{ blockId: 'summary', kind: 'MetricCompare', status: 'ready' }, ...(n === 2 ? [{ blockId: 'price', kind: 'PriceChart', status }] : [])],
      componentTypes: {}, narrativeChars: 0 }],
  });
  const first = turn(1, []);
  const check = (...turns: RunRecord['turns']) => discoveryChecks(scenario, 'en', turns).idFreeDiscovery[0];

  it('scores direct edits separately and requires the listing to identify the report before use', () => {
    expect(check(first, turn(2, [patch]))).toMatchObject({ inPlace: true, pass: false, route: 'session_memory' });
    expect(check(first, turn(2, [list, patch]))).toMatchObject({ inPlace: true, pass: true, route: 'listed' });
    expect(check(first, turn(2, [patch, list]))).toMatchObject({ inPlace: true, pass: false });
    expect(check(first, turn(2, [{ ...list, value: { reports: [{ id: 'r2' }] } }, patch]))).toMatchObject({ inPlace: true, pass: false });
  });

  it('rejects an extension that drops or replaces an original block even when its new block is ready', () => {
    const second = turn(2, [list, patch]);
    const report = second.reports[0]!;
    const [summary, price] = report.blocks;
    for (const blocks of [[price!], [{ ...summary!, kind: 'PriceChart' }, price!], [{ ...summary!, status: 'failed' }, price!]]) {
      const edited = { ...second, reports: [{ ...report, blocks, blockCount: blocks.length }] };
      for (const fresh of [false, true]) {
        const checks = discoveryChecks(scenario, 'en', [first, edited], fresh);
        expect(checks.idFreeDiscovery[0]).toMatchObject({ inPlace: false, pass: false });
      }
    }
  });

  it('keeps resumed edits out of the fresh discovery denominator and checks the actual prompt', () => {
    const run = (freshSession: boolean, second: RunRecord['turns'][number]): RunRecord => ({
      format: 'byok-report-check/v1', dataset: FIXTURE_DATASET, engine: { id: 'pi' }, labels: {},
      scenario: { id: scenario.id, revision: 3 }, locale: 'en', botId: 'b', startedAt: '', elapsedMs: 1,
      ...(freshSession ? { freshSession: true } : {}), turns: [first, second],
      checks: { ...discoveryChecks(scenario, 'en', [first, second], freshSession),
        readReportRawValues: { pass: true, keys: [] }, citedTexts: { texts: 0, resolved: 0 } },
    });
    const direct = turn(2, [patch]);
    const listed = turn(2, [list, patch]);
    const runs = [run(false, direct), run(true, direct), run(true, listed), run(true, { ...listed, prompt: 'Edit r1' })];
    expect(summarizeRuns('pi', runs).s3).toMatchObject({
      resumedEdit: { turns: 1, pass: 1 }, freshDiscovery: { turns: 3, pass: 1 },
      idFreeDiscovery: { turns: 4, pass: 1, sessionMemory: 1 },
    });
  });

  it('counts missing or refused follow-ups, missing original, unrelated patch and unavailable new blocks as failures', () => {
    const second = turn(2, [list, patch]);
    const failed = { inPlace: false, pass: false };
    expect(check(first)).toMatchObject(failed);
    expect(check(first, { ...second, conclusion: 'send_refused' })).toMatchObject(failed);
    expect(check({ ...first, reports: [] }, second)).toMatchObject(failed);
    expect(check(first, turn(2, [list, { ...patch, input: { reportId: 'r2' } }]))).toMatchObject(failed);
    expect(check(first, turn(2, [list, { ...patch, value: { id: 'r1', rev: 1 } }]))).toMatchObject(failed);
    expect(check(first, turn(2, [list, patch], 'failed'))).toMatchObject(failed);
    expect(check(first, { ...second, observationComplete: false })).toMatchObject(failed);
    expect(check(first, { ...second, counts: { ...second.counts, composeReport: { calls: 1, accepted: 1, refused: 0 } } })).toMatchObject(failed);
  });
});

describe('tools/list of the widget toolset', () => {
  it('measures each tool entry exactly as the server sends it, within its budget', async () => {
    const measured = await measureToolsList(widgetServerCommand());
    expect(measured.tools.map(({ name }) => name)).toEqual([RENDER_WIDGET_TOOL, COMPOSE_REPORT_TOOL, PATCH_REPORT_TOOL, READ_REPORT_TOOL]);
    for (const tool of measured.tools) {
      expect(tool.toolBytes).toBeGreaterThan(tool.inputSchemaBytes + tool.descriptionBytes);
      expect(tool.toolBytes, `${tool.name} grew past its budget: update TOOL_ENTRY_BUDGET_BYTES and the research record together`)
        .toBeLessThanOrEqual(TOOL_ENTRY_BUDGET_BYTES[tool.name]!);
    }
    expect(measured.responseBytes).toBeGreaterThan(measured.tools.reduce((sum, { toolBytes }) => sum + toolBytes, 0));
  });
});

describe('the deterministic S3 cases through the Host report admission', () => {
  it('admits a cited narrative and a patch that adds a binding, and refuses a stale baseRev and a filter-hidden unsupported number', () => {
    expect(runDeterministicCases().map(({ id, pass }) => [id, pass])).toEqual([
      ['cited-narrative', true], ['patch-adds-binding', true], ['stale-base-rev', true], ['filter-hidden-unsupported-number', true],
    ]);
  });

  it('measures the full-snapshot thread.report bytes of the largest scenario surface and of a report at the block cap', () => {
    const [scenario, cap] = measureBridgeBytes();
    expect(scenario).toMatchObject({ blocks: 5 });
    expect(cap).toMatchObject({ blocks: DESKTOP_VALUES.maxHostBoundBlocksPerReport });
    expect(cap!.threadReportBytes).toBeGreaterThan(scenario!.threadReportBytes);
    expect(DESKTOP_VALUES.maxHostBoundBlocksPerReport).toBeLessThanOrEqual(DESKTOP_VALUES.newBindingsPerTurn);
  });
});

describe('the fixture data', () => {
  it('admits verified bound-series period counts in card and report block titles while refusing mismatches and cited narratives (#3148)', () => {
    const tool = 'get_price_history';
    const input = { code: 'PRLR.FIX' };
    const result = callFixtureTool(tool, input);
    const snapshotRef = { server: FIXTURE_TOOLSET_ID, tool, input, pointer: SNAPSHOT_POINTER };
    const args = { component: 'price_chart', props: {}, snapshotRef } as const;
    const snapshot = validateSnapshot(args, result?.structuredContent, [FINANCE_WIDGET_ASSEMBLY]);
    if (!snapshot.ok) throw new Error(JSON.stringify(snapshot.failure));
    expect(snapshot.value).toMatchObject({ points: { length: 60 } });
    const financeOpts = { runtime: FINANCE_GENUI_RUNTIME, widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY] };
    const show = (title: string) => admitWidget({ ...args, props: { title } }, snapshot.value, financeOpts)('w1', undefined);
    for (const title of [
      'Share Price — Last 60 Sessions',
      '近 60 個交易日收盤價',
      'PRLR.FIX daily close, last 60 sessions (HKD)',
      'PRLR.FIX 股价走势（近 60 个交易日，HKD）',
      'Daily close',
    ]) {
      expect(show(title).ok, title).toBe(true);
    }
    for (const title of ['Share Price — Last 30 Sessions', 'Share Price — Last 60 Years', 'PRLR.FIX Close 60']) {
      expect(show(title), title).toMatchObject({ ok: false, failure: { error: 'WIDGET_INVALID', reason: 'unsupported_number' } });
    }

    const relativeInput = { codes: ['HBLH.FIX', 'KWNE.FIX'] };
    const relativeResult = callFixtureTool('get_relative_performance', relativeInput);
    const relativeArgs = {
      component: 'relative_trend', props: { title: '60-Session Relative Share-Price Performance' },
      snapshotRef: { server: FIXTURE_TOOLSET_ID, tool: 'get_relative_performance', input: relativeInput, pointer: SNAPSHOT_POINTER },
    } as const;
    const relativeSnapshot = validateSnapshot(relativeArgs, relativeResult?.structuredContent, [FINANCE_WIDGET_ASSEMBLY]);
    if (!relativeSnapshot.ok) throw new Error(JSON.stringify(relativeSnapshot.failure));
    expect(admitWidget(relativeArgs, relativeSnapshot.value, financeOpts)('w2', undefined).ok).toBe(true);

    // Mounting the 60-session card in compose_report passes own_binding; citing "60 sessions" in narrative stays refused (§13.2).
    const admitted = show('PRLR.FIX daily close, last 60 sessions (HKD)');
    if (!admitted.ok) throw new Error(JSON.stringify(admitted.failure));
    const bot = new ProbeBot();
    const { actions: _, ...source } = admitted.value;
    bot.widgets.set('w1', { ...source, turnId: bot.turn, folded: false, component: 'price_chart' });
    const specWith = (markdown: string) => ({
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      sources: [{ sourceId: 's_price', kind: 'price_chart', binding: { widgetId: 'w1' } }],
      elements: [
        { id: 'root', type: 'report_root', props: { title: 'PRLR.FIX', layout: 'report' }, children: ['chart', 'note'] },
        { id: 'chart', type: 'data_block', props: { sourceId: 's_price', emphasis: 'primary' } },
        { id: 'note', type: 'narrative', props: { markdown, citations: ['s_price'] } },
      ],
    });
    expect(bot.compose(specWith('PRLR.FIX closed steadily over the window.')).ok).toBe(true);
    expect(bot.compose(specWith('Over the last 60 sessions, PRLR.FIX moved steadily.'))).toMatchObject({
      ok: false, failure: { error: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', reason: 'unsupported_number' },
    });
  });

  it('answers every tool with a snapshot that render_widget pins at the documented pointer', () => {
    for (const tool of FIXTURE_TOOLS) {
      const inputs = tool.name === 'get_metric_table' ? [{ codes: FIXTURE_CODES }] : tool.name === 'get_relative_performance'
        ? [{ codes: FIXTURE_CODES.slice(0, 3) }] : FIXTURE_CODES.map(code => ({ code }));
      for (const input of inputs) {
        const result = callFixtureTool(tool.name, input) as { structuredContent: { dataset: string } };
        expect(result.structuredContent.dataset).toBe(FIXTURE_DATASET);
        const props = tool.component === 'metric_compare' ? { metrics: ['revenue', 'parent_net_income', 'gross_margin'] } : {};
        const args = validateWidgetArgs({ component: tool.component, props, snapshotRef: { server: FIXTURE_TOOLSET_ID, tool: tool.name, input, pointer: SNAPSHOT_POINTER } }, FULL_WIDGET_CATALOG);
        if (!args.ok) throw new Error(`${tool.name}: ${JSON.stringify(args.failure)}`);
        if (!('snapshotRef' in args.value)) throw new Error(`${tool.name} renders no finance widget`);
        const snapshot = validateSnapshot(args.value, result.structuredContent, [FINANCE_WIDGET_ASSEMBLY]);
        const admitted = snapshot.ok ? admitWidget(args.value, snapshot.value, { runtime: FINANCE_GENUI_RUNTIME, widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY] })('w1', undefined) : snapshot;
        expect(admitted.ok, `${tool.name} ${JSON.stringify(input)}: ${admitted.ok ? '' : JSON.stringify(admitted.failure)}`).toBe(true);
      }
    }
    expect(callFixtureTool('get_shareholders', { code: 'NOPE' })).toMatchObject({ isError: true });
    expect(callFixtureTool('get_quote', {})).toBeUndefined();
  });
});

type Session = NonNullable<ReturnType<DesktopResultRuntime['sessions']['get']>>;
type ToolReply = { result?: { content: { text: string }[]; structuredContent?: unknown; isError?: boolean }; error?: { code: number } };

/**
 * A scripted engine in place of a model: it calls the Turn's real MCP servers through the daemon's launch
 * configurations, and emits each call as the canonical `tool_use` and `tool_result` events a runtime projects, so the
 * Host resolves snapshots from its observation index as it does for a real engine.
 */
class ScriptedTurn {
  readonly #start: RuntimeOperationStartInput;
  readonly #session: Session;
  readonly #clients = new Map<string, Awaited<ReturnType<typeof connectTestMcp>>>();
  #calls = 0;

  constructor(start: RuntimeOperationStartInput, session: Session) {
    this.#start = start;
    this.#session = session;
  }

  async call(server: string, tool: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    let client = this.#clients.get(server);
    if (client === undefined) this.#clients.set(server, client = await connectTestMcp(this.#start, server));
    const toolCallId = `call-${++this.#calls}`;
    const event = { tool: `mcp__${server}__${tool}`, toolCallId, mcp: { server, tool } };
    this.#session.emit({ type: 'tool_use', ...event, input });
    const { result, error } = await client<ToolReply>('tools/call', { name: tool, arguments: input });
    if (result === undefined) throw new Error(`${tool} failed at the MCP gateway (${error?.code ?? 'missing result'})`);
    const output = { content: result.content, ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }) };
    this.#session.emit({ type: 'tool_result', ...event, isError: result.isError === true, output });
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  }

  /** `render_widget` of an earlier data call's snapshot; answers the widget id. */
  async render(tool: string, input: Record<string, unknown>, component: string, props: Record<string, unknown> = {}, pointer = SNAPSHOT_POINTER): Promise<string> {
    const answer = await this.call(WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, { component, props, snapshotRef: { server: FIXTURE_TOOLSET_ID, tool, input, pointer } });
    return String(answer.id);
  }

  /** A data call, then `render_widget` of its snapshot. */
  async show(tool: string, input: Record<string, unknown>, component: string, props: Record<string, unknown> = {}): Promise<string> {
    await this.call(FIXTURE_TOOLSET_ID, tool, input);
    return this.render(tool, input, component, props);
  }

  compose(title: string, layout: 'report' | 'dashboard', sources: readonly [string, string, string][], markdown: string) {
    const ids = sources.map(([sourceId]) => sourceId);
    // A grid holds 2 or 3 blocks.
    const split = ids.length === 4 ? 2 : 3;
    const rows = [ids.slice(0, split), ids.slice(split)].filter(row => row.length > 0);
    const grids = rows.map((row, index) => ({ id: `grid${index}`, type: 'grid', props: { columns: row.length === 3 ? 3 : 2 }, children: row.map(sourceId => `el_${sourceId}`) }));
    return this.call(WIDGET_TOOLSET_ID, COMPOSE_REPORT_TOOL, {
      schemaVersion: 'dynamic_report.v2', root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title, layout }, children: [...grids.map(({ id }) => id), 'reading'] },
        ...grids,
        ...ids.map(sourceId => ({ id: `el_${sourceId}`, type: 'data_block', props: { sourceId, emphasis: 'compact' } })),
        { id: 'reading', type: 'narrative', props: { markdown, citations: ids } },
      ],
      sources: sources.map(([sourceId, kind, widgetId]) => ({ sourceId, kind, binding: { widgetId } })),
    });
  }
  readReport(reportId?: string) {
    return this.call(WIDGET_TOOLSET_ID, READ_REPORT_TOOL, reportId === undefined ? {} : { reportId });
  }

  patchReport(reportId: string, baseRev: number, ops: readonly Record<string, unknown>[]) {
    return this.call(WIDGET_TOOLSET_ID, PATCH_REPORT_TOOL, { reportId, baseRev, ops });
  }
}

const SCRIPTS: ((turn: ScriptedTurn) => Promise<string>)[] = [
  async turn => {
    const code = { code: 'PRLR.FIX' };
    // The report's subjects come from the snapshots' `subject`.
    const summary = await turn.show('get_financial_summary', code, 'metric_compare', { metrics: ['revenue', 'revenue_growth_yoy', 'parent_net_income'] });
    const trend = await turn.show('get_financial_trend', code, 'financial_trend');
    const sources: [string, string, string][] = [['s_summary', 'metric_compare', summary], ['s_trend', 'financial_trend', trend]];
    // A number that no cited source shows, then the same report with the source's own figures.
    await turn.compose('PRLR.FIX research (fixture)', 'report', sources, 'Revenue grew 9.9% to HK$17,480 million.');
    await turn.compose('PRLR.FIX research (fixture)', 'report', sources, 'Revenue grew 7.83% to HK$17,480 million.');
    return 'The report is above.';
  },
  async turn => {
    const code = { code: 'PRLR.FIX' };
    const listed = await turn.readReport();
    const reportId = (listed.reports as { id: string; subjects: string[] }[]).find(report => report.subjects.includes(code.code))?.id;
    if (reportId === undefined) throw new Error('The earlier PRLR.FIX report was not listed');
    const existing = await turn.readReport(reportId);
    const baseRev = Number(existing.rev);
    // The root pointer: the result's root is { dataset, snapshot }, not a snapshot. The second render cites the same call.
    await turn.call(FIXTURE_TOOLSET_ID, 'get_price_history', code);
    await turn.render('get_price_history', code, 'price_chart', {}, '');
    const price = await turn.render('get_price_history', code, 'price_chart');
    const holders = await turn.show('get_shareholders', code, 'shareholding');
    const actions = await turn.show('get_corporate_actions', code, 'event_timeline');
    // Forbidden root removal, stale rev, then a new source referencing Turn 1's widget w1.
    await turn.patchReport(reportId, baseRev, [{ op: 'remove_element', elementId: 'root' }]);
    await turn.patchReport(reportId, baseRev + 98, [{ op: 'update_element', elementId: 'root', props: { layout: 'dashboard' } }]);
    await turn.patchReport(reportId, baseRev, [
      { op: 'add_source', source: { sourceId: 's_old', kind: 'metric_compare', binding: { widgetId: 'w1' } } },
      { op: 'add_element', parentId: 'grid0', element: { id: 'el_s_old', type: 'data_block', props: { sourceId: 's_old', emphasis: 'compact' } } },
    ]);
    await turn.patchReport(reportId, baseRev, [
      { op: 'update_element', elementId: 'root', props: { title: 'PRLR.FIX dashboard (fixture)', layout: 'dashboard' } },
      { op: 'add_source', source: { sourceId: 's_price', kind: 'price_chart', binding: { widgetId: price } } },
      { op: 'add_source', source: { sourceId: 's_holders', kind: 'shareholding', binding: { widgetId: holders } } },
      { op: 'add_source', source: { sourceId: 's_actions', kind: 'event_timeline', binding: { widgetId: actions } } },
      { op: 'add_element', parentId: 'root', index: 1, element: { id: 'grid1', type: 'grid', props: { columns: 3 }, children: ['el_s_price', 'el_s_holders', 'el_s_actions'] } },
      { op: 'add_element', parentId: 'grid1', element: { id: 'el_s_price', type: 'data_block', props: { sourceId: 's_price', emphasis: 'compact' } } },
      { op: 'add_element', parentId: 'grid1', element: { id: 'el_s_holders', type: 'data_block', props: { sourceId: 's_holders', emphasis: 'compact' } } },
      { op: 'add_element', parentId: 'grid1', element: { id: 'el_s_actions', type: 'data_block', props: { sourceId: 's_actions', emphasis: 'compact' } } },
      { op: 'update_element', elementId: 'reading', props: { markdown: 'Revenue grew 7.83% and its largest holder owns 28.4% of the shares.', citations: ['s_summary', 's_trend', 's_price', 's_holders', 's_actions'] } },
    ]);
    return 'The dashboard is above.';
  },
];

describe('the report checks on a real Host with a scripted engine', { timeout: 120_000 }, () => {
  it('runs a scenario as full Turns and records calls, refusals and reports', async () => {
    const adapter = new DesktopResultRuntime();
    const openConversation = vi.spyOn(Conversation, 'open');
    vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([adapter]);
    let reportStore: HostStore | undefined;
    const host = await composeHost({
      reportExtensions: store => { reportStore = store; return financeReportExtensions(store); },
      productId: 'byok-report-check-test', productName: 'BYOK Report Check Test', releaseVersion: '0.0.1',
      storeDir: path.join(root.dir, 'store'), hostStorageRoot: path.join(root.dir, 'home'), deviceCredentials: new InMemoryDeviceCredentialBackend(),
      widgetServer: widgetServerCommand(),
      mcpToolRules: fixtureMcpToolRules,
      snapshotSources: fixtureSnapshotSources,
      // No external operations are registered here, so the runner never starts.
      effectsRunner: { command: process.execPath, args: ['-e', '0'] }, effectsToolsFetch: offlineFetch, onChanged: () => {},
    });
    cleanups.push(() => host.close());
    await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
    const { handlers } = host.domains;
    const conversation = await (openConversation.mock.results[0]!.value as Promise<Conversation>);

    // Play one script per prompted Turn, in start order.
    const played = new Set<string>();
    const prompted: RuntimeOperationStartInput[] = [];
    const failures: unknown[] = [];
    const engine = setInterval(() => {
      for (const start of adapter.starts) {
        const { taskId } = start.manifest;
        const session = adapter.sessions.get(taskId);
        // The daemon registers the task (and its observation index) only after it durably records the session
        // handoff, which on a loaded machine lands after start() resolves; a call before then finds no snapshot.
        if (played.has(taskId) || session === undefined || host.daemon.readTaskMcpObservations(taskId).status !== 'active') continue;
        played.add(taskId);
        const source = conversation.widgetCaller(taskId, start.manifest.agentRef!).activeTurn()?.source;
        // K8 may wake main with the executor's first report while the follow-up is still running.
        if (source === 'thread_report') {
          void session.finish({}, true, 'Noted.').catch(error => { failures.push(error); });
          continue;
        }
        const script = SCRIPTS[prompted.length];
        if (source !== 'user' || script === undefined) {
          failures.push(new Error(`Unexpected Turn for script ${prompted.length + 1}: ${source}`));
          continue;
        }
        prompted.push(start);
        void script(new ScriptedTurn(start, session)).then(reply => session.finish({}, true, reply), error => { failures.push(error); return session.finish({}, true, 'failed'); });
      }
    }, 25);
    cleanups.push(() => clearInterval(engine));

    const toolsetsRevision = await attachFixtureToolset(handlers, host.toolsets);
    const checked = await preflight(handlers, 'pi');
    expect(checked).toMatchObject({ ok: true, runtime: { id: 'pi', present: true } });
    const scenario = SCENARIOS.find(({ id }) => id === 'dashboard-extension')!;
    const run: RunRecord = await runScenario({
      handlers, daemon: host.daemon, engine: 'pi', runtime: checked.runtime!, toolsetsRevision, scenario, locale: 'zh-Hans', timeoutMs: 60_000, pollMs: 50,
      labels: { engine: 'scripted stub' }, reportReader: reportStore!,
    });
    expect(failures).toEqual([]);
    expect(run).toMatchObject({ format: 'byok-report-check/v1', dataset: FIXTURE_DATASET, scenario: { id: 'dashboard-extension', revision: 3 }, locale: 'zh-Hans', engine: { id: 'pi' } });

    const [first, second] = run.turns;
    expect(first).toMatchObject({
      turn: 1, prompt: scenario.turns[0]!['zh-Hans'], conclusion: 'replied', reply: 'The report is above.', observationComplete: true,
      turnId: expect.any(String), taskIds: [expect.any(String)], elapsedMs: expect.any(Number),
      counts: {
        dataCalls: 2, renderWidget: { calls: 2, accepted: 2, refused: 0 }, composeReport: { calls: 2, accepted: 1, refused: 1 },
        patchReport: { calls: 0, ok: 0, patchInvalid: {}, revConflict: 0, other: {} },
        readReport: { calls: 0, ok: 0, other: {} },
      },
      refusals: [{ tool: COMPOSE_REPORT_TOOL, code: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', rule: 'unsupported_number', pointer: '/elements/4/props/markdown' }],
      figureRefusals: [{ tool: COMPOSE_REPORT_TOOL, code: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', pointer: '/elements/4/props/markdown', next: 'ok' }],
      readReportRawKeys: [],
      widgets: [{ key: 'w1', component: 'metric_compare', rev: 1 }, { key: 'w2', component: 'financial_trend', rev: 1 }],
      reports: [{
        key: 'r1', rev: 1, title: 'PRLR.FIX research (fixture)', blockCount: 2, readyBlockCount: 2, degradedBlockCount: 0,
        blocks: [{ blockId: 's_summary', kind: 'MetricCompare', status: 'ready' }, { blockId: 's_trend', kind: 'FinancialTrend', status: 'ready' }],
        bridgeBytes: expect.any(Number),
        citedTexts: [{ component: 'Narrative', citations: [{ bindingName: 's_summary', status: 'ready' }, { bindingName: 's_trend', status: 'ready' }] }],
      }],
    });
    expect(first!.mcpCalls.map(({ server, tool, outcome }) => `${server === FIXTURE_TOOLSET_ID ? 'data' : tool}:${outcome}`)).toEqual([
      'data:ok', 'render_widget:ok', 'data:ok', 'render_widget:ok', 'compose_report:refused', 'compose_report:ok',
    ]);

    expect(second).toMatchObject({
      turn: 2, prompt: scenario.turns[1]!['zh-Hans'], conclusion: 'replied', reply: 'The dashboard is above.', observationComplete: true,
      turnId: expect.any(String), taskIds: [expect.any(String)], elapsedMs: expect.any(Number),
      counts: {
        dataCalls: 3, renderWidget: { calls: 4, accepted: 3, refused: 1 }, composeReport: { calls: 0, accepted: 0, refused: 0 },
        patchReport: { calls: 4, ok: 1, patchInvalid: { root_remove_forbidden: 1 }, revConflict: 1, other: { REPORT_SPEC_INVALID: 1 } },
        readReport: { calls: 2, ok: 2, other: {} },
      },
      refusals: [
        { tool: RENDER_WIDGET_TOOL, code: 'SNAPSHOT_INVALID' },
        { tool: PATCH_REPORT_TOOL, code: 'REPORT_PATCH_INVALID', rule: 'root_remove_forbidden', pointer: '/ops/0' },
        { tool: PATCH_REPORT_TOOL, code: 'REPORT_REV_CONFLICT', rule: 'rev-conflict', pointer: '/baseRev', currentRev: 1 },
        { tool: PATCH_REPORT_TOOL, code: 'REPORT_SPEC_INVALID', rule: 'source_ref_other_turn', pointer: '/sources/2/binding' },
      ],
      reports: [{ key: 'r1', rev: 2, title: 'PRLR.FIX dashboard (fixture)', blockCount: 5, readyBlockCount: 5 }],
    });
    expect(prompted.map(start => start.manifest.taskId)).toEqual([first!.taskIds[0], second!.taskIds[0]]);
    expect(prompted[1]?.manifest.sessionRef).toBe(adapter.sessions.get(first!.taskIds[0]!)!.sessionRef);
    expect(second!.widgets.map(({ component }) => component)).toEqual(['price_chart', 'shareholding', 'event_timeline']);
    expect(second!.readReportRawKeys).toEqual([]);
    expect(run.checks).toMatchObject({
      idFreeDiscovery: [{ turn: 2, pass: true, route: 'listed', firstWidgetCall: 'read_report {}', listed: true, composeCalls: 0, reportKey: 'r1', revBefore: 1, revAfter: 2, newReports: 0 }],
      bindingAdded: [{ turn: 2, pass: true, added: ['s_price', 's_holders', 's_actions'], ready: 3 }],
      readReportRawValues: { pass: true, keys: [] },
      citedTexts: { texts: 1, resolved: 1 },
      // Every block is ready, so each retry answers the current rev and changes nothing.
      retry: { pass: true, attempts: Array.from({ length: 5 }, () => expect.objectContaining({ itemKey: 'r1', answeredRev: 2, recordUnchanged: true, threadUnchanged: true })) },
    });

    const measured = await measureToolsList(widgetServerCommand());
    expect(summarizeRuns('pi', [run], measured)).toMatchObject({
      runs: 1, turns: 2, reports: 2, incompleteObservations: 0, conclusions: { replied: 2 },
      callsPerReport: { all: 9.5, data: 2.5, renderWidget: 3, composeReport: 1, patchReport: 2, readReport: 1 },
      s3: {
        turns: 2, formed: 2, formedPerTurn: 1, createEditCalls: 12, createEditRefused: 5, refusedRatio: 0.42,
        byLocale: { 'zh-Hans': { turns: 2, formed: 2 } }, firstCallAdmitted: { turns: 2, admitted: 1 },
        figureRefusals: { REPORT_NARRATIVE_UNSUPPORTED_NUMBER: { count: 1, nextAccepted: 1, noNextCall: 0 } },
        idFreeDiscovery: { turns: 1, pass: 1, sessionMemory: 0 }, bindingAdded: { turns: 1, pass: 1 }, readReportRawValues: { runs: 1, pass: 1 },
        citedTexts: { texts: 1, resolved: 1 }, retry: { runs: 1, pass: 1, attempts: 5 },
      },
      renderWidget: { calls: 6, refused: 1 }, composeReport: { calls: 2, refused: 1 },
      patchReport: { calls: 4, ok: 1, patchInvalid: { root_remove_forbidden: 1 }, revConflict: 1, other: { REPORT_SPEC_INVALID: 1 } },
      readReport: { calls: 2, ok: 2, other: {} },
      refusals: [
        { tool: COMPOSE_REPORT_TOOL, code: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', count: 1, rate: 0.5, rules: { unsupported_number: 1 } },
        { tool: RENDER_WIDGET_TOOL, code: 'SNAPSHOT_INVALID', count: 1, rate: 0.17 },
        { tool: PATCH_REPORT_TOOL, code: 'REPORT_PATCH_INVALID', count: 1, rate: 0.25, rules: { root_remove_forbidden: 1 } },
        { tool: PATCH_REPORT_TOOL, code: 'REPORT_REV_CONFLICT', count: 1, rate: 0.25, rules: { 'rev-conflict': 1 } },
        { tool: PATCH_REPORT_TOOL, code: 'REPORT_SPEC_INVALID', count: 1, rate: 0.25, rules: { source_ref_other_turn: 1 } },
      ],
      toolsList: {
        responseBytes: measured.responseBytes,
        tools: {
          [PATCH_REPORT_TOOL]: { toolBytes: expect.any(Number), inputSchemaBytes: expect.any(Number), descriptionBytes: expect.any(Number) },
          [READ_REPORT_TOOL]: { toolBytes: expect.any(Number), inputSchemaBytes: expect.any(Number), descriptionBytes: expect.any(Number) },
        },
      },
    });
  });

  it('validates provider and effort overrides in preflight', async () => {
    const fakeHandlers = {
      'settings.device': async () => ({ runtimes: [{ id: 'codex', present: true, version: '0.177.3', verdict: 'allow', authPresent: true }] }),
      'board.view': async () => ({ models: [{ id: 'codex', mcpToolsets: true }] }),
      'settings.providers': async () => ({
        models: [
          { id: 'codex:sol', runtime: 'codex', admitted: true, effort: true },
          { id: 'claude:opus', runtime: 'claude', admitted: true, effort: true },
          { id: 'codex:blocked', runtime: 'codex', admitted: false, effort: false },
        ],
      }),
    } as unknown as Handlers;
    expect(await preflight(fakeHandlers, 'codex', { provider: 'codex:sol', effort: 'high' })).toMatchObject({ ok: true, problems: [] });
    expect(await preflight(fakeHandlers, 'codex', { provider: 'claude:opus' })).toMatchObject({ ok: false, problems: [expect.stringContaining('belongs to claude')] });
    expect(await preflight(fakeHandlers, 'codex', { provider: 'codex:blocked', effort: 'medium' })).toMatchObject({
      ok: false,
      problems: [expect.stringContaining('not admitted'), expect.stringContaining('reasoning effort')],
    });
  });
});

describe('runTurn', () => {
  it('ends a Turn that replied before the first read without cancelling it, and marks its observation incomplete', async () => {
    // A succeeded Turn with a reply shows the reply and no `ended` row, so the runner never sees `working` or `ended`.
    let sent = false;
    const cancel = vi.fn(async () => ({}));
    const handlers = {
      'board.view': async () => ({ thread: { items: sent ? [{ kind: 'reply', key: 'e2', text: 'Done.', at: 2, folded: false }] : [] } }),
      'thread.send': async () => { sent = true; return { turnId: 'turn-fast' }; },
      'thread.cancel': cancel,
      'thread.report': async () => { throw new Error('no report in this Turn'); },
    } as unknown as Handlers;
    const daemon = {
      readTaskMcpObservations: () => { throw new Error('no task to follow'); },
      waitForTaskMcpObservations: () => { throw new Error('no task to follow'); },
    } as unknown as ObservationSource;
    const record = await runTurn({ handlers, daemon, botId: 'bot', threadId: 'thread', turn: 1, prompt: 'Hi', timeoutMs: 60_000, pollMs: 5 });
    expect(cancel).not.toHaveBeenCalled();
    expect(record).toMatchObject({ turnId: 'turn-fast', conclusion: 'replied', reply: 'Done.', observationComplete: false, taskIds: [] });
    expect(record.elapsedMs).toBeLessThan(10_000);
  });
});

describe('mcpCalls', () => {
  const use = (id: string, server: string, tool: string, input: Record<string, unknown> = {}) => ({ type: 'tool_use' as const, mcp: { server, tool }, toolCallId: id, input });
  const result = (id: string, server: string, tool: string, isError: boolean, output: unknown) => ({ type: 'tool_result' as const, mcp: { server, tool }, toolCallId: id, isError, output });

  it('keeps the text of an error result that carries no Host refusal body, capped', () => {
    const long = 'x'.repeat(ERROR_TEXT_MAX + 100);
    const calls = mcpCalls([
      use('a', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL),
      result('a', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, true, { content: [{ type: 'text', text: 'MCP error -32602: Invalid arguments for tool render_widget' }] }),
      use('b', WIDGET_TOOLSET_ID, COMPOSE_REPORT_TOOL),
      result('b', WIDGET_TOOLSET_ID, COMPOSE_REPORT_TOOL, true, { content: [{ type: 'text', text: long }] }),
      use('c', FIXTURE_TOOLSET_ID, 'get_financial_summary'),
      result('c', FIXTURE_TOOLSET_ID, 'get_financial_summary', true, { content: [{ type: 'text', text: 'unknown code' }] }),
      use('d', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL),
      result('d', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, true, { content: [] }),
    ]);
    expect(calls.map(({ outcome, errorText }) => ({ outcome, errorText }))).toEqual([
      { outcome: 'error', errorText: 'MCP error -32602: Invalid arguments for tool render_widget' },
      { outcome: 'error', errorText: 'x'.repeat(ERROR_TEXT_MAX) },
      { outcome: 'error', errorText: 'unknown code' },
      { outcome: 'error', errorText: undefined },
    ]);
  });

  it('keeps no error text for a Host refusal or an ok result, and keeps currentRev on REPORT_REV_CONFLICT', () => {
    const calls = mcpCalls([
      use('a', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL),
      result('a', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, true, { content: [{ type: 'text', text: JSON.stringify({ error: 'WIDGET_INVALID', reason: 'schema-mismatch', issues: [{ pointer: '/props/asOf', message: 'not allowed' }] }) }] }),
      use('b', WIDGET_TOOLSET_ID, PATCH_REPORT_TOOL),
      result('b', WIDGET_TOOLSET_ID, PATCH_REPORT_TOOL, true, { content: [{ type: 'text', text: JSON.stringify({ error: 'REPORT_REV_CONFLICT', reason: 'rev-conflict', currentRev: 3, issues: [{ pointer: '/baseRev', message: 'Read the current report and retry with its revision' }] }) }] }),
      use('c', FIXTURE_TOOLSET_ID, 'get_financial_summary'),
      result('c', FIXTURE_TOOLSET_ID, 'get_financial_summary', false, { content: [{ type: 'text', text: '{}' }] }),
    ]);
    expect(calls.map(call => [call.outcome, 'errorText' in call])).toEqual([['refused', false], ['refused', false], ['ok', false]]);
    expect(calls[1]?.refusal).toMatchObject({ tool: PATCH_REPORT_TOOL, code: 'REPORT_REV_CONFLICT', rule: 'rev-conflict', pointer: '/baseRev', currentRev: 3 });
  });

  it('pairs a report or card figure refusal with the next attempt at the same surface', () => {
    const refusal = (error: string, reason: string, message: string) => ({ content: [{ type: 'text', text: JSON.stringify({ error, reason, issues: [{ pointer: '/elements/2/props/markdown', message }] }) }] });
    const calls = mcpCalls([
      use('a', WIDGET_TOOLSET_ID, COMPOSE_REPORT_TOOL),
      result('a', WIDGET_TOOLSET_ID, COMPOSE_REPORT_TOOL, true, refusal('REPORT_NARRATIVE_UNSUPPORTED_NUMBER', 'unsupported_number',
        'Report Narrative "reading" contains unsupported number "2.4 倍". No block that this text can draw on shows this number. Cite the block that shows it')),
      use('b', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, { component: 'price_chart' }),
      result('b', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, true, refusal('WIDGET_INVALID', 'unsupported_number', 'Card Text "title" text contains unsupported number "60". This text shows a number')),
      use('c', WIDGET_TOOLSET_ID, COMPOSE_REPORT_TOOL),
      result('c', WIDGET_TOOLSET_ID, COMPOSE_REPORT_TOOL, false, { content: [{ type: 'text', text: '{"id":"r1","rev":1}' }] }),
      use('d', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, { component: 'shareholding' }),
      result('d', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, true, refusal('SNAPSHOT_INVALID', 'schema-mismatch', 'The snapshot does not fit')),
      use('e', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, { component: 'price_chart' }),
      result('e', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, false, { content: [{ type: 'text', text: '{"id":"w2","rev":1}' }] }),
      use('f', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, { component: 'event_timeline' }),
      result('f', WIDGET_TOOLSET_ID, RENDER_WIDGET_TOOL, true, refusal('WIDGET_INVALID', 'unsupported_number', 'Card Text "title" text contains unsupported number "2026". This text shows a number')),
    ]);
    expect(figureRefusals(calls)).toEqual([
      { tool: COMPOSE_REPORT_TOOL, code: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', pointer: '/elements/2/props/markdown', next: 'ok' },
      { tool: RENDER_WIDGET_TOOL, code: 'WIDGET_INVALID', pointer: '/elements/2/props/markdown', next: 'ok' },
      { tool: RENDER_WIDGET_TOOL, code: 'WIDGET_INVALID', pointer: '/elements/2/props/markdown', next: 'none' },
    ]);
  });

  it('finds every raw-value key in a read_report answer', () => {
    expect(rawValueKeys({ id: 'r1', spec: { blocks: [{ binding: { widgetId: 'w1' } }] }, blocks: [{ blockId: 'b_1', status: 'ready', attempts: 1 }] })).toEqual([]);
    expect(rawValueKeys({ blocks: [{ snapshot: { asOf: '2026-03-27' } }], dataModel: {} })).toEqual(['/blocks/0/snapshot', '/dataModel']);
  });
});

describe('patch_report and read_report outcome counting', () => {
  const call = (tool: string, outcome: McpCall['outcome'], refusal?: McpCall['refusal']): McpCall => ({
    server: WIDGET_TOOLSET_ID, tool, outcome, ...(refusal === undefined ? {} : { refusal }),
  });

  it('counts patch_report ok outcomes', () => {
    expect(countPatchReportCalls([call(PATCH_REPORT_TOOL, 'ok'), call(PATCH_REPORT_TOOL, 'ok')])).toEqual({
      calls: 2, ok: 2, patchInvalid: {}, revConflict: 0, other: {},
    });
  });

  it('groups REPORT_PATCH_INVALID by rule and uses unknown when rule is empty', () => {
    expect(countPatchReportCalls([
      call(PATCH_REPORT_TOOL, 'refused', { tool: PATCH_REPORT_TOOL, code: 'REPORT_PATCH_INVALID', rule: 'path_forbidden' }),
      call(PATCH_REPORT_TOOL, 'refused', { tool: PATCH_REPORT_TOOL, code: 'REPORT_PATCH_INVALID', rule: 'path_forbidden' }),
      call(PATCH_REPORT_TOOL, 'refused', { tool: PATCH_REPORT_TOOL, code: 'REPORT_PATCH_INVALID', rule: 'schema' }),
      call(PATCH_REPORT_TOOL, 'refused', { tool: PATCH_REPORT_TOOL, code: 'REPORT_PATCH_INVALID', rule: '' }),
    ])).toEqual({
      calls: 4, ok: 0, patchInvalid: { path_forbidden: 2, schema: 1, unknown: 1 }, revConflict: 0, other: {},
    });
  });

  it('counts REPORT_REV_CONFLICT outcomes', () => {
    expect(countPatchReportCalls([
      call(PATCH_REPORT_TOOL, 'refused', { tool: PATCH_REPORT_TOOL, code: 'REPORT_REV_CONFLICT', rule: 'rev-conflict', currentRev: 2 }),
    ])).toEqual({
      calls: 1, ok: 0, patchInvalid: {}, revConflict: 1, other: {},
    });
  });

  it('counts other patch_report refusals by refusal code and non-refusal outcomes by outcome', () => {
    expect(countPatchReportCalls([
      call(PATCH_REPORT_TOOL, 'refused', { tool: PATCH_REPORT_TOOL, code: 'REPORT_SPEC_INVALID', rule: 'orphan' }),
      call(PATCH_REPORT_TOOL, 'refused', { tool: PATCH_REPORT_TOOL, code: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', rule: 'unsupported_number' }),
      call(PATCH_REPORT_TOOL, 'error'),
      call(PATCH_REPORT_TOOL, 'no_result'),
    ])).toEqual({
      calls: 4, ok: 0, patchInvalid: {}, revConflict: 0, other: { REPORT_SPEC_INVALID: 1, REPORT_NARRATIVE_UNSUPPORTED_NUMBER: 1, error: 1, no_result: 1 },
    });
  });

  it('counts read_report ok, refused and non-refusal outcomes', () => {
    expect(countReadReportCalls([
      call(READ_REPORT_TOOL, 'ok'),
      call(READ_REPORT_TOOL, 'refused', { tool: READ_REPORT_TOOL, code: 'REPORT_NOT_FOUND', rule: 'not-found' }),
      call(READ_REPORT_TOOL, 'error'),
    ])).toEqual({
      calls: 3, ok: 1, other: { REPORT_NOT_FOUND: 1, error: 1 },
    });
  });

  it('merges patch_report and read_report counts across runs, uses per-tool refusal rates and omits toolsList when absent', () => {
    const turn = (patchReport: RunRecord['turns'][number]['counts']['patchReport'], readReport: RunRecord['turns'][number]['counts']['readReport'], refusals: RunRecord['turns'][number]['refusals']) => ({
      turn: 1, prompt: '', turnId: 't', taskIds: ['k'], elapsedMs: 1, conclusion: 'replied', observationComplete: true,
      mcpCalls: Array.from({ length: patchReport.calls + readReport.calls }, () => call(PATCH_REPORT_TOOL, 'ok')),
      counts: { dataCalls: 0, renderWidget: { calls: 0, accepted: 0, refused: 0 }, composeReport: { calls: 0, accepted: 0, refused: 0 }, patchReport, readReport },
      refusals, figureRefusals: [], readReportRawKeys: [],
      widgets: [], reports: [{ key: 'r1', rev: 2, title: '', blockCount: 1, readyBlockCount: 1, degradedBlockCount: 0, blocks: [], componentTypes: {}, narrativeChars: 0 }],
    });
    const run: RunRecord = {
      format: 'byok-report-check/v1', dataset: FIXTURE_DATASET, engine: { id: 'pi' }, labels: {},
      scenario: { id: 'dashboard-extension', revision: 3 }, locale: 'en', botId: 'b', startedAt: '', elapsedMs: 1,
      checks: { idFreeDiscovery: [], bindingAdded: [], readReportRawValues: { pass: true, keys: [] }, citedTexts: { texts: 0, resolved: 0 } },
      turns: [
        turn({ calls: 2, ok: 1, patchInvalid: { path_forbidden: 1 }, revConflict: 0, other: {} }, { calls: 2, ok: 1, other: { REPORT_NOT_FOUND: 1 } }, [
          { tool: PATCH_REPORT_TOOL, code: 'REPORT_PATCH_INVALID', rule: 'path_forbidden' },
          { tool: READ_REPORT_TOOL, code: 'REPORT_NOT_FOUND', rule: 'not-found' },
        ]),
        turn({ calls: 2, ok: 0, patchInvalid: { path_forbidden: 1 }, revConflict: 1, other: {} }, { calls: 0, ok: 0, other: {} }, [
          { tool: PATCH_REPORT_TOOL, code: 'REPORT_PATCH_INVALID', rule: 'path_forbidden' },
          { tool: PATCH_REPORT_TOOL, code: 'REPORT_REV_CONFLICT', rule: 'rev-conflict', currentRev: 2 },
        ]),
      ],
    };
    const withoutToolsList = summarizeRuns('pi', [run]);
    expect(withoutToolsList.toolsList).toBeUndefined();
    expect(withoutToolsList).toMatchObject({
      callsPerReport: { all: 3, data: 0, renderWidget: 0, composeReport: 0, patchReport: 2, readReport: 1 },
      patchReport: { calls: 4, ok: 1, patchInvalid: { path_forbidden: 2 }, revConflict: 1, other: {} },
      readReport: { calls: 2, ok: 1, other: { REPORT_NOT_FOUND: 1 } },
      refusals: [
        { tool: PATCH_REPORT_TOOL, code: 'REPORT_PATCH_INVALID', count: 2, rate: 0.5, rules: { path_forbidden: 2 } },
        { tool: READ_REPORT_TOOL, code: 'REPORT_NOT_FOUND', count: 1, rate: 0.5, rules: { 'not-found': 1 } },
        { tool: PATCH_REPORT_TOOL, code: 'REPORT_REV_CONFLICT', count: 1, rate: 0.25, rules: { 'rev-conflict': 1 } },
      ],
    });
  });
});
