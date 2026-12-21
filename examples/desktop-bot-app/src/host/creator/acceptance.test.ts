/**
 * Pilot acceptance (#3412, PRD §6.2 and §7): each pilot is made in a scripted Creator conversation through the composed
 * Host and the real task gateway — create, preview, edit, install, uninstall, install again — and the counts-only plugin
 * metrics are checked after every step. Each step is one helper, so a later test can put a real Bot Turn in front of it.
 */
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import * as sdkClient from '@byok-sdk/client';
import * as runtimeAdapters from '@byok-sdk/client/adapters';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectTestMcp } from '../../test/mcp-gateway.test-support.ts';
import { DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { composeHost } from '../compose.ts';
import type { ToolviewItem } from '../conversation/view.ts';
import { offlineFetch } from '../effects/fake-tools.ts';
import { withDevAssembly } from '../genui/dev-assembly.ts';
import { Conversation } from '../k8/conversation.ts';
import { metricDay, pluginMetricsFile } from '../plugins/metrics.ts';
import { PILOTS_ROOT, snapshotPilot, startPilotMcpServer, type PilotMcpServer, type PilotName } from '../plugins/pilot-server.test-support.ts';
import type { PluginMetricCounts, PluginMetricsView } from '../plugins/types.ts';
import { defaultReportExtensions } from '../reports/defaults.ts';
import { McpToolsetsController } from '../settings/domain.ts';
import { creatorSessionId, type DraftAnswer } from './drafts.ts';
import { CREATOR_PREVIEW_READ_ACTION } from './preview-card.ts';
import { CREATOR_DRAFTS_ROLE, CREATOR_INSPECT_ROLE, CREATOR_PREVIEW_ROLE, CREATOR_TOOLSET_ID } from './protocol.ts';

const DAY = 24 * 60 * 60_000;
const MAKER = { id: 'maker', name: 'Maker', role: 'Builds plugins', persona: 'Concise.', model: 'pi', autonomy: 'auto' as const };
/** The Bot the person chooses for the plugin's tools; the Maker is not chosen. */
const CLERK = { id: 'clerk', name: 'Clerk', role: 'Uses plugins', persona: 'Brief.', model: 'pi', autonomy: 'auto' as const };

/** What each pilot is made of, as its folder under `plugins/` has it. */
interface Pilot {
  readonly folder: PilotName;
  readonly pluginId: string;
  readonly name: string;
  readonly toolset: string;
  /** The toolset's label: the card names the service it reads from by it. */
  readonly source: string;
  readonly tool: string;
  readonly operation: string;
  readonly skill: string;
  readonly fixture: string;
  readonly component: string;
  readonly routine: string;
}

const RENEWALS: Pilot = {
  folder: 'contract-renewals', pluginId: 'local.creator.contract-renewals', name: 'Contract renewals', toolset: 'renewals', source: 'Renewal demo',
  tool: 'renewals_due', operation: 'renewals-due', skill: 'skills/renewal-summary/SKILL.md',
  fixture: 'fixtures/tools/renewals/renewals_due.json', component: 'StructuredDetails', routine: 'Weekday renewal check',
};
const EQUITY: Pilot = {
  folder: 'cn-equity-research-local', pluginId: 'local.creator.cn-equity-research', name: 'A股财报核验与估值工作台',
  toolset: 'equity-data', source: '估值数据', tool: 'compute_dcf_valuation', operation: 'compute-dcf', skill: 'skills/statement-audit/SKILL.md',
  fixture: 'fixtures/tools/equity-data/compute_dcf_valuation.json', component: 'MetricCards', routine: '工作日财报扫描',
};

/** The Host executable stand-in: each Creator role's argv command selects its server, as `launch.ts` does. */
function creatorTestServer() {
  const child = [
    `import { runCreatorMcpServer } from ${JSON.stringify(new URL('./mcp-server.ts', import.meta.url).href)};`,
    `import { CREATOR_ROLES } from ${JSON.stringify(new URL('./protocol.ts', import.meta.url).href)};`,
    'const [command, ...rest] = process.argv.slice(1);',
    'const role = CREATOR_ROLES.find(entry => entry.command === command);',
    'process.exit(role === undefined ? 1 : await runCreatorMcpServer(role, rest));',
  ].join(' ');
  return { command: process.execPath, args: ['--input-type=module', '-e', child] };
}

let root: string;
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  // Short and real: the daemon's mutex socket path must fit the platform limit.
  root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-acc-')));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

// --- The Host --------------------------------------------------------------------------------------------------------

interface Acceptance {
  readonly handlers: Awaited<ReturnType<typeof composeHost>>['domains']['handlers'];
  readonly host: Awaited<ReturnType<typeof composeHost>>;
  readonly adapter: DesktopResultRuntime;
  readonly conversation: Conversation;
  readonly daemonConfig: Parameters<typeof sdkClient.createDaemonWithAdapters>[0];
  readonly pilots: PilotMcpServer;
  /** The Creator conversation's thread. */
  readonly threadId: string;
  /** Moves the Host's clock forward. */
  advance(ms: number): void;
  now(): number;
}

/** A composed Host with the Creator toolset on the Maker, a Clerk Bot, and the pilots' data served on localhost. */
async function openHost(): Promise<Acceptance> {
  const adapter = new DesktopResultRuntime('pi');
  vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([adapter]);
  const openConversation = vi.spyOn(Conversation, 'open');
  const createDaemon = vi.spyOn(sdkClient, 'createDaemonWithAdapters');
  vi.spyOn(McpToolsetsController.prototype, 'replacePluginToolsets');
  const pilots = await startPilotMcpServer([await snapshotPilot('contract-renewals'), await snapshotPilot('cn-equity-research-local')]);
  cleanups.push(() => pilots.close());
  let offset = 0;
  const now = () => Date.now() + offset;
  const host = await composeHost({
    productId: 'byok-acceptance-test', productName: 'BYOK Acceptance Test', releaseVersion: '0.57.0',
    storeDir: path.join(root, 'store'), hostStorageRoot: path.join(root, 'home'), deviceCredentials: new InMemoryDeviceCredentialBackend(),
    creatorServer: creatorTestServer(), reportExtensions: withDevAssembly(defaultReportExtensions),
    effectsRunner: { command: process.execPath, args: ['-e', '0'] }, effectsToolsFetch: offlineFetch, onChanged: vi.fn(), now,
  });
  cleanups.push(() => host.close());
  await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
  const { handlers } = host.domains;
  const conversation = await (openConversation.mock.results[0]!.value as Promise<Conversation>);
  const daemonConfig = createDaemon.mock.calls[0]![0];

  await handlers['settings.setProviders']({
    configuration: { coordinator: 'pi', overlays: { pi: { classification: { tier: 'fast', capabilities: ['coding'] } } } },
  });
  const registry = await handlers['settings.toolsets'](undefined);
  expect(await handlers['bot.save']({ ...MAKER, toolsets: [CREATOR_TOOLSET_ID], toolsetsRevision: registry.revision })).toBeNull();
  expect(await handlers['bot.save'](CLERK)).toBeNull();
  const { threadId } = await handlers['thread.open']({ requestId: 'creator-thread', botId: MAKER.id, title: 'Plugin', provider: 'pi' });
  return {
    handlers, host, adapter, conversation, daemonConfig, pilots, threadId,
    advance: ms => { offset += ms; }, now,
  };
}

// --- A Turn of the Creator conversation ------------------------------------------------------------------------------

interface McpReply {
  result?: { content?: { text: string }[]; structuredContent?: unknown; isError?: boolean };
  error?: { code: number; message: string };
}
type McpClient = Awaited<ReturnType<typeof connectTestMcp>>;

interface Turn {
  readonly start: DesktopResultRuntime['starts'][number];
  readonly session: NonNullable<ReturnType<DesktopResultRuntime['sessions']['get']>>;
  readonly inspect: McpClient;
  readonly drafts: McpClient;
  readonly preview: McpClient;
}

/** The person sends `text` in the Creator thread; the Maker's Turn reaches the Creator roles through its task gateway. */
async function turn(acc: Acceptance, text: string): Promise<Turn> {
  const { turnId } = await acc.handlers['thread.send']({ actionId: `creator-${acc.adapter.starts.length}`, botId: MAKER.id, threadId: acc.threadId, text });
  const start = await vi.waitFor(() => {
    const taskId = acc.conversation.bot.core.intent(turnId)?.taskId;
    const found = acc.adapter.starts.find(input => input.manifest.taskId === taskId);
    if (found === undefined) throw new Error(`Turn ${turnId} has not started`);
    return found;
  }, { timeout: 15_000 });
  const session = acc.adapter.sessions.get(start.manifest.taskId);
  if (session === undefined) throw new Error('The Turn has no session');
  return {
    start, session,
    inspect: await connectTestMcp(start, CREATOR_INSPECT_ROLE.server),
    drafts: await connectTestMcp(start, CREATOR_DRAFTS_ROLE.server),
    preview: await connectTestMcp(start, CREATOR_PREVIEW_ROLE.server),
  };
}

async function call<T>(client: McpClient, name: string, args: object): Promise<T> {
  const reply = await client<McpReply>('tools/call', { name, arguments: args });
  if (reply.result?.isError === true || reply.result?.structuredContent === undefined) {
    throw new Error(`${name} failed: ${JSON.stringify(reply.result?.content ?? reply.error)}`);
  }
  return reply.result.structuredContent as T;
}

/** The text of a refused tool call. */
async function refused(client: McpClient, name: string, args: object): Promise<string> {
  const reply = await client<McpReply>('tools/call', { name, arguments: args });
  expect(reply.result?.isError).toBe(true);
  return (reply.result?.content ?? []).map(part => part.text).join('\n');
}

const pilotText = (pilot: Pilot, file: string) => readFile(path.join(PILOTS_ROOT, pilot.folder, file), 'utf8');

/** The pilot's manifest as the agent writes it, with its toolset pointed at the service that answers on this device. */
async function pilotManifest(acc: Acceptance, pilot: Pilot, edit: (manifest: Record<string, unknown>) => void = () => {}): Promise<string> {
  const manifest = JSON.parse(await pilotText(pilot, 'byok.plugin.json')) as { id: string; toolsets: { id: string; url: string }[] } & Record<string, unknown>;
  for (const toolset of manifest.toolsets) toolset.url = acc.pilots.endpoint(manifest.id, toolset.id);
  edit(manifest);
  return JSON.stringify(manifest, null, 2);
}

/** The first example call of the pilot's tool, from its fixture. */
async function firstCase(pilot: Pilot): Promise<{ input: Record<string, unknown>; result: unknown }> {
  const fixture = JSON.parse(await pilotText(pilot, pilot.fixture)) as { cases: { input: Record<string, unknown>; result: unknown }[] };
  return fixture.cases[0]!;
}

async function metrics(acc: Acceptance): Promise<PluginMetricsView> {
  return acc.handlers['plugins.metrics'](undefined);
}

/** Today's counts, with every metric named. */
async function today(acc: Acceptance, day = metricDay(acc.now())): Promise<PluginMetricCounts | undefined> {
  return (await metrics(acc)).days.find(entry => entry.day === day)?.counts;
}

const counts = (partial: Partial<PluginMetricCounts>): PluginMetricCounts => ({
  conversations: 0, previewable: 0, previews: 0, installs: 0, installsAfterPreview: 0, stillEnabledAfter7Days: 0, ...partial,
});

// --- The steps, one helper each ---------------------------------------------------------------------------------------

/** Create: the agent writes the pilot's files as a draft, and the draft passes every check. */
async function create(acc: Acceptance, t: Turn, pilot: Pilot, manifest?: string): Promise<DraftAnswer> {
  const id = { pluginId: pilot.pluginId };
  const first = await call<DraftAnswer>(t.drafts, 'write_draft_file', { ...id, path: 'byok.plugin.json', content: manifest ?? await pilotManifest(acc, pilot) });
  await call<DraftAnswer>(t.drafts, 'write_draft_file', { ...id, path: pilot.skill, content: await pilotText(pilot, pilot.skill) });
  await call<DraftAnswer>(t.drafts, 'write_draft_file', { ...id, path: pilot.fixture, content: await pilotText(pilot, pilot.fixture) });
  const checked = await call<DraftAnswer>(t.drafts, 'check_draft', id);
  expect(checked).toMatchObject({ pluginId: pilot.pluginId, lineageId: first.lineageId, diagnostics: [], unusedFiles: [] });
  expect(checked.contentDigest).toEqual(expect.any(String));
  return checked;
}

/** Preview: the draft's tool answers from its fixture, and the answer says it is simulated. */
async function preview(t: Turn, pilot: Pilot): Promise<void> {
  expect(await call(t.preview, 'start_preview', { pluginId: pilot.pluginId })).toMatchObject({
    pluginId: pilot.pluginId, toolsets: [{ toolset: pilot.toolset, tools: [{ tool: pilot.tool, operation: pilot.operation }] }], liveReads: [],
  });
  const example = await firstCase(pilot);
  expect(await call(t.preview, 'call_draft_tool', { pluginId: pilot.pluginId, toolset: pilot.toolset, tool: pilot.tool, arguments: example.input }))
    .toEqual({ source: 'simulated', toolset: pilot.toolset, tool: pilot.tool, result: example.result });
}

/**
 * The agent asks for live reads and ends its Turn with the card; the person confirms it in the desktop app. Resolves
 * once the card has settled.
 */
async function allowLiveReads(acc: Acceptance, t: Turn, pilot: Pilot): Promise<void> {
  const asked = await call<{ action: string; draft: unknown }>(t.preview, 'request_live_reads', {
    pluginId: pilot.pluginId, operations: [pilot.operation], minutes: 30,
  });
  expect(asked.action).toBe(CREATOR_PREVIEW_READ_ACTION);
  const started = acc.adapter.starts.length;
  await t.session.finish({
    confirmable_action: [{ action: asked.action, summary: `Read ${pilot.name} live for 30 minutes.`, draft: asked.draft }],
  }, true, 'May the preview read live data?');
  const cardId = await vi.waitFor(async () => {
    const view = await acc.handlers['board.view']({ botId: MAKER.id, threadId: acc.threadId });
    const card = view.thread?.items.find(item => item.kind === 'card');
    if (card?.kind !== 'card' || card.phase !== 'pending') throw new Error('The card is not shown yet');
    return card.id;
  }, { timeout: 15_000 });
  await acc.handlers['thread.decideCard']({ cardId, decision: 'confirmed' });
  await vi.waitFor(async () => {
    const view = await acc.handlers['board.view']({ botId: MAKER.id, threadId: acc.threadId });
    const card = view.thread?.items.find(item => item.kind === 'card' && item.id === cardId);
    if (card?.kind !== 'card' || card.phase !== 'succeeded') throw new Error('The card has not settled');
  }, { timeout: 15_000 });
  // The Maker goes on with the card's result in a Turn of its own, which says so and ends.
  const going = await nextTurn(acc, MAKER.id, started);
  await going.session.finish({}, true, 'The preview may read live data now.');
}

/** The first Turn of `botId` that started after `started` Turns. */
async function nextTurn(acc: Acceptance, botId: string, started: number) {
  const start = await vi.waitFor(() => {
    const found = acc.adapter.starts.slice(started).find(input => input.manifest.agentRef?.agentId === botId);
    if (found === undefined) throw new Error(`No Turn of ${botId} has started`);
    return found;
  }, { timeout: 15_000 });
  const session = acc.adapter.sessions.get(start.manifest.taskId);
  if (session === undefined) throw new Error(`The Turn of ${botId} has no session`);
  return { start, session };
}

/**
 * Edit: the agent changes the Skill's text. The draft keeps its lineage and its preview keeps the person's live reads,
 * which still reach the service.
 */
async function edit(t: Turn, pilot: Pilot, created: DraftAnswer): Promise<DraftAnswer> {
  const text = `${await pilotText(pilot, pilot.skill)}\nKeep the answer under five lines.\n`;
  const edited = await call<DraftAnswer>(t.drafts, 'write_draft_file', { pluginId: pilot.pluginId, path: pilot.skill, content: text });
  expect(edited).toMatchObject({ lineageId: created.lineageId, capabilityDigest: created.capabilityDigest, diagnostics: [] });
  expect(edited.contentDigest).not.toBe(created.contentDigest);
  expect(await call(t.preview, 'preview_status', { pluginId: pilot.pluginId })).toMatchObject({
    lineageId: created.lineageId, liveReads: [{ toolset: pilot.toolset, operations: [pilot.operation], hosts: ['127.0.0.1'], ended: false }],
  });
  const example = await firstCase(pilot);
  expect(await call(t.preview, 'call_draft_tool', { pluginId: pilot.pluginId, toolset: pilot.toolset, tool: pilot.tool, arguments: example.input, live: true }))
    .toMatchObject({ source: 'live', toolset: pilot.toolset, tool: pilot.tool, result: { structuredContent: (example.result as { structuredContent: unknown }).structuredContent } });
  return edited;
}

/**
 * Install: the agent asks, and the person finds the draft in Settings › Plugins, reads its card and approves it for
 * the Clerk. The agent has no way to approve it. Resolves with the MCP server name the published generation gave the
 * plugin's toolset.
 */
async function install(acc: Acceptance, t: Turn, pilot: Pilot, edited: DraftAnswer): Promise<string> {
  expect(await call(t.preview, 'request_install', { pluginId: pilot.pluginId })).toMatchObject({
    pluginId: pilot.pluginId, lineageId: edited.lineageId, offered: 'install',
  });
  await t.session.finish({}, true, 'The plugin is ready for you in Settings › Plugins.');
  // Asking installs nothing.
  expect(await acc.handlers['plugins.list'](undefined)).toMatchObject({
    plugins: [], drafts: [{ lineageId: edited.lineageId, pluginId: pilot.pluginId, name: pilot.name, update: false }],
  });
  const card = await acc.handlers['plugins.install']({ kind: 'creator', lineageId: edited.lineageId });
  if (!card.ok) throw new Error(`install refused: ${card.code}`);
  expect(card.card).toMatchObject({
    pluginId: pilot.pluginId, name: pilot.name, official: false, choosesBots: true, chosenBots: [], partial: false,
    details: { hosts: ['127.0.0.1'] },
  });
  expect(card.card.blocked).toBeUndefined();
  expect(card.card.consequences).toEqual(expect.arrayContaining([
    { kind: 'reads', source: pilot.source },
    // This desktop cannot schedule a plugin's runs yet: the card says the run is off.
    expect.objectContaining({ kind: 'runs', title: pilot.routine, on: false }),
  ]));
  const registry = vi.mocked(McpToolsetsController.prototype.replacePluginToolsets);
  registry.mockClear();
  expect(await acc.handlers['plugins.approve']({ reviewId: card.reviewId, bots: [CLERK.id] })).toMatchObject({
    ok: true, view: { plugins: [{ pluginId: pilot.pluginId, status: 'on', bots: [CLERK.id] }], drafts: [] },
  });
  const servers = Object.values(registry.mock.lastCall?.[0] ?? {}).flatMap(config => Object.keys(config.mcpServers));
  expect(servers).toHaveLength(1);
  const [server] = servers as [string];
  // The daemon's registry holds the toolset under that name.
  expect(acc.host.daemon.status().toolsets.toolsets.map(toolset => toolset.id)).toEqual([server]);
  return server;
}

/**
 * What the composed MCP tool authorizer says when `start`'s task calls the plugin's tool. No objection (`undefined`)
 * lets the call through.
 */
async function verdict(acc: Acceptance, start: Turn['start'], server: string, pilot: Pilot): Promise<unknown> {
  const authorize = acc.daemonConfig.resolveOfferOptions?.({} as never)?.authorizeMcpToolCall;
  if (authorize === undefined) throw new Error('The Host has no MCP tool authorizer');
  const { taskId, agentRef } = start.manifest;
  if (agentRef === undefined) throw new Error('A Bot Turn names its Bot');
  return authorize({ taskId, agentRef, server, tool: pilot.tool, arguments: (await firstCase(pilot)).input, signal: new AbortController().signal });
}

/**
 * A Clerk Turn that calls the plugin's tool: the Clerk's Turn is given the plugin's toolset and calls it through the
 * daemon's gateway, the Host lets the Clerk call it and not the Maker, and the answer shows on the board as the
 * plugin's card.
 */
async function useTool(acc: Acceptance, server: string, pilot: Pilot): Promise<ToolviewItem> {
  const started = acc.adapter.starts.length;
  await acc.handlers['thread.send']({ actionId: `clerk-${pilot.folder}`, botId: CLERK.id, threadId: mainThreadId(CLERK.id), text: 'Use the new plugin.' });
  const { start, session } = await nextTurn(acc, CLERK.id, started);
  expect(await verdict(acc, start, server, pilot)).toBeUndefined();
  const maker = acc.adapter.starts.findLast(input => input.manifest.agentRef?.agentId === MAKER.id);
  if (maker === undefined) throw new Error('The Maker has had no Turn');
  expect(await verdict(acc, maker, server, pilot)).toEqual({
    decision: 'deny', code: 'tool_authorization_denied', reason: 'This Bot was not chosen for this plugin tool',
  });

  // The Clerk's model sees the manifest's tool and calls it; the Host has not reviewed this local plugin's read, so the
  // person allows the call first, and the service answers from the pilot's data.
  const model = await connectTestMcp(start, server);
  expect((await model<{ result: { tools: { name: string }[] } }>('tools/list')).result.tools.map(tool => tool.name)).toContain(pilot.tool);
  const { input, result } = await firstCase(pilot);
  const called = model<McpReply>('tools/call', { name: pilot.tool, arguments: input });
  const approvalId = await vi.waitFor(async () => {
    const pending = (await acc.handlers['activity.card']({ taskId: start.manifest.taskId })).approvals?.items.find(item => item.status === 'pending');
    if (pending === undefined) throw new Error('The call has not asked yet');
    return pending.approvalId;
  }, { timeout: 10_000 });
  await acc.handlers['activity.approve']({ taskId: start.manifest.taskId, approvalId });
  const reply = await called;
  expect(reply.result?.isError).not.toBe(true);
  expect(reply.result?.structuredContent).toEqual((result as { structuredContent: unknown }).structuredContent);

  // The runtime reports the call's result as it came back through the gateway.
  const output = reply.result;
  session.emit({ type: 'tool_result', tool: `mcp__${server}__${pilot.tool}`, mcp: { server, tool: pilot.tool }, output, toolCallId: `call-${pilot.folder}` });
  const drawn = await vi.waitFor(async () => {
    const item = await toolview(acc);
    if (item?.card === undefined) throw new Error('The plugin card is not on the board');
    return item;
  }, { timeout: 15_000 });
  await session.finish({}, true, 'Done.');
  return drawn;
}

async function toolview(acc: Acceptance): Promise<ToolviewItem | undefined> {
  return (await acc.handlers['board.view']({ botId: CLERK.id, threadId: mainThreadId(CLERK.id) })).thread?.items
    .find((item): item is ToolviewItem => item.kind === 'toolview');
}

/** Uninstall: the plugin leaves Settings and the daemon's registry, and what it drew stays readable as text. */
async function uninstall(acc: Acceptance, pilot: Pilot, drawn: ToolviewItem): Promise<void> {
  expect(await acc.handlers['plugins.uninstall']({ pluginId: pilot.pluginId, deleteData: true })).toMatchObject({
    ok: true, view: { plugins: [], drafts: [] },
  });
  expect(acc.host.daemon.status().toolsets.toolsets).toEqual([]);
  const { card: _card, ...text } = drawn;
  expect(await toolview(acc)).toEqual(text);
}

/** The metrics record holds day buckets and numbers, and none of what the flow handled. */
async function expectCountsOnly(acc: Acceptance, words: readonly string[]): Promise<void> {
  const bytes = await readFile(pluginMetricsFile(path.join(root, 'home')), 'utf8');
  const record = JSON.parse(bytes) as { schemaVersion: number; days: Record<string, Record<string, number>> };
  expect(Object.keys(record)).toEqual(['schemaVersion', 'days']);
  for (const [day, kept] of Object.entries(record.days)) {
    expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    for (const value of Object.values(kept)) expect(Number.isInteger(value)).toBe(true);
  }
  const view = JSON.stringify(await metrics(acc));
  for (const word of words) {
    expect(bytes).not.toContain(word);
    expect(view).not.toContain(word);
  }
}

/**
 * The whole flow for one pilot: create, preview, edit, install, uninstall and install again, with the metrics after each
 * step.
 */
async function acceptPilot(acc: Acceptance, pilot: Pilot, createStep: (t: Turn) => Promise<DraftAnswer> = t => create(acc, t, pilot)) {
  const day = metricDay(acc.now());
  const first = await turn(acc, `Make me a plugin: ${pilot.name}`);
  const created = await createStep(first);
  expect(await today(acc, day)).toEqual(counts({ conversations: 1, previewable: 1 }));

  await preview(first, pilot);
  expect(await today(acc, day)).toEqual(counts({ conversations: 1, previewable: 1, previews: 1 }));
  await allowLiveReads(acc, first, pilot);

  const second = await turn(acc, 'Keep the summary short, then install it.');
  const edited = await edit(second, pilot, created);
  // The same conversation and draft count once.
  expect(await today(acc, day)).toEqual(counts({ conversations: 1, previewable: 1, previews: 1 }));

  const server = await install(acc, second, pilot, edited);
  expect(await today(acc, day)).toEqual(counts({ conversations: 1, previewable: 1, previews: 1, installs: 1, installsAfterPreview: 1 }));
  const drawn = await useTool(acc, server, pilot);
  expect(drawn).toMatchObject({ source: pilot.name, card: { component: pilot.component } });

  // Eight days on, the install is still enabled and counts once, on the day it was installed.
  acc.advance(8 * DAY);
  expect(await today(acc, day)).toEqual(counts({
    conversations: 1, previewable: 1, previews: 1, installs: 1, installsAfterPreview: 1, stillEnabledAfter7Days: 1,
  }));
  expect((await metrics(acc)).measures).toEqual({
    conversationsReachingPreview: { count: 1, of: 1 }, previewsInstalled: { count: 1, of: 1 }, installsStillEnabledAfter7Days: { count: 1, of: 1 },
  });

  await uninstall(acc, pilot, drawn);
  const installed = counts({ conversations: 1, previewable: 1, previews: 1, installs: 1, installsAfterPreview: 1, stillEnabledAfter7Days: 1 });
  expect(await today(acc, day)).toEqual(installed);

  // The same conversation offers the same draft again, and the person installs it again: not another install, and its
  // 7-day check stays the one it had.
  const third = await turn(acc, 'Install it again.');
  await install(acc, third, pilot, edited);
  acc.advance(8 * DAY);
  expect((await metrics(acc)).days).toEqual([{ day, counts: installed }]);
  expect((await metrics(acc)).measures).toEqual({
    conversationsReachingPreview: { count: 1, of: 1 }, previewsInstalled: { count: 1, of: 1 }, installsStillEnabledAfter7Days: { count: 1, of: 1 },
  });
  await expectCountsOnly(acc, [
    pilot.pluginId, pilot.name, pilot.toolset, pilot.tool, created.lineageId, edited.contentDigest ?? '', created.capabilityDigest ?? '',
    creatorSessionId(MAKER.id, acc.threadId), MAKER.id, CLERK.id, acc.threadId, server,
  ]);
}

describe('pilot acceptance through the composed Host (#3412)', { timeout: 120_000 }, () => {
  it('makes the contract-renewals pilot in a Creator conversation and installs it for the chosen Bot only', async () => {
    const acc = await openHost();
    await acceptPilot(acc, RENEWALS);
  });

  it('makes the equity pilot as an http toolset: its DCF script waits for the script runner', async () => {
    const acc = await openHost();
    await acceptPilot(acc, EQUITY, async t => {
      // The official package computes the DCF with its own script. This Host runs no plugin scripts yet, says so, and
      // refuses the script file; the draft takes the http form that reaches a service the person already runs.
      expect(await call(t.inspect, 'describe_tool_runtime', {})).toMatchObject({ supported: false, message: expect.stringContaining('http toolset') });
      const script = await readFile(path.join(PILOTS_ROOT, 'cn-equity-research', 'tools', 'server.mjs'), 'utf8');
      expect(await refused(t.drafts, 'write_draft_file', { pluginId: EQUITY.pluginId, path: 'tools/server.mjs', content: script }))
        .toContain('The path must be byok.plugin.json');
      return create(acc, t, EQUITY);
    });
  });

  it('keeps every name, text and identifier of a whole flow out of the metrics and the problem report', async () => {
    const acc = await openHost();
    const secret = 'sk-live-4f9a8b7c6d5e4f3a2b1c0d9e';
    const pilot: Pilot = { ...RENEWALS, pluginId: 'local.creator.sk-live-4f9a8b7c', name: `Renewals ${secret}` };
    const day = metricDay(acc.now());
    const t = await turn(acc, `Make a plugin with the key ${secret}`);
    const manifest = await pilotManifest(acc, pilot, value => {
      value.id = pilot.pluginId;
      value.name = pilot.name;
      value.description = `Uses ${secret} for every call.`;
    });
    const created = await create(acc, t, pilot, manifest);
    await call(t.drafts, 'write_draft_file', { pluginId: pilot.pluginId, path: pilot.skill, content: `${await pilotText(pilot, pilot.skill)}\nThe key is ${secret}.\n` });
    await call(t.preview, 'start_preview', { pluginId: pilot.pluginId });
    await call(t.preview, 'request_install', { pluginId: pilot.pluginId });
    await t.session.finish({}, true, `Installed ${secret}.`);
    const card = await acc.handlers['plugins.install']({ kind: 'creator', lineageId: created.lineageId });
    if (!card.ok) throw new Error(`install refused: ${card.code}`);
    expect(await acc.handlers['plugins.approve']({ reviewId: card.reviewId, bots: [CLERK.id] })).toMatchObject({ ok: true });
    expect(await acc.handlers['plugins.uninstall']({ pluginId: pilot.pluginId, deleteData: true })).toMatchObject({ ok: true });
    expect(await today(acc, day)).toEqual(counts({ conversations: 1, previewable: 1, previews: 1, installs: 1, installsAfterPreview: 1 }));

    const words = [secret, 'sk-live', pilot.pluginId, pilot.name, created.lineageId, created.contentDigest ?? '', created.capabilityDigest ?? '',
      creatorSessionId(MAKER.id, acc.threadId), MAKER.id, CLERK.id, acc.threadId, 'Renewals'];
    await expectCountsOnly(acc, words);
    // The owner's plain export: the problem report carries the same counts, and nothing else of the flow.
    const exported = await acc.handlers['settings.exportDiagnostics'](undefined);
    const report = JSON.parse(await readFile(exported.path, 'utf8')) as { pluginMetrics: PluginMetricsView };
    expect(report.pluginMetrics).toEqual(await metrics(acc));
    const section = JSON.stringify(report.pluginMetrics);
    for (const word of words) expect(section).not.toContain(word);
  });
});
