import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DeviceTerminal } from '@byok-sdk/host';
import type { TaskAttempt } from '@byok-sdk/store';
import { type Json, taskId } from '@byok-sdk/host';
import { hash } from '@byok-sdk/kernel';
import type { CollaborationState } from '@byok-sdk/bot-collaboration';
import type { Command } from '@byok-sdk/bot-collaboration/host-kit';
import { collaborationDue, mainThreadId, THREAD_REPORT_DEBOUNCE_MS } from '@byok-sdk/bot-collaboration/rules';
import { seedCollaboration, SYNC_OPTIONS, VECTOR_NOW } from '@byok-sdk/bot-collaboration/testing';
import { HostedDueScheduler, type DueSchedulerOptions } from './due';
import { storedKey } from './layout';
import { TEST_HOST, vectorClock } from './memory-subject.test-support';
import { openStore, POSTGRES_URL, VectorStore } from './postgres.test-support';
import type { TaskEvidence } from './reconcile';

// #793 S4: the scope due time that each store transaction writes, and the pass that syncs the due scopes.
let opened: Awaited<ReturnType<typeof openStore>> | undefined;
const store = () => new VectorStore(opened!.pool, opened!.store.schema, { host: TEST_HOST });
const table = (name: string) => `"${opened!.store.schema}".${name}`;
const query = <T extends object>(text: string, values: unknown[]) => opened!.pool.query<T>(text, values).then(found => found.rows);
/** The seed card `c1` stays pending later than the mailbox report debounce, so its expiry never shadows the debounce. */
const LATER = VECTOR_NOW + 60_000;

const dueAt = async (scope: string) => (await query<{ due_at: string | null }>(`SELECT due_at::text FROM ${table('scope')} WHERE scope = $1`,
  [storedKey(scope)]))[0]!.due_at;
const retryAt = async (scope: string) => (await query<{ retry_at: string | null }>(`SELECT retry_at::text FROM ${table('scope')} WHERE scope = $1`,
  [storedKey(scope)]))[0]!.retry_at;
/** The due time that the K8 rule gives for the stored state, in the column's text form. */
const ruleDue = async (scope: string) => {
  const due = collaborationDue(await store().read(scope));
  return due.length ? String(Math.min(...due)) : null;
};
const evidence = (task: string, type: string, payload: Json = {}): TaskEvidence => ({
  terminal: { envelope: { task_id: task, type, payload } } as unknown as DeviceTerminal,
  attempt: { taskId: task } as unknown as TaskAttempt,
});

/** The seed with `c1` kept pending at `LATER`. `t1` has ended. */
function team(state: CollaborationState): void {
  seedCollaboration(state);
  state.cards.c1!.expiresAt = LATER;
  Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
}

/** A scope whose Main Bot opened an executor thread whose Turn finished, scheduling a debounced thread report. */
async function reported(step: () => Promise<void> = async () => {}) {
  const scope = `tenant:${randomUUID()}`;
  const commit = async (command: Command) => {
    const result = await store().commit(scope, { scope, commandId: randomUUID(), command }, vectorClock);
    if (result.disposition.outcome !== 'accepted') throw new Error(`Refused ${command.kind}: ${JSON.stringify(result.disposition)}`);
    return result.disposition.value;
  };
  const sync = (now = VECTOR_NOW) => store().sync(scope, { ...SYNC_OPTIONS, now, history: undefined });
  await store().seed(scope, team);
  await step();
  await store().bindDevice(scope, 'device');
  const root = await commit({ kind: 'input', threadId: mainThreadId('main'), key: 'r1', request: 'Check it', sender: 'owner' }) as string;
  await step();
  await sync();
  await step();
  const openDoc: Json = { open_thread: [{ localId: 'new_thread_1', title: 'Check', request: 'Check', provider: 'default', reason: 'Run check' }] };
  expect(await store().finish(scope, root, evidence(taskId(root, 0), 'task.complete', { document: openDoc }), vectorClock)).toBe('succeeded');
  await step();
  const threadId = hash(['thread', 'bot', taskId(root, 0), 'new_thread_1']);
  const execTurn = hash(['thread_open', threadId]);
  await sync();
  await step();
  const finishExec = async (now = VECTOR_NOW) => {
    expect(await store().finish(scope, execTurn, evidence(taskId(execTurn, 0), 'task.complete', { document: {}, summary: 'Done' }), () => now)).toBe('succeeded');
    return sync(now);
  };
  return { scope, root, threadId, execTurn, commit, sync, finishExec };
}

/** A seeded scope that is due at `at`: its card `c1` expires then. */
async function stuck(prefix: string, at = VECTOR_NOW): Promise<string> {
  const scope = `tenant:${prefix}-${randomUUID()}`;
  await store().seed(scope, state => { team(state); state.cards.c1!.expiresAt = at; });
  return scope;
}

describe.skipIf(POSTGRES_URL === undefined)('H scope due time and due scheduler (#793 S4)', () => {
  // One schema for each test, because a pass covers the whole schema.
  beforeEach(async () => { opened = await openStore(); });
  afterEach(async () => { await opened?.close(); });

  let clock = VECTOR_NOW;
  beforeEach(() => { clock = VECTOR_NOW; });
  const synced: Array<{ scope: string; now: number }> = [];
  beforeEach(() => { synced.length = 0; });
  const sync: DueSchedulerOptions['sync'] = (scope, now) => {
    synced.push({ scope, now });
    return store().sync(scope, { ...SYNC_OPTIONS, now, history: undefined });
  };
  /** A deployment sync that leaves the scope as it is: it returns the stored due time, as a sync whose step H does not run. */
  const unchanged: DueSchedulerOptions['sync'] = async (scope, now) => {
    synced.push({ scope, now });
    return { dueAt: Number(await dueAt(scope)) };
  };
  const scheduler = (options: Partial<DueSchedulerOptions> = {}) =>
    new HostedDueScheduler(opened!.pool, store(), { now: () => clock, sync, backoffMs: 10_000, ...options });

  describe('the due time', () => {
    it('is the earliest time of the K8 rule after each seed, commit, sync and finish', async () => {
      let checks = 0;
      const h = await reported(async () => {
        const scope = (await query<{ scope: string }>(`SELECT scope FROM ${table('scope')}`, []))[0]!.scope;
        expect(await dueAt(JSON.parse(scope) as string)).toBe(await ruleDue(JSON.parse(scope) as string));
        checks++;
      });
      expect(checks).toBe(5);
      expect(await dueAt(h.scope)).toBe(String(LATER));
      // The sync result is the value that the sync wrote.
      expect(await h.finishExec()).toEqual({ dueAt: VECTOR_NOW + THREAD_REPORT_DEBOUNCE_MS });
      expect(await dueAt(h.scope)).toBe(String(VECTOR_NOW + THREAD_REPORT_DEBOUNCE_MS));
    });

    it('moves with a commit outside any sync: deciding a pending card clears its expiry', async () => {
      const scope = `tenant:${randomUUID()}`;
      await store().seed(scope, team);
      expect(await dueAt(scope)).toBe(String(LATER));
      const result = await store().commit(scope, { scope, commandId: randomUUID(), command: { kind: 'decide', cardId: 'c1', decision: 'rejected' } }, vectorClock);
      expect(result.disposition.outcome).toBe('accepted');
      expect(await dueAt(scope)).toBeNull();
      expect(await dueAt(scope)).toBe(await ruleDue(scope));
    });

    it('stays as it was after a command that throws, which writes nothing', async () => {
      const h = await reported();
      await h.finishExec();
      const before = await store().dump(h.scope);
      await expect(h.commit({ kind: 'cancel_card', cardId: 'absent' })).rejects.toThrow();
      expect(await store().dump(h.scope)).toBe(before);
      expect(await dueAt(h.scope)).toBe(String(VECTOR_NOW + THREAD_REPORT_DEBOUNCE_MS));
    });

    it('does not rewrite the scope row when the time stays the same', async () => {
      const h = await reported();
      await h.finishExec();
      const version = async () => (await query<{ xmin: string }>(`SELECT xmin::text FROM ${table('scope')} WHERE scope = $1`, [storedKey(h.scope)]))[0]!.xmin;
      const before = await version();
      expect(await h.sync()).toEqual({ dueAt: VECTOR_NOW + THREAD_REPORT_DEBOUNCE_MS });
      expect(await version()).toBe(before);
    });

    it('is null when the rule gives no time', async () => {
      const scope = `tenant:${randomUUID()}`;
      await store().seed(scope, state => { team(state); state.cards.c1!.state = 'expired'; });
      expect(await dueAt(scope)).toBeNull();
      await store().seed(scope, state => { state.cards.c1!.state = 'pending'; });
      expect(await dueAt(scope)).toBe(String(LATER));
    });

    it('refuses a negative due time', async () => {
      const scope = await stuck('a');
      await expect(query(`UPDATE ${table('scope')} SET due_at = -1 WHERE scope = $1`, [storedKey(scope)])).rejects.toThrow('check constraint');
    });
  });

  describe('the due scheduler', () => {
    it('syncs a scope once its due time comes, at the clock it reads, and the sync clears the time', async () => {
      const h = await reported();
      await h.finishExec();
      const due = VECTOR_NOW + THREAD_REPORT_DEBOUNCE_MS;
      clock = due - 1;
      expect(await scheduler().run()).toEqual({ synced: 0, stalled: [], failed: [] });
      // The pass reads the clock once to select, then again for each sync.
      const reads = [due, due + 7];
      expect(await scheduler({ now: () => reads.shift()! }).run()).toEqual({ synced: 1, stalled: [], failed: [] });
      expect(synced).toEqual([{ scope: h.scope, now: due + 7 }]);
      const turns = Object.values((await store().read(h.scope)).turns);
      expect(turns.some(turn => turn.source === 'thread_report' && turn.root === h.root)).toBe(true);
      expect(await dueAt(h.scope)).toBe(String(LATER));
      clock = due + 7;
      expect(await scheduler().run()).toEqual({ synced: 0, stalled: [], failed: [] });
    });

    it('reports a scope that its sync leaves due as stalled, and syncs it again only after the backoff', async () => {
      const scope = await stuck('a'), pass = scheduler({ sync: unchanged });
      expect(await pass.run()).toEqual({ synced: 1, stalled: [scope], failed: [] });
      expect(await pass.run()).toEqual({ synced: 0, stalled: [], failed: [] });
      // The backoff is `scope.retry_at` (#794 H1), so a new scheduler instance waits too.
      expect(await retryAt(scope)).toBe(String(VECTOR_NOW + 10_000));
      expect(await scheduler({ sync: unchanged }).run()).toEqual({ synced: 0, stalled: [], failed: [] });
      clock += 10_000 - 1;
      expect(await pass.run()).toEqual({ synced: 0, stalled: [], failed: [] });
      clock += 1;
      expect(await pass.run()).toEqual({ synced: 1, stalled: [scope], failed: [] });
      expect(synced.map(entry => entry.now)).toEqual([VECTOR_NOW, VECTOR_NOW + 10_000]);
    });

    it('reports a sync that throws as failed, does not count it, and tries it again after the backoff', async () => {
      const scope = await stuck('a'), error = new Error('boom');
      let fail = true;
      const pass = scheduler({ sync: async (at, now) => { if (fail) throw error; return unchanged(at, now); } });
      expect(await pass.run()).toEqual({ synced: 0, stalled: [], failed: [{ scope, error }] });
      expect(await pass.run()).toEqual({ synced: 0, stalled: [], failed: [] });
      expect(await scheduler({ sync: unchanged }).run()).toEqual({ synced: 0, stalled: [], failed: [] });
      fail = false;
      clock += 10_000;
      expect(await pass.run()).toEqual({ synced: 1, stalled: [scope], failed: [] });
    });

    it('clears the backoff in the store write that moves the due time, so the new work is due at once (#794 H1)', async () => {
      const scope = await stuck('a');
      expect(await scheduler({ sync: unchanged }).run()).toEqual({ synced: 1, stalled: [scope], failed: [] });
      expect(await retryAt(scope)).toBe(String(VECTOR_NOW + 10_000));
      // The store's own sync expires the card, which moves the due time.
      await store().sync(scope, { ...SYNC_OPTIONS, now: VECTOR_NOW, history: undefined });
      expect(await dueAt(scope)).not.toBe(String(VECTOR_NOW));
      expect(await retryAt(scope)).toBeNull();
    });

    it('keeps the backoff through a store write that leaves the due time (#794 H1)', async () => {
      const scope = await stuck('a');
      expect(await scheduler({ sync: unchanged }).run()).toEqual({ synced: 1, stalled: [scope], failed: [] });
      // A sync before the card expires commits the same due time.
      await store().sync(scope, { ...SYNC_OPTIONS, now: VECTOR_NOW - 1, history: undefined });
      expect(await dueAt(scope)).toBe(String(VECTOR_NOW));
      expect(await retryAt(scope)).toBe(String(VECTOR_NOW + 10_000));
    });

    it('keys a stalled backoff on the due time that the sync left, and a failed one on the due time the pass read (#794 H1)', async () => {
      const twoCards = async (first: number, second: number) => {
        const scope = `tenant:${randomUUID()}`;
        await store().seed(scope, state => {
          team(state);
          state.cards.c1!.expiresAt = first;
          state.cards.c2 = { ...state.cards.c1!, id: 'c2', expiresAt: second };
        });
        return scope;
      };
      // The sync expires `c1` only, so the scope is still due, at `c2`'s time.
      const stalled = await twoCards(VECTOR_NOW - 1, VECTOR_NOW);
      const early: DueSchedulerOptions['sync'] = (scope, now) => store().sync(scope, { ...SYNC_OPTIONS, now: now - 1, history: undefined });
      expect(await scheduler({ sync: early }).run()).toEqual({ synced: 1, stalled: [stalled], failed: [] });
      expect(await dueAt(stalled)).toBe(String(VECTOR_NOW));
      expect(await retryAt(stalled)).toBe(String(VECTOR_NOW + 10_000));
      // A composed sync whose first step committed a new due time, and whose next step threw: no backoff holds for the new time.
      const moved = await twoCards(VECTOR_NOW, VECTOR_NOW + 1), error = new Error('boom');
      const throwing: DueSchedulerOptions['sync'] = async (scope, now) => { await sync(scope, now); throw error; };
      expect(await scheduler({ sync: throwing }).run()).toEqual({ synced: 0, stalled: [], failed: [{ scope: moved, error }] });
      expect(await dueAt(moved)).toBe(String(VECTOR_NOW + 1));
      expect(await retryAt(moved)).toBeNull();
      clock = VECTOR_NOW + 1;
      synced.length = 0;
      expect(await scheduler().run()).toEqual({ synced: 1, stalled: [], failed: [] });
      expect(synced.map(entry => entry.scope)).toEqual([moved]);
    });

    it('syncs at most a batch in due order, and backed-off scopes do not fill the next batch', async () => {
      // `c` is due first.
      const [a, b, c] = [await stuck('a'), await stuck('b'), await stuck('c', VECTOR_NOW - 1)];
      const pass = scheduler({ batch: 2, sync: unchanged });
      expect(await pass.run()).toEqual({ synced: 2, stalled: [c, a], failed: [] });
      expect(await pass.run()).toEqual({ synced: 1, stalled: [b], failed: [] });
      expect(await pass.run()).toEqual({ synced: 0, stalled: [], failed: [] });
    });

    it('seals a due input batch in one scheduled sync, which clears the time (#793 S1)', async () => {
      const policy = { windowMs: 1000, maxItems: 2, maxBytes: 8192 };
      const coalescing = new VectorStore(opened!.pool, opened!.store.schema, { host: TEST_HOST, coalesce: policy });
      const scope = `tenant:${randomUUID()}`;
      await coalescing.seed(scope, state => {
        team(state);
        state.turns.q1 = { id: 'q1', root: 'q1', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'First', status: 'queued', authority: 'owner' };
      });
      await coalescing.bindDevice(scope, 'device');
      await coalescing.sync(scope, { ...SYNC_OPTIONS, history: undefined });
      const result = await coalescing.commit(scope, { scope, commandId: 'k1', command: { kind: 'input', threadId: mainThreadId('main'), key: 'k1', request: 'Say k1', sender: 'owner' } }, vectorClock);
      expect(result.disposition.outcome).toBe('accepted');
      expect(await dueAt(scope)).toBe(String(VECTOR_NOW + 1000));
      clock = VECTOR_NOW + 1000;
      const pass = new HostedDueScheduler(opened!.pool, coalescing, { now: () => clock, backoffMs: 10_000,
        sync: (at, now) => coalescing.sync(at, { ...SYNC_OPTIONS, now, history: undefined }) });
      expect(await pass.run()).toEqual({ synced: 1, stalled: [], failed: [] });
      const batch = Object.values((await coalescing.read(scope)).inputBatches ?? {})[0];
      expect(batch).toMatchObject({ state: 'sealed' });
      expect(await dueAt(scope)).toBe(String(LATER));
      expect(await pass.run()).toEqual({ synced: 0, stalled: [], failed: [] });
    });

    it('expires a due card in one scheduled sync, which clears the time (#793 S5)', async () => {
      const scope = `tenant:${randomUUID()}`;
      await store().seed(scope, state => { team(state); state.cards.c1!.expiresAt = VECTOR_NOW + 10; });
      expect(await dueAt(scope)).toBe(String(VECTOR_NOW + 10));
      clock = VECTOR_NOW + 10;
      expect(await scheduler().run()).toEqual({ synced: 1, stalled: [], failed: [] });
      expect((await store().read(scope)).cards.c1).toMatchObject({ state: 'expired' });
      expect(await dueAt(scope)).toBeNull();
      expect(await scheduler().run()).toEqual({ synced: 0, stalled: [], failed: [] });
    });

    it('skips a scope of an unsupported store version', async () => {
      const scope = await stuck('a');
      await query(`UPDATE ${table('scope')} SET state_version = 99 WHERE scope = $1`, [storedKey(scope)]);
      expect(await scheduler().run()).toEqual({ synced: 0, stalled: [], failed: [] });
    });
  });
});
