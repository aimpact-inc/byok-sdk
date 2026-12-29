/** Questions of a Bot to the owner. */
import type { PersonId, QuestionId } from '../ids.js';
import type { About } from './ask.js';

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

/** What the owner can answer. The contract of the result has checked it. */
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
