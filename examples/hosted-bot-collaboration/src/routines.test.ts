import { withMainThread } from './threads.test-support';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceTerminal } from '@byok-sdk/host';
import type { TaskAttempt } from '@byok-sdk/store';
import {
  type FrozenSubmitPort,
  type Json,
  type RoutineDefinition,
  createRoutine,
  occurrenceIntentKey,
  occurrenceOfIntentKey,
  promoteOccurrence,
  taskId,
} from '@byok-sdk/host';
import { MIN_TOMBSTONE_RETENTION_MS } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { template } from '@byok-sdk/example-host-execution-core/test-support';
import {
  BOT_DREAM,
  type CollaborationState,
  ROUTINE_WAIT_MS,
  createDefinition,
  dreamYield,
  routineCalendar,
  routineTurn,
} from '@byok-sdk/bot-collaboration';
import { seedCollaboration, SYNC_OPTIONS } from '@byok-sdk/bot-collaboration/testing';
import { freezeIntent, HostedSubmitter } from './intents';
import { encodeCollaborationRows, storedKey } from './layout';
import { openStore, POSTGRES_URL } from './postgres.test-support';
import { HostedReconciler, type TaskEvidence } from './reconcile';
import { hostedRoutineCommands, INTENT_OF, loadSlice, OCCURRENCE_OF, recordDue, writeSlice } from './routines';
import { HostedCollaborationStore } from './store';
import { inSchema, lockScope } from './transaction';
import { testHostConfig } from './memory-subject.test-support';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';

let opened: Awaited<ReturnType<typeof openStore>> | undefined;
const store = () => opened!.store;
const table = (name: string) => `"${store().schema}".${name}`;
const query = <T extends object>(text: string, values: unknown[]) => opened!.pool.query<T>(text, values).then(found => found.rows);

const DAILY = { minute: 0, hour: 9, tz: 'UTC' };
const PROMPT = 'Daily report';
const slotAfter = (after: number) => routineCalendar({ rule: DAILY, timeZone: 'UTC' } as unknown as RoutineDefinition, after)!;
/** The K8 calendar takes epoch times in [2000, 2200). */
const NOW = Date.UTC(2026, 0, 1);
/** The first slot of a routine created at `NOW`, and the next one. */
const FIRST = slotAfter(NOW - 1), SECOND = slotAfter(FIRST);
const SYNC = { ...SYNC_OPTIONS, now: NOW, history: undefined };
/** The fixture records each occurrence this long after its slot, so a time from the record differs from one from the slot. */
const RECORD_DELAY_MS = 1_000;


const routineRow = async (scope: string, id: string) => (await query<{ ordinal: string; definition: RoutineDefinition; pending: RoutineDefinition | null;
  lifecycle: string; status: string; next_at: string | null }>(`SELECT ordinal::text, definition, pending, lifecycle, status, next_at::text
  FROM ${table('routine')} WHERE scope = $1 AND id = $2`, [storedKey(scope), storedKey(id)]))[0];
const occurrenceRow = async (scope: string, key: string) => (await query<{ execution_superseded: boolean; conclusion: string | null }>(
  `SELECT execution_superseded, conclusion FROM ${table('occurrence')} WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(key)]))[0];
const intentRow = async (scope: string, key: string) => (await query<{ source: string; input: Json; wait_until: string; retry_until: string | null;
  tries: number; conclusion: string | null }>(`SELECT source, input, wait_until::text, retry_until::text, tries, conclusion FROM ${table('intent')}
  WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(key)]))[0];

/** The Host clock of the tests. */
const clock = () => NOW;
/** A device terminal that completes the task of Turn `turnId` with `document`. */
function completed(turnId: string, document: Json): TaskEvidence {
  const task = taskId(turnId, 0);
  return { terminal: { envelope: { task_id: task, type: 'task.complete', payload: { document } } } as unknown as DeviceTerminal,
    attempt: { taskId: task } as unknown as TaskAttempt };
}

describe.skipIf(POSTGRES_URL === undefined)('H routines on real Postgres (#793 D2f-2)', () => {
  // One schema for each test, because the submit and reconcile scans cover the whole schema.
  beforeEach(async () => { opened = await openStore(); });
  afterEach(async () => { await opened?.close(); });

  /** A seeded scope whose Main Bot runs on the bound device `device`. */
  async function scoped(): Promise<string> {
    const scope = `tenant:${randomUUID()}`;
    await store().seed(scope, state => seedCollaboration(state));
    await store().bindDevice(scope, 'device');
    return scope;
  }
  const locked = <T>(scope: string, work: (client: Parameters<Parameters<typeof inSchema>[2]>[0]) => Promise<T>) =>
    inSchema(opened!.pool, store().schema, async client => { await lockScope(client, storedKey(scope)); return work(client); });
  /** Freezes the intent of Turn `turnId`, then completes it with `document` through the store's terminal transaction. */
  async function finished(scope: string, turnId: string, document: Json) {
    await locked(scope, client => freezeIntent(client, scope, { key: turnId, source: 'user', execution: template('device'), waitUntil: NOW + 60_000 }));
    return store().finish(scope, turnId, completed(turnId, document), clock);
  }
  /** The seed's processing owner Turn `t1` creates one Bot routine through its outcome. Returns its id. */
  async function created(scope: string): Promise<string> {
    expect(await finished(scope, 't1', { create_routine: [{ localId: 'new_routine_1', schedule: DAILY, prompt: PROMPT }] })).toBe('succeeded');
    return hash([taskId('t1', 0), 'create_routine', 0]);
  }
  /**
   * Records the occurrence of slot `plannedAt` and its routine Turn, as the D2f-3 scheduler will: the occurrence row,
   * the routine's next slot and the `bot-routine` hook Turn. Returns the occurrence key and the Turn id.
   */
  async function fired(scope: string, id: string, plannedAt: number, version = 1) {
    const trigger = { kind: 'scheduled' as const, plannedAt }, key = hash([id, version, trigger]), next = slotAfter(plannedAt);
    await query(`INSERT INTO ${table('occurrence')} (scope, key, ordinal, routine_id, definition_version, trigger_kind, planned_at, recorded_at, next_at)
      SELECT $1, $2, coalesce(max(ordinal) + 1, 0), $3, $4, 'scheduled', $5, $6, $7 FROM ${table('occurrence')} WHERE scope = $1`,
    [storedKey(scope), storedKey(key), storedKey(id), version, plannedAt, plannedAt + RECORD_DELAY_MS, next]);
    await query(`UPDATE ${table('routine')} SET next_at = $3 WHERE scope = $1 AND id = $2`, [storedKey(scope), storedKey(id), next]);
    await store().seed(scope, state => routineTurn(state, { type: 'bot-routine', input: { owner: 'main', authority: 'owner', prompt: PROMPT },
      occurrenceKey: key, routineId: id, definitionVersion: version, trigger }));
    return { key, turn: `occurrence:${key}` };
  }
  const settled = (state: CollaborationState) => { Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true }); };

  it('creates a routine through an outcome action with the store\'s own ports, and the next frozen instruction lists it', async () => {
    const scope = await scoped(), id = await created(scope);
    expect(await routineRow(scope, id)).toEqual({ ordinal: '0', lifecycle: 'active', status: 'ok', next_at: String(FIRST), pending: null,
      definition: { id, version: 1, timeZone: 'UTC', rule: DAILY, waitMs: ROUTINE_WAIT_MS, lateAfterMs: 60_000,
        hostOccurrence: { type: 'bot-routine', input: { owner: 'main', authority: 'owner', prompt: PROMPT } } } });
    await store().seed(scope, state => {
      state.turns.q1 = { id: 'q1', root: 'q1', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'What is planned?', status: 'queued', authority: 'owner' };
    });
    await store().sync(scope, SYNC);
    const instruction = ((await intentRow(scope, 'q1'))!.input as { payload: { instruction: string } }).payload.instruction;
    expect(instruction).toContain(id);
    expect(instruction).toContain(PROMPT);
  });

  async function dreamDue(scope: string) {
    const host = new HostedCollaborationStore(opened!.pool, store().schema, {
      host: async () => ({ ...testHostConfig(), dreaming: { timeZone: 'UTC' } }),
    });
    await store().seed(scope, settled);
    await host.sync(scope, SYNC);
    const dream = 'dream:main:1', at = Number((await routineRow(scope, dream))!.next_at);
    expect(await host.fire(scope, dream, at)).toBe('fired');
    const key = hash([dream, 1, { kind: 'scheduled', plannedAt: at }]);
    return { host, key, at, intent: occurrenceIntentKey(key) };
  }

  it('runs a dream, syncs its success without parsing a Bot outcome, and keeps routine commands working', async () => {
    const scope = await scoped(), id = await created(scope), { host, key, at, intent } = await dreamDue(scope);
    await host.sync(scope, { ...SYNC, now: at, historyMode: true,
      dreamHistory: new Map([[key, [{ id: 't1', root: 't1', botId: 'main', threadId: mainThreadId('main'), source: 'user' as const,
        request: 'Remember Friday', status: 'succeeded' as const, outcomeSummary: ['Done'] }]]]) });
    expect(await intentRow(scope, intent)).toMatchObject({ source: 'routine', conclusion: null, input: { payload: {
      agentMemory: 'none', session: { mode: 'fresh' }, terminalProjection: { mode: 'none' }, instruction: expect.stringContaining('Remember Friday'),
    } } });
    const before = (await host.read(scope)).dreams!.bots.main!;
    expect(await host.finish(scope, intent, completed(intent, 'Memory updated'), () => at)).toBe('succeeded');
    expect((await host.read(scope)).dreams!.bots.main).toEqual(before);
    await expect(host.compactIntents(scope, { acknowledgedTurnIds: [intent] })).rejects.toMatchObject({ name: 'CompactVetoError' });
    await host.sync(scope, { ...SYNC, now: at });
    expect((await host.read(scope)).dreams).toEqual({ bots: { main: { since: at, throughTurn: 't1', last: {
      occurrenceKey: key, at, outcome: 'succeeded', template: 'default', fallback: true,
    } } }, open: {} });
    await host.updateRoutine(scope, 'main', { routineId: id, prompt: 'Version 2' }, NOW);
    expect((await routineRow(scope, id))!.definition.version).toBe(2);
    expect(await host.fire(scope, id, FIRST)).toBe('fired');
  });

  it('persists promoted dreams for a 24-Bot scope outside the frame and still queues a user Turn', async () => {
    const scope = await scoped();
    const options = { host: async () => ({ ...testHostConfig(), dreaming: { timeZone: 'UTC' } }) };
    const host = new HostedCollaborationStore(opened!.pool, store().schema, options);
    await host.seed(scope, state => {
      settled(state);
      for (let i = 1; i < 24; i++) {
        const id = `b${i}`, turn = `t${i + 1}`;
        withMainThread(state, id); state.team.bots[id] = { ...state.team.bots.main!, id, mainBot: false, execution: template('device', id) };
        state.turns[turn] = { ...state.turns.t1!, id: turn, root: turn, botId: id, threadId: mainThreadId(id), ordinal: ++state.threads[mainThreadId(id)]!.lastTurnOrdinal };
      }
    });
    await host.sync(scope, SYNC);
    const routines = await query<{ id: string; next_at: string }>(`SELECT id, next_at::text FROM ${table('routine')} WHERE scope = $1`, [storedKey(scope)]);
    expect(routines).toHaveLength(24);
    for (const row of routines) expect(await host.fire(scope, JSON.parse(row.id), Number(row.next_at))).toBe('fired');
    const at = Number(routines[0]!.next_at);
    await host.sync(scope, { ...SYNC, now: at });
    const state = await host.read(scope), rows = encodeCollaborationRows(state);
    expect(Object.values(state.dreams!.open)).toHaveLength(24);
    expect(Object.values(state.dreams!.open).every(dream => dream.template === 'default')).toBe(true);
    const frameEntry = (rows.areas.get('k8.meta') ?? []).find(entry => entry.key === 'frame')!;
    expect(Buffer.byteLength(frameEntry.body)).toBeLessThanOrEqual(8192);
    expect((rows.areas.get('k8.meta') ?? []).find(entry => entry.key === 'dreams')).toBeDefined();
    const reopened = new HostedCollaborationStore(opened!.pool, store().schema, options);
    expect(await reopened.read(scope)).toEqual(state);
    await reopened.seed(scope, next => {
      next.turns.user = { id: 'user', root: 'user', botId: 'main', threadId: mainThreadId('main'), ordinal: ++next.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'Urgent', status: 'queued', authority: 'owner' };
    });
    await reopened.sync(scope, { ...SYNC, now: at });
    expect(await intentRow(scope, 'user')).toMatchObject({ source: 'user', tries: 0, conclusion: null });
    expect((await reopened.read(scope)).dreams).toEqual(state.dreams);
  });

  it('skips a failed history read without advancing the dream mark or falling back to local Turns', async () => {
    const scope = await scoped(), { host, key, at, intent } = await dreamDue(scope);
    const before = (await host.read(scope)).dreams!.bots.main!;
    await host.sync(scope, { ...SYNC, now: at, historyMode: true, dreamHistory: new Map([[key, null]]) });
    expect(await intentRow(scope, intent)).toBeUndefined();
    expect(await occurrenceRow(scope, key)).toMatchObject({ conclusion: 'cancelled' });
    expect((await host.read(scope)).dreams).toEqual({ bots: { main: { ...before,
      last: { occurrenceKey: key, at, outcome: 'skipped', reason: 'history_unavailable' } } }, open: {} });
  });

  it('records a failed dream without advancing its mark', async () => {
    const scope = await scoped(), { host, key, at, intent } = await dreamDue(scope);
    await host.sync(scope, { ...SYNC, now: at });
    const before = (await host.read(scope)).dreams!.bots.main!;
    const evidence = completed(intent, null);
    evidence.terminal = { envelope: { task_id: taskId(intent, 0), type: 'task.fail', payload: { message: 'Failed' } } } as unknown as DeviceTerminal;
    expect(await host.finish(scope, intent, evidence, () => at)).toBe('failed');
    await host.sync(scope, { ...SYNC, now: at });
    expect((await host.read(scope)).dreams).toEqual({ bots: { main: { ...before,
      last: { occurrenceKey: key, at, outcome: 'failed', template: 'default', fallback: true } } }, open: {} });
  });

  it('submits a user Turn ahead of an unstarted dream in the same Agent FIFO', async () => {
    const scope = await scoped(), dream = 'dream:main:1';
    const key = await locked(scope, async client => {
      const slice = await loadSlice(client, storedKey(scope));
      createRoutine(slice.state, { id: dream, version: 1, timeZone: 'UTC', rule: DAILY, waitMs: 3_600_000, lateAfterMs: 60_000,
        hostOccurrence: { type: BOT_DREAM, input: { owner: 'main' } } }, NOW, routineCalendar);
      const occurrence = recordDue(slice, scope, slice.state.routines[hash(dream)]!, FIRST);
      const intent = promoteOccurrence(slice.state, scope, occurrence.key, template('device', 'main'));
      await writeSlice(client, storedKey(scope), slice, occurrence.key);
      await freezeIntent(client, scope, { key: intent.key, source: 'routine', execution: intent.execution, waitUntil: intent.waitUntil });
      return occurrence.key;
    });
    await store().seed(scope, state => {
      settled(state);
      state.dreams = { bots: { main: { since: NOW } }, open: { [key]: { botId: 'main', windowEnd: FIRST, template: 'default', fallback: true } } };
      state.turns.user = { id: 'user', root: 'user', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'Urgent question', status: 'queued', authority: 'owner' };
    });
    await store().sync(scope, { ...SYNC, now: FIRST });
    const submitted: string[] = [];
    const port: FrozenSubmitPort = { submit: async input => { submitted.push(input.taskId); return undefined as never; }, offer: async () => undefined };
    expect(await new HostedSubmitter(opened!.pool, store().schema, { port: () => port, now: () => FIRST }).run()).toEqual({ tried: 1, failed: [] });
    expect(submitted).toEqual([taskId('user', 0)]);
    expect(await intentRow(scope, occurrenceIntentKey(key))).toMatchObject({ tries: 0, conclusion: null });
  });

  it('makes a delivered dream that no device claimed yield to a queued user Turn, and records user_input (#2334)', async () => {
    const scope = await scoped(), { host, key, at, intent } = await dreamDue(scope), task = taskId(intent, 0);
    await host.sync(scope, { ...SYNC, now: at });
    const since = (await host.read(scope)).dreams!.bots.main!.since;
    await query(`UPDATE ${table('intent')} SET tries = 1, submission = 'delivered', reconcile_at = 0 WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(intent)]);
    await host.seed(scope, state => {
      state.turns.user = { id: 'user', root: 'user', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'Urgent', status: 'queued', authority: 'owner' };
    });
    const { input } = (await intentRow(scope, intent))! as unknown as { input: { deviceId: string; payload: { agentRef: Json } } };
    let attempt = { taskId: task, deviceId: input.deviceId, agentRef: input.payload.agentRef, status: 'offered' } as unknown as TaskAttempt;
    const cancels: unknown[] = [];
    const port = { offer: async () => undefined, deviceTerminal: async () => undefined, attempt: async () => attempt,
      cancel: async (id: string, reason: string, options?: { readonly ifUnclaimed?: true }) => {
        cancels.push([id, reason, options]);
        attempt = { ...attempt, status: 'cancelled', cancellation: { requestedAt: new Date(at).toISOString(), reason } };
      } };
    expect(await new HostedReconciler(opened!.pool, store().schema, host, { port: () => port, now: () => at, yieldUnclaimed: dreamYield }).run())
      .toEqual({ concluded: 1, failed: [] });
    expect(cancels).toEqual([[task, 'user_input', { ifUnclaimed: true }]]);
    await host.sync(scope, { ...SYNC, now: at });
    expect((await host.read(scope)).dreams).toEqual({ bots: { main: { since, userInputCancels: 1,
      last: { occurrenceKey: key, at, outcome: 'cancelled', reason: 'user_input', template: 'default', fallback: true } } }, open: {} });
  });

  it('does not ask yieldUnclaimed about a delivered routine row whose dream is not open (#2338)', async () => {
    const scope = await scoped(), { host, at, intent } = await dreamDue(scope);
    await host.sync(scope, { ...SYNC, now: at });
    await host.seed(scope, state => { state.dreams!.open = {}; });
    await query(`UPDATE ${table('intent')} SET tries = 1, submission = 'delivered', reconcile_at = 0 WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(intent)]);
    const { input } = (await intentRow(scope, intent))! as unknown as { input: { deviceId: string; payload: { agentRef: Json } } };
    const attempt = { taskId: taskId(intent, 0), deviceId: input.deviceId, agentRef: input.payload.agentRef, status: 'offered' } as unknown as TaskAttempt;
    const asked: string[] = [], read = vi.spyOn(host, 'read');
    const port = { offer: async () => undefined, deviceTerminal: async () => undefined, attempt: async () => attempt, cancel: async () => undefined };
    await new HostedReconciler(opened!.pool, store().schema, host, { port: () => port, now: () => at,
      yieldUnclaimed: (_state, key) => { asked.push(key); return undefined; } }).run();
    expect(asked).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });

  it('stages, switches, pauses, resumes and completes a routine through the Main Bot owner API, and refuses another Bot', async () => {
    const scope = await scoped(), id = await created(scope);
    // No occurrence is open and no slot is due, so the staged version switches at once.
    await store().updateRoutine(scope, 'main', { routineId: id, prompt: 'Version 2' }, NOW);
    expect(await routineRow(scope, id)).toMatchObject({ pending: null, next_at: String(FIRST),
      definition: { version: 2, hostOccurrence: { input: { prompt: 'Version 2' } } } });
    await store().setRoutineLifecycle(scope, 'main', id, 'paused', NOW);
    expect(await routineRow(scope, id)).toMatchObject({ lifecycle: 'paused', next_at: null });
    await store().setRoutineLifecycle(scope, 'main', id, 'active', NOW);
    expect(await routineRow(scope, id)).toMatchObject({ lifecycle: 'active', next_at: String(FIRST) });
    await store().seed(scope, state => {
      withMainThread(state, 'helper'); state.team.bots.helper = { ...state.team.bots.main!, id: 'helper', name: 'Helper', mainBot: false, execution: template('device', 'helper') };
    });
    const before = await store().dump(scope);
    await expect(store().setRoutineLifecycle(scope, 'helper', id, 'paused', NOW)).rejects.toThrow('Main Bot role required');
    expect(await store().dump(scope)).toBe(before);
    await store().setRoutineLifecycle(scope, 'main', id, 'completed', NOW);
    expect(await routineRow(scope, id)).toMatchObject({ lifecycle: 'completed', next_at: null });
  });

  it('promotes a routine Turn as its occurrence intent, timed from the occurrence record, with no retry policy', async () => {
    const scope = await scoped(), id = await created(scope);
    const { key, turn } = await fired(scope, id, FIRST);
    await store().sync(scope, SYNC);
    const row = (await intentRow(scope, turn))!;
    expect(row).toMatchObject({ source: 'routine', wait_until: String(FIRST + RECORD_DELAY_MS + ROUTINE_WAIT_MS), retry_until: String(SECOND), tries: 0,
      conclusion: null });
    expect(row.input).not.toHaveProperty('retry');
    expect((row.input as { payload: { instruction: string } }).payload.instruction).toContain(PROMPT);
    expect(await occurrenceRow(scope, key)).toEqual({ execution_superseded: false, conclusion: null });
    expect((await store().read(scope)).turns[turn]).toMatchObject({ status: 'processing', source: 'routine' });
  });

  it('removes the successor retry_until of a promoted intent when its routine pauses, as K4 setLifecycle does', async () => {
    const scope = await scoped(), id = await created(scope);
    const { turn } = await fired(scope, id, FIRST);
    await store().sync(scope, SYNC);
    expect(await intentRow(scope, turn)).toMatchObject({ retry_until: String(SECOND), conclusion: null });
    await store().setRoutineLifecycle(scope, 'main', id, 'paused', FIRST);
    expect(await intentRow(scope, turn)).toMatchObject({ retry_until: null, conclusion: null });
  });

  it('updates and cancels a routine through outcome actions with the store\'s own ports', async () => {
    const scope = await scoped(), id = await created(scope);
    await store().seed(scope, state => {
      for (const turnId of ['t2', 't3']) {
        state.turns[turnId] = { id: turnId, root: turnId, botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'Change the plan', status: 'queued', authority: 'owner' };
      }
    });
    // The sync freezes both Turns with an outcome schema that lists the routine.
    await store().sync(scope, SYNC);
    expect(await store().finish(scope, 't2', completed('t2', { update_routine: [{ routineId: id, prompt: 'Version 2' }] }), clock)).toBe('succeeded');
    expect(await routineRow(scope, id)).toMatchObject({ pending: null, lifecycle: 'active', next_at: String(FIRST),
      definition: { version: 2, hostOccurrence: { input: { prompt: 'Version 2' } } } });
    expect(await store().finish(scope, 't3', completed('t3', { cancel_routine: [{ routineId: id }] }), clock)).toBe('succeeded');
    expect(await routineRow(scope, id)).toMatchObject({ lifecycle: 'completed', next_at: null });
  });

  it('promotes the routine Turn of a paused routine with no retry_until', async () => {
    const scope = await scoped(), id = await created(scope);
    const { turn } = await fired(scope, id, FIRST);
    await store().setRoutineLifecycle(scope, 'main', id, 'paused', FIRST);
    await store().sync(scope, SYNC);
    expect(await intentRow(scope, turn)).toMatchObject({ source: 'routine', retry_until: null, conclusion: null });
  });

  it('holds the routine Turn of a device with no H binding, with no promotion (#793 D2e, #956)', async () => {
    const scope = await scoped(), id = await created(scope);
    const { key, turn } = await fired(scope, id, FIRST);
    await store().revokeDevice(scope, 'device', NOW);
    await store().sync(scope, SYNC);
    expect((await store().read(scope)).turns[turn]).toMatchObject({ status: 'queued', held: 'device_not_bound' });
    expect(await intentRow(scope, turn)).toBeUndefined();
    expect(await occurrenceRow(scope, key)).toEqual({ execution_superseded: false, conclusion: null });
  });

  it('keeps a running routine Turn and supersedes an older queued slot before promotion', async () => {
    const scope = await scoped(), id = await created(scope);
    const fire = async (at: number) => {
      expect(await store().fire(scope, id, at)).toBe('fired');
      const key = hash([id, 1, { kind: 'scheduled', plannedAt: at }]);
      return { key, turn: `occurrence:${key}` };
    };
    const running = await fire(FIRST);
    await store().sync(scope, { ...SYNC, now: FIRST });
    await query(`UPDATE ${table('intent')} SET tries = 1, started = true, submission = 'delivered' WHERE scope = $1 AND key = $2`,
      [storedKey(scope), storedKey(running.turn)]);
    const old = await fire(SECOND);
    await store().sync(scope, { ...SYNC, now: SECOND });
    expect(await intentRow(scope, old.turn)).toBeUndefined();
    const third = slotAfter(SECOND), latest = await fire(third);
    await store().sync(scope, { ...SYNC, now: third });
    const { turns } = await store().read(scope);
    expect(turns[running.turn]).toMatchObject({ status: 'processing' });
    expect(turns[old.turn]).toMatchObject({ status: 'failed', conclusion: 'superseded' });
    expect(turns[latest.turn]).toMatchObject({ status: 'queued' });
    expect(await occurrenceRow(scope, old.key)).toEqual({ execution_superseded: true, conclusion: 'superseded' });
    expect(await intentRow(scope, old.turn)).toBeUndefined();
    expect(await intentRow(scope, latest.turn)).toBeUndefined();

    expect(await store().finish(scope, running.turn, completed(running.turn, { status_note: 'Done' }), () => third)).toBe('succeeded');
    await store().sync(scope, { ...SYNC, now: third });
    expect(await intentRow(scope, latest.turn)).toMatchObject({ source: 'routine', input: { payload: { session: { mode: 'fresh' } } },
      conclusion: null });
  });

  it('concludes the occurrence cancelled when its routine Turn ends before promotion', async () => {
    const scope = await scoped(), id = await created(scope);
    const { key, turn } = await fired(scope, id, FIRST);
    await store().commit(scope, { scope, commandId: 'cancel', command: { kind: 'cancel_turn', turnId: turn } }, clock);
    await store().sync(scope, SYNC);
    expect(await occurrenceRow(scope, key)).toEqual({ execution_superseded: false, conclusion: 'cancelled' });
    expect(await intentRow(scope, turn)).toBeUndefined();
  });

  describe('the claim checks retry_until only for an untried row', () => {
    /** An SDK tenant in memory that records each submit. */
    function fakePort() {
      const offers = new Map<string, unknown>(), submitted: string[] = [];
      const port: FrozenSubmitPort = {
        submit: async input => {
          submitted.push(input.taskId);
          offers.set(input.taskId, { taskId: input.taskId, deviceId: input.deviceId, type: 'task.offer',
            payload: structuredClone(input.payload), delivered: true, messageId: `offer-${input.taskId}` });
          return undefined as never;
        },
        offer: async task => offers.get(task) as never,
      };
      return { port, submitted };
    }
    const submitter = (port: FrozenSubmitPort, now: number) =>
      new HostedSubmitter(opened!.pool, store().schema, { port: () => port, now: () => now, leaseMs: 1000, backoffMs: 500 });
    /** A promoted routine intent whose `retry_until` ends before its `wait_until`, and a time between them. */
    async function bounded() {
      const scope = await scoped(), id = await created(scope);
      const { turn } = await fired(scope, id, FIRST);
      await store().sync(scope, SYNC);
      await query(`UPDATE ${table('intent')} SET retry_until = $3 WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(turn), FIRST + 1000]);
      return { scope, turn, now: FIRST + 2000 };
    }

    it('concludes an untried row superseded at retry_until, with no SDK call', async () => {
      const { scope, turn, now } = await bounded(), sdk = fakePort();
      expect(await submitter(sdk.port, now).run()).toEqual({ tried: 1, failed: [] });
      expect(sdk.submitted).toEqual([]);
      expect(await intentRow(scope, turn)).toMatchObject({ tries: 0, conclusion: 'superseded' });
    });
    it('still submits a tried row past retry_until, as K4 submit does', async () => {
      const { scope, turn, now } = await bounded(), sdk = fakePort();
      await query(`UPDATE ${table('intent')} SET tries = 1, submission = 'uncertain' WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(turn)]);
      expect(await submitter(sdk.port, now).run()).toEqual({ tried: 1, failed: [] });
      expect(sdk.submitted).toEqual([taskId(turn, 0)]);
      expect(await intentRow(scope, turn)).toMatchObject({ tries: 2, conclusion: null });
    });
  });

  describe('switches a staged version when a writer concludes the last open occurrence', () => {
    /** A routine with one promoted, untried occurrence intent, and version 2 staged behind it. */
    async function staged() {
      const scope = await scoped(), id = await created(scope);
      const { turn } = await fired(scope, id, FIRST);
      await store().sync(scope, SYNC);
      await store().updateRoutine(scope, 'main', { routineId: id, prompt: 'Version 2' }, FIRST);
      expect(await routineRow(scope, id)).toMatchObject({ definition: { version: 1 }, pending: { version: 2 } });
      return { scope, id, turn };
    }
    const switched = async (scope: string, id: string, now: number) =>
      expect(await routineRow(scope, id)).toMatchObject({ definition: { version: 2 }, pending: null, next_at: String(slotAfter(now)) });

    it('the claim expiry', async () => {
      const { scope, id, turn } = await staged(), now = FIRST + RECORD_DELAY_MS + ROUTINE_WAIT_MS;
      await new HostedSubmitter(opened!.pool, store().schema, { port: () => { throw new Error('No SDK call'); }, now: () => now }).run();
      expect(await intentRow(scope, turn)).toMatchObject({ conclusion: 'expired' });
      await switched(scope, id, now);
    });
    it('the sync cancel of an untried row', async () => {
      const { scope, id, turn } = await staged();
      await store().seed(scope, state => { state.team.bots.main!.archived = true; });
      await store().sync(scope, { ...SYNC, now: FIRST });
      expect(await intentRow(scope, turn)).toMatchObject({ conclusion: 'cancelled' });
      await switched(scope, id, FIRST);
    });
    it('the sync of a routine Turn that ended before promotion', async () => {
      const scope = await scoped(), id = await created(scope);
      const { key, turn } = await fired(scope, id, FIRST);
      await store().updateRoutine(scope, 'main', { routineId: id, prompt: 'Version 2' }, FIRST);
      await store().commit(scope, { scope, commandId: 'cancel', command: { kind: 'cancel_turn', turnId: turn } }, clock);
      await store().sync(scope, { ...SYNC, now: FIRST });
      expect(await occurrenceRow(scope, key)).toMatchObject({ conclusion: 'cancelled' });
      await switched(scope, id, FIRST);
    });
    it('the reconciliation conclude', async () => {
      const { scope, id, turn } = await staged(), now = FIRST + 1000;
      await query(`UPDATE ${table('intent')} SET submission = 'uncertain', tries = 1, cancel_reason = 'cancelled' WHERE scope = $1 AND key = $2`,
        [storedKey(scope), storedKey(turn)]);
      const none = async () => undefined;
      await new HostedReconciler(opened!.pool, store().schema, store(), { now: () => now,
        port: () => ({ offer: none, attempt: none, deviceTerminal: none, cancel: none }) }).run();
      expect(await intentRow(scope, turn)).toMatchObject({ conclusion: 'cancelled' });
      await switched(scope, id, now);
    });
    it('the owner cancel of a promoted untried Turn (#793 D2f-4)', async () => {
      const { scope, id, turn } = await staged();
      await store().commit(scope, { scope, commandId: 'cancel', command: { kind: 'cancel_turn', turnId: turn } }, clock);
      expect(await intentRow(scope, turn)).toMatchObject({ tries: 0, conclusion: 'cancelled' });
      await switched(scope, id, NOW);
    });
    it('the terminal transaction', async () => {
      const { scope, id, turn } = await staged();
      expect(await store().finish(scope, turn, completed(turn, {}), clock)).toBe('succeeded');
      await switched(scope, id, NOW);
    });
    it('the end_routine commit of another routine (§55c)', async () => {
      const { scope, id, turn } = await staged();
      // The occurrence intent concludes outside any writer, so only the next writer can switch version 2.
      await query(`UPDATE ${table('intent')} SET conclusion = 'cancelled' WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(turn)]);
      const other = await locked(scope, async client => {
        const slice = await loadSlice(client, storedKey(scope)), commands = hostedRoutineCommands(slice, NOW);
        const definition = createDefinition(commands.list(), 'main', taskId('t2', 0), 0, { localId: 'new_routine_1', schedule: DAILY, prompt: PROMPT }, 'bot');
        commands.create(definition);
        await writeSlice(client, storedKey(scope), slice);
        return definition.id;
      });
      expect(await routineRow(scope, id)).toMatchObject({ pending: { version: 2 } });
      await store().commit(scope, { scope, commandId: randomUUID(), command: { kind: 'end_routine', botId: 'main', routineId: other } }, clock);
      expect(await routineRow(scope, other)).toMatchObject({ lifecycle: 'completed' });
      await switched(scope, id, NOW);
    });
  });

  it('owns the routines port of end_routine: a refusal writes nothing, and an acceptance completes the routine (§55c)', async () => {
    const scope = await scoped(), id = await created(scope), before = await store().dump(scope);
    await expect(store().commit(scope, { scope, commandId: randomUUID(), command: { kind: 'end_routine', botId: 'main', routineId: 'missing' } }, clock))
      .rejects.toThrow('No open Bot routine has this id');
    expect(await store().dump(scope)).toBe(before);
    await store().commit(scope, { scope, commandId: randomUUID(), command: { kind: 'end_routine', botId: 'main', routineId: id } }, clock);
    expect(await routineRow(scope, id)).toMatchObject({ lifecycle: 'completed', next_at: null, pending: null });
  });

  it('refuses a routine that is not a bot-routine, on the store\'s routine port, and changes nothing', async () => {
    const scope = await scoped(), id = await created(scope);
    await locked(scope, async client => {
      const slice = await loadSlice(client, storedKey(scope)), commands = hostedRoutineCommands(slice, NOW);
      const base = commands.list()[0]!.definition, { hostOccurrence: _hook, ...rest } = base;
      const execution = { ...rest, id: 'execution-routine', execution: template('device') } as RoutineDefinition;
      expect(() => commands.create(execution)).toThrow('H runs only bot-routine routines');
      expect(() => commands.update({ ...execution, id, version: 2 })).toThrow('H runs only bot-routine routines');
      expect(commands.list().map(routine => routine.definition.id)).toEqual([id]);
    });
  });

  it('refuses retention of a routine root while its occurrence is open, and retains it once concluded', async () => {
    const scope = await scoped(), id = await created(scope);
    const { turn } = await fired(scope, id, FIRST);
    await store().seed(scope, state => {
      settled(state);
      Object.assign(state.turns[turn]!, { status: 'failed', conclusion: 'cancelled', reported: true });
      // A newer root in the routine's thread keeps the routine Turn out of that thread's ContextPack window.
      state.turns.r3 = { id: 'r3', root: 'r3', botId: 'main', threadId: state.turns[turn]!.threadId, ordinal: ++state.threads[state.turns[turn]!.threadId!]!.lastTurnOrdinal, source: 'user', request: 'r3', status: 'succeeded', conclusion: 'succeeded',
        reported: true, authority: 'owner' };
      delete state.questions.q1; delete state.cards.c1;
    });
    const retention = { acknowledgedRoots: [turn], now: FIRST, retentionMs: MIN_TOMBSTONE_RETENTION_MS };
    await expect(store().retain(scope, retention, { contextTurnLimit: 1, handoff: { recentBytes: 200, earlyBytes: 0, totalBytes: 1024 } })).rejects.toThrow('A routine occurrence of the root is open');
    await store().sync(scope, { ...SYNC, now: FIRST });
    expect(await store().retain(scope, retention, { contextTurnLimit: 1, handoff: { recentBytes: 200, earlyBytes: 0, totalBytes: 1024 } })).toMatchObject({ archivedRoots: 1 });
  });

  it('maps an occurrence key to its intent key and back in SQL as the K4 functions do', async () => {
    for (const key of [hash('first'), hash(['routine', 1, { kind: 'scheduled', plannedAt: 0 }]), '0'.repeat(64)]) {
      const intent = occurrenceIntentKey(key);
      expect(await query<{ value: string }>(`SELECT ${INTENT_OF} AS value FROM (SELECT $1::text AS key) o`, [JSON.stringify(key)]))
        .toEqual([{ value: JSON.stringify(intent) }]);
      expect(await query<{ value: string }>(`SELECT ${OCCURRENCE_OF} AS value FROM (SELECT $1::text AS key) i`, [JSON.stringify(intent)]))
        .toEqual([{ value: JSON.stringify(occurrenceOfIntentKey(intent)) }]);
    }
  });
});
