/** What the owner sets for one topic of a channel. The handlers are in `src/host/channels/service.ts`. */
import type { BridgeDomain } from '../domain.ts';

export interface TopicMethods {
  /** Sets or clears (`null`) a topic's token budget. Owner only; raising or clearing releases the posts that wait. */
  'topic.setBudget': { params: { topicId: string; budget: number | null }; result: null };
}

export const TOPIC_DOMAIN = {
  renderer: ['topic.setBudget'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<TopicMethods>;
