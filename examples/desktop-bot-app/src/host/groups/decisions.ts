/**
 * Per-topic decision log record builders and root expansion (#3049 item 2).
 *
 * Decisions are persisted into `HostStore`'s `topic_decisions` table at the moment K8 records a
 * question answer (`question:*:answered`) or card decision (`card:*`), or when the Host resolves a
 * tool approval. `TopicView.decisions` reads solely from `topic_decisions`, so decisions survive K8
 * root retention without live-ledger derivation.
 */
import type { CollaborationState } from '@byok-sdk/bot-collaboration';
import type { Card } from '@byok-sdk/bot-collaboration/host-kit';
import { hash } from '@byok-sdk/kernel';
import type { TopicDecision, TopicDecisionBy, TopicDecisionKind, TopicDecisionRecord } from '../store/types.ts';

export type { TopicDecision, TopicDecisionBy, TopicDecisionKind, TopicDecisionRecord };

type Question = CollaborationState['questions'][string];

/**
 * Expands each Bot's topic roots through answered questions on any thread of that Bot
 * (including child threads opened under the topic), so chained questions, confirmation cards,
 * tool approvals, and budget accounting inside an `answer` continuation stay under the topic.
 */
export function expandTopicRoots(
  state: Pick<CollaborationState, 'turns' | 'questions'>,
  rootsByBot: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const expanded = new Map<string, Set<string>>();
  for (const [botId, roots] of rootsByBot) expanded.set(botId, new Set(roots));
  let grew = true;
  while (grew) {
    grew = false;
    for (const question of Object.values(state.questions)) {
      if (question.answer === undefined) continue;
      const origin = state.turns[question.turnId];
      if (!origin) continue;
      const roots = expanded.get(origin.botId);
      if (!roots?.has(origin.root)) continue;
      const answerRoot = hash(['answer', question.id]);
      if (!roots.has(answerRoot)) {
        roots.add(answerRoot);
        grew = true;
      }
    }
  }
  return expanded;
}

/** Projects a K8 `question:<id>:answered` outbox value into a `topic_decisions` row. */
export function questionDecisionRecord(
  topicId: string,
  botId: string,
  question: Question,
): TopicDecisionRecord {
  const answer = question.answer!;
  const at = question.answeredAt!;
  const by = question.answeredBy!;
  if (question.value.answerKind === 'single_choice') {
    const option = question.value.options.find(candidate => candidate.id === answer)!;
    return {
      id: question.id,
      topicId,
      botId,
      kind: 'choice',
      question: question.value.question,
      answer: option.label,
      by,
      ...(option.consequence === undefined ? {} : { consequence: option.consequence }),
      at,
    };
  }
  return {
    id: question.id,
    topicId,
    botId,
    kind: 'text',
    question: question.value.question,
    answer,
    by,
    at,
  };
}

/** Projects a confirmed or rejected K8 `card:*` outbox value into a `topic_decisions` row. */
export function cardDecisionRecord(
  topicId: string,
  botId: string,
  card: Card,
): TopicDecisionRecord | undefined {
  if (card.state !== 'confirmed' && card.state !== 'rejected') return undefined;
  const kind = card.state === 'confirmed' ? 'approve' : 'decline';
  return {
    id: card.id,
    topicId,
    botId,
    kind,
    question: card.action.summary,
    answer: kind,
    by: card.state === 'confirmed' ? card.confirmedBy! : 'owner',
    at: card.decidedAt!,
  };
}

/** Projects a resolved tool approval into a `topic_decisions` row. */
export function toolApprovalDecisionRecord(
  topicId: string,
  botId: string,
  input: {
    readonly taskId: string;
    readonly approvalId: string;
    readonly kind: 'approve' | 'decline';
    readonly question: string;
    readonly at: number;
  },
): TopicDecisionRecord {
  return {
    id: `${input.taskId}:${input.approvalId}`,
    topicId,
    botId,
    kind: input.kind,
    question: input.question,
    answer: input.kind,
    by: 'owner',
    at: input.at,
  };
}
