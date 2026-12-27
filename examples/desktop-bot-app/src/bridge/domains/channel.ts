/**
 * The channel bridge domain (ADR-0080): channels are boards of topics under the Bots in the rail. A channel has no members:
 * the owner calls any Bot into a topic with `@`, and a topic that calls nobody goes to the Main Bot. Each called Bot gets
 * the topic on its `main`, which splits the work into threads, so K8 knows nothing of channels. The Host handlers live in `src/host/k8/domain.ts`.
 */
import type { ChannelSummary, ChannelView, SimilarTopic, TopicView } from '../../host/channels/view.ts';
import type { BridgeDomain } from '../domain.ts';

/** A channel name has at most this many code points, as a thread title (ADR-057 D1). */
export const CHANNEL_NAME_MAX = 80;
/** An announcement has at most this many code points: every called Bot reads it. */
export const CHANNEL_ANNOUNCEMENT_MAX = 1000;
/** A post calls at most this many Bots. */
export const TOPIC_MENTIONS_MAX = 8;
/** A post has at most this many hashtags. */
export const TOPIC_TAGS_MAX = 8;

export interface ChannelMethods {
  /** The channels that are not archived, the most recently active first. */
  'channel.list': { params: undefined; result: ChannelSummary[] };
  /** One channel and its topics: those that need the owner first, then pinned, then the most recently active; archived last. An unknown or archived channel is refused. */
  'channel.view': { params: { channelId: string }; result: ChannelView };
  /** Creates a channel under a renderer-made id (reused on retry) or edits one. */
  'channel.save': { params: { id: string; name: string; announcement?: string }; result: null };
  /** Archives a channel for good with its topics; the threads of the Bots working them close. */
  'channel.archive': { params: { id: string }; result: null };
  /** One topic: the owner's posts, the Bots' replies and calls in time order, and the Bots working it. */
  'channel.topic': { params: { topicId: string }; result: TopicView };
  /**
   * One owner post keyed by the renderer's action id, reused on retry: a new topic in `channelId`, or a follow-up in
   * `topicId`. `mentions` are the Bots it calls; none calls the Bots already working the topic, or else the Main Bot.
   */
  'channel.post': {
    params: { actionId: string; text: string; mentions: string[] } & ({ channelId: string } | { topicId: string });
    result: { topicId: string };
  };
  /** Pins or unpins a topic. */
  'channel.pinTopic': { params: { topicId: string; pinned: boolean }; result: null };
  /** Archives a topic for good; the threads of the Bots working it close. */
  'channel.archiveTopic': { params: { topicId: string }; result: null };
  /** Up to 3 topics of a channel similar to draft `text` (archived included), best match first. */
  'channel.similar': { params: { channelId: string; text: string }; result: SimilarTopic[] };
}

export const CHANNEL_DOMAIN = {
  renderer: ['channel.list', 'channel.view', 'channel.save', 'channel.archive', 'channel.topic', 'channel.post', 'channel.pinTopic', 'channel.archiveTopic', 'channel.similar'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<ChannelMethods>;
