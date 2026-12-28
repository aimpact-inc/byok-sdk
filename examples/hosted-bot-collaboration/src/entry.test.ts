import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { hash } from '@byok-sdk/kernel';
import type { CollaborationState } from '@byok-sdk/bot-collaboration';
import type { TurnCancelResult } from '@byok-sdk/bot-collaboration/host-kit';
import { seedCollaboration, SYNC_OPTIONS, VECTOR_NOW } from '@byok-sdk/bot-collaboration/testing';
import { DeviceBindingError } from './binding';
import { EntryRefusedError, HostedCommandEntry, UnauthenticatedError, type EntryCaller } from './entry';
import { storedKey } from './layout';
import { TEST_HOST } from './memory-subject.test-support';
import { openStore, POSTGRES_URL } from './postgres.test-support';
import { HostedCollaborationStore } from './store';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';

// #793 S10: the authenticated product command entry, L's owner API for requests.
let opened: Awaited<ReturnType<typeof openStore>> | undefined;
const store = () => opened!.store;
const OWNER = { id: 'owner', kind: 'human' } as const;
/** The seed of a scope: the vector team, card `c1` that stays pending. */
const seed = (state: CollaborationState) => {
  seedCollaboration(state);
  state.cards.c1!.expiresAt = Number.MAX_SAFE_INTEGER;
};

/**
 * A new scope, its Main Bot's device bound unless `bound` is false, and an entry whose credential is the caller itself. With
 * `coalesce`, the entry's store coalesces owner inputs in a 10 s window.
 */
async function scoped(bound = true, coalesce = false) {
  const scope = `tenant:${randomUUID()}`, synced: string[] = [];
  const target = coalesce ? new HostedCollaborationStore(opened!.pool, store().schema, { host: TEST_HOST, coalesce: { windowMs: 10_000, maxItems: 8, maxBytes: 8192 } }) : store();
  await store().seed(scope, seed);
  if (bound) await store().bindDevice(scope, 'device');
  const entry = new HostedCommandEntry<EntryCaller | undefined | 'throw'>(target, {
    authenticate: async credential => { if (credential === 'throw') throw new Error('session store down'); return credential; },
    owner: async () => 'owner',
    sync: async (at, now) => { synced.push(at); return target.sync(at, { ...SYNC_OPTIONS, now, history: undefined }); },
    now: () => VECTOR_NOW,
  });
  const as = (principal: EntryCaller['principal'] = OWNER): EntryCaller => ({ scope, principal });
  const commandKeys = async () => (await opened!.pool.query<{ key: string }>(`SELECT key FROM "${store().schema}".command WHERE scope = $1 ORDER BY key`,
    [storedKey(scope)])).rows.map(row => JSON.parse(row.key) as string);
  return { scope, entry, as, synced, commandKeys };
}

describe.skipIf(POSTGRES_URL === undefined)('H authenticated command entry on real Postgres (#793 S10)', () => {
  beforeAll(async () => { opened = await openStore(); });
  afterAll(async () => { await opened?.close(); });

  it('commits owner input under L\'s command id, syncs the scope, and replays a retry with nothing written', async () => {
    const { scope, entry, as, synced, commandKeys } = await scoped();
    const id = await entry.input(as(), mainThreadId('main'), 'k1', 'Hello');
    expect(id).toBe(hash(['user', mainThreadId('main'), 'k1']));
    expect(await commandKeys()).toEqual([hash(['input', mainThreadId('main'), 'k1'])]);
    expect(synced).toEqual([scope]);
    // The sync froze the Turn's intent.
    const intent = await opened!.pool.query(`SELECT 1 FROM "${store().schema}".intent WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(id)]);
    expect(intent.rows).toHaveLength(1);
    const before = await store().dump(scope);
    expect(await entry.input(as(), mainThreadId('main'), 'k1', 'Hello')).toBe(id);
    expect(await store().dump(scope)).toBe(before);
  });

  it.each([['no session', undefined], ['a session check that throws', 'throw'], ['an empty scope', { scope: '', principal: OWNER }]] as const)(
    'refuses %s with UnauthenticatedError, and writes and syncs nothing', async (_name, credential) => {
      const { scope, entry, synced } = await scoped(), before = await store().dump(scope);
      await expect(entry.input(credential as never, mainThreadId('main'), 'k1', 'Hello')).rejects.toBeInstanceOf(UnauthenticatedError);
      expect(await store().dump(scope)).toBe(before);
      expect(synced).toEqual([]);
    });

  it('refuses a bot principal and a non-owner human on an owner command after their audit lines, and adds no Turn', async () => {
    const { scope, entry, as, synced } = await scoped();
    await expect(entry.input(as({ id: 'own-bot', kind: 'bot' }), mainThreadId('main'), 'k1', 'Hello')).rejects.toMatchObject({ code: 'not_owner' });
    await expect(entry.cancelTurn(as({ id: 'mallory', kind: 'human' }), 't1')).rejects.toBeInstanceOf(EntryRefusedError);
    const state = await store().read(scope);
    expect(state.audit).toEqual([`Action refused not_owner: input ${mainThreadId('main')} bot:own-bot`, 'Action refused not_owner: cancelTurn t1 human:mallory']);
    expect(Object.keys(state.turns)).toEqual(['t1']);
    expect(synced).toEqual([]);
  });

  it('lets the owner switch a Bot to auto with a bot-autonomy projection, and refuses a non-owner with an audit line (#1229)', async () => {
    const { scope, entry, as } = await scoped();
    await entry.setBotAutonomy(as(), 'main', 'observe');
    await entry.setBotAutonomy(as(), 'main', 'auto');
    expect((await store().read(scope)).team.bots.main!.autonomy).toBe('auto');
    const keys = (await opened!.pool.query<{ key: string }>(`SELECT key FROM "${store().schema}".outbox WHERE scope = $1`, [storedKey(scope)])).rows.map(r => JSON.parse(r.key) as string);
    expect(keys.filter(key => key.startsWith('bot-autonomy:main:'))).toHaveLength(2);
    const before = await store().dump(scope);
    await expect(entry.setBotAutonomy(as({ id: 'mallory', kind: 'human' }), 'main', 'observe')).rejects.toMatchObject({ code: 'not_owner' });
    const state = await store().read(scope);
    expect(state.audit).toEqual(['Action refused not_owner: setBotAutonomy main human:mallory']);
    expect(state.team.bots.main!.autonomy).toBe('auto');
    expect(before).not.toBe(await store().dump(scope));
  });

  it('refuses an unverified principal after its audit line', async () => {
    const { scope, entry, as } = await scoped();
    await expect(entry.input(as({ id: '', kind: 'human' }), mainThreadId('main'), 'k1', 'Hi')).rejects.toMatchObject({ code: 'unverified_sender',
      message: 'unverified_sender: input needs a verified principal' });
    expect((await store().read(scope)).audit).toEqual([`Action refused unverified_sender: input ${mainThreadId('main')}`]);
  });

  it.each([['unbound', false], ['revoked', true]] as const)(
    'rolls back a commit that adds a Turn for a Bot whose device is %s, and syncs nothing', async (reason, bound) => {
      const { scope, entry, as, synced } = await scoped(bound);
      if (reason === 'revoked') await store().revokeDevice(scope, 'device', VECTOR_NOW);
      const before = await store().dump(scope);
      await expect(entry.input(as(), mainThreadId('main'), 'k1', 'Hello')).rejects.toMatchObject({ name: DeviceBindingError.name, reason });
      expect(await store().dump(scope)).toBe(before);
      expect(synced).toEqual([]);
      // An answer adds a Turn too. A command that adds none commits, and the sync after it holds the seeded Turn `t1` of that
      // Bot (#956) instead of stopping the scope.
      await expect(entry.answer(as(), 'q1', 'Yes')).rejects.toBeInstanceOf(DeviceBindingError);
      await entry.setMainBot(as(), 'main', true);
      expect((await store().read(scope)).turns.t1).toMatchObject({ held: 'device_not_bound' });
      expect((await store().read(scope)).revision).toBe(1);
      expect(synced).toEqual([scope]);
    });

  it('refuses an input that joins an open batch of a Bot whose device was revoked, and writes nothing', async () => {
    const { scope, entry, as } = await scoped(true, true);
    const batch = await entry.input(as(), mainThreadId('main'), 'k1', 'First');
    expect((await store().read(scope)).inputBatches?.[batch]).toMatchObject({ state: 'open', inputIds: [expect.any(String)] });
    await store().revokeDevice(scope, 'device', VECTOR_NOW);
    const before = await store().dump(scope);
    await expect(entry.input(as(), mainThreadId('main'), 'k2', 'Second')).rejects.toMatchObject({ name: DeviceBindingError.name, reason: 'revoked' });
    expect(await store().dump(scope)).toBe(before);
  });

  it('cancels an open batch of a Bot whose device was revoked: the Turn that the cancel seals is concluded, so it needs no device', async () => {
    const { scope, entry, as } = await scoped(true, true);
    const batch = await entry.input(as(), mainThreadId('main'), 'k1', 'First');
    const inputId = (await store().read(scope)).inputBatches![batch]!.inputIds[0]!;
    await store().revokeDevice(scope, 'device', VECTOR_NOW);
    await entry.cancelTurn(as(), inputId);
    const state = await store().read(scope);
    expect(state.inputBatches![batch]).toMatchObject({ state: 'sealed', sealReason: 'cancel' });
    expect(Object.values(state.turns).filter(turn => turn.id !== 't1')).toEqual([expect.objectContaining({ status: 'failed', conclusion: 'cancelled' })]);
  });

  it('answers a repeated Turn cancel: cancelled once, then already_settled with the conclusion and nothing written', async () => {
    const { scope, entry, as, synced } = await scoped();
    const id = await entry.input(as(), mainThreadId('main'), 'k1', 'Hello');
    await expect(entry.cancelTurn(as(), id)).resolves.toEqual({ turnId: id, result: 'cancelled' });
    const before = await store().dump(scope), syncs = synced.length;
    await expect(entry.cancelTurn(as(), id)).resolves.toEqual({ turnId: id, result: 'already_settled', conclusion: 'cancelled' });
    expect(await store().dump(scope)).toBe(before);
    expect(synced).toHaveLength(syncs);
  });

  it('returns the results of L as types, and offers the owner actions', () => {
    type Entry = HostedCommandEntry<unknown>;
    expectTypeOf<Awaited<ReturnType<Entry['cancelTurn']>>>().toEqualTypeOf<TurnCancelResult>();
    expectTypeOf<Pick<Entry, 'setBotAutonomy' | 'cancelTurn'>>().not.toBeNever();
  });

  it('throws another decision for a decided card after the sync, as L', async () => {
    const { scope, entry, as, synced } = await scoped();
    await entry.decide(as(), 'c1', 'rejected');
    expect((await store().read(scope)).cards.c1).toMatchObject({ state: 'rejected' });
    await expect(entry.decide(as(), 'c1', 'confirmed')).rejects.toThrow();
    expect(synced).toEqual([scope, scope]);
    expect((await store().read(scope)).cards.c1).toMatchObject({ state: 'rejected' });
  });

  it('materializes overdue question expiry on a conflicting answer, syncs its Turn and outbox before throwing, and keeps default-option retries idempotent (#3378)', async () => {
    const { scope, entry, as, synced, commandKeys } = await scoped();
    const expiringChoice = {
      question: 'Ship today?',
      answerKind: 'single_choice' as const,
      options: [{ id: 'opt_a', label: 'Ship' }, { id: 'opt_b', label: 'Wait' }],
      recommended: 'opt_a',
      undoable: false,
      expires: { minutes: 5, default: 'opt_b' },
    };
    await store().seed(scope, state => {
      Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
      state.questions.q1 = { id: 'q1', turnId: 't1', value: expiringChoice, expiresAt: VECTOR_NOW };
    });
    const firstTurnId = hash(['answer', 'q1']);

    await expect(entry.answer(as(), 'q1', 'opt_a')).rejects.toThrow('Answer identity conflict');
    expect(synced).toEqual([scope]);
    expect(await commandKeys()).toEqual([]);

    const afterConflict = await store().read(scope);
    expect(afterConflict.questions.q1).toMatchObject({
      answer: 'opt_b',
      answeredBy: 'expiry',
      answeredAt: VECTOR_NOW,
    });
    expect(Object.values(afterConflict.turns).filter(turn => turn.source === 'answer').map(turn => turn.id)).toEqual([firstTurnId]);
    expect(JSON.parse(afterConflict.turns[firstTurnId]!.request)).toMatchObject({
      answer: 'opt_b',
      answeredBy: 'expiry',
    });
    const frozenIntent = await opened!.pool.query(
      `SELECT 1 FROM "${store().schema}".intent WHERE scope = $1 AND key = $2`,
      [storedKey(scope), storedKey(firstTurnId)],
    );
    expect(frozenIntent.rows).toHaveLength(1);
    const projections = await opened!.pool.query<{ body: unknown }>(
      `SELECT body FROM "${store().schema}".outbox WHERE scope = $1 AND key = $2 AND kind = 'projection'`,
      [storedKey(scope), storedKey('question:q1:answered')],
    );
    expect(projections.rows).toEqual([{
      body: expect.objectContaining({ id: 'q1', answer: 'opt_b', answeredBy: 'expiry', answeredAt: VECTOR_NOW }),
    }]);

    await expect(entry.answer(as(), 'q1', 'opt_b')).resolves.toBeUndefined();
    expect(synced).toEqual([scope, scope]);
    expect(await commandKeys()).toEqual([hash(['answer', 'q1'])]);
    const afterSame = await store().read(scope);
    expect(afterSame.questions.q1).toMatchObject({
      answer: 'opt_b',
      answeredBy: 'expiry',
      answeredAt: VECTOR_NOW,
    });
    expect(Object.values(afterSame.turns).filter(turn => turn.source === 'answer').map(turn => turn.id)).toEqual([firstTurnId]);

    // Seed a second overdue question after the first syncs so no prior sync pass has touched q2 before entry.answer.
    await store().seed(scope, state => {
      state.questions.q2 = { id: 'q2', turnId: 't1', value: expiringChoice, expiresAt: VECTOR_NOW };
    });
    const secondTurnId = hash(['answer', 'q2']);
    await expect(entry.answer(as(), 'q2', 'opt_b')).resolves.toBeUndefined();
    const afterDirectDefault = await store().read(scope);
    expect(afterDirectDefault.questions.q2).toMatchObject({
      answer: 'opt_b',
      answeredBy: 'expiry',
      answeredAt: VECTOR_NOW,
    });
    expect(JSON.parse(afterDirectDefault.turns[secondTurnId]!.request)).toMatchObject({
      answer: 'opt_b',
      answeredBy: 'expiry',
    });
    expect(Object.values(afterDirectDefault.turns).filter(turn => turn.source === 'answer').map(turn => turn.id).sort())
      .toEqual([firstTurnId, secondTurnId].sort());
  });

  it('runs keyless owner commands with a new command id at each call', async () => {
    const { scope, entry, as, commandKeys } = await scoped();
    await entry.setMainBot(as(), 'main', true);
    await entry.setMainBot(as(), 'main', true);
    expect(await commandKeys()).toEqual([]);
    expect((await store().read(scope)).revision).toBe(2);
  });
});
