import { withMainThread } from './threads.test-support';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrozenSubmitPort } from '@byok-sdk/host';
import type { DeviceTerminal } from '@byok-sdk/host';
import type { TaskAttempt } from '@byok-sdk/store';
import { type Json, type RoutineDefinition, taskId } from '@byok-sdk/host';
import { hash } from '@byok-sdk/kernel';
import { template } from '@byok-sdk/example-host-execution-core/test-support';
import {
  type CollaborationState,
  type InboundMessage,
  routineCalendar,
} from '@byok-sdk/bot-collaboration';
import type { Command } from '@byok-sdk/bot-collaboration/host-kit';
import { DEVICE_SWITCHING } from '@byok-sdk/bot-collaboration/rules';
import { seedCollaboration, SYNC_OPTIONS, VECTOR_NOW } from '@byok-sdk/bot-collaboration/testing';
import { storedKey } from './layout';
import { openStore, POSTGRES_URL } from './postgres.test-support';
import { HostedRoutineScheduler } from './scheduler';
import { HostedOutboxSender } from './sender';
import { TEST_HOST } from './memory-subject.test-support';
import { HostedCollaborationStore, homeRowKey, type InboundIdentity } from './store';
import { inSchema, lockScope } from './transaction';
import { freezeIntent, HostedSubmitter } from './intents';
import type { TaskEvidence } from './reconcile';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';

// #957: the owner switch of a device (§4.1) on H: freeze, drain, commit or abort, each on the expected mode revision.
let opened: Awaited<ReturnType<typeof openStore>> | undefined, hosted: HostedCollaborationStore | undefined;
/** A store over the test schema with one Host intent handler, `job`. */
const open = () => new HostedCollaborationStore(opened!.pool, opened!.store.schema, { host: TEST_HOST, hostIntents: { job: () => {} } });
const store = (): HostedCollaborationStore => hosted!;
const table = (name: string) => `"${store().schema}".${name}`;
const SYNC = { ...SYNC_OPTIONS, history: undefined };
const IDENTITY: InboundIdentity = { owner: 'owner', self: {} };
const clock = () => VECTOR_NOW;
const refused = (reason: string) => expect.objectContaining({ name: 'DeviceSwitchRefusedError', code: 'switch_refused', reason });
const switching = (target: 'L' | 'H', revision: number) =>
  expect.objectContaining({ name: 'DeviceSwitchingError', code: DEVICE_SWITCHING, deviceId: 'device', target, revision });
const modeRefusal = expect.objectContaining({ name: 'DeviceBindingError', code: 'device_not_bound', reason: 'mode' });
const binding = async (scope: string) => (await opened!.pool.query<{ mode: string; mode_revision: string; switching: string | null }>(
  `SELECT mode, mode_revision::text, switching FROM ${table('device_binding')} WHERE scope = $1 AND device = $2`,
  [storedKey(scope), storedKey('device')])).rows[0];
const intents = async (scope: string) => (await opened!.pool.query<{ key: string; tries: number; cancel_reason: string | null; conclusion: string | null }>(
  `SELECT key, tries, cancel_reason, conclusion FROM ${table('intent')} WHERE scope = $1 ORDER BY ordinal`, [storedKey(scope)])).rows
  .map(row => ({ ...row, key: JSON.parse(row.key) as string }));
const dueAt = async (scope: string) => (await opened!.pool.query<{ due_at: string | null }>(`SELECT due_at::text FROM ${table('scope')} WHERE scope = $1`,
  [storedKey(scope)])).rows[0]!.due_at;
const queued = (state: CollaborationState, id: string) => {
  const thread = state.threads[mainThreadId('main')]!;
  state.turns[id] = { id, root: id, botId: 'main', threadId: thread.id, ordinal: ++thread.lastTurnOrdinal, source: 'user', request: id, status: 'queued', authority: 'owner' };
};
/** The seeded Main Bot runs on `device`, bound to H. `turns` are its queued Turns. */
async function bound(...turns: string[]): Promise<string> {
  const scope = `tenant:${randomUUID()}`;
  await store().seed(scope, state => {
    seedCollaboration(state);
    Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
    for (const id of turns) queued(state, id);
  });
  await store().bindDevice(scope, 'device');
  return scope;
}
/** An SDK tenant in memory, with a hook that runs when the submit reads the offer back. */
function fakePort() {
  const submitted: string[] = [], hooks: { offer?: () => Promise<void> } = {};
  const port: FrozenSubmitPort = {
    submit: async input => { submitted.push(input.taskId); return undefined as never; },
    offer: async () => { await hooks.offer?.(); return undefined as never; },
  };
  return { port, submitted, hooks };
}
/**
 * The steps of a switch away from H before its commit (#975): flushes the projections, exports the scope with `device`
 * frozen at `revision`, and returns the receipt that the new owner gives for it, the export's digest.
 */
async function receipt(scope: string, revision: number): Promise<string> {
  await new HostedOutboxSender(opened!.pool, store(), { projections: { deliver: async () => {} }, now: () => VECTOR_NOW + 86_400_000 }).run();
  return (await store().exportScope(scope, [{ deviceId: 'device', expectedRevision: revision }], clock)).manifest.digest;
}
const exportedRefusal = expect.objectContaining({ name: 'SwitchExportedError', code: 'switch_exported' });
const submitter = (port: FrozenSubmitPort) =>
  new HostedSubmitter(opened!.pool, store().schema, { port: () => port, now: clock, leaseMs: 1000, backoffMs: 500 });

describe.skipIf(POSTGRES_URL === undefined)('H owner switch on real Postgres (#957)', () => {
  // One schema for each test, because the submit and sender scans cover the whole schema.
  beforeEach(async () => { opened = await openStore(); hosted = open(); });
  afterEach(async () => { await opened?.close(); });

  it('steps through freeze, commit and abort on the expected revision, and refuses every other step with nothing written', async () => {
    const scope = await bound();
    await expect(store().beginSwitch(scope, 'device', 'L', 0)).rejects.toEqual(refused('stale_revision'));
    // A device with no row is in the default mode L, so it has no switch to L.
    await expect(store().beginSwitch(scope, 'other', 'L', 0)).rejects.toEqual(refused('same_mode'));
    await expect(store().commitSwitch(scope, 'device', 1, 'none')).rejects.toEqual(refused('not_switching'));
    expect(await binding(scope)).toEqual({ mode: 'H', mode_revision: '1', switching: null });
    expect(await store().beginSwitch(scope, 'device', 'L', 1)).toEqual({ mode: 'H', revision: 2, switching: 'L', revoked: false });
    const frozen = await store().dump(scope);
    await expect(store().beginSwitch(scope, 'device', 'L', 2)).rejects.toEqual(refused('switching'));
    await expect(store().commitSwitch(scope, 'device', 1, 'none')).rejects.toEqual(refused('stale_revision'));
    await expect(store().abortSwitch(scope, 'device', 3)).rejects.toEqual(refused('stale_revision'));
    expect(await store().dump(scope)).toBe(frozen);
    expect(await store().commitSwitch(scope, 'device', 2, await receipt(scope, 2))).toEqual({ mode: 'L', revision: 3, revoked: false });
    // The device is L's now, never bound again, and it has no switch to L. A domain comes back to H by an import into a new
    // scope (#975).
    await expect(store().bindDevice(scope, 'device')).rejects.toEqual(modeRefusal);
    await expect(store().beginSwitch(scope, 'device', 'L', 3)).rejects.toEqual(refused('same_mode'));
  });

  it('ends an open switch with a revoke, so the device is never left frozen', async () => {
    const scope = await bound();
    await store().beginSwitch(scope, 'device', 'L', 1);
    await store().revokeDevice(scope, 'device', 5);
    expect(await binding(scope)).toEqual({ mode: 'H', mode_revision: '3', switching: null });
    await expect(store().commitSwitch(scope, 'device', 3, 'none')).rejects.toEqual(refused('revoked'));
    await expect(store().drainDevice(scope, 'device', 3, {}, clock)).rejects.toEqual(refused('revoked'));
  });

  it('refuses every write that creates execution on the frozen device with the typed refusal, and writes nothing', async () => {
    const scope = await bound();
    await store().beginSwitch(scope, 'device', 'L', 1);
    const frozen = await store().dump(scope);
    const input = { kind: 'input' as const, threadId: mainThreadId('main'), key: 'k', request: 'Work', sender: 'owner' as const };
    await expect(store().commit(scope, { scope, commandId: randomUUID(), command: input }, clock, { requireBinding: true }))
      .rejects.toEqual(switching('L', 2));
    const owner: InboundMessage = { channel: 'fake', platformMessageId: 'in1', conversation: { kind: 'direct', id: 'main' },
      sender: { id: 'owner', kind: 'human' }, text: 'Do it' };
    await expect(store().receive(scope, owner, IDENTITY, clock)).rejects.toEqual(switching('L', 2));
    await expect(store().enqueueHostIntent(scope, { key: 'h1', source: 'user', execution: template('device'), waitUntil: VECTOR_NOW + 60_000 },
      'job', clock)).rejects.toEqual(switching('L', 2));
    // A restarted Host reads the freeze from the row: a new store refuses the same input.
    await expect(open().commit(scope, { scope, commandId: randomUUID(), command: input }, clock, { requireBinding: true }))
      .rejects.toEqual(switching('L', 2));
    expect(await store().dump(scope)).toBe(frozen);
    // After the commit to L, the same input is refused for good with the mode reason.
    await store().commitSwitch(scope, 'device', 2, await receipt(scope, 2));
    await expect(store().receive(scope, owner, IDENTITY, clock)).rejects.toEqual(modeRefusal);
  });

  it('refuses each command that K8 commandBots says reaches the frozen device, as L admits, and replays one accepted before', async () => {
    const scope = `tenant:${randomUUID()}`;
    await store().seed(scope, state => {
      seedCollaboration(state);
      Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
      state.questions.q2 = { id: 'q2', turnId: 't1', value: { question: 'Again?', answerKind: 'text' } };
      withMainThread(state, 'helper'); state.team.bots.helper = { ...state.team.bots.main!, id: 'helper', name: 'Helper', mainBot: false, execution: template('other', 'helper') };
    });
    await store().bindDevice(scope, 'device');
    await store().bindDevice(scope, 'other');
    const commit = (commandId: string, command: Command, requireBinding = true) =>
      store().commit(scope, { scope, commandId, command }, clock, { requireBinding });
    const answered = await commit('a2', { kind: 'answer', questionId: 'q2', answer: 'Yes' });
    await store().beginSwitch(scope, 'device', 'L', 1);
    const frozen = await store().dump(scope);
    // The check runs after the replay lookup, so the answer accepted before the freeze returns its first result.
    expect(await commit('a2', { kind: 'answer', questionId: 'q2', answer: 'Yes' })).toEqual(answered);
    for (const work of [
      () => commit(randomUUID(), { kind: 'answer', questionId: 'q1', answer: 'Yes' }),
      () => commit(randomUUID(), { kind: 'answer', questionId: 'q1', answer: 'Yes' }, false),
      // A decision adds its action_result Turn and its connector call in the sync, not in the commit.
      () => commit(randomUUID(), { kind: 'decide', cardId: 'c1', decision: 'confirmed' }),
    ]) await expect(work()).rejects.toEqual(switching('L', 2));
    expect(await store().dump(scope)).toBe(frozen);
  });

  it('holds a Turn that reaches the sync during the freeze, and freezes it after an abort', async () => {
    const scope = await bound('q1');
    await store().beginSwitch(scope, 'device', 'L', 1);
    await store().sync(scope, SYNC);
    const state = await store().read(scope);
    expect([state.turns.q1!.held, state.audit]).toEqual([DEVICE_SWITCHING, [`Turn held ${DEVICE_SWITCHING} switching: q1`]]);
    expect(await intents(scope)).toEqual([]);
    expect(await dueAt(scope)).toBeNull();
    await store().abortSwitch(scope, 'device', 2);
    expect(await dueAt(scope)).toBe('0');
    await store().sync(scope, SYNC);
    expect((await store().read(scope)).turns.q1).not.toHaveProperty('held');
    expect((await intents(scope)).map(row => row.key)).toEqual(['q1']);
  });

  it('does not submit an intent claimed before the freeze: the read right before the SDK call refuses it', async () => {
    const scope = await bound('q1');
    await store().sync(scope, SYNC);
    const sdk = fakePort();
    sdk.hooks.offer = async () => { sdk.hooks.offer = undefined; await store().beginSwitch(scope, 'device', 'L', 1); };
    expect(await submitter(sdk.port).run()).toEqual({ tried: 1, failed: [] });
    expect(sdk.submitted).toEqual([]);
    expect((await opened!.pool.query(`SELECT last_error FROM ${table('intent')} WHERE scope = $1`, [storedKey(scope)])).rows)
      .toEqual([{ last_error: 'Device device is switching to L' }]);
    // The next pass does not claim it either.
    const pass = await submitter(sdk.port).run();
    expect([pass.tried, sdk.submitted]).toEqual([0, []]);
  });

  it('commits only after the drain: cancels what never ran, and waits for the conclusion of a tried intent', async () => {
    const scope = await bound('q1', 'q2', 'q3');
    await store().sync(scope, SYNC);
    // q1 is tried (a submit that ran); q2 and q3 are frozen and never tried.
    await opened!.pool.query(`UPDATE ${table('intent')} SET tries = 1, submission = 'delivered' WHERE scope = $1 AND key = $2`,
      [storedKey(scope), storedKey('q1')]);
    await store().beginSwitch(scope, 'device', 'L', 1);
    const before = await store().drainDevice(scope, 'device', 2, {}, clock);
    expect(before).toEqual({ open: { intents: ['q1', 'q2', 'q3'], turns: ['q1', 'q2', 'q3'], batches: [], homes: [] }, failed: [] });
    await expect(store().commitSwitch(scope, 'device', 2, 'none')).rejects.toEqual(refused('open_work'));
    const drained = await store().drainDevice(scope, 'device', 2, { cancel: true }, clock);
    expect(drained.failed).toEqual([]);
    // The tried intent keeps its cancel reason and stays open until the reconciliation concludes it.
    expect(drained.open.intents).toEqual(['q1']);
    expect(await intents(scope)).toEqual([
      { key: 'q1', tries: 1, cancel_reason: 'cancelled', conclusion: null },
      { key: 'q2', tries: 0, cancel_reason: 'cancelled', conclusion: 'cancelled' },
      { key: 'q3', tries: 0, cancel_reason: 'cancelled', conclusion: 'cancelled' }]);
    // A second drain cancels again and changes no intent row: the cancel of a cancelled intent is a no-op.
    const rows = await intents(scope);
    expect((await store().drainDevice(scope, 'device', 2, { cancel: true }, clock)).failed).toEqual([]);
    expect(await intents(scope)).toEqual(rows);
    await expect(store().commitSwitch(scope, 'device', 2, 'none')).rejects.toEqual(refused('open_work'));
    // The reconciliation's conclusion of q1, as it writes it from the SDK evidence.
    await opened!.pool.query(`UPDATE ${table('intent')} SET conclusion = 'cancelled' WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey('q1')]);
    await store().sync(scope, SYNC);
    expect((await store().drainDevice(scope, 'device', 2, {}, clock)).open).toEqual({ intents: [], turns: [], batches: [], homes: [] });
    expect(await store().commitSwitch(scope, 'device', 2, await receipt(scope, 2))).toEqual({ mode: 'L', revision: 3, revoked: false });
  });

  it('cancels a Host intent with no Turn in the drain, and then commits', async () => {
    const scope = await bound();
    await store().enqueueHostIntent(scope, { key: 'h1', source: 'user', execution: template('device'), waitUntil: VECTOR_NOW + 60_000 }, 'job', clock);
    await store().beginSwitch(scope, 'device', 'L', 1);
    expect((await store().drainDevice(scope, 'device', 2, {}, clock)).open).toEqual({ intents: ['h1'], turns: [], batches: [], homes: [] });
    expect(await store().drainDevice(scope, 'device', 2, { cancel: true }, clock))
      .toEqual({ open: { intents: [], turns: [], batches: [], homes: [] }, failed: [] });
    expect(await intents(scope)).toEqual([{ key: 'h1', tries: 0, cancel_reason: 'cancelled', conclusion: 'cancelled' }]);
    expect(await store().commitSwitch(scope, 'device', 2, await receipt(scope, 2))).toEqual({ mode: 'L', revision: 3, revoked: false });
  });

  it('does not fire a Bot routine of the frozen device: nothing is written, and the slot fires after an abort', async () => {
    const scope = `tenant:${randomUUID()}`, now = Date.UTC(2026, 0, 1), schedule = { minute: 0, hour: 9, tz: 'UTC' };
    await store().seed(scope, state => seedCollaboration(state));
    await store().bindDevice(scope, 'device');
    // The seed's processing owner Turn `t1` creates one Bot routine through its outcome.
    await inSchema(opened!.pool, store().schema, async client => {
      await lockScope(client, storedKey(scope));
      await freezeIntent(client, scope, { key: 't1', source: 'user', execution: template('device'), waitUntil: now + 60_000 });
    });
    const document: Json = { create_routine: [{ localId: 'new_routine_1', schedule, prompt: 'Daily report' }] };
    const evidence = { terminal: { envelope: { task_id: taskId('t1', 0), type: 'task.complete', payload: { document } } } as unknown as DeviceTerminal,
      attempt: { taskId: taskId('t1', 0) } as unknown as TaskAttempt } satisfies TaskEvidence;
    expect(await store().finish(scope, 't1', evidence, () => now)).toBe('succeeded');
    const id = hash([taskId('t1', 0), 'create_routine', 0]);
    const first = routineCalendar({ rule: schedule, timeZone: 'UTC' } as unknown as RoutineDefinition, now - 1)!;
    await store().beginSwitch(scope, 'device', 'L', 1);
    const frozen = await store().dump(scope);
    await expect(store().fire(scope, id, first)).rejects.toEqual(switching('L', 2));
    // The routine scheduler counts that fire as fenced, as for a device with no binding.
    const pass = await new HostedRoutineScheduler(opened!.pool, store(), { now: () => first }).run();
    expect([pass.fired, pass.failed, pass.fenced.map(row => row.error)]).toEqual([0, [], [switching('L', 2)]]);
    expect(await store().dump(scope)).toBe(frozen);
    expect((await opened!.pool.query(`SELECT 1 FROM ${table('occurrence')} WHERE scope = $1`, [storedKey(scope)])).rows).toEqual([]);
    await store().abortSwitch(scope, 'device', 2);
    expect(await store().fire(scope, id, first)).toBe('fired');
  });

  /** Adds a pending Agent home operation of the Main Bot and its due home row, as a commit's home index writes it. */
  async function pendingHome(scope: string): Promise<number> {
    let sequence = 0;
    await store().seed(scope, state => {
      sequence = ++state.sequence;
      state.team.homeOperations.push({ sequence, botId: 'main', status: 'pending', retries: [], request: { deviceId: 'device',
        payload: { requestId: `r-${sequence}`, agentRef: { agentId: 'main', profileRevision: '1' }, projectionHash: 'sha256:1',
          projection: { schemaVersion: 'bot-profile.v1', name: 'Main', role: 'Team owner', persona: '', model: 'default' } } } as never });
    });
    await opened!.pool.query(`INSERT INTO ${table('outbox')} (scope, key, ordinal, kind, next_at) SELECT $1, $2, coalesce(max(ordinal) + 1, 0), 'home', 0
      FROM ${table('outbox')} WHERE scope = $1`, [storedKey(scope), homeRowKey(sequence)]);
    return sequence;
  }
  /**
   * A sender at `now` whose home port answers every read with `status` (no readback when absent), and records each read and
   * each enqueue.
   */
  const homeSender = (calls: { reads: string[]; enqueued?: string[] }, now = VECTOR_NOW, status?: 'applied') =>
    new HostedOutboxSender(opened!.pool, store(), { projections: { deliver: async () => {} }, now: () => now, leaseMs: 20_000, sendTimeoutMs: 10_000,
      backoffMs: 5_000, homes: () => ({
        read: async request => {
          calls.reads.push(request.payload.requestId);
          return status && { deviceId: request.deviceId, agentRef: request.payload.agentRef, requestId: request.payload.requestId,
            projectionHash: request.payload.projectionHash, status };
        },
        enqueue: async request => { calls.enqueued?.push(request.payload.requestId); } }) });
  const backedOff = async (scope: string, sequence: number, now = VECTOR_NOW) => expect((await opened!.pool.query(`SELECT next_at::text, settled_at
    FROM ${table('outbox')} WHERE scope = $1 AND key = $2`, [storedKey(scope), homeRowKey(sequence)])).rows).toEqual([{ next_at: String(now + 5_000), settled_at: null }]);
  const operation = async (scope: string, sequence: number) => (await store().read(scope)).team.homeOperations.find(op => op.sequence === sequence)!;

  it('reads back a home write sent before the freeze with no new enqueue, and the commit waits for its terminal readback', async () => {
    const scope = await bound(), calls = { reads: [] as string[], enqueued: [] as string[] };
    const first = await pendingHome(scope);
    // No readback yet: the flush marks the write sent and enqueues it.
    await homeSender(calls).run();
    expect(calls).toEqual({ reads: [`r-${first}`], enqueued: [`r-${first}`] });
    expect(await operation(scope, first)).toMatchObject({ status: 'pending', sent: true, retries: [] });
    await store().beginSwitch(scope, 'device', 'L', 1);
    expect((await store().drainDevice(scope, 'device', 2, {}, clock)).open.homes).toEqual([first]);
    await expect(store().commitSwitch(scope, 'device', 2, 'none')).rejects.toEqual(refused('open_work'));
    // Past its retry time, the frozen device's write is read back, and no retry is enqueued.
    await homeSender(calls, VECTOR_NOW + 2_000).run();
    expect(calls).toEqual({ reads: [`r-${first}`, `r-${first}`], enqueued: [`r-${first}`] });
    expect((await operation(scope, first)).retries).toEqual([]);
    // After the claim's lease, the terminal readback settles it, and the commit goes through.
    await homeSender(calls, VECTOR_NOW + 30_000, 'applied').run();
    expect((await operation(scope, first)).status).toBe('applied');
    expect((await store().drainDevice(scope, 'device', 2, {}, clock)).open.homes).toEqual([]);
    await store().commitSwitch(scope, 'device', 2, await receipt(scope, 2));
    // After the commit to L, home writes are L's: the exported scope takes no new one (#975).
    await expect(pendingHome(scope)).rejects.toEqual(exportedRefusal);
  });

  it('sends no home write that a frozen device never got, and leaves it out of the drain', async () => {
    const scope = await bound(), calls = { reads: [] as string[], enqueued: [] as string[] };
    await store().beginSwitch(scope, 'device', 'L', 1);
    // A team change during the freeze projects a new write for a Bot on the device.
    const sequence = await pendingHome(scope);
    await homeSender(calls).run();
    expect(calls).toEqual({ reads: [], enqueued: [] });
    await backedOff(scope, sequence);
    expect(await operation(scope, sequence)).not.toHaveProperty('sent');
    expect((await store().drainDevice(scope, 'device', 2, {}, clock)).open.homes).toEqual([]);
    // It moves with the state, so it does not hold the commit.
    expect(await store().commitSwitch(scope, 'device', 2, await receipt(scope, 2))).toEqual({ mode: 'L', revision: 3, revoked: false });
  });

  it('stops a drain that an abort overtook: no cancel after the abort, and the drain refuses', async () => {
    const scope = await bound('q1');
    await store().beginSwitch(scope, 'device', 'L', 1);
    // The abort lands after the drain read its work and before its first cancel.
    const read = store().read.bind(store());
    vi.spyOn(store(), 'read').mockImplementationOnce(async target => { await store().abortSwitch(scope, 'device', 2); return read(target); });
    await expect(store().drainDevice(scope, 'device', 2, { cancel: true }, clock)).rejects.toEqual(refused('not_switching'));
    expect((await store().read(scope)).turns.q1).toMatchObject({ status: 'queued' });
    expect((await store().read(scope)).turns.q1).not.toHaveProperty('conclusion');
  });

  it('stops a drain that an abort overtook before it cancels a Host intent with no Turn', async () => {
    const scope = await bound();
    await store().enqueueHostIntent(scope, { key: 'h1', source: 'user', execution: template('device'), waitUntil: VECTOR_NOW + 60_000 }, 'job', clock);
    await store().beginSwitch(scope, 'device', 'L', 1);
    const read = store().read.bind(store());
    vi.spyOn(store(), 'read').mockImplementationOnce(async target => { await store().abortSwitch(scope, 'device', 2); return read(target); });
    await expect(store().drainDevice(scope, 'device', 2, { cancel: true }, clock)).rejects.toEqual(refused('not_switching'));
    expect(await intents(scope)).toEqual([{ key: 'h1', tries: 0, cancel_reason: null, conclusion: null }]);
  });
});
