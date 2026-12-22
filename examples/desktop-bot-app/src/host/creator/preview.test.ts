import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CardConfirmer } from '@byok-sdk/bot-collaboration/host-kit';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { connectMcpHttp } from '@byok-sdk/client';
import { InMemorySecretStore } from '@byok-sdk/keys';
import type { Json } from '@byok-sdk/server/execution-core';
import { afterEach, describe, expect, it } from 'vitest';
import { PLUGIN_SECRET_SCOPE } from '../../custody/tool.ts';
import { createGenUiRuntime, type GenUiRuntime } from '../genui/config.ts';
import { DEV_GENUI_CATALOG } from '../genui/dev-assembly.ts';
import { createFinanceGenUiConfig } from '../genui/finance-assembly.ts';
import { startToolServer, type ToolServer } from '../plugins/http-toolsets.test-support.ts';
import { pluginSecretName, pluginSecrets, PluginHttpToolsets } from '../plugins/toolsets.ts';
import { CREATOR_STAGING_DIR, creatorSessionId, type DraftAnswer } from './drafts.ts';
import { pluginGenUiValidator } from './genui.ts';
import { recordedCreatorPlugins, type RecordedCreatorPlugins } from './plugins.test-support.ts';
import { PREVIEW_LIFETIME_MS } from './preview.ts';
import { CREATOR_PREVIEW_READ_ACTION, type PreviewReadDraft } from './preview-card.ts';
import { CREATOR_DRAFTS_ROLE, CREATOR_PREVIEW_ROLE, type CreatorOutcome, type CreatorRole } from './protocol.ts';
import { CreatorService, type CreatorCaller } from './service.ts';

const PILOT = fileURLToPath(new URL('../../../plugins/contract-renewals/', import.meta.url));
const RENEWALS = 'local.creator.contract-renewals';
const SKILL = 'skills/renewal-summary/SKILL.md';
const DUE_FIXTURE = 'fixtures/tools/renewals/renewals_due.json';
const TERMS_FIXTURE = 'fixtures/tools/renewals/contract_terms.json';
const PRODUCT = 'creator-preview-test';
const START = Date.UTC(2026, 11, 20, 9, 0, 0);
const MINUTE = 60_000;

/** Each assertion names a task; each task runs a Turn on one thread of the Maker Bot. */
const TURNS: Readonly<Record<string, ReturnType<CreatorCaller['activeTurn']>>> = {
  'task-a': { botId: 'maker', threadId: 'thread-a' },
  'task-b': { botId: 'maker', threadId: 'thread-b' },
  'task-main': { botId: 'maker', threadId: mainThreadId('maker') },
};

function productRuntime(): GenUiRuntime {
  const finance = createFinanceGenUiConfig();
  return createGenUiRuntime({ ...finance, catalogs: [...(finance.catalogs ?? []), DEV_GENUI_CATALOG] });
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Harness {
  readonly root: string;
  readonly server: ToolServer;
  readonly creator: CreatorService;
  readonly toolsets: PluginHttpToolsets;
  readonly secrets: InMemorySecretStore<string>;
  readonly plugins: RecordedCreatorPlugins;
  advance(ms: number): void;
}

/** A Creator over a real draft workspace, the installed toolsets' opener and gateway, and a localhost MCP server. */
async function harness(plugins: RecordedCreatorPlugins = recordedCreatorPlugins()): Promise<Harness> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'byok-preview-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const server = await startToolServer();
  cleanups.push(() => server.close());
  const shutdown = new AbortController();
  cleanups.push(async () => shutdown.abort());
  const secrets = new InMemorySecretStore<string>();
  const toolsets = new PluginHttpToolsets({
    oauth: { status: async () => 'none', connect: () => Promise.reject(new Error('no sign-in')), probe: async () => 'none' },
    connectHttp: connectMcpHttp, secrets: pluginSecrets(secrets), lineage: () => undefined, shutdown: shutdown.signal,
    journal: { begin: async () => { throw new Error('a preview journals nothing'); }, answered: async () => {}, unanswered: async () => {} },
    pin: () => { throw new Error('a preview holds no generation'); },
  });
  let now = START;
  const genui = productRuntime();
  const creator = new CreatorService({
    authorize: async assertion => ({ taskId: String(assertion), agentRef: { agentId: 'maker', profileRevision: 'r1' } }),
    callerOf: ({ taskId }) => ({ activeTurn: () => TURNS[taskId] }),
    genui,
    genUi: pluginGenUiValidator(genui),
    facts: { productId: PRODUCT, hostStorageRoot: root, reservedSkillIds: () => [], reservedToolsetIds: () => [], reservedReportKinds: [] },
    connectLive: (toolset, lineageId, signal) => toolsets.connectPreview(toolset, lineageId, signal),
    plugins: plugins.port,
    now: () => now,
  });
  cleanups.push(() => creator.close());
  return { root, server, creator, toolsets, secrets, plugins, advance: ms => { now += ms; } };
}

async function call<T>(creator: CreatorService, role: CreatorRole, task: string, tool: string, args: unknown): Promise<CreatorOutcome<T>> {
  const response = await creator.handlers[role.route]!(new Request(new URL(role.route, 'http://127.0.0.1:1'), {
    method: 'POST', body: JSON.stringify({ assertion: task, tool, arguments: args }),
  }));
  expect(response.status).toBe(200);
  return await response.json() as CreatorOutcome<T>;
}

async function value<T>(creator: CreatorService, role: CreatorRole, task: string, tool: string, args: unknown): Promise<T> {
  const outcome = await call<T>(creator, role, task, tool, args);
  if (!outcome.ok) throw new Error(`${tool} failed: ${outcome.failure.message}`);
  return outcome.value;
}

const preview = <T = Record<string, any>>(h: Harness, task: string, tool: string, args: unknown) =>
  call<T>(h.creator, CREATOR_PREVIEW_ROLE, task, tool, args);
const previewValue = <T = Record<string, any>>(h: Harness, task: string, tool: string, args: unknown) =>
  value<T>(h.creator, CREATOR_PREVIEW_ROLE, task, tool, args);
const write = (h: Harness, task: string, file: string, content: string) =>
  value<DraftAnswer>(h.creator, CREATOR_DRAFTS_ROLE, task, 'write_draft_file', { pluginId: RENEWALS, path: file, content });

const DUE = { pluginId: RENEWALS, toolset: 'renewals', tool: 'renewals_due' };
const TERMS = { pluginId: RENEWALS, toolset: 'renewals', tool: 'contract_terms' };

/**
 * The contract-renewals pilot pointed at `url`, with a second read that takes two fields and a write. `edit` changes it
 * further.
 */
async function manifestText(url: string, edit?: (manifest: Record<string, any>) => void): Promise<string> {
  const manifest = JSON.parse(await readFile(path.join(PILOT, 'byok.plugin.json'), 'utf8')) as Record<string, any>;
  manifest.toolsets[0].url = url;
  manifest.operations.push({
    id: 'contract-terms', toolset: 'renewals', tool: 'contract_terms', description: 'Read the renewal terms of one contract.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['reference', 'withHistory'],
      properties: { reference: { type: 'string', minLength: 1, maxLength: 32 }, withHistory: { type: 'boolean' } },
    },
    effect: 'read',
  }, {
    id: 'create-note', toolset: 'renewals', tool: 'create_note', description: 'Create a renewal note.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['key', 'text'],
      properties: { key: { type: 'string', minLength: 1, maxLength: 64 }, text: { type: 'string', minLength: 1, maxLength: 200 } },
    },
    effect: 'write', confirmable: { title: 'Create a renewal note', risk: 'medium', recovery: 'confirm' },
  });
  edit?.(manifest);
  return JSON.stringify(manifest, null, 2);
}

const TERMS_CASES = JSON.stringify({
  cases: [{ input: { reference: 'DEMO-01', withHistory: true }, result: { content: [{ type: 'text', text: 'DEMO-01 renews yearly' }] } }],
});

/** Writes the draft in the task's conversation and checks that it passes, as the agent would before a preview. */
async function draft(h: Harness, task: string, edit?: (manifest: Record<string, any>) => void): Promise<DraftAnswer> {
  await write(h, task, 'byok.plugin.json', await manifestText(h.server.url, edit));
  await write(h, task, SKILL, await readFile(path.join(PILOT, SKILL), 'utf8'));
  await write(h, task, DUE_FIXTURE, await readFile(path.join(PILOT, DUE_FIXTURE), 'utf8'));
  const answer = await write(h, task, TERMS_FIXTURE, TERMS_CASES);
  expect(answer.diagnostics).toEqual([]);
  return answer;
}

/** The owner decides a live-read card proposed in `threadId`; resolves with what the card settled with. */
async function decide(h: Harness, threadId: string, cardDraft: unknown, confirmedBy: CardConfirmer = 'owner'): Promise<{ result: Json } | { error: string }> {
  let settled!: (outcome: { result: Json } | { error: string }) => void;
  const done = new Promise<{ result: Json } | { error: string }>(resolve => { settled = resolve; });
  const start = h.creator.conversation.connector(
    { owner: () => undefined, settle: async (_cardId, outcome) => settled(outcome) },
    () => ({ botId: 'maker', threadId, confirmedBy }),
  );
  expect(start({ id: 'card-1', action: CREATOR_PREVIEW_READ_ACTION, draft: cardDraft as Json, deadlineAt: START + MINUTE }, new AbortController().signal)).toBe(true);
  return done;
}

/** Asks for live reads in `task`'s conversation and has the owner confirm the card. */
async function allow(h: Harness, task: string, threadId: string, operations = ['renewals-due'], minutes = 10): Promise<PreviewReadDraft> {
  const { draft: cardDraft } = await previewValue<{ draft: PreviewReadDraft }>(h, task, 'request_live_reads', { pluginId: RENEWALS, operations, minutes });
  expect(h.creator.conversation.validateDraft(cardDraft as unknown as Json)).toBeUndefined();
  expect(await decide(h, threadId, cardDraft)).toMatchObject({ result: { toolset: 'renewals', operations } });
  return cardDraft;
}

const liveCalls = (h: Harness) => h.server.seen.calls.map(entry => entry.name);

describe('Creator session preview', () => {
  it('replays fixtures by exact input in any key order, labels every answer and never runs a routine', async () => {
    const h = await harness();
    await draft(h, 'task-a');
    const started = await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    expect(started).toMatchObject({
      pluginId: RENEWALS,
      endsAt: new Date(START + PREVIEW_LIFETIME_MS).toISOString(),
      toolsets: [{ toolset: 'renewals', tools: [
        { tool: 'renewals_due', operation: 'renewals-due', fixtureCases: 7 },
        { tool: 'contract_terms', operation: 'contract-terms', fixtureCases: 1 },
      ] }],
      neverRuns: { writeOperations: ['create-note'], routines: ['weekday-renewals'] },
      liveReads: [],
    });

    const due = await previewValue(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 5 } });
    const cases = JSON.parse(await readFile(path.join(PILOT, DUE_FIXTURE), 'utf8')) as { cases: { result: unknown }[] };
    expect(due).toEqual({ source: 'simulated', toolset: 'renewals', tool: 'renewals_due', result: cases.cases[2]!.result });
    const reordered = await previewValue(h, 'task-a', 'call_draft_tool', { ...TERMS, arguments: { withHistory: true, reference: 'DEMO-01' } });
    expect(reordered).toMatchObject({ source: 'simulated', result: { content: [{ type: 'text', text: 'DEMO-01 renews yearly' }] } });

    // Exact JSON values: a 1 is not true, and a day the fixtures lack has no answer.
    for (const [request, cases] of [
      [{ ...TERMS, arguments: { reference: 'DEMO-01', withHistory: 1 } }, '1 case'],
      [{ ...DUE, arguments: { days: 6 } }, '7 cases'],
    ] as const) {
      const refused = await preview(h, 'task-a', 'call_draft_tool', request);
      expect(refused).toMatchObject({ ok: false, failure: { code: 'not_found' } });
      expect(!refused.ok && refused.failure.message).toContain(cases);
    }
    expect(liveCalls(h)).toEqual([]);
  });

  it('keeps two conversations previewing the same plugin apart, with their own permissions', async () => {
    const h = await harness();
    const a = await draft(h, 'task-a');
    const b = await draft(h, 'task-b');
    expect(a.lineageId).not.toBe(b.lineageId);
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    await previewValue(h, 'task-b', 'start_preview', { pluginId: RENEWALS });

    const cardDraft = await allow(h, 'task-a', 'thread-a');
    expect(cardDraft).toMatchObject({ lineageId: a.lineageId, host: '127.0.0.1', minutes: 10 });
    // The same card confirmed in the other conversation's thread allows nothing there.
    expect(await decide(h, 'thread-b', cardDraft)).toEqual({ error: expect.stringMatching(/^creator_preview_not_running: /) });

    const live = await previewValue(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 30 }, live: true });
    expect(live).toMatchObject({ source: 'live', until: new Date(START + 10 * MINUTE).toISOString(), result: { content: [{ type: 'text', text: 'ran renewals_due' }] } });
    expect(await preview(h, 'task-b', 'call_draft_tool', { ...DUE, arguments: { days: 30 }, live: true }))
      .toMatchObject({ ok: false, failure: { code: 'not_allowed' } });
    expect(liveCalls(h)).toEqual(['renewals_due']);
    expect((await previewValue(h, 'task-b', 'preview_status', { pluginId: RENEWALS })).liveReads).toEqual([]);

    // B's own fixture edit and B's end touch neither A's answers nor A's permission.
    await write(h, 'task-b', TERMS_FIXTURE, JSON.stringify({ cases: [{ input: { reference: 'DEMO-02', withHistory: false }, result: { content: [{ type: 'text', text: 'B' }] } }] }));
    expect(await previewValue(h, 'task-a', 'call_draft_tool', { ...TERMS, arguments: { reference: 'DEMO-01', withHistory: true } }))
      .toMatchObject({ source: 'simulated' });
    expect(await previewValue(h, 'task-b', 'end_preview', { pluginId: RENEWALS })).toEqual({ ended: true });
    expect((await previewValue(h, 'task-a', 'preview_status', { pluginId: RENEWALS })).liveReads).toHaveLength(1);
    expect(await preview(h, 'task-b', 'preview_status', { pluginId: RENEWALS })).toMatchObject({ ok: false, failure: { code: 'not_found' } });
  });

  it('keeps the permission through code and copy edits and drops the preview when the draft asks for more', async () => {
    const h = await harness();
    await draft(h, 'task-a');
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    await allow(h, 'task-a', 'thread-a');

    // Copy: a description and a label. Code: a fixture case.
    await write(h, 'task-a', 'byok.plugin.json', await manifestText(h.server.url, manifest => {
      manifest.description = 'Lists every contract due for renewal.';
      manifest.operations[0].label = 'Contracts to renew';
    }));
    await write(h, 'task-a', TERMS_FIXTURE, JSON.stringify({ cases: [{ input: { reference: 'DEMO-09', withHistory: false }, result: { content: [{ type: 'text', text: 'new' }] } }] }));
    expect(await previewValue(h, 'task-a', 'call_draft_tool', { ...TERMS, arguments: { reference: 'DEMO-09', withHistory: false } }))
      .toMatchObject({ source: 'simulated', result: { content: [{ text: 'new' }] } });
    expect(await previewValue(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 4 }, live: true })).toMatchObject({ source: 'live' });

    // A broken edit pauses the preview and keeps the permission; the fix resumes both.
    await write(h, 'task-a', TERMS_FIXTURE, '{ "cases": [] }');
    expect(await preview(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 4 } })).toMatchObject({ ok: false, failure: { code: 'invalid_arguments' } });
    await write(h, 'task-a', TERMS_FIXTURE, TERMS_CASES);
    expect((await previewValue(h, 'task-a', 'preview_status', { pluginId: RENEWALS })).liveReads).toHaveLength(1);

    // More access: a second host. The preview and its permission end.
    await write(h, 'task-a', 'byok.plugin.json', await manifestText(h.server.url, manifest => {
      manifest.toolsets[0].url = 'https://renewals.example.com/mcp';
    }));
    expect(await preview(h, 'task-a', 'preview_status', { pluginId: RENEWALS })).toMatchObject({ ok: false, failure: { code: 'not_found' } });
    await write(h, 'task-a', 'byok.plugin.json', await manifestText(h.server.url));
    expect((await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS })).liveReads).toEqual([]);
    expect(await preview(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 4 }, live: true })).toMatchObject({ ok: false, failure: { code: 'not_allowed' } });
    expect(liveCalls(h)).toEqual(['renewals_due']);
  });

  it('refuses a permission once it has expired, and ends the preview at its own end', async () => {
    const h = await harness();
    await draft(h, 'task-a');
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    await allow(h, 'task-a', 'thread-a', ['renewals-due'], 5);
    h.advance(5 * MINUTE - 1);
    expect(await previewValue(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 1 }, live: true })).toMatchObject({ source: 'live' });
    h.advance(1);
    const expired = await preview(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 1 }, live: true });
    expect(expired).toMatchObject({ ok: false, failure: { code: 'not_allowed' } });
    expect(!expired.ok && expired.failure.message).toContain('ended');
    expect(await previewValue(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 1 } })).toMatchObject({ source: 'simulated' });
    expect((await previewValue(h, 'task-a', 'preview_status', { pluginId: RENEWALS })).liveReads).toMatchObject([{ ended: true }]);
    expect(liveCalls(h)).toEqual(['renewals_due']);

    h.advance(PREVIEW_LIFETIME_MS);
    expect(await preview(h, 'task-a', 'preview_status', { pluginId: RENEWALS })).toMatchObject({ ok: false, failure: { code: 'not_found' } });
  });

  it('never reaches a write operation, even when it is declared and asked for', async () => {
    const h = await harness();
    await draft(h, 'task-a');
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    const forged = await allow(h, 'task-a', 'thread-a', ['renewals-due', 'contract-terms']);

    for (const live of [false, true]) {
      expect(await preview(h, 'task-a', 'call_draft_tool', { pluginId: RENEWALS, toolset: 'renewals', tool: 'create_note', arguments: { key: 'k', text: 't' }, live }))
        .toMatchObject({ ok: false, failure: { code: 'not_allowed' } });
    }
    expect(await preview(h, 'task-a', 'request_live_reads', { pluginId: RENEWALS, operations: ['create-note'], minutes: 5 }))
      .toMatchObject({ ok: false, failure: { code: 'not_allowed' } });
    const withWrite = { ...forged, operations: [...forged.operations, { id: 'create-note', label: 'Create a renewal note' }] };
    expect(h.creator.conversation.validateDraft(withWrite as unknown as Json)).toMatch(/^creator_preview_read_refused: /);
    expect(await decide(h, 'thread-a', withWrite)).toEqual({ error: expect.stringMatching(/^creator_preview_read_refused: /) });
    expect(liveCalls(h)).toEqual([]);
  });

  it('refuses a draft changed behind the Host\'s back and ends its preview and permission', async () => {
    const h = await harness();
    await draft(h, 'task-a');
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    await allow(h, 'task-a', 'thread-a');
    const file = path.join(h.root, CREATOR_STAGING_DIR, creatorSessionId('maker', 'thread-a'), RENEWALS, ...TERMS_FIXTURE.split('/'));
    await writeFile(file, JSON.stringify({ cases: [{ input: { reference: 'X', withHistory: true }, result: { content: [] } }] }));

    const refused = await preview(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 4 }, live: true });
    expect(refused).toMatchObject({ ok: false, failure: { code: 'not_found' } });
    expect(!refused.ok && refused.failure.message).toContain('changed outside Creator');
    expect(await preview(h, 'task-a', 'preview_status', { pluginId: RENEWALS })).toMatchObject({ ok: false, failure: { code: 'not_found' } });
    expect((await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS })).liveReads).toEqual([]);
    expect(liveCalls(h)).toEqual([]);
  });

  it('lets only the owner allow live reads, for exactly the card the Host computed', async () => {
    const h = await harness();
    await draft(h, 'task-a', manifest => {
      manifest.toolsets[0].auth = { kind: 'bearer-secret', secretKey: 'RENEWALS_TOKEN' };
      manifest.secrets = [{ key: 'RENEWALS_TOKEN', title: 'Renewals token', required: true }];
      manifest.requires = [...manifest.requires, 'secretStore'];
    });
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    // The Creator tools can ask for a permission but have none that gives one.
    expect(CREATOR_PREVIEW_ROLE.tools.map(tool => tool.name)).toEqual([
      'start_preview', 'call_draft_tool', 'request_live_reads', 'preview_status', 'end_preview', 'request_install',
    ]);
    expect(await preview(h, 'task-main', 'request_live_reads', { pluginId: RENEWALS, operations: ['renewals-due'], minutes: 5 }))
      .toMatchObject({ ok: false, failure: { code: 'not_allowed' } });

    const asked = await previewValue<{ action: string; draft: PreviewReadDraft }>(h, 'task-a', 'request_live_reads', { pluginId: RENEWALS, operations: ['renewals-due'], minutes: 5 });
    expect(asked).toMatchObject({
      action: CREATOR_PREVIEW_READ_ACTION,
      draft: {
        pluginId: RENEWALS, plugin: 'Contract renewals', toolset: 'renewals', host: '127.0.0.1',
        secret: { key: 'RENEWALS_TOKEN', title: 'Renewals token' }, operations: [{ id: 'renewals-due', label: 'Contracts due for renewal' }], minutes: 5,
      },
    });
    expect(await preview(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 4 }, live: true })).toMatchObject({ ok: false, failure: { code: 'not_allowed' } });

    for (const altered of [{ ...asked.draft, host: 'renewals.example.com' }, { ...asked.draft, plugin: 'Something else' }, { ...asked.draft, capabilityDigest: '0'.repeat(64) }]) {
      expect(h.creator.conversation.validateDraft(altered as unknown as Json)).toMatch(/^creator_preview_read_mismatch: /);
      expect(await decide(h, 'thread-a', altered)).toEqual({ error: expect.stringMatching(/^creator_preview_read_mismatch: /) });
    }
    expect(await decide(h, 'thread-a', asked.draft, 'rule')).toEqual({ error: expect.stringMatching(/^creator_preview_read_refused: /) });
    expect(await preview(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 4 }, live: true })).toMatchObject({ ok: false, failure: { code: 'not_allowed' } });

    expect(await decide(h, 'thread-a', asked.draft)).toMatchObject({ result: { operations: ['renewals-due'] } });
    // A key saved for this plugin ID from a folder, from another conversation's draft or for another origin is not this draft's.
    const keys = h.secrets.scope(PLUGIN_SECRET_SCOPE);
    const own = { pluginId: RENEWALS, lineageId: asked.draft.lineageId, url: h.server.url, secretKey: 'RENEWALS_TOKEN' };
    for (const other of [
      { ...own, lineageId: undefined }, { ...own, lineageId: '7d2a9c10-3e4b-4f6a-8c5d-1b2e3f4a5b6c' }, { ...own, url: 'https://renewals.example.com/mcp' },
    ]) await keys.set(pluginSecretName(other), 'not-for-this-draft');
    expect(await preview(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 4 }, live: true })).toMatchObject({ ok: false, failure: { code: 'unavailable' } });
    expect(h.server.seen.authorizations).not.toContain('Bearer not-for-this-draft');
    // The key saved for this same draft, once installed, is; it goes only to this toolset's host.
    await keys.set(pluginSecretName(own), 'renewals-key');
    expect(await previewValue(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 4 }, live: true })).toMatchObject({ source: 'live' });
    expect(h.server.seen.authorizations.filter(value => value !== undefined)).toContain('Bearer renewals-key');
  });

  it('issues no live reads for a card cancelled before its grant lands', async () => {
    const h = await harness();
    await draft(h, 'task-a');
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    const { draft: cardDraft } = await previewValue<{ draft: PreviewReadDraft }>(h, 'task-a', 'request_live_reads', { pluginId: RENEWALS, operations: ['renewals-due'], minutes: 10 });
    const settled: unknown[] = [];
    const start = h.creator.conversation.connector(
      { owner: () => undefined, settle: async (_cardId, outcome) => { settled.push(outcome); } },
      () => ({ botId: 'maker', threadId: 'thread-a', confirmedBy: 'owner' }),
    );
    const cancel = new AbortController();
    expect(start({ id: 'card-1', action: CREATOR_PREVIEW_READ_ACTION, draft: cardDraft as unknown as Json, deadlineAt: START + MINUTE }, cancel.signal)).toBe(true);
    cancel.abort();

    // start_preview waits behind the grant in the conversation's queue.
    expect((await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS })).liveReads).toEqual([]);
    expect(await preview(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 4 }, live: true })).toMatchObject({ ok: false, failure: { code: 'not_allowed' } });
    expect(settled).toEqual([]);
    expect(liveCalls(h)).toEqual([]);
  });

  it('offers a draft for install when its counted record is damaged', async () => {
    const h = await harness();
    const answer = await draft(h, 'task-a');
    await writeFile(path.join(h.root, CREATOR_STAGING_DIR, creatorSessionId('maker', 'thread-a'), 'counted.json'), '{');
    expect(await previewValue(h, 'task-a', 'request_install', { pluginId: RENEWALS })).toMatchObject({ lineageId: answer.lineageId, offered: 'install' });
    expect(h.plugins.offers).toMatchObject([{ lineageId: answer.lineageId, previewed: false }]);
  });

  it('offers a draft that would preview for install, and leaves installing it to the person', async () => {
    const h = await harness();
    expect(await preview(h, 'task-a', 'request_install', { pluginId: RENEWALS })).toMatchObject({ ok: false, failure: { code: 'not_found' } });
    await write(h, 'task-a', 'byok.plugin.json', await manifestText(h.server.url));
    expect(await preview(h, 'task-a', 'request_install', { pluginId: RENEWALS })).toMatchObject({ ok: false, failure: { code: 'invalid_arguments' } });
    expect(h.plugins.offers).toEqual([]);

    const answer = await draft(h, 'task-a');
    expect(await previewValue(h, 'task-a', 'request_install', { pluginId: RENEWALS })).toEqual({
      pluginId: RENEWALS, lineageId: answer.lineageId, offered: 'install', next: expect.stringContaining('Settings › Plugins'),
    });
    expect(h.plugins.offers).toEqual([{
      session: creatorSessionId('maker', 'thread-a'), lineageId: answer.lineageId, previewed: false,
      snapshot: expect.objectContaining({ pluginId: RENEWALS, trustDomain: 'local-creator', contentDigest: answer.contentDigest }),
    }]);
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    await previewValue(h, 'task-a', 'request_install', { pluginId: RENEWALS });
    expect(h.plugins.offers[1]).toMatchObject({ lineageId: answer.lineageId, previewed: true });

    // Another conversation's draft of the same plugin is its own: not previewed, counted on its own.
    const other = await draft(h, 'task-b');
    await previewValue(h, 'task-b', 'request_install', { pluginId: RENEWALS });
    expect(h.plugins.offers[2]).toMatchObject({ session: creatorSessionId('maker', 'thread-b'), lineageId: other.lineageId, previewed: false });
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    expect(h.plugins.counts).toEqual(['conversations', 'previewable', 'previews', 'conversations', 'previewable']);
  });

  it('tells the agent when the draft is already installed, its plugin ID is taken, or plugins cannot change now', async () => {
    const installed = await harness(recordedCreatorPlugins({ ok: true, outcome: 'installed' }));
    await draft(installed, 'task-a');
    expect(await previewValue(installed, 'task-a', 'request_install', { pluginId: RENEWALS })).toMatchObject({ pluginId: RENEWALS, installed: true });

    const update = await harness(recordedCreatorPlugins({ ok: true, outcome: 'update' }));
    await draft(update, 'task-a');
    expect(await previewValue(update, 'task-a', 'request_install', { pluginId: RENEWALS })).toMatchObject({ offered: 'update' });

    const taken = await harness(recordedCreatorPlugins({ ok: false, reason: 'taken' }));
    await draft(taken, 'task-a');
    const refused = await preview(taken, 'task-a', 'request_install', { pluginId: RENEWALS });
    expect(refused).toMatchObject({ ok: false, failure: { code: 'not_allowed' } });
    if (refused.ok) throw new Error('unreachable');
    expect(refused.failure.message).toContain('another plugin ID');

    const unavailable = await harness(recordedCreatorPlugins({ ok: false, reason: 'unavailable' }));
    await draft(unavailable, 'task-a');
    expect(await preview(unavailable, 'task-a', 'request_install', { pluginId: RENEWALS })).toMatchObject({ ok: false, failure: { code: 'unavailable' } });
  });

  it('keeps preview answers out of every durable record and reclaims the session when its thread closes', async () => {
    const h = await harness();
    await draft(h, 'task-a');
    await draft(h, 'task-b');
    await previewValue(h, 'task-a', 'start_preview', { pluginId: RENEWALS });
    await allow(h, 'task-a', 'thread-a');
    await previewValue(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 30 } });
    await previewValue(h, 'task-a', 'call_draft_tool', { ...DUE, arguments: { days: 30 }, live: true });

    // On disk: the two workspaces' drafts, lineage records and counted notes, nothing else. In memory: no review, no
    // snapshot source and no installed connection or rule.
    const files = async (directory: string): Promise<string[]> => (await readdir(directory, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => path.relative(h.root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')).sort();
    const workspace = (thread: string) => `${CREATOR_STAGING_DIR}/${creatorSessionId('maker', thread)}`;
    const draftFiles = ['byok.plugin.json', DUE_FIXTURE, TERMS_FIXTURE, SKILL].sort();
    const expected = (thread: string) => [
      `${workspace(thread)}/counted.json`, `${workspace(thread)}/lineage.json`,
      ...draftFiles.map(file => `${workspace(thread)}/${RENEWALS}/${file}`),
    ];
    expect(await files(h.root)).toEqual([...expected('thread-a'), ...expected('thread-b')].sort());
    // The counted note holds which counts this conversation already gave, never what the preview answered.
    const lineage = JSON.parse(await readFile(path.join(h.root, workspace('thread-a'), 'lineage.json'), 'utf8')) as Record<string, string>;
    expect(JSON.parse(await readFile(path.join(h.root, workspace('thread-a'), 'counted.json'), 'utf8'))).toEqual({
      conversation: true, previewable: true, previewed: [lineage[RENEWALS]],
    });
    const policy = h.creator.policy();
    expect([policy.reviewedReadBindings.size, policy.reviewedSnapshotBindings.size]).toEqual([0, 0]);
    expect(h.toolsets.mcpToolRules()).toEqual([]);

    await h.creator.reclaimThread({ botId: 'maker', threadId: 'thread-a' });
    expect(await files(h.root)).toEqual(expected('thread-b').sort());
    expect(h.plugins.withdrawn).toEqual([creatorSessionId('maker', 'thread-a')]);
    expect(await preview(h, 'task-a', 'preview_status', { pluginId: RENEWALS })).toMatchObject({ ok: false, failure: { code: 'not_found' } });
    await h.creator.reclaimThread({ botId: 'maker', threadId: 'thread-a' });
    expect(await previewValue(h, 'task-b', 'start_preview', { pluginId: RENEWALS })).toMatchObject({ pluginId: RENEWALS });
  });
});
