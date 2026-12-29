/** The new rows that the tables of a recorded case stand for. */
import { type InstallationId, canonical, installationId, runId } from '@byok-sdk/kernel';
import { type ThreadId, botId, cardId, claimId, personId, questionId, threadId, turnId } from '../../ids.js';
import {
  type Ask, type Bot, type Coalesce, DIRECT_OWNER, type Ending, type Lane, type Last, type Message, type Queued, type Root, type Routine,
  type Running, type SessionSlot, type Setup, type Slots, type Standing, type Step, type Thread, type Title, type Turn, newSlots, toCoalesce,
} from '../../rules/index.js';
import {
  type BatchRow, type BudgetRow, type CardRow, type InputRow, type State, type ThreadRow, type TurnRow, rowOf, rowsOf,
} from './recorded.js';

export const BOT = botId('bot');
export const OWNER = personId('owner');
export const DEVICE: InstallationId = installationId('device');

export function newBot(standing: Standing = 'active'): Bot {
  return { id: BOT, main: threadId('main'), standing, mode: 'auto', stoppedAt: null };
}

export interface Facts {
  /** The turns that run. The others without a conclusion wait. */
  readonly submitted?: Readonly<Record<string, boolean>>;
}

/** Some cases name a thread that their state does not hold. */
const MISSING: ThreadRow = { id: '', botId: 'bot', title: 'T', origin: 'main', state: 'open', createdAt: 0, lastTurnOrdinal: 0 };

/** An empty thread that has had one turn. */
export function plainThread(id: string, origin: 'main' | 'owner'): Thread {
  return threadOf({ threads: { [id]: { ...MISSING, id, origin, lastTurnOrdinal: 1 } } }, id);
}

export function threadOf(state: State, id: string, { submitted = {} }: Facts = {}): Thread {
  const row = state.threads?.[id] ?? MISSING;
  const turns = rowsOf(state.turns).filter(turn => turn.threadId === id);
  const open = turns.filter(turn => turn.conclusion === undefined);
  const running = open.find(turn => submitted[turn.id]);
  const waiting = open.filter(turn => !submitted[turn.id]).sort((one, other) => rank(one) - rank(other) || one.ordinal - other.ordinal);
  const collecting = rowsOf(state.inputBatches).filter(batch => batch.threadId === id && batch.state === 'open');
  const last = lastOf(turns);
  const viewed = state.threadViews?.[id]?.owner ?? 0;
  return {
    id: threadId(id),
    bot: BOT,
    origin: originOf(row),
    title: row.title as Title,
    createdAt: row.createdAt,
    // Here a turn gets its place in the thread with its first message, there with its last.
    turns: row.lastTurnOrdinal + collecting.length,
    provider: row.provider ?? null,
    providerReason: row.reason ?? null,
    replaces: row.providerFallback ?? null,
    account: null,
    state: row.closedAt === undefined && row.state === 'open'
      ? {
        kind: 'open',
        queue: [...waiting.map(queued), ...collecting.map(collected)],
        asks: asksIn(state, id),
        session: sessionOf(row, running !== undefined),
        shelf: null,
      }
      : { kind: 'closed', at: row.closedAt ?? 0 },
    running: running ? runningTurn(running.id, running.root, row.session?.sessionRef) : null,
    last: last ? lastEnd(last, viewed) : null,
    quietSince: last ? Math.max(last.endedAt ?? 0, row.idleFrom ?? 0) : null,
    cleared: null,
    untold: [],
  };
}

function originOf(row: ThreadRow): Thread['origin'] {
  switch (row.origin) {
    case 'main':
    case 'owner': return { kind: row.origin };
    case 'bot': return { kind: 'bot', openedIn: threadId('parent') };
    // A thread that belongs to something else, like that of a routine.
    case 'watch':
    case 'routine': return { kind: 'routine' };
  }
}

/** The one that ended last. */
function lastOf(turns: readonly TurnRow[]): TurnRow | undefined {
  const done = turns.filter(turn => turn.conclusion !== undefined);
  return done.sort((one, other) => (one.endSeq ?? -1) - (other.endSeq ?? -1)).at(-1);
}

/** Nobody waits for work that a schedule or the main thread started. */
const AUTONOMOUS = ['routine', 'watch', 'thread_open', 'thread_message', 'forward'];

function laneOf(turn: TurnRow): Lane {
  return AUTONOMOUS.includes(turn.source) ? 'background' : 'foreground';
}

function rank(turn: TurnRow): number {
  return laneOf(turn) === 'foreground' ? 0 : 1;
}

function queued(turn: TurnRow): Queued {
  return {
    turn: turnId(turn.id),
    root: turnId(turn.root),
    since: 0,
    lane: laneOf(turn),
    joinsUntil: null,
    block: turn.blockedReason === undefined ? null : { kind: 'no_offer', reason: turn.blockedReason },
    tries: 0,
    isDream: false,
  };
}

function collected(batch: BatchRow): Queued {
  const id = turnId(batch.id);
  return { turn: id, root: id, since: batch.openedAt, lane: 'foreground', joinsUntil: batch.sealAt, block: null, tries: 0, isDream: false };
}

export const SETUP: Setup = { provider: 'provider', runtime: 'runtime', account: { kind: 'default' }, opening: '1', canResume: true };

function sessionOf(row: ThreadRow, isRunning: boolean): SessionSlot {
  // A thread that was closed and opened again does not take back what its run has.
  if (isRunning && row.reopened !== true) return { kind: 'lent' };
  if (row.session?.sessionRef === undefined) return { kind: 'none', reset: null };
  return { kind: 'idle', device: DEVICE, setup: { ...SETUP, provider: row.session.provider }, session: row.session.sessionRef };
}

/** A run that the device took at 0. Its id is that of its turn. */
export function runningTurn(turn: string, root: string, session?: string): Running {
  return {
    turn: turnId(turn),
    root: turnId(root),
    lane: 'foreground',
    tries: 0,
    isDream: false,
    run: runId(turn),
    since: 0,
    claimedAt: 0,
    device: DEVICE,
    setup: SETUP,
    session: session === undefined ? { kind: 'fresh', reset: null } : { kind: 'resume', session },
    cancelling: false,
  };
}

/** What waits for the owner in a thread, and the actions that have not ended. */
function asksIn(state: State, id: string): readonly Ask[] {
  const isHere = ({ turnId: turn }: { readonly turnId: string }) => state.turns?.[turn]?.threadId === id;
  const questions = rowsOf(state.questions).filter(isHere)
    .filter(question => question.answer === undefined && question.closed !== true)
    .map(({ id: question, expiresAt }) => questionAsk(question, expiresAt ?? null));
  const cards = rowsOf(state.cards).filter(isHere).flatMap(card => {
    const step = stepOf(card);
    return step ? [cardAsk(card.id, step)] : [];
  });
  return [...questions, ...cards];
}

export function questionAsk(id: string, expiresAt: number | null): Ask {
  return { kind: 'question', question: questionId(id), root: turnId('r'), expiresAt };
}

export function cardAsk(id: string, step: Step): Ask {
  return { kind: 'card', card: cardId(id), root: turnId('r'), step };
}

/** `null` for a card that has ended. */
function stepOf(card: CardRow): Step | null {
  const approval = { by: { kind: 'owner' }, at: card.decidedAt ?? 0 } as const;
  if (card.state === 'pending') return { kind: 'pending', expiresAt: card.expiresAt };
  if (card.state !== 'confirmed' || card.result !== undefined || card.error !== undefined) return null;
  return card.run ? { kind: 'acting', approval, claim: claimId('claim'), until: card.run.deadlineAt } : { kind: 'approved', approval };
}

export function withAsks(thread: Thread, asks: readonly Ask[]): Thread {
  return thread.state.kind === 'open' ? { ...thread, state: { ...thread.state, asks } } : thread;
}

function lastEnd(turn: TurnRow, viewed: number): Last {
  return {
    turn: turnId(turn.id),
    at: turn.endedAt ?? 0,
    ending: endingOf(turn),
    next: null,
    seen: (turn.endSeq ?? 0) <= viewed,
    reset: turn.sessionReset ?? null,
    memoryChanged: turn.memoryWarning ?? [],
  };
}

export function endingOf({ conclusion, cancelReason, failure, statusNote }: Partial<TurnRow>): Ending {
  switch (conclusion) {
    case 'succeeded': return { kind: 'succeeded', note: statusNote ?? null };
    case 'expired': return { kind: 'failed', failure: { kind: 'expired' } };
    case 'cancelled': return cancelReason === 'expired' ? { kind: 'failed', failure: { kind: 'expired' } } : { kind: 'cancelled' };
    case 'failed':
      if (failure === undefined) return { kind: 'failed', failure: { kind: 'no_result' } };
      if (failure.class === 'quota') {
        return { kind: 'failed', failure: { kind: 'quota', quota: { resetsAt: failure.resetsAt ?? null, scope: failure.scope ?? null } } };
      }
      return { kind: 'failed', failure: { kind: 'run', class: failure.class, reason: failure.reason ?? null } };
    case undefined: throw new Error('the turn has not ended');
  }
}

export function messageOf(input: Pick<InputRow, 'key' | 'request' | 'images'>, receivedAt: number): Message {
  return { id: input.key, text: input.request, quoted: [], images: input.images ?? [], receivedAt };
}

/** The turn that an open batch stands for. */
export function batchTurn(state: State, batch: BatchRow): Turn {
  const inputs = batch.inputIds.map(id => rowOf(state.inputs, id));
  const [first] = inputs;
  if (first === undefined) throw new Error('the batch is empty');
  return {
    ...askingTurn(batch.id, batch.id),
    thread: threadId(batch.threadId),
    source: { kind: 'owner', sender: personId(first.sender), messages: inputs.map(input => messageOf(input, input.receivedAt ?? 0)) },
  };
}

/** A turn that runs in the thread `t`. */
export function askingTurn(id: string, root = 'r'): Turn {
  return {
    id: turnId(id),
    thread: threadId('t'),
    root: turnId(root),
    ordinal: 1,
    authority: 'owner',
    audience: DIRECT_OWNER,
    source: { kind: 'event', request: '' },
  };
}

export interface CoalesceRow { readonly windowMs: number; readonly maxItems: number; readonly maxBytes: number }

export function coalesceOf(policy: CoalesceRow | null | undefined): Coalesce | null {
  return policy ? toCoalesce({ windowMs: policy.windowMs, maxMessages: policy.maxItems, maxBytes: policy.maxBytes }, Infinity) : null;
}

export function rootOf(id: string, budget?: BudgetRow): Root {
  return {
    id: turnId(id),
    ofMain: true,
    audience: DIRECT_OWNER,
    spent: { ms: budget?.spentDurationMs ?? 0, tokens: budget?.spentTokens ?? 0 },
    running: Object.entries(budget?.active ?? {}).map(([run, { startedAt }]) => ({ run: runId(run), since: startedAt })),
    limits: { ms: budget?.policy?.maxDurationMs ?? null, tokens: budget?.policy?.maxTokens ?? null },
    opened: budget?.thread ?? 0,
    messages: budget?.threadMessage ?? 0,
    continued: budget ? continuedIn(budget) : [],
    reports: null,
    toldIn: null,
  };
}

/** How often each thread went on by itself. Some cases only have the sum for the whole root. */
function continuedIn(budget: BudgetRow): Root['continued'] {
  const each = Object.entries(budget.threadContinuations ?? {}).map(([thread, times]) => ({ thread: threadId(thread), times }));
  const rest = budget.continuation - each.reduce((sum, { times }) => sum + times, 0);
  return rest > 0 ? [...each, { thread: threadId('others'), times: rest }] : each;
}

/** The whole row. The order of its runs and of its threads means nothing. */
export function rootWords(root: Root): string {
  const sorted = (list: readonly unknown[]) => list.map(canonical).sort();
  return canonical({ ...root, running: sorted(root.running), continued: sorted(root.continued) });
}

/** The slots of the device, on which these worker threads run. */
export function deviceSlots(threads: readonly string[]): Slots {
  return { ...newSlots({ kind: 'device', device: DEVICE }), holders: threads.map(id => ({ kind: 'thread', thread: threadId(id) })) };
}

export function workerSlots(): Slots {
  return newSlots({ kind: 'bot', bot: BOT });
}

/** A routine that has not ended. */
export function activeRoutine(id: ThreadId): Routine {
  return {
    id,
    bot: BOT,
    createdAt: 0,
    lifecycle: 'active',
    schedule: { minute: 0, hour: 9, tz: 'UTC' },
    prompt: 'Look at the mail' as Routine['prompt'],
    authority: 'owner',
    next: 1,
    last: null,
  };
}
