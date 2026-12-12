/**
 * The report checks of ADR-056 D14.4, for any composed Host: attach the fixture data toolset, run each scenario's
 * Turns in a new Bot through the k8 bridge handlers, and record what happened. The CLI (`cli.ts`) runs it on a Host
 * with the real runtime adapters; `report-checks.test.ts` runs it on a Host whose runtime is a scripted stub.
 *
 * Every fact comes from a product read: `board.view` and `thread.report` for widgets and reports, the daemon's in-process task
 * MCP observation index for the widget and data tool calls with their MCP identity (the desktop egress policy keeps
 * only the latest activity value, so `activity.card` is no call record), and `settings.device` for the engine's version
 * and login state. Nothing here reads a credential.
 */
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Daemon, DaemonTaskMcpObservation, HostMcpToolRule, McpToolsetConfig } from '@byok-sdk/client';
import type { RendererReadEnvelope } from '@aimpact-inc/gen-ui-host';
import type { ComposedDomains } from '../../src/host/domains.ts';
import type { ConversationItem } from '../../src/host/conversation/view.ts';
import type { RuntimeView } from '../../src/host/settings/types.ts';
import {
  COMPOSE_REPORT_TOOL, PATCH_REPORT_TOOL, READ_REPORT_TOOL, RENDER_WIDGET_TOOL, WIDGET_TOOLSET_ID,
  type WidgetServerCommand,
} from '../../src/host/widgets/protocol.ts';
import { FIXTURE_DATASET, FIXTURE_TOOLS, FIXTURE_TOOLSET_ID } from './fixture-data.ts';
import scenarioFile from './scenarios.json' with { type: 'json' };
import type { ToolBytes, ToolsListMeasurement } from './tools-list.ts';

export type Handlers = ComposedDomains['handlers'];
export type ObservationSource = Pick<Daemon, 'readTaskMcpObservations' | 'waitForTaskMcpObservations'>;
export type Locale = 'en' | 'zh-Hans';
export const LOCALES: readonly Locale[] = ['en', 'zh-Hans'];

export interface Scenario {
  readonly id: string;
  readonly title: string;
  readonly turns: readonly Readonly<Record<Locale, string>>[];
}
export const SCENARIOS: readonly Scenario[] = scenarioFile.scenarios;
export const SCENARIO_REVISION: number = scenarioFile.revision;

/**
 * The engines the checks run (ADR-056 D14.4): the runtimes whose MCP tool events reach the observation index in the
 * canonical shape, so their finance widgets can pin snapshots. `model` is the k8 catalog id of the engine's
 * `device-default` entry. The rest is what an operator must provide; the doc copies it.
 */
export const ENGINES = {
  claude: {
    model: 'claude', binEnv: 'BYOK_CLAUDE_BIN',
    binary: 'the claude CLI (Claude Code) on the login-shell PATH, or BYOK_CLAUDE_BIN; qualified 2.1.336',
    credential: 'a Claude Code login (claude auth login), or ANTHROPIC_API_KEY exported by the login shell',
  },
  codex: {
    model: 'codex', binEnv: 'BYOK_CODEX_BIN',
    binary: 'the codex CLI 0.48.0 or later on the login-shell PATH, or BYOK_CODEX_BIN; qualified 0.175.0',
    credential: 'a Codex login (codex login), or OPENAI_API_KEY exported by the login shell',
  },
  pi: {
    model: 'pi', binEnv: 'BYOK_PI_BIN',
    binary: '@earendil-works/pi-coding-agent 1.9.1, installed with @byok-sdk/client, or BYOK_PI_BIN',
    credential: "Pi's own provider login: ~/.pi/agent/auth.json or the provider key exported by the login shell, and defaultProvider and defaultModel in ~/.pi/agent/settings.json",
  },
} as const;
export type EngineId = keyof typeof ENGINES;
export const isEngine = (value: string): value is EngineId => Object.hasOwn(ENGINES, value);

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));

/** The widget MCP server as the Host tests start it: plain Node on the sources, so it proves it needs no Host code. */
export function widgetServerCommand(): WidgetServerCommand {
  const entry = pathToFileURL(here('../../src/host/widgets/mcp-server.ts')).href;
  return {
    command: process.execPath,
    args: ['--input-type=module', '-e', `import { runWidgetMcpServer } from ${JSON.stringify(entry)}; process.exit(await runWidgetMcpServer(process.argv.slice(1)));`],
  };
}

/** The fixture data toolset. Codex exposes only the tools that `approveTools` lists, so it lists all of them. */
export function fixtureToolset(): McpToolsetConfig {
  return {
    exposure: 'direct',
    mcpServers: { [FIXTURE_TOOLSET_ID]: { command: process.execPath, args: [here('./fixture-mcp.ts')], approveTools: FIXTURE_TOOLS.map(({ name }) => name) } },
  };
}

/** The scenario's own fixture data tools only read static data (ADR-058 D1). */
export const fixtureMcpToolRules: readonly HostMcpToolRule[] = FIXTURE_TOOLS.map(({ name }) => ({
  server: FIXTURE_TOOLSET_ID, tool: name, access: 'read', decision: 'allow',
}));

// Preflight

export interface Preflight {
  readonly ok: boolean;
  readonly runtime?: RuntimeView;
  /** What stops the run, each naming what to provide. */
  readonly problems: readonly string[];
  /** What the Host cannot check before a Turn. */
  readonly unverified: readonly string[];
}

/** The engine's detection, with its login probe (`settings.device` with `checkAuth`), and its k8 catalog entry. */
export async function preflight(handlers: Handlers, engine: EngineId): Promise<Preflight> {
  const spec = ENGINES[engine];
  const device = await handlers['settings.device']({ checkAuth: true });
  const runtime = device.runtimes.find(({ id }) => id === engine);
  const models = (await handlers['board.view']({ botId: null, threadId: null })).models;
  const choice = models.find(({ id }) => id === spec.model);
  const problems: string[] = [];
  const unverified: string[] = [];
  if (choice === undefined) problems.push(`The Host has no ${spec.model} model entry`);
  else if (!choice.mcpToolsets) problems.push(`The ${engine} runtime does not take MCP toolsets`);
  if (runtime === undefined || !runtime.present) {
    problems.push(`Missing binary for ${engine}: ${spec.binary}${runtime?.reason === undefined ? '' : ` (detection: ${runtime.reason})`}`);
  } else {
    if (runtime.verdict === 'block') problems.push(`The ${engine} version ${runtime.version ?? 'unknown'} is blocked by the SDK version policy`);
    if (runtime.authPresent === false) problems.push(`Missing credential for ${engine}: ${spec.credential}`);
    if (runtime.authPresent === undefined) unverified.push(`The Host does not probe the ${engine} login; a Turn fails without ${spec.credential}`);
  }
  return { ok: problems.length === 0, ...(runtime === undefined ? {} : { runtime }), problems, unverified };
}

// Setup

/** Saves the fixture toolset, admitted for Bots; answers the registry revision that a Bot selection names. */
export async function attachFixtureToolset(handlers: Handlers): Promise<string> {
  const { revision } = await handlers['settings.toolsets'](undefined);
  const saved = await handlers['settings.saveToolset']({ id: FIXTURE_TOOLSET_ID, config: fixtureToolset(), expectedRevision: revision });
  if (!saved.ok) throw new Error(`The fixture toolset was refused: ${saved.code}`);
  return saved.registry.revision;
}

/** A new Bot on the engine's device-default entry, with the fixture toolset selected. */
export async function createCheckBot(handlers: Handlers, engine: EngineId, toolsetsRevision: string, label: string): Promise<string> {
  const id = `check-${randomUUID()}`;
  const refused = await handlers['bot.save']({
    id, name: `Report check ${label}`, role: 'Research analyst', persona: 'Writes concise research reports from the data tools.',
    model: ENGINES[engine].model, toolsets: [FIXTURE_TOOLSET_ID], toolsetsRevision, autonomy: 'auto',
  });
  if (refused !== null) throw new Error(`The check Bot was refused: ${refused.code}: ${refused.message}`);
  return id;
}

// One Turn

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

/**
 * Copies a task's observation index while it is active. The daemon clears it at teardown, so the copy is what the
 * index held at its last wake before the end; `closed` says the follower saw that end.
 */
function followObservations(source: ObservationSource, taskId: string, stop: AbortSignal) {
  const state = { entries: [] as DaemonTaskMcpObservation[], active: false, incomplete: false, closed: false };
  const done = (async () => {
    while (!stop.aborted) {
      const read = source.readTaskMcpObservations(taskId);
      if (read.status === 'active') {
        state.active = true;
        state.entries.push(...read.entries.slice(state.entries.length).map(entry => structuredClone(entry)));
        await source.waitForTaskMcpObservations(taskId, read.revision, stop).catch(() => undefined);
        continue;
      }
      if (read.status === 'incomplete') state.incomplete = true;
      if (state.active) {
        state.closed = true;
        return;
      }
      await sleep(100, stop);
    }
  })();
  return { state, done };
}

export interface McpCall {
  readonly server: string;
  readonly tool: string;
  readonly toolCallId?: string;
  readonly input?: unknown;
  /** `ok` with the widget or report id, `refused` with the Host's refusal, or the data tool's plain outcome. */
  readonly outcome: 'ok' | 'refused' | 'error' | 'no_result' | 'payload_omitted';
  readonly value?: unknown;
  readonly refusal?: Refusal;
  /** For `error`: the result's text when it carries no Host refusal body, at most {@link ERROR_TEXT_MAX} characters. */
  readonly errorText?: string;
}

export const ERROR_TEXT_MAX = 500;

export interface Refusal {
  readonly tool: string;
  readonly code: string;
  /** The Host's `reason`: the L1 or `block_ref_*` rule of a report refusal, the keyword of a widget refusal. */
  readonly rule: string;
  readonly pointer?: string;
  /** The Host's current revision, for `REPORT_REV_CONFLICT`. */
  readonly currentRev?: number;
  readonly message?: string;
}

function decodeOutput(output: unknown): unknown {
  if (typeof output !== 'object' || output === null) return undefined;
  const { structuredContent, content } = output as { structuredContent?: unknown; content?: unknown };
  if (structuredContent !== undefined) return structuredContent;
  const [item] = Array.isArray(content) ? content : [];
  if (typeof item !== 'object' || item === null || typeof (item as { text?: unknown }).text !== 'string') return undefined;
  try {
    return JSON.parse((item as { text: string }).text) as unknown;
  } catch {
    return undefined;
  }
}

/** The text items of a tool result, joined: what an engine shows the model for an error that is not a Host refusal. */
function errorTextOf(output: unknown): string | undefined {
  if (typeof output !== 'object' || output === null) return undefined;
  const { content } = output as { content?: unknown };
  if (!Array.isArray(content)) return undefined;
  const text = content.flatMap(item => (typeof item === 'object' && item !== null && typeof (item as { text?: unknown }).text === 'string' ? [(item as { text: string }).text] : [])).join('\n');
  return text === '' ? undefined : text.slice(0, ERROR_TEXT_MAX);
}

function refusalOf(tool: string, body: unknown): Refusal | undefined {
  if (typeof body !== 'object' || body === null || typeof (body as { error?: unknown }).error !== 'string') return undefined;
  const { error, reason, issues, currentRev } = body as {
    error: string; reason?: unknown; issues?: { pointer?: unknown; message?: unknown }[]; currentRev?: unknown;
  };
  const issue = Array.isArray(issues) ? issues[0] : undefined;
  const message = typeof issue?.message === 'string' ? issue.message : undefined;
  return {
    tool, code: error, rule: typeof reason === 'string' ? reason : '',
    ...(typeof issue?.pointer === 'string' ? { pointer: issue.pointer } : {}),
    ...(typeof currentRev === 'number' ? { currentRev } : {}),
    ...(message === undefined ? {} : { message }),
  };
}

function errorFields(output: unknown, body: unknown): Pick<McpCall, 'outcome' | 'value' | 'errorText'> {
  const errorText = body === undefined ? errorTextOf(output) : undefined;
  return { outcome: 'error', ...(body === undefined ? {} : { value: body }), ...(errorText === undefined ? {} : { errorText }) };
}

/** Pairs each `tool_use` with its `tool_result` by call id, in call order. */
export function mcpCalls(entries: readonly DaemonTaskMcpObservation[]): McpCall[] {
  const results = new Map<string, Extract<DaemonTaskMcpObservation, { type: 'tool_result' }>>();
  for (const entry of entries) if (entry.type === 'tool_result' && entry.toolCallId !== undefined) results.set(entry.toolCallId, entry);
  return entries.flatMap((use): McpCall[] => {
    if (use.type !== 'tool_use') return [];
    const { server, tool } = use.mcp;
    const base = { server, tool, ...(use.toolCallId === undefined ? {} : { toolCallId: use.toolCallId }), ...(use.input === undefined ? {} : { input: use.input }) };
    const result = use.toolCallId === undefined ? undefined : results.get(use.toolCallId);
    if (result === undefined) return [{ ...base, outcome: 'no_result' }];
    if (result.payloadOmitted) return [{ ...base, outcome: 'payload_omitted' }];
    const body = decodeOutput(result.output);
    if (server === WIDGET_TOOLSET_ID) {
      const refusal = result.isError === true ? refusalOf(tool, body) : undefined;
      if (refusal) return [{ ...base, outcome: 'refused', refusal }];
      if (result.isError === true) return [{ ...base, ...errorFields(result.output, body) }];
      return [{ ...base, outcome: 'ok', ...(body === undefined ? {} : { value: body }) }];
    }
    return [result.isError === true ? { ...base, ...errorFields(result.output, undefined) } : { ...base, outcome: 'ok' }];
  });
}

export interface PatchReportCounts {
  readonly calls: number;
  readonly ok: number;
  /** `REPORT_PATCH_INVALID` counts grouped by `refusal.rule`. */
  readonly patchInvalid: Readonly<Record<string, number>>;
  readonly revConflict: number;
  /** Other refusals (by refusal code) and non-refusal non-ok outcomes (`error`, `no_result`, `payload_omitted`). */
  readonly other: Readonly<Record<string, number>>;
}

export interface ReadReportCounts {
  readonly calls: number;
  readonly ok: number;
  /** Refusals (by refusal code) and non-refusal non-ok outcomes (`error`, `no_result`, `payload_omitted`). */
  readonly other: Readonly<Record<string, number>>;
}

function increment(counts: Record<string, number>, key: string, by = 1): void {
  counts[key] = (counts[key] ?? 0) + by;
}

const otherOutcomeKey = (call: McpCall) => call.outcome === 'refused' ? (call.refusal?.code ?? 'refused') : call.outcome;

export function countPatchReportCalls(list: readonly McpCall[]): PatchReportCounts {
  let ok = 0;
  let revConflict = 0;
  const patchInvalid: Record<string, number> = {};
  const other: Record<string, number> = {};
  for (const call of list) {
    if (call.outcome === 'ok') ok += 1;
    else if (call.outcome === 'refused' && call.refusal?.code === 'REPORT_PATCH_INVALID') increment(patchInvalid, call.refusal.rule || 'unknown');
    else if (call.outcome === 'refused' && call.refusal?.code === 'REPORT_REV_CONFLICT') revConflict += 1;
    else increment(other, otherOutcomeKey(call));
  }
  return { calls: list.length, ok, patchInvalid, revConflict, other };
}

export function countReadReportCalls(list: readonly McpCall[]): ReadReportCounts {
  let ok = 0;
  const other: Record<string, number> = {};
  for (const call of list) {
    if (call.outcome === 'ok') ok += 1;
    else increment(other, otherOutcomeKey(call));
  }
  return { calls: list.length, ok, other };
}

/** A report as the renderer reads it: its envelope counts, its bound blocks and the component types of its surface. */
export interface ReportRecordSummary {
  readonly key: string;
  readonly rev: number;
  readonly title: string;
  readonly blockCount: number;
  readonly readyBlockCount: number;
  readonly degradedBlockCount: number;
  /** Each bound block: its binding, the component that draws it, and its status. */
  readonly blocks: readonly { readonly blockId: string; readonly kind: string; readonly status: string }[];
  readonly componentTypes: Readonly<Record<string, number>>;
  readonly narrativeChars: number;
}

export interface TurnRecord {
  readonly turn: number;
  readonly prompt: string;
  readonly turnId: string;
  readonly taskIds: readonly string[];
  readonly elapsedMs: number;
  /** `replied`, `timeout`, or K8's conclusion of a Turn that ended without a reply (`failed`, `cancelled`, `no_reply`, ...). */
  readonly conclusion: string;
  readonly reason?: string;
  readonly reply?: string;
  /** Whether a follower saw each task's index active and then closed, without an overflow. */
  readonly observationComplete: boolean;
  readonly mcpCalls: readonly McpCall[];
  readonly counts: {
    readonly dataCalls: number;
    readonly renderWidget: { readonly calls: number; readonly accepted: number; readonly refused: number };
    readonly composeReport: { readonly calls: number; readonly accepted: number; readonly refused: number };
    readonly patchReport: PatchReportCounts;
    readonly readReport: ReadReportCounts;
  };
  readonly refusals: readonly Refusal[];
  readonly widgets: readonly { readonly key: string; readonly component: string; readonly rev: number }[];
  readonly reports: readonly ReportRecordSummary[];
}

function summarizeReport(item: Extract<ConversationItem, { kind: 'report' }>, surface: RendererReadEnvelope): ReportRecordSummary {
  if (surface.kind !== 'surface') throw new Error(`Report ${item.key} reads as upgrade_required: a Host defect`);
  const { components, dataModel } = surface.createSurface.createSurface;
  const componentTypes: Record<string, number> = {};
  let narrativeChars = 0;
  const blocks: ReportRecordSummary['blocks'][number][] = [];
  for (const component of components) {
    componentTypes[component.component] = (componentTypes[component.component] ?? 0) + 1;
    if (component.component === 'Narrative' && typeof component.text === 'string') narrativeChars += component.text.length;
    const path = (component.snapshot as { '@path'?: unknown } | undefined)?.['@path'];
    if (typeof path === 'string' && path.startsWith('/bindings/')) {
      blocks.push({ blockId: path.slice('/bindings/'.length), kind: component.component, status: dataModel.status[component.id] ?? 'none' });
    }
  }
  const envelope = item.envelope!;
  return {
    key: item.key, rev: surface.rev, title: item.title, blockCount: envelope.blockCount, readyBlockCount: envelope.readyBlockCount,
    degradedBlockCount: envelope.degradedBlockCount, blocks, componentTypes, narrativeChars,
  };
}

export interface TurnOptions {
  readonly handlers: Handlers;
  readonly daemon: ObservationSource;
  readonly botId: string;
  readonly threadId: string;
  readonly turn: number;
  readonly prompt: string;
  readonly timeoutMs: number;
  /** How often to read `board.view` while the Turn runs. */
  readonly pollMs?: number;
}

const workingOf = (items: readonly ConversationItem[], turnId: string) =>
  items.find((item): item is Extract<ConversationItem, { kind: 'working' }> => item.kind === 'working' && item.turnId === turnId);

/** Sends one prompt and waits until K8 ends its Turn, or cancels it at the deadline; then records it. */
export async function runTurn({ handlers, daemon, botId, threadId, turn, prompt, timeoutMs, pollMs = 250 }: TurnOptions): Promise<TurnRecord> {
  const itemsOf = async () => (await handlers['board.view']({ botId, threadId })).thread?.items ?? [];
  const before = new Map((await itemsOf()).map(item => [item.key, item]));
  const started = Date.now();
  const { turnId } = await handlers['thread.send']({ actionId: randomUUID(), botId, threadId, text: prompt });
  const stop = new AbortController();
  const followers = new Map<string, ReturnType<typeof followObservations>>();
  let items: readonly ConversationItem[] = [];
  let timedOut = false;
  try {
    for (let cancelAt = started + timeoutMs, giveUpAt = cancelAt + 60_000; ;) {
      items = await itemsOf();
      const working = workingOf(items, turnId);
      if (working?.taskId !== undefined && !followers.has(working.taskId)) followers.set(working.taskId, followObservations(daemon, working.taskId, stop.signal));
      // K8 records the Turn before `thread.send` returns it, and the view keeps a `working` row for every Turn K8 has not
      // concluded. So no row for this Turn means it ended, even one that finished before the first read: a succeeded
      // Turn shows its reply, not an `ended` row (`showsEnd`).
      if (working === undefined) break;
      if (!timedOut && Date.now() > cancelAt) {
        timedOut = true;
        await handlers['thread.cancel']({ turnId });
      }
      if (Date.now() > giveUpAt) throw new Error(`Turn ${turnId} did not end within 60 s of its cancel`);
      await sleep(pollMs);
    }
  } finally {
    // A follower wakes on its task's teardown; the stop only ends one that never saw the task active.
    await Promise.race([Promise.all([...followers.values()].map(({ done }) => done)), sleep(2_000)]);
    stop.abort();
    await Promise.all([...followers.values()].map(({ done }) => done));
  }
  const elapsedMs = Date.now() - started;

  const fresh = items.filter(item => !before.has(item.key));
  const end = fresh.find((item): item is Extract<ConversationItem, { kind: 'ended' }> => item.kind === 'ended' && item.end.turnId === turnId);
  const replies = fresh.filter((item): item is Extract<ConversationItem, { kind: 'reply' }> => item.kind === 'reply');
  const reply = replies.map(({ text }) => text).join('\n\n');
  const conclusion = timedOut ? 'timeout' : end !== undefined ? end.end.conclusion : replies.length > 0 ? 'replied' : 'unknown';

  const entries = [...followers.values()].flatMap(({ state }) => state.entries);
  const calls = mcpCalls(entries);
  const of = (tool: string) => calls.filter(call => call.server === WIDGET_TOOLSET_ID && call.tool === tool);
  const tally = (list: readonly McpCall[]) => ({
    calls: list.length, accepted: list.filter(({ outcome }) => outcome === 'ok').length, refused: list.filter(({ outcome }) => outcome === 'refused').length,
  });

  // A new widget, or a new rev of an earlier one (`replaces`), with the component of the call that wrote it.
  const rendered = new Map(of(RENDER_WIDGET_TOOL).flatMap(call => call.outcome === 'ok'
    ? [[(call.value as { id: string }).id, (call.input as { component: string }).component] as const] : []));
  const widgets = items.flatMap(item => item.kind === 'widget' && (before.get(item.key) as { rev?: number } | undefined)?.rev !== item.rev
    ? [{ key: item.key, component: rendered.get(item.key) ?? '', rev: item.rev }] : []);
  // A new report, or a new rev of an earlier one (`patch_report`).
  const reports: ReportRecordSummary[] = [];
  for (const item of items) {
    if (item.kind !== 'report' || (before.get(item.key) as { rev?: number } | undefined)?.rev === item.rev) continue;
    // Every stored record was admitted by this build, so a report without an envelope is a Host defect, not a model result.
    if (item.envelope === null) throw new Error(`Report ${item.key} has no envelope: a Host defect`);
    const read = await handlers['thread.report']({ botId, itemKey: item.key });
    reports.push(summarizeReport(item, read.surface));
  }
  return {
    turn, prompt, turnId, taskIds: [...followers.keys()], elapsedMs, conclusion,
    ...(end?.end.reason === undefined ? {} : { reason: end.end.reason }),
    ...(reply === '' ? {} : { reply }),
    observationComplete: followers.size > 0 && [...followers.values()].every(({ state }) => state.active && state.closed && !state.incomplete),
    mcpCalls: calls,
    counts: {
      dataCalls: calls.filter(call => call.server === FIXTURE_TOOLSET_ID).length,
      renderWidget: tally(of(RENDER_WIDGET_TOOL)),
      composeReport: tally(of(COMPOSE_REPORT_TOOL)),
      patchReport: countPatchReportCalls(of(PATCH_REPORT_TOOL)),
      readReport: countReadReportCalls(of(READ_REPORT_TOOL)),
    },
    refusals: calls.flatMap(call => call.refusal === undefined ? [] : [call.refusal]),
    widgets, reports,
  };
}

// One scenario, and the summary of many

export interface RunRecord {
  readonly format: 'byok-report-check/v1';
  readonly dataset: typeof FIXTURE_DATASET;
  readonly engine: { readonly id: string; readonly version?: string; readonly verdict?: string; readonly executableSource?: string };
  readonly labels: Readonly<Record<string, string>>;
  readonly scenario: { readonly id: string; readonly revision: number };
  readonly locale: Locale;
  readonly botId: string;
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly turns: readonly TurnRecord[];
}

export interface ScenarioOptions {
  readonly handlers: Handlers;
  readonly daemon: ObservationSource;
  readonly engine: EngineId;
  readonly runtime?: RuntimeView;
  readonly toolsetsRevision: string;
  readonly scenario: Scenario;
  readonly locale: Locale;
  readonly timeoutMs: number;
  readonly labels?: Readonly<Record<string, string>>;
  readonly pollMs?: number;
  /** Called with each Turn's record as soon as it ends. */
  readonly onTurn?: (record: TurnRecord) => void;
}

/** Runs one scenario's Turns, in order, in a new Bot. A Turn that ends without any MCP call stops the scenario. */
export async function runScenario(options: ScenarioOptions): Promise<RunRecord> {
  const { handlers, daemon, engine, runtime, scenario, locale, timeoutMs } = options;
  const startedAt = new Date();
  const botId = await createCheckBot(handlers, engine, options.toolsetsRevision, `${scenario.id} ${locale}`);
  const provider = ENGINES[engine].model;
  // Report creation and patching belong to one executor thread (ADR-057 D2/D4).
  const { configuration } = await handlers['settings.providers'](undefined);
  await handlers['settings.setProviders']({ configuration: { ...configuration, bots: {
    ...configuration.bots,
    [botId]: { overlays: { [provider]: { classification: { tier: 'deep', capabilities: ['reasoning'] } } } },
  } } });
  const { threadId } = await handlers['thread.open']({ requestId: randomUUID(), botId, title: 'Report checks', provider });
  const turns: TurnRecord[] = [];
  for (const [index, prompts] of scenario.turns.entries()) {
    const prompt = prompts[locale];
    const record = await runTurn({ handlers, daemon, botId, threadId, turn: index + 1, prompt, timeoutMs, ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }) });
    turns.push(record);
    options.onTurn?.(record);
    if (record.mcpCalls.length === 0 && record.conclusion !== 'replied') break;
  }
  return {
    format: 'byok-report-check/v1', dataset: FIXTURE_DATASET,
    engine: {
      id: engine, ...(runtime?.version === undefined ? {} : { version: runtime.version }), ...(runtime?.verdict === undefined ? {} : { verdict: runtime.verdict }),
      ...(runtime?.executableSource === undefined ? {} : { executableSource: runtime.executableSource }),
    },
    labels: options.labels ?? {}, scenario: { id: scenario.id, revision: SCENARIO_REVISION }, locale, botId,
    startedAt: startedAt.toISOString(), elapsedMs: Date.now() - startedAt.getTime(), turns,
  };
}

export interface ToolsListSummary {
  readonly responseBytes: number;
  readonly tools: Readonly<Record<string, Omit<ToolBytes, 'name'>>>;
}

export interface RunSummary {
  readonly engine: string;
  readonly runs: number;
  readonly turns: number;
  /** Turns that formed or patched a report. */
  readonly reports: number;
  /** Over the Turns that formed or patched a report: MCP calls (data, render_widget, compose_report, patch_report, read_report) per report. */
  readonly callsPerReport: {
    readonly all: number | null;
    readonly data: number | null;
    readonly renderWidget: number | null;
    readonly composeReport: number | null;
    readonly patchReport: number | null;
    readonly readReport: number | null;
  };
  readonly renderWidget: { readonly calls: number; readonly refused: number };
  readonly composeReport: { readonly calls: number; readonly refused: number };
  readonly patchReport: PatchReportCounts;
  readonly readReport: ReadReportCounts;
  /** Each refusal code with its count and its rate over the calls of its tool; rules listed. */
  readonly refusals: readonly { readonly tool: string; readonly code: string; readonly count: number; readonly rate: number; readonly rules: Readonly<Record<string, number>> }[];
  readonly conclusions: Readonly<Record<string, number>>;
  readonly incompleteObservations: number;
  /** Measured `tools/list` wire bytes, including `patch_report` and `read_report`. */
  readonly toolsList?: ToolsListSummary;
}

const ratio = (part: number, whole: number) => whole === 0 ? null : Math.round(part / whole * 100) / 100;

function mergeCounts(records: readonly Readonly<Record<string, number>>[]): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const record of records) for (const [key, count] of Object.entries(record)) increment(merged, key, count);
  return merged;
}

export function summarizeRuns(engine: string, runs: readonly RunRecord[], toolsList?: ToolsListMeasurement): RunSummary {
  const turns = runs.flatMap(run => run.turns);
  const reported = turns.filter(turn => turn.reports.length > 0);
  const sum = (list: readonly TurnRecord[], count: (turn: TurnRecord) => number) => list.reduce((total, turn) => total + count(turn), 0);
  const calls = {
    render: sum(turns, turn => turn.counts.renderWidget.calls),
    compose: sum(turns, turn => turn.counts.composeReport.calls),
    patch: sum(turns, turn => turn.counts.patchReport.calls),
    read: sum(turns, turn => turn.counts.readReport.calls),
  };
  const toolCalls: Readonly<Record<string, number>> = {
    [RENDER_WIDGET_TOOL]: calls.render,
    [COMPOSE_REPORT_TOOL]: calls.compose,
    [PATCH_REPORT_TOOL]: calls.patch,
    [READ_REPORT_TOOL]: calls.read,
  };
  const groups = new Map<string, { tool: string; code: string; count: number; rules: Record<string, number> }>();
  for (const refusal of turns.flatMap(turn => turn.refusals)) {
    const key = `${refusal.tool}\u0000${refusal.code}`;
    const group = groups.get(key) ?? { tool: refusal.tool, code: refusal.code, count: 0, rules: {} };
    group.count += 1;
    group.rules[refusal.rule] = (group.rules[refusal.rule] ?? 0) + 1;
    groups.set(key, group);
  }
  const conclusions: Record<string, number> = {};
  for (const turn of turns) conclusions[turn.conclusion] = (conclusions[turn.conclusion] ?? 0) + 1;
  return {
    engine, runs: runs.length, turns: turns.length, reports: reported.length,
    callsPerReport: {
      all: ratio(sum(reported, turn => turn.mcpCalls.length), reported.length),
      data: ratio(sum(reported, turn => turn.counts.dataCalls), reported.length),
      renderWidget: ratio(sum(reported, turn => turn.counts.renderWidget.calls), reported.length),
      composeReport: ratio(sum(reported, turn => turn.counts.composeReport.calls), reported.length),
      patchReport: ratio(sum(reported, turn => turn.counts.patchReport.calls), reported.length),
      readReport: ratio(sum(reported, turn => turn.counts.readReport.calls), reported.length),
    },
    renderWidget: { calls: calls.render, refused: sum(turns, turn => turn.counts.renderWidget.refused) },
    composeReport: { calls: calls.compose, refused: sum(turns, turn => turn.counts.composeReport.refused) },
    patchReport: {
      calls: calls.patch,
      ok: sum(turns, turn => turn.counts.patchReport.ok),
      patchInvalid: mergeCounts(turns.map(turn => turn.counts.patchReport.patchInvalid)),
      revConflict: sum(turns, turn => turn.counts.patchReport.revConflict),
      other: mergeCounts(turns.map(turn => turn.counts.patchReport.other)),
    },
    readReport: {
      calls: calls.read,
      ok: sum(turns, turn => turn.counts.readReport.ok),
      other: mergeCounts(turns.map(turn => turn.counts.readReport.other)),
    },
    refusals: [...groups.values()].map(group => ({ ...group, rate: ratio(group.count, toolCalls[group.tool] ?? 0) ?? 0 })),
    conclusions, incompleteObservations: turns.filter(turn => !turn.observationComplete).length,
    ...(toolsList === undefined ? {} : {
      toolsList: {
        responseBytes: toolsList.responseBytes,
        tools: Object.fromEntries(toolsList.tools.map(({ name, toolBytes, inputSchemaBytes, descriptionBytes }) => [name, { toolBytes, inputSchemaBytes, descriptionBytes }])),
      },
    }),
  };
}
