/**
 * Groups as boards of topics (ADR-0080), on top of each Bot's `main` and threads. A group has no members. A post calls
 * Bots with `@`; one that calls nobody goes to the Bots already working the topic, or else to the Main Bot. Each called
 * Bot gets the post, with what it has not seen of the topic yet, as an input to its `main`: the coordinator splits the
 * work and opens threads for it, and its replies are the topic's replies. A Bot calls another Bot by writing `@name` in its
 * reply: the Host forwards that reply to the called Bot's `main` with bot authority (ADR-057 D4b), so a Bot never speaks
 * as the owner. Such calls are capped per owner post, so Bots never talk over each other. K8 knows nothing of groups: the
 * Host ties each input's and forward's Turn root to its topic.
 */
import { stateOf, threadFacts } from '@byok-sdk/bot-collaboration/host-kit';
import { threadStatus } from '@byok-sdk/bot-collaboration/rules';
import type { ByokServer, TaskApprovalSnapshot } from '@byok-sdk/server';
import { BridgeError } from '../../bridge/protocol.ts';
import type { Conversation } from '../k8/conversation.ts';
import { OWNER_PRINCIPAL } from '../k8/conversation.ts';
import { StoreConflictError, type HostStore } from '../store/store.ts';
import type { BotRow, GroupProfile, InputEntry, TopicBotRow, TopicPostRecord, TopicRow, TranscriptEntry } from '../store/types.ts';
import type { ThreadStatus } from '../threads/project.ts';
import { expandTopicRoots, topicDecisions, topicTaskBots } from './decisions.ts';
import { hasSimilarQuery, similarTopics, type SimilarTopic } from './similar.ts';
import {
  rootTokenLimit, topicBudgetExhausted, topicBudgetNeedsYou, topicBudgetView, type TopicNeedsYou,
} from './budget.ts';
import {
  hashtags, topicTitle, topStatus, type GroupBot, type GroupSummary, type GroupView, type TopicItem, type TopicSummary, type TopicView, type TopicWorker,
} from './view.ts';
import { processTopicFollowUps, topicForwardOriginMap, type WorkerDetail } from './synthesis.ts';

/** How many Bot-to-Bot calls one owner post may lead to in its topic. */
export const BOT_CALLS_PER_POST = 2;
/** Days of inactivity after which an unpinned idle/ready_for_review/resolved topic auto-archives (#3049). */
export const TOPIC_STALE_DAYS = 14;
/** Interval between periodic stale-topic auto-archive sweeps (6 hours). */
export const TOPIC_ARCHIVE_SWEEP_MS = 6 * 60 * 60 * 1000;
const TOPIC_STALE_MS = TOPIC_STALE_DAYS * 86_400_000;
const ARCHIVABLE_STATUSES: ReadonlySet<ThreadStatus> = new Set(['idle', 'ready_for_review', 'resolved']);
/** A Bot's call is keyed by the transcript `seq` of the reply that makes it. */
const CALL_PREFIX = 'call-';

type Reply = Extract<TranscriptEntry, { kind: 'reply' }>;

/**
 * Time of the newest item the owner had seen before this open, or null on the first open or when no new reply arrived.
 * Owner posts written strictly before the first unseen reply and calls triggered by seen replies advance the boundary
 * so the divider sits right before the new replies.
 */
function computeLastSeenAt(previousViewed: number, replies: readonly Reply[], posts: readonly TopicPostRecord[]): number | null {
  if (previousViewed === 0) return null;
  let firstUnseenReplyAt: number | undefined;
  let seenAt: number | undefined;
  for (const reply of replies) {
    if (reply.seq > previousViewed) {
      firstUnseenReplyAt = firstUnseenReplyAt === undefined ? reply.at : Math.min(firstUnseenReplyAt, reply.at);
    } else {
      seenAt = seenAt === undefined ? reply.at : Math.max(seenAt, reply.at);
    }
  }
  if (firstUnseenReplyAt === undefined || seenAt === undefined) return null;
  for (const post of posts) {
    if (post.author === 'user') {
      if (post.at < firstUnseenReplyAt) seenAt = Math.max(seenAt, post.at);
    } else if (post.actionId.startsWith(CALL_PREFIX)) {
      const callSeq = Number(post.actionId.slice(CALL_PREFIX.length));
      if (callSeq <= previousViewed && post.at <= firstUnseenReplyAt) seenAt = Math.max(seenAt, post.at);
    }
  }
  return seenAt;
}

export interface TopicServiceOptions {
  readonly store: HostStore;
  readonly conversation: () => Conversation;
  readonly server: Pick<ByokServer, 'tasks'>;
  readonly changed: () => void;
}

export class TopicService {
  readonly #store: HostStore;
  readonly #conversation: () => Conversation;
  readonly #server: Pick<ByokServer, 'tasks'>;
  readonly #changed: () => void;
  #running: Promise<void> | undefined;
  #again = false;
  #sweepTimer: ReturnType<typeof setInterval> | undefined;
  readonly #archivingGroups = new Map<string, Promise<void>>();
  readonly #archivingTopics = new Map<string, Promise<void>>();

  constructor(options: TopicServiceOptions) {
    this.#store = options.store;
    this.#conversation = options.conversation;
    this.#server = options.server;
    this.#changed = options.changed;
  }

  /** The Main Bot: the oldest unarchived Bot (the first-run Bot). Null while there is none. */
  mainBotId(): string | null {
    return this.#bots().find(bot => !bot.archived)?.id ?? null;
  }

  list(): GroupSummary[] {
    const listed = this.#store.groups().filter(group => !group.archived).map(group => this.#summary(group.id));
    return listed.sort((a, b) => (b.at ?? -1) - (a.at ?? -1));
  }

  view(groupId: string): GroupView {
    this.#store.group(groupId);
    const topics = this.#store.topics(groupId).map(topic => this.#topicSummary(topic, this.#tags(groupId).get(topic.id) ?? []));
    // What needs the owner leads, then pinned topics, then the latest activity; archived topics go last.
    const needsYou = (topic: TopicSummary) => Number(topic.status === 'needs_you');
    topics.sort((a, b) => Number(a.archived) - Number(b.archived) || needsYou(b) - needsYou(a) || Number(b.pinned) - Number(a.pinned) || b.at - a.at);
    const open = new Set(topics.filter(topic => !topic.archived).map(topic => topic.id));
    const bots = new Map<string, { topics: number; needsYou: number; joined: number }>();
    for (const row of this.#store.groupBots(groupId)) {
      if (!open.has(row.topicId)) continue;
      const entry = bots.get(row.botId) ?? { topics: 0, needsYou: 0, joined: 0 };
      const worker = this.#worker(row.topicId, row);
      bots.set(row.botId, { topics: entry.topics + 1, needsYou: entry.needsYou + (worker.status === 'needs_you' ? 1 : 0), joined: Math.max(entry.joined, row.joined) });
    }
    const groupBots: GroupBot[] = [...bots].sort(([, a], [, b]) => b.joined - a.joined)
      .map(([botId, { topics: count, needsYou }]) => ({ botId, topics: count, needsYou }));
    return { group: this.#summary(groupId), topics, bots: groupBots, mainBotId: this.mainBotId() };
  }

  /** One topic; reading it marks its replies so far as seen by the owner. */
  async topic(topicId: string): Promise<TopicView> {
    const previousViewed = this.#store.topic(topicId).viewed;
    const replies = this.#replies(topicId);
    if (replies.length) this.#store.markTopicViewed(topicId, Math.max(...replies.map(reply => reply.seq)));
    const topic = this.#store.topic(topicId);
    const group = this.#store.groups().find(row => row.id === topic.groupId)!;
    const posts = this.#store.topicPosts(topicId);
    const lastSeenAt = computeLastSeenAt(previousViewed, replies, posts);
    const items: TopicItem[] = [];
    for (const post of posts) {
      if (post.kind === 'post') {
        items.push({ kind: 'post', id: post.actionId, text: post.text, at: post.at, targets: post.targets, mentioned: post.mentions.length > 0 });
      } else if (post.kind === 'synthesis') {
        items.push({ kind: 'synthesis', id: post.actionId, targets: post.targets, at: post.at });
      } else if (post.kind === 'verify') {
        items.push({ kind: 'verify', id: post.actionId, targets: post.targets, at: post.at });
      } else {
        items.push({ kind: 'call', id: post.actionId, botId: post.author, targets: post.targets, at: post.at });
      }
    }
    for (const reply of replies) items.push({ kind: 'reply', id: `reply-${reply.seq}`, botId: reply.botId, text: reply.text, at: reply.at });
    // A call is written right after the reply that makes it, so a reply sorts first at the same time.
    const rank = (item: TopicItem) => (item.kind === 'reply' ? 0 : 1);
    items.sort((a, b) => a.at - b.at || rank(a) - rank(b));
    const workers = this.#store.topicBots(topicId).map(row => this.#worker(topicId, row));
    const summary = this.#topicSummary(topic, this.#tags(topic.groupId).get(topicId) ?? []);
    const mainBotId = this.mainBotId();
    const ledger = this.#conversation().bot.ledger.snapshot();
    const state = stateOf(ledger.application);
    const expanded = expandTopicRoots(state, this.#topicRoots(topicId));
    const taskBots = topicTaskBots(ledger, state, expanded);
    const approvalsByTask = new Map<string, TaskApprovalSnapshot>();
    const snapshots = await Promise.all([...taskBots.keys()].map(async id => [id, await this.#server.tasks.approvals(id)] as const));
    for (const [id, snapshot] of snapshots) if (snapshot !== undefined) approvalsByTask.set(id, snapshot);
    const decisions = topicDecisions({ ledger, state, rootsByBot: expanded, approvalsByTask });
    return {
      topic: { ...summary, groupId: group.id, groupName: group.name },
      items, workers, decisions, lastSeenAt, mainBotId,
    };
  }

  /** Up to 3 topics of `groupId` similar to draft `text` (archived topics included), best match first. */
  similar(groupId: string, text: string): SimilarTopic[] {
    this.#store.group(groupId);
    if (!hasSimilarQuery(text)) return [];
    const candidates = this.#store.topics(groupId).map(topic => {
      const posts = this.#store.topicPosts(topic.id);
      const firstPost = posts.find(post => post.author === 'user')!;
      const { at } = this.#latestActivity(posts, this.#replies(topic.id));
      return { topicId: topic.id, title: topic.title, firstPost: firstPost.text, archived: topic.archived, at };
    });
    return similarTopics(candidates, text);
  }

  saveGroup(group: GroupProfile): void {
    this.#requireNotArchiving(group.id);
    this.#store.saveGroup(group);
    this.#changed();
  }

  async archiveGroup(groupId: string): Promise<void> {
    if (!this.#store.groups().some(group => group.id === groupId)) throw new StoreConflictError(`Unknown group ${groupId}`);
    const active = this.#archivingGroups.get(groupId);
    if (active) return active;
    const run = Promise.resolve().then(async () => {
      try {
        for (const topic of this.#store.topics(groupId)) {
          await this.#archivingTopics.get(topic.id)?.catch(() => {});
          await this.#closeThreads(topic.id);
        }
        this.#store.archiveGroup(groupId);
      } finally {
        this.#archivingGroups.delete(groupId);
        this.#changed();
      }
    });
    this.#archivingGroups.set(groupId, run);
    return run;
  }

  pin(topicId: string, pinned: boolean): void {
    const topic = this.#store.topic(topicId);
    this.#requireNotArchiving(topic.groupId, topic.id);
    this.#store.pinTopic(topicId, pinned);
    this.#changed();
  }

  /**
   * Sets or clears (`null`) a topic's token budget (owner only). Syncs per-root caps into K8 and releases any held
   * posts/forwards when the topic is back under 100 %.
   */
  async setBudget(topicId: string, budget: number | null): Promise<void> {
    const topic = this.#store.topic(topicId);
    this.#requireNotArchiving(topic.groupId, topic.id);
    this.#store.setTopicBudget(topicId, budget);
    const updated = this.#store.topic(topicId);
    await this.#syncTopicBudgets(updated);
    if (budget === null || !topicBudgetExhausted(this.#topicSpend(topicId).total, budget)) {
      for (const post of this.#store.undeliveredTopicPosts()) {
        if (post.topicId !== topicId) continue;
        const latest = this.#store.topic(topicId);
        if (latest.archived || this.#isArchiving(latest.groupId, latest.id)) break;
        await this.#deliver(post);
      }
    }
    this.#changed();
  }

  /** Unarchived topics whose own state needs the owner (spend >= 80 % of budget), newest activity first. */
  needsYou(): TopicNeedsYou[] {
    const groups = new Map(this.#store.groups().map(group => [group.id, group] as const));
    const items: TopicNeedsYou[] = [];
    for (const topic of this.#store.liveTopics()) {
      if (topic.budget === null) continue;
      const spent = this.#topicSpend(topic.id).total;
      if (!topicBudgetNeedsYou(spent, topic.budget)) continue;
      const group = groups.get(topic.groupId)!;
      const latest = this.#latestActivity(this.#store.topicPosts(topic.id), this.#replies(topic.id));
      items.push({
        topicId: topic.id,
        groupId: group.id,
        groupName: group.name,
        title: topic.title,
        reason: { kind: 'budget' },
        budget: topicBudgetView(topic, spent)!,
        at: latest.at,
      });
    }
    return items.sort((a, b) => b.at - a.at);
  }

  async archiveTopic(topicId: string): Promise<void> {
    const topic = this.#store.topic(topicId);
    if (this.#archivingGroups.has(topic.groupId)) throw new StoreConflictError(`Group ${topic.groupId} is archiving`);
    const active = this.#archivingTopics.get(topicId);
    if (active) return active;
    const run = Promise.resolve().then(async () => {
      try {
        await this.#closeThreads(topicId);
        this.#store.archiveTopic(topicId);
      } finally {
        this.#archivingTopics.delete(topicId);
        this.#changed();
      }
    });
    this.#archivingTopics.set(topicId, run);
    return run;
  }

  /**
   * One owner post, keyed by the renderer's action id (reused on retry): a new topic in a group, or a follow-up. The store
   * writes it with its targets first; then each target's `main` takes it.
   */
  async post(input: { actionId: string; text: string; mentions: string[] } & ({ groupId: string } | { topicId: string })): Promise<string> {
    if ('groupId' in input) {
      this.#requireNotArchiving(input.groupId);
    } else {
      const topic = this.#store.topic(input.topicId);
      this.#requireNotArchiving(topic.groupId, topic.id);
    }
    const prior = this.#store.topicPosts('groupId' in input ? `topic-${input.actionId}` : input.topicId)
      .find(post => post.actionId === input.actionId);
    if (!prior) for (const botId of input.mentions) this.#requireLive(botId);
    const tags = hashtags(input.text);
    let record: TopicPostRecord;
    if ('groupId' in input) {
      const targets = prior ? [...prior.targets] : input.mentions.length ? input.mentions : [this.#requireMain()];
      record = this.#store.recordTopicPost({ actionId: input.actionId, author: 'user', text: input.text, mentions: input.mentions, targets, tags,
        groupId: input.groupId, title: topicTitle(input.text) });
    } else {
      const targets = prior ? [...prior.targets] : input.mentions.length ? input.mentions : (() => {
        const working = this.#store.topicBots(input.topicId).map(row => row.botId).filter(botId => this.#live(botId));
        return working.length ? working : [this.#requireMain()];
      })();
      record = this.#store.recordTopicPost({ actionId: input.actionId, author: 'user', text: input.text, mentions: input.mentions, targets, tags,
        topicId: input.topicId });
    }
    if (!record.delivered) {
      this.#changed();
      await this.#deliver(record);
    }
    return record.topicId;
  }

  /** Gives the posts that some target has not taken yet again (Host start), then reads new replies for calls. */
  async recover(): Promise<void> {
    for (const topic of this.#store.liveTopics()) {
      if (this.#isArchiving(topic.groupId, topic.id)) continue;
      if (topic.budget !== null) await this.#syncTopicBudgets(topic);
    }
    for (const post of this.#store.undeliveredTopicPosts()) {
      const topic = this.#store.topic(post.topicId);
      if (topic.archived || this.#isArchiving(topic.groupId, topic.id)) continue;
      await this.#deliver(post);
    }
    await this.#scanOnce();
  }

  /** Reads the Bots' new topic replies for calls of other Bots; runs one scan at a time and again after a change during one. */
  scan(): void {
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = (async () => {
      try {
        do {
          this.#again = false;
          await this.#scanOnce();
        } while (this.#again);
      } catch (error) {
        // A scan that fails leaves `scanned` where it was, so the next change reads the same replies again.
        console.error('Topic call scan failed:', error);
      } finally {
        this.#running = undefined;
      }
    })();
  }

  /** Archives each unpinned, unarchived topic older than {@link TOPIC_STALE_DAYS} whose status is idle, ready_for_review or resolved. */
  async sweepStaleTopics(): Promise<string[]> {
    const now = Date.now();
    const archived: string[] = [];
    for (const topic of this.#store.liveTopics()) {
      if (topic.pinned || this.#isArchiving(topic.groupId, topic.id)) continue;
      const summary = this.#topicSummary(topic, []);
      if (now - summary.at <= TOPIC_STALE_MS || !ARCHIVABLE_STATUSES.has(summary.status)) continue;
      await this.archiveTopic(topic.id);
      archived.push(topic.id);
    }
    return archived;
  }

  /** Starts the periodic stale-topic auto-archive sweep (every {@link TOPIC_ARCHIVE_SWEEP_MS}). */
  startSweep(): void {
    this.#sweepTimer = setInterval(() => {
      void this.sweepStaleTopics().catch(error => console.error('Topic auto-archive sweep failed:', error));
    }, TOPIC_ARCHIVE_SWEEP_MS);
    this.#sweepTimer.unref();
  }

  /** Stops the periodic stale-topic auto-archive sweep. */
  stopSweep(): void {
    clearInterval(this.#sweepTimer);
    this.#sweepTimer = undefined;
  }

  /** Waits for a running scan (tests and Host close). */
  async settled(): Promise<void> {
    while (this.#running) await this.#running;
  }

  async #scanOnce(): Promise<void> {
    const conversation = this.#conversation();
    for (const topic of this.#store.liveTopics()) {
      if (this.#isArchiving(topic.groupId, topic.id)) continue;
      if (topic.budget !== null) await this.#syncTopicBudgets(topic);
      const bots = this.#store.topicBots(topic.id);
      if (!bots.length) continue;
      const roots = this.#topicRoots(topic.id);
      const { kindByRoot } = topicForwardOriginMap(this.#store, conversation, topic.id);
      for (const row of bots) {
        const rootOf = new Map(this.#store.turns(row.botId).map(turn => [turn.turnId, turn.root]));
        const replies = this.#botReplies(row.botId, roots.get(row.botId)).filter(reply => reply.seq > row.scanned);
        for (const reply of replies) {
          if (this.#store.topic(topic.id).archived || this.#isArchiving(topic.groupId, topic.id)) break;
          const originKind = kindByRoot.get(rootOf.get(reply.turnId) ?? '');
          if (originKind !== 'synthesis' && originKind !== 'verify') {
            const actionId = `${CALL_PREFIX}${reply.seq}`;
            const existing = this.#store.topicPosts(topic.id).find(post => post.actionId === actionId);
            if (existing) {
              if (!existing.delivered) await this.#deliver(existing);
            } else {
              const mentions = this.#calls(reply.text, row.botId);
              const left = this.#callsLeft(topic.id);
              if (mentions.length && left > 0) {
                const targets = mentions.slice(0, left);
                const record = this.#store.recordTopicPost({ actionId, author: row.botId, kind: 'call', text: reply.text, mentions, targets, tags: [],
                  refSeq: reply.seq, topicId: topic.id });
                this.#changed();
                await this.#deliver(record);
              }
            }
          }
          this.#store.markTopicScanned(topic.id, row.botId, reply.seq);
        }
      }
      if (this.#store.topic(topic.id).archived || this.#isArchiving(topic.groupId, topic.id)) continue;
      const currentBots = this.#store.topicBots(topic.id);
      await processTopicFollowUps({
        store: this.#store,
        conversation,
        topic: this.#store.topic(topic.id),
        posts: this.#store.topicPosts(topic.id),
        workers: currentBots.map(row => this.#workerDetail(topic.id, row)),
        replies: this.#replies(topic.id),
        liveBots: this.#bots().filter(bot => !bot.archived),
        mainBotId: this.mainBotId(),
        deliver: post => this.#deliver(post),
      });
    }
  }

  /** Bot calls left for the topic's latest owner post (counted by called Bot targets; Host synthesis/verify do not count). */
  #callsLeft(topicId: string): number {
    let calls = 0;
    for (const post of this.#store.topicPosts(topicId)) {
      if (post.kind === 'post') calls = 0;
      else if (post.kind === 'call') calls += post.targets.length;
    }
    return Math.max(0, BOT_CALLS_PER_POST - calls);
  }

  /** The other live Bots that `text` calls by `@name` in order of appearance, longest names matched first. */
  #calls(text: string, self: string): string[] {
    const bots = this.#bots().filter(bot => !bot.archived && bot.id !== self).sort((a, b) => b.name.length - a.name.length);
    let rest = text;
    const called: Array<{ id: string; at: number }> = [];
    for (const bot of bots) {
      const mark = `@${bot.name}`;
      const at = rest.indexOf(mark);
      if (at !== -1) {
        called.push({ id: bot.id, at });
        rest = rest.split(mark).join(' '.repeat(mark.length));
      }
    }
    return called.sort((a, b) => a.at - b.at).map(entry => entry.id);
  }

  /** Each target joins the topic and its `main` takes the post with what it has not seen of the topic yet. */
  async #deliver(post: TopicPostRecord): Promise<void> {
    const topic = this.#store.topic(post.topicId);
    if (topic.budget !== null && topicBudgetExhausted(this.#topicSpend(topic.id).total, topic.budget)) return;
    const conversation = this.#conversation();
    for (const botId of post.targets) {
      if (!this.#live(botId)) continue;
      this.#requireNotArchiving(topic.groupId, topic.id);
      const current = this.#store.topic(topic.id);
      if (current.archived) throw new StoreConflictError(`Topic ${topic.id} is archived`);
      const spent = current.budget === null ? 0 : this.#topicSpend(topic.id).total;
      if (current.budget !== null && topicBudgetExhausted(spent, current.budget)) return;
      const rootBudget = current.budget === null ? undefined : { maxTokens: Math.max(0, current.budget - spent) };
      this.#store.joinTopic(topic.id, botId, post.author);
      const main = conversation.mainThreadId(botId);
      if (post.kind === 'post') {
        const actionId = `${post.actionId}:${botId}`;
        this.#store.recordTopicInput(actionId, topic.id, botId);
        const existing = this.#store.transcript(main).find((entry): entry is InputEntry => entry.kind === 'input' && entry.actionId === actionId);
        if (existing?.turnId !== undefined) continue;
        await conversation.send(actionId, botId, main, existing?.text ?? this.#input(current, post, botId), rootBudget);
        if (current.budget !== null) await this.#syncTopicBudgets(current);
        continue;
      }
      if (post.kind === 'synthesis' || post.kind === 'verify') {
        const reply = post.refSeq === undefined ? undefined : this.#store.entry(post.refSeq);
        if (reply?.kind !== 'reply') throw new Error(`Topic ${post.kind} ${post.actionId} has no reply`);
        const turnId = await conversation.forward(
          { turnId: reply.turnId },
          { botId, threadId: main, note: post.text, body: reply.text, ...(rootBudget === undefined ? {} : { rootBudget }) },
        );
        this.#store.recordTopicForward(turnId, topic.id, botId, post.kind, post.actionId);
        if (current.budget !== null) await this.#syncTopicBudgets(current);
        continue;
      }
      // A Bot's call forwards its reply: the called Bot reads it with bot authority, never as the owner's word.
      const reply = this.#store.entry(post.refSeq ?? Number(post.actionId.slice(CALL_PREFIX.length)));
      if (reply?.kind !== 'reply') throw new Error(`Topic call ${post.actionId} has no reply`);
      const turnId = await conversation.forward(
        { turnId: reply.turnId },
        { botId, threadId: main, note: this.#input(current, post, botId), body: reply.text, ...(rootBudget === undefined ? {} : { rootBudget }) },
      );
      this.#store.recordTopicForward(turnId, topic.id, botId, 'call', post.actionId);
      if (current.budget !== null) await this.#syncTopicBudgets(current);
    }
    this.#store.markTopicPostDelivered(post.actionId);
    this.#changed();
  }

  /**
   * The input a called Bot's `main` takes: the group, what it has not seen of the topic up to the post (other Bots'
   * replies and the owner's posts since the last post it was given), and the post. It depends only on what was written
   * before the post, so a retry after a lost reply sends the input already written.
   */
  #input(topic: TopicRow, post: TopicPostRecord, botId: string): string {
    const group = this.#store.group(topic.groupId);
    const name = (id: string) => (id === 'user' ? 'Owner' : this.#bots().find(bot => bot.id === id)?.name ?? id);
    const roots = this.#topicRoots(topic.id);
    const posts = this.#store.topicPosts(topic.id);
    const seen = posts.reduce((at, prior) => (prior.seq < post.seq && prior.targets.includes(botId) ? Math.max(at, prior.at) : at), 0);
    const joined = this.#store.topicBots(topic.id).find(row => row.botId === botId)!.joined;
    const earlier: Array<{ at: number; line: string }> = [];
    for (const prior of posts) {
      if (prior.author === 'user' && prior.seq !== post.seq && prior.at > seen && prior.at <= post.at) earlier.push({ at: prior.at, line: `- Owner: ${prior.text}` });
    }
    for (const [other, otherRoots] of roots) {
      if (other === botId) continue;
      for (const reply of this.#botReplies(other, otherRoots)) {
        // A call's own reply is the forwarded message, so it is not repeated here.
        if (reply.at > seen && reply.at <= post.at && `${CALL_PREFIX}${reply.seq}` !== post.actionId) earlier.push({ at: reply.at, line: `- ${name(other)}: ${reply.text}` });
      }
    }
    earlier.sort((a, b) => a.at - b.at);
    const why = post.author !== 'user' ? `${name(post.author)} called you by name in its reply.`
      : post.mentions.includes(botId) ? 'The owner called you by name.'
        : joined >= post.at ? 'The owner called nobody by name, so the topic comes to you as the Main Bot.' : 'You are working this topic.';
    return [
      `[Group topic] Group "${group.name}", topic "${topic.title}".`,
      ...(group.announcement ? [`Group announcement: ${group.announcement}`] : []),
      `${why} Your replies to this input are posted in the topic for everyone to read. Split the work and dispatch it to your threads as usual.`,
      `To bring in another Bot, write @ followed by its exact roster name in your reply; it then reads the whole topic. At most ${BOT_CALLS_PER_POST} such calls follow each owner post, so call only when needed.`,
      ...(earlier.length ? ['', 'Topic so far, since you last saw it:', ...earlier.map(entry => entry.line)] : []),
      '',
      post.author === 'user' ? 'New post from the owner:' : `${name(post.author)}'s reply that calls you is the forwarded message.`,
      ...(post.author === 'user' ? [post.text] : []),
    ].join('\n');
  }

  /** The replies of `botId`'s `main` in the topic: those of Turns under the topic's roots. */
  #botReplies(botId: string, roots: ReadonlySet<string> | undefined): Reply[] {
    if (!roots?.size) return [];
    const rootOf = new Map(this.#store.turns(botId).map(turn => [turn.turnId, turn.root]));
    const main = this.#conversation().mainThreadId(botId);
    return this.#store.transcript(main).filter((entry): entry is Reply => entry.kind === 'reply' && roots.has(rootOf.get(entry.turnId) ?? ''));
  }

  #botRoots(topicId: string, botId: string): Set<string> {
    const roots = new Set<string>();
    for (const [root, ownerTopicId] of this.#conversation().topicRoots(botId)) {
      if (ownerTopicId === topicId) roots.add(root);
    }
    return roots;
  }

  #topicRoots(topicId: string): Map<string, Set<string>> {
    const roots = this.#store.topicRoots(topicId);
    for (const row of this.#store.topicBots(topicId)) {
      const live = this.#botRoots(topicId, row.botId);
      if (live.size) roots.set(row.botId, live);
    }
    return roots;
  }

  #replies(topicId: string): Reply[] {
    return [...this.#topicRoots(topicId)].flatMap(([botId, roots]) => this.#botReplies(botId, roots));
  }

  /** One called Bot: the threads its Turns under the topic's roots opened, and the most pressing status. */
  #worker(topicId: string, row: TopicBotRow): TopicWorker {
    const { own: _own, roots: _roots, ...worker } = this.#workerDetail(topicId, row);
    return worker;
  }

  #workerDetail(topicId: string, row: TopicBotRow): WorkerDetail {
    const { botId, calledBy, joined } = row;
    const roots = this.#botRoots(topicId, botId);
    const conversation = this.#conversation();
    const main = conversation.mainThreadId(botId);
    const ledger = conversation.bot.ledger.snapshot();
    const state = stateOf(ledger.application);
    const allTurns = this.#store.turns(botId);
    const turns = allTurns.filter(turn => roots.has(turn.root));
    const liveTurns = Object.values(state.turns).filter(turn => turn.botId === botId && roots.has(turn.root));
    const threadIds = [...new Set([
      ...turns.map(turn => turn.threadId),
      ...liveTurns.map(turn => turn.threadId),
    ].filter((id): id is string => id !== undefined && id !== main))];
    const times = this.#store.threadTimes();
    const threads = threadIds.flatMap(threadId => {
      const thread = state.threads[threadId];
      return thread ? [{
        threadId, title: thread.title,
        status: conversation.bot.threadStatus(threadId, OWNER_PRINCIPAL).status as ThreadStatus,
        lastAt: times.get(threadId) ?? thread.createdAt,
      }] : [];
    });
    const rootOf = new Map<string, string>();
    for (const turn of allTurns) rootOf.set(turn.turnId, turn.root);
    for (const turn of liveTurns) rootOf.set(turn.id, turn.root);
    let lastAt = joined;
    for (const entry of this.#store.transcript(main)) {
      if (entry.kind === 'reply') {
        if (roots.has(rootOf.get(entry.turnId) ?? '')) lastAt = Math.max(lastAt, entry.at);
      } else if (entry.kind === 'input' && entry.turnId !== undefined) {
        if (roots.has(rootOf.get(entry.turnId) ?? entry.turnId)) lastAt = Math.max(lastAt, entry.at);
      }
    }
    for (const post of this.#store.topicPosts(topicId)) {
      if (post.targets.includes(botId)) lastAt = Math.max(lastAt, post.at);
    }
    const replied = turns.some(turn => turn.threadId === main && turn.reply !== undefined);
    const topicMainTurnIds = new Set(liveTurns.filter(turn => turn.threadId === main).map(turn => turn.id));
    const mainThread = state.threads[main];
    let own: ThreadStatus;
    if (mainThread && topicMainTurnIds.size > 0) {
      const all = threadFacts(ledger, main, OWNER_PRINCIPAL, []);
      const ofTopic = (turnId: string) => topicMainTurnIds.has(turnId);
      const mainReason = conversation.bot.threadStatus(main, OWNER_PRINCIPAL).reason;
      const toolApproval = mainReason?.kind === 'tool_approval'
        && ofTopic(conversation.taskOwners().get(mainReason.taskId)?.turnId ?? '')
        ? { taskId: mainReason.taskId, approvalId: mainReason.approvalId } : undefined;
      const providerExhausted = mainReason?.kind === 'provider_exhausted'
        && mainReason.turnId !== undefined && ofTopic(mainReason.turnId)
        ? {
          turnId: mainReason.turnId,
          ...(mainReason.provider === undefined ? {} : { provider: mainReason.provider }),
          ...(mainReason.resetsAt === undefined ? {} : { resetsAt: mainReason.resetsAt }),
          ...(mainReason.scope === undefined ? {} : { scope: mainReason.scope }),
        } : undefined;
      const concurrencyFull = mainReason?.kind === 'concurrency_full' && ofTopic(mainReason.turnId)
        ? { turnId: mainReason.turnId, ...(mainReason.scope === undefined ? {} : { scope: mainReason.scope }) } : undefined;
      const topicTurns = all.turns.filter(turn => ofTopic(turn.id));
      const hasQueued = topicTurns.some(turn => turn.conclusion === undefined && turn.status !== 'blocked' && turn.id !== all.running);
      const status = threadStatus(mainThread, {
        turns: topicTurns,
        questions: all.questions.filter(id => ofTopic(state.questions[id]!.turnId)),
        cards: all.cards.filter(id => ofTopic(state.cards[id]!.turnId)),
        actions: all.actions.filter(id => ofTopic(state.cards[id]!.turnId)),
        ...(all.running !== undefined && ofTopic(all.running) ? { running: all.running } : {}),
        ahead: hasQueued ? all.ahead : [],
        ...(toolApproval === undefined ? {} : { toolApproval }),
        ...(providerExhausted === undefined ? {} : { providerExhausted }),
        ...(concurrencyFull === undefined ? {} : { concurrencyFull }),
      }).status as ThreadStatus;
      own = status === 'idle' ? (replied ? 'ready_for_review' : 'idle') : status;
    } else {
      own = !roots.size && this.#live(botId) ? 'working' : replied ? 'ready_for_review' : 'idle';
    }
    return { botId, calledBy, own, status: topStatus([own, ...threads.map(thread => thread.status)]), lastAt, threads, roots };
  }

  /** Every root the topic's work runs under, including answer roots of questions asked in its child threads. */
  #allTopicRoots(topicId: string): Set<string> {
    const state = stateOf(this.#conversation().bot.ledger.snapshot().application);
    const all = new Set<string>();
    for (const botRoots of expandTopicRoots(state, this.#topicRoots(topicId)).values()) {
      for (const root of botRoots) all.add(root);
    }
    return all;
  }

  #topicSpend(topicId: string): { total: number; byRoot: Map<string, number> } {
    const bot = this.#conversation().bot;
    const byRoot = new Map<string, number>();
    let total = 0;
    for (const root of this.#allTopicRoots(topicId)) {
      const tokens = bot.rootBudgetSpent(root).tokens;
      byRoot.set(root, tokens);
      total += tokens;
    }
    return { total, byRoot };
  }

  async #syncTopicBudgets(topic: TopicRow): Promise<void> {
    const { total, byRoot } = this.#topicSpend(topic.id);
    const bot = this.#conversation().bot;
    for (const [root, rootSpend] of byRoot) {
      const limit = rootTokenLimit(topic.budget, total, rootSpend);
      await bot.setRootLimit(root, limit === null ? null : { maxTokens: limit });
    }
  }

  #latestActivity(posts: readonly TopicPostRecord[], replies: readonly Reply[]): { from: string; text: string; at: number } {
    const latestPost = posts.filter(post => post.author === 'user').at(-1)!;
    const latestReply = replies.reduce<Reply | undefined>((latest, reply) => (latest === undefined || reply.at >= latest.at ? reply : latest), undefined);
    return latestReply && latestReply.at >= latestPost.at
      ? { from: latestReply.botId, text: latestReply.text, at: latestReply.at }
      : { from: 'user', text: latestPost.text, at: latestPost.at };
  }

  #topicSummary(topic: TopicRow, tags: readonly string[]): TopicSummary {
    const posts = this.#store.topicPosts(topic.id);
    const replies = this.#replies(topic.id);
    const userPosts = posts.filter(post => post.author === 'user');
    const latest = this.#latestActivity(posts, replies);
    const rows = this.#store.topicBots(topic.id);
    const workers = topic.archived ? [] : rows.map(row => this.#worker(topic.id, row));
    const unread = !topic.archived && replies.some(reply => reply.seq > topic.viewed);
    const budget = topic.budget === null ? null : topicBudgetView(topic, this.#topicSpend(topic.id).total);
    const budgetNeedsYou = !topic.archived && budget !== null && topicBudgetNeedsYou(budget.spent, budget.limit);
    const status = topic.archived ? 'resolved' : budgetNeedsYou ? 'needs_you' : topStatus(workers.map(worker => worker.status));
    return {
      id: topic.id, title: topic.title, tags, pinned: topic.pinned, archived: topic.archived, created: topic.created,
      at: latest.at, latest: { from: latest.from, text: latest.text }, bots: rows.map(row => row.botId),
      status, ...(budgetNeedsYou ? { reason: { kind: 'budget' as const } } : {}), budget, replies: replies.length, unread,
      toMain: userPosts[0]!.mentions.length === 0,
    };
  }

  #summary(groupId: string): GroupSummary {
    const group = this.#store.groups().find(row => row.id === groupId)!;
    const topics = this.#store.topics(groupId).filter(topic => !topic.archived).map(topic => this.#topicSummary(topic, []));
    return {
      id: group.id, name: group.name, announcement: group.announcement, topics: topics.length,
      at: topics.reduce<number | null>((at, topic) => Math.max(at ?? 0, topic.at), null), unread: topics.some(topic => topic.unread),
    };
  }

  #tags(groupId: string): Map<string, string[]> { return this.#store.topicTags(groupId); }

  async #closeThreads(topicId: string): Promise<void> {
    const conversation = this.#conversation();
    for (const row of this.#store.topicBots(topicId)) {
      for (const thread of this.#worker(topicId, row).threads) {
        if (conversation.bot.snapshot().threads[thread.threadId]?.state === 'open') await conversation.closeThread(thread.threadId);
      }
    }
  }

  #isArchiving(groupId: string, topicId?: string): boolean {
    return this.#archivingGroups.has(groupId) || (topicId !== undefined && this.#archivingTopics.has(topicId));
  }
  #requireNotArchiving(groupId: string, topicId?: string): void {
    if (this.#archivingGroups.has(groupId)) throw new StoreConflictError(`Group ${groupId} is archiving`);
    if (topicId !== undefined && this.#archivingTopics.has(topicId)) throw new StoreConflictError(`Topic ${topicId} is archiving`);
  }
  #bots(): BotRow[] { return this.#store.bots(); }
  #live(botId: string): boolean { return this.#bots().some(bot => bot.id === botId && !bot.archived); }
  #requireLive(botId: string): void {
    if (!this.#live(botId)) throw new BridgeError('invalid_params', `Unknown or archived Bot ${botId}`);
  }
  #requireMain(): string {
    const main = this.mainBotId();
    if (main === null) throw new StoreConflictError('There is no Bot to take the topic');
    return main;
  }
}

