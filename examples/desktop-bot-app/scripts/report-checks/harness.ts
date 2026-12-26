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
import type { Daemon, DaemonTaskMcpObservation } from '@byok-sdk/device';
import type { HostMcpToolRule, McpToolsetConfig } from '@byok-sdk/runtime';
import type { RendererReadEnvelope } from '@aimpact-inc/gen-ui-host';
import type { ComposedHost } from '../../src/host/compose.ts';
import type { ComposedDomains } from '../../src/host/domains.ts';
import type { HostStore } from '../../src/host/store/store.ts';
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
export type ObservationSource = Pick<Daemon, 'readTaskMcpObservations' | 'waitForTaskMcpObservations' | 'whenTaskSettled'>;
/** The Host store's stored reports: the gen-ui record behind each `thread.report` read (citations, bindings, evidence). */
export type ReportReader = Pick<HostStore, 'report'>;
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
    binary: '@earendil-works/pi-coding-agent 1.9.1, installed with @byok-sdk/worker, or BYOK_PI_BIN',
    credential: "Pi's own provider login: ~/.pi/agent/auth.json or the provider key exported by the login shell, and defaultProvider and defaultModel in ~/.pi/agent/settings.json",
  },
} as const;
export type EngineId = keyof typeof ENGINES;
export const isEngine = (value: string): value is EngineId => Object.hasOwn(ENGINES, value);

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));

/** The widget MCP server as the Host tests start it: plain Node on the sources, with optional finance assembly. */
export function widgetServerCommand(options?: { readonly finance?: boolean }): WidgetServerCommand {
  const entry = pathToFileURL(here('../../src/host/widgets/mcp-server.ts')).href;
  if (options?.finance === false) {
    return {
      command: process.execPath,
      args: ['--input-type=module', '-e', `import { runWidgetMcpServer } from ${JSON.stringify(entry)}; process.exit(await runWidgetMcpServer(process.argv.slice(1)));`],
    };
  }
  const financeEntry = pathToFileURL(here('../../src/host/genui/finance-assembly.ts')).href;
  return {
    command: process.execPath,
    args: [
      '--input-type=module', '-e',
      `import { runWidgetMcpServer } from ${JSON.stringify(entry)}; import { FINANCE_WIDGET_ASSEMBLY } from ${JSON.stringify(financeEntry)}; process.exit(await runWidgetMcpServer(process.argv.slice(1), [FINANCE_WIDGET_ASSEMBLY]));`,
    ],
  };
}

/** The fixture data toolset. Codex exposes only the tools that `approveTools` lists, so it lists all of them. */
export function fixtureToolset(): McpToolsetConfig {
  return {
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
export async function preflight(
  handlers: Handlers, engine: EngineId, options?: { readonly provider?: string; readonly effort?: string },
): Promise<Preflight> {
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
  const provider = options?.provider ?? spec.model;
  if (options?.provider !== undefined || options?.effort !== undefined) {
    const providerRow = (await handlers['settings.providers'](undefined)).models.find(({ id }) => id === provider);
    if (providerRow === undefined) problems.push(`The Host has no ${provider} provider entry`);
    else if (providerRow.runtime !== engine) problems.push(`Provider ${provider} belongs to ${providerRow.runtime}, not ${engine}`);
    else {
      if (!providerRow.admitted) problems.push(`Provider ${provider} is not admitted by the Host`);
      if (options?.effort !== undefined && !providerRow.effort) problems.push(`Provider ${provider} does not take a reasoning effort`);
    }
  }
  return { ok: problems.length === 0, ...(runtime === undefined ? {} : { runtime }), problems, unverified };
}

// Setup

/** Saves the fixture toolset, admitted for Bots; answers the registry revision that a Bot selection names. */
export async function attachFixtureToolset(handlers: Handlers, toolsets: ComposedHost['toolsets']): Promise<string> {
  const { revision } = await handlers['settings.toolsets'](undefined);
  const saved = await toolsets.saveToolset({ id: FIXTURE_TOOLSET_ID, config: fixtureToolset(), expectedRevision: revision });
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

/** gen-ui's `evidence_unsupported`: a report answers it as `REPORT_NARRATIVE_UNSUPPORTED_NUMBER`, a card as `WIDGET_INVALID` with rule `unsupported_number`. */
const isFigureRefusal = (code: string, rule: string) => code === 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER' || (code === 'WIDGET_INVALID' && rule === 'unsupported_number');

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
  const rule = typeof reason === 'string' ? reason : '';
  return {
    tool, code: error, rule,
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
  /** UTF-8 bytes of the `thread.report` answer, `{ rev, surface }` with every bound snapshot, as the bridge sends it. */
  readonly bridgeBytes?: number;
  /** Each Narrative and Callout with citations, and what each cited component pins (from the stored record). */
  readonly citedTexts?: readonly CitedText[];
}

export interface CitedText {
  readonly componentId: string;
  readonly component: string;
  readonly citations: readonly { readonly componentId: string; readonly bindingName?: string; readonly status?: string; readonly evidence: number }[];
}

/** A cited text whose every citation is a Host-bound block with a pinned, ready binding (ADR-068 D3.5). */
export const citedTextResolved = (text: CitedText) =>
  text.citations.length > 0 && text.citations.every(({ bindingName, status }) => bindingName !== undefined && status === 'ready');

/** A figure refusal and what the model's next attempt at the same surface did: the one-retry recovery of the refusal text. */
export interface FigureRefusal {
  readonly tool: string;
  readonly code: string;
  readonly pointer?: string;
  /** The outcome of the next attempt at the same surface in the Turn (`sameSurface`), or `none`. */
  readonly next: McpCall['outcome'] | 'none';
}

/** Keys that would carry raw snapshot data; a `read_report` answer must hold none (#2974). */
export const RAW_VALUE_KEYS: ReadonlySet<string> = new Set(['snapshot', 'snapshotRoot', 'evidence', 'digest', 'bindings', 'dataModel']);

/** Every key of `RAW_VALUE_KEYS` found anywhere in `value`, with its JSON Pointer. */
export function rawValueKeys(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => rawValueKeys(item, `${at}/${index}`));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => [...(RAW_VALUE_KEYS.has(key) ? [`${at}/${key}`] : []), ...rawValueKeys(item, `${at}/${key}`)]);
}

/**
 * Whether `later` retries the surface `call` tried: a card of the same component, any next `compose_report`, or a patch
 * of the same report. A Turn renders several cards, so the next `render_widget` alone is often another card.
 */
function sameSurface(call: McpCall, later: McpCall): boolean {
  if (later.server !== call.server || later.tool !== call.tool) return false;
  const key = call.tool === RENDER_WIDGET_TOOL ? 'component' : call.tool === PATCH_REPORT_TOOL ? 'reportId' : undefined;
  return key === undefined || (call.input as Record<string, unknown> | undefined)?.[key] === (later.input as Record<string, unknown> | undefined)?.[key];
}

/** Each figure refusal of a Turn's calls, paired with the model's next attempt at the same surface. */
export function figureRefusals(calls: readonly McpCall[]): FigureRefusal[] {
  return calls.flatMap((call, index): FigureRefusal[] => {
    const refusal = call.refusal;
    if (refusal === undefined || !isFigureRefusal(refusal.code, refusal.rule)) return [];
    const next = calls.slice(index + 1).find(later => sameSurface(call, later));
    return [{
      tool: call.tool, code: refusal.code, ...(refusal.pointer === undefined ? {} : { pointer: refusal.pointer }),
      next: next?.outcome ?? 'none',
    }];
  });
}

export interface TurnRecord {
  readonly turn: number;
  readonly prompt: string;
  readonly turnId: string;
  readonly taskIds: readonly string[];
  readonly elapsedMs: number;
  /** `replied`, `timeout`, `send_refused` (the Host refused the send; `reason` has its message), or K8's conclusion of a Turn that ended without a reply (`failed`, `cancelled`, `no_reply`, ...). */
  readonly conclusion: string;
  readonly reason?: string;
  readonly reply?: string;
  /** Whether a follower saw each task's index active and then closed, without an overflow. */
  readonly observationComplete: boolean;
  /** The thread's K8 state after the Turn: `closed` when the Turn resolved its own executor thread. */
  readonly threadState?: string;
  /** How long the harness waited after the Turn for its tasks' runtime disposal, and whether every task settled in time. */
  readonly settle?: { readonly ms: number; readonly settled: boolean };
  readonly mcpCalls: readonly McpCall[];
  readonly counts: {
    readonly dataCalls: number;
    readonly renderWidget: { readonly calls: number; readonly accepted: number; readonly refused: number };
    readonly composeReport: { readonly calls: number; readonly accepted: number; readonly refused: number };
    readonly patchReport: PatchReportCounts;
    readonly readReport: ReadReportCounts;
  };
  readonly refusals: readonly Refusal[];
  readonly figureRefusals: readonly FigureRefusal[];
  /** Raw-value keys found in the Turn's accepted `read_report` answers, by call: none is the expected result. */
  readonly readReportRawKeys: readonly string[];
  readonly widgets: readonly { readonly key: string; readonly component: string; readonly rev: number }[];
  readonly reports: readonly ReportRecordSummary[];
}

function citedTexts(record: ReturnType<ReportReader['report']>): CitedText[] | undefined {
  if (record === undefined) return undefined;
  const { components, hostBoundByComponentId, bindings } = record.record;
  return components.flatMap((component): CitedText[] => {
    const cited = (component as { citations?: unknown }).citations;
    if ((component.component !== 'Narrative' && component.component !== 'Callout') || !Array.isArray(cited)) return [];
    return [{
      componentId: component.id, component: component.component,
      citations: cited.map(id => {
        const bindingName = hostBoundByComponentId[String(id)]?.bindingName;
        const binding = bindingName === undefined ? undefined : bindings[bindingName];
        return { componentId: String(id), ...(bindingName === undefined ? {} : { bindingName }), ...(binding === undefined ? {} : { status: binding.status }), evidence: binding?.evidence.length ?? 0 };
      }),
    }];
  });
}

function summarizeReport(item: Extract<ConversationItem, { kind: 'report' }>, read: { rev: number; surface: RendererReadEnvelope }, stored?: ReturnType<ReportReader['report']>): ReportRecordSummary {
  const { surface } = read;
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
    bridgeBytes: Buffer.byteLength(JSON.stringify(read), 'utf8'),
    ...(stored === undefined ? {} : { citedTexts: citedTexts(stored)! }),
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
  /** The Host store, for the gen-ui record behind each report; without it a record has no `citedTexts`. */
  readonly reportReader?: ReportReader;
}

const workingOf = (items: readonly ConversationItem[], turnId: string) =>
  items.find((item): item is Extract<ConversationItem, { kind: 'working' }> => item.kind === 'working' && item.turnId === turnId);

/** Sends one prompt and waits until K8 ends its Turn, or cancels it at the deadline; then records it. */
/**
 * Waits for each task's runtime disposal. K8 concludes a Turn before the daemon disposes its runtime, and the agent-home
 * execution lease lasts until then: a next Turn sent sooner is declined (`active execution lease`), which no user sees
 * after reading a reply, so the harness waits rather than score that decline against the model.
 */
async function settleTasks(daemon: ObservationSource, taskIds: readonly string[]): Promise<TurnRecord['settle']> {
  if (taskIds.length === 0) return undefined;
  const started = Date.now();
  const signal = AbortSignal.timeout(SETTLE_TIMEOUT_MS);
  const settled = await Promise.all(taskIds.map(taskId => daemon.whenTaskSettled(taskId, { signal }).then(() => true, () => false)));
  return { ms: Date.now() - started, settled: settled.every(Boolean) };
}

const SETTLE_TIMEOUT_MS = 120_000;

function sendRefused(turn: number, prompt: string, message: string): TurnRecord {
  const none = { calls: 0, accepted: 0, refused: 0 };
  return {
    turn, prompt, turnId: '', taskIds: [], elapsedMs: 0, conclusion: 'send_refused', reason: message, observationComplete: false, mcpCalls: [],
    counts: { dataCalls: 0, renderWidget: none, composeReport: none, patchReport: countPatchReportCalls([]), readReport: countReadReportCalls([]) },
    refusals: [], figureRefusals: [], readReportRawKeys: [], widgets: [], reports: [],
  };
}

export async function runTurn({ handlers, daemon, botId, threadId, turn, prompt, timeoutMs, pollMs = 250, reportReader }: TurnOptions): Promise<TurnRecord> {
  const itemsOf = async () => (await handlers['board.view']({ botId, threadId })).thread?.items ?? [];
  const before = new Map((await itemsOf()).map(item => [item.key, item]));
  const started = Date.now();
  let turnId: string;
  try {
    ({ turnId } = await handlers['thread.send']({ actionId: randomUUID(), botId, threadId, text: prompt }));
  } catch (error) {
    // The send refusal is the Turn's result (`thread_closed: ...` after a Turn resolved its thread); the run goes on.
    return sendRefused(turn, prompt, error instanceof Error ? error.message : String(error));
  }
  const stop = new AbortController();
  const followers = new Map<string, ReturnType<typeof followObservations>>();
  let items: readonly ConversationItem[] = [];
  let timedOut = false;
  try {
    for (let cancelAt = started + timeoutMs, giveUpAt = cancelAt + 60_000, endedAt: number | undefined; ;) {
      items = await itemsOf();
      const working = workingOf(items, turnId);
      if (working?.taskId !== undefined && !followers.has(working.taskId)) followers.set(working.taskId, followObservations(daemon, working.taskId, stop.signal));
      // K8 removes `working` when the Turn concludes, before `onOutbox` finishes writing its `reply` or `ended` row
      // into HostStore; wait briefly for that projection so a fast poll does not record `unknown`.
      if (working === undefined) {
        const landed = items.some(item => !before.has(item.key) && (item.kind === 'reply' || (item.kind === 'ended' && item.end.turnId === turnId)));
        if (landed) break;
        endedAt ??= Date.now();
        if (Date.now() - endedAt > 5_000) break;
      } else if (!timedOut && Date.now() > cancelAt) {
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
  const settle = await settleTasks(daemon, [...followers.keys()]);
  const threadState = (await handlers['board.view']({ botId, threadId })).thread?.thread?.state;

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
    reports.push(summarizeReport(item, read, reportReader?.report(botId, item.key)));
  }
  return {
    turn, prompt, turnId, taskIds: [...followers.keys()], elapsedMs, conclusion,
    ...(end?.end.reason === undefined ? {} : { reason: end.end.reason }),
    ...(reply === '' ? {} : { reply }),
    observationComplete: followers.size > 0 && [...followers.values()].every(({ state }) => state.active && state.closed && !state.incomplete),
    ...(threadState === undefined ? {} : { threadState }),
    ...(settle === undefined ? {} : { settle }),
    mcpCalls: calls,
    counts: {
      dataCalls: calls.filter(call => call.server === FIXTURE_TOOLSET_ID).length,
      renderWidget: tally(of(RENDER_WIDGET_TOOL)),
      composeReport: tally(of(COMPOSE_REPORT_TOOL)),
      patchReport: countPatchReportCalls(of(PATCH_REPORT_TOOL)),
      readReport: countReadReportCalls(of(READ_REPORT_TOOL)),
    },
    refusals: calls.flatMap(call => call.refusal === undefined ? [] : [call.refusal]),
    figureRefusals: figureRefusals(calls),
    readReportRawKeys: of(READ_REPORT_TOOL).flatMap(call => call.outcome === 'ok' ? rawValueKeys(call.value) : []),
    widgets, reports,
  };
}

// One scenario, and the summary of many

export interface RunRecord {
  readonly format: 'byok-report-check/v1';
  readonly dataset: typeof FIXTURE_DATASET;
  readonly engine: { readonly id: string; readonly version?: string; readonly verdict?: string; readonly executableSource?: string };
  readonly labels: Readonly<Record<string, string>>;
  /** The run closed and reopened its thread before each later Turn (`ScenarioOptions.freshSession`). */
  readonly freshSession?: true;
  readonly scenario: { readonly id: string; readonly revision: number };
  readonly locale: Locale;
  readonly botId: string;
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly turns: readonly TurnRecord[];
  readonly checks: RunChecks;
}

/** One single-block retry the harness drove through the bridge after the run, and what it changed. */
export interface RetryAttempt {
  readonly itemKey: string;
  readonly componentId: string;
  readonly answeredRev?: number;
  readonly error?: string;
  /** The stored gen-ui record (rev, bindings, `modelCalls`, `turnsOpened`) and the report spec are byte-identical. */
  readonly recordUnchanged: boolean;
  /** The thread's items (keys, kinds and revs) are unchanged and no Turn is running: no K8 input, no model call, no Turn. */
  readonly threadUnchanged: boolean;
}

/** The S3 assertions of one run (#2974), each judged from the run's own records. */
export interface RunChecks {
  /**
   * Each later Turn: it found the earlier report without an id (`read_report` listing) and edited that report in place.
   * `route` says how it found the report: `listed`, `session_memory` (an id the prompt does not give, from its resumed
   * engine session, with no listing) or `none`. Only a listing that returned this id before its use can pass
   * discovery. The ordinary follow-up is scored by `inPlace` independently of how the model found the id.
   */
  readonly idFreeDiscovery: readonly {
    readonly turn: number; readonly pass: boolean; readonly inPlace: boolean; readonly route: 'listed' | 'session_memory' | 'none'; readonly firstWidgetCall?: string; readonly listed: boolean; readonly composeCalls: number;
    readonly reportKey?: string; readonly revBefore?: number; readonly revAfter?: number; readonly newReports: number;
  }[];
  /** Each later Turn: the blocks its patches added are bound and ready. */
  readonly bindingAdded: readonly { readonly turn: number; readonly pass: boolean; readonly added: readonly string[]; readonly ready: number }[];
  /** No accepted `read_report` answer carried a raw-value key. */
  readonly readReportRawValues: { readonly pass: boolean; readonly keys: readonly string[] };
  /** Cited Narratives and Callouts of the final reports, and how many cite only Host-bound blocks with ready bindings. */
  readonly citedTexts: { readonly texts: number; readonly resolved: number };
  /** The harness-driven single-block retries; absent when the runner has no report reader. */
  readonly retry?: { readonly pass: boolean; readonly attempts: readonly RetryAttempt[] };
}

const REPORT_ID_IN_PROMPT = /\br\d+\b/;

export function discoveryChecks(
  scenario: Scenario, locale: Locale, turns: readonly TurnRecord[], freshSession = false,
): Pick<RunChecks, 'idFreeDiscovery' | 'bindingAdded'> {
  const idFreeDiscovery: RunChecks['idFreeDiscovery'][number][] = [];
  const bindingAdded: RunChecks['bindingAdded'][number][] = [];
  // A send refusal or an early stop cannot remove a scheduled follow-up from the denominator.
  for (let index = 1; index < scenario.turns.length; index++) {
    const turn = turns[index];
    if (!turn) {
      idFreeDiscovery.push({ turn: index + 1, pass: false, inPlace: false, route: 'none', listed: false, composeCalls: 0, newReports: 0 });
      bindingAdded.push({ turn: index + 1, pass: false, added: [], ready: 0 });
      continue;
    }
    const earlier = new Map(turns.slice(0, index).flatMap(({ reports }) => reports.map(report => [report.key, report] as const)));
    const widgetCalls = turn.mcpCalls.filter(({ server }) => server === WIDGET_TOOLSET_ID);
    const first = widgetCalls[0];
    const edited = turn.reports.find(report => earlier.has(report.key));
    const before = edited === undefined ? undefined : earlier.get(edited.key);
    const newReports = turn.reports.filter(report => !earlier.has(report.key)).length;
    const idFree = !REPORT_ID_IN_PROMPT.test(scenario.turns[index]![locale]) && !REPORT_ID_IN_PROMPT.test(turn.prompt);
    const original = new Set(before?.blocks.map(({ blockId }) => blockId) ?? []);
    const retained = before?.blocks.every(block => edited?.blocks.some(current =>
      current.blockId === block.blockId && current.kind === block.kind && (block.status !== 'ready' || current.status === 'ready'),
    )) === true;
    const added = edited?.blocks.filter(({ blockId }) => !original.has(blockId)) ?? [];
    const ready = added.filter(({ status }) => status === 'ready').length;
    const addedReady = ready > 0 && ready === added.length;
    bindingAdded.push({ turn: turn.turn, pass: addedReady, added: added.map(({ blockId }) => blockId), ready });

    const reportId = (call: McpCall) => (call.input as { reportId?: unknown } | undefined)?.reportId;
    const isList = (call: McpCall) => call.tool === READ_REPORT_TOOL && call.outcome === 'ok' && reportId(call) === undefined;
    const listed = widgetCalls.some(isList);
    const firstUse = widgetCalls.findIndex(call => (call.tool === READ_REPORT_TOOL || call.tool === PATCH_REPORT_TOOL)
      && edited !== undefined && reportId(call) === edited.key);
    const found = firstUse > 0 && widgetCalls.slice(0, firstUse).some(call => {
      const reports = (call.value as { reports?: unknown } | undefined)?.reports;
      return isList(call) && Array.isArray(reports) && reports.some(report => report?.id === edited?.key);
    });
    const patched = edited !== undefined && widgetCalls.some(call => {
      const result = call.value as { id?: unknown; rev?: unknown } | undefined;
      return call.tool === PATCH_REPORT_TOOL && call.outcome === 'ok' && reportId(call) === edited.key
        && result?.id === edited.key && result.rev === edited.rev;
    });
    const inPlace = turn.conclusion === 'replied' && turn.observationComplete && patched && retained && addedReady
      && turn.counts.composeReport.calls === 0 && newReports === 0 && before !== undefined && edited.rev > before.rev;
    idFreeDiscovery.push({
      turn: turn.turn, inPlace, pass: inPlace && idFree && found,
      route: found ? 'listed' : !freshSession && idFree && firstUse >= 0 ? 'session_memory' : 'none',
      ...(first === undefined ? {} : { firstWidgetCall: `${first.tool} ${JSON.stringify(first.input ?? {})}` }),
      listed, composeCalls: turn.counts.composeReport.calls, newReports,
      ...(edited && before ? { reportKey: edited.key, revBefore: before.rev, revAfter: edited.rev } : {}),
    });
  }
  return { idFreeDiscovery, bindingAdded };
}

const threadShape = (items: readonly ConversationItem[]) =>
  JSON.stringify(items.map(item => [item.key, item.kind, (item as { rev?: number }).rev ?? null]));

/**
 * Drives `thread.retryReportBlock` for every Host-bound block of every report in the thread, as the renderer's Retry
 * would, and records what each changed. A retry is the Host's own action (ADR-056 D7): it must make no model call, add
 * no K8 input or Turn, and leave sibling blocks as they were. A ready block answers its current rev unchanged.
 */
export async function driveRetries(handlers: Handlers, reportReader: ReportReader, botId: string, threadId: string): Promise<RetryAttempt[]> {
  const itemsOf = async () => (await handlers['board.view']({ botId, threadId })).thread?.items ?? [];
  const attempts: RetryAttempt[] = [];
  for (const item of await itemsOf()) {
    if (item.kind !== 'report') continue;
    for (const componentId of Object.keys(reportReader.report(botId, item.key)?.record.hostBoundByComponentId ?? {})) {
      const record = JSON.stringify(reportReader.report(botId, item.key));
      const thread = threadShape(await itemsOf());
      let answeredRev: number | undefined;
      let error: string | undefined;
      try {
        answeredRev = (await handlers['thread.retryReportBlock']({ botId, itemKey: item.key, componentId })).rev;
      } catch (cause) {
        error = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
      }
      const after = await itemsOf();
      attempts.push({
        itemKey: item.key, componentId, ...(answeredRev === undefined ? {} : { answeredRev }), ...(error === undefined ? {} : { error }),
        recordUnchanged: JSON.stringify(reportReader.report(botId, item.key)) === record,
        threadUnchanged: threadShape(after) === thread && !after.some(({ kind }) => kind === 'working'),
      });
    }
  }
  return attempts;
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
  /** The Host store's reports: with it the run records cited texts and drives a single-block retry after its Turns. */
  readonly reportReader?: ReportReader;
  /**
   * Close and reopen the thread before each later Turn. A reopened thread drops its engine session (ADR-057 D4), so the
   * next Turn starts fresh and can find an earlier report only through `read_report`; the thread's reports stay.
   */
  readonly freshSession?: boolean;
  /** Optional Host provider key on the same engine (e.g. `codex:sol`); defaults to the engine's device-default key. */
  readonly provider?: string;
  /** Optional per-thread reasoning effort pick (ADR-064 D6), set via `threadModel` without touching user config. */
  readonly effort?: string;
}

/** Runs one scenario's Turns, in order, in a new Bot. A Turn that ends without any MCP call stops the scenario. */
export async function runScenario(options: ScenarioOptions): Promise<RunRecord> {
  const { handlers, daemon, engine, runtime, scenario, locale, timeoutMs } = options;
  const startedAt = new Date();
  const botId = await createCheckBot(handlers, engine, options.toolsetsRevision, `${scenario.id} ${locale}`);
  const provider = options.provider ?? ENGINES[engine].model;
  // Report creation and patching belong to one executor thread (ADR-057 D2/D4).
  const { configuration } = await handlers['settings.providers'](undefined);
  await handlers['settings.setProviders']({ configuration: { ...configuration, bots: {
    ...configuration.bots,
    [botId]: {
      overlays: { [provider]: { classification: { tier: 'deep', capabilities: ['reasoning'] } } },
      ...(options.effort === undefined ? {} : { threadModel: { model: provider, effort: options.effort } }),
    },
  } } });
  const { threadId } = await handlers['thread.open']({ requestId: randomUUID(), botId, title: 'Report checks', provider });
  const turns: TurnRecord[] = [];
  for (const [index, prompts] of scenario.turns.entries()) {
    const prompt = prompts[locale];
    if (index > 0 && options.freshSession === true) {
      await handlers['thread.close']({ threadId });
      await handlers['thread.reopen']({ threadId });
    }
    const record = await runTurn({
      handlers, daemon, botId, threadId, turn: index + 1, prompt, timeoutMs, ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
      ...(options.reportReader === undefined ? {} : { reportReader: options.reportReader }),
    });
    turns.push(record);
    options.onTurn?.(record);
    if (record.mcpCalls.length === 0 && record.conclusion !== 'replied') break;
  }
  const finalReports = new Map(turns.flatMap(({ reports }) => reports.map(report => [report.key, report] as const)));
  const cited = [...finalReports.values()].flatMap(report => report.citedTexts ?? []);
  const rawKeys = turns.flatMap(turn => turn.readReportRawKeys);
  const retries = options.reportReader === undefined ? undefined : await driveRetries(handlers, options.reportReader, botId, threadId);
  const checks: RunChecks = {
    ...discoveryChecks(scenario, locale, turns, options.freshSession),
    readReportRawValues: { pass: rawKeys.length === 0, keys: rawKeys },
    citedTexts: { texts: cited.length, resolved: cited.filter(citedTextResolved).length },
    ...(retries === undefined ? {} : {
      retry: {
        pass: retries.length > 0 && retries.every(({ error, answeredRev, itemKey, recordUnchanged, threadUnchanged }) =>
          error === undefined && recordUnchanged && threadUnchanged && answeredRev === finalReports.get(itemKey)?.rev),
        attempts: retries,
      },
    }),
  };
  return {
    format: 'byok-report-check/v1', dataset: FIXTURE_DATASET,
    engine: {
      id: engine, ...(runtime?.version === undefined ? {} : { version: runtime.version }), ...(runtime?.verdict === undefined ? {} : { verdict: runtime.verdict }),
      ...(runtime?.executableSource === undefined ? {} : { executableSource: runtime.executableSource }),
    },
    labels: options.labels ?? {}, ...(options.freshSession === true ? { freshSession: true as const } : {}), scenario: { id: scenario.id, revision: SCENARIO_REVISION }, locale, botId,
    startedAt: startedAt.toISOString(), elapsedMs: Date.now() - startedAt.getTime(), turns, checks,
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
  /** The S3 acceptance measures (#2974), over all runs and per locale. */
  readonly s3: S3Summary;
}

/** Turns that formed or patched a report, and refused over all create-and-edit calls (`render_widget`, `compose_report`, `patch_report`). */
export interface S3Measures {
  readonly turns: number;
  readonly formed: number;
  readonly formedPerTurn: number | null;
  readonly createEditCalls: number;
  readonly createEditRefused: number;
  readonly refusedRatio: number | null;
}

export interface S3Summary extends S3Measures {
  readonly byLocale: Readonly<Partial<Record<Locale, S3Measures>>>;
  /** First-call admission: the first create-and-edit call of each Turn that made one, accepted. */
  readonly firstCallAdmitted: { readonly turns: number; readonly admitted: number };
  /** Figure refusals by code: how many, and how many the next attempt at the same surface fixed (accepted). */
  readonly figureRefusals: Readonly<Record<string, { readonly count: number; readonly nextAccepted: number; readonly noNextCall: number }>>;
  readonly resumedEdit: { readonly turns: number; readonly pass: number };
  readonly freshDiscovery: { readonly turns: number; readonly pass: number };
  readonly idFreeDiscovery: { readonly turns: number; readonly pass: number; readonly sessionMemory: number };
  readonly bindingAdded: { readonly turns: number; readonly pass: number };
  readonly readReportRawValues: { readonly runs: number; readonly pass: number };
  readonly citedTexts: { readonly texts: number; readonly resolved: number };
  readonly retry: { readonly runs: number; readonly pass: number; readonly attempts: number };
  readonly maxBridgeBytes: number | null;
}

const CREATE_EDIT_TOOLS: ReadonlySet<string> = new Set([RENDER_WIDGET_TOOL, COMPOSE_REPORT_TOOL, PATCH_REPORT_TOOL]);

function s3Measures(turns: readonly TurnRecord[]): S3Measures {
  const createEdit = turns.flatMap(turn => turn.mcpCalls.filter(call => call.server === WIDGET_TOOLSET_ID && CREATE_EDIT_TOOLS.has(call.tool)));
  const refused = createEdit.filter(({ outcome }) => outcome === 'refused').length;
  const formed = turns.filter(turn => turn.reports.length > 0).length;
  return { turns: turns.length, formed, formedPerTurn: ratio(formed, turns.length), createEditCalls: createEdit.length, createEditRefused: refused, refusedRatio: ratio(refused, createEdit.length) };
}

function s3Summary(runs: readonly RunRecord[]): S3Summary {
  const turns = runs.flatMap(run => run.turns);
  const byLocale: Partial<Record<Locale, S3Measures>> = {};
  for (const locale of LOCALES) {
    const of = runs.filter(run => run.locale === locale).flatMap(run => run.turns);
    if (of.length > 0) byLocale[locale] = s3Measures(of);
  }
  const firsts = turns.flatMap(turn => {
    const first = turn.mcpCalls.find(call => call.server === WIDGET_TOOLSET_ID && CREATE_EDIT_TOOLS.has(call.tool));
    return first === undefined ? [] : [first];
  });
  const figures: Record<string, { count: number; nextAccepted: number; noNextCall: number }> = {};
  for (const refusal of turns.flatMap(turn => turn.figureRefusals)) {
    const entry = figures[refusal.code] ??= { count: 0, nextAccepted: 0, noNextCall: 0 };
    entry.count += 1;
    if (refusal.next === 'ok') entry.nextAccepted += 1;
    if (refusal.next === 'none') entry.noNextCall += 1;
  }
  const resumed = runs.flatMap(run => run.freshSession ? [] : run.checks.idFreeDiscovery);
  const fresh = runs.flatMap(run => run.freshSession ? run.checks.idFreeDiscovery : []);
  const discovery = [...resumed, ...fresh];
  const added = runs.flatMap(run => run.checks.bindingAdded);
  const retried = runs.flatMap(run => run.checks.retry === undefined ? [] : [run.checks.retry]);
  const bytes = turns.flatMap(turn => turn.reports.flatMap(({ bridgeBytes }) => bridgeBytes === undefined ? [] : [bridgeBytes]));
  return {
    ...s3Measures(turns), byLocale,
    firstCallAdmitted: { turns: firsts.length, admitted: firsts.filter(({ outcome }) => outcome === 'ok').length },
    figureRefusals: figures,
    resumedEdit: { turns: resumed.length, pass: resumed.filter(check => check.inPlace).length },
    freshDiscovery: { turns: fresh.length, pass: fresh.filter(check => check.pass).length },
    idFreeDiscovery: { turns: discovery.length, pass: discovery.filter(({ pass }) => pass).length, sessionMemory: discovery.filter(({ route }) => route === 'session_memory').length },
    bindingAdded: { turns: added.length, pass: added.filter(({ pass }) => pass).length },
    readReportRawValues: { runs: runs.length, pass: runs.filter(run => run.checks.readReportRawValues.pass).length },
    citedTexts: runs.reduce((sum, run) => ({ texts: sum.texts + run.checks.citedTexts.texts, resolved: sum.resolved + run.checks.citedTexts.resolved }), { texts: 0, resolved: 0 }),
    retry: { runs: retried.length, pass: retried.filter(({ pass }) => pass).length, attempts: retried.reduce((sum, { attempts }) => sum + attempts.length, 0) },
    maxBridgeBytes: bytes.length === 0 ? null : Math.max(...bytes),
  };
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
    conclusions, incompleteObservations: turns.filter(turn => !turn.observationComplete).length, s3: s3Summary(runs),
    ...(toolsList === undefined ? {} : {
      toolsList: {
        responseBytes: toolsList.responseBytes,
        tools: Object.fromEntries(toolsList.tools.map(({ name, toolBytes, inputSchemaBytes, descriptionBytes }) => [name, { toolBytes, inputSchemaBytes, descriptionBytes }])),
      },
    }),
  };
}
