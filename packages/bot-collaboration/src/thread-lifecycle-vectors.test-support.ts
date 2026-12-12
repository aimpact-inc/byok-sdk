import { BOT_TURN_OUTCOME_LIMITS, botTurnOutcomeFragments as f, composeBotTurnOutcomeSchema, type BotTurnOutcome } from '@byok-sdk/protocol';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import type { VectorTestApi } from './vector-test-api.js';
import { admitUserInput as admitRuleInput, COALESCE_DEFAULTS, sealAtBoundary, sealDueBatches, type CoalescePolicy } from './rules/coalesce.js';
import { addTurn, newBudget, type Turn } from './rules/turn.js';
import { addMainThread, addThread, BOT_ACTIVE_THREADS_MAX, mainThreadId, routineThreadId, THREAD_AUTO_CLOSE_MS, THREAD_MESSAGE_LIMIT,
  THREAD_OPEN_LIMIT, THREAD_OVERVIEW_MAX, ThreadError, threadStatus, type Thread, type ThreadFacts, type ThreadStatus } from './rules/threads.js';
import { applyBotForward, applyMessageThread, applyOpenThread, autoCloseDue, autoCloseIdleThreads, closeThread, completeThreadCleanup,
  openOwnerThread, readyThreadCleanups, renameThread, settleThreadCleanups, type CloseFacts, type ThreadActionState } from './rules/thread-actions.js';
import { applyDelegate, DEFAULT_ROOT_BUDGET, DEFAULT_ROOT_MAX_DURATION_MS, HOP_LIMIT, releaseRootBudget, reserveRootBudget, resolveDelegation,
  ROOT_CONTINUATION_LIMIT, rootBudgetExhausted, rootBudgetPolicy, rootBudgetSpent, settleRootBudget, THREAD_CONTINUATION_LIMIT,
  type DelegationState, type RootBudgetPolicy } from './rules/delegation.js';
import { consumeRootReports, flushThreadReports, latestThreadReport, mailboxDue, pendingThreadReports, recordThreadTurnReport,
  THREAD_REPORT_DEBOUNCE_MS, THREAD_REPORT_SUMMARY_MAX_LENGTH, type MailboxTurnState } from './rules/mailbox.js';
import { applyTurnOutcome, type OutcomePorts, type OutcomeState } from './rules/outcome.js';
import { commitCommand, type CommandPorts, type CommandState } from './rules/commands.js';
import { botTurnInstruction } from './rules/context.js';
import { outcomeSchema, type ContextState } from './rules/schema.js';
import { syncTurn, type SyncFacts, type SyncOptions, type SyncState } from './rules/sync.js';
import { collaborationDue } from './rules/due.js';
import type { AutonomyGate } from './rules/autonomy.js';
import { watchThreadId } from './rules/watches.js';

type FullRuleState = CommandState & ThreadActionState & MailboxTurnState & ContextState & SyncState<{
  readonly deviceId: string;
  readonly payload: { readonly agentRef: { readonly agentId: string; readonly profileRevision: string } };
}>;

const AUTO: AutonomyGate = { autonomy: 'auto', record: () => { throw new Error('auto records nothing'); } };
const ALLOW_DEFAULT = (_botId: string, provider: string) => provider === 'default';
const POLICY: CoalescePolicy = { ...COALESCE_DEFAULTS };
const LIMITS = { turnLimit: 12, contextMaxBytes: 32_768, instructionMaxBytes: 65_536 };

function makeBot(id: string, mainBot: boolean) {
  return {
    id, name: id, role: mainBot ? 'Coordinator' : 'Member', persona: '', model: 'default',
    mainBot, archived: false, revision: '1', readyRevision: '1',
    execution: { deviceId: `${id}-device`, payload: { agentRef: { agentId: id, profileRevision: '1' } } },
  };
}

function makeState(...extraBots: string[]): FullRuleState {
  const bots: FullRuleState['team']['bots'] = { main: makeBot('main', true) };
  for (const id of extraBots) (bots as Record<string, ReturnType<typeof makeBot>>)[id] = makeBot(id, false);
  const state: FullRuleState = {
    team: { bots, notes: [], homeOperations: [] },
    threads: {}, threadViews: {}, reactions: {},
    turns: {}, budgets: {}, delegations: {}, batches: {}, replies: {},
    schemas: {}, questions: {}, cards: {}, rejected: [], audit: [], sequence: 0,
  };
  for (const id of Object.keys(bots)) addMainThread(state, id, 0);
  return state;
}

const emptyFacts = (fields: Partial<ThreadFacts> = {}): ThreadFacts => ({
  turns: [], questions: [], cards: [], actions: [], delegations: [], ahead: [], ...fields,
});

const noIntents: CloseFacts = { intent: () => undefined, submitted: () => false };

/**
 * ADR-057 D3/D5/D6/D7/D9 and ADR-041 §6.2 golden vectors: status reasons & side facts, lifecycle & 7-day auto-close,
 * per-root mailbox debounce/merge/consume, budget refusals per code, duration/cost budget & hop limit, and per-thread busy.
 */
export function threadLifecycleVectors({ describe, it, expect }: VectorTestApi, name = 'pure rules'): void {
  describe(`thread lifecycle & mailbox contract: ${name}`, () => {
    describe('ADR-057 D9: threadStatus reasons, side facts, main unread, and terminal stamps', () => {
      const EXEC_THREAD: Thread = { id: 'exec', botId: 'main', title: 'Work', origin: 'owner', provider: 'fast', state: 'open', createdAt: 0, lastTurnOrdinal: 0 };
      const MAIN_THREAD: Thread = { id: mainThreadId('main'), botId: 'main', title: 'Main', origin: 'main', state: 'open', createdAt: 0, lastTurnOrdinal: 0 };

      const vectors: Array<[string, Thread, ThreadFacts, Omit<ThreadStatus, 'threadId'>]> = [
        [
          'needs_you: failed when last ended Turn failed and no later success',
          EXEC_THREAD,
          emptyFacts({ turns: [{ id: 't1', status: 'failed', conclusion: 'failed', endSeq: 3, endedAt: 100, failure: { class: 'runtime', reason: 'crash' } }] }),
          { status: 'needs_you', reason: { kind: 'failed', turnId: 't1', conclusion: 'failed', failureClass: 'runtime', reason: 'crash' } },
        ],
        [
          'needs_you: failed when cancelled with cancelReason expired (claim raced deadline)',
          EXEC_THREAD,
          emptyFacts({ turns: [{ id: 't1', status: 'failed', conclusion: 'cancelled', cancelReason: 'expired', endSeq: 3, endedAt: 100 }] }),
          { status: 'needs_you', reason: { kind: 'failed', turnId: 't1', conclusion: 'cancelled' } },
        ],
        [
          'idle: owner-cancelled Turn does NOT enter needs_you or ready_for_review',
          EXEC_THREAD,
          emptyFacts({ turns: [{ id: 't1', status: 'failed', conclusion: 'cancelled', cancelReason: 'cancelled', endSeq: 5, endedAt: 100 }], lastViewedSeq: 0 }),
          { status: 'idle' },
        ],
        [
          'idle: owner-cancelled Turn without cancelReason stays idle',
          EXEC_THREAD,
          emptyFacts({ turns: [{ id: 't1', status: 'failed', conclusion: 'cancelled', endSeq: 5, endedAt: 100 }], lastViewedSeq: 0 }),
          { status: 'idle' },
        ],
        [
          'ready_for_review: later success clears earlier failure',
          EXEC_THREAD,
          emptyFacts({
            turns: [
              { id: 't1', status: 'failed', conclusion: 'failed', endSeq: 2, endedAt: 100 },
              { id: 't2', status: 'succeeded', conclusion: 'succeeded', endSeq: 5, endedAt: 200 },
            ],
            lastViewedSeq: 2,
          }),
          { status: 'ready_for_review', reason: { kind: 'reply', turnId: 't2', seq: 5 } },
        ],
        [
          'working: new running Turn after earlier failure reports working instead of stale failed',
          EXEC_THREAD,
          emptyFacts({
            turns: [
              { id: 't1', status: 'failed', conclusion: 'failed', endSeq: 2, endedAt: 100 },
              { id: 't2', status: 'processing' },
            ],
            running: 't2',
          }),
          { status: 'working', reason: { kind: 'running', turnId: 't2' } },
        ],
        [
          'needs_you: provider_exhausted derived from quota failure on last ended Turn',
          EXEC_THREAD,
          emptyFacts({
            turns: [{ id: 't1', status: 'failed', conclusion: 'failed', endSeq: 4, endedAt: 100,
              failure: { class: 'quota', resetsAt: '2026-12-08T00:00:00Z', scope: 'account' } }],
          }),
          { status: 'needs_you', reason: { kind: 'provider_exhausted', turnId: 't1', provider: 'fast', resetsAt: '2026-12-08T00:00:00Z', scope: 'account' } },
        ],
        [
          'needs_you: explicit providerExhausted runtime fact beats working/waiting',
          EXEC_THREAD,
          emptyFacts({
            turns: [{ id: 't2', status: 'queued' }],
            providerExhausted: { turnId: 't2', resetsAt: '2026-12-08T01:00:00Z', scope: 'model' },
          }),
          { status: 'needs_you', reason: { kind: 'provider_exhausted', turnId: 't2', provider: 'fast', resetsAt: '2026-12-08T01:00:00Z', scope: 'model' } },
        ],
        [
          'waiting: concurrency_full supplied by scheduler beats generic queued',
          EXEC_THREAD,
          emptyFacts({
            turns: [{ id: 't1', status: 'queued' }],
            concurrencyFull: { turnId: 't1', scope: 'bot' },
          }),
          { status: 'waiting', reason: { kind: 'concurrency_full', turnId: 't1', scope: 'bot' } },
        ],
        [
          'side facts: memory_warning and session_reset ride alongside status on open thread',
          EXEC_THREAD,
          emptyFacts({
            turns: [{ id: 't1', status: 'succeeded', conclusion: 'succeeded', endSeq: 6, endedAt: 300,
              memoryWarning: ['MEMORY.md', 'notes/a.md'], sessionReset: 'resume_failed' }],
            lastViewedSeq: 2,
          }),
          {
            status: 'ready_for_review',
            reason: { kind: 'reply', turnId: 't1', seq: 6 },
            memoryWarning: { turnId: 't1', paths: ['MEMORY.md', 'notes/a.md'] },
            sessionReset: { turnId: 't1', reason: 'resume_failed' },
          },
        ],
        [
          'side facts: omitted once thread is resolved (closed)',
          { ...EXEC_THREAD, state: 'closed', closedAt: 999 },
          emptyFacts({
            turns: [{ id: 't1', status: 'succeeded', conclusion: 'succeeded', endSeq: 6, endedAt: 300,
              memoryWarning: ['MEMORY.md'], sessionReset: 'retarget' }],
          }),
          { status: 'resolved', reason: { kind: 'closed', closedAt: 999 } },
        ],
        [
          'main never enters ready_for_review: exposes unread marker on idle instead',
          MAIN_THREAD,
          emptyFacts({
            turns: [{ id: 'm1', status: 'succeeded', conclusion: 'succeeded', endSeq: 7, endedAt: 400, statusNote: 'All clear' }],
            lastViewedSeq: 3,
          }),
          { status: 'idle', unread: true, note: 'All clear' },
        ],
        [
          'main clears unread marker once viewed past endSeq',
          MAIN_THREAD,
          emptyFacts({
            turns: [{ id: 'm1', status: 'succeeded', conclusion: 'succeeded', endSeq: 7, endedAt: 400 }],
            lastViewedSeq: 7,
          }),
          { status: 'idle' },
        ],
      ];

      for (const [label, thread, input, expected] of vectors) {
        it(label, () => {
          expect(threadStatus(thread, input)).toEqual({ threadId: thread.id, ...expected });
        });
      }

      it('writes both endSeq and endedAt on every terminal path', () => {
        // 1. syncTurn intent concluded (failed + failure + memoryWarning)
        const s1 = makeState();
        const t1 = addTurn(s1, { id: 't1', root: 't1', source: 'user', request: 'hi', botId: 'main', threadId: mainThreadId('main'), hop: 0, authority: 'owner' });
        const syncOpts: SyncOptions<never> = { now: 1_000, models: ['default'], limits: LIMITS, historyMode: false, routines: [] };
        const f1: SyncFacts = {
          intent: () => ({ taskId: 'task-1', conclusion: 'failed' }),
          executionStarted: () => true,
          retired: () => undefined,
          failure: () => ({ class: 'quota', resetsAt: '2026-12-08T00:00:00Z', scope: 'account' }),
          memoryWarning: () => ['MEMORY.md'],
        };
        syncTurn(s1, t1, f1, syncOpts, () => {});
        expect(t1).toMatchObject({ endSeq: 1, endedAt: 1_000, failure: { class: 'quota', scope: 'account' }, memoryWarning: ['MEMORY.md'] });

        // 2. syncTurn retired intent
        const t2 = addTurn(s1, { id: 't2', root: 't2', source: 'user', request: 'hi', botId: 'main', threadId: mainThreadId('main'), hop: 0, authority: 'owner' });
        syncTurn(s1, t2, { intent: () => undefined, executionStarted: () => false, retired: () => 'result_retired' }, { ...syncOpts, now: 2_000 }, () => {});
        expect(t2).toMatchObject({ conclusion: 'failed', endSeq: 2, endedAt: 2_000 });

        // 3. syncTurn archived/suspended Bot
        const s3 = makeState();
        const t3 = addTurn(s3, { id: 't3', root: 't3', source: 'user', request: 'hi', botId: 'main', threadId: mainThreadId('main'), hop: 0, authority: 'owner' });
        (s3.team.bots.main as { archived: boolean }).archived = true;
        syncTurn(s3, t3, { intent: () => undefined, executionStarted: () => false, retired: () => undefined }, { ...syncOpts, now: 3_000 }, () => {});
        expect(t3).toMatchObject({ conclusion: 'cancelled', cancelReason: 'cancelled', endSeq: 1, endedAt: 3_000 });

        // 4. syncTurn sealed routine failure
        const s4 = makeState();
        const rThread = addThread(s4, { id: routineThreadId('main', 'r1'), botId: 'main', title: 'R', origin: 'routine', createdAt: 0 }).id;
        const t4 = addTurn(s4, { id: 't4', root: 't4', source: 'routine', request: '', botId: 'main', threadId: rThread, hop: 0, authority: 'bot',
          sealedRoutine: { routineId: 'r1', definitionVersion: 1 } });
        syncTurn(s4, t4, { intent: () => undefined, executionStarted: () => false, retired: () => undefined }, { ...syncOpts, now: 4_000 }, () => {});
        expect(t4).toMatchObject({ conclusion: 'failed', endSeq: 1, endedAt: 4_000 });

        // 5. cancelTurn without K4 intent
        const s5 = makeState();
        const t5 = addTurn(s5, { id: 't5', root: 't5', source: 'user', request: 'hi', botId: 'main', threadId: mainThreadId('main'), hop: 0, authority: 'owner' });
        commitCommand(s5, { scope: 's', commandId: 'c5', command: { kind: 'cancel_turn', turnId: 't5' } },
          { scope: 's', recordCallbacks: false, archived: () => undefined, admitted: () => {} },
          { now: () => 5_000, publish: () => {}, intents: { intent: () => undefined } });
        expect(t5).toMatchObject({ conclusion: 'cancelled', cancelReason: 'cancelled', endSeq: 1, endedAt: 5_000 });

        // 6. closeThread queued Turn without intent
        const s6 = makeState();
        const th6 = openOwnerThread(s6, 'main', { requestId: 'th6', title: 'T6' }, 0);
        const t6 = addTurn(s6, { id: 't6', root: 't6', source: 'user', request: 'hi', botId: 'main', threadId: th6, hop: 0, authority: 'owner' });
        closeThread(s6, th6, 6_000, noIntents, () => {}, false);
        expect(t6).toMatchObject({ conclusion: 'cancelled', cancelReason: 'cancelled', endSeq: 1, endedAt: 6_000 });

        // 7. delivery-only bot_reply Turn when root budget exhausted
        const s7 = makeState('peer');
        const origin = addTurn(s7, { id: 'o7', root: 'o7', source: 'user', request: 'ask', botId: 'main', threadId: mainThreadId('main'), hop: 0, authority: 'owner' });
        s7.budgets.o7!.spentDurationMs = DEFAULT_ROOT_MAX_DURATION_MS;
        applyDelegate(s7, origin, 'task-7', { delegate: [{ to: 'peer', title: 'P', request: 'work' }] }, 7_000, () => {}, (_a, w) => w(), AUTO, DEFAULT_ROOT_BUDGET);
        const deliveryReply = s7.turns[hash(['bot_reply', 'task-7'])]!;
        expect(deliveryReply).toMatchObject({ status: 'delivered', conclusion: 'delivered', endSeq: 1, endedAt: 7_000 });

      });
    });

    describe('ADR-057 D9 & D7: BOT_ACTIVE_THREADS_MAX, 7-day auto-close, cleanup intents, and renameThread', () => {
      it('enforces BOT_ACTIVE_THREADS_MAX = 16 (shared with THREAD_OVERVIEW_MAX), ignores idle/ready_for_review/closed/main, refuses from last index', () => {
        expect(BOT_ACTIVE_THREADS_MAX).toBe(16);
        expect(THREAD_OVERVIEW_MAX).toBe(BOT_ACTIVE_THREADS_MAX);
        const state = makeState();
        const mainTurn = addTurn(state, { id: 'm1', root: 'm1', source: 'user', request: 'plan', botId: 'main', threadId: mainThreadId('main'), hop: 0, authority: 'owner' });

        // Idle, ready_for_review, and closed threads do NOT count toward BOT_ACTIVE_THREADS_MAX.
        const idleT = openOwnerThread(state, 'main', { requestId: 'idle', title: 'Idle' }, 0);
        const reviewT = openOwnerThread(state, 'main', { requestId: 'rev', title: 'Review' }, 0);
        const revTurn = addTurn(state, { id: 'rt', root: 'rt', source: 'user', request: 'done', botId: 'main', threadId: reviewT, hop: 0, authority: 'owner' });
        revTurn.status = 'succeeded'; revTurn.conclusion = 'succeeded'; revTurn.endSeq = ++state.sequence; revTurn.endedAt = 10;
        const closedT = openOwnerThread(state, 'main', { requestId: 'closed', title: 'Closed' }, 0);
        closeThread(state, closedT, 10, noIntents, () => {}, false);
        expect(state.threads[idleT]!.state).toBe('open');

        // 15 active threads (queued Turns -> waiting).
        for (let i = 0; i < 15; i++) {
          const tid = openOwnerThread(state, 'main', { requestId: `act-${i}`, title: `Active ${i}` }, i);
          addTurn(state, { id: `at-${i}`, root: `at-${i}`, source: 'user', request: 'work', botId: 'main', threadId: tid, hop: 0, authority: 'owner' });
        }

        const refused: Array<[string, string]> = [];
        const accept = (action: string, work: () => void) => {
          try { work(); } catch (error) { refused.push([action, error instanceof ThreadError ? error.code : String(error)]); }
        };
        // Proposing 2 open_thread items: index 0 succeeds (16th active), index 1 (last index) refused with bot_active_thread_limit!
        const outcome: BotTurnOutcome = {
          open_thread: [
            { localId: 'new_thread_1', title: 'Slot 16', request: 'ok', provider: 'default', reason: 'fits' },
            { localId: 'new_thread_2', title: 'Slot 17', request: 'nope', provider: 'default', reason: 'over' },
          ],
        };
        applyOpenThread(state, mainTurn, 'task-cap', outcome, 100, accept, AUTO, ALLOW_DEFAULT);
        expect(refused).toEqual([['open_thread', 'bot_active_thread_limit']]);
        expect(state.budgets.m1!.thread).toBe(1);
      });

      it('auto-closes idle owner/bot/delegation threads at 7 days, never main/routine/watch or non-idle/empty threads', () => {
        expect(THREAD_AUTO_CLOSE_MS).toBe(7 * 24 * 60 * 60 * 1000);
        const state = makeState('peer');
        const mainId = mainThreadId('main');
        const ownerT = openOwnerThread(state, 'main', { requestId: 'o', title: 'Owner' }, 0);
        const botT = addThread(state, { id: 'bot-t', botId: 'main', title: 'Bot', origin: 'bot', createdAt: 0 }).id;
        const delT = addThread(state, { id: 'del-t', botId: 'main', title: 'Del', origin: 'delegation', createdAt: 0 }).id;
        const routineT = addThread(state, { id: routineThreadId('main', 'r1'), botId: 'main', title: 'Routine', origin: 'routine', createdAt: 0 }).id;
        const watchT = addThread(state, { id: watchThreadId('main', 'w1'), botId: 'main', title: 'Watch', origin: 'watch', createdAt: 0 }).id;
        const unviewedT = openOwnerThread(state, 'main', { requestId: 'unv', title: 'Unviewed' }, 0);
        const failedT = openOwnerThread(state, 'main', { requestId: 'fail', title: 'Failed' }, 0);
        const emptyT = openOwnerThread(state, 'main', { requestId: 'empty', title: 'Empty' }, 0);
        const cancelledT = openOwnerThread(state, 'main', { requestId: 'can', title: 'Cancelled' }, 0);

        const endTurn = (id: string, threadId: string, endedAt: number, opts: Partial<Turn> = {}) => {
          const turn = addTurn(state, { id, root: id, source: 'user', request: 'hi', botId: 'main', threadId, hop: 0, authority: 'owner' });
          turn.status = opts.status ?? 'succeeded';
          turn.conclusion = opts.conclusion ?? 'succeeded';
          if (opts.cancelReason) turn.cancelReason = opts.cancelReason;
          turn.endSeq = ++state.sequence;
          turn.endedAt = endedAt;
        };

        const T0 = 1_000_000;
        for (const [id, tid] of [['tm', mainId], ['to', ownerT], ['tb', botT], ['td', delT], ['tr', routineT], ['tw', watchT]] as const) {
          endTurn(id, tid, T0);
          state.threadViews[tid] = { owner: state.sequence };
        }
        // Unviewed -> ready_for_review (must NOT auto-close).
        endTurn('tunv', unviewedT, T0);
        // Failed -> needs_you (must NOT auto-close).
        endTurn('tfail', failedT, T0, { status: 'failed', conclusion: 'failed' });
        state.threadViews[failedT] = { owner: state.sequence };
        // Owner-cancelled -> idle with endedAt = T0 (DOES auto-close at 7 days).
        endTurn('tcan', cancelledT, T0, { status: 'failed', conclusion: 'cancelled', cancelReason: 'cancelled' });

        // collaborationDue schedules exact 7-day mark for the 4 eligible idle threads.
        expect(autoCloseDue(state)).toEqual([T0 + THREAD_AUTO_CLOSE_MS, T0 + THREAD_AUTO_CLOSE_MS, T0 + THREAD_AUTO_CLOSE_MS, T0 + THREAD_AUTO_CLOSE_MS]);
        expect(collaborationDue(state)).toContain(T0 + THREAD_AUTO_CLOSE_MS);

        // 1 ms before 7 days: nothing closes.
        expect(autoCloseIdleThreads(state, noIntents, T0 + THREAD_AUTO_CLOSE_MS - 1, () => {}).closed).toEqual([]);

        // At exact 7 days: owner, bot, delegation, and owner-cancelled idle threads close; main, routine, watch, unviewed, failed, empty stay open.
        const published: string[] = [];
        const result = autoCloseIdleThreads(state, noIntents, T0 + THREAD_AUTO_CLOSE_MS, id => { published.push(id); });
        expect(result.closed.sort()).toEqual([botT, cancelledT, delT, ownerT].sort());
        for (const tid of [mainId, routineT, watchT, unviewedT, failedT, emptyT]) {
          expect(state.threads[tid]!.state, tid).toBe('open');
        }
        expect(readyThreadCleanups(state).map(c => c.threadId).sort()).toEqual([botT, cancelledT, delT, ownerT].sort());
        expect(published.filter(id => id.startsWith('thread-cleanup:'))).toHaveLength(4);
      });

      it('D7 close disposition: the session moves to the cleanup intent, which waits for the running Turn', () => {
        const state = makeState();
        const tid = openOwnerThread(state, 'main', { requestId: 'run', title: 'Work' }, 0);
        state.threads[tid]!.session = { provider: 'default', runtimeId: 'claude', profileRevision: '1', sessionRef: 'sess-1' };
        const runningTurn = addTurn(state, { id: 'rt1', root: 'rt1', source: 'user', request: 'run', botId: 'main', threadId: tid, hop: 0, authority: 'owner' });
        const published: string[] = [];
        const closeFacts: CloseFacts = {
          intent: id => (id === 'rt1' ? { taskId: 'task-rt1' } : undefined),
          submitted: id => id === 'rt1',
        };
        closeThread(state, tid, 1_000, closeFacts, id => { published.push(id); }, false);
        // Running Turn is NOT cancelled; cleanup stays waiting_turn and does NOT publish yet.
        expect(runningTurn.conclusion).toBeUndefined();
        expect(readyThreadCleanups(state)).toEqual([]);
        expect(published).toEqual([]);
        expect(Object.values(state.threadCleanups ?? {})).toEqual([expect.objectContaining({
          threadId: tid, status: 'waiting_turn', waitingTurnIds: ['rt1'], session: { provider: 'default', runtimeId: 'claude', profileRevision: '1', sessionRef: 'sess-1' },
        })]);
        // The close moves the session to its cleanup intent: a closed thread holds none.
        expect(state.threads[tid]).not.toHaveProperty('session');
        // Before Turn concludes, settleThreadCleanups changes nothing.
        expect(settleThreadCleanups(state, 1_500, id => { published.push(id); })).toEqual([]);
        // Once Turn concludes, settleThreadCleanups promotes to ready and publishes the cleanup projection.
        runningTurn.status = 'succeeded'; runningTurn.conclusion = 'succeeded'; runningTurn.endSeq = ++state.sequence; runningTurn.endedAt = 2_000;
        const promoted = settleThreadCleanups(state, 2_000, id => { published.push(id); });
        expect(promoted).toHaveLength(1);
        expect(promoted[0]).toMatchObject({ threadId: tid, status: 'ready', readyAt: 2_000, session: { sessionRef: 'sess-1' } });
        expect(published).toEqual([`thread-cleanup:${promoted[0]!.id}`]);
        expect(readyThreadCleanups(state)).toHaveLength(1);
        expect(completeThreadCleanup(state, promoted[0]!.id)).toBe(true);
        expect(completeThreadCleanup(state, promoted[0]!.id)).toBe(false);
        expect(readyThreadCleanups(state)).toEqual([]);
      });

      it('renameThread owner command renames non-main threads, refuses main/invalid, and closed-thread admission refusal stays visible', () => {
        const state = makeState();
        const tid = openOwnerThread(state, 'main', { requestId: 'r1', title: 'Old' }, 0);
        const ports: CommandPorts = { now: () => 100, publish: () => {}, intents: { intent: () => undefined } };
        commitCommand(state, { scope: 's', commandId: 'ren-1', command: { kind: 'rename_thread', threadId: tid, title: 'New Name' } },
          { scope: 's', recordCallbacks: false, archived: () => undefined, admitted: () => {} }, ports);
        expect(state.threads[tid]!.title).toBe('New Name');
        const expectThreadCode = (fn: () => void, code: string) => {
          let caught: unknown;
          try { fn(); } catch (error) { caught = error; }
          expect(caught).toBeInstanceOf(ThreadError);
          expect((caught as ThreadError).code).toBe(code);
        };
        expectThreadCode(() => renameThread(state, mainThreadId('main'), 'Nope'), 'main_thread');
        expectThreadCode(() => renameThread(state, tid, '   '), 'invalid_title');
        expectThreadCode(() => renameThread(state, tid, 'x'.repeat(81)), 'invalid_title');
        expectThreadCode(() => renameThread(state, 'missing', 'Valid'), 'thread_not_found');

        // Closed-thread admission refusal stays visible.
        closeThread(state, tid, 200, noIntents, () => {}, false);
        expectThreadCode(() => commitCommand(state, { scope: 's', commandId: 'inp-closed', command: { kind: 'input', threadId: tid, key: 'k', request: 'hi', sender: 'owner' } },
          { scope: 's', recordCallbacks: false, archived: () => undefined, admitted: () => {} },
          { ...ports, admitInput: () => 'never' }), 'thread_closed');
      });
    });

    describe('ADR-057 D6: per-root mailbox debounce, merge, consume, and budget isolation regression', () => {
      it('enqueues immutable <=300-cp reports on ready_for_review/needs_you/memory_warning, ignores status_note alone, and merges same-root reports', () => {
        const state = makeState();
        const t1 = openOwnerThread(state, 'main', { requestId: 't1', title: 'Task 1' }, 0);
        const t2 = openOwnerThread(state, 'main', { requestId: 't2', title: 'Task 2' }, 0);
        const tIdle = openOwnerThread(state, 'main', { requestId: 'idle', title: 'Idle Note' }, 0);
        const hasIntent = () => false;

        // status_note alone (idle thread) NEVER creates a report.
        const idleTurn = addTurn(state, { id: 'idle-1', root: 'rootA', source: 'thread_open', request: 'check', botId: 'main', threadId: tIdle, hop: 0, authority: 'owner' });
        idleTurn.status = 'succeeded'; idleTurn.conclusion = 'succeeded'; idleTurn.endSeq = ++state.sequence; idleTurn.endedAt = 1_000;
        idleTurn.outcome = { status_note: 'Checking periodically' };
        const idleStatus = threadStatus(state.threads[tIdle]!, emptyFacts({ turns: [{ id: 'idle-1', status: 'succeeded', conclusion: 'succeeded', endSeq: idleTurn.endSeq, statusNote: 'Checking periodically' }], lastViewedSeq: idleTurn.endSeq }));
        expect(idleStatus).toEqual({ threadId: tIdle, status: 'idle', note: 'Checking periodically' });
        expect(recordThreadTurnReport(state, idleTurn, idleStatus, 'Checking periodically', 1_000, hasIntent)).toBeUndefined();
        expect(pendingThreadReports(state)).toEqual([]);

        // Turn 1 in t1 finishes ready_for_review with > 300 code points summary (emoji safe!).
        const turn1 = addTurn(state, { id: 'e1', root: 'rootA', source: 'thread_open', request: 'work 1', botId: 'main', threadId: t1, hop: 1, authority: 'owner' });
        turn1.status = 'succeeded'; turn1.conclusion = 'succeeded'; turn1.endSeq = ++state.sequence; turn1.endedAt = 1_000;
        const longSummary = '🚀'.repeat(350);
        const r1 = recordThreadTurnReport(state, turn1, { threadId: t1, status: 'ready_for_review', reason: { kind: 'reply', turnId: 'e1', seq: turn1.endSeq } }, longSummary, 1_000, hasIntent)!;
        expect([...r1.summary]).toHaveLength(THREAD_REPORT_SUMMARY_MAX_LENGTH);
        expect(r1).toMatchObject({ threadId: t1, status: 'ready_for_review', turnId: 'e1', root: 'rootA', authority: 'owner', hop: 1 });
        expect(mailboxDue(state)).toEqual([1_000 + THREAD_REPORT_DEBOUNCE_MS]);

        // Turn 2 in t2 (same rootA, lower authority 'bot', higher hop 3, memory_warning side fact) arrives inside 3 s window.
        const turn2 = addTurn(state, { id: 'e2', root: 'rootA', source: 'thread_open', request: 'work 2', botId: 'main', threadId: t2, hop: 3, authority: 'bot' });
        turn2.status = 'succeeded'; turn2.conclusion = 'succeeded'; turn2.endSeq = ++state.sequence; turn2.endedAt = 2_000;
        const r2 = recordThreadTurnReport(state, turn2, {
          threadId: t2, status: 'idle', memoryWarning: { turnId: 'e2', paths: ['MEMORY.md'] },
        }, 'Wrote memory unexpectedly', 2_000, hasIntent)!;
        expect(r2.memoryWarning).toEqual({ turnId: 'e2', paths: ['MEMORY.md'] });

        // Before 3 s debounce: nothing materializes.
        expect(flushThreadReports(state, hasIntent, 3_999)).toEqual([]);
        // At 1_000 + 3_000 = 4_000: ONE thread_report Turn merges both rootA reports with lowest authority ('bot') and max hop (3)!
        const created = flushThreadReports(state, hasIntent, 4_000);
        expect(created).toHaveLength(1);
        const reportTurn = state.turns[created[0]!]!;
        expect(reportTurn).toMatchObject({
          source: 'thread_report', root: 'rootA', botId: 'main', threadId: mainThreadId('main'), authority: 'bot', hop: 3,
        });
        expect(reportTurn.request).toContain('Task 1');
        expect(reportTurn.request).toContain('Task 2');
        expect(reportTurn.request).toContain('MEMORY.md');

        // A third same-root report arriving while reportTurn is still undispatched merges directly into reportTurn (no second Turn).
        const turn3 = addTurn(state, { id: 'e3', root: 'rootA', source: 'thread_message', request: 'more', botId: 'main', threadId: t1, hop: 4, authority: 'owner' });
        turn3.status = 'failed'; turn3.conclusion = 'failed'; turn3.endSeq = ++state.sequence; turn3.endedAt = 4_500;
        const r3 = recordThreadTurnReport(state, turn3, {
          threadId: t1, status: 'needs_you', reason: { kind: 'failed', turnId: 'e3', conclusion: 'failed' },
        }, 'Crashed on retry', 4_500, hasIntent)!;
        expect(r3.consumedBy).toBe(reportTurn.id);
        expect(reportTurn.hop).toBe(4);
        expect(reportTurn.authority).toBe('bot');
        expect(reportTurn.request).toContain('Crashed on retry');
        expect(Object.values(state.turns).filter(t => t.source === 'thread_report')).toHaveLength(1);
      });

      it('regression: roots A (at budget limit) and B report in same 3 s window while owner input C arrives; A refuses with budget-exhausted, B and C succeed unaffected', () => {
        const state = makeState('peer');
        const mainId = mainThreadId('main');
        const tA = openOwnerThread(state, 'main', { requestId: 'tA', title: 'Thread A' }, 0);
        const tB = openOwnerThread(state, 'main', { requestId: 'tB', title: 'Thread B' }, 0);
        const dispatched = new Set<string>();
        const hasIntent = (id: string) => dispatched.has(id);
        const budgetPolicy: RootBudgetPolicy = { maxDurationMs: 10_000 };

        // Root A is at BOTH its open_thread limit (4) AND its cross-Bot rootBudget duration limit (10 s).
        state.budgets.rootA = { ...newBudget(), thread: THREAD_OPEN_LIMIT, spentDurationMs: 10_000 };
        state.budgets.rootB = newBudget();

        // Report from root A lands at t = 1000.
        const turnA = addTurn(state, { id: 'exec-A', root: 'rootA', source: 'thread_open', request: 'work A', botId: 'main', threadId: tA, hop: 0, authority: 'owner' });
        turnA.status = 'succeeded'; turnA.conclusion = 'succeeded'; turnA.endSeq = ++state.sequence; turnA.endedAt = 1_000;
        const repA = recordThreadTurnReport(state, turnA, { threadId: tA, status: 'ready_for_review', reason: { kind: 'reply', turnId: 'exec-A', seq: turnA.endSeq } },
          'Summary from root A', 1_000, hasIntent)!;

        // Report from root B lands at t = 2000 (inside the same 3 s window!).
        const turnB = addTurn(state, { id: 'exec-B', root: 'rootB', source: 'thread_open', request: 'work B', botId: 'main', threadId: tB, hop: 0, authority: 'owner' });
        turnB.status = 'succeeded'; turnB.conclusion = 'succeeded'; turnB.endSeq = ++state.sequence; turnB.endedAt = 2_000;
        const repB = recordThreadTurnReport(state, turnB, { threadId: tB, status: 'ready_for_review', reason: { kind: 'reply', turnId: 'exec-B', seq: turnB.endSeq } },
          'Summary from root B', 2_000, hasIntent)!;

        // Owner input C arrives on `main` at t = 2500 with its own root C.
        const turnC = addTurn(state, { id: 'rootC', root: 'rootC', source: 'user', request: 'New owner request C', botId: 'main', threadId: mainId, hop: 0, authority: 'owner' });
        // C consumes ONLY its own root's pending reports (none!); A and B stay unconsumed!
        expect(consumeRootReports(state, turnC, hasIntent, 2_500)).toEqual([]);
        expect([repA.consumedBy, repB.consumedBy]).toEqual([undefined, undefined]);

        // C's ContextPack sees pending reports from A and B read-only in its `threads` overview.
        const cPack = botTurnInstruction(state, turnC, LIMITS);
        const overview = (cPack.context as { threads?: Array<{ id: string; latestReportSummary?: string }> }).threads ?? [];
        expect(overview).toContainEqual(expect.objectContaining({ id: tA, latestReportSummary: 'Summary from root A' }));
        expect(overview).toContainEqual(expect.objectContaining({ id: tB, latestReportSummary: 'Summary from root B' }));

        const outcomePorts = (now: number): OutcomePorts => ({
          now: () => now, publish: () => {}, committed: { intent: () => undefined },
          manage: () => {}, createRoutine: () => 'r', updateRoutine: () => {}, cancelRoutine: () => {},
          providerAvailable: ALLOW_DEFAULT, rootBudget: budgetPolicy,
        });

        // C proposes an open_thread and a cross-Bot delegate -> charged ONLY to rootC -> SUCCEEDS!
        state.schemas[turnC.id] = outcomeSchema('main', state, turnC, ['default'], [], undefined, undefined, undefined, undefined, ['default']);
        applyTurnOutcome(state, turnC.id, 'task-C', {
          open_thread: [{ localId: 'new_thread_1', title: 'C Work', request: 'Run C', provider: 'default', reason: 'owner C' }],
          delegate: [{ to: 'peer', title: 'C Peer', request: 'Help C' }],
        }, outcomePorts(2_600));
        dispatched.add(turnC.id);
        turnC.status = 'succeeded'; turnC.conclusion = 'succeeded'; turnC.endSeq = ++state.sequence; turnC.endedAt = 2_600;
        expect(state.budgets.rootC!.thread).toBe(1);
        expect(state.delegations[hash(['task-C', 'delegate', 0])]!.verdict).toBeUndefined();

        // Reports A and B STILL get their own separate thread_report Turns after their respective 3 s windows!
        const createdAt4000 = flushThreadReports(state, hasIntent, 4_000);
        expect(createdAt4000).toHaveLength(1);
        const reportTurnA = state.turns[createdAt4000[0]!]!;
        expect(reportTurnA).toMatchObject({ source: 'thread_report', root: 'rootA' });
        expect(repA.consumedBy).toBe(reportTurnA.id);
        expect(repB.consumedBy).toBeUndefined();

        const createdAt5000 = flushThreadReports(state, hasIntent, 5_000);
        expect(createdAt5000).toHaveLength(1);
        const reportTurnB = state.turns[createdAt5000[0]!]!;
        expect(reportTurnB).toMatchObject({ source: 'thread_report', root: 'rootB' });
        expect(repB.consumedBy).toBe(reportTurnB.id);

        // A's follow-up under rootA is REFUSED with thread_budget_exhausted and budget_exhausted!
        state.schemas[reportTurnA.id] = outcomeSchema('main', state, reportTurnA, ['default'], [], undefined, undefined, undefined, undefined, ['default']);
        applyTurnOutcome(state, reportTurnA.id, 'task-repA', {
          open_thread: [{ localId: 'new_thread_1', title: 'A Follow-up', request: 'More A', provider: 'default', reason: 'over' }],
          delegate: [{ to: 'peer', title: 'A Peer', request: 'More peer A' }],
        }, outcomePorts(4_100));
        expect(state.rejected).toContainEqual(expect.objectContaining({ taskId: 'task-repA', action: 'open_thread', reason: 'thread_budget_exhausted' }));
        expect(state.rejected).toContainEqual(expect.objectContaining({ taskId: 'task-repA', action: 'delegate', reason: 'budget_exhausted' }));
        expect(state.delegations[hash(['task-repA', 'delegate', 0])]).toMatchObject({ verdict: 'refused', reason: 'budget_exhausted' });

        // B's follow-up under rootB SUCCEEDS unaffected!
        state.schemas[reportTurnB.id] = outcomeSchema('main', state, reportTurnB, ['default'], [], undefined, undefined, undefined, undefined, ['default']);
        applyTurnOutcome(state, reportTurnB.id, 'task-repB', {
          open_thread: [{ localId: 'new_thread_1', title: 'B Follow-up', request: 'More B', provider: 'default', reason: 'ok' }],
          delegate: [{ to: 'peer', title: 'B Peer', request: 'More peer B' }],
        }, outcomePorts(5_100));
        expect(state.budgets.rootB!.thread).toBe(1);
        expect(state.delegations[hash(['task-repB', 'delegate', 0])]!.verdict).toBeUndefined();
        expect(state.rejected.filter(r => r.taskId === 'task-repB')).toEqual([]);
      });

      it('owner input Turn consumes pending reports of its own root only and exposes them in ContextPack', () => {
        const state = makeState();
        const mainId = mainThreadId('main');
        const tA = openOwnerThread(state, 'main', { requestId: 'a', title: 'A' }, 0);
        const tB = openOwnerThread(state, 'main', { requestId: 'b', title: 'B' }, 0);
        const hasIntent = () => false;

        const turnA = addTurn(state, { id: 'ea', root: 'rootA', source: 'thread_open', request: 'a', botId: 'main', threadId: tA, hop: 0, authority: 'owner' });
        turnA.status = 'succeeded'; turnA.conclusion = 'succeeded'; turnA.endSeq = ++state.sequence; turnA.endedAt = 100;
        const repA = recordThreadTurnReport(state, turnA, { threadId: tA, status: 'ready_for_review', reason: { kind: 'reply', turnId: 'ea', seq: turnA.endSeq } }, 'A done', 100, hasIntent)!;

        const turnB = addTurn(state, { id: 'eb', root: 'rootB', source: 'thread_open', request: 'b', botId: 'main', threadId: tB, hop: 0, authority: 'owner' });
        turnB.status = 'succeeded'; turnB.conclusion = 'succeeded'; turnB.endSeq = ++state.sequence; turnB.endedAt = 150;
        const repB = recordThreadTurnReport(state, turnB, { threadId: tB, status: 'ready_for_review', reason: { kind: 'reply', turnId: 'eb', seq: turnB.endSeq } }, 'B done', 150, hasIntent)!;

        const ownerA = addTurn(state, { id: 'uA', root: 'rootA', source: 'user', request: 'Check A', botId: 'main', threadId: mainId, hop: 0, authority: 'owner' });
        const consumed = consumeRootReports(state, ownerA, hasIntent, 200);
        expect(consumed.map(r => r.id)).toEqual([repA.id]);
        expect(repA.consumedBy).toBe('uA');
        expect(repB.consumedBy).toBeUndefined();
        expect(latestThreadReport(state, tA)?.summary).toBe('A done');
        const pack = botTurnInstruction(state, ownerA, LIMITS);
        expect((pack.context as { reports?: Array<{ threadId: string; summary: string }> }).reports).toEqual([
          expect.objectContaining({ threadId: tA, summary: 'A done' }),
        ]);
      });
    });

    describe('ADR-057 D5 & ADR-041 §6.2: budgets, refusals per code, duration/cost caps, and hop limit', () => {
      it('enforces THREAD_MESSAGE_LIMIT = 8 from last index, thread_message_budget_exhausted consumed by same thread next Turn', () => {
        expect(THREAD_MESSAGE_LIMIT).toBe(8);
        const state = makeState();
        const mainId = mainThreadId('main');
        const targets = Array.from({ length: 4 }, (_, i) => openOwnerThread(state, 'main', { requestId: `t-${i}`, title: `Target ${i}` }, i)) as [string, string, string, string];
        const m1 = addTurn(state, { id: 'm1', root: 'm1', source: 'user', request: 'send', botId: 'main', threadId: mainId, hop: 0, authority: 'owner' });
        state.budgets.m1!.threadMessage = 6;

        // 4 items proposed with 2 remaining: index 0,1 accepted; index 2,3 refused with thread_message_budget_exhausted.
        const outcome: BotTurnOutcome = {
          message_thread: [
            { threadId: targets[0], text: 'msg 7' },
            { threadId: targets[1], text: 'msg 8' },
            { threadId: targets[2], text: 'msg 9' },
            { threadId: targets[3], text: 'msg 10' },
          ],
        };
        state.schemas.m1 = composeBotTurnOutcomeSchema({ message_thread: f.messageThread({ threadIds: targets }) });
        applyTurnOutcome(state, 'm1', 'task-msg', outcome, {
          now: () => 100, publish: () => {}, committed: { intent: () => undefined },
          manage: () => {}, createRoutine: () => 'r', updateRoutine: () => {}, cancelRoutine: () => {},
        });
        expect(state.budgets.m1!.threadMessage).toBe(8);
        expect(state.rejected).toEqual([
          { botId: 'main', threadId: mainId, taskId: 'task-msg', action: 'message_thread', reason: 'thread_message_budget_exhausted' },
          { botId: 'main', threadId: mainId, taskId: 'task-msg', action: 'message_thread', reason: 'thread_message_budget_exhausted' },
        ]);

        // Consumed by the next Turn of `main`, NOT by `targets[0]`.
        const targetTurn = addTurn(state, { id: 'tt', root: 'tt', source: 'user', request: 'x', botId: 'main', threadId: targets[0], hop: 0, authority: 'owner' });
        expect(botTurnInstruction(state, targetTurn, LIMITS).context.rejectedActions).toEqual([]);
        const nextMain = addTurn(state, { id: 'm2', root: 'm2', source: 'user', request: 'next', botId: 'main', threadId: mainId, hop: 0, authority: 'owner' });
        const syncOpts: SyncOptions<never> = { now: 200, models: ['default'], limits: LIMITS, historyMode: false, routines: [] };
        syncTurn(state, nextMain, { intent: () => undefined, executionStarted: () => false, retired: () => undefined }, syncOpts, () => {});
        expect(state.rejected.every(r => r.consumedBy === 'm2')).toBe(true);
      });

      it('enforces self-continuation <= 4 per thread and <= 16 per root, and forward_to_thread spends no open_thread budget', () => {
        expect(THREAD_CONTINUATION_LIMIT).toBe(4);
        expect(ROOT_CONTINUATION_LIMIT).toBe(16);
        const state = makeState();
        const mainId = mainThreadId('main');
        const root = 'root-cont';
        const threads = Array.from({ length: 5 }, (_, i) => openOwnerThread(state, 'main', { requestId: `c-${i}`, title: `C${i}` }, i));

        // 4 threads x 4 continuations = 16 root continuations all accepted; 5th on thread 0 refused.
        for (let t = 0; t < 4; t++) {
          let cur = addTurn(state, { id: `start-${t}`, root, source: 'thread_open', request: 'go', botId: 'main', threadId: threads[t]!, hop: 0, authority: 'owner' });
          for (let step = 0; step < 4; step++) {
            const taskId = `task-${t}-${step}`;
            applyDelegate(state, cur, taskId, { delegate: [{ to: 'main', title: 'Cont', request: `s${step}` }] }, 10, () => {}, (_a, w) => w(), AUTO);
            cur = state.turns[hash([taskId, 'delegate', 0])]!;
          }
          // 5th continuation on the same thread refuses with per-thread limit 4.
          const errors: string[] = [];
          applyDelegate(state, cur, `task-${t}-over`, { delegate: [{ to: 'main', title: 'Cont', request: 'over' }] }, 10, () => {},
            (_a, w) => { try { w(); } catch (e) { errors.push((e as Error).message); } }, AUTO);
          expect(errors).toEqual(['Continuation budget is 4']);
        }
        expect(state.budgets[root]!.continuation).toBe(16);

        // 5th thread under the SAME root tries its 1st continuation -> hits root cap 16!
        const fifth = addTurn(state, { id: 'start-4', root, source: 'thread_open', request: 'go', botId: 'main', threadId: threads[4]!, hop: 0, authority: 'owner' });
        const rootErrors: string[] = [];
        applyDelegate(state, fifth, 'task-4-0', { delegate: [{ to: 'main', title: 'Cont', request: 'over root' }] }, 10, () => {},
          (_a, w) => { try { w(); } catch (e) { rootErrors.push((e as Error).message); } }, AUTO);
        expect(rootErrors).toEqual(['Root continuation budget is 16']);

        // forward_to_thread capped only by per-outcome limit (4) and spends 0 open_thread budget.
        const ownerMain = addTurn(state, { id: 'om', root: 'om', source: 'user', request: 'forward me', botId: 'main', threadId: mainId, hop: 0, authority: 'owner' });
        const fwdErrors: string[] = [];
        applyBotForward(state, ownerMain, {
          forward_to_thread: threads.map(tid => ({ messageRef: 'om', threadId: tid })),
        } as BotTurnOutcome, (_a, w) => { try { w(); } catch (e) { fwdErrors.push(e instanceof ThreadError ? e.code : String(e)); } });
        expect(Object.values(state.turns).filter(t => t.source === 'forward')).toHaveLength(BOT_TURN_OUTCOME_LIMITS.forwardToThreadMaxItems);
        expect(fwdErrors).toEqual(['forward_limit']);
        expect(state.budgets.om!.thread).toBe(0);
      });

      it('ADR-041 §6.2: default 2 h duration cap with unlimited cost, adjustable caps, reserve/settle/release, and hop limit 4', () => {
        expect(DEFAULT_ROOT_MAX_DURATION_MS).toBe(2 * 60 * 60 * 1000);
        expect(rootBudgetPolicy()).toEqual({ maxDurationMs: 7_200_000 });
        expect(rootBudgetPolicy({ maxDurationMs: 60_000, maxCost: 1.5 })).toEqual({ maxDurationMs: 60_000, maxCost: 1.5 });
        expect(HOP_LIMIT).toBe(4);

        const state = makeState('peer');
        const mainId = mainThreadId('main');
        const origin = addTurn(state, { id: 'r1', root: 'r1', source: 'user', request: 'work', botId: 'main', threadId: mainId, hop: 0, authority: 'owner' });

        // Reserve counts live elapsed duration; release drops unstarted run; settle records final duration/cost once.
        reserveRootBudget(state, 'r1', 'exec-unstarted', 1_000);
        expect(rootBudgetSpent(state, 'r1', 5_000).durationMs).toBe(4_000);
        releaseRootBudget(state, 'r1', 'exec-unstarted');
        expect(rootBudgetSpent(state, 'r1', 5_000).durationMs).toBe(0);

        reserveRootBudget(state, 'r1', 'exec-1', 1_000, 0.5);
        expect(rootBudgetExhausted(state, 'r1', { maxDurationMs: 5_000 }, 6_000)).toBe(true);
        expect(rootBudgetExhausted(state, 'r1', { maxCost: 0.5 }, 2_000)).toBe(true);
        settleRootBudget(state, 'r1', 'exec-1', { durationMs: 3_000, cost: 0.4 });
        settleRootBudget(state, 'r1', 'exec-1', { durationMs: 99_000, cost: 99 }); // idempotent
        expect(rootBudgetSpent(state, 'r1', 10_000)).toEqual({ durationMs: 3_000, cost: 0.4, tokens: 0, settledDurationMs: 3_000, settledCost: 0.4, settledTokens: 0 });
        expect(rootBudgetExhausted(state, 'r1', DEFAULT_ROOT_BUDGET, 10_000)).toBe(false);

        // Cost cap triggers budget_exhausted even when duration is far under 2 h.
        applyDelegate(state, origin, 'task-cost', { delegate: [{ to: 'peer', title: 'Costly', request: 'run' }] }, 10_000, () => {}, (_a, w) => w(), AUTO, { maxDurationMs: DEFAULT_ROOT_MAX_DURATION_MS, maxCost: 0.4 });
        expect(state.delegations[hash(['task-cost', 'delegate', 0])]).toMatchObject({ verdict: 'refused', reason: 'budget_exhausted' });
        expect(state.turns[hash(['bot_reply', 'task-cost'])]).toMatchObject({ status: 'delivered', conclusion: 'delivered' });

        // Hop limit 4 still enforced even when budget is completely fresh.
        const deep = addTurn(state, { id: 'deep', root: 'deep', source: 'thread_report', request: 'report', botId: 'main', threadId: mainId, hop: 4, authority: 'bot' });
        applyDelegate(state, deep, 'task-hop', { delegate: [{ to: 'peer', title: 'Hop 5', request: 'loop' }] }, 10_000, () => {}, (_a, w) => w(), AUTO, DEFAULT_ROOT_BUDGET);
        expect(state.delegations[hash(['task-hop', 'delegate', 0])]).toMatchObject({ verdict: 'refused', reason: 'hop_limit' });
        // Under fresh budget, hop_limit refusal report IS runnable (not delivery-only).
        expect(state.turns[hash(['bot_reply', 'task-hop'])]).toMatchObject({ status: 'queued', refusalReport: true });

        // In-flight accepted delegation still delivers runnable reply Turn even if rootBudget exhausts before it finishes.
        const inFlight = addTurn(state, { id: 'r2', root: 'r2', source: 'user', request: 'go', botId: 'main', threadId: mainId, hop: 0, authority: 'owner' });
        applyDelegate(state, inFlight, 'task-ok', { delegate: [{ to: 'peer', title: 'OK', request: 'work' }] }, 10_000, () => {}, (_a, w) => w(), AUTO, { maxDurationMs: 5_000 });
        const d = state.delegations[hash(['task-ok', 'delegate', 0])]!;
        settleRootBudget(state, 'r2', 'exec-long', { durationMs: 10_000 });
        resolveDelegation(state as DelegationState, d, 'answered', 20_000, () => {}, undefined, 'peer-task', { maxDurationMs: 5_000 });
        expect(state.turns[d.replyTurnId!]).toMatchObject({ source: 'bot_reply', status: 'queued' });
      });
    });

    describe('ADR-057 D3 & D7: per-thread busy coalescing', () => {
      it('computes busy per (botId, threadId): main busy looks only at main, and one open InputBatch exists per (botId, threadId)', () => {
        const state = makeState();
        const mainId = mainThreadId('main');
        const execId = openOwnerThread(state, 'main', { requestId: 'exec', title: 'Exec' }, 0);
        const factsOf = (botId: string, threadId: string) => {
          const bot = state.team.bots[botId];
          return bot && {
            busy: Object.values(state.turns).some(t => t.botId === botId && t.threadId === threadId && !t.conclusion && t.status !== 'blocked'),
            configKey: [bot.revision, bot.model] as const,
            archived: bot.archived,
          };
        };

        // Start a running Turn on `execId`; `main` is STILL idle!
        const execRunning = addTurn(state, { id: 'exec-0', root: 'exec-0', source: 'user', request: 'long job', botId: 'main', threadId: execId, hop: 0, authority: 'owner' });
        const mainAdm = admitRuleInput(state, { id: 'm-1', key: 'm-1', botId: 'main', threadId: mainId, request: 'quick chat', sender: 'owner', authority: 'owner' },
          { bot: factsOf('main', mainId) }, POLICY, 1_000);
        // Seals immediately as `idle` because `main` itself has no active Turn!
        expect(mainAdm.sealed).toHaveLength(1);
        expect(state.inputBatches!['m-1']!.sealReason).toBe('idle');
        const mainRunning = addTurn(state, { id: 'm-1', root: 'm-1', source: 'user', request: 'quick chat', botId: 'main', threadId: mainId, hop: 0, authority: 'owner' });

        // Now BOTH `main` and `execId` are busy: each gets its own independent open InputBatch.
        admitRuleInput(state, { id: 'm-2', key: 'm-2', botId: 'main', threadId: mainId, request: 'm2', sender: 'owner', authority: 'owner' },
          { bot: factsOf('main', mainId) }, POLICY, 1_100);
        admitRuleInput(state, { id: 'e-2', key: 'e-2', botId: 'main', threadId: execId, request: 'e2', sender: 'owner', authority: 'owner' },
          { bot: factsOf('main', execId) }, POLICY, 1_200);
        expect(state.inputBatches!['m-2']!.state).toBe('open');
        expect(state.inputBatches!['e-2']!.state).toBe('open');

        // Concluding `mainRunning` seals ONLY `main`'s open batch (`m-2`); `execId`'s open batch (`e-2`) stays open!
        mainRunning.status = 'succeeded'; mainRunning.conclusion = 'succeeded'; mainRunning.endSeq = ++state.sequence; mainRunning.endedAt = 1_500;
        const sealed1 = sealDueBatches(state, factsOf, POLICY, 1_500);
        expect(sealed1.map(t => [t.id, t.threadId])).toEqual([['m-2', mainId]]);
        expect(state.inputBatches!['e-2']!.state).toBe('open');

        // Boundary seal on `main` leaves `execId`'s open batch untouched; boundary seal on `execId` seals only `e-2`.
        expect(sealAtBoundary(state, 'main', mainId)).toEqual([]);
        expect(state.inputBatches!['e-2']!.state).toBe('open');
        expect(execRunning.conclusion).toBeUndefined();
        expect(sealAtBoundary(state, 'main', execId).map(t => t.id)).toEqual(['e-2']);
      });
    });
  });
}
