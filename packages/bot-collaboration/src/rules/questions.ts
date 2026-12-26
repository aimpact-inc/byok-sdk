import { hash } from '@byok-sdk/server/execution-core/canonical';
import { addTurn, json, type Question, type QuestionAnsweredBy, type TurnsState } from './turn.js';
import type { Publish } from './turn.js';
import { botStoppedSince, inactive } from './team.js';

/** Pure K8 state slice read and updated by question answering and expiry (ADR-0082). */
export type QuestionState = TurnsState & {
  readonly questions: Readonly<Record<string, Question>>;
  readonly team: {
    readonly bots: Readonly<Record<string, { readonly archived: boolean; readonly participation?: 'suspended'; readonly stoppedAt?: number; readonly stopEpoch?: number }>>;
  };
};

type SingleChoiceAsk = Extract<Question['value'], { answerKind: 'single_choice' }>;

function questionAskedAt(question: Question): number | undefined {
  if (question.createdAt !== undefined) return question.createdAt;
  if (question.expiresAt !== undefined && question.value.answerKind === 'single_choice' && question.value.expires) {
    return question.expiresAt - question.value.expires.minutes * 60_000;
  }
  return undefined;
}

function expirableQuestion(
  state: Pick<QuestionState, 'threads' | 'turns' | 'team'>,
  question: Question,
): { botId: string; threadId: string; defaultOption: string; expiresAt: number } | undefined {
  if (question.answer !== undefined || question.closed || question.expiresAt === undefined) return undefined;
  const origin = state.turns[question.turnId]!;
  if (state.threads[origin.threadId]!.state !== 'open') return undefined;
  const bot = state.team.bots[origin.botId];
  if (inactive(bot)) return undefined;
  // Settled #14 / GK4B2-010: pre-stop questions never auto-expire to default even after Bot resumes.
  if (botStoppedSince(bot, questionAskedAt(question) ?? origin.createdAt, question.botEpoch ?? origin.botEpoch)) return undefined;
  return {
    botId: origin.botId,
    threadId: origin.threadId,
    defaultOption: (question.value as SingleChoiceAsk).expires!.default,
    expiresAt: question.expiresAt,
  };
}

/**
 * GK4B3-004: withdraws one unanswered open question whose Bot stopped since it was asked,
 * giving it an explicit terminal `closed` (`closedReason: 'bot_stopped'`) disposition that
 * releases its `openAskCountForThread` reservation and publishes a terminal projection atomically.
 */
export function withdrawStoppedQuestion(
  state: Pick<QuestionState, 'turns' | 'team'>,
  question: Question,
  publish?: Publish,
): boolean {
  if (question.answer !== undefined || question.closed) return false;
  const origin = state.turns[question.turnId];
  if (!origin) return false;
  const bot = state.team.bots[origin.botId];
  if (!botStoppedSince(bot, questionAskedAt(question) ?? origin.createdAt, question.botEpoch ?? origin.botEpoch)) {
    return false;
  }
  question.closed = true;
  question.closedReason = 'bot_stopped';
  publish?.(`question:${question.id}:closed`, json(question));
  return true;
}

/**
 * Records an answer on `question` (owner or expiry) and inserts its `answer` Turn in the question's thread. An owner's
 * answer is an owner input: it starts its own root with owner authority. An expiry default continues the Turn that asked,
 * under that Turn's root and authority.
 * Idempotent once answered: a later expiry or retry leaves the first answer intact.
 */
export function recordQuestionAnswer(
  state: TurnsState,
  question: Question,
  answer: string,
  answeredBy: QuestionAnsweredBy,
  now: number,
  publish: Publish,
): boolean {
  if (question.answer !== undefined) return false;
  const origin = state.turns[question.turnId]!;
  question.answer = answer;
  question.answeredBy = answeredBy;
  question.answeredAt = now;
  const turnId = hash(['answer', question.id]);
  const root = answeredBy === 'owner' ? turnId : origin.root;
  addTurn(state, {
    id: turnId,
    root,
    source: 'answer',
    request: JSON.stringify({ question: question.value, answer, answeredBy }),
    botId: origin.botId,
    threadId: origin.threadId,
    authority: answeredBy === 'owner' ? 'owner' : origin.authority ?? 'bot',
  });
  // Settled #15: owner answers on a main-dispatched root keep `ofMain = true` so subsequent work still reports back to main.
  if (answeredBy === 'owner' && state.budgets[origin.root]?.ofMain === true && state.budgets[root]) {
    state.budgets[root]!.ofMain = true;
  }
  publish(`question:${question.id}:answered`, json(question));
  return true;
}

/**
 * Answers every overdue expiring `single_choice` question with its `expires.default`, recording `answeredBy: 'expiry'`,
 * and withdraws pre-stop open questions so their reserved ask slots release atomically (`GK4B3-004`).
 * Runs in `syncHead` (including recovery after Host restart) before Turn freezing so the answer Turn freezes in the same pass.
 */
export function expireQuestions(state: QuestionState, now: number, publish: Publish): string[] {
  const answered: string[] = [];
  for (const question of Object.values(state.questions)) {
    if (withdrawStoppedQuestion(state, question, publish)) continue;
    const expirable = expirableQuestion(state, question);
    if (!expirable || now < expirable.expiresAt) continue;
    if (recordQuestionAnswer(state, question, expirable.defaultOption, 'expiry', now, publish)) {
      answered.push(question.id);
    }
  }
  return answered;
}

/** Due times (epoch ms) of unanswered, unclosed expiring questions whose Bot and thread can take the answer Turn. */
export function questionDue(state: QuestionState): number[] {
  const times: number[] = [];
  for (const question of Object.values(state.questions)) {
    const expirable = expirableQuestion(state, question);
    if (expirable) times.push(expirable.expiresAt);
  }
  return times;
}
