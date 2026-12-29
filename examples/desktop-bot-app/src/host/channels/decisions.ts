/** What the owner, a rule or the time decided in a topic, as `store.sqlite` keeps it and the topic shows it. */
import type { CardView, QuestionView, TurnView } from '@byok-sdk/bot-collaboration/next';
import type { DecidedApproval } from '../bots/contract.ts';
import type { TopicDecision, TopicDecisionBy, TopicDecisionKind, TopicDecisionRecord } from '../store/types.ts';

export type { TopicDecision, TopicDecisionBy, TopicDecisionKind, TopicDecisionRecord };

/** The questions and cards of a turn that somebody decided. The rows of the Host keep their ends, so this can be read again at any time. */
export function decisionsOf(topicId: string, botId: string, { questions, cards }: TurnView): TopicDecisionRecord[] {
  const decided = [...questions.map(questionDecision), ...cards.map(cardDecision)];
  return decided.flatMap(decision => (decision === null ? [] : [{ ...decision, topicId, botId }]));
}

type Decided = Omit<TopicDecisionRecord, 'topicId' | 'botId'>;

/** `null` while it is open, and when its thread closed first. */
function questionDecision({ question, end }: QuestionView): Decided | null {
  if (end?.ending.kind !== 'answered') return null;
  const { answer, by } = end.ending;
  const { id, text, answers } = question;
  const base = { id, question: text, by: by === 'owner' ? 'owner' : 'expiry', at: end.at } as const;
  const option = answers.kind === 'choice' ? answers.options.find(candidate => candidate.id === answer) : undefined;
  if (option === undefined) return { ...base, kind: 'text', answer };
  return { ...base, kind: 'choice', answer: option.label, ...(option.consequence === null ? {} : { consequence: option.consequence }) };
}

/** `null` while it is open, and when nobody decided in time. An approved card counts when its action has ended. */
function cardDecision({ card: { id, proposal }, end }: CardView): Decided | null {
  if (end === null || end.ending.kind === 'expired') return null;
  const question = proposal.kind === 'action' ? proposal.summary : proposal.reason;
  if (end.ending.kind === 'rejected') return { id, kind: 'decline', question, answer: 'decline', by: 'owner', at: end.at };
  const { by, at } = end.ending.approval;
  return { id, kind: 'approve', question, answer: 'approve', by: by.kind, at };
}

/** A tool that the owner allowed or refused while a turn of the topic ran. No row of the Host keeps it. */
export function approvalDecision(topicId: string, { bot, turn, approvalId, kind, question, at }: DecidedApproval): TopicDecisionRecord {
  return { id: `${turn}:${approvalId}`, topicId, botId: bot, kind, question, answer: kind, by: 'owner', at };
}
