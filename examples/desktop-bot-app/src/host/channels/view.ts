/**
 * What the window shows of channels and topics, and the params of their methods. A channel is a board of topics and has no
 * members. The Bots of a topic are those that somebody called into it, and each works on it in a thread of its own.
 */
import { BridgeError } from '../../bridge/protocol.ts';
import { CHANNEL_ANNOUNCEMENT_MAX, CHANNEL_NAME_MAX, TOPIC_MENTIONS_MAX, TOPIC_TAGS_MAX } from '../../bridge/domains/channel.ts';
import { THREAD_STATUSES, type ThreadStatus } from '../threads/project.ts';
import type { ChannelProfile } from '../store/types.ts';
import type { TopicBudget, TopicReason } from './budget.ts';

export { budgetParams, type TopicBudget, type TopicNeedsYou, type TopicReason } from './budget.ts';
import type { TopicDecision, TopicDecisionBy, TopicDecisionKind } from './decisions.ts';
import type { SimilarTopic } from './similar.ts';

export type { SimilarTopic, TopicDecision, TopicDecisionBy, TopicDecisionKind };

/** One channel in the rail. */
export interface ChannelSummary {
  readonly id: string;
  readonly name: string;
  readonly announcement: string;
  /** Unarchived topics. */
  readonly topics: number;
  /** The latest post or reply time, epoch ms; null while the channel has none. */
  readonly at: number | null;
  /** A Bot replied in one of its topics and the owner has not looked yet. */
  readonly unread: boolean;
}

/** One topic of a channel's list. */
export interface TopicSummary {
  readonly id: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly pinned: boolean;
  readonly archived: boolean;
  readonly created: number;
  /** The latest post or reply time, epoch ms. */
  readonly at: number;
  /** The latest post or reply: `user` for the owner, else the Bot's id. */
  readonly latest: { readonly from: string; readonly text: string };
  /** The Bots working it, in the order they were called. */
  readonly bots: readonly string[];
  /** The most pressing status of their threads, in {@link THREAD_STATUSES} order. */
  readonly status: ThreadStatus;
  /** Present when the topic itself needs the owner (e.g. spend reached 80 % of its budget). */
  readonly reason?: TopicReason;
  /** The budget in tokens and what the topic has cost. Null without a budget. */
  readonly budget: TopicBudget | null;
  readonly replies: number;
  readonly unread: boolean;
  /** The first post called nobody, so it went to the Main Bot. */
  readonly toMain: boolean;
}

/** One Bot as seen from a channel or a topic: the topics it works there and how many need the owner. */
export interface ChannelBot {
  readonly botId: string;
  readonly topics: number;
  readonly needsYou: number;
}

export interface ChannelView {
  readonly channel: ChannelSummary;
  readonly topics: readonly TopicSummary[];
  /** The Bots working the channel's unarchived topics, the most recently called first. */
  readonly bots: readonly ChannelBot[];
  /** The Main Bot: a post that calls nobody goes to it. Null while there is no Bot. */
  readonly mainBotId: string | null;
}

/** One item of a topic, in time order. */
export type TopicItem =
  | { readonly kind: 'post'; readonly id: string; readonly text: string; readonly at: number; readonly targets: readonly string[]; readonly mentioned: boolean }
  | { readonly kind: 'reply'; readonly id: string; readonly botId: string; readonly text: string; readonly at: number }
  | { readonly kind: 'call'; readonly id: string; readonly botId: string; readonly targets: readonly string[]; readonly at: number }
  | { readonly kind: 'synthesis'; readonly id: string; readonly targets: readonly string[]; readonly at: number }
  | { readonly kind: 'verify'; readonly id: string; readonly targets: readonly string[]; readonly at: number };

/** The thread in which a Bot works on the topic. The owner opens it to answer a question or to decide a card. */
export interface TopicThread {
  readonly threadId: string;
  readonly title: string;
  readonly status: ThreadStatus;
  /** When something was last said or done in it, epoch ms. */
  readonly lastAt: number;
}

/** One Bot called into a topic. */
export interface TopicWorker {
  readonly botId: string;
  /** Who called it in first: `user` for the owner (or the Main Bot default), `host` for Host-dispatched checks, else the calling Bot's id. */
  readonly calledBy: string;
  readonly status: ThreadStatus;
  /** When it was called or said something the last time, epoch ms. */
  readonly lastAt: number;
  /** Its thread of this topic. Empty until the first post has reached the Bot. */
  readonly threads: readonly TopicThread[];
}

export interface TopicView {
  readonly topic: TopicSummary & { readonly channelId: string; readonly channelName: string };
  readonly items: readonly TopicItem[];
  readonly workers: readonly TopicWorker[];
  /** The questions, cards and tool approvals of the topic that somebody decided, the oldest first. */
  readonly decisions: readonly TopicDecision[];
  /** Time of the newest item the owner had seen before this open; null on the first open or when nothing new arrived since. */
  readonly lastSeenAt: number | null;
  readonly mainBotId: string | null;
}

/** The most pressing of `statuses`, in the order the channels show; `idle` for none. */
export function topStatus(statuses: readonly ThreadStatus[]): ThreadStatus {
  return THREAD_STATUSES.find(status => statuses.includes(status)) ?? 'idle';
}

/** The hashtags of a post, distinct, at most {@link TOPIC_TAGS_MAX}: letters, digits, `_` and `-` after `#`. */
export function hashtags(text: string): string[] {
  const tags = [...text.matchAll(/(?:^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_-]{1,32})/gu)].map(match => match[1]!.toLowerCase());
  return [...new Set(tags)].slice(0, TOPIC_TAGS_MAX);
}

/** A topic's title: the first line of its first post, at most {@link CHANNEL_NAME_MAX} code points. */
export function topicTitle(text: string): string {
  const line = text.split('\n').map(part => part.trim()).find(part => part !== '') ?? '';
  const points = [...line];
  return points.length > CHANNEL_NAME_MAX ? `${points.slice(0, CHANNEL_NAME_MAX - 1).join('')}…` : line;
}

const record = (params: unknown, method: string): Record<string, unknown> => {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new BridgeError('invalid_params', `${method} needs an object`);
  return params as Record<string, unknown>;
};
const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value.trim() === '') throw new BridgeError('invalid_params', `${name} must be a non-empty string`);
  return value;
};
const codePoints = (value: string): number => [...value].length;
/** Together with the id of a Bot it has to fit into the id of a thread, which has at most 128 bytes. */
const ACTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The params of `channel.save`: a channel profile within its bounds. */
export function channelProfile(params: unknown): ChannelProfile {
  const value = record(params, 'channel.save');
  const id = text(value.id, 'id');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw new BridgeError('invalid_params', 'A channel id is 1 to 128 letters, digits, dots, dashes or underscores');
  const name = text(value.name, 'name').trim();
  if (codePoints(name) > CHANNEL_NAME_MAX) throw new BridgeError('invalid_params', `A channel name has at most ${CHANNEL_NAME_MAX} characters`);
  if (value.announcement !== undefined && typeof value.announcement !== 'string') throw new BridgeError('invalid_params', 'announcement must be a string');
  const announcement = (value.announcement ?? '').trim();
  if (codePoints(announcement) > CHANNEL_ANNOUNCEMENT_MAX) throw new BridgeError('invalid_params', `An announcement has at most ${CHANNEL_ANNOUNCEMENT_MAX} characters`);
  return { id, name, announcement };
}

/** The params of `channel.post`: a new topic in a channel, or a follow-up in a topic. */
export function topicPost(params: unknown): { actionId: string; text: string; mentions: string[] } & ({ channelId: string } | { topicId: string }) {
  const value = record(params, 'channel.post');
  const mentions = value.mentions;
  if (!Array.isArray(mentions) || mentions.length > TOPIC_MENTIONS_MAX || !mentions.every(id => typeof id === 'string' && id !== '')
    || new Set(mentions).size !== mentions.length) {
    throw new BridgeError('invalid_params', `mentions must be at most ${TOPIC_MENTIONS_MAX} distinct Bot ids`);
  }
  const actionId = text(value.actionId, 'actionId');
  if (!ACTION_ID.test(actionId)) throw new BridgeError('invalid_params', 'actionId is 1 to 64 letters, digits, dots, dashes or underscores');
  const base = { actionId, text: text(value.text, 'text'), mentions: mentions as string[] };
  if ((value.channelId === undefined) === (value.topicId === undefined)) throw new BridgeError('invalid_params', 'channel.post needs exactly one of channelId and topicId');
  return value.channelId !== undefined ? { ...base, channelId: text(value.channelId, 'channelId') } : { ...base, topicId: text(value.topicId, 'topicId') };
}

/** One string param of a channel or topic method. */
export function idParam(params: unknown, method: string, key: 'channelId' | 'topicId' | 'id'): string {
  return text(record(params, method)[key], key);
}

/** The params of `channel.pinTopic`. */
export function pinParams(params: unknown): { topicId: string; pinned: boolean } {
  const value = record(params, 'channel.pinTopic');
  if (typeof value.pinned !== 'boolean') throw new BridgeError('invalid_params', 'pinned must be a boolean');
  return { topicId: text(value.topicId, 'topicId'), pinned: value.pinned };
}

/** The params of `channel.similar`: a channel and draft text to check for similar topics. */
export function similarParams(params: unknown): { channelId: string; text: string } {
  const value = record(params, 'channel.similar');
  if (typeof value.text !== 'string') throw new BridgeError('invalid_params', 'text must be a string');
  return { channelId: text(value.channelId, 'channelId'), text: value.text };
}
