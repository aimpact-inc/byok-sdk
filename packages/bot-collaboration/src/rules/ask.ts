/** What a Bot asks of the owner with the result of a turn, and the turn that brings the answer back to the Bot. */
import type { CardId, PersonId, QuestionId, ThreadId, TurnId } from '../ids.js';
import { type Bot, hasStoppedSince } from './bot.js';
import type { Root } from './budget.js';
import type { Card, Proposal } from './card.js';
import { Refused, type Row } from './decision.js';
import type { Deed, Reach } from './deed.js';
import type { Audience } from './messaging.js';
import type { Answers, DefaultAnswer, Question } from './question.js';
import { type Rule, ruleCovers } from './rule.js';
import { type Step, newStep } from './step.js';
import { type Thread, addTurn, canAsk, isMain, isOpen, withAsk } from './thread.js';
import { type Authority, type Source, type Turn, isDream, isFromOutside } from './turn.js';

/**
 * Something that the owner has not answered, or an action that has not ended. The thread row holds where it
 * stands. What was asked is in the row of the question or the card, which never changes.
 */
export type Ask =
  | {
    readonly kind: 'question';
    readonly question: QuestionId;
    /** The work that waits for this, as in {@link About}. */
    readonly root: TurnId;
    /** When the default answer holds. */
    readonly expiresAt: number | null;
  }
  | {
    readonly kind: 'card';
    readonly card: CardId;
    readonly root: TurnId;
    readonly step: Step;
  };

/** Which turn asked, and whom. */
export interface About {
  readonly thread: ThreadId;
  readonly turn: TurnId;
  /** The budget that pays for what follows. */
  readonly root: TurnId;
  /** Whether the main thread hears how the work ends. See `Root.ofMain`. */
  readonly ofMain: boolean;
  /** Of the turn that asked. */
  readonly authority: Authority;
  readonly audience: Audience;
  /** Only this person can answer. */
  readonly owner: PersonId;
}

/** What the Bot asks. The Host checked its form and gave it an id that is not in use. */
export type NewAsk =
  | { readonly kind: 'question'; readonly id: QuestionId; readonly text: string; readonly answers: Answers }
  /** The Bot wants to do something outside, or to be allowed to do it for good. */
  | {
    readonly kind: 'card';
    readonly id: CardId;
    /** Of the whole proposal, as the owner's device computes it from what it shows. */
    readonly digest: string;
    readonly proposal: Proposal;
  };

/**
 * Something that the Bot asked for or wanted to do, and that did not happen. The next turn of the thread tells
 * the Bot, so this says what it was.
 */
export interface Denied {
  readonly wanted: Wanted;
  readonly why: WhyNot;
}

/** What a denied request was about, in the words of the Bot. */
export type Wanted =
  | { readonly kind: 'question'; readonly text: string }
  | { readonly kind: 'action'; readonly action: string; readonly summary: string }
  | { readonly kind: 'rule'; readonly action: string; readonly reason: string }
  | { readonly kind: 'deed'; readonly deed: Deed };

/**
 * - `bot_stopped`: the owner stopped the Bot before the turn ended.
 * - `turn_stopped`: the owner stopped the turn, which was done before the stop reached the device.
 * - `main_thread`: the main thread directs the others. It does not act itself and nobody directs it.
 * - `only_main`: only the main thread directs other threads.
 * - `only_observes`: the Bot only observes, and the owner did not ask for this.
 * - `no_thread`: the Bot has no such thread.
 * - `no_routine`: the Bot has no such routine, or it has ended.
 * - `no_message`: it is not a message of the owner that this turn can use.
 * - `no_provider`: the Bot cannot use this model now.
 * - `too_many_threads`: the Bot has enough threads with open work.
 * - `limit_reached`: the root did this as often as it may.
 * - `from_outside`: the turn works on content from outside, and only the owner gives work.
 * - `too_many`: the owner has enough to answer in this thread.
 * - `always_ask`: the Host does not let this action be allowed for good.
 * - `dream_turn`: the turn cares for the memory. It opens no threads, changes no routines and asks nothing.
 */
export type WhyNot =
  | 'bot_stopped'
  | 'turn_stopped'
  | 'thread_closed'
  | 'main_thread'
  | 'only_main'
  | 'only_observes'
  | 'no_thread'
  | 'no_routine'
  | 'too_many_routines'
  | 'no_message'
  | 'no_provider'
  | 'too_many_threads'
  | 'limit_reached'
  | 'budget_exhausted'
  | 'queue_full'
  | 'from_outside'
  | 'too_many'
  | 'always_ask'
  | 'dream_turn';

/** The turn that asks, and what decides whether it may. */
export interface Asking {
  readonly bot: Bot;
  readonly turn: Turn;
  /** Who has to answer. */
  readonly owner: PersonId;
  /**
   * The rules of this owner for the actions that the Bot asks for: for each action and connection at most one
   * for this Bot and one for all.
   */
  readonly rules: readonly Rule[];
  readonly reach: Reach;
}

/** The owner has to say something. */
export function isPending(ask: Ask): boolean {
  return ask.kind === 'question' || ask.step.kind === 'pending';
}

/** What holds when the owner does not answer in time. */
export function defaultOf(question: Question): DefaultAnswer | null {
  return question.answers.kind === 'choice' ? question.answers.default : null;
}

/** @throws {Refused} `wrong_row` when another thread asked. */
export function checkThread(about: About, thread: Thread): void {
  if (about.thread !== thread.id) throw new Refused('wrong_row');
}

/** @throws {Refused} `not_the_owner` when somebody else is asked. */
export function checkOwner(about: About, person: PersonId): void {
  if (about.owner !== person) throw new Refused('not_the_owner');
}

/** Why the owner does not want more work to follow from the running turn. `null` when he does, or when nothing runs. */
export function whyStopped(asking: Asking, thread: Thread): Extract<WhyNot, 'bot_stopped' | 'turn_stopped'> | null {
  const { running } = thread;
  if (!running) return null;
  if (hasStoppedSince(asking.bot, running.since)) return 'bot_stopped';
  return running.cancelling ? 'turn_stopped' : null;
}

/**
 * Opens what can be asked. A refusal of one leaves the others and the result of the turn. The turn still runs in
 * `thread`: when the owner stopped it, no rule approves what it asks for, and no default answers it.
 */
export function openAsks(
  asking: Asking, thread: Thread, root: Root, asks: readonly NewAsk[], now: number,
): { thread: Thread; rows: readonly Row[]; refused: readonly Denied[] } {
  const rows: Row[] = [];
  const refused: Denied[] = [];
  let next = thread;
  for (const ask of asks) {
    const why = whyNotAsk(asking, next, ask);
    if (why) {
      refused.push({ wanted: wantedBy(ask), why });
      continue;
    }
    const opened = openAsk(asking, next, root, ask, now);
    next = withAsk(next, opened.ask);
    rows.push(opened.row);
  }
  return { thread: next, rows, refused };
}

/**
 * Queues the turn that tells the Bot how something it asked for ended, and returns the rows of the turn and of the
 * thread. An open ask keeps a place in the queue, so the turn always fits once the ask is out of `thread`.
 *
 * @throws {Refused} `thread_closed`, `queue_full`.
 */
export function followUp(thread: Thread, about: About, turn: TurnId, source: Source, now: number): readonly Row[] {
  const { root, authority, audience } = about;
  const added = addTurn(thread, { id: turn, root, lane: 'foreground', authority, audience, source, joinsUntil: null }, now);
  return [{ kind: 'turn', row: added.turn }, { kind: 'thread', row: added.thread }];
}

function whyNotAsk({ bot, turn }: Asking, thread: Thread, ask: NewAsk): WhyNot | null {
  if (bot.standing !== 'active') return 'bot_stopped';
  if (isDream(turn)) return 'dream_turn';
  if (!isOpen(thread)) return 'thread_closed';
  if (ask.kind === 'card') {
    if (isMain(thread)) return 'main_thread';
    if (isFromOutside(turn)) return 'from_outside';
    if (ask.proposal.kind === 'rule' && !ask.proposal.action.repeatable) return 'always_ask';
  }
  return canAsk(thread) ? null : 'too_many';
}

function wantedBy(ask: NewAsk): Wanted {
  if (ask.kind === 'question') return { kind: 'question', text: ask.text };
  const { proposal } = ask;
  switch (proposal.kind) {
    case 'action': return { kind: 'action', action: proposal.action.name, summary: proposal.summary };
    case 'rule': return { kind: 'rule', action: proposal.action.name, reason: proposal.reason };
  }
}

function openAsk(asking: Asking, thread: Thread, root: Root, ask: NewAsk, now: number): { ask: Ask; row: Row } {
  const { turn, owner } = asking;
  const about: About = {
    thread: thread.id,
    turn: turn.id,
    root: root.id,
    ofMain: root.ofMain,
    authority: turn.authority,
    audience: turn.audience,
    owner,
  };
  switch (ask.kind) {
    case 'question': {
      const question: Question = { id: ask.id, about, text: ask.text, answers: ask.answers };
      // Nothing more starts by itself for a turn that the owner stopped, so only he can answer.
      const byDefault = whyStopped(asking, thread) === null ? defaultOf(question) : null;
      const expiresAt = byDefault && now + byDefault.afterMs;
      return { ask: { kind: 'question', question: ask.id, root: root.id, expiresAt }, row: { kind: 'question', row: question } };
    }
    case 'card': {
      const card: Card = { id: ask.id, about, digest: ask.digest, proposal: ask.proposal };
      const step = newStep(approvingRule(asking, thread, ask.proposal), now);
      return { ask: { kind: 'card', card: ask.id, root: root.id, step }, row: { kind: 'card', row: card } };
    }
  }
}

/** The rule of the owner that approves the card at once. Only the owner himself allows something for good. */
function approvingRule(asking: Asking, thread: Thread, proposal: Proposal): Rule | null {
  // An owner who stopped the turn wants to see what it still asks for.
  if (proposal.kind === 'rule' || whyStopped(asking, thread)) return null;
  const { action, target } = proposal;
  return asking.rules.find(rule => ruleCovers(rule, { owner: asking.owner, bot: asking.bot.id, action, target })) ?? null;
}
