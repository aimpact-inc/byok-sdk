import { afterEach, expect, it, vi } from 'vitest';
import { HostOfferPlainPayloadSchema } from '@byok-sdk/wire/internal';
import type { AgentExecutionInput } from '@byok-sdk/host';
import {
  type ExecutionTemplate,
  type Routine,
  occurrenceIntentKey,
  setLifecycle,
} from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { openHost, type TestHost } from '@byok-sdk/example-host-execution-core/test-support';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { botLedgerOptions } from './compaction';
import { DEFAULT_DREAM_MAX_DURATION_MS, DREAM_WAIT_MS, dreamPolicy, reconcileDreamRoutines, syncDreams } from './dream';
import { DEFAULT_INSTRUCTION_MAX_BYTES } from './rules/context';
import { BotCollaboration, type BotOptions } from './host';
import { stateOf } from './model';
import { BOT_DREAM, botRoutines, routineCalendar } from './routines';
import { deliverRoutine, routineOf, seedRoutine } from './routines.test-support';
import { TENANT_A, createHarness } from '../../host/src/__tests__/cloud/support/harness';
import { seedCollaboration } from './commit-vectors.test-support';
import { historyRowFromTurn } from './rules/context';
import { OFFER_WAIT_MS } from './rules/sync';
import { mainThreadId } from './rules/threads';

let fixture: TestHost | undefined, bot: BotCollaboration | undefined, clock = 0;
afterEach(async () => { await bot?.close(); await fixture?.close(); bot = fixture = undefined; });
const ZONE = 'Asia/Hong_Kong';
const WINDOW_START = Date.UTC(2026, 0, 1), WINDOW_END = WINDOW_START + 1000;
function offlineDream(nativeSessions?: boolean, harnessOnly = false): AgentExecutionInput {
  const ledger = new HostLedger(':memory:', TENANT_A), models = { default: template('device') }, policy = dreamPolicy({ timeZone: ZONE, nativeSessions })!;
  ledger.transaction(s => {
    const state = stateOf(s.application); seedCollaboration(state); state.turns.t1!.status = 'succeeded';
    if (harnessOnly) {
      state.team.bots.main!.execution.payload = { ...state.team.bots.main!.execution.payload, target: { lane: 'harness', harnessId: 'test-harness', selection: { mode: 'device-default' } } };
    }
    reconcileDreamRoutines(s, policy, models, WINDOW_START);
    const routine = Object.values(s.routines)[0]!, key = 'dream-key';
    s.occurrences[key] = { key, routineId: routine.definition.id, definitionVersion: 1, trigger: { kind: 'scheduled', plannedAt: WINDOW_END },
      wakeKey: 'wake', recordedAt: WINDOW_END, nextAt: null, hook: {}, attempts: 0 };
    state.dreams!.open[key] = { botId: 'main', windowEnd: WINDOW_END };
    syncDreams(s, { tenant: TENANT_A, policy, models, instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES, now: WINDOW_END, refused: () => false, historyMode: false });
  });
  const execution = ledger.snapshot().intents[hash(occurrenceIntentKey('dream-key'))]!.execution as AgentExecutionInput;
  ledger.close(); return execution;
}
it('freezes the default native session request with the dream window', () => {
  expect(offlineDream().payload.nativeSessions).toEqual({ fromMs: WINDOW_START, toMs: WINDOW_END, ifAdvertised: true });
});
it('promotes a valid harness-only Bot template without a native session request', () => {
  const { payload } = offlineDream(undefined, true);
  expect(payload.target).toEqual({ lane: 'harness', harnessId: 'test-harness', selection: { mode: 'device-default' } });
  expect(payload.nativeSessions).toBeUndefined();
  expect(HostOfferPlainPayloadSchema.safeParse(payload).success).toBe(true);
});
it('strips requiredSkills and requiredToolsets from both Bot-fallback and dedicated dream model templates', () => {
  for (const dedicated of [false, true]) {
    const ledger = new HostLedger(':memory:', TENANT_A);
    const cheap = template('device');
    cheap.payload.requiredSkills = ['dream.only'];
    cheap.payload.requiredToolsets = ['dream.read'];
    const models: Record<string, ExecutionTemplate> = dedicated ? { default: template('device'), cheap } : { default: template('device') };
    const policy = dreamPolicy({ timeZone: ZONE, ...(dedicated ? { models: ['cheap'] } : {}) })!;
    ledger.transaction(s => {
      const state = stateOf(s.application); seedCollaboration(state); state.turns.t1!.status = 'succeeded';
      const bot = state.team.bots.main!;
      bot.skills = ['review'];
      bot.toolsets = ['quotes.read'];
      bot.execution.payload.requiredSkills = ['base', 'review'];
      bot.execution.payload.requiredToolsets = ['base.read', 'quotes.read'];
      reconcileDreamRoutines(s, policy, models, WINDOW_START);
      const routine = Object.values(s.routines)[0]!, key = 'dream-key';
      s.occurrences[key] = { key, routineId: routine.definition.id, definitionVersion: 1, trigger: { kind: 'scheduled', plannedAt: WINDOW_END },
        wakeKey: 'wake', recordedAt: WINDOW_END, nextAt: null, hook: {}, attempts: 0 };
      state.dreams!.open[key] = { botId: 'main', windowEnd: WINDOW_END };
      syncDreams(s, { tenant: TENANT_A, policy, models, instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES, now: WINDOW_END, refused: () => false, historyMode: false });
    });
    const { payload } = ledger.snapshot().intents[hash(occurrenceIntentKey('dream-key'))]!.execution as AgentExecutionInput;
    ledger.close();
    expect(payload).not.toHaveProperty('requiredSkills');
    expect(payload).not.toHaveProperty('requiredToolsets');
    expect(HostOfferPlainPayloadSchema.safeParse(payload).success).toBe(true);
  }
});
async function open(rest: Partial<BotOptions> = {}): Promise<BotCollaboration> {
  fixture ??= await openHost({ externalCore: true, ledgerOptions: botLedgerOptions, consume: (wake, signal) => bot!.consume(wake, signal) });
  clock ||= Date.now();
  bot = new BotCollaboration(fixture.server, fixture.ledger, { ...testProviderOptions(), botId: 'main', execution: template(fixture.deviceId), connector: { start: () => {} },
    now: () => clock, dreaming: { timeZone: ZONE }, ...rest });
  await bot.recover();
  return bot;
}
const dreamRoutines = (state = 'open') => Object.values(bot!.ledger.snapshot().routines).filter(row => row.definition.hostOccurrence?.type === BOT_DREAM
  && (state === 'all' || row.lifecycle !== 'completed'));
const only = () => { const [routine, ...rest] = dreamRoutines(); expect(rest).toEqual([]); return routine!; };
const record = (botId = 'main') => bot!.snapshot().dreams?.bots[botId];
const intentOf = (routine: Routine) => Object.values(bot!.ledger.snapshot().occurrences).filter(row => row.routineId === routine.definition.id).at(-1)!.key;
/** Moves the clock to the dream slot and delivers it. Returns the K4 intent key of the occurrence. */
async function due(): Promise<string> {
  const routine = only();
  clock = routine.next!.availableAt;
  await deliverRoutine(bot!, routine.definition.id, clock);
  return occurrenceIntentKey(intentOf(routine));
}
const session = async (key: string) => {
  await vi.waitFor(async () => {
    await bot!.drain();
    // K4 must observe the claim before a test moves the clock, or the wait limit expires the work.
    expect(fixture!.ledger.snapshot().executions[bot!.core.intent(key)!.taskId]?.started).toBe(true);
    expect(fixture!.adapter.sessions.has(bot!.core.intent(key)!.taskId)).toBe(true);
  }, { timeout: 5000 });
  return fixture!.adapter.sessions.get(bot!.core.intent(key)!.taskId)!;
};
async function finish(key: string, document: unknown = {}) {
  await (await session(key)).finish(document);
  await vi.waitFor(async () => { await bot!.drain(); expect(bot!.core.intent(key)?.conclusion).toBeDefined(); }, { timeout: 5000 });
}
/** One completed Turn of the Main Bot. */
async function completedTurn(text: string) {
  const turn = await bot!.input(text, text, { threadId: bot!.mainThreadId() });
  await finish(turn, {});
  await vi.waitFor(async () => { await bot!.drain(); expect(bot!.snapshot().turns[turn]?.status).toBe('succeeded'); }, { timeout: 5000 });
}

it('keeps one dream routine per unarchived Bot: created, ended on archive, restored by recover, and hidden from Bot routines', async () => {
  await open({ team: 'external', persona: 'external' });
  const member = (id: string) => ({ id, name: id, role: 'r', persona: '', model: 'default', mainBot: false, profileRevision: '1' });
  await bot!.applyTeam({ revision: 1, bots: [{ ...member('main'), mainBot: true }, member('other')] });
  const owners = () => dreamRoutines().map(row => (row.definition.hostOccurrence!.input as { owner: string }).owner).sort();
  expect(owners()).toEqual(['main', 'other']);
  expect(dreamRoutines()[0]!.definition).toMatchObject({ timeZone: ZONE, rule: { minute: 0, hour: 3, tz: ZONE }, waitMs: DREAM_WAIT_MS });
  expect(botRoutines(dreamRoutines())).toEqual([]);
  // #2549: an opt-out ends the routine of that Bot alone, and a later snapshot without it takes a new id.
  const other = () => dreamRoutines().find(row => (row.definition.hostOccurrence!.input as { owner: string }).owner === 'other')!.definition.id;
  const first = other();
  await bot!.applyTeam({ revision: 2, bots: [{ ...member('main'), mainBot: true }, { ...member('other'), dreaming: false }] });
  expect(owners()).toEqual(['main']);
  expect(dreamRoutines('all')).toHaveLength(2);
  await bot!.applyTeam({ revision: 3, bots: [{ ...member('main'), mainBot: true }, member('other')] });
  expect(owners()).toEqual(['main', 'other']);
  expect(other()).not.toBe(first);
  await bot!.applyTeam({ revision: 4, bots: [{ ...member('main'), mainBot: true }] });
  expect(owners()).toEqual(['main']);
  const ended = only().definition.id;
  bot!.ledger.transaction(s => setLifecycle(s, ended, 'completed', clock, routineCalendar));
  await bot!.recover();
  expect(owners()).toEqual(['main']);
  expect(only().definition.id).not.toBe(ended);
  await bot!.close();
  await open({ team: 'external', persona: 'external', dreaming: false });
  expect(owners()).toEqual([]);
});

it('skips an occurrence that was recorded before its Bot opted out (#2549)', () => {
  const ledger = new HostLedger(':memory:', TENANT_A), models = { default: template('device') }, policy = dreamPolicy({ timeZone: ZONE })!;
  ledger.transaction(s => {
    const state = stateOf(s.application); seedCollaboration(state); state.turns.t1!.status = 'succeeded';
    reconcileDreamRoutines(s, policy, models, WINDOW_START);
    const routine = Object.values(s.routines)[0]!, key = 'dream-key';
    s.occurrences[key] = { key, routineId: routine.definition.id, definitionVersion: 1, trigger: { kind: 'scheduled', plannedAt: WINDOW_END },
      wakeKey: 'wake', recordedAt: WINDOW_END, nextAt: null, hook: {}, attempts: 0 };
    state.dreams!.open[key] = { botId: 'main', windowEnd: WINDOW_END };
    state.team.bots.main!.dreaming = false;
    syncDreams(s, { tenant: TENANT_A, policy, models, instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES, now: WINDOW_END, refused: () => false, historyMode: false });
    expect(state.dreams!.open).toEqual({});
    expect(state.dreams!.bots.main!.last).toMatchObject({ outcome: 'skipped', reason: 'dreaming_off' });
    expect(s.occurrences[key]).toMatchObject({ conclusion: 'cancelled' });
  });
  ledger.close();
});

it('stores the local time zone at creation, and moves a routine only to an explicit zone', async () => {
  await open({ dreaming: {} });
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  expect(only().definition.timeZone).toBe(local);
  await bot!.close();
  await open({ dreaming: { timeZone: ZONE } });
  expect((only().pending ?? only().definition).timeZone).toBe(ZONE);
});

it('nextDream is the reserved 03:00 slot of the Bot\'s open dream routine, and none once dreaming is off', async () => {
  await open();
  const slot = only().next!.availableAt;
  expect(bot!.nextDream('main')).toBe(slot);
  expect(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).format(slot)).toBe('03:00');
  expect(bot!.nextDream('unknown')).toBeUndefined();
  await bot!.close();
  await open({ dreaming: false });
  expect(bot!.nextDream('main')).toBeUndefined();
});

it('dreaming: false ends the routines and adds none', async () => {
  await open();
  expect(dreamRoutines()).toHaveLength(1);
  await bot!.close();
  await open({ dreaming: false });
  expect(dreamRoutines()).toEqual([]);
  expect(dreamRoutines('all')).toHaveLength(1);
});

it('offers a fresh writer with agentMemory none, keeps the Host out of its intent, and skips a day with no new Turn', async () => {
  await open();
  const fromMs = record()!.since;
  await completedTurn('The release moved to Friday');
  const key = await due(), intent = bot!.core.intent(key)!;
  expect(intent).toMatchObject({ source: 'routine' });
  const { payload, ...execution } = intent.execution as ExecutionTemplate;
  expect(execution).toEqual({ deviceId: fixture!.deviceId });
  expect(payload).toMatchObject({ agentMemory: 'none', session: { mode: 'fresh' }, agentRef: { agentId: 'main' }, terminalProjection: { mode: 'none' },
    limits: { maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS }, nativeSessions: { fromMs, toMs: clock, ifAdvertised: true } });
  for (const field of ['agentMemoryCommit', 'homeAccess', 'messageEgress', 'requiredToolsets', 'requiredSkills', 'preparation']) expect(payload).not.toHaveProperty(field);
  expect(bot!.ledger.snapshot().intents[intent.id]!.execution.payload.nativeSessions).toEqual(payload.nativeSessions);
  expect(payload.instruction).toContain('The release moved to Friday');
  await expect(bot!.cancelHostIntent(key)).rejects.toMatchObject({ code: 'unknown_intent' });
  await expect(bot!.failStuckIntent(key)).rejects.toMatchObject({ code: 'not_stuck' });
  await expect(bot!.enqueueHostIntent({ key, source: 'bot', execution: template(fixture!.deviceId), waitUntil: clock + 1000 }, 'any')).rejects.toThrow();
  await finish(key, undefined);
  expect(record()).toMatchObject({ since: clock, last: { outcome: 'succeeded', template: 'default', fallback: true } });
  await due();
  expect(record()?.last).toMatchObject({ outcome: 'skipped', reason: 'no_new_turns' });
  expect(Object.values(bot!.ledger.snapshot().occurrences).at(-1)).toMatchObject({ conclusion: 'cancelled' });

  // A Turn that user input overtook stays ahead of the mark until it ends, so no dream loses it.
  const busy = await bot!.input('busy', 'Busy fact', { threadId: bot!.mainThreadId() });
  await session(busy);
  const routine = await seedRoutine(bot!, 'late-routine', 'Late routine fact', { minute: 0, hour: 2, tz: ZONE });
  clock = routineOf(bot!, routine).next!.availableAt;
  await deliverRoutine(bot!, routine, clock);
  const late = Object.values(bot!.snapshot().turns).find(turn => turn.source === 'routine')!.id;
  const user = await bot!.input('user', 'User fact', { threadId: bot!.mainThreadId() });
  await finish(busy, {});
  await finish(user, {});
  await session(late);
  const partial = await due();
  const { instruction: first } = bot!.core.intent(partial)!.execution.payload as { instruction: string };
  expect(first).toContain('Busy fact');
  expect(first).not.toContain('User fact');
  await finish(late, {});
  await finish(partial, undefined);
  expect(record()?.throughTurn).toBe(busy);
  const rest = (bot!.core.intent(await due())!.execution.payload as { instruction: string }).instruction;
  expect(rest).toContain('Late routine fact');
  expect(rest).toContain('User fact');
  expect(rest).not.toContain('Busy fact');
});

it('omits native sessions when disabled', async () => {
  expect(offlineDream(false).payload).not.toHaveProperty('nativeSessions');
});

it('omits native sessions from the cloud offer when the device does not advertise them', async () => {
  const execution = offlineDream();
  const harness = createHarness(), device = await harness.pairDevice(TENANT_A);
  await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, capabilities: [
    'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'terminal-projection-selection', 'agent-memory-selection',
  ], harnesses: [{ id: 'pi', capabilities: { steer: false, resume: true, selectionModes: ['device-default'], effort: false } }] });
  await harness.cloud.submitAgentExecution(TENANT_A, { ...execution, deviceId: device.deviceId, taskId: 'dream' });
  expect((await harness.cloud.readTaskOffer(TENANT_A, 'dream'))!.payload).not.toHaveProperty('nativeSessions');
  expect(execution.payload.nativeSessions).toMatchObject({ ifAdvertised: true });
});

it('takes the first listed template on the Bot device, falls back to the Bot template, and skips without one', async () => {
  fixture = await openHost({ externalCore: true, ledgerOptions: botLedgerOptions, consume: (wake, signal) => bot!.consume(wake, signal) });
  const own = template(fixture.deviceId), cheap = { ...own, payload: { ...own.payload, target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } } as const } };
  await open({ models: { default: own, far: template('other-device'), cheap }, dreaming: { timeZone: ZONE, models: ['gone', 'far', 'cheap'] } });
  await completedTurn('one');
  const first = await due();
  const offered = bot!.core.intent(first)!.execution.payload;
  expect(offered).toMatchObject({ target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, limits: { maxDurationMs: DEFAULT_DREAM_MAX_DURATION_MS } });
  // Only a Pi target carries the native session request.
  expect(offered).not.toHaveProperty('nativeSessions');
  // The device advertises Pi. The explicit Claude offer cannot be enqueued,
  // and expiry leaves the dream window available for the next slot.
  const firstIntent = bot!.core.intent(first)!;
  expect(await fixture.server.tasks.offer(firstIntent.taskId)).toBeUndefined();
  clock = firstIntent.waitUntil;
  await bot!.drain();
  expect(record()?.last).toMatchObject({ template: 'cheap', fallback: false, outcome: 'expired' });
  await bot!.setModels({ default: own });
  const second = await due();
  expect(bot!.core.intent(second)!.execution.payload.instruction).toContain('one');
  await finish(second, undefined);
  expect(record()?.last).toMatchObject({ template: 'default', fallback: true, outcome: 'succeeded' });
  await completedTurn('three');
  await bot!.setModels({ far: template('other-device') });
  await due();
  expect(record()?.last).toMatchObject({ outcome: 'skipped', reason: 'model_unavailable' });
});

it('queues behind user Turns, and a newer slot supersedes a queued dream', async () => {
  await open();
  await completedTurn('history');
  const running = await bot!.input('busy', 'busy', { threadId: bot!.mainThreadId() });
  await session(running);
  const dream = await due();
  const later = await bot!.input('later', 'later', { threadId: bot!.mainThreadId() });
  const sequence = (key: string) => bot!.core.intent(key)!.sequence;
  expect(sequence(later)).toBeLessThan(sequence(dream));
  expect(bot!.core.intent(dream)).toMatchObject({ phase: 'queued' });
  const next = await due();
  expect(next).not.toBe(dream);
  expect(bot!.core.intent(dream)).toMatchObject({ conclusion: 'superseded' });
  await bot!.drain();
  expect(record()?.last).toMatchObject({ outcome: 'superseded' });
  bot!.ledger.transaction(s => { stateOf(s.application).team.bots.main!.archived = true; });
  await bot!.drain();
  await vi.waitFor(async () => { await bot!.drain(); expect(bot!.core.intent(next)).toMatchObject({ conclusion: 'cancelled' }); });
  await bot!.drain();
  expect(record()?.last).toMatchObject({ outcome: 'cancelled', template: 'default' });
});

it('reads an external history with the dream key, fits the instruction limit, and skips a day whose read fails', async () => {
  const reads: string[] = [];
  const row = { id: 'cloud-1', root: 'cloud-1', threadId: mainThreadId('main'), source: 'user' as const, request: `Injected fact ${'x'.repeat(100_000)}`, status: 'succeeded' as const, outcomeSummary: [] };
  let fail = false;
  await open({ history: async ({ turnId }) => {
    if (!turnId.startsWith('occurrence:')) return [];
    reads.push(turnId);
    if (fail) throw new Error('offline');
    return [row];
  } });
  await completedTurn('one');
  const key = await due();
  const { instruction } = bot!.core.intent(key)!.execution.payload as { instruction: string };
  expect(reads).toContain(key);
  expect(instruction).toContain('Injected fact');
  expect(Buffer.byteLength(instruction, 'utf8')).toBeLessThanOrEqual(DEFAULT_INSTRUCTION_MAX_BYTES);
  await finish(key, undefined);
  await completedTurn('two');
  fail = true;
  await due();
  expect(record()?.last).toMatchObject({ outcome: 'skipped', reason: 'history_unavailable' });
});

it('takes whole rows oldest first, and leaves the rows that do not fit to the next dream', async () => {
  const row = (n: number) => ({ id: `cloud-${n}`, root: `cloud-${n}`, threadId: mainThreadId('main'), source: 'user' as const,
    request: `Row ${n} start ${'x'.repeat(25_000)} row ${n} end`, status: 'succeeded' as const, outcomeSummary: [] });
  const rows = [row(1), row(2), row(3)];
  await open({ history: async ({ turnId }) => turnId.startsWith('occurrence:') ? rows : [] });
  const since = record()!.since;
  await completedTurn('one');
  const key = await due();
  const { instruction: first } = bot!.core.intent(key)!.execution.payload as { instruction: string };
  expect(first).toContain('row 1 end');
  expect(first).toContain('row 2 end');
  expect(first).not.toContain('Row 3 start');
  expect(Buffer.byteLength(first, 'utf8')).toBeLessThanOrEqual(DEFAULT_INSTRUCTION_MAX_BYTES);
  await finish(key, undefined);
  expect(record()).toMatchObject({ since, throughTurn: 'cloud-2', last: { outcome: 'succeeded', deferredTurns: 1 } });
  const next = await due();
  const rest = bot!.core.intent(next)!.execution.payload as { instruction: string; nativeSessions?: unknown };
  expect(rest.instruction).toContain('row 3 end');
  expect(rest.instruction).not.toContain('Row 1 start');
  expect(rest.nativeSessions).toMatchObject({ fromMs: since });
  await finish(next, undefined);
  expect(record()).toMatchObject({ since: clock, throughTurn: 'cloud-3', last: { outcome: 'succeeded' } });
  expect(record()!.last).not.toHaveProperty('deferredTurns');
});

it('cuts an oldest row that is over the room by itself, so the mark still moves', async () => {
  const big = { id: 'cloud-big', root: 'cloud-big', threadId: mainThreadId('main'), source: 'user' as const, request: `Big row ${'x'.repeat(100_000)}`, status: 'succeeded' as const, outcomeSummary: [] };
  const small = { ...big, id: 'cloud-small', root: 'cloud-small', request: 'Small row' };
  await open({ history: async ({ turnId }) => turnId.startsWith('occurrence:') ? [big, small] : [] });
  await completedTurn('one');
  const key = await due();
  const { instruction } = bot!.core.intent(key)!.execution.payload as { instruction: string };
  expect(instruction).toContain('Big row');
  expect(instruction).not.toContain('Small row');
  await finish(key, undefined);
  expect(record()).toMatchObject({ throughTurn: 'cloud-big', last: { deferredTurns: 1 } });
});

it('dates each row of a window over several days by its endedAt, and leaves an undated row undated', async () => {
  const row = (id: string, request: string, endedAt?: number) => ({ id, root: id, threadId: mainThreadId('main'), source: 'user' as const, request,
    status: 'succeeded' as const, outcomeSummary: [], ...(endedAt === undefined ? {} : { endedAt }) });
  const rows = [row('day-1', 'Decided: deploy on Fridays', Date.UTC(2026, 11, 1, 10)), row('undated', 'Decided: deploy on Mondays'),
    row('day-3', 'Decided: deploy on Wednesdays', Date.UTC(2026, 11, 3, 23, 30))];
  await open({ history: async ({ turnId }) => turnId.startsWith('occurrence:') ? rows : [] });
  await completedTurn('one');
  const { instruction } = bot!.core.intent(await due())!.execution.payload as { instruction: string };
  const history = JSON.parse(instruction.slice(instruction.indexOf('History (data): ') + 'History (data): '.length)) as { recent: { meta: Record<string, unknown> }[] };
  expect(history.recent.map(turn => [turn.meta.id, turn.meta.endedAt])).toEqual([
    ['day-1', '2026-12-01T10:00:00.000Z'], ['undated', undefined], ['day-3', '2026-12-03T23:30:00.000Z']]);
  expect(instruction).toContain('A turn without `meta.endedAt` has no known day: do not infer one');
  expect(instruction).toContain('Older evidence never overrides a fact dated later.');
});

it.each(['lagging', 'empty', 'failed'] as const)('advances the dream mark only through rows read when history is %s', async mode => {
  let visible = 1, failed = false;
  await open({ history: async ({ turnId }) => turnId.startsWith('occurrence:')
    ? Object.values(bot!.snapshot().turns).slice(0, visible).map(turn => historyRowFromTurn({ ...turn, owner: 'main', status: failed ? 'failed' : turn.status })) : [] });
  await completedTurn('Already visible');
  if (mode === 'lagging') await completedTurn('Late history fact');
  const key = await due();
  expect(bot!.core.intent(key)!.execution.payload.instruction).toContain('Already visible');
  expect(bot!.core.intent(key)!.execution.payload.instruction).not.toContain('Late history fact');
  await finish(key, undefined);
  expect(record()?.throughTurn).toBe(Object.keys(bot!.snapshot().turns)[0]);
  const { since, throughTurn } = record()!;
  if (mode !== 'lagging') await completedTurn('Late history fact');
  failed = mode === 'failed';
  visible = mode === 'empty' ? 0 : 2;
  const next = await due();
  if (mode !== 'lagging') {
    expect(record()).toMatchObject({ since, throughTurn, last: { outcome: 'skipped', reason: 'no_new_turns' } });
    expect(bot!.core.intent(next)).toBeUndefined();
    expect(Object.values(bot!.ledger.snapshot().occurrences).at(-1)).toMatchObject({ conclusion: 'cancelled' });
    return;
  }
  expect(bot!.core.intent(next)!.execution.payload.instruction).toContain('Late history fact');
  expect(bot!.core.intent(next)!.execution.payload.instruction).not.toContain('Already visible');
  await finish(next, undefined);
  expect(record()?.throughTurn).toBe(Object.keys(bot!.snapshot().turns)[1]);
});

it('a Turn frozen behind a submitted dream also waits out its time limit, and only then (#2334)', async () => {
  await open({ dreaming: { timeZone: ZONE, maxDurationMs: 60_000 } });
  await completedTurn('history');
  const plain = await bot!.input('plain', 'plain', { threadId: bot!.mainThreadId() });
  expect(bot!.core.intent(plain)!.waitUntil).toBe(clock + OFFER_WAIT_MS);
  await finish(plain, {});
  await session(await due());
  const behind = await bot!.input('behind', 'behind', { threadId: bot!.mainThreadId() });
  expect(bot!.core.intent(behind)!.waitUntil).toBe(clock + 60_000 + OFFER_WAIT_MS);
});

/** A dream offered to the offline device: delivered, and no device claimed it. */
async function unclaimedDream() {
  await open();
  await completedTurn('history');
  await fixture!.offline();
  const key = await due(), taskId = bot!.core.intent(key)!.taskId;
  await vi.waitFor(async () => { await bot!.drain(); expect(fixture!.ledger.snapshot().executions[taskId]?.submission).toBe('delivered'); }, { timeout: 5000 });
  return { key, taskId, since: record()!.since };
}
it('user input makes a dream that no device claimed yield, keeps its window and counts it (#2334)', async () => {
  const { since } = await unclaimedDream();
  await bot!.input('urgent', 'urgent', { threadId: bot!.mainThreadId() });
  await vi.waitFor(async () => { await bot!.drain(); expect(record()?.last).toMatchObject({ outcome: 'cancelled', reason: 'user_input' }); }, { timeout: 5000 });
  expect(record()).toMatchObject({ since, userInputCancels: 1 });
});
it('a claim that wins against the yield is not interrupted, and the dream ends as usual (#2334)', async () => {
  const { key, taskId } = await unclaimedDream();
  const cancel = fixture!.server.tasks.cancel.bind(fixture!.server.tasks), calls: unknown[] = [];
  vi.spyOn(fixture!.server.tasks, 'cancel').mockImplementation(async (id, reason, options) => {
    calls.push([id, reason, options]);
    // The device claims the dream before the cancel reaches the cloud.
    await fixture!.online();
    await vi.waitFor(() => expect(fixture!.adapter.sessions.has(id)).toBe(true), { timeout: 5000 });
    return cancel(id, reason, options);
  });
  await bot!.input('urgent', 'urgent', { threadId: bot!.mainThreadId() });
  await finish(key, undefined);
  expect(calls).toEqual([[taskId, 'user_input', { ifUnclaimed: true }]]);
  expect(record()?.last).toMatchObject({ outcome: 'succeeded' });
  expect(record()?.userInputCancels).toBeUndefined();
});
