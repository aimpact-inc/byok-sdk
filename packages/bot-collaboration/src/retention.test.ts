import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { addThread } from './rules/threads';
import { addRoutineThread } from './rules/thread-actions';
import { afterEach, expect, it, vi } from 'vitest';
import { type ExecutionTemplate, occurrenceIntentKey } from '@byok-sdk/host';
import { MIN_TOMBSTONE_RETENTION_MS } from '@byok-sdk/host';
import { type ExecutionServer, HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { template as baseTemplate } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { BotCollaboration } from './host';
import { botLedgerOptions } from './compaction';
import { RetentionRefused } from './retention';
import { retainInLedger, writeLedger } from './commit';
import { stateOf } from './model';
import { inspectLedger } from './store-compatibility';
import { mainThreadId, reactionMessageKey } from './rules/threads';
import { applyBotReact } from './rules/thread-actions';

// #798: the Host retention API on a real K4 ledger.
const base = baseTemplate('device');
const template: ExecutionTemplate = { ...base, agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'k8' },
  payload: { ...base.payload, messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 } } };
const server = {
  executions: { submit: async () => ({}) },
  tasks: { offer: async () => undefined, deviceTerminal: async () => undefined, attempt: async () => undefined, cancel: async () => undefined },
  wakes: { pending: async () => [], schedule: async () => undefined, cancel: async () => undefined },
} as unknown as ExecutionServer;
const roots: string[] = [], closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('checks published ledger fixtures without modifying their files (#2032, #2286)', () => {
  const directory = fileURLToPath(new URL('../../../scripts/release/fixtures/stores/', import.meta.url));
  const index = JSON.parse(readFileSync(join(directory, 'index.json'), 'utf8')) as {
    fixtures: Record<string, { ledgerTenant?: string; stores: Record<string, string>; expected?: Record<string, string> }>;
  };
  const store = 'bot-collaboration-ledger';
  expect(index.fixtures['0.43.0']?.stores[store], 'generate the published ledger fixture').toBeDefined();
  for (const [label, fixture] of Object.entries(index.fixtures)) {
    if (!fixture.stores[store]) continue;
    expect(fixture.ledgerTenant, label).toBe('store-fixture');
    if (label === '0.43.0') expect(fixture.expected?.[store], label).toBe('rejected');
    const file = join(directory, fixture.stores[store]);
    const before = readFileSync(file), names = readdirSync(join(directory, label)).sort();
    const expected = fixture.expected![store];
    expect(inspectLedger(file, fixture.ledgerTenant!)).toMatchObject({ store, verdict: expected, ...(expected === 'rejected' ? { code: 'host_store_format_unsupported' } : {}) });
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      const hasLegacy = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_ledger'").get();
      if (hasLegacy) {
        const row = database.prepare('SELECT body FROM host_ledger WHERE tenant = ?').get(fixture.ledgerTenant!) as { body: string };
        expect(stateOf(JSON.parse(row.body).application).switchExport).toEqual({ digest: expect.stringMatching(/^[a-f0-9]{64}$/),
          exportedAt: 1_000_000, devices: [{ deviceId: 'fixture-device', frozenRevision: 1 }] });
      } else {
        const row = database.prepare("SELECT body FROM extension_rows WHERE tenant_id = ? AND area = 'k8.meta' AND key = 'switchExport'").get(fixture.ledgerTenant!) as { body: string };
        expect(JSON.parse(row.body)).toEqual({ digest: expect.stringMatching(/^[a-f0-9]{64}$/),
          exportedAt: 1_000_000, devices: [{ deviceId: 'fixture-device', frozenRevision: 1 }] });
      }
    } finally { database.close(); }
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(join(directory, label)).sort()).toEqual(names);
  }
});

it('archives a settled root out of the window, replays its input, and refuses a root in use', async () => {
  let now = 1_000_000;
  const root = mkdtempSync(join(tmpdir(), 'k8-retain-')); roots.push(root);
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'tenant', botLedgerOptions);
  const bot = new BotCollaboration(server as never, ledger, { ...testProviderOptions(), botId: 'main', execution: template, now: () => now, dreaming: false, contextTurnLimit: 1, handoff: { recentBytes: 200, earlyBytes: 0, totalBytes: 1024 }, connector: { start: () => {} } });
  closers.push(() => ledger.close(), () => bot.close());
  const first = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  await bot.core.cancel(first);
  now += 1000; await bot.drain();
  expect(bot.snapshot().turns[first]).toMatchObject({ conclusion: 'cancelled', reported: true });
  const retention = { now, retentionMs: MIN_TOMBSTONE_RETENTION_MS };
  // The only Turn of the Bot is in its ContextPack window.
  const before = ledger.snapshot();
  await expect(bot.retain({ acknowledgedRoots: [first], ...retention })).rejects.toThrow(RetentionRefused);
  expect(ledger.snapshot()).toEqual(before);
  const second = await bot.input('k2', 'next', { threadId: bot.mainThreadId() });
  await expect(bot.retain({ acknowledgedRoots: [second], ...retention })).rejects.toThrow('Retention refused: A Turn of the root is not concluded');
  expect(await bot.retain({ acknowledgedRoots: [first], ...retention })).toMatchObject({ archivedRoots: 1, archivedCommands: 1 });
  const state = bot.snapshot();
  expect(state.turns[first]).toBeUndefined();
  expect(state.commands?.[hash(['input', mainThreadId('main'), 'k1'])]).toBeUndefined();
  const revision = state.revision;
  // #1407: the moved record still answers inputRoot, and the read changes no ledger state.
  const archived = ledger.snapshot();
  expect(bot.inputRoot('k1', { threadId: bot.mainThreadId() })).toBe(first);
  expect(ledger.snapshot()).toEqual(archived);
  // A retry of the owner input replays its moved record.
  expect(await bot.input('k1', 'hello', { threadId: bot.mainThreadId() })).toBe(first);
  expect(bot.snapshot().revision).toBe(revision);
  expect(bot.snapshot().turns[first]).toBeUndefined();
  // K4 can still compact the archived Turn's intent: the veto sees no Turn.
  await bot.core.flushProjections(async () => {});
  expect(ledger.compact({ acknowledgedIntentKeys: [first], ...retention, tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS })).toMatchObject({ compactedIntents: 1 });
  await bot.drain();
  expect(bot.snapshot().turns[first]).toBeUndefined();
  await bot.cancelTurn(second);
  const third = await bot.input('k3', 'after retention', { threadId: bot.mainThreadId() });
  expect(bot.snapshot().turns[third]?.ordinal).toBe(3);
});

it('reads the root of an input whose drain threw, without a drain or a write, also after a restart (#1407)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'k8-input-root-')), file = join(root, 'host.sqlite'); roots.push(root);
  const options = { ...testProviderOptions(), botId: 'main', execution: template, connector: { start: () => {} } };
  const open = () => { const ledger = new HostLedger(file, 'tenant', botLedgerOptions);
    return { ledger, bot: new BotCollaboration(server as never, ledger, options) }; };
  const { ledger, bot } = open();
  const drain = vi.spyOn(bot as unknown as { process(): Promise<void> }, 'process').mockRejectedValueOnce(new Error('drain failed'));
  await expect(bot.input('k1', 'hello', { threadId: bot.mainThreadId() })).rejects.toThrow('drain failed');
  const before = ledger.snapshot(), turn = bot.inputRoot('k1', { threadId: bot.mainThreadId() });
  expect([turn && bot.snapshot().turns[turn]?.source, bot.inputRoot('k2', { threadId: bot.mainThreadId() }), drain.mock.calls.length]).toEqual(['user', undefined, 1]);
  expect(ledger.snapshot()).toEqual(before);
  await bot.close(); ledger.close();
  const restarted = open(); closers.push(() => restarted.ledger.close(), () => restarted.bot.close());
  expect([restarted.bot.inputRoot('k1', { threadId: restarted.bot.mainThreadId() }), restarted.bot.inputRoot('k2', { threadId: restarted.bot.mainThreadId() })]).toEqual([turn, undefined]);
  expect(restarted.bot.snapshot().turns[turn!]?.ordinal).toBe(1);
});

it('L: refuses a Turn that still has its K4 intent and is not reported, and a routine Turn with an open occurrence', () => {
  const root = mkdtempSync(join(tmpdir(), 'k8-retain-')); roots.push(root);
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'tenant'); closers.push(() => ledger.close());
  const occurrenceKey = hash(['routine', 1, 'slot']), routineTurn = occurrenceIntentKey(occurrenceKey);
  const settled = (id: string, source: 'user' | 'routine' = 'user') => ({ id, root: id, botId: 'main', source, request: id,
    status: 'succeeded' as const, conclusion: 'succeeded', authority: 'owner' as const });
  ledger.transaction(s => {
    const state = stateOf(s.application);
    const owner = addThread(state, { id: 'owner', botId: 'main', origin: 'owner', title: 'Owner', createdAt: 0 });
    const routine = addRoutineThread(state, 'main', 'routine', 'Daily', 0);
    state.turns.a = { ...settled('a'), threadId: owner.id, ordinal: ++owner.lastTurnOrdinal };
    state.turns[routineTurn] = { ...settled(routineTurn, 'routine'), threadId: routine.id, ordinal: ++routine.lastTurnOrdinal, reported: true };
    owner.state = 'closed';
    routine.state = 'closed';
    // Only the facts that retention reads: the intent row exists, the occurrence has no conclusion.
    (s.intents as Record<string, unknown>)[hash('a')] = { id: hash('a'), key: 'a' };
    (s.occurrences as Record<string, unknown>)[occurrenceKey] = { key: occurrenceKey };
  });
  const retain = (roots: string[]) => retainInLedger(ledger, { acknowledgedRoots: roots, now: 10_000, retentionMs: MIN_TOMBSTONE_RETENTION_MS }, { contextTurnLimit: 1, handoff: { recentBytes: 200, earlyBytes: 0, totalBytes: 1024 } });
  const before = ledger.snapshot();
  expect(() => retain(['a'])).toThrow('Retention refused: A Turn of the root is not reported');
  expect(() => retain([routineTurn])).toThrow('Retention refused: A routine occurrence of the root is open');
  expect(ledger.snapshot()).toEqual(before);
  ledger.transaction(s => {
    stateOf(s.application).turns.a!.reported = true;
    (s.occurrences as Record<string, { conclusion?: string }>)[occurrenceKey]!.conclusion = 'succeeded';
  });
  expect(retain(['a', routineTurn])).toMatchObject({ archivedRoots: 2 });
});

it('L: rejects a potentially hot journal without changing it (#2420)', () => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-hot-')); roots.push(root);
  const file = join(root, 'host.sqlite');
  new HostLedger(file, 'tenant', botLedgerOptions).close();
  const journal = Buffer.alloc(1024); Buffer.from('d9d505f920a163d7', 'hex').copy(journal);
  writeFileSync(file + '-journal', journal);
  const before = readdirSync(root).sort().map(name => [name, readFileSync(join(root, name)).toString('hex')]);
  expect(inspectLedger(file, 'tenant')).toMatchObject({ verdict: 'rejected', reason: expect.stringContaining('hot rollback journal') });
  expect(readdirSync(root).sort().map(name => [name, readFileSync(join(root, name)).toString('hex')])).toEqual(before);
});

it('L: refuses old would-do rows without changing the ledger (#1756)', () => {
  const root = mkdtempSync(join(tmpdir(), 'k8-would-do-')); roots.push(root);
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'tenant', botLedgerOptions); closers.push(() => ledger.close());
  ledger.transaction(s => {
    stateOf(s.application).wouldDo = { old: { id: 'old', botId: 'main', taskId: 'task', action: 'create_routine', index: 0, at: 0, detail: null } } as never;
  });
  const file = join(root, 'host.sqlite');
  const files = () => Object.fromEntries(readdirSync(root).filter(name => !name.endsWith('-shm')).sort().map(name => [name, readFileSync(join(root, name)).toString('hex')]));
  const before = files();
  expect(inspectLedger(file, 'tenant')).toMatchObject({ verdict: 'rejected', code: 'would_do_unsupported_old' });
  expect(() => stateOf(ledger.snapshot().application)).not.toThrow();
  expect(() => new BotCollaboration(server, ledger, { ...testProviderOptions(), botId: 'main', execution: template, dreaming: false, connector: { start: () => {} } }))
    .toThrow('A would-do row has no turnId');
  expect(() => writeLedger(ledger, () => { throw new Error('write must not run'); })).toThrow('A would-do row has no turnId');
  expect(files()).toEqual(before);
  // Remove the synthetic test row to exercise other independent ledger refusals.
  ledger.transaction(s => {
    delete (s.application.collaboration as unknown as { wouldDo?: unknown }).wouldDo;
    stateOf(s.application).switchExport = { digest: 'export', exportedAt: 1, devices: [{ deviceId: 'device', frozenRevision: 1 }] };
  });
  const open = () => new BotCollaboration(server, ledger, { ...testProviderOptions(), botId: 'main', execution: template, dreaming: false, connector: { start: () => {} } });
  const exported = open(); closers.push(() => exported.close());
  expect(inspectLedger(file, 'tenant')).toMatchObject({ verdict: 'accepted' });
  ledger.transaction(s => {
    stateOf(s.application).wouldDo = { old: { id: 'old', botId: 'main', taskId: 'task', action: 'create_routine', index: 0, at: 0, detail: null } } as never;
  });
  expect(open).toThrow('A would-do row has no turnId');
  ledger.transaction(s => { delete stateOf(s.application).wouldDo; });
  ledger.transaction(s => { stateOf(s.application).switchExport!.devices = []; });
  expect(open).toThrow('Invalid switch export record');
  expect(inspectLedger(file, 'tenant')).toMatchObject({ verdict: 'rejected', reason: 'Invalid switch export record' });
  ledger.transaction(s => { const state = stateOf(s.application); delete state.switchExport; state.topology = { device: { mode: 'L', revision: 0 } }; });
  expect(open).toThrow('Invalid topology record');
  expect(inspectLedger(file, 'tenant')).toMatchObject({ verdict: 'rejected', reason: expect.stringContaining('Invalid topology record') });
  ledger.transaction(s => { const state = stateOf(s.application); delete state.topology; state.switchImport = { digest: 'pending', devices: ['device'] }; });
  expect(open).toThrow('switch import');
  expect(inspectLedger(file, 'tenant')).toMatchObject({ verdict: 'rejected', code: 'switch_imported' });
  ledger.transaction(s => { delete stateOf(s.application).switchImport; });
  // A ledger without the k8 format row is refused, and its files stay as they were.
  const unformatted = join(root, 'unformatted.sqlite'); new HostLedger(unformatted, 'tenant').close();
  const before2286 = files();
  expect(inspectLedger(unformatted, 'tenant')).toMatchObject({ verdict: 'rejected', code: 'host_store_format_unsupported' });
  expect(files()).toEqual(before2286);
  const damaged = join(root, 'damaged.sqlite'); writeFileSync(damaged, 'not sqlite');
  expect(inspectLedger(damaged, 'tenant').verdict).toBe('rejected');
});

it('L: a question closed with its thread no longer protects its root (ADR-057 D4a)', () => {
  const root = mkdtempSync(join(tmpdir(), 'k8-retain-')); roots.push(root);
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'tenant'); closers.push(() => ledger.close());
  const settled = (id: string) => ({ id, root: id, botId: 'main', source: 'user' as const, request: id,
    status: 'succeeded' as const, conclusion: 'succeeded', authority: 'owner' as const, reported: true });
  ledger.transaction(s => {
    const state = stateOf(s.application);
    const thread = addThread(state, { id: 'owner', botId: 'main', origin: 'owner', title: 'Owner', createdAt: 0 });
    state.turns.a = { ...settled('a'), threadId: thread.id, ordinal: ++thread.lastTurnOrdinal };
    state.questions.q = { id: 'q', turnId: 'a', value: { question: 'Which?' } as never };
  });
  const retain = () => retainInLedger(ledger, { acknowledgedRoots: ['a'], now: 10_000, retentionMs: MIN_TOMBSTONE_RETENTION_MS }, { contextTurnLimit: 1, handoff: { recentBytes: 200, earlyBytes: 0, totalBytes: 1024 } });
  expect(retain).toThrow('Retention refused: A question of the root is unanswered');
  ledger.transaction(s => {
    const state = stateOf(s.application);
    state.questions.q!.closed = true;
    state.threads.owner!.state = 'closed';
  });
  expect(retain()).toMatchObject({ archivedRoots: 1 });
});

it('L: retention drops Bot reactions when their Turn leaves live state without protecting the root (#2751)', async () => {
  let now = 1_000_000;
  const root = mkdtempSync(join(tmpdir(), 'k8-retain-react-')); roots.push(root);
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'tenant', botLedgerOptions);
  const bot = new BotCollaboration(server as never, ledger, { ...testProviderOptions(), botId: 'main', execution: template, now: () => now, dreaming: false, contextTurnLimit: 1,
    handoff: { recentBytes: 200, earlyBytes: 0, totalBytes: 1024 }, connector: { start: () => {} } });
  closers.push(() => ledger.close(), () => bot.close());
  const first = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  ledger.transaction(s => {
    const state = stateOf(s.application);
    applyBotReact(state, state.turns[first]!, { react: [{ messageRef: first, emoji: '👍' }] }, (_a, w) => w());
  });
  const key = reactionMessageKey({ turnId: first, inputId: first });
  expect(bot.snapshot().reactions[key]).toEqual(['👍']);
  await bot.core.cancel(first);
  now += 1000; await bot.drain();
  const second = await bot.input('k2', 'next', { threadId: bot.mainThreadId() });
  ledger.transaction(s => {
    const state = stateOf(s.application);
    applyBotReact(state, state.turns[second]!, { react: [{ messageRef: second, emoji: '❤️' }] }, (_a, w) => w());
  });
  const keptKey = reactionMessageKey({ turnId: second, inputId: second });
  expect(await bot.retain({ acknowledgedRoots: [first], now, retentionMs: MIN_TOMBSTONE_RETENTION_MS })).toMatchObject({ archivedRoots: 1 });
  expect(bot.snapshot().turns[first]).toBeUndefined();
  expect(bot.snapshot().reactions[key]).toBeUndefined();
  expect(bot.snapshot().reactions[keptKey]).toEqual(['❤️']);
});
