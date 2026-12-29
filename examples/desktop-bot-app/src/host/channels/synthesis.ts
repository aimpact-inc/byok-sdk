/**
 * What follows from the answers in a topic: the calls of other Bots, one summary when several Bots have worked for a post,
 * and one check of the result of a pinned topic. Everything here is computed from what is written, and nothing waits.
 */
import { type TurnId, type TurnView, turnId } from '@byok-sdk/bot-collaboration/next';
import { splitReply } from '../conversation/next-prompt.ts';
import type { BotRow, ChannelProfile, TopicPostRecord, TopicRow } from '../store/types.ts';

/** How many Bots other Bots may call after one post of the owner. */
export const BOT_CALLS_PER_POST = 2;
/** The space for what others said, in one message to a Bot. */
const SAID_MAX_BYTES = 32 * 1024;
/** The space for one answer among them. */
const ANSWER_MAX_BYTES = 8 * 1024;

/** One answer of a Bot in a topic. */
export interface TopicReply {
  readonly botId: string;
  readonly turn: TurnId;
  readonly at: number;
  /** As the owner reads it. */
  readonly text: string;
  /** The post that it answers, also over a question to the owner. `null` when he wrote into the thread himself. */
  readonly post: TopicPostRecord | null;
}

/** A topic as it stands now. */
export interface TopicFacts {
  readonly topic: TopicRow;
  readonly channel: Pick<ChannelProfile, 'name' | 'announcement'>;
  /** In the order in which they were written. */
  readonly posts: readonly TopicPostRecord[];
  /** The oldest first. */
  readonly replies: readonly TopicReply[];
  /** No Bot of the topic works, waits, or needs the owner. */
  readonly isSettled: boolean;
  /** Not archived, the oldest first, so the first one is the Main Bot. */
  readonly bots: readonly Pick<BotRow, 'id' | 'name'>[];
}

/** A post that the Host itself writes. */
export interface FollowUp {
  readonly actionId: string;
  readonly kind: 'synthesis' | 'verify';
  readonly text: string;
  readonly target: string;
  /** The turn with the answer that it is about. */
  readonly refTurn: string;
}

/** The turn in which a Bot works on a post. Its id follows from the post, so a post that is sent again finds it. */
export const turnOfPost = (actionId: string, bot: string): TurnId => turnId(`post/${actionId}/${bot}`);

/** What a Bot answered in its thread of the topic, in the order of its turns. */
export function repliesOf(botId: string, turns: readonly TurnView[], posts: readonly TopicPostRecord[]): TopicReply[] {
  const given = new Map<string, TopicPostRecord>(posts.map(post => [turnOfPost(post.actionId, botId), post]));
  const sources = new Map(turns.map(({ turn }) => [turn.id, turn.source]));
  const askedBy = new Map(turns.flatMap(({ questions }) => questions.map(({ question }) => [question.id, question.about.root])));
  const postOf = (root: TurnId): TopicPostRecord | null => {
    const post = given.get(root);
    if (post !== undefined) return post;
    // The owner's answer to a question begins a request of its own.
    const source = sources.get(root);
    const before = source?.kind === 'answer' ? askedBy.get(source.question) : undefined;
    return before === undefined ? null : postOf(before);
  };
  return turns.flatMap(({ turn, end, answer }): TopicReply[] => {
    if (end?.ending.kind !== 'succeeded' || answer === null) return [];
    const { text } = splitReply(answer.text);
    return text.trim() === '' ? [] : [{ botId, turn: turn.id, at: end.at, text, post: postOf(turn.root) }];
  });
}

/** The Bots that `text` calls with `@name`, in the order in which it names them. Of two names that fit, the longer one counts. */
export function calledIn(text: string, bots: readonly Pick<BotRow, 'id' | 'name'>[]): string[] {
  let rest = text;
  const called: { readonly id: string; readonly at: number }[] = [];
  for (const bot of [...bots].sort((a, b) => b.name.length - a.name.length)) {
    const mark = `@${bot.name}`;
    const at = rest.indexOf(mark);
    if (at === -1) continue;
    called.push({ id: bot.id, at });
    rest = rest.replaceAll(mark, ' '.repeat(mark.length));
  }
  return called.sort((a, b) => a.at - b.at).map(({ id }) => id);
}

/** How many Bots can still be called after the last post of the owner. What the Host asks for itself does not count. */
export function callsLeft(posts: readonly TopicPostRecord[]): number {
  const since = posts.slice(posts.findLastIndex(post => post.kind === 'post') + 1);
  const called = since.reduce((sum, post) => sum + (post.kind === 'call' ? post.targets.length : 0), 0);
  return Math.max(0, BOT_CALLS_PER_POST - called);
}

/** The Bot that checks a result: the Main Bot, or else the oldest one. `null` when every Bot has worked on the topic. */
export function pickVerifier(bots: readonly Pick<BotRow, 'id'>[], worked: ReadonlySet<string>): string | null {
  return bots.find(bot => !worked.has(bot.id))?.id ?? null;
}

/** What the Host asks for next. `null` while Bots work, and when there is nothing to ask for. */
export function nextFollowUp(facts: TopicFacts): FollowUp | null {
  if (!facts.isSettled) return null;
  return synthesis(facts) ?? verification(facts);
}

/** The answers to the last post of the owner and to what followed from it. */
function repliesToLast({ posts, replies }: TopicFacts): readonly TopicReply[] {
  const last = posts.findLast(post => post.kind === 'post');
  return last === undefined ? [] : replies.filter(({ post }) => post !== null && post.seq >= last.seq);
}

const isWork = ({ post }: TopicReply): boolean => post?.kind === 'post' || post?.kind === 'call';

/** The Bot that got the first post writes one summary for each post of the owner to which another Bot answered too. */
function synthesis(facts: TopicFacts): FollowUp | null {
  const { posts, bots } = facts;
  const ownPosts = posts.filter(post => post.kind === 'post');
  const lead = ownPosts[0]?.targets[0];
  const last = ownPosts.at(-1);
  if (lead === undefined || last === undefined || !bots.some(bot => bot.id === lead)) return null;
  const actionId = `synthesis-${last.actionId}`;
  if (posts.some(post => post.actionId === actionId)) return null;
  const others = repliesToLast(facts).filter(reply => isWork(reply) && reply.botId !== lead);
  const newest = others.at(-1);
  if (newest === undefined) return null;
  return {
    actionId,
    kind: 'synthesis',
    target: lead,
    refTurn: newest.turn,
    text: [
      ...placeOf(facts),
      'All other Bots have answered the last post of the owner. Write one short summary for the owner of what everyone found.',
      'Name other Bots without @, so that you do not call them again.',
      '',
      `Last post of the owner: ${last.text}`,
      '',
      'Answers of the other Bots:',
      ...fitting(others.map(reply => said(bots, reply))),
    ].join('\n'),
  };
}

/** A Bot that has not worked on a pinned topic checks its result: the summary, or the answer when only one Bot worked. */
function verification(facts: TopicFacts): FollowUp | null {
  const { topic, posts, bots } = facts;
  const last = posts.findLast(post => post.kind === 'post');
  if (!topic.pinned || last === undefined) return null;
  const replies = repliesToLast(facts).filter(({ post }) => post?.kind !== 'verify');
  const hasSummary = posts.some(post => post.actionId === `synthesis-${last.actionId}`);
  const result = replies.findLast(({ post }) => !hasSummary || post?.kind === 'synthesis');
  if (result === undefined) return null;
  // Without the Bot that writes the summary there is no one result.
  if (!hasSummary && replies.some(({ botId }) => botId !== result.botId)) return null;
  const actionId = `verify-${result.turn}`;
  if (posts.some(post => post.actionId === actionId)) return null;
  const verifier = pickVerifier(bots, new Set(posts.flatMap(post => (post.kind === 'verify' ? [] : post.targets))));
  if (verifier === null) return null;
  const others = replies.filter(reply => reply !== result);
  return {
    actionId,
    kind: 'verify',
    target: verifier,
    refTurn: result.turn,
    text: [
      ...placeOf(facts),
      'The owner pinned this topic. Check the result against his post and what the Bots said before.',
      'Say what holds and what does not. Name other Bots without @.',
      '',
      `Post of the owner: ${last.text}`,
      '',
      'The result:',
      ...fitting([said(bots, result)]),
      ...(others.length === 0 ? [] : ['', 'What the Bots said before:', ...fitting(others.map(reply => said(bots, reply)))]),
    ].join('\n'),
  };
}

/** Where the Bot is, for the beginning of each message of a topic. */
export function placeOf({ topic, channel }: Pick<TopicFacts, 'topic' | 'channel'>): string[] {
  return [
    `[Channel topic] Channel "${channel.name}", topic "${topic.title}".`,
    ...(channel.announcement === '' ? [] : [`Channel announcement: ${channel.announcement}`]),
  ];
}

export function said(bots: readonly Pick<BotRow, 'id' | 'name'>[], { botId, text }: Pick<TopicReply, 'botId' | 'text'>): string {
  return `- ${bots.find(bot => bot.id === botId)?.name ?? botId}: ${text}`;
}

/** The newest texts for which there is space, the oldest first. */
export function fitting(texts: readonly string[]): string[] {
  const kept: string[] = [];
  let space = SAID_MAX_BYTES;
  for (const text of texts.toReversed()) {
    const short = cutBytes(text, Math.min(space, ANSWER_MAX_BYTES));
    if (short === '') break;
    kept.unshift(short);
    space -= Buffer.byteLength(short);
  }
  return kept;
}

/** The beginning of a text with at most this many bytes of UTF-8, and `…` when something is left out. */
export function cutBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let space = maxBytes - Buffer.byteLength('…');
  if (space <= 0) return '';
  let kept = '';
  for (const char of text) {
    space -= Buffer.byteLength(char);
    if (space < 0) break;
    kept += char;
  }
  return `${kept}…`;
}
