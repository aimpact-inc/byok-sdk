/**
 * The topic bridge domain (#3049): owner controls scoped to one channel topic.
 * The Host handlers live in `src/host/k8/domain.ts`.
 */
import type { BridgeDomain } from '../domain.ts';

export interface TopicMethods {
  /** Sets or clears (`null`) a topic's token budget. Owner only; raising or clearing releases held posts and forwards. */
  'topic.setBudget': { params: { topicId: string; budget: number | null }; result: null };
}

export const TOPIC_DOMAIN = {
  renderer: ['topic.setBudget'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<TopicMethods>;
