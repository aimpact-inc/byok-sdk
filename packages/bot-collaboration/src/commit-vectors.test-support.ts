import type { VectorTestApi } from './vector-test-api.js';
import { hash } from '@byok-sdk/server/execution-core';
import { template } from './k4-fixtures.test-support.js';
import type { CollaborationState } from './model.js';
import { DEFAULT_CONFIRMABLE, outcomeSchema } from './schema.js';
import { confirmableActionDigest, NO_ACCOUNT_TARGET } from './rules/standing-rules.js';
import { CommitConflict, type CommitRequest, type CommitResult } from './rules/commit.js';
import type { Command } from './rules/commands.js';
import { CARD_CANCELLED_BEFORE_START, CONNECTOR_OUTCOME_UNKNOWN, type CardSettle, type CardSettleResult } from './rules/cards.js';
import type { CardStart } from './commit.js';
import { TeamModeError, type TeamSnapshotBot } from './rules/team.js';
import { BOT_TURN_OUTCOME_CONTRACT } from '@byok-sdk/protocol';
import { OFFER_WAIT_MS, syncTurn, type SyncFacts, type SyncOptions, type SyncStep } from './rules/sync.js';
import { addTurn, type Conclusion, type Json } from './rules/turn.js';
import { wouldDoRows } from './rules/autonomy.js';
import type { CoalescePolicy } from './rules/coalesce.js';
import { projectionRequestId, type HomeReadback } from './team.js';
import type { HomeOperation } from './team-model.js';
import { mainThreadId, addMainThread } from './rules/threads.js';

/**
 * #739 D1 commit contract vectors. Each store runs the same cases: the K8 L ledger now, and the H adapter in D2.
 * A subject may be async: the H adapter commits through Postgres. A sync throw and a rejection are the same failure.
 * A subject starts from `seedCollaboration` and decides at time 1000.
 */
export interface CommitSubject {
  readonly scope: string;
  commit(request: CommitRequest<Command>): CommitResult | Promise<CommitResult>;
  /** All stored bytes of the store, for the checks that a refused commit changed nothing. */
  stored(): string | Promise<string>;
  /** A copy of the stored collaboration state. */
  state(): CollaborationState | Promise<CollaborationState>;
}
export const VECTOR_NOW = 1000;
/**
 * One active Main Bot `main`, its processing Turn `t1` with a frozen schema, an open question `q1` and an expired card `c1`.
 * `external`: the team authority owns the Bots, and its team revision 1 holds `main`.
 */
export type SeedTeam = 'local' | 'external';
export function seedCollaboration(state: CollaborationState, team: SeedTeam = 'local'): void {
  state.team.bots.main = { id: 'main', name: 'Main', role: 'Team owner', persona: '', model: 'default', mainBot: true, archived: false,
    revision: '1', readyRevision: '1', execution: template('device', 'main'),
    // ADR-057 §2a: DEFAULT_AUTONOMY is `auto`; seeded explicitly so vector state is self-documenting.
    autonomy: 'auto' }; addMainThread(state, 'main', 0);
  addTurn(state, { id: 't1', root: 't1', botId: 'main', threadId: mainThreadId('main'), source: 'user', request: 'Work', authority: 'owner' }).status = 'processing';
  state.schemas.t1 = outcomeSchema('main', state, state.turns.t1, ['default'], [], undefined, undefined, undefined, ['default']);
  state.questions.q1 = { id: 'q1', turnId: 't1', value: { question: 'Go?', answerKind: 'text' } };
  state.cards.c1 = {
    id: 'c1',
    turnId: 't1',
    action: { action: 'send_message', summary: 'Send', draft: { text: 'hi' } },
    actionDigest: confirmableActionDigest(DEFAULT_CONFIRMABLE[0]!),
    target: NO_ACCOUNT_TARGET,
    state: 'pending',
    expiresAt: 0,
  };
  if (team === 'external') state.team.external = { revision: 1 };
}
const input = (key: string, request = 'Hello'): Extract<Command, { kind: 'input' }> => ({ kind: 'input', threadId: mainThreadId('main'), key, request, sender: 'owner' });

/** Runs `work` so that a sync throw and a rejection both reject. */
const settle = async <T>(work: () => T | Promise<T>): Promise<T> => work();
const teamError = async (work: () => unknown) => {
  try { await work(); } catch (cause) { return cause instanceof TeamModeError ? cause.code : cause; }
  return 'no error';
};
export function commitVectors({ describe, it, expect }: VectorTestApi, name: string, open: (team?: SeedTeam) => CommitSubject | Promise<CommitSubject>): void {
  describe(`commit contract: ${name}`, () => {
    const request = (subject: CommitSubject, commandId: string, command: Command, expectedRevision?: number): CommitRequest<Command> =>
      ({ scope: subject.scope, commandId, command, ...(expectedRevision === undefined ? {} : { expectedRevision }) });
    const conflict = async (subject: CommitSubject, req: CommitRequest<Command>, code: CommitConflict['code'], message?: string) => {
      const before = await subject.stored();
      let error: unknown;
      try { await subject.commit(req); } catch (cause) { error = cause; }
      expect(error).toBeInstanceOf(CommitConflict);
      expect((error as CommitConflict).code).toBe(code);
      if (message) expect((error as CommitConflict).message).toBe(message);
      expect(await subject.stored()).toBe(before);
    };

    it('commits a new command once and returns the same result to a replay', async () => {
      const subject = await open(), first = await subject.commit(request(subject, 'i1', input('k1')));
      expect(first).toEqual({ revision: 1, disposition: { outcome: 'accepted', value: hash(['user', mainThreadId('main'), 'k1']) }, outbox: [] });
      const stored = await subject.stored();
      expect(await subject.commit(request(subject, 'i1', input('k1')))).toEqual(first);
      expect(await subject.stored()).toBe(stored);
    });

    it('replays with the original expected revision after the head moved', async () => {
      const subject = await open(), first = await subject.commit(request(subject, 'i1', input('k1'), 0));
      expect((await subject.commit(request(subject, 'i2', input('k2')))).revision).toBe(2);
      expect(await subject.commit(request(subject, 'i1', input('k1'), 0))).toEqual(first);
    });

    it('refuses the same command id with other content, and keeps the existing error text', async () => {
      const subject = await open();
      await subject.commit(request(subject, 'i1', input('k1')));
      await conflict(subject, request(subject, 'i1', input('k1', 'Other')), 'identity_conflict', 'Input identity conflict');
      await subject.commit(request(subject, 'a1', { kind: 'answer', questionId: 'q1', answer: 'Yes' }));
      await conflict(subject, request(subject, 'a1', { kind: 'answer', questionId: 'q1', answer: 'No' }), 'identity_conflict', 'Answer identity conflict');
    });

    it('decides on the head without an expected revision, and refuses a stale explicit revision', async () => {
      const subject = await open();
      expect((await subject.commit(request(subject, 'i1', input('k1')))).revision).toBe(1);
      await conflict(subject, request(subject, 'i2', input('k2'), 0), 'stale_revision');
      expect((await subject.commit(request(subject, 'i2', input('k2'), 1))).revision).toBe(2);
    });

    it('refuses a commit for another scope', async () => {
      const subject = await open();
      await conflict(subject, { ...request(subject, 'i1', input('k1')), scope: `${subject.scope}:other` }, 'scope_mismatch');
    });

    it('keeps no revision, record or outbox row when the decision throws', async () => {
      const subject = await open(), before = await subject.stored();
      await expect(settle(() => subject.commit(request(subject, 'i1', { ...input('k1'), threadId: mainThreadId('absent') })))).rejects.toThrow('thread_not_found');
      expect(await subject.stored()).toBe(before);
      expect((await subject.commit(request(subject, 'i1', input('k1')))).revision).toBe(1);
    });

    it('commits a refused disposition and replays it', async () => {
      const subject = await open(), decide: Command = { kind: 'decide', cardId: 'c1', decision: 'confirmed' };
      const first = await subject.commit(request(subject, 'd1', decide));
      expect(first).toEqual({ revision: 1, disposition: { outcome: 'refused', reasonCode: 'card_expired', reason: 'Card expired' }, outbox: [] });
      expect(await subject.commit(request(subject, 'd1', decide))).toEqual(first);
      await conflict(subject, request(subject, 'd1', { ...decide, decision: 'rejected' }), 'identity_conflict', 'Card expired');
    });

    it('applies a keyless command at each call, adds 1 each time and keeps no record (#739 6a)', async () => {
      const subject = await open(), command: Command = { kind: 'set_main_bot', botId: 'main', mainBot: true };
      await subject.commit(request(subject, 'i1', input('k1')));
      expect(await subject.commit(request(subject, 'm1', command))).toEqual({ revision: 2, disposition: { outcome: 'accepted' }, outbox: [] });
      expect((await subject.commit(request(subject, 'm1', command))).revision).toBe(3);
      expect(Object.keys((await subject.state()).commands ?? {})).toEqual(['i1']);
    });

    it('protects a keyless retry only with an explicit expected revision', async () => {
      const subject = await open(), command: Command = { kind: 'set_main_bot', botId: 'main', mainBot: false };
      expect((await subject.commit(request(subject, 'm1', command, 0))).revision).toBe(1);
      // No record: the retry is a new commit, and the first commit moved the head.
      await conflict(subject, request(subject, 'm1', command, 0), 'stale_revision');
      expect((await subject.commit(request(subject, 'm1', command, 1))).revision).toBe(2);
    });

    it('keys each record by its own command id, also for `constructor` and `__proto__`', async () => {
      const subject = await open();
      for (const [index, id] of ['constructor', 'toString', '__proto__'].entries()) {
        const first = await subject.commit(request(subject, id, input(`k${index}`)));
        expect(first.revision).toBe(index + 1);
        const stored = await subject.stored();
        expect(await subject.commit(request(subject, id, input(`k${index}`)))).toEqual(first);
        expect(await subject.stored()).toBe(stored);
      }
    });

    const main = { id: 'main', name: 'Main', role: 'Team owner', mainBot: true };
    type Snapshot = Extract<Command, { kind: 'team_snapshot' }>;
    const team = (revision: number, ...bots: Array<Partial<TeamSnapshotBot> & { id: string }>): [string, Snapshot] => [hash(['team', revision]),
      { kind: 'team_snapshot', snapshot: { revision, bots: bots.map(bot => ({ name: bot.id, role: 'Helper', persona: '', model: 'default', mainBot: false, ...bot })) } }];

    it('applies a newer team snapshot: archives a missing Bot, adds a new one and queues a projection for a changed one (#739 Q4c)', async () => {
      const subject = await open('external');
      await subject.commit(request(subject, ...team(2, main, { id: 'b2' })));
      expect(await subject.commit(request(subject, ...team(3, { ...main, persona: 'New' })))).toEqual({ revision: 2, disposition: { outcome: 'accepted' }, outbox: [] });
      const state = (await subject.state());
      expect(state.team.external).toEqual({ revision: 3 });
      expect(state.team.bots.b2).toMatchObject({ archived: true, mainBot: false, revision: '1', readyRevision: null });
      expect(state.team.bots.main).toMatchObject({ archived: false, mainBot: true, persona: 'New', revision: '2', readyRevision: null });
      expect(state.team.homeOperations.map(op => [op.botId, op.request.payload.agentRef.profileRevision])).toEqual([['b2', '1'], ['main', '2']]);
    });

    it('replays a team revision with the same Bots in any order, and refuses other Bots for it', async () => {
      const subject = await open('external'), first = await subject.commit(request(subject, ...team(2, main, { id: 'b2' })));
      const stored = await subject.stored();
      expect(await subject.commit(request(subject, ...team(2, { id: 'b2' }, main)))).toEqual(first);
      expect(await subject.stored()).toBe(stored);
      await conflict(subject, request(subject, ...team(2, main)), 'identity_conflict', 'Team snapshot identity conflict');
    });

    it('refuses a team revision that is not newer with stale_team, after a replay check', async () => {
      const subject = await open('external'), applied = await subject.commit(request(subject, ...team(2, main)));
      await subject.commit(request(subject, ...team(4, main)));
      // A replay comes first: an exact retry of the applied revision 2 gets its first result.
      expect(await subject.commit(request(subject, ...team(2, main)))).toEqual(applied);
      expect(await subject.commit(request(subject, ...team(3, main)))).toEqual({ revision: 3,
        disposition: { outcome: 'refused', reasonCode: 'stale_team', reason: 'stale_team: team revision 3 is not newer than 4' }, outbox: [] });
      // The seed holds revision 1 with no command record.
      expect((await subject.commit(request(subject, ...team(1, main)))).disposition).toMatchObject({ reasonCode: 'stale_team' });
      expect((await subject.state()).team.external).toEqual({ revision: 4 });
    });

    it('changes nothing for an invalid team snapshot, a returning archived Bot or setMainBot in external mode', async () => {
      const subject = await open('external'), before = await subject.stored();
      await expect(settle(() => subject.commit(request(subject, ...team(2, main, main))))).rejects.toThrow('Duplicate team snapshot Bot');
      for (const id of ['__proto__', 'constructor', 'team/helper', 'CON', 'tab\there', 'x'.repeat(300)]) {
        await expect(settle(() => subject.commit(request(subject, ...team(2, main, { id }))))).rejects.toThrow('Invalid team snapshot Bot id');
      }
      await expect(settle(() => subject.commit(request(subject, ...team(2, main, { id: 'b2', persona: 'x'.repeat(70_000) })))))
        .rejects.toThrow('Team snapshot Bot projection is too large');
      // #1319: participation is `suspended` or absent.
      await expect(settle(() => subject.commit(request(subject, ...team(2, main, { id: 'b2', participation: 'active' as never })))))
        .rejects.toThrow(/^Invalid team snapshot Bot$/);
      // #2549: a snapshot cannot force dreaming on.
      await expect(settle(() => subject.commit(request(subject, ...team(2, main, { id: 'b2', dreaming: true as never })))))
        .rejects.toThrow(/^Invalid team snapshot Bot$/);
      expect(await teamError(() => subject.commit(request(subject, 'm1', { kind: 'set_main_bot', botId: 'main', mainBot: false })))).toBe('external_team');
      expect(await subject.stored()).toBe(before);
      await subject.commit(request(subject, ...team(2, main, { id: 'b2' })));
      await subject.commit(request(subject, ...team(3, main)));
      const archived = await subject.stored();
      await expect(settle(() => subject.commit(request(subject, ...team(4, main, { id: 'b2' }))))).rejects.toThrow('An archived Bot cannot return');
      expect(await subject.stored()).toBe(archived);
      // #1357: a profile change to a model with no template is stored. The Bot keeps its template, and the freeze holds its Turns.
      const execution = (await subject.state()).team.bots.main!.execution;
      await subject.commit(request(subject, ...team(4, { ...main, model: 'absent' })));
      expect((await subject.state()).team.bots.main).toMatchObject({ model: 'absent', revision: '2',
        execution: { ...execution, payload: { ...execution.payload, agentRef: { agentId: 'main', profileRevision: '2' } } } });
    });

    it('refuses a team snapshot for a local team', async () => {
      const subject = await open(), before = await subject.stored();
      await expect(settle(() => subject.commit(request(subject, ...team(1, main))))).rejects.toThrow('Team snapshots need the external team mode');
      expect(await subject.stored()).toBe(before);
    });

    it('records an observing Bot\'s create_routine once as a would-do row and creates no routine (#1229)', async () => {
      const subject = await open(), document = { create_routine: [{ localId: 'new_routine_1', schedule: { hour: 9, minute: 0, tz: 'UTC' }, prompt: 'Daily report' }] };
      await subject.commit(request(subject, 'observe', { kind: 'set_autonomy', botId: 'main', autonomy: 'observe' }));
      const first = await subject.commit(request(subject, 'task-1', { kind: 'outcome', turnId: 't1', taskId: 'task-1', document }));
      const replay = await subject.commit(request(subject, 'task-1', { kind: 'outcome', turnId: 't1', taskId: 'task-1', document }));
      const state = await subject.state();
      expect(wouldDoRows(state)).toEqual([expect.objectContaining({ botId: 'main', action: 'create_routine', index: 0 })]);
      // The would-do projection is part of the commit result, so a recorded replay carries it too. L records no callback command.
      expect(first.outbox).toEqual([{ kind: 'projection', id: `would-do:${wouldDoRows(state)[0]!.id}` }]);
      if (replay.revision === first.revision) expect(replay).toEqual(first);
      // Improvement #16: observe gate also records a `reason: 'observe'` rejection with detail (idempotent on replay).
      expect(state.rejected).toEqual([expect.objectContaining({ botId: 'main', action: 'create_routine', reason: 'observe' })]);
    });

    it('returns the outbox rows that the commit wrote', async () => {
      const subject = await open(), question = hash(['task-1', 'ask_user']);
      const result = await subject.commit(request(subject, 'task-1', { kind: 'outcome', turnId: 't1', taskId: 'task-1',
        document: { ask_user: { question: 'Proceed?', answerKind: 'text' } } }));
      expect(result).toEqual({ revision: 1, disposition: { outcome: 'accepted' }, outbox: [{ kind: 'projection', id: `question:${question}` }] });
    });
  });
}

/**
 * #793 D2b: the sync step as a store operation. The store runs `syncTurn` for each stored Turn, in insertion order, in one
 * transaction under the same scope lock as `commit`, with the options below. It writes each returned step: a `freeze` stores
 * its intent input as it is. The projections that the step publishes reach the store's outbox in the same transaction.
 * A projection with the same id and the same body adds nothing; another body for that id throws `Projection identity conflict`.
 * It writes no command record and keeps the revision. A sync is the Host's own work, so a client's expected revision must
 * not go stale because of it. The store reads the facts inside the sync transaction. A Host sync can run other steps in the
 * same transaction before and after the per-Turn steps, as L does; this contract defines only the per-Turn step.
 */
export interface SyncSubject extends CommitSubject {
  /** A test edit of the stored state, outside the contract. */
  change(edit: (state: CollaborationState) => void): void | Promise<void>;
  sync(): void | Promise<void>;
  /** The stored intent input of a Turn. */
  intent(turnId: string): SyncIntentRecord | undefined | Promise<SyncIntentRecord | undefined>;
  /** A test edit: the store settles the intent of a Turn with this conclusion, outside the contract. */
  concludeIntent(turnId: string, conclusion: Conclusion): void | Promise<void>;
  /** The values of the stored outbox rows with this projection id. */
  projection(id: string): Json[] | Promise<Json[]>;
}
export type SyncIntentRecord = Extract<SyncStep<unknown>, { kind: 'freeze' }>['input'];
/** The sync options of the vectors. */
export const SYNC_OPTIONS: SyncOptions<never> = { now: VECTOR_NOW, models: ['default'], providers: ['default'],
  limits: { turnLimit: 12, contextMaxBytes: 32_768, instructionMaxBytes: 65_536 }, historyMode: false, routines: [] };
/**
 * `t1` is concluded and reported. `q1` (a user Turn) and `q2` (a continuation) wait for an offer. Card `c1` stays pending,
 * so a store that runs the card steps in its sync (`cardVectors`) changes nothing these vectors read.
 */
function seedSync(state: CollaborationState): void {
  Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
  state.cards.c1!.expiresAt = Number.MAX_SAFE_INTEGER;
  state.turns.q1 = { id: 'q1', root: 'q1', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'First', status: 'queued', authority: 'owner' };
  state.turns.q2 = { id: 'q2', root: 'q1', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'continuation', request: 'Next', status: 'queued', authority: 'owner' };
}
const NO_FACTS: SyncFacts = { intent: () => undefined, executionStarted: () => false, retired: () => undefined };
export function syncVectors({ describe, it, expect }: VectorTestApi, name: string, open: () => SyncSubject | Promise<SyncSubject>,
  providerSummaries?: SyncOptions<never>['providerSummaries']): void {
  describe(`sync contract: ${name}`, () => {
    const seeded = async () => { const subject = await open(); await subject.change(seedSync); return subject; };

    it('stores the frozen intent input as the rule returns it, with no command record and no revision change', async () => {
      const subject = await seeded(), before = await subject.state();
      const expected = structuredClone(before);
      const step = syncTurn(expected, expected.turns.q1!, NO_FACTS, { ...SYNC_OPTIONS, providerSummaries }, () => {});
      await subject.sync();
      const after = await subject.state();
      expect(step).toMatchObject({ kind: 'freeze' });
      expect(await subject.intent('q1')).toEqual((step as Extract<typeof step, { kind: 'freeze' }>).input);
      expect(await subject.intent('q1')).toMatchObject({ key: 'q1', source: 'user', waitUntil: VECTOR_NOW + OFFER_WAIT_MS,
        execution: { payload: { terminalProjection: { mode: 'result-document', contract: BOT_TURN_OUTCOME_CONTRACT, schema: after.schemas.q1 } } } });
      expect(await subject.intent('q2')).toMatchObject({ key: 'q2', source: 'bot' });
      expect(await subject.intent('t1')).toBeUndefined();
      expect([after.turns.q1!.status, after.turns.q2!.status]).toEqual(['processing', 'processing']);
      expect([after.revision, after.commands]).toEqual([before.revision, before.commands]);
    });

    it('changes no stored byte at a second sync', async () => {
      const subject = await seeded();
      await subject.sync();
      const stored = await subject.stored();
      await subject.sync();
      expect(await subject.stored()).toBe(stored);
    });

    it('keeps the expected revision of a client valid across a sync', async () => {
      const subject = await seeded(), revision = (await subject.state()).revision ?? 0;
      await subject.sync();
      const result = await subject.commit({ scope: subject.scope, commandId: 'i1', command: input('k1'), expectedRevision: revision });
      expect(result.revision).toBe(revision + 1);
    });

    it('writes the report of a concluded intent to the outbox once, at the same revision', async () => {
      const subject = await seeded();
      await subject.sync();
      await subject.concludeIntent('q1', 'succeeded');
      const revision = (await subject.state()).revision;
      expect(await subject.projection('bot-turn:q1')).toEqual([]);
      await subject.sync();
      expect(await subject.projection('bot-turn:q1')).toEqual([expect.objectContaining({ owner: 'main', id: 'q1', status: 'succeeded',
        conclusion: 'succeeded' })]);
      const after = await subject.state();
      expect([after.turns.q1!.status, after.turns.q1!.reported, after.revision]).toEqual(['succeeded', true, revision]);
      const stored = await subject.stored();
      await subject.sync();
      expect(await subject.stored()).toBe(stored);
    });
  });
}

/**
 * #793 H batch seal: input coalescing in the Host sync. `open(policy)` opens a store whose input admission uses `policy`, or
 * no coalescing without one. `sync(now)` is one Host sync at `now`: K8 `sealDueBatches` first, then the Turn steps, then
 * `projectInputBatches` last, as L's sync runs them. A store may run more rounds in one sync.
 */
export interface CoalesceSubject extends Omit<SyncSubject, 'sync'> {
  sync(now: number): void | Promise<void>;
}
/** The policy of the vectors: a 1 s window and two inputs a batch. */
const COALESCE_POLICY: CoalescePolicy = { windowMs: 1000, maxItems: 2, maxBytes: 8192 };
export function coalesceVectors({ describe, it, expect }: VectorTestApi, name: string, open: (policy?: CoalescePolicy) => CoalesceSubject | Promise<CoalesceSubject>): void {
  describe(`coalesce contract: ${name}`, () => {
    const user = (key: string) => hash(['user', mainThreadId('main'), key]);
    /** `t1` is concluded and `q1` holds the Bot: it freezes at the first sync and stays open. */
    const busy = async (policy: CoalescePolicy | undefined) => {
      const subject = await open(policy);
      await subject.change(state => {
        Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
        state.turns.q1 = { id: 'q1', root: 'q1', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'First', status: 'queued', authority: 'owner' };
      });
      await subject.sync(VECTOR_NOW);
      return subject;
    };
    const send = async (subject: CoalesceSubject, key: string) => {
      const result = await subject.commit({ scope: subject.scope, commandId: key, command: input(key, `Say ${key}`) });
      expect(result.disposition.outcome).toBe('accepted');
      return (result.disposition as { value: string }).value;
    };
    const projected = (subject: CoalesceSubject, batch: string, revision: 1 | 2) => subject.projection(`input-batch:${batch}:${revision}`);

    it('answers inputs to a busy Bot with one open batch, and projects its revision 1 at the next sync', async () => {
      const subject = await busy(COALESCE_POLICY), batch = user('k1');
      expect([await send(subject, 'k1'), await send(subject, 'k2')]).toEqual([batch, batch]);
      const state = await subject.state();
      expect(state.turns[batch]).toBeUndefined();
      expect(state.inputBatches?.[batch]).toMatchObject({ state: 'open', inputIds: [batch, user('k2')], openedAt: VECTOR_NOW,
        sealAt: VECTOR_NOW + COALESCE_POLICY.windowMs });
      expect(await projected(subject, batch, 1)).toEqual([]);
      await subject.sync(VECTOR_NOW);
      expect(await projected(subject, batch, 1)).toEqual([expect.objectContaining({ owner: 'main', id: batch, revision: 1, state: 'open',
        inputIds: [batch, user('k2')], sealAt: VECTOR_NOW + COALESCE_POLICY.windowMs })]);
      expect(await projected(subject, batch, 2)).toEqual([]);
    });

    it('seals the batch at the first sync at or after its window ends, and freezes its Turn in that sync', async () => {
      const subject = await busy(COALESCE_POLICY), batch = user('k1');
      await send(subject, 'k1');
      await send(subject, 'k2');
      const request = (await subject.state()).inputBatches![batch]!.request;
      await subject.sync(VECTOR_NOW + COALESCE_POLICY.windowMs - 1);
      expect((await subject.state()).inputBatches![batch]!.state).toBe('open');
      await subject.sync(VECTOR_NOW + COALESCE_POLICY.windowMs);
      const state = await subject.state();
      expect(state.inputBatches![batch]).toMatchObject({ state: 'sealed', sealReason: 'window' });
      expect(state.turns[batch]).toMatchObject({ source: 'user', request, authority: 'owner', inputIds: [batch, user('k2')] });
      expect(await subject.intent(batch)).toMatchObject({ key: batch, source: 'user' });
      expect(await projected(subject, batch, 2)).toEqual([expect.objectContaining({ id: batch, revision: 2, state: 'sealed', sealReason: 'window' })]);
      const stored = await subject.stored();
      await subject.sync(VECTOR_NOW + COALESCE_POLICY.windowMs);
      expect(await subject.stored()).toBe(stored);
    });

    it('seals a full batch at the next input, so a batch sealed before any sync projects only revision 2', async () => {
      const subject = await busy(COALESCE_POLICY), batch = user('k1');
      await send(subject, 'k1');
      await send(subject, 'k2');
      // The third input opens the next batch and seals the full one at its admission.
      expect(await send(subject, 'k3')).toBe(user('k3'));
      expect((await subject.state()).inputBatches![batch]).toMatchObject({ state: 'sealed', sealReason: 'items' });
      await subject.sync(VECTOR_NOW);
      expect(await projected(subject, batch, 1)).toEqual([]);
      expect(await projected(subject, batch, 2)).toEqual([expect.objectContaining({ id: batch, revision: 2, sealReason: 'items' })]);
      expect(await projected(subject, user('k3'), 1)).toEqual([expect.objectContaining({ id: user('k3'), revision: 1, state: 'open' })]);
    });

    it('seals an open batch as idle once its Bot has no open Turn', async () => {
      const subject = await busy(COALESCE_POLICY), batch = user('k1');
      await send(subject, 'k1');
      await subject.concludeIntent('q1', 'succeeded');
      // L's sync seals before the Turn steps, so the seal comes at the sync after the one that concludes q1.
      await subject.sync(VECTOR_NOW);
      await subject.sync(VECTOR_NOW);
      const state = await subject.state();
      expect(state.turns.q1).toMatchObject({ conclusion: 'succeeded' });
      expect(state.inputBatches![batch]).toMatchObject({ state: 'sealed', sealReason: 'idle' });
      expect(await subject.intent(batch)).toMatchObject({ key: batch, source: 'user' });
    });

    it('keeps one Turn for each input without a policy', async () => {
      const subject = await busy(undefined);
      expect(await send(subject, 'k1')).toBe(user('k1'));
      const state = await subject.state();
      expect(state.turns[user('k1')]).toMatchObject({ source: 'user', request: 'Say k1' });
      expect(state.inputBatches).toBeUndefined();
    });
  });
}

/**
 * #793 S5: the card steps of the Host sync. `sync(now)` is one Host sync at `now`, in L's order: K8 `expireCards`, the Turn
 * steps of the sync contract, then K8 `reportCardDecisions`. A store may run more rounds in one sync.
 */
export interface CardSubject extends Omit<SyncSubject, 'sync'> {
  sync(now: number): void | Promise<void>;
}
export function cardVectors({ describe, it, expect }: VectorTestApi, name: string, open: () => CardSubject | Promise<CardSubject>): void {
  describe(`card contract: ${name}`, () => {
    const result = hash(['action_result', 'c1']);
    /** `t1` is concluded and reported, so Bot `main` is idle. Card `c1` of `t1` expires at `expiresAt`. */
    const opened = async (expiresAt: number) => {
      const subject = await open();
      await subject.change(state => {
        Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
        state.cards.c1!.expiresAt = expiresAt;
      });
      return subject;
    };
    const decide = async (subject: CardSubject, decision: 'confirmed' | 'rejected') => {
      const done = await subject.commit({ scope: subject.scope, commandId: `decide-${decision}`, command: { kind: 'decide', cardId: 'c1', decision } });
      expect(done.disposition).toEqual({ outcome: 'accepted' });
    };

    it('expires a pending card before the Turn steps, projects it once, and starts no Turn for it', async () => {
      const subject = await opened(VECTOR_NOW + 10);
      await subject.sync(VECTOR_NOW + 9);
      expect((await subject.state()).cards.c1).toMatchObject({ state: 'pending' });
      expect(await subject.projection('card:c1:expired')).toEqual([]);
      await subject.change(state => {
        state.turns.q1 = { id: 'q1', root: 'q1', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'First', status: 'queued', authority: 'owner' };
      });
      await subject.sync(VECTOR_NOW + 10);
      const state = await subject.state();
      expect(state.cards.c1).toMatchObject({ state: 'expired' });
      expect(await subject.projection('card:c1:expired')).toEqual([expect.objectContaining({ id: 'c1', state: 'expired' })]);
      expect(state.turns[result]).toBeUndefined();
      // The Turn that froze in the same sync sees the expiry in its ContextPack.
      const instruction = String(((await subject.intent('q1'))!.execution as { payload: { instruction: unknown } }).payload.instruction);
      expect(instruction).toContain(`"id":"c1","turnId":"t1",`);
      expect(instruction).toContain(`"state":"expired","expiresAt":${VECTOR_NOW + 10}`);
      const before = await subject.stored();
      await subject.sync(VECTOR_NOW + 10);
      expect(await subject.stored()).toBe(before);
    });

    it('reports a rejected card once, and runs its action_result Turn under the root of the card\'s Turn', async () => {
      const subject = await opened(VECTOR_NOW + 60_000);
      await decide(subject, 'rejected');
      await subject.sync(VECTOR_NOW);
      await subject.sync(VECTOR_NOW);
      const state = await subject.state();
      expect(await subject.projection('card:c1:rejected')).toEqual([expect.objectContaining({ id: 'c1', state: 'rejected' })]);
      expect(state.turns[result]).toMatchObject({ id: result, root: 't1', source: 'action_result', botId: 'main', authority: 'owner',
        request: JSON.stringify({ cardId: 'c1', state: 'rejected' }) });
      expect(await subject.intent(result)).toMatchObject({ key: result });
      const before = await subject.stored();
      await subject.sync(VECTOR_NOW);
      expect(await subject.stored()).toBe(before);
    });

    it('holds a confirmed card without emitting a projection or Turn until settled (Correction #13)', async () => {
      const subject = await opened(VECTOR_NOW + 60_000);
      await decide(subject, 'confirmed');
      await subject.sync(VECTOR_NOW);
      expect(await subject.projection('card:c1:confirmed')).toEqual([]);
      expect((await subject.state()).turns[result]).toBeUndefined();
      // Settled cards create their projection & action_result Turn atomically inside `settleCardRun` / `cancelCardRun` (covered by cardCallVectors).
    });
  });
}

/** The `start` of a Host card connector (ADR-058 D4): it returns once it took the card over, and throws when it did not. */
export type VectorCardStart = (card: CardStart) => void | Promise<void>;
/**
 * ADR-058 D4 card runs. The subject uses the default outcome offer, so `send_message` runs with a 30 s deadline.
 * - `startCards(start, now)` is the Host's card step at `now`, as L's `flushCards` and H's sender run it: for each card that K8
 *   `cardCallDue` selects, one transaction claims its run (`startCardRun`), then `start` runs once outside any transaction. A
 *   start that throws fails the card with its error. It resolves once every start has returned or thrown.
 * - `settleCard(cardId, outcome, now)` is the Host's `settleCard` at `now` (K8 `settleCardRun`).
 * - `cancel(cardId)` commits the owner's `cancel_card` command.
 * None of them runs a sync: the next `sync` ends runs past their deadline, reports the card and adds its `action_result` Turn.
 */
export interface CardCallSubject extends CardSubject {
  startCards(start: VectorCardStart, now: number): Promise<void>;
  settleCard(cardId: string, outcome: CardSettle, now: number): Promise<CardSettleResult>;
}
export function cardCallVectors({ describe, it, expect }: VectorTestApi, name: string, open: () => CardCallSubject | Promise<CardCallSubject>): void {
  describe(`card run contract: ${name}`, () => {
    const result = hash(['action_result', 'c1']);
    const deadlineAt = VECTOR_NOW + 30_000;
    /** `t1` is concluded and reported, card `c1` is pending until a minute after `VECTOR_NOW`, and `decide` decides it. */
    const opened = async () => {
      const subject = await open();
      await subject.change(state => {
        Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
        state.cards.c1!.expiresAt = VECTOR_NOW + 60_000;
      });
      const decide = async (decision: 'confirmed' | 'rejected') => {
        const done = await subject.commit({ scope: subject.scope, commandId: `decide-${decision}`, command: { kind: 'decide', cardId: 'c1', decision } });
        expect(done.disposition).toEqual({ outcome: 'accepted' });
        await subject.sync(VECTOR_NOW);
      };
      const cancel = () => subject.commit({ scope: subject.scope, commandId: 'cancel', command: { kind: 'cancel_card', cardId: 'c1' } });
      const started: CardStart[] = [];
      /** A start that records its card, then throws `error` when it is given. */
      const start = (error?: Error): VectorCardStart => async card => {
        started.push(card);
        if (error) throw error;
      };
      /** Runs the card step and expects that it wrote nothing. */
      const unchanged = async (step: VectorCardStart, now = VECTOR_NOW) => {
        const before = await subject.stored();
        await subject.startCards(step, now);
        expect(await subject.stored()).toBe(before);
      };
      const card = async () => (await subject.state()).cards.c1!;
      const actionResult = async () => (await subject.state()).turns[result];
      return { subject, decide, cancel, started, start, unchanged, card, actionResult };
    };
    const unknown = (end: string) => JSON.stringify({ cardId: 'c1', state: 'confirmed', conclusion: 'failed', error: CONNECTOR_OUTCOME_UNKNOWN, runEnd: end });

    it('starts a confirmed card once with its run deadline, and the settle writes its result for the next sync to report', async () => {
      const h = await opened();
      await h.decide('confirmed');
      await h.subject.startCards(h.start(), VECTOR_NOW);
      expect(h.started).toEqual([{ id: 'c1', action: 'send_message', draft: { text: 'hi' }, deadlineAt }]);
      expect(await h.card()).toMatchObject({ state: 'confirmed', run: { deadlineAt } });
      // A running card is never started again, and it has no action_result Turn yet.
      await h.unchanged(h.start());
      await h.subject.sync(VECTOR_NOW + 1);
      expect(await h.actionResult()).toBeUndefined();
      expect(h.started).toHaveLength(1);
      expect(await h.subject.settleCard('c1', { result: { sent: true } }, VECTOR_NOW + 2)).toEqual({ outcome: 'settled' });
      expect(await h.card()).toMatchObject({ result: { sent: true }, conclusion: 'succeeded' });
      await h.subject.sync(VECTOR_NOW + 2);
      expect(await h.subject.projection('card:c1:confirmed')).toEqual([expect.objectContaining({ id: 'c1', result: { sent: true } })]);
      expect((await h.actionResult())).toMatchObject({ source: 'action_result',
        request: JSON.stringify({ cardId: 'c1', state: 'confirmed', conclusion: 'succeeded', result: { sent: true } }) });
      // A second settle is refused and changes nothing.
      const before = await h.subject.stored();
      expect(await h.subject.settleCard('c1', { result: { sent: false } }, VECTOR_NOW + 3)).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
      expect(await h.subject.stored()).toBe(before);
    });

    it('writes a settled error, cut to 1024 characters, with a failed conclusion', async () => {
      const h = await opened();
      await h.decide('confirmed');
      await h.subject.startCards(h.start(), VECTOR_NOW);
      await h.subject.settleCard('c1', { error: 'x'.repeat(2000) }, VECTOR_NOW + 1);
      expect(await h.card()).toMatchObject({ error: 'x'.repeat(1024), conclusion: 'failed' });
      expect(await h.card()).not.toHaveProperty('result');
      await h.subject.sync(VECTOR_NOW + 1);
      expect(await h.actionResult()).toMatchObject({ request: JSON.stringify({ cardId: 'c1', state: 'confirmed', conclusion: 'failed', error: 'x'.repeat(1024) }) });
    });

    it('fails a card whose start threw, with its error and no run end', async () => {
      const h = await opened();
      await h.decide('confirmed');
      await h.subject.startCards(h.start(new Error('not taken over')), VECTOR_NOW);
      expect(await h.card()).toMatchObject({ error: 'not taken over', conclusion: 'failed' });
      expect(await h.card()).not.toHaveProperty('runEnd');
      expect(await h.subject.settleCard('c1', { result: { sent: true } }, VECTOR_NOW + 1)).toMatchObject({ outcome: 'refused' });
    });

    it('ends a run with no settle at its deadline with the unknown outcome, and refuses the late settle', async () => {
      const h = await opened();
      await h.decide('confirmed');
      await h.subject.startCards(h.start(), VECTOR_NOW);
      await h.subject.sync(deadlineAt - 1);
      expect(await h.card()).not.toHaveProperty('error');
      await h.subject.sync(deadlineAt);
      expect(await h.card()).toMatchObject({ error: CONNECTOR_OUTCOME_UNKNOWN, conclusion: 'failed', runEnd: 'deadline' });
      expect(await h.actionResult()).toMatchObject({ request: unknown('deadline') });
      expect(await h.subject.settleCard('c1', { result: { sent: true } }, deadlineAt + 1)).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
      expect(await h.card()).not.toHaveProperty('result');
    });

    it('refuses a settle at the deadline before any sync, and ends the card as deadline', async () => {
      const h = await opened();
      await h.decide('confirmed');
      await h.subject.startCards(h.start(), VECTOR_NOW);
      expect(await h.subject.settleCard('c1', { result: { sent: true } }, deadlineAt)).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
      expect(await h.card()).toMatchObject({ error: CONNECTOR_OUTCOME_UNKNOWN, runEnd: 'deadline' });
    });

    it('cancels a running card with the unknown outcome, and refuses the later settle', async () => {
      const h = await opened();
      await h.decide('confirmed');
      await h.subject.startCards(h.start(), VECTOR_NOW);
      expect((await h.cancel()).disposition).toEqual({ outcome: 'accepted' });
      expect(await h.card()).toMatchObject({ error: CONNECTOR_OUTCOME_UNKNOWN, conclusion: 'failed', runEnd: 'cancelled' });
      expect(await h.subject.settleCard('c1', { result: { sent: true } }, VECTOR_NOW + 1)).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
      await h.subject.sync(VECTOR_NOW + 1);
      expect(await h.actionResult()).toMatchObject({ request: unknown('cancelled') });
      // A settled card is not running, so a second cancel throws.
      await expect(async () => h.cancel()).rejects.toThrow('Card c1 is not running');
    });

    it('cancels a confirmed card before its start with a known failure, and never starts it', async () => {
      const h = await opened();
      await h.decide('confirmed');
      await h.cancel();
      expect(await h.card()).toMatchObject({ error: CARD_CANCELLED_BEFORE_START, conclusion: 'failed' });
      expect(await h.card()).not.toHaveProperty('runEnd');
      await h.unchanged(h.start());
      expect(h.started).toEqual([]);
    });

    it('starts nothing for a pending or a rejected card, refuses their settle, and cancel throws for them', async () => {
      const h = await opened();
      await h.unchanged(h.start());
      await expect(async () => h.cancel()).rejects.toThrow('Card c1 is not running');
      await h.decide('rejected');
      await h.unchanged(h.start());
      expect(h.started).toEqual([]);
      expect(await h.subject.settleCard('c1', { result: { sent: true } }, VECTOR_NOW)).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
      expect(await h.subject.settleCard('missing', { result: { sent: true } }, VECTOR_NOW)).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
    });
  });
}

/** The SDK Agent home calls of a Host flush, as L binds `readAgentHomeProjection` and `enqueueAgentHomeProjection`. */
export interface HomeCalls {
  read(request: HomeOperation['request']): Promise<HomeReadback | undefined>;
  enqueue(request: HomeOperation['request']): Promise<unknown>;
}
/**
 * #793 S13 Agent home flush. `flushHomes(now, calls)` is the Host's home flush at `now`, as L's `flushHomes` runs it: for
 * each Bot's oldest pending operation, while that Bot has no intent with no conclusion, the readback of each request in
 * order through `calls.read` (K8 `checkHomeReadback`), then K8 `applyHomeTerminal`, or `planHomeRetry`, the enqueue of the
 * latest request through `calls.enqueue` and `homeEnqueued`; a step that throws runs `failHomeFlush`. A Host may skip an
 * idempotent enqueue before `retryAt` (L enqueues at each pass), and may wait before it looks at a Bot that was busy, so
 * these vectors flush an hour later after such a wait.
 */
export interface HomeSubject extends SyncSubject {
  flushHomes(now: number, calls: HomeCalls): void | Promise<void>;
}
export function homeVectors({ describe, it, expect }: VectorTestApi, name: string, open: () => HomeSubject | Promise<HomeSubject>): void {
  describe(`Agent home flush contract: ${name}`, () => {
    const HOUR = 3_600_000;
    /** Bot `bot` at profile revision 2, ready at 1, with a pending home operation for revision 2. Returns its sequence. */
    const pendingBot = (state: CollaborationState, bot: string): number => {
      state.team.bots[bot] = { ...state.team.bots.main!, id: bot, name: bot, mainBot: false, revision: '2', readyRevision: '1', execution: template('device', bot) }; addMainThread(state, bot, 0);
      const sequence = ++state.sequence;
      state.team.homeOperations.push({ sequence, botId: bot, status: 'pending', retries: [], request: { deviceId: 'device', payload: {
        requestId: projectionRequestId([bot, '2']), agentRef: { agentId: bot, profileRevision: '2' }, projectionHash: `sha256:${bot}`,
        projection: { schemaVersion: 'bot-profile.v1', name: bot, role: 'Member', persona: '', model: 'default' } } } as HomeOperation['request'] });
      return sequence;
    };
    /** `t1` is concluded and reported, and Bots `b` and `c` each wait for one home operation. */
    const opened = async () => {
      const subject = await open();
      const sequences: Record<string, number> = {};
      await subject.change(state => {
        Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
        for (const bot of ['b', 'c']) sequences[bot] = pendingBot(state, bot);
      });
      const operation = async (bot: string, index = 0) => (await subject.state()).team.homeOperations.filter(op => op.botId === bot)[index]!;
      const reads: string[] = [], enqueued: string[] = [];
      /** Home calls that log each request id and answer a read with `answer(request)`. */
      const calls = (answer: (request: HomeOperation['request']) => HomeReadback | undefined | Error = () => undefined): HomeCalls => ({
        read: async request => {
          reads.push(request.payload.requestId);
          const value = answer(request);
          if (value instanceof Error) throw value;
          return value;
        },
        enqueue: async request => { enqueued.push(request.payload.requestId); },
      });
      /** The readback of `request` with `status`. */
      const readback = (request: HomeOperation['request'], status: HomeReadback['status']): HomeReadback =>
        ({ deviceId: request.deviceId, agentRef: request.payload.agentRef, requestId: request.payload.requestId, projectionHash: request.payload.projectionHash, status });
      return { subject, sequences, operation, reads, enqueued, calls, readback };
    };

    for (const status of ['applied', 'idempotent'] as const) {
      it(`applies an operation whose readback is ${status}, readies its Bot at that revision, and reads it no more`, async () => {
        const h = await opened();
        await h.subject.flushHomes(VECTOR_NOW, h.calls(request => h.readback(request, status)));
        expect(await h.operation('b')).toMatchObject({ status: 'applied' });
        expect((await h.subject.state()).team.bots.b).toMatchObject({ revision: '2', readyRevision: '2' });
        expect(h.enqueued).toEqual([]);
        const reads = h.reads.length, before = await h.subject.stored();
        await h.subject.flushHomes(VECTOR_NOW + HOUR, h.calls(request => h.readback(request, status)));
        expect(h.reads).toHaveLength(reads);
        expect(await h.subject.stored()).toBe(before);
      });
    }

    it('fails an operation whose readback is terminal and not applied, and publishes persona-failed', async () => {
      const h = await opened();
      await h.subject.flushHomes(VECTOR_NOW, h.calls(request => h.readback(request, 'conflict')));
      expect(await h.operation('b')).toMatchObject({ status: 'failed', error: 'conflict' });
      expect((await h.subject.state()).team.bots.b).toMatchObject({ readyRevision: '1' });
      expect(await h.subject.projection(`persona-failed:${h.sequences.b}`)).toEqual([{ owner: 'b', revision: '2', reason: 'conflict', recoverable: true }]);
    });

    it('keeps an operation pending with the error when a readback is for another request, and enqueues nothing', async () => {
      const h = await opened();
      await h.subject.flushHomes(VECTOR_NOW, h.calls(request => ({ ...h.readback(request, 'applied'), projectionHash: 'sha256:other' })));
      expect(await h.operation('b')).toMatchObject({ status: 'pending', error: 'Home readback identity conflict' });
      expect(h.enqueued).toEqual([]);
    });

    it('enqueues the first request with no terminal, then once retryAt has passed a retry with the next request id and a backoff', async () => {
      const h = await opened();
      const first = (await h.operation('b')).request.payload.requestId;
      await h.subject.flushHomes(VECTOR_NOW, h.calls());
      expect(h.enqueued).toContain(first);
      expect(await h.operation('b')).toMatchObject({ status: 'pending', retries: [], retryAt: VECTOR_NOW + 1000 });
      h.reads.length = 0; h.enqueued.length = 0;
      await h.subject.flushHomes(VECTOR_NOW + 1000, h.calls());
      const retry = projectionRequestId([first, 1]);
      expect(await h.operation('b')).toMatchObject({ retries: [{ payload: { requestId: retry } }], retryAt: VECTOR_NOW + 3000 });
      // Every request is read back, in order, before the retry is enqueued.
      expect(h.reads.filter(id => id === first || id === retry)).toEqual([first]);
      expect(h.enqueued.filter(id => id === first || id === retry)).toEqual([retry]);
      // A terminal readback of the first request still settles the operation.
      await h.subject.flushHomes(VECTOR_NOW + HOUR, h.calls(request => request.payload.requestId === first ? h.readback(request, 'applied') : undefined));
      expect(await h.operation('b')).toMatchObject({ status: 'applied' });
    });

    it('keeps an operation pending with the error when a read throws', async () => {
      const h = await opened();
      await h.subject.flushHomes(VECTOR_NOW, h.calls(() => new Error('home read down')));
      expect(await h.operation('b')).toMatchObject({ status: 'pending', error: 'home read down' });
    });

    it('waits while a Bot has an intent with no conclusion, without blocking another Bot, and flushes it after the intent concludes', async () => {
      const h = await opened();
      // Bot `b` runs at revision 2 already, so its Turn freezes; its operation for revision 2 is still pending.
      await h.subject.change(state => { state.team.bots.b!.readyRevision = '2'; });
      const turn = await h.subject.commit({ scope: h.subject.scope, commandId: 'busy-b', command: { kind: 'input', threadId: mainThreadId('b'), key: 'busy', request: 'Work', sender: 'owner' } });
      const turnId = (turn.disposition as { value: string }).value;
      await h.subject.sync();
      expect(await h.subject.intent(turnId)).toBeDefined();
      await h.subject.flushHomes(VECTOR_NOW, h.calls(request => h.readback(request, 'applied')));
      expect(await h.operation('b')).toMatchObject({ status: 'pending' });
      expect(await h.operation('c')).toMatchObject({ status: 'applied' });
      expect(h.reads.filter(id => id === projectionRequestId(['b', '2']))).toEqual([]);
      await h.subject.concludeIntent(turnId, 'succeeded');
      await h.subject.flushHomes(VECTOR_NOW + HOUR, h.calls(request => h.readback(request, 'applied')));
      expect(await h.operation('b')).toMatchObject({ status: 'applied' });
    });

    it('reads no later operation of a Bot while its oldest pending one is not settled, and flushes it once that one settles', async () => {
      const h = await opened();
      const second = projectionRequestId(['b', '3']);
      await h.subject.change(state => { pendingBot(state, 'b'); state.team.homeOperations.at(-1)!.request.payload.requestId = second; });
      const first = (await h.operation('b', 0)).request.payload.requestId;
      // The first operation has no terminal yet: it stays pending, so the second is never read.
      await h.subject.flushHomes(VECTOR_NOW, h.calls(request => request.payload.requestId === second ? h.readback(request, 'applied') : undefined));
      expect(await h.operation('b', 0)).toMatchObject({ status: 'pending' });
      expect(await h.operation('b', 1)).toMatchObject({ status: 'pending' });
      expect(h.reads).not.toContain(second);
      await h.subject.flushHomes(VECTOR_NOW + HOUR, h.calls(request => request.payload.requestId === first || request.payload.requestId === second
        ? h.readback(request, 'applied') : undefined));
      expect(await h.operation('b', 0)).toMatchObject({ status: 'applied' });
      await h.subject.flushHomes(VECTOR_NOW + 2 * HOUR, h.calls(request => h.readback(request, 'applied')));
      expect(await h.operation('b', 1)).toMatchObject({ status: 'applied' });
    });
  });
}
