/** What a turn answers, as the rules take it. */
import { ByokCoreError } from '@byok-sdk/kernel';
import { type AskUserAction, type BotTurnOutcome, type ConfirmableAction, PayloadError, ResultContract, ResultSchema, type TerminalProjectionSelection, UnknownContract } from '@byok-sdk/wire';
import { type CardId, type ThreadId, type TurnId, cardId, questionId, threadId, turnId } from '../ids.js';
import type { NewAsk } from '../rules/ask.js';
import { UnfitError } from '../rules/decision.js';
import type { Deed } from '../rules/deed.js';
import { toAnswers } from '../rules/question.js';
import { toPrompt } from '../rules/routine.js';
import { toTitle } from '../rules/thread.js';
import type { Message, Turn } from '../rules/turn.js';
import { data, name } from './text.js';

/** What a turn asked for. */
export interface Asked {
  /** What the Bot says about the state of the thread. */
  readonly note: string | null;
  readonly question: Extract<NewAsk, { kind: 'question' }> | null;
  readonly proposals: readonly Proposed[];
  readonly deeds: readonly Deed[];
  /** Requests that name nothing, as text for the next turn of the Bot. */
  readonly unfit: readonly string[];
}

/** An action that the Bot wants, before the Host knows whether it fits. */
export interface Proposed {
  readonly id: CardId;
  readonly action: string;
  /** The id that the Bot named. */
  readonly account: string | null;
  readonly what: ProposedChange;
}

export type ProposedChange =
  /** To do it once. The draft is JSON, byte for byte as the owner sees it and as it is carried out. */
  | { readonly kind: 'action'; readonly summary: string; readonly draft: string }
  /** To allow the action for good. */
  | { readonly kind: 'rule'; readonly reason: string };

/** What the schemas of this package let through. */
type Result = Omit<BotTurnOutcome, 'confirmable_action' | 'propose_rule'> & {
  readonly confirmable_action?: readonly (ConfirmableAction & { readonly account?: string })[];
  readonly propose_rule?: { readonly action: string; readonly account?: string; readonly reason: string };
};

const NOTHING: Asked = Object.freeze({ note: null, question: null, proposals: [], deeds: [], unfit: [] });

/**
 * Reads the result of `turn` after a check against the contract of its own offer. Every new id comes from the
 * turn and the place in the result, so a second reading gives the same ones, and a model cannot choose one.
 *
 * @param document What the device sent as the result. `undefined` asks for nothing.
 * @throws {UnfitError} when the result breaks the contract. The turn failed, and its text stays.
 */
export function readAnswer(turn: Turn, offer: { readonly terminalProjection?: TerminalProjectionSelection }, document: unknown): Asked {
  if (document === undefined) return NOTHING;
  const projection = offer.terminalProjection;
  if (projection?.mode !== 'result-document') throw new UnfitError('the offer asks for no result');
  const admission = contractOf(projection).admit(document);
  if (!admission.ok) throw new UnfitError(admission.mismatches.map(({ pointer, problem }) => `${pointer}: ${problem}`).join('; '));
  const result = admission.document as Result;
  const { deeds, unfit } = deedsOf(turn, result);
  return {
    note: result.status_note ?? null,
    question: result.ask_user === undefined ? null : questionOf(turn.id, result.ask_user),
    proposals: proposalsOf(turn.id, result),
    deeds,
    unfit,
  };
}

/** @throws {UnfitError} when this version does not know the contract, for example of an offer that an older one made. */
function contractOf({ contract, schema }: Extract<TerminalProjectionSelection, { mode: 'result-document' }>): ResultContract {
  try {
    return new ResultContract(contract, new ResultSchema(schema));
  } catch (error) {
    if (error instanceof UnknownContract || error instanceof PayloadError) throw new UnfitError(error.message);
    throw error;
  }
}

function proposalsOf(turn: TurnId, result: Result): readonly Proposed[] {
  const proposals = (result.confirmable_action ?? []).map(({ action, account = null, summary, draft }, index): Proposed =>
    ({ id: cardId(name(turn, 'action', index)), action, account, what: { kind: 'action', summary, draft: JSON.stringify(draft) } }));
  const rule = result.propose_rule;
  if (rule === undefined) return proposals;
  const { action, account = null, reason } = rule;
  return [...proposals, { id: cardId(name(turn, 'rule', 0)), action, account, what: { kind: 'rule', reason } }];
}

function questionOf(turn: TurnId, ask: AskUserAction): Extract<NewAsk, { kind: 'question' }> {
  const question = { kind: 'question', id: questionId(name(turn, 'question', 0)), text: ask.question } as const;
  if (ask.answerKind === 'text') return { ...question, answers: { kind: 'text' } };
  const { options, recommended, undoable, expires } = ask;
  return {
    ...question,
    answers: toAnswers({
      kind: 'choice',
      options: options.map(({ id, label, consequence = null }) => ({ id, label, consequence })),
      recommended,
      undoable,
      default: expires === undefined ? null : { option: expires.default, afterMs: expires.minutes * 60_000 },
    }),
  };
}

function deedsOf(of: Turn, result: Result): { deeds: readonly Deed[]; unfit: readonly string[] } {
  const newThread = (what: string, index: number): ThreadId => threadId(name(of.id, what, index));
  const newTurn = (what: string, index: number): TurnId => turnId(name(of.id, what, index));
  const deeds: Deed[] = [];
  const unfit: string[] = [];
  /** The names that the Bot gave to what it makes here. */
  const made = new Map<string, ThreadId>();
  const named = (id: string): ThreadId => made.get(id) ?? toThreadId(id);

  // A thread is there before something is done with it, and has its model before it has work.
  for (const [index, { localId, title, provider, reason, request }] of (result.open_thread ?? []).entries()) {
    const thread = newThread('thread', index);
    made.set(localId, thread);
    deeds.push({ kind: 'open', thread, turn: newTurn('open', index), title: toTitle(title), provider, reason, request });
  }
  const planned = (result.create_routine ?? []).map(({ localId, schedule, prompt }, index): Deed => {
    const thread = newThread('routine', index);
    made.set(localId, thread);
    return { kind: 'plan', thread, schedule, prompt: toPrompt(prompt) };
  });
  // One that ends makes room for a new one.
  for (const { routineId } of result.cancel_routine ?? []) deeds.push({ kind: 'edit_routine', thread: named(routineId), edit: { kind: 'end' } });
  for (const { routineId, schedule = null, prompt } of result.update_routine ?? []) {
    deeds.push({
      kind: 'edit_routine', thread: named(routineId),
      edit: { kind: 'change', schedule, prompt: prompt === undefined ? null : toPrompt(prompt) },
    });
  }
  deeds.push(...planned);
  for (const { threadId: id, title } of result.retitle_thread ?? []) deeds.push({ kind: 'rename', thread: named(id), title: toTitle(title) });
  for (const { threadId: id, provider, reason } of result.retarget_thread ?? []) {
    deeds.push({ kind: 'retarget', thread: named(id), provider, reason });
  }

  const messageOf = (messageRef: string): string | null => {
    const message = messageAt(of, messageRef);
    if (message === null) unfit.push(data({ messageRef, why: 'the owner sent no message with this number in this turn' }));
    return message?.id ?? null;
  };
  for (const [index, { messageRef, threadId: id, note = null }] of (result.forward_to_thread ?? []).entries()) {
    const message = messageOf(messageRef);
    if (message !== null) deeds.push({ kind: 'forward', thread: named(id), turn: newTurn('forward', index), message, note });
  }
  for (const { messageRef, emoji } of result.react ?? []) {
    const message = messageOf(messageRef);
    if (message !== null) deeds.push({ kind: 'react', turn: of.id, message, emoji });
  }
  for (const [index, { threadId: id, text }] of (result.message_thread ?? []).entries()) {
    deeds.push({ kind: 'message', thread: named(id), turn: newTurn('message', index), text });
  }
  if (result.continue_thread !== undefined) {
    deeds.push({ kind: 'continue', turn: newTurn('continue', 0), request: result.continue_thread.request });
  }
  return { deeds, unfit };
}

/** The schema lets ids through that no thread can have. */
function toThreadId(id: string): ThreadId {
  const unfit = new UnfitError('an id is not one of the state of the Host');
  // It becomes the key of a row, and not every database takes every character.
  if (!/^[\x21-\x7e]+$/u.test(id)) throw unfit;
  try {
    return threadId(id);
  } catch (error) {
    if (error instanceof ByokCoreError) throw unfit;
    throw error;
  }
}

/** A model names a message of its turn by the number that it has there, from 1. */
function messageAt(turn: Turn, messageRef: string): Message | null {
  if (turn.source.kind !== 'owner' || !/^\d+$/u.test(messageRef)) return null;
  return turn.source.messages[Number(messageRef) - 1] ?? null;
}
