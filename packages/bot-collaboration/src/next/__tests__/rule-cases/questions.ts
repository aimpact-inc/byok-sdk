/** What a Bot asks of its owner with a result, and what becomes of the questions. */
import { cardId, questionId, turnId } from '../../ids.js';
import {
  type ActionKind, type Answers, type Ask, type Decision, type NewAsk, type OnQuestion, type Question, type QuestionEnd, Refused, type Rule,
  UnfitError, asksOf,
} from '../../rules/index.js';
import { toAnswers } from '../../rules/question.js';
import { questionDueAt } from '../../rules/thread.js';
import { ask, endOfRun, endedWith, mustAsk, success, theOne, written } from '../support/asked.js';
import {
  type AskedRow, type Compare, type Comparison, type QuestionRow, type Recorded, type State, type Table, rowOf, rowsOf, words,
} from '../support/recorded.js';
import { OWNER, askingTurn, newBot, rootOf, threadOf } from '../support/rows.js';
import { aboutOf, cardWords, stepWords } from './cards.js';

/** `null` for choices that are not valid. */
export function answersOf(asked: AskedRow): Answers | null {
  if (asked.answerKind === 'text') return { kind: 'text' };
  const { options = [], recommended, undoable, expires } = asked;
  // The type has no choice without these two.
  if (recommended === undefined || undoable === undefined) return null;
  try {
    return toAnswers({
      kind: 'choice',
      options: options.map(({ id, label, consequence = null }) => ({ id, label, consequence })),
      recommended,
      undoable,
      default: expires ? { option: expires.default, afterMs: expires.minutes * 60_000 } : null,
    });
  } catch (unfit) {
    if (unfit instanceof UnfitError) return null;
    throw unfit;
  }
}

/** Asks about one question of a state, and says what became of it. */
function onQuestion(
  state: State, row: QuestionRow, isActive: boolean, stepOf: (end: QuestionEnd | null) => OnQuestion, now: number,
): string | Refused {
  const turn = rowOf(state.turns, row.turnId);
  const answers = answersOf(row.value);
  if (!answers) throw new Error('the question is not valid');
  const question: Question = { id: questionId(row.id), about: aboutOf(turn), text: row.value.question, answers };
  const end: QuestionEnd | null = row.answer === undefined
    ? null
    : { question: question.id, at: 0, ending: { kind: 'answered', answer: row.answer, by: 'owner' } };
  const answer = ask({
    kind: 'question', bot: newBot(isActive ? 'active' : 'suspended'), thread: threadOf(state, turn.threadId), question, new: turnId('new'),
    step: stepOf(end),
  }, now);
  return answer instanceof Refused ? answer : answered(answer);
}

function answered(decision: Decision): string {
  if (written(decision, 'question_end').length === 0) return 'no change';
  const { ending } = theOne(decision, 'question_end');
  if (ending.kind !== 'answered') throw new Error(`the question is ${ending.kind}`);
  const turn = theOne(decision, 'turn');
  return answerWords(ending.answer, ending.by === 'default' ? 'expiry' : 'owner', turn.root === turn.id, turn.authority);
}

function answerWords(answer: string, by: string, isOwnRoot: boolean, authority: string): string {
  return `${answer} by ${by}, ${isOwnRoot ? 'own' : 'same'} root, ${authority}`;
}

function recordedAnswer({ before, after }: Pick<Recorded, 'before' | 'after'>, id: string): string {
  const row = rowOf(after.questions, id);
  if (row.answer === undefined || row.answer === before.questions?.[id]?.answer) return 'no change';
  const { threadId } = rowOf(after.turns, row.turnId);
  const turn = rowsOf(after.turns).find(each => before.turns?.[each.id] === undefined && each.source === 'answer' && each.threadId === threadId);
  if (!turn) throw new Error('no turn brings the answer');
  return answerWords(row.answer, row.answeredBy ?? '', turn.root === turn.id, turn.authority);
}

export interface AnswerCommand { readonly kind: 'answer'; readonly questionId: string; readonly answer: string }

export function answerQuestion(
  recorded: Pick<Recorded, 'before' | 'after' | 'error'>, { questionId: id, answer }: Omit<AnswerCommand, 'kind'>, now: number,
): Comparison {
  return {
    recorded: () => recorded.error === undefined ? recordedAnswer(recorded, id) : 'refused',
    here: () => {
      const row = rowOf(recorded.before.questions, id);
      const became = onQuestion(recorded.before, row, true, end => ({ kind: 'answer', by: OWNER, answer, end }), now);
      return became instanceof Refused ? 'refused' : became;
    },
  };
}

function recordAnswer(recorded: Recorded<{ readonly question: string; readonly answer: string; readonly now: number }>): Comparison {
  const { question, answer, now } = recorded.args;
  return answerQuestion(recorded, { questionId: question, answer }, now);
}

interface ActiveArgs { readonly active: readonly string[] }

function isOfActiveBot({ args, before }: Recorded<ActiveArgs>, { turnId: turn }: QuestionRow): boolean {
  return args.active.includes(rowOf(before.turns, turn).botId);
}

function expireAll(recorded: Recorded<ActiveArgs & { readonly now: number }>): Comparison {
  const questions = rowsOf(recorded.before.questions);
  const changes = (each: readonly string[]) => words(each.filter(became => became !== 'no change'));
  return {
    recorded: () => changes(questions.map(({ id }) => recordedAnswer(recorded, id))),
    here: () => changes(questions.map(row => {
      const became = onQuestion(recorded.before, row, isOfActiveBot(recorded, row), () => ({ kind: 'expire' }), recorded.args.now);
      return became instanceof Refused ? 'no change' : became;
    })),
  };
}

function allDue(recorded: Recorded<ActiveArgs, readonly number[]>): Comparison {
  const { before, result } = recorded;
  const sorted = (times: readonly number[]) => words([...times].sort((one, other) => one - other));
  return {
    recorded: () => sorted(result),
    here: () => sorted(rowsOf(before.questions).filter(row => isOfActiveBot(recorded, row)).flatMap(row => {
      const alone: State = { ...before, cards: {}, questions: { [row.id]: row } };
      return questionDueAt(threadOf(alone, rowOf(before.turns, row.turnId).threadId)) ?? [];
    })),
  };
}

interface AskArgs {
  readonly turn: string;
  readonly now: number;
  readonly active: boolean;
  /** The rule of the owner that the Host found. */
  readonly rule?: string;
  readonly ask_user?: AskedRow;
  readonly confirmable_action?: readonly { readonly action: string; readonly summary: string; readonly draft: object }[];
  readonly propose_rule?: { readonly action: string; readonly reason: string };
}

const ASKED = ['ask_user', 'confirmable_action', 'propose_rule'];

function askOwner({ args, before, after, error }: Recorded<AskArgs>): Comparison {
  const turn = rowOf(before.turns, args.turn);
  return {
    recorded: () => {
      if (error !== undefined) return 'not valid';
      const isNew = (table: Table<unknown> | undefined) => ({ id }: { readonly id: string }) => table?.[id] === undefined;
      const denied = rowsOf(after.rejected).filter(({ action }) => ASKED.includes(action))
        .map(({ reason }) => `no ${reason.startsWith('Coordinator main Turn') ? 'main_thread' : reason}`);
      return words([
        ...rowsOf(after.questions).filter(isNew(before.questions)).map(({ expiresAt }) => words('question', expiresAt)),
        ...rowsOf(after.cards).filter(isNew(before.cards)).map(card => words(card.action.action, cardWords(card))),
        ...denied,
      ].sort());
    },
    here: () => {
      const asks = newAsks(args);
      if (!asks) return 'not valid';
      const thread = threadOf(before, turn.threadId, { submitted: { [turn.id]: true } });
      const decision = mustAsk(endOfRun(thread, endedWith(success({ asks })), {
        bot: newBot(args.active ? 'active' : 'archived'),
        root: rootOf(turn.root),
        turn: { ...askingTurn(turn.id, turn.root), authority: turn.authority },
        rules: args.rule === undefined ? [] : rulesFor(args),
      }), args.now);
      const cards = written(decision, 'card');
      const open = (each: Ask): string => {
        if (each.kind === 'question') return words('question', each.expiresAt);
        const proposal = cards.find(({ id }) => id === each.card)?.proposal;
        return words(proposal?.kind === 'action' ? proposal.action.name : 'propose_rule', stepWords(each.step));
      };
      return words([
        ...asksOf(theOne(decision, 'thread')).map(open),
        ...written(decision, 'turn_end').flatMap(end => end.refused.map(({ why }) => `no ${why}`)),
      ].sort());
    },
  };
}

function kindOf(name: string): ActionKind {
  return { name, contract: '1', repeatable: true };
}

/** `null` for a question that is not valid. */
function newAsks({ ask_user: asked, confirmable_action: actions = [], propose_rule: proposed }: AskArgs): readonly NewAsk[] | null {
  const answers = asked && answersOf(asked);
  if (answers === null) return null;
  return [
    ...asked && answers ? [{ kind: 'question', id: questionId('question'), text: asked.question, answers } as const] : [],
    ...actions.map(({ action, summary, draft }, place): NewAsk => ({
      kind: 'card',
      id: cardId(`card ${place}`),
      digest: 'digest',
      proposal: { kind: 'action', action: kindOf(action), target: { kind: 'no_account' }, summary, draft: JSON.stringify(draft) },
    })),
    ...proposed ? [{
      kind: 'card',
      id: cardId('rule'),
      digest: 'digest',
      proposal: { kind: 'rule', action: kindOf(proposed.action), target: { kind: 'no_account' }, reason: proposed.reason },
    } as const] : [],
  ];
}

/** The rule in the recording covers any action. Here one for each action that the turn names shows who asks for it. */
function rulesFor({ confirmable_action: actions = [], propose_rule: proposed }: AskArgs): readonly Rule[] {
  return [...actions, ...proposed ? [proposed] : []].map(({ action }) => (
    { owner: OWNER, scope: { kind: 'all' }, action, target: { kind: 'no_account' }, allowed: '1', changedAt: 0 }
  ));
}

export const QUESTIONS: Table<Compare> = {
  applyTurnOutcome: askOwner,
  expireQuestions: expireAll,
  questionDue: allDue,
  recordQuestionAnswer: recordAnswer,
};
