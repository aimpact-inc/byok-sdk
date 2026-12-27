/**
 * Periodic cross-topic conflict check (item 8 of #3049). Every {@link CONFLICT_CHECK_MS} (2 hours), when at least two
 * unarchived topics had activity since the last check, the Host sends a bounded snapshot of those topics to the Main
 * Bot's `main` on its own hidden root (not tied to a topic), with bot authority. The Main Bot's input and plain replies on that root are
 * filtered out of the conversation view; any `ask_user` question from it still reaches the owner as usual.
 */
import { randomUUID } from 'node:crypto';
import type { BotRuntimeAccess } from '@byok-sdk/bot-collaboration';
import type { CollaborationState } from '@byok-sdk/bot-collaboration';
import { DEFAULT_CONTEXT_MAX_BYTES } from '@byok-sdk/bot-collaboration/host-kit';
import { hash } from '@byok-sdk/kernel';
import { splitReply } from '../conversation/next-prompt.ts';
import { OWNER_PRINCIPAL, type Conversation } from '../k8/conversation.ts';
import type { HostStore } from '../store/store.ts';
import type { TopicDecision } from '../store/types.ts';

/** How often the Host checks for conflicts across active topics; no user setting. */
export const CONFLICT_CHECK_MS = 2 * 60 * 60 * 1000;
/** Quota usage ratio at or above which a provider is flagged as low. */
export const LOW_QUOTA_RATIO = 0.8;
/** Maximum Unicode code points included for a topic's latest owner post or latest Bot reply. */
export const CONFLICT_CHECK_TEXT_MAX_CODE_POINTS = 600;
/** Maximum recent decisions included per active topic (newest N from `topic_decisions`). */
export const CONFLICT_CHECK_DECISIONS_MAX = 5;
/**
 * Total UTF-8 byte cap for one conflict-check input: half of K8's `DEFAULT_CONTEXT_MAX_BYTES` (32 KiB)
 * ContextPack budget on the hidden root, leaving the other half for roster, thread overview, and providers.
 */
export const CONFLICT_CHECK_MAX_BYTES = Math.floor(DEFAULT_CONTEXT_MAX_BYTES / 2);

const FILES_PER_TOPIC_MAX = 50;

export interface ConflictCheckerOptions {
  readonly store: HostStore;
  readonly conversation: () => Conversation;
  readonly runtime: Pick<BotRuntimeAccess, 'accounts'>;
  readonly changed: () => void;
}

export interface ConflictCheckResult {
  readonly checked: boolean;
  readonly activeTopics: number;
  readonly turnId?: string;
}

export interface ProviderQuotaIssue {
  readonly provider: string;
  readonly status: 'low' | 'exhausted';
  readonly detail: string;
}

export interface ActiveTopicDigest {
  readonly topicId: string;
  readonly title: string;
  readonly channelName: string;
  readonly bots: readonly string[];
  readonly openThreads: readonly { readonly title: string; readonly bot: string; readonly status: string; readonly provider?: string }[];
  readonly files: readonly string[];
  readonly providers: readonly string[];
  readonly latestOwnerPost?: string;
  readonly latestBotReply?: { readonly bot: string; readonly text: string };
  readonly decisions?: readonly TopicDecision[];
}

function capCodePoints(text: string, max: number): string {
  const points = [...text];
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : text;
}

function cutUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '…';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) return '';
  let budget = maxBytes - suffixBytes;
  let out = '';
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (chBytes > budget) break;
    out += ch;
    budget -= chBytes;
  }
  return `${out}${suffix}`;
}

function formatTopicBlock(
  topic: ActiveTopicDigest,
  quotaIssues: ReadonlyMap<string, ProviderQuotaIssue>,
  maxBytes = Infinity,
): string {
  const lines = [
    `- Topic "${topic.title}" (channel "${topic.channelName}"):`,
    `  Bots: ${topic.bots.length ? topic.bots.join(', ') : 'none'}`,
    `  Open threads: ${topic.openThreads.length
      ? topic.openThreads.map(t => `"${t.title}" (${t.bot}, ${t.status}${t.provider ? `, provider: ${t.provider}` : ''})`).join('; ')
      : 'none'}`,
    `  Files touched: ${topic.files.length ? topic.files.join(', ') : 'none recorded'}`,
  ];
  const providers = topic.providers.map(provider => {
    const issue = quotaIssues.get(provider);
    return issue ? `${provider} (${issue.detail})` : provider;
  });
  if (providers.length) lines.push(`  Providers in use: ${providers.join(', ')}`);
  if (topic.latestOwnerPost !== undefined) {
    lines.push(`  Latest owner post: ${capCodePoints(topic.latestOwnerPost, CONFLICT_CHECK_TEXT_MAX_CODE_POINTS)}`);
  }
  if (topic.latestBotReply !== undefined) {
    lines.push(`  Latest Bot reply (${topic.latestBotReply.bot}): ${capCodePoints(topic.latestBotReply.text, CONFLICT_CHECK_TEXT_MAX_CODE_POINTS)}`);
  }
  const decisions = (topic.decisions ?? []).slice(-CONFLICT_CHECK_DECISIONS_MAX);
  if (decisions.length) {
    lines.push('  Recent decisions:');
    for (const decision of decisions) {
      const consequence = decision.consequence === undefined ? '' : ` (${decision.consequence})`;
      lines.push(`    - [${decision.kind}, by ${decision.by}] ${decision.question} -> ${decision.answer}${consequence}`);
    }
  }
  const block = lines.join('\n');
  if (Buffer.byteLength(block) <= maxBytes) return block;

  // Keep short fields intact and share the remaining bytes across long ones. A large
  // decision or thread list must not crowd out another topic or its file paths.
  const sizes = lines.map(line => Buffer.byteLength(line)).sort((a, b) => a - b);
  let remaining = maxBytes - (lines.length - 1);
  let limit = 0;
  for (const [i, size] of sizes.entries()) {
    limit = Math.floor(remaining / (sizes.length - i));
    if (size >= limit) break;
    remaining -= size;
  }
  return lines.map(line => cutUtf8(line, limit)).join('\n');
}

function providerQuotaIssues(
  state: CollaborationState,
  conversation: Conversation,
  runtime: Pick<BotRuntimeAccess, 'accounts'>,
  now: number,
): Map<string, ProviderQuotaIssue> {
  const issues = new Map<string, ProviderQuotaIssue>();
  const exhaustedMarks = state.providers?.exhausted ?? {};
  const usage = state.providers?.usage ?? {};
  const templates = conversation.modelTemplates();
  for (const [key, template] of Object.entries(templates)) {
    const { target } = template.payload;
    if (target.lane !== 'harness') continue;
    const runtimeId = target.harnessId;
    const modelId = 'modelId' in target.selection ? target.selection.modelId : undefined;
    const accounts: (string | null)[] = [
      null,
      ...(runtime.accounts?.(template.deviceId, runtimeId).filter(row => !row.paused).map(row => row.id) ?? []),
    ];
    let exhaustedCount = 0;
    let earliestReset: number | undefined;
    const availableLoads: number[] = [];
    for (const account of accounts) {
      const mark = exhaustedMarks[hash([template.deviceId, key, account])];
      if (mark && mark.until > now) {
        exhaustedCount += 1;
        earliestReset = earliestReset === undefined ? mark.until : Math.min(earliestReset, mark.until);
        continue;
      }
      const read = usage[hash([template.deviceId, runtimeId, account])];
      if (!read || read.kind !== 'available') continue;
      let worstRatio = 0;
      for (const window of read.windows) {
        if (window.scope !== undefined && window.scope.kind !== 'account' && window.scope.name !== modelId) continue;
        if (window.usedRatio > worstRatio) worstRatio = window.usedRatio;
      }
      if (read.rateLimited || worstRatio >= 1) {
        exhaustedCount += 1;
      } else {
        availableLoads.push(worstRatio);
      }
    }
    if (exhaustedCount === accounts.length) {
      issues.set(key, {
        provider: key,
        status: 'exhausted',
        detail: earliestReset === undefined ? 'exhausted (100% used)' : `exhausted until ${new Date(earliestReset).toISOString()}`,
      });
    } else if (exhaustedCount > 0) {
      issues.set(key, { provider: key, status: 'low', detail: `low (${exhaustedCount}/${accounts.length} accounts exhausted)` });
    } else if (availableLoads.length > 0) {
      const bestLoad = Math.min(...availableLoads);
      if (bestLoad >= LOW_QUOTA_RATIO) {
        issues.set(key, { provider: key, status: 'low', detail: `low (${Math.round(bestLoad * 100)}% used)` });
      }
    }
  }
  for (const mark of Object.values(exhaustedMarks)) {
    if (mark.until <= now || Object.hasOwn(templates, mark.provider) || issues.has(mark.provider)) continue;
    issues.set(mark.provider, {
      provider: mark.provider,
      status: 'exhausted',
      detail: `exhausted until ${new Date(mark.until).toISOString()}`,
    });
  }
  return issues;
}

function coordinatorProvider(state: CollaborationState, botId: string): string | undefined {
  const cfg = state.providers?.configuration;
  return cfg?.bots?.[botId]?.coordinator ?? cfg?.coordinator;
}

/** Formats the conflict-check input given to the Main Bot's `main` on its hidden root, strictly within `maxBytes` UTF-8 bytes. */
export function conflictCheckPrompt(
  topics: readonly ActiveTopicDigest[],
  quotaIssues: ReadonlyMap<string, ProviderQuotaIssue>,
  maxBytes = CONFLICT_CHECK_MAX_BYTES,
): string {
  return conflictCheckBatch(topics, quotaIssues, maxBytes).prompt;
}

function conflictCheckBatch(
  topics: readonly ActiveTopicDigest[],
  quotaIssues: ReadonlyMap<string, ProviderQuotaIssue>,
  maxBytes = CONFLICT_CHECK_MAX_BYTES,
): { prompt: string; included: number } {
  const header = [
    '[Cross-topic conflict check]',
    'Review the active topics below for:',
    '1. The same files touched by different topics',
    '2. Premises or decisions that contradict across topics',
    '3. Competition for the same low or exhausted provider quota',
    '',
    'If there is a conflict, ask the owner with ask_user naming the conflicting topics. Otherwise reply with one word (e.g. "OK").',
    '',
    'Active topics:',
  ].join('\n');
  const flagged = [...quotaIssues.values()].sort((a, b) => a.provider.localeCompare(b.provider));
  const quotaSummary = flagged.length
    ? ['', 'Low or exhausted providers:', ...flagged.map(issue => `- ${issue.provider}: ${issue.detail}`)].join('\n')
    : '';
  const footer = cutUtf8(quotaSummary, Math.floor(maxBytes / 4));
  const headerBytes = Buffer.byteLength(header, 'utf8');
  const footerBytes = footer ? Buffer.byteLength(`\n${footer}`, 'utf8') : 0;
  const included: string[] = [];
  let usedBytes = headerBytes + footerBytes;
  const noticeBytes = topics.length > 2
    ? Buffer.byteLength(`\n- (${topics.length} more active topics omitted for input budget)`)
    : 0;
  const pairBudget = Math.floor((maxBytes - usedBytes - noticeBytes) / 2) - 1;
  const firstPair = topics.slice(0, 2).map(topic => formatTopicBlock(topic, quotaIssues));
  if (firstPair.length === 2 && pairBudget >= 256 && firstPair.reduce((sum, block) => sum + Buffer.byteLength(block), 0) > 2 * pairBudget) {
    for (let i = 0; i < 2; i++) firstPair[i] = formatTopicBlock(topics[i]!, quotaIssues, pairBudget);
  }
  let includedTopics = 0;
  for (let i = 0; i < topics.length; i++) {
    const block = firstPair[i] ?? formatTopicBlock(topics[i]!, quotaIssues);
    const blockBytes = Buffer.byteLength(`\n${block}`, 'utf8');
    const remaining = topics.length - (i + 1);
    const reserveOmission = remaining > 0
      ? Buffer.byteLength(`\n- (${remaining} more active topics omitted for input budget)`, 'utf8')
      : 0;
    if (usedBytes + blockBytes + reserveOmission <= maxBytes) {
      included.push(block);
      includedTopics++;
      usedBytes += blockBytes;
      continue;
    }
    const omitted = topics.length - i;
    const notice = `- (${omitted} more active topic${omitted === 1 ? '' : 's'} omitted for input budget)`;
    if (usedBytes + Buffer.byteLength(`\n${notice}`, 'utf8') <= maxBytes) included.push(notice);
    break;
  }
  const result = [header, ...included, ...(footer ? [footer] : [])].join('\n');
  return { prompt: cutUtf8(result, maxBytes), included: includedTopics };
}

export class ConflictChecker {
  readonly #store: HostStore;
  readonly #conversation: () => Conversation;
  readonly #runtime: Pick<BotRuntimeAccess, 'accounts'>;
  readonly #changed: () => void;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<ConflictCheckResult> | undefined;
  #stopped = false;

  constructor(options: ConflictCheckerOptions) {
    this.#store = options.store;
    this.#conversation = options.conversation;
    this.#runtime = options.runtime;
    this.#changed = options.changed;
  }

  start(): void {
    if (this.#timer !== undefined || this.#stopped) return;
    this.#timer = setInterval(() => {
      void this.checkNow().catch(error => {
        console.error('Cross-topic conflict check failed:', error);
      });
    }, CONFLICT_CHECK_MS);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    await this.settled();
  }

  async settled(): Promise<void> {
    while (this.#running) await this.#running;
  }

  /** Runs one conflict check pass immediately (used by the 2-hour timer and tests). */
  checkNow(): Promise<ConflictCheckResult> {
    if (this.#running) return this.#running;
    const run = this.#runOnce().finally(() => {
      if (this.#running === run) this.#running = undefined;
    });
    this.#running = run;
    return run;
  }

  async #runOnce(): Promise<ConflictCheckResult> {
    if (this.#stopped) return { checked: false, activeTopics: 0 };
    const mainBot = this.#store.bots().find(bot => !bot.archived);
    if (!mainBot) return { checked: false, activeTopics: 0 };

    const conversation = this.#conversation();
    await conversation.flushProjections();
    const state = conversation.bot.snapshot();

    // Do not overlap a second conflict check while a prior conflict-check Turn is still running.
    const existingHidden = conversation.hiddenRoots(mainBot.id);
    if (Object.values(state.turns).some(turn => turn.botId === mainBot.id && turn.conclusion === undefined && existingHidden.get(turn.root) === 'conflict_check')) {
      return { checked: false, activeTopics: 0 };
    }

    const lastCheckAt = this.#store.conflictCheckAt();
    const progress = this.#store.conflictCheckProgress();
    const now = Date.now();
    const channelsById = new Map(this.#store.channels().map(channel => [channel.id, channel.name] as const));
    const botsById = new Map(this.#store.bots().map(bot => [bot.id, bot] as const));
    const botName = (id: string) => botsById.get(id)?.name ?? id;
    const threadTimes = this.#store.threadTimes();

    const active: Array<{ readonly digest: ActiveTopicDigest; readonly activityAt: number }> = [];
    for (const topic of this.#store.liveTopics()) {
      const posts = this.#store.topicPosts(topic.id);
      const topicBots = this.#store.topicBots(topic.id);
      const decisions = this.#store.topicDecisions(topic.id);
      const storedFiles = this.#store.topicFiles(topic.id);
      const rootsByBot = this.#store.topicRoots(topic.id);
      for (const row of topicBots) {
        const live = new Set<string>();
        for (const [root, ownerTopicId] of conversation.topicRoots(row.botId)) {
          if (ownerTopicId === topic.id) live.add(root);
        }
        if (live.size) rootsByBot.set(row.botId, live);
      }

      let activityAt = topic.created;
      for (const post of posts) if (post.at > activityAt) activityAt = post.at;
      for (const decision of decisions) if (decision.at > activityAt) activityAt = decision.at;

      const files = new Set<string>();
      for (const file of storedFiles) {
        files.add(file.path);
        if (file.at > activityAt) activityAt = file.at;
      }

      const providers = new Set<string>();
      const openThreads: Array<{ title: string; bot: string; status: string; provider?: string }> = [];
      const seenThreads = new Set<string>();
      let latestReply: { readonly bot: string; readonly text: string; readonly at: number; readonly seq: number } | undefined;

      for (const row of topicBots) {
        const roots = rootsByBot.get(row.botId);
        if (!roots || !roots.size) continue;
        const main = conversation.mainThreadId(row.botId);
        const storedTurns = this.#store.turns(row.botId).filter(turn => roots.has(turn.root));
        const liveTurns = Object.values(state.turns).filter(turn => turn.botId === row.botId && roots.has(turn.root));
        const rootOf = new Map(this.#store.turns(row.botId).map(turn => [turn.turnId, turn.root]));
        for (const entry of this.#store.transcript(main)) {
          if (entry.kind === 'reply' && roots.has(rootOf.get(entry.turnId) ?? '')) {
            if (entry.at > activityAt) activityAt = entry.at;
            if (latestReply === undefined || entry.at > latestReply.at || (entry.at === latestReply.at && entry.seq > latestReply.seq)) {
              latestReply = { bot: botName(row.botId), text: splitReply(entry.text).text, at: entry.at, seq: entry.seq };
            }
          }
        }
        let sawThreadOrTurnProvider = false;
        for (const turn of storedTurns) {
          if (turn.projection.endedAt !== undefined && turn.projection.endedAt > activityAt) activityAt = turn.projection.endedAt;
          if (turn.projection.provider !== undefined) {
            providers.add(turn.projection.provider);
            sawThreadOrTurnProvider = true;
          }
          for (const path of turn.projection.memoryWarning ?? []) files.add(path);
        }
        for (const turn of liveTurns) {
          if (turn.endedAt !== undefined && turn.endedAt > activityAt) activityAt = turn.endedAt;
          if (turn.provider !== undefined) {
            providers.add(turn.provider);
            sawThreadOrTurnProvider = true;
          }
          for (const path of turn.memoryWarning ?? []) files.add(path);
        }

        const childIds = [...new Set([
          ...storedTurns.map(turn => turn.threadId),
          ...liveTurns.map(turn => turn.threadId),
        ].filter((id): id is string => id !== undefined && id !== main))];

        for (const threadId of childIds) {
          if (seenThreads.has(threadId)) continue;
          seenThreads.add(threadId);
          const thread = state.threads[threadId];
          const threadAt = Math.max(threadTimes.get(threadId) ?? 0, thread ? thread.createdAt : 0);
          if (threadAt > activityAt) activityAt = threadAt;
          if (thread) {
            if (thread.provider !== undefined) {
              providers.add(thread.provider);
              sawThreadOrTurnProvider = true;
            }
            if (thread.state === 'open') {
              openThreads.push({
                title: thread.title,
                bot: botName(row.botId),
                status: conversation.bot.threadStatus(threadId, OWNER_PRINCIPAL).status,
                ...(thread.provider === undefined ? {} : { provider: thread.provider }),
              });
            }
          }
          for (const entry of this.#store.transcript(threadId)) {
            if (entry.kind === 'reply' && entry.at > activityAt) activityAt = entry.at;
          }
        }
        if (!sawThreadOrTurnProvider) {
          const configured = coordinatorProvider(state, row.botId);
          if (configured !== undefined) providers.add(configured);
        }
      }

      if (activityAt <= Math.max(lastCheckAt, progress.get(topic.id) ?? 0)) continue;

      const latestOwnerPost = posts.filter(post => post.author === 'user').at(-1)?.text;
      active.push({
        activityAt,
        digest: {
          topicId: topic.id,
          title: topic.title,
          channelName: channelsById.get(topic.channelId) ?? topic.channelId,
          bots: topicBots.map(row => botName(row.botId)),
          openThreads,
          files: [...files].sort().slice(0, FILES_PER_TOPIC_MAX),
          providers: [...providers].sort(),
          ...(latestOwnerPost === undefined ? {} : { latestOwnerPost: capCodePoints(latestOwnerPost, CONFLICT_CHECK_TEXT_MAX_CODE_POINTS) }),
          ...(latestReply === undefined ? {} : { latestBotReply: { bot: latestReply.bot, text: capCodePoints(latestReply.text, CONFLICT_CHECK_TEXT_MAX_CODE_POINTS) } }),
          ...(decisions.length ? { decisions: decisions.slice(-CONFLICT_CHECK_DECISIONS_MAX) } : {}),
        },
      });
    }

    if (active.length < 2) return { checked: false, activeTopics: active.length };

    // Drain older outstanding work first so fresh activity cannot starve an omitted topic.
    active.sort((a, b) => a.activityAt - b.activityAt || a.digest.topicId.localeCompare(b.digest.topicId));
    const quotaIssues = providerQuotaIssues(state, conversation, this.#runtime, now);
    const { prompt, included } = conflictCheckBatch(active.map(entry => entry.digest), quotaIssues);
    if (included < 2) return { checked: false, activeTopics: active.length };
    const actionId = `conflict-check-${now}-${randomUUID().slice(0, 8)}`;
    const mainThread = conversation.mainThreadId(mainBot.id);
    this.#store.recordHiddenRoot(actionId, mainBot.id, 'conflict_check');
    const turnId = await conversation.send(actionId, mainBot.id, mainThread, prompt);
    // Overlap adjacent batches by one topic, including when only a single topic was omitted.
    // Persist only after send succeeds, and leave the global checkpoint alone until the final batch.
    const partial = included < active.length ? active.slice(0, included - 1).map(entry => entry.digest.topicId) : undefined;
    this.#store.setConflictCheckAt(now, partial);
    this.#changed();
    return { checked: true, activeTopics: active.length, turnId };
  }
}
