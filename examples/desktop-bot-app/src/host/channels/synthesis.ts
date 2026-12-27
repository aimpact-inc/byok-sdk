/**
 * Multi-Bot topic synthesis (item 1) and pinned-topic verification (item 5b) for #3049.
 * Both ride on the existing owner-forward path (`conversation.forward`, bot authority) and record
 * `author: 'host'` rows in `topic_posts` so they stay idempotent and never spend `BOT_CALLS_PER_POST`.
 */
import { stateOf, type CollaborationState } from '@byok-sdk/bot-collaboration/host-kit';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import { splitReply } from '../conversation/next-prompt.ts';
import type { Conversation } from '../k8/conversation.ts';
import type { HostStore } from '../store/store.ts';
import type { BotRow, TopicForwardKind, TopicPostRecord, TopicRow, TranscriptEntry } from '../store/types.ts';
import type { ThreadStatus } from '../threads/project.ts';
import type { TopicThread, TopicWorker } from './view.ts';

export type ReplyEntry = Extract<TranscriptEntry, { kind: 'reply' }>;

export interface WorkerDetail extends TopicWorker {
  readonly own: ThreadStatus;
  readonly roots: ReadonlySet<string>;
}

export interface TopicSynthesisContext {
  readonly store: HostStore;
  readonly conversation: Conversation;
  readonly topic: TopicRow;
  readonly posts: readonly TopicPostRecord[];
  readonly workers: readonly WorkerDetail[];
  readonly replies: readonly ReplyEntry[];
  readonly liveBots: readonly BotRow[];
  readonly mainBotId: string | null;
  readonly deliver: (post: TopicPostRecord) => Promise<void>;
}

const SYNTHESIS_PREFIX = 'synthesis-';
const VERIFY_PREFIX = 'verify-';
const ACTIVE_STATUSES: ReadonlySet<ThreadStatus> = new Set(['working', 'waiting', 'needs_you']);

/** Whether a worker has no active work on `main` or any child thread. */
export function isWorkerSettled(worker: Pick<WorkerDetail, 'own' | 'threads'>): boolean {
  return !ACTIVE_STATUSES.has(worker.own) && worker.threads.every(thread => !ACTIVE_STATUSES.has(thread.status));
}

/**
 * Picks an independent verifier Bot for a pinned topic: the Main Bot if it did not work the topic,
 * else the oldest other live Bot; null when every live Bot worked the topic.
 */
export function pickVerifier(
  liveBots: readonly Pick<BotRow, 'id'>[],
  mainBotId: string | null,
  worked: ReadonlySet<string>,
): string | null {
  if (mainBotId !== null && !worked.has(mainBotId) && liveBots.some(bot => bot.id === mainBotId)) return mainBotId;
  return liveBots.find(bot => bot.id !== mainBotId && !worked.has(bot.id))?.id ?? null;
}

/**
 * Maps each forward root (and any `answer` continuations chained from it) in a topic to its forward kind and action id.
 * Used to keep synthesis and verification replies out of `@` call scanning and to prevent verification replies from
 * re-triggering synthesis.
 */
export function topicForwardOriginMap(
  store: HostStore,
  conversation: Conversation,
  topicId: string,
): { readonly kindByRoot: ReadonlyMap<string, TopicForwardKind>; readonly actionByRoot: ReadonlyMap<string, string> } {
  const kindByRoot = new Map<string, TopicForwardKind>();
  const actionByRoot = new Map<string, string>();
  for (const row of store.topicForwards(topicId)) {
    kindByRoot.set(row.turnId, row.kind);
    if (row.actionId !== undefined) actionByRoot.set(row.turnId, row.actionId);
  }
  const state = stateOf(conversation.bot.ledger.snapshot().application);
  let grew = true;
  while (grew) {
    grew = false;
    for (const question of Object.values(state.questions)) {
      if (question.answer === undefined) continue;
      const originTurn = state.turns[question.turnId];
      if (!originTurn) continue;
      const answerRoot = hash(['answer', question.id]);
      if (!kindByRoot.has(answerRoot) && kindByRoot.has(originTurn.root)) {
        kindByRoot.set(answerRoot, kindByRoot.get(originTurn.root)!);
        grew = true;
      }
      if (!actionByRoot.has(answerRoot) && actionByRoot.has(originTurn.root)) {
        actionByRoot.set(answerRoot, actionByRoot.get(originTurn.root)!);
        grew = true;
      }
    }
  }
  return { kindByRoot, actionByRoot };
}

/** Runs Item 1 (synthesis) then Item 5b (pinned-topic verification) for one topic; at most one new forward per pass. */
export async function processTopicFollowUps(ctx: TopicSynthesisContext): Promise<void> {
  if (await maybeSynthesize(ctx)) return;
  await maybeVerify(ctx);
}

function turnRootMap(store: HostStore, botIds: readonly string[]): Map<string, Map<string, string>> {
  return new Map(botIds.map(botId => [botId, new Map(store.turns(botId).map(turn => [turn.turnId, turn.root]))] as const));
}

function repliesUnderOwnerPost(
  ctx: TopicSynthesisContext,
  ownerPost: TopicPostRecord,
  rootsByBot: ReadonlyMap<string, ReadonlyMap<string, string>>,
  state: CollaborationState,
): ReplyEntry[] {
  const { store, conversation, topic, posts, replies } = ctx;
  const inputSeqs: number[] = [];
  for (const botId of ownerPost.targets) {
    const actionId = `${ownerPost.actionId}:${botId}`;
    const entry = store.transcript(conversation.mainThreadId(botId))
      .find(row => row.kind === 'input' && row.actionId === actionId);
    if (entry) inputSeqs.push(entry.seq);
  }
  if (!inputSeqs.length) return [];
  const startSeq = Math.min(...inputSeqs);

  const priorRoots = new Set<string>();
  const forwards = store.topicForwards(topic.id);
  for (const post of posts) {
    if (post.seq >= ownerPost.seq) break;
    if (post.kind === 'post') {
      for (const botId of post.targets) {
        const actionId = `${post.actionId}:${botId}`;
        const entry = store.transcript(conversation.mainThreadId(botId))
          .find(row => row.kind === 'input' && row.actionId === actionId);
        if (entry?.kind === 'input' && entry.turnId !== undefined) {
          priorRoots.add(rootsByBot.get(botId)?.get(entry.turnId) ?? entry.turnId);
        }
      }
    } else {
      for (const fwd of forwards) {
        if (fwd.actionId === post.actionId) priorRoots.add(fwd.turnId);
      }
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const question of Object.values(state.questions)) {
      if (question.answer === undefined) continue;
      const originTurn = state.turns[question.turnId];
      if (!originTurn || !priorRoots.has(originTurn.root)) continue;
      const answerRoot = hash(['answer', question.id]);
      if (!priorRoots.has(answerRoot)) {
        priorRoots.add(answerRoot);
        grew = true;
      }
    }
  }

  return [...replies]
    .sort((a, b) => a.seq - b.seq)
    .filter(reply => {
      if (reply.seq <= startSeq) return false;
      const root = rootsByBot.get(reply.botId)?.get(reply.turnId);
      return root === undefined || !priorRoots.has(root);
    });
}

function alreadyForwardedTo(store: HostStore, conversation: Conversation, state: CollaborationState, reply: ReplyEntry, botId: string): boolean {
  const main = conversation.mainThreadId(botId);
  const matches = (turn: { readonly botId: string; readonly threadId?: string; readonly forwardedFrom?: { readonly turnId: string; readonly inputId?: string } }) =>
    turn.botId === botId && turn.threadId === main && turn.forwardedFrom?.turnId === reply.turnId && turn.forwardedFrom.inputId === undefined;
  return Object.values(state.turns).some(matches) || store.turns(botId).some(row => matches(row.projection));
}

function botNameOf(store: HostStore): (botId: string) => string {
  const bots = new Map(store.bots().map(bot => [bot.id, bot.name] as const));
  return botId => bots.get(botId) ?? botId;
}

async function maybeSynthesize(ctx: TopicSynthesisContext): Promise<boolean> {
  const { store, conversation, topic, posts, workers, liveBots, deliver } = ctx;
  const ownerPosts = posts.filter(post => post.kind === 'post');
  const firstOwnerPost = ownerPosts[0];
  const latestOwnerPost = ownerPosts.at(-1);
  if (!firstOwnerPost || !latestOwnerPost || !latestOwnerPost.delivered) return false;

  const leadBotId = firstOwnerPost.targets[0];
  if (leadBotId === undefined || !liveBots.some(bot => bot.id === leadBotId)) return false;

  const actionId = `${SYNTHESIS_PREFIX}${latestOwnerPost.actionId}`;
  const existing = posts.find(post => post.actionId === actionId);
  if (existing) {
    if (!existing.delivered) {
      await deliver(existing);
      return true;
    }
    return false;
  }

  const liveSet = new Set(liveBots.map(bot => bot.id));
  const liveWorkers = workers.filter(worker => liveSet.has(worker.botId));
  if (!liveWorkers.length || !liveWorkers.every(isWorkerSettled)) return false;

  const state = stateOf(conversation.bot.ledger.snapshot().application);
  const rootsByBot = turnRootMap(store, workers.map(worker => worker.botId));
  const { kindByRoot } = topicForwardOriginMap(store, conversation, topic.id);
  const windowReplies = repliesUnderOwnerPost(ctx, latestOwnerPost, rootsByBot, state).filter(reply => {
    const root = rootsByBot.get(reply.botId)?.get(reply.turnId);
    const kind = root === undefined ? undefined : kindByRoot.get(root);
    return kind !== 'verify' && kind !== 'synthesis';
  });
  const otherReplies = windowReplies.filter(reply => reply.botId !== leadBotId);
  if (!otherReplies.length) return false;

  // K8 keys owner-forwards by (quoted turn, target thread), so pick an unforwarded reply to avoid Forward identity conflict.
  const pickQuote = (candidates: readonly ReplyEntry[]) => [...candidates].reverse()
    .find(reply => Object.hasOwn(state.turns, reply.turnId) && !alreadyForwardedTo(store, conversation, state, reply, leadBotId));
  const quoteReply = pickQuote(otherReplies) ?? pickQuote(windowReplies);
  if (!quoteReply) return false;

  const channel = store.channel(topic.channelId);
  const name = botNameOf(store);
  const note = [
    `[Channel topic] Channel "${channel.name}", topic "${topic.title}".`,
    ...(channel.announcement ? [`Channel announcement: ${channel.announcement}`] : []),
    'All other Bots have replied for the latest owner post. Write one concise summary reply for the owner that synthesizes everyone\'s findings.',
    'Refer to other Bots by plain name (without @) so you do not call them again.',
    '',
    'Replies from other Bots since the owner post:',
    ...otherReplies.map(reply => `- ${name(reply.botId)}: ${splitReply(reply.text).text}`),
  ].join('\n');

  const record = store.recordTopicPost({
    actionId,
    author: 'host',
    kind: 'synthesis',
    text: note,
    mentions: [],
    targets: [leadBotId],
    tags: [],
    refSeq: quoteReply.seq,
    topicId: topic.id,
  });
  await deliver(record);
  return true;
}

async function maybeVerify(ctx: TopicSynthesisContext): Promise<boolean> {
  const { store, conversation, topic, posts, workers, replies, liveBots, mainBotId, deliver } = ctx;
  if (!topic.pinned) return false;

  const ownerPosts = posts.filter(post => post.kind === 'post');
  const firstOwnerPost = ownerPosts[0];
  const latestOwnerPost = ownerPosts.at(-1);
  if (!firstOwnerPost || !latestOwnerPost || !latestOwnerPost.delivered) return false;

  const liveSet = new Set(liveBots.map(bot => bot.id));
  const liveWorkers = workers.filter(worker => liveSet.has(worker.botId));
  if (!liveWorkers.length || !liveWorkers.every(isWorkerSettled)) return false;

  const state = stateOf(conversation.bot.ledger.snapshot().application);
  const rootsByBot = turnRootMap(store, workers.map(worker => worker.botId));
  const { kindByRoot, actionByRoot } = topicForwardOriginMap(store, conversation, topic.id);
  const synthesisActionId = `${SYNTHESIS_PREFIX}${latestOwnerPost.actionId}`;
  const synthesisPost = posts.find(post => post.actionId === synthesisActionId);

  const worked = new Set<string>();
  const forwardKindsByBot = new Map<string, Set<TopicForwardKind>>();
  for (const row of store.topicForwards(topic.id)) {
    const set = forwardKindsByBot.get(row.botId) ?? new Set<TopicForwardKind>();
    set.add(row.kind);
    forwardKindsByBot.set(row.botId, set);
  }
  for (const worker of workers) {
    if (worker.calledBy !== 'host') {
      worked.add(worker.botId);
      continue;
    }
    const { inputs } = store.botTopicKeys(worker.botId);
    if (inputs.some(entry => entry.topicId === topic.id)) {
      worked.add(worker.botId);
      continue;
    }
    const kinds = forwardKindsByBot.get(worker.botId);
    if (kinds && [...kinds].some(kind => kind !== 'verify')) worked.add(worker.botId);
  }

  const windowReplies = repliesUnderOwnerPost(ctx, latestOwnerPost, rootsByBot, state);
  let resultReply: ReplyEntry | undefined;
  if (synthesisPost) {
    if (!synthesisPost.delivered) return false;
    resultReply = [...replies]
      .sort((a, b) => a.seq - b.seq)
      .filter(reply => {
        const root = rootsByBot.get(reply.botId)?.get(reply.turnId);
        return root !== undefined && actionByRoot.get(root) === synthesisActionId;
      })
      .at(-1);
  } else {
    const leadBotId = firstOwnerPost.targets[0];
    const workReplies = windowReplies.filter(reply => {
      const root = rootsByBot.get(reply.botId)?.get(reply.turnId);
      const kind = root === undefined ? undefined : kindByRoot.get(root);
      return kind !== 'verify' && kind !== 'synthesis';
    });
    if (workReplies.some(reply => reply.botId !== leadBotId)) return false;
    const topicWorkers = liveWorkers.filter(worker => worked.has(worker.botId));
    if (!topicWorkers.length || !topicWorkers.every(worker => worker.status === 'ready_for_review')) return false;
    resultReply = workReplies.at(-1);
  }
  if (!resultReply) return false;

  const actionId = `${VERIFY_PREFIX}${resultReply.seq}`;
  const existing = posts.find(post => post.actionId === actionId);
  if (existing) {
    if (!existing.delivered) {
      await deliver(existing);
      return true;
    }
    return false;
  }
  if (!Object.hasOwn(state.turns, resultReply.turnId)) return false;

  worked.add(resultReply.botId);

  const verifierId = pickVerifier(liveBots, mainBotId, worked);
  if (verifierId === null) return false;
  if (alreadyForwardedTo(store, conversation, state, resultReply, verifierId)) return false;

  const channel = store.channel(topic.channelId);
  const name = botNameOf(store);
  // A Bot never closes its thread (ADR-057 D7), so the evidence is the other replies under the owner post.
  const evidenceLines: string[] = [];
  for (const reply of windowReplies) {
    if (reply.seq === resultReply.seq) continue;
    const root = rootsByBot.get(reply.botId)?.get(reply.turnId);
    if (root !== undefined && kindByRoot.get(root) === 'verify') continue;
    evidenceLines.push(`- ${name(reply.botId)}: ${splitReply(reply.text).text}`);
  }

  const note = [
    `[Channel topic verification] Channel "${channel.name}", topic "${topic.title}".`,
    ...(channel.announcement ? [`Channel announcement: ${channel.announcement}`] : []),
    `This topic is pinned. Check ${name(resultReply.botId)}'s forwarded result against the owner request and the evidence below.`,
    'Reply with what passes and what does not. Refer to other Bots by plain name (without @).',
    '',
    `Owner post: ${latestOwnerPost.text}`,
    ...(evidenceLines.length ? ['', 'Evidence and supporting replies:', ...evidenceLines] : []),
  ].join('\n');

  const record = store.recordTopicPost({
    actionId,
    author: 'host',
    kind: 'verify',
    text: note,
    mentions: [],
    targets: [verifierId],
    tags: [],
    refSeq: resultReply.seq,
    topicId: topic.id,
  });
  await deliver(record);
  return true;
}
