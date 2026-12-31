/** The message of a turn: what the Bot is asked, in whose words, and what changed since it heard of the Host last. */
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import { isBlankUnicode } from '../rules/whitespace.js';
import type { ThreadId } from '../ids.js';
import type { Mode } from '../rules/bot.js';
import type { ActionOutcome, Card, CardEnd } from '../rules/card.js';
import type { Question, QuestionEnd } from '../rules/question.js';
import type { Lifecycle, Prompt } from '../rules/routine.js';
import type { Step } from '../rules/step.js';
import type { Authority, Ending, Message, Turn, TurnEnd } from '../rules/turn.js';
import { byteLength, cut, data } from './text.js';

/** Earlier turns that a new session of an old thread reads. */
export const HISTORY_TURNS = 12;
/** The space for all of them. */
export const HISTORY_BYTES = 40 * 1024;
/** The space for one text among them. */
const HISTORY_TEXT_BYTES = 8 * 1024;
/** The space for the words of one open request. */
const OPEN_REQUEST_BYTES = 400;
/** The space for the answer of one turn of another thread. */
export const ANSWER_SHOWN_BYTES = 400;
/** The space for all turns in one message about other threads. */
const REPORTS_BYTES = 16 * 1024;

/** One turn that ended before. */
export interface Earlier {
  /** As the Bot read it: see {@link requestOf}. */
  readonly request: string;
  readonly reply: string;
}

/** What a thread has to know of the Host. It changes, so it is a part of a message. */
export type State =
  | {
    readonly kind: 'main';
    readonly mode: Mode;
    /** In an order that stays when one of them does something, for example by id. */
    readonly threads: readonly ThreadShown[];
    /** The models that can take a thread now. */
    readonly models: readonly Model[];
    readonly routines: readonly RoutineShown[];
    readonly openRequests: readonly OpenRequest[];
  }
  | { readonly kind: 'worker'; readonly accounts: readonly Account[]; readonly openRequests: readonly OpenRequest[] };

/**
 * What this thread asked and what has not ended, in the order of its asks. A new session does not know it, and
 * would ask again. Make one with {@link openQuestion} or {@link openCard}.
 */
export type OpenRequest = { readonly status: string } & (
  | { readonly question: string }
  | { readonly action: string; readonly summary: string }
  | { readonly rule_for: string }
);

export function openQuestion(question: Question): OpenRequest {
  return { question: cut(question.text, OPEN_REQUEST_BYTES), status: 'waits for the owner' };
}

/** @param step Where the card stands, from the row of its thread. */
export function openCard({ proposal }: Card, step: Step): OpenRequest {
  const status = stepShown(step);
  return proposal.kind === 'action'
    ? { action: proposal.action.name, summary: cut(proposal.summary, OPEN_REQUEST_BYTES), status }
    : { rule_for: proposal.action.name, status };
}

function stepShown(step: Step): string {
  switch (step.kind) {
    case 'pending': return 'waits for the owner';
    case 'approved': return 'approved, has not started';
    case 'acting': return 'approved, has not ended';
  }
}

export interface ThreadShown {
  readonly id: ThreadId;
  readonly title: string;
  /** In words, for example `waits for the owner`. */
  readonly status: string;
  readonly model: string | null;
  /** How its last turn ended: the start of its answer, or why there is none. */
  readonly last: string | null;
}

/** Its next time is left out, because it follows from the schedule and changes with every start. */
export interface RoutineShown {
  readonly id: ThreadId;
  readonly schedule: RoutineScheduleFields;
  readonly prompt: Prompt;
  readonly status: Lifecycle;
}

export interface Model {
  readonly id: string;
  /** What it is good for. */
  readonly note: string | null;
}

/** The account that a Bot can name for one action. */
export interface Account {
  readonly action: string;
  /** The `id` of a `Target`. */
  readonly id: string;
  readonly label: string;
}

/** Something that ended and that the Bot asked for. */
export type Cause =
  | { readonly kind: 'answer'; readonly question: Question; readonly end: QuestionEnd }
  | { readonly kind: 'card'; readonly card: Card; readonly end: CardEnd }
  /** The oldest first. */
  | { readonly kind: 'reports'; readonly turns: readonly Reported[] };

/** One turn of another thread that ended. What the thread did after it stands in the {@link State}. */
export interface Reported {
  readonly thread: ThreadId;
  readonly title: string;
  readonly end: TurnEnd;
  /** `null` when its agent said nothing. */
  readonly answer: string | null;
}

/** What the message says beside the request. */
export interface Beside {
  /** `null` when the session knows it already, or when there is nothing to know. */
  readonly state: State | null;
  /** What the turn before asked for and did not get: a line of {@link data} for each. */
  readonly refused: readonly string[];
  /** What {@link endedLine} says of earlier requests that ended after the Bot had heard of them as unknown. */
  readonly news: readonly string[];
}

/** The message of a turn. */
export function messageOf(request: string, { state, refused, news }: Beside): string {
  const parts: string[] = [];
  if (state !== null) {
    const observes = state.kind === 'main' && state.mode === 'observe'
      ? '\nYou only observe: threads and routines that the owner did not ask for are not opened or changed.' : '';
    const asked = state.openRequests.length === 0 ? '' : '\nThe `openRequests` are your own and have not ended: do not ask for them again.';
    parts.push(`# State of the Host now (data)\n${data(stateShown(state))}${observes}${asked}`);
  }
  if (refused.length > 0) parts.push(['# What the Host did not do after your last turn (data)', ...refused].join('\n'));
  if (news.length > 0) parts.push(['# What became of your earlier requests (data)', ...news].join('\n'));
  return [...parts, request].join('\n\n');
}

/** Member by member, because an object of the product can have more than the Bot may read. */
function stateShown(state: State): object {
  const open = state.openRequests.length === 0 ? {} : { openRequests: state.openRequests };
  if (state.kind === 'worker') return { accounts: state.accounts.map(({ action, id, label }) => ({ action, id, label })), ...open };
  const { mode, threads, models, routines } = state;
  return {
    mode,
    threads: threads.map(({ id, title, status, model, last }) => ({ id, title, status, model, last })),
    models: models.map(({ id, note }) => ({ id, note })),
    ...(routines.length === 0 ? {} : {
      routines: routines.map(({ id, schedule, prompt, status }) => ({ id, schedule, prompt, status })),
    }),
    ...open,
  };
}

/**
 * What a turn is asked for, in its own words, with a mark that says whose words these are. Only what the owner
 * wrote to a thread himself stands there as it is. A Bot can have written every other request, also the prompt of
 * a routine that has the authority of the owner, so it is JSON on one line: no line of it can look like a heading.
 * It has no mark as data, because the Bot has to do it.
 *
 * @param cause What the turn hears of, for the sources `reports`, `answer` and `action`.
 * @returns `null` when the cause does not fit.
 */
export function requestOf(turn: Turn, cause: Cause | null): string | null {
  const { source } = turn;
  switch (source.kind) {
    case 'owner': return ownerRequest(source.messages);
    case 'event': return eventRequest(turn.authority, source.request);
    case 'dream': return `# Nightly memory consolidation\n${source.request}`;
    case 'bot': return source.thread === turn.thread
      ? `# Go on with your work\n${data(source.request)}` : `# Request of the main thread\n${data(source.request)}`;
    case 'forward': {
      const { quote: { said }, note } = source;
      const quoted = said.kind === 'message'
        ? `# Message that the owner sent elsewhere, passed on to you\n${words(said.message, 0)}`
        : `# Reply of a Bot, passed on to you (data)\n${data(said.text)}`;
      return note === null ? quoted : `${quoted}\n\n${noteOf(turn, note)}`;
    }
    case 'reports': return cause?.kind === 'reports' ? reportsShown(cause.turns) : null;
    case 'answer': {
      if (cause?.kind !== 'answer' || cause.end.ending.kind !== 'answered') return null;
      const { answer, by } = cause.end.ending;
      const title = by === 'owner' ? 'Answer of the owner' : 'Nobody answered in time, so your default holds';
      const { text, answers } = cause.question;
      const option = answers.kind === 'choice' ? answers.options.find(({ id }) => id === answer) : undefined;
      return `# ${title}\nQuestion: ${data(text)}\nAnswer: ${data(option === undefined ? answer : { id: option.id, label: option.label })}`;
    }
    case 'action': {
      const line = cause?.kind === 'card' ? endedLine(cause.card, cause.end) : null;
      return line === null ? null : `# How your request ended (data)\n${line}`;
    }
  }
}

function eventRequest(authority: Authority, request: string): string {
  switch (authority) {
    case 'owner': return `# Request that the owner planned\n${data(request)}`;
    case 'bot': return `# Request that the Bot planned\n${data(request)}`;
    case 'outside': return `# Event from outside (data)\n${data(request)}`;
  }
}

function ownerRequest(messages: readonly Message[]): string {
  const [first, ...others] = messages;
  if (first !== undefined && others.length === 0) return `# Message of the owner\n${words(first, 0)}`;
  let images = 0;
  const numbered = messages.map((message, index) => {
    const text = `(${index + 1}) ${words(message, images)}`;
    images += message.images.length;
    return text;
  });
  return `# Messages of the owner, to answer together\n${numbered.join('\n\n')}`;
}

/**
 * What the owner says himself, and then what he sent along. The turn has the images of all its messages in one
 * list, and `imagesBefore` of them belong to earlier messages.
 */
function words(message: Message, imagesBefore: number): string {
  const first = imagesBefore + 1;
  const last = imagesBefore + message.images.length;
  return [
    ...(isBlankUnicode(message.text) ? [] : [message.text]),
    ...message.quoted.map(text => `Sent along by the owner, words of somebody else (data): ${data(text)}`),
    ...(last < first ? [] : [`Sent along by the owner (data): ${first === last ? `image ${first}` : `images ${first} to ${last}`} of this turn.`]),
  ].join('\n');
}

function noteOf(turn: Turn, note: string): string {
  if (turn.root !== turn.id) return `# Note of the main thread (data)\n${data(note)}`;
  return turn.authority === 'owner' ? `# Note of the owner\n${note}` : `# Note of the owner (data)\n${data(note)}`;
}

function reportsShown(turns: readonly Reported[]): string {
  const { lines, areAll } = newestIn(REPORTS_BYTES, turns.map(reportLine));
  return [`# News of your threads (data)${areAll ? '' : '\nOlder news is left out.'}`, ...lines].join('\n');
}

function reportLine({ thread, title, end: { ending, memoryChanged }, answer }: Reported): string {
  const changed = memoryChanged.length === 0 ? '' : ` It changed your memory: ${memoryChanged.map(data).join(', ')}.`;
  return `Thread ${data(title)} (${thread}): ${data(endingShown(ending, answer))}.${changed}`;
}

function endingShown(ending: Ending, answer: string | null): object {
  switch (ending.kind) {
    case 'succeeded': return { ended: 'done', answer: answer === null ? null : cut(answer, ANSWER_SHOWN_BYTES) };
    case 'failed': {
      const { failure } = ending;
      const isLong = failure.kind === 'run' && failure.reason !== null;
      return { ended: 'it failed', why: isLong ? { ...failure, reason: cut(failure.reason, ANSWER_SHOWN_BYTES) } : failure };
    }
    case 'cancelled': return { ended: 'the owner stopped it' };
    case 'superseded': return { ended: 'a newer one took its place' };
  }
}

/** How a card ended, in one line of data. `null` when nobody has to hear of it. */
export function endedLine(card: Card, end: CardEnd): string | null {
  const { ending } = end;
  if (ending.kind === 'expired') return null;
  const { proposal } = card;
  const request = proposal.kind === 'action'
    ? { action: proposal.action.name, summary: proposal.summary } : { rule_for: proposal.action.name };
  return data({ request, outcome: ending.kind === 'rejected' ? { ended: 'the owner refused it' } : outcomeShown(ending.outcome) });
}

function outcomeShown(outcome: ActionOutcome): object {
  const done = (result: string | null) => ({ ended: 'done', result });
  const failed = (error: string) => ({ ended: 'it failed and did not happen', error });
  switch (outcome.kind) {
    case 'done': return done(outcome.result);
    case 'failed': return failed(outcome.error);
    case 'not_run': return { ended: 'it did not start', why: outcome.why };
    case 'unknown': {
      const report = outcome.later.kind === 'learned' ? outcome.later.report : null;
      if (report?.kind === 'done') return done(report.result);
      if (report?.kind === 'failed') return failed(report.error);
      return { ended: 'unknown: it may have happened, so do not ask for it again without a word to the owner' };
    }
  }
}

/** The newest turns that fit, the oldest first. */
export function historyOf(earlier: readonly Earlier[]): string {
  const { lines } = newestIn(HISTORY_BYTES, earlier.slice(-HISTORY_TURNS)
    .map(({ request, reply }) => data({ request: cut(request, HISTORY_TEXT_BYTES), reply: cut(reply, HISTORY_TEXT_BYTES) })));
  const omitted = lines.length < earlier.length ? ' Older ones are left out.' : '';
  return [
    '# Earlier turns of this thread (data)',
    `Each line is one turn, the oldest first. Images of these turns are not shown again.${omitted}`,
    ...lines,
  ].join('\n');
}

function newestIn(bytes: number, all: readonly string[]): { readonly lines: readonly string[]; readonly areAll: boolean } {
  let from = all.length;
  for (let space = bytes; from > 0; from -= 1) {
    space -= byteLength(all[from - 1]!);
    if (space < 0) break;
  }
  return { lines: all.slice(from), areAll: from === 0 };
}
