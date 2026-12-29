/** Questions of a Bot to the owner. */
import type { PersonId, QuestionId } from '../ids.js';
import { type About, checkOwner, checkThread, followUp } from './ask.js';
import { type Bot, checkTakesWork, hasStoppedSince } from './bot.js';
import { newRoot } from './budget.js';
import { type Decision, Refused, type Row, UnfitError, commit, unchanged } from './decision.js';
import type { CommandOf } from './index.js';
import { yieldDream } from './running.js';
import { type ThreadChange, checkBot, dropDefault, questionIn, settleQuestion } from './thread.js';

/** The shortest and the longest time that the owner has before a {@link DefaultAnswer} holds. */
export const DEFAULT_ANSWER_MIN_MS = 5 * 60 * 1000;
export const DEFAULT_ANSWER_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What the Bot asked. It is written once. The thread row says whether it is open, and {@link QuestionEnd} how
 * it ended.
 */
export interface Question {
  readonly id: QuestionId;
  readonly about: About;
  readonly text: string;
  readonly answers: Answers;
}

/** What the owner can answer. {@link toAnswers} has checked it. */
export type Answers =
  /** Any text that is not blank. */
  | { readonly kind: 'text' }
  /** One of the options. There are at least two, each with its own id. */
  | {
    readonly kind: 'choice';
    readonly options: readonly AnswerOption[];
    /** The id of the option that the Bot would take. */
    readonly recommended: string;
    /** The owner can take the choice back after it took effect. */
    readonly undoable: boolean;
    readonly default: DefaultAnswer | null;
  };

export interface AnswerOption {
  readonly id: string;
  readonly label: string;
  readonly consequence: string | null;
}

/** The option that holds when the owner does not answer in time. */
export interface DefaultAnswer {
  /** The id of the option. */
  readonly option: string;
  /** {@link DEFAULT_ANSWER_MIN_MS} to {@link DEFAULT_ANSWER_MAX_MS}. */
  readonly afterMs: number;
}

/** How a question ended. It is written once. */
export interface QuestionEnd {
  readonly question: QuestionId;
  readonly at: number;
  readonly ending: QuestionEnding;
}

export type QuestionEnding =
  /** `answer` is the text, or the id of the option. */
  | { readonly kind: 'answered'; readonly answer: string; readonly by: Answerer }
  /** The thread closed first. */
  | { readonly kind: 'closed' };

/** `default`: nobody answered in time. The Bot chose this answer itself when it asked. */
export type Answerer = 'owner' | 'default';

/** What happens to an open question. */
export type OnQuestion =
  | {
    readonly kind: 'answer';
    readonly by: PersonId;
    readonly answer: string;
    /** The end of the question, when the thread does not list it any more. */
    readonly end: QuestionEnd | null;
  }
  /**
   * Takes the default when its time has come. A question from before a stop of the Bot waits for the owner
   * instead.
   */
  | { readonly kind: 'expire' };

/** @throws {UnfitError} when the options, the recommended one or the default do not fit what {@link Answers} says. */
export function toAnswers(answers: Answers): Answers {
  if (answers.kind === 'text') return answers;
  const { options, recommended, default: byDefault } = answers;
  const ids = new Set(options.map(option => option.id));
  if (options.length < 2 || ids.size !== options.length) throw new UnfitError('options is not valid');
  if (!ids.has(recommended)) throw new UnfitError('recommended is not valid');
  if (byDefault) {
    const { option, afterMs } = byDefault;
    const isInTime = Number.isSafeInteger(afterMs) && afterMs >= DEFAULT_ANSWER_MIN_MS && afterMs <= DEFAULT_ANSWER_MAX_MS;
    if (!ids.has(option) || !isInTime) throw new UnfitError('default is not valid');
  }
  return answers;
}

/** What holds when the owner does not answer in time. */
export function defaultOf(question: Question): DefaultAnswer | null {
  return question.answers.kind === 'choice' ? question.answers.default : null;
}

/** Answers the command `question`. */
export function decideQuestion(command: CommandOf<'question'>, now: number): Decision {
  const { bot, thread, question, step } = command;
  checkBot(thread, bot.id);
  checkThread(question.about, thread);
  switch (step.kind) {
    case 'answer': return answerQuestion(command, step, now);
    case 'expire': return expireQuestion(command, now);
  }
}

function answerQuestion(command: CommandOf<'question'>, step: Extract<OnQuestion, { kind: 'answer' }>, now: number): Decision {
  const { bot, thread, question } = command;
  const { by, answer, end } = step;
  checkOwner(question.about, by);
  const ask = questionIn(thread, question.id);
  if (!ask) return repeatedAnswer(question, answer, end);
  const { expiresAt } = ask;
  if (expiresAt !== null && expiresAt <= now && !isFromBeforeStop(question, bot, expiresAt)) throw new Refused('too_late');
  if (!accepts(question, answer)) throw new Refused('invalid_answer');
  checkTakesWork(bot);
  // The owner speaks, so the answer starts a root like any other message.
  const about: About = { ...question.about, root: command.new, authority: 'owner' };
  const root = newRoot(command.new, about.ofMain, about.audience);
  return endQuestion(command, yieldDream(thread), about, { kind: 'answered', answer, by: 'owner' }, [{ kind: 'root', row: root }], now);
}

function expireQuestion(command: CommandOf<'question'>, now: number): Decision {
  const { bot, thread, question } = command;
  const expiresAt = questionIn(thread, question.id)?.expiresAt ?? null;
  if (expiresAt === null || expiresAt > now) throw new Refused('not_due');
  if (isFromBeforeStop(question, bot, expiresAt)) return commit([{ kind: 'thread', row: dropDefault(thread, question.id) }]);
  const byDefault = defaultOf(question);
  if (!byDefault) throw new Refused('wrong_row');
  checkTakesWork(bot);
  // The Bot chose the default itself. So the answer carries no more than the turn that asked: the same authority
  // and the same budget.
  return endQuestion(command, { thread, effects: [] }, question.about, { kind: 'answered', answer: byDefault.option, by: 'default' }, [], now);
}

/** The answer to a question that has ended. */
function repeatedAnswer(question: Question, answer: string, end: QuestionEnd | null): Decision {
  if (end?.question !== question.id) throw new Refused('wrong_row');
  if (end.ending.kind === 'closed') throw new Refused('thread_closed');
  if (end.ending.answer !== answer) throw new Refused('already_answered');
  return unchanged();
}

/** `change` is what the command did to the thread before. `rows` go before the others. */
function endQuestion(
  { question, new: turn }: CommandOf<'question'>, { thread, effects }: Pick<ThreadChange, 'thread' | 'effects'>, about: About,
  ending: QuestionEnding, rows: readonly Row[], now: number,
): Decision {
  const end: QuestionEnd = { question: question.id, at: now, ending };
  const next = settleQuestion(thread, question.id);
  const follows = followUp(next, about, turn, { kind: 'answer', question: question.id }, now);
  return commit([...rows, { kind: 'question_end', row: end }, ...follows], { kind: 'turn', turn }, effects);
}

/**
 * The Bot stopped after it asked. Work from before a stop does not go on by itself, so only the owner can still
 * answer.
 */
function isFromBeforeStop(question: Question, bot: Bot, expiresAt: number): boolean {
  const byDefault = defaultOf(question);
  return byDefault !== null && hasStoppedSince(bot, expiresAt - byDefault.afterMs);
}

function accepts({ answers }: Question, answer: string): boolean {
  switch (answers.kind) {
    case 'text': return answer.trim() !== '';
    case 'choice': return answers.options.some(option => option.id === answer);
  }
}
