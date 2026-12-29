/**
 * Channels as boards of topics. A channel has no members: a post calls Bots with `@`. One that calls nobody goes to the
 * Bots that work on the topic already, or else to the Main Bot.
 *
 * Each Bot works on each topic in a thread of its own, so a topic never reads another topic or the main chat. What a Bot
 * answers there stands in the topic. It calls another Bot with `@name` in its answer, and the Host passes that answer on
 * with the word of a Bot, never with that of the owner.
 *
 * `store.sqlite` has the posts, and the Host has what the Bots answered. A post is written first and then sent. A turn
 * has an id that follows from its post, so sending a post again never starts it twice.
 */
import { type BotId, type Page, type ThreadId, type TurnView, type Which, botId, turnId } from '@byok-sdk/bot-collaboration/next';
import { DIRECT_OWNER, type Thread, queueOf, spentBy, threadStatus, toTitle } from '@byok-sdk/bot-collaboration/next/rules';
import type { MethodHandlers } from '../../bridge/domain.ts';
import type { ChannelMethods } from '../../bridge/domains/channel.ts';
import type { TopicMethods } from '../../bridge/domains/topic.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import {
  type Board, type BoardPicture, type BotsHost, type DecidedApproval, type EndedTurn, type LiveTurns, OWNER, type TopicSpend, type TurnLog,
  purposeOf, topicThread,
} from '../bots/contract.ts';
import { StoreConflictError, type HostStore } from '../store/store.ts';
import type { BotRow, ChannelProfile, ChannelRow, TopicPostRecord, TopicRow } from '../store/types.ts';
import type { ThreadStatus } from '../threads/project.ts';
import { type TopicNeedsYou, topicBudgetExhausted, topicBudgetNeedsYou, topicBudgetView } from './budget.ts';
import { ConflictChecker, type TopicActivity } from './conflict-check.ts';
import { approvalDecision, decisionsOf } from './decisions.ts';
import { type SimilarTopic, hasSimilarQuery, similarTopics } from './similar.ts';
import {
  BOT_CALLS_PER_POST, type TopicReply, calledIn, callsLeft, fitting, nextFollowUp, placeOf, repliesOf, said, turnOfPost,
} from './synthesis.ts';
import {
  type ChannelBot, type ChannelSummary, type ChannelView, type TopicItem, type TopicSummary, type TopicView, type TopicWorker,
  budgetParams, channelProfile, hashtags, idParam, pinParams, similarParams, topicPost, topicTitle, topStatus,
} from './view.ts';

/** A topic in which nothing happened for so many days is archived, unless it is pinned, works or needs the owner. */
export const TOPIC_STALE_DAYS = 14;
/** How often the Host looks for such topics. */
export const TOPIC_ARCHIVE_SWEEP_MS = 6 * 60 * 60 * 1000;
const TOPIC_STALE_MS = TOPIC_STALE_DAYS * 86_400_000;
/** Nobody works, waits, or needs the owner. */
const QUIET_STATUSES: ReadonlySet<ThreadStatus> = new Set(['idle', 'ready_for_review', 'resolved']);

export interface TopicServiceOptions {
  readonly store: HostStore;
  readonly host: Pick<BotsHost, 'tenant' | 'turns' | 'views' | 'now' | 'command' | 'retry'>;
  readonly board: Board;
  readonly turnLog: TurnLog;
  readonly live: Pick<LiveTurns, 'onDecided'>;
  readonly spend: TopicSpend;
  /** Something that the window shows has changed. */
  readonly changed: () => void;
}

/** Make it before the board starts, because it listens to the turn log. Then call {@link recover}. */
export class TopicService {
  readonly #store: HostStore;
  readonly #host: TopicServiceOptions['host'];
  readonly #board: Board;
  readonly #spend: TopicSpend;
  readonly #notify: () => void;
  readonly #conflicts: ConflictChecker;
  /** The last thing that each topic waits for. See {@link #inOrder}. */
  readonly #queues = new Map<string, Promise<void>>();
  readonly #archivingChannels = new Map<string, Promise<void>>();
  readonly #archivingTopics = new Map<string, Promise<void>>();
  /** The first turns of a thread, up to the first one that can still change. */
  readonly #over = new Map<ThreadId, readonly TurnView[]>();
  #sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor({ store, host, board, turnLog, live, spend, changed }: TopicServiceOptions) {
    this.#store = store;
    this.#host = host;
    this.#board = board;
    this.#spend = spend;
    this.#notify = changed;
    this.#conflicts = new ConflictChecker({ store, host, board, activityOf: topicId => this.#activityOf(topicId) });
    turnLog.onEnded(ended => this.#hearEnd(ended));
    live.onDecided(decided => this.#hearDecision(decided));
  }

  readonly handlers: MethodHandlers<ChannelMethods & TopicMethods> = {
    'channel.list': () => this.#list(),
    'channel.view': params => this.#view(idParam(params, 'channel.view', 'channelId')),
    'channel.save': params => {
      this.#saveChannel(channelProfile(params));
      return null;
    },
    'channel.archive': async params => {
      await this.#archiveChannel(idParam(params, 'channel.archive', 'id'));
      return null;
    },
    'channel.topic': params => this.#topic(idParam(params, 'channel.topic', 'topicId')),
    'channel.post': async params => ({ topicId: await this.#post(topicPost(params)) }),
    'channel.pinTopic': async params => {
      const { topicId, pinned } = pinParams(params);
      await this.#pin(topicId, pinned);
      return null;
    },
    'channel.archiveTopic': async params => {
      await this.#archiveTopic(idParam(params, 'channel.archiveTopic', 'topicId'));
      return null;
    },
    'channel.similar': params => {
      const { channelId, text } = similarParams(params);
      return this.#similar(channelId, text);
    },
    'topic.setBudget': async params => {
      const { topicId, budget } = budgetParams(params);
      await this.#setBudget(topicId, budget);
      return null;
    },
  };

  /**
   * Sends the posts that a Bot has not got yet, does what followed from answers that nobody heard, and starts the timers.
   * Call it once, when the board has started.
   */
  async recover(): Promise<void> {
    for (const { id } of this.#store.liveTopics()) {
      // The next turn of the topic tries it again.
      await this.#goOn(id).catch(error => console.error(`Topic ${id} could not go on:`, error));
    }
    const sweep = () => this.sweepStaleTopics().catch(error => console.error('Old topics could not be archived:', error));
    await sweep();
    this.#sweepTimer = setInterval(() => void sweep(), TOPIC_ARCHIVE_SWEEP_MS);
    this.#sweepTimer.unref();
    this.#conflicts.start();
  }

  /** Ends the timers and waits for what is under way. */
  async close(): Promise<void> {
    clearInterval(this.#sweepTimer);
    await this.#conflicts.stop();
    await Promise.allSettled([...this.#archivingChannels.values(), ...this.#archivingTopics.values()]);
    await Promise.all(this.#queues.values());
  }

  /** The topics that have used at least 80 % of their budget, the last active first. */
  async needsYou(): Promise<TopicNeedsYou[]> {
    const channels = new Map(this.#store.channels().map(channel => [channel.id, channel.name]));
    const items: TopicNeedsYou[] = [];
    for (const topic of this.#store.liveTopics()) {
      if (topic.budget === null) continue;
      const budget = topicBudgetView(topic, await this.#spentOn(topic.id));
      if (budget === null || !topicBudgetNeedsYou(budget.spent, budget.limit)) continue;
      const { at } = latestOf(this.#store.topicPosts(topic.id), await this.#repliesIn(topic.id));
      items.push({
        topicId: topic.id, channelId: topic.channelId, channelName: channels.get(topic.channelId) ?? topic.channelId, title: topic.title,
        reason: { kind: 'budget' }, budget, at,
      });
    }
    return items.sort((a, b) => b.at - a.at);
  }

  /** Looks for conflicts between topics now, as the timer does every two hours. */
  checkConflicts(): ReturnType<ConflictChecker['checkNow']> {
    return this.#conflicts.checkNow();
  }

  /** Archives the topics in which nothing happened for {@link TOPIC_STALE_DAYS} days, and returns their ids. */
  async sweepStaleTopics(): Promise<string[]> {
    const picture = await this.#board.current();
    const oldest = Number(this.#host.now()) - TOPIC_STALE_MS;
    const archived: string[] = [];
    for (const topic of this.#store.liveTopics()) {
      if (topic.pinned || this.#isArchiving(topic.channelId, topic.id)) continue;
      const { at, status } = await this.#topicSummary(topic, [], picture);
      if (at >= oldest || !QUIET_STATUSES.has(status)) continue;
      await this.#archiveTopic(topic.id);
      archived.push(topic.id);
    }
    return archived;
  }

  // What the window reads.

  async #list(): Promise<ChannelSummary[]> {
    const picture = await this.#board.current();
    const listed: ChannelSummary[] = [];
    for (const channel of this.#store.channels()) {
      if (!channel.archived) listed.push(channelSummary(channel, await this.#topicSummaries(channel, picture)));
    }
    return listed.sort((a, b) => (b.at ?? -1) - (a.at ?? -1));
  }

  async #view(channelId: string): Promise<ChannelView> {
    const channel = this.#store.channel(channelId);
    const picture = await this.#board.current();
    const topics = await this.#topicSummaries(channel, picture);
    // What needs the owner leads, then pinned topics, then the latest activity. Archived topics go last.
    const needsYou = (topic: TopicSummary) => Number(topic.status === 'needs_you');
    topics.sort((a, b) => Number(a.archived) - Number(b.archived) || needsYou(b) - needsYou(a) || Number(b.pinned) - Number(a.pinned) || b.at - a.at);
    const open = new Set(topics.filter(topic => !topic.archived).map(topic => topic.id));
    const bots = new Map<string, { topics: number; needsYou: number; joined: number }>();
    for (const row of this.#store.channelBots(channelId)) {
      if (!open.has(row.topicId)) continue;
      const entry = bots.get(row.botId) ?? { topics: 0, needsYou: 0, joined: 0 };
      const { status } = await this.#statusOf(row.topicId, row.botId, picture);
      bots.set(row.botId, {
        topics: entry.topics + 1, needsYou: entry.needsYou + Number(status === 'needs_you'), joined: Math.max(entry.joined, row.joined),
      });
    }
    const channelBots: ChannelBot[] = [...bots].sort(([, a], [, b]) => b.joined - a.joined)
      .map(([id, { topics: count, needsYou: waiting }]) => ({ botId: id, topics: count, needsYou: waiting }));
    return { channel: channelSummary(channel, topics), topics, bots: channelBots, mainBotId: this.#mainBot() };
  }

  /** Reading a topic marks its answers so far as seen. */
  async #topic(topicId: string): Promise<TopicView> {
    const { channelId, viewed } = this.#store.topic(topicId);
    const decisions = await this.#decisionsIn(topicId);
    const replies = await this.#repliesIn(topicId);
    const picture = await this.#board.current();
    const newest = replies.at(-1);
    if (newest !== undefined) this.#store.markTopicViewed(topicId, newest.at);
    const posts = this.#store.topicPosts(topicId);
    const items = itemsOf(posts, replies);
    const summary = await this.#topicSummary(this.#store.topic(topicId), this.#store.topicTags(channelId).get(topicId) ?? [], picture);
    const workers: TopicWorker[] = [];
    for (const { botId: bot, calledBy, joined } of this.#store.topicBots(topicId)) {
      const { status, thread } = await this.#statusOf(topicId, bot, picture);
      const lastAt = Math.max(
        joined,
        ...posts.filter(post => post.targets.includes(bot)).map(post => post.at),
        ...replies.filter(reply => reply.botId === bot).map(reply => reply.at),
      );
      workers.push({
        botId: bot, calledBy, status, lastAt,
        threads: thread === null ? [] : [{ threadId: thread.id, title: thread.title, status, lastAt }],
      });
    }
    await this.#markSeen(topicId, replies);
    return {
      topic: { ...summary, channelId, channelName: this.#store.channels().find(row => row.id === channelId)?.name ?? channelId },
      items, workers, decisions, lastSeenAt: lastSeenAt(viewed, items, replies), mainBotId: this.#mainBot(),
    };
  }

  async #topicSummaries(channel: ChannelRow, picture: BoardPicture): Promise<TopicSummary[]> {
    const tags = this.#store.topicTags(channel.id);
    const summaries: TopicSummary[] = [];
    for (const topic of this.#store.topics(channel.id)) summaries.push(await this.#topicSummary(topic, tags.get(topic.id) ?? [], picture));
    return summaries;
  }

  async #topicSummary(topic: TopicRow, tags: readonly string[], picture: BoardPicture): Promise<TopicSummary> {
    const { id, title, pinned, archived, created } = topic;
    const posts = this.#store.topicPosts(id);
    const replies = await this.#repliesIn(id);
    const bots = this.#store.topicBots(id).map(row => row.botId);
    const statuses: ThreadStatus[] = [];
    if (!archived) for (const bot of bots) statuses.push((await this.#statusOf(id, bot, picture)).status);
    const budget = topic.budget === null ? null : topicBudgetView(topic, await this.#spentOn(id));
    const isShort = !archived && budget !== null && topicBudgetNeedsYou(budget.spent, budget.limit);
    const { from, text, at } = latestOf(posts, replies);
    return {
      id, title, tags, pinned, archived, created, at, latest: { from, text }, bots, budget,
      status: archived ? 'resolved' : isShort ? 'needs_you' : topStatus(statuses),
      ...(isShort ? { reason: { kind: 'budget' } } : {}),
      replies: replies.length,
      unread: !archived && replies.some(reply => reply.at > topic.viewed),
      toMain: posts[0]?.mentions.length === 0,
    };
  }

  /**
   * How a Bot stands in a topic. `ready_for_review` stays when the owner has read the answer, because the topic goes on
   * until he archives it. For the same reason a thread that closed by itself does not show as closed.
   */
  async #statusOf(topicId: string, bot: string, { threads }: BoardPicture): Promise<{ readonly status: ThreadStatus; readonly thread: Thread | null }> {
    const thread = await this.#threadOf(topicId, bot);
    // The Bot is called, and the post is on its way.
    if (thread === null) return { status: 'waiting', thread };
    const status = threads.get(thread.id)?.status ?? shownAs(thread);
    if (status !== 'idle' && status !== 'resolved') return { status, thread };
    const hasAnswer = repliesOf(bot, await this.#turnsOf(thread.id), []).length > 0;
    return { status: hasAnswer ? 'ready_for_review' : 'idle', thread };
  }

  async #similar(channelId: string, text: string): Promise<SimilarTopic[]> {
    this.#store.channel(channelId);
    if (!hasSimilarQuery(text)) return [];
    const candidates = [];
    for (const { id, title, archived } of this.#store.topics(channelId)) {
      const posts = this.#store.topicPosts(id);
      const { at } = latestOf(posts, await this.#repliesIn(id));
      candidates.push({ topicId: id, title, firstPost: posts[0]?.text ?? title, archived, at });
    }
    return similarTopics(candidates, text);
  }

  // What the owner does.

  #saveChannel(channel: ChannelProfile): void {
    this.#requireNotArchiving(channel.id);
    this.#store.saveChannel(channel);
    this.#changed();
  }

  async #pin(topicId: string, pinned: boolean): Promise<void> {
    this.#requireNotArchiving(this.#store.topic(topicId).channelId, topicId);
    this.#store.pinTopic(topicId, pinned);
    this.#changed();
    // Another Bot checks the result that a pinned topic has already.
    if (pinned) await this.#goOn(topicId);
  }

  /** Writes the post with its targets and sends it. The window uses the same action id when it tries again. */
  async #post(input: ReturnType<typeof topicPost>): Promise<string> {
    const { actionId, text, mentions } = input;
    if ('channelId' in input) this.#requireNotArchiving(input.channelId);
    else this.#requireNotArchiving(this.#store.topic(input.topicId).channelId, input.topicId);
    const prior = this.#store.topicPosts('channelId' in input ? `topic-${actionId}` : input.topicId).find(post => post.actionId === actionId);
    if (prior === undefined) for (const bot of mentions) this.#requireLive(bot);
    const targets = prior?.targets ?? (mentions.length > 0 ? mentions : this.#withoutMention('topicId' in input ? input.topicId : null));
    const post = this.#store.recordTopicPost({
      actionId, author: 'user', text, mentions, targets, tags: hashtags(text),
      ...('channelId' in input ? { channelId: input.channelId, title: topicTitle(text) } : { topicId: input.topicId }),
    });
    if (!post.delivered) {
      this.#changed();
      await this.#inOrder(post.topicId, () => this.#sendWaiting(post.topicId));
    }
    return post.topicId;
  }

  /** The Bots that a post without a mention goes to. */
  #withoutMention(topicId: string | null): string[] {
    const working = topicId === null ? [] : this.#store.topicBots(topicId).map(row => row.botId).filter(bot => this.#isLive(bot));
    if (working.length > 0) return working;
    const main = this.#mainBot();
    if (main === null) throw new StoreConflictError('There is no Bot to take the topic');
    return [main];
  }

  /** What waited for the budget goes on: posts that were not sent, and turns that the Host held back. */
  async #setBudget(topicId: string, budget: number | null): Promise<void> {
    this.#requireNotArchiving(this.#store.topic(topicId).channelId, topicId);
    this.#store.setTopicBudget(topicId, budget);
    this.#changed();
    await this.#goOn(topicId);
    for (const { botId: bot } of this.#store.topicBots(topicId)) if (this.#isLive(bot)) await this.#host.retry(botId(bot));
  }

  async #archiveChannel(channelId: string): Promise<void> {
    if (!this.#store.channels().some(channel => channel.id === channelId)) throw new StoreConflictError(`Unknown channel ${channelId}`);
    await this.#onlyOnce(this.#archivingChannels, channelId, async () => {
      for (const { id } of this.#store.topics(channelId)) await this.#inOrder(id, () => this.#closeThreads(id));
      this.#store.archiveChannel(channelId);
    });
  }

  async #archiveTopic(topicId: string): Promise<void> {
    const { channelId } = this.#store.topic(topicId);
    if (this.#archivingChannels.has(channelId)) throw new StoreConflictError(`Channel ${channelId} is archiving`);
    await this.#onlyOnce(this.#archivingTopics, topicId, () => this.#inOrder(topicId, async () => {
      await this.#closeThreads(topicId);
      this.#store.archiveTopic(topicId);
    }));
  }

  /** Nobody can post while it is archived, and a second call waits for the first one. */
  #onlyOnce(running: Map<string, Promise<void>>, id: string, archive: () => Promise<void>): Promise<void> {
    const active = running.get(id);
    if (active !== undefined) return active;
    const run = archive().finally(() => {
      running.delete(id);
      this.#changed();
    });
    running.set(id, run);
    return run;
  }

  async #closeThreads(topicId: string): Promise<void> {
    for (const { botId: bot } of this.#store.topicBots(topicId)) {
      const thread = await this.#threadOf(topicId, bot);
      if (thread?.state.kind === 'open') await this.#host.command({ intent: { kind: 'close_thread', thread: thread.id } });
    }
  }

  // What follows from the work of the Bots.

  async #hearEnd({ thread, view: { turn, end } }: EndedTurn): Promise<void> {
    const purpose = purposeOf(thread);
    if (purpose.kind === 'topic') {
      await this.#goOn(purpose.topic);
      this.#changed();
    } else if (purpose.kind === 'check' && end?.ending.kind === 'succeeded') {
      // The owner reads no answer of a check, so it must not wait for him.
      await this.#host.command({ intent: { kind: 'view_thread', thread, result: turn.id } });
    }
  }

  #hearDecision(decided: DecidedApproval): void {
    const purpose = purposeOf(decided.thread);
    if (purpose.kind === 'topic' && this.#store.recordTopicDecision(approvalDecision(purpose.topic, decided))) this.#changed();
  }

  /** Writes down whom the new answers call, sends what waits, and asks for the summary or the check that is due. */
  #goOn(topicId: string): Promise<void> {
    return this.#inOrder(topicId, async () => {
      if (!this.#isOpen(topicId)) return;
      await this.#recordCalls(topicId);
      if (!await this.#sendWaiting(topicId)) return;
      const replies = await this.#repliesIn(topicId);
      const isSettled = await this.#isSettled(topicId);
      if (!this.#isOpen(topicId)) return;
      const topic = this.#store.topic(topicId);
      const channel = this.#store.channel(topic.channelId);
      const next = nextFollowUp({ topic, channel, posts: this.#store.topicPosts(topicId), replies, isSettled, bots: this.#liveBots() });
      if (next === null) return;
      const { actionId, kind, text, target, refTurn } = next;
      this.#store.recordTopicPost({ actionId, author: 'host', kind, text, mentions: [], targets: [target], tags: [], refTurn, topicId });
      this.#changed();
      await this.#sendWaiting(topicId);
    });
  }

  /**
   * The turn log takes a turn when this has heard it. So only an answer without a row there is new, and an older one never
   * calls a Bot that got its name later.
   */
  async #recordCalls(topicId: string): Promise<void> {
    const heard = new Set(this.#store.topicBots(topicId)
      .flatMap(({ botId: bot }) => this.#store.loggedTurns(topicThread(topicId, botId(bot)), 0).map(row => row.turn)));
    const replies = await this.#repliesIn(topicId);
    if (!this.#isOpen(topicId)) return;
    for (const { botId: bot, turn, text, post } of replies) {
      if (heard.has(turn) || (post?.kind !== 'post' && post?.kind !== 'call')) continue;
      const actionId = `call-${turn}`;
      const posts = this.#store.topicPosts(topicId);
      if (posts.some(prior => prior.actionId === actionId)) continue;
      const mentions = calledIn(text, this.#liveBots().filter(other => other.id !== bot));
      const targets = mentions.slice(0, callsLeft(posts));
      if (targets.length === 0) continue;
      this.#store.recordTopicPost({ actionId, author: bot, kind: 'call', text, mentions, targets, tags: [], refTurn: turn, topicId });
      this.#changed();
    }
  }

  /** Whether nobody in the topic works, waits, or needs the owner. */
  async #isSettled(topicId: string): Promise<boolean> {
    for (const { botId: bot } of this.#store.topicBots(topicId)) {
      if (!this.#isLive(bot)) continue;
      const thread = await this.#threadOf(topicId, bot);
      if (thread !== null && !QUIET_STATUSES.has(shownAs(thread))) return false;
    }
    return true;
  }

  /** Sends the posts that some Bot has not got yet. `false`: some still wait, because the budget is used up or the topic ends. */
  async #sendWaiting(topicId: string): Promise<boolean> {
    const { tenant, turns: { bots } } = this.#host;
    for (const post of this.#store.undeliveredTopicPosts()) {
      if (post.topicId !== topicId) continue;
      for (const target of post.targets) {
        if (!this.#isLive(target) || await bots.turn(tenant, turnOfPost(post.actionId, target)) !== null) continue;
        const { budget } = this.#store.topic(topicId);
        if (budget !== null && topicBudgetExhausted(await this.#spentOn(topicId), budget)) return false;
        if (!this.#isOpen(topicId)) return false;
        this.#store.joinTopic(topicId, target, post.author);
        await this.#send(this.#store.topic(topicId), post, botId(target));
      }
      this.#store.markTopicPostDelivered(post.actionId);
      this.#changed();
    }
    return true;
  }

  async #send(topic: TopicRow, post: TopicPostRecord, bot: BotId): Promise<void> {
    const { tenant, turns } = this.#host;
    const thread = await this.#openThread(topic, bot);
    const next = { thread, new: turnOfPost(post.actionId, bot), audience: DIRECT_OWNER } as const;
    switch (post.kind) {
      case 'post': {
        const { own, others } = await this.#before(post, bot);
        const text = [
          ...this.#introduction(topic, post, bot),
          ...(own.length === 0 ? [] : ['', 'Earlier posts of the owner in this topic:', ...own]),
          '', 'New post from the owner:', post.text,
        ].join('\n');
        const message = { id: post.actionId, text, quoted: others, images: [], receivedAt: post.at };
        await this.#host.command({ intent: { kind: 'send', ...next, sender: OWNER, message, coalesce: null } });
        return;
      }
      case 'call': {
        if (post.refTurn === undefined) throw new Error(`The call ${post.actionId} has no answer`);
        const { own, others } = await this.#before(post, bot);
        const note = [
          ...this.#introduction(topic, post, bot),
          ...(own.length + others.length === 0 ? [] : ['', 'Said in the topic before:', ...own, ...others]),
        ].join('\n');
        const what = { kind: 'reply', turn: turnId(post.refTurn), text: post.text } as const;
        await this.#host.command({ intent: { kind: 'forward', ...next, what, note } });
        return;
      }
      case 'synthesis':
      case 'verify':
        await turns.bots.execute(tenant, { intent: { kind: 'trigger', ...next, request: post.text, authority: 'bot' } }, this.#host.now());
    }
  }

  /** The thread of the Bot for this topic. One that closed by itself opens again. */
  async #openThread(topic: TopicRow, bot: BotId): Promise<ThreadId> {
    const id = topicThread(topic.id, bot);
    const thread = await this.#threadOf(topic.id, bot);
    if (thread === null) {
      const title = toTitle(topic.title);
      await this.#host.command({ intent: { kind: 'open_thread', bot, id, forRoutine: false, title, provider: null, availability: 'available' } });
    } else if (thread.state.kind === 'closed') {
      await this.#host.command({ intent: { kind: 'reopen_thread', thread: id } });
    }
    return id;
  }

  /** Where the post comes from and what the Bot can do. */
  #introduction(topic: TopicRow, post: TopicPostRecord, bot: string): string[] {
    const others = this.#liveBots().filter(other => other.id !== bot);
    const why = post.kind === 'call' ? `${this.#nameOf(post.author)} called you by name in its reply, which is passed on to you.`
      : post.mentions.includes(bot) ? 'The owner called you by name.'
        : this.#store.topicPosts(topic.id).some(prior => prior.seq < post.seq && prior.targets.includes(bot)) ? 'You are working this topic.'
          : 'The owner called nobody by name, so the topic comes to you as the Main Bot.';
    return [
      ...placeOf({ topic, channel: this.#store.channel(topic.channelId) }),
      `${why} Your reply is posted in the topic for everyone to read.`,
      ...(others.length === 0 ? [] : [
        'To bring in another Bot, write @ followed by its exact name in your reply. It then reads your reply and this topic. '
          + `At most ${BOT_CALLS_PER_POST} such calls follow each post of the owner, so call only when you need it. The other Bots:`,
        ...others.map(other => `- ${other.name}: ${other.role}`),
      ]),
    ];
  }

  /** What was said in the topic since the Bot got something the last time. Its own answers it knows. */
  async #before(post: TopicPostRecord, bot: string): Promise<{ readonly own: readonly string[]; readonly others: readonly string[] }> {
    const earlier = this.#store.topicPosts(post.topicId).filter(prior => prior.seq < post.seq);
    const last = earlier.findLast(prior => prior.targets.includes(bot));
    const own = earlier.filter(prior => prior.kind === 'post' && prior.seq > (last?.seq ?? 0)).map(prior => `- Owner: ${prior.text}`);
    const replies = (await this.#repliesIn(post.topicId))
      .filter(reply => reply.botId !== bot && reply.turn !== post.refTurn && reply.at >= (last?.at ?? 0));
    const bots = this.#store.bots();
    return { own: fitting(own), others: fitting(replies.map(reply => said(bots, reply))) };
  }

  // What is known of a topic.

  #threadOf(topicId: string, bot: string): Promise<Thread | null> {
    return this.#host.turns.bots.thread(this.#host.tenant, topicThread(topicId, botId(bot)));
  }

  /** All turns of a thread, the oldest first. Those that are over are read only once. */
  async #turnsOf(thread: ThreadId): Promise<readonly TurnView[]> {
    const { tenant, views } = this.#host;
    const over = this.#over.get(thread) ?? [];
    const fresh: TurnView[] = [];
    let which: Which | null = { after: over.at(-1)?.turn.ordinal ?? 0 };
    while (which !== null) {
      const page: Page<TurnView, Which> = await views.turns(tenant, OWNER, thread, which);
      fresh.push(...page.items);
      which = page.next;
    }
    const open = fresh.findIndex(view => !isOver(view));
    this.#over.set(thread, [...over, ...(open === -1 ? fresh : fresh.slice(0, open))]);
    return [...over, ...fresh];
  }

  async #turnsIn(topicId: string): Promise<Map<string, readonly TurnView[]>> {
    const turns = new Map<string, readonly TurnView[]>();
    for (const { botId: bot } of this.#store.topicBots(topicId)) {
      const thread = await this.#threadOf(topicId, bot);
      if (thread !== null) turns.set(bot, await this.#turnsOf(thread.id));
    }
    return turns;
  }

  /** The oldest first. */
  async #repliesIn(topicId: string): Promise<TopicReply[]> {
    const turns = await this.#turnsIn(topicId);
    const posts = this.#store.topicPosts(topicId);
    return [...turns].flatMap(([bot, ofBot]) => repliesOf(bot, ofBot, posts)).sort((a, b) => a.at - b.at);
  }

  /** The decisions that somebody made since the last look are written down first, beside the tool approvals. */
  async #decisionsIn(topicId: string): Promise<TopicView['decisions']> {
    for (const [bot, turns] of await this.#turnsIn(topicId)) {
      for (const decision of turns.flatMap(view => decisionsOf(topicId, bot, view))) this.#store.recordTopicDecision(decision);
    }
    return this.#store.topicDecisions(topicId);
  }

  async #activityOf(topicId: string): Promise<TopicActivity> {
    return { turns: await this.#turnsIn(topicId), replies: await this.#repliesIn(topicId), decisions: await this.#decisionsIn(topicId) };
  }

  /** The owner has read these answers here, so their threads do not wait for him. */
  async #markSeen(topicId: string, replies: readonly TopicReply[]): Promise<void> {
    for (const { botId: bot } of this.#store.topicBots(topicId)) {
      const thread = await this.#threadOf(topicId, bot);
      const last = thread?.last;
      if (!thread || !last || last.seen || !replies.some(reply => reply.turn === last.turn)) continue;
      await this.#host.command({ intent: { kind: 'view_thread', thread: thread.id, result: last.turn } });
    }
  }

  /**
   * The tokens that the topic has used. `TopicSpend` reads the turn log, which takes a turn only when this has heard its
   * end. So the work of such a turn is added here, or else the call that it makes would not see what it has cost.
   */
  async #spentOn(topicId: string): Promise<number> {
    const { tenant, turns: { bots }, now } = this.#host;
    const threads = this.#store.topicBots(topicId).map(({ botId: bot }) => topicThread(topicId, botId(bot)));
    let { tokens } = await this.#spend.of(topicId);
    const counted = new Set<string>(this.#store.loggedRoots(threads));
    for (const id of threads) {
      const thread = await bots.thread(tenant, id);
      if (thread !== null) for (const { root } of [...queueOf(thread), ...(thread.running ? [thread.running] : [])]) counted.add(root);
    }
    for (const { turn, end } of [...(await this.#turnsIn(topicId)).values()].flat()) {
      if (end === null || counted.has(turn.root)) continue;
      counted.add(turn.root);
      const root = await bots.root(tenant, turn.root);
      if (root !== null) tokens += spentBy(root, Number(now())).tokens;
    }
    return tokens;
  }

  /** One thing after the other for each topic, so that no post goes out twice and no limit is passed by two at once. */
  #inOrder<T>(topicId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.#queues.get(topicId) ?? Promise.resolve()).then(work);
    const done = run.then(() => {}, () => {}).then(() => {
      if (this.#queues.get(topicId) === done) this.#queues.delete(topicId);
    });
    this.#queues.set(topicId, done);
    return run;
  }

  #changed(): void {
    this.#board.nudge();
    this.#notify();
  }

  #isOpen(topicId: string): boolean {
    const { archived, channelId } = this.#store.topic(topicId);
    return !archived && !this.#isArchiving(channelId, topicId);
  }

  #isArchiving(channelId: string, topicId: string): boolean {
    return this.#archivingChannels.has(channelId) || this.#archivingTopics.has(topicId);
  }

  #requireNotArchiving(channelId: string, topicId?: string): void {
    if (this.#archivingChannels.has(channelId)) throw new StoreConflictError(`Channel ${channelId} is archiving`);
    if (topicId !== undefined && this.#archivingTopics.has(topicId)) throw new StoreConflictError(`Topic ${topicId} is archiving`);
  }

  #liveBots(): BotRow[] {
    return this.#store.bots().filter(bot => !bot.archived);
  }

  /** The oldest Bot that is not archived. */
  #mainBot(): string | null {
    return this.#liveBots()[0]?.id ?? null;
  }

  #nameOf(bot: string): string {
    return this.#store.bots().find(({ id }) => id === bot)?.name ?? bot;
  }

  #isLive(bot: string): boolean {
    return this.#liveBots().some(({ id }) => id === bot);
  }

  #requireLive(bot: string): void {
    if (!this.#isLive(bot)) throw new BridgeError('invalid_params', `Unknown or archived Bot ${bot}`);
  }
}

/** Nothing of the turn changes any more that a topic shows. */
function isOver({ end, questions, cards }: TurnView): boolean {
  return end !== null && [...questions, ...cards].every(asked => asked.end !== null);
}

/** The status without the facts of this moment, which the board knows. */
function shownAs(thread: Thread): ThreadStatus {
  const { kind } = threadStatus(thread);
  return kind === 'acting' ? 'working' : kind;
}

function channelSummary({ id, name, announcement }: ChannelRow, topics: readonly TopicSummary[]): ChannelSummary {
  const open = topics.filter(topic => !topic.archived);
  return {
    id, name, announcement, topics: open.length,
    at: open.length === 0 ? null : Math.max(...open.map(topic => topic.at)),
    unread: open.some(topic => topic.unread),
  };
}

function itemsOf(posts: readonly TopicPostRecord[], replies: readonly TopicReply[]): TopicItem[] {
  const items: TopicItem[] = [
    ...replies.map(({ botId: bot, turn, text, at }): TopicItem => ({ kind: 'reply', id: `reply-${turn}`, botId: bot, text, at })),
    ...posts.map(({ kind, actionId: id, author, text, at, targets, mentions }): TopicItem => {
      switch (kind) {
        case 'post': return { kind, id, text, at, targets, mentioned: mentions.length > 0 };
        case 'call': return { kind, id, botId: author, targets, at };
        case 'synthesis':
        case 'verify': return { kind, id, targets, at };
      }
    }),
  ];
  // A call comes after the answer that makes it. At the same time the sort keeps the answers first, as they are here.
  return items.sort((a, b) => a.at - b.at);
}

/** When the last thing before the first unseen answer was said, so the line for new answers stands directly before it. */
function lastSeenAt(viewed: number, items: readonly TopicItem[], replies: readonly TopicReply[]): number | null {
  const unseen = replies.find(reply => reply.at > viewed);
  if (viewed === 0 || unseen === undefined) return null;
  return items.findLast(item => item.at < unseen.at)?.at ?? null;
}

function latestOf(posts: readonly TopicPostRecord[], replies: readonly TopicReply[]): { readonly from: string; readonly text: string; readonly at: number } {
  const post = posts.findLast(({ author }) => author === 'user');
  if (post === undefined) throw new Error('A topic begins with a post of the owner');
  const reply = replies.at(-1);
  return reply !== undefined && reply.at >= post.at ? { from: reply.botId, text: reply.text, at: reply.at } : { from: 'user', text: post.text, at: post.at };
}
