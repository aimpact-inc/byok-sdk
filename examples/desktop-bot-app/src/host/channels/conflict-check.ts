/**
 * Looks for conflicts between topics. Every two hours, when at least two topics had activity since the last check, the Main
 * Bot gets a short description of them, in a thread of its own that no topic and no chat reads. It has only the word of a
 * Bot. The owner hears of it when the Bot asks him.
 */
import { randomUUID } from 'node:crypto';
import { type ThreadId, type TurnView, botId, turnId } from '@byok-sdk/bot-collaboration/next';
import { DIRECT_OWNER, toTitle } from '@byok-sdk/bot-collaboration/next/rules';
import { type Board, type BotsHost, checkThread, topicThread } from '../bots/contract.ts';
import type { HostStore } from '../store/store.ts';
import type { TopicDecision } from '../store/types.ts';
import { type TopicReply, cutBytes } from './synthesis.ts';

/** How often the Host checks for conflicts across active topics; no user setting. */
export const CONFLICT_CHECK_MS = 2 * 60 * 60 * 1000;
/** The characters (code points) of the last post of the owner and of the last answer. */
export const CONFLICT_CHECK_TEXT_MAX_CODE_POINTS = 600;
/** How many decisions of a topic the check reads, the newest ones. */
export const CONFLICT_CHECK_DECISIONS_MAX = 5;
/** The space for the whole request of a check. */
export const CONFLICT_CHECK_MAX_BYTES = 16 * 1024;

const FILES_PER_TOPIC_MAX = 50;

/** What `TopicService` knows of a topic. */
export interface TopicActivity {
  readonly turns: ReadonlyMap<string, readonly TurnView[]>;
  readonly replies: readonly TopicReply[];
  readonly decisions: readonly TopicDecision[];
}

export interface ConflictCheckerOptions {
  readonly store: HostStore;
  readonly host: Pick<BotsHost, 'tenant' | 'turns' | 'command' | 'now'>;
  readonly board: Pick<Board, 'current'>;
  readonly activityOf: (topicId: string) => Promise<TopicActivity>;
}

export interface ConflictCheckResult {
  readonly checked: boolean;
  readonly activeTopics: number;
}

export interface ActiveTopicDigest {
  readonly topicId: string;
  readonly title: string;
  readonly channelName: string;
  readonly bots: readonly { readonly name: string; readonly status: string; readonly provider?: string }[];
  readonly files: readonly string[];
  readonly latestOwnerPost?: string;
  readonly latestBotReply?: { readonly bot: string; readonly text: string };
  readonly decisions: readonly TopicDecision[];
}

function capCodePoints(text: string, max: number): string {
  const points = [...text];
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : text;
}

function formatTopicBlock(topic: ActiveTopicDigest, maxBytes = Infinity): string {
  const bots = topic.bots.map(({ name, status, provider }) => `${name} (${status}${provider === undefined ? '' : `, provider: ${provider}`})`);
  const lines = [
    `- Topic "${topic.title}" (channel "${topic.channelName}"):`,
    `  Bots: ${bots.length ? bots.join('; ') : 'none'}`,
    `  Files touched: ${topic.files.length ? topic.files.join(', ') : 'none recorded'}`,
  ];
  if (topic.latestOwnerPost !== undefined) {
    lines.push(`  Latest owner post: ${capCodePoints(topic.latestOwnerPost, CONFLICT_CHECK_TEXT_MAX_CODE_POINTS)}`);
  }
  if (topic.latestBotReply !== undefined) {
    lines.push(`  Latest Bot reply (${topic.latestBotReply.bot}): ${capCodePoints(topic.latestBotReply.text, CONFLICT_CHECK_TEXT_MAX_CODE_POINTS)}`);
  }
  const decisions = topic.decisions.slice(-CONFLICT_CHECK_DECISIONS_MAX);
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
  return lines.map(line => cutBytes(line, limit)).join('\n');
}

/**
 * The request of a check, with as many topics as fit into `maxBytes`, and how many those are. `exhausted` has the models
 * whose quota is used up, each with a word about when it comes back.
 */
export function conflictCheckRequest(
  topics: readonly ActiveTopicDigest[], exhausted: ReadonlyMap<string, string>, maxBytes = CONFLICT_CHECK_MAX_BYTES,
): { readonly text: string; readonly included: number } {
  const header = [
    '[Cross-topic conflict check]',
    'Review the active topics below for:',
    '1. The same files touched by different topics',
    '2. Premises or decisions that contradict across topics',
    '3. Competition for the same exhausted provider quota',
    '',
    'If there is a conflict, ask the owner with ask_user naming the conflicting topics. Otherwise reply with one word (e.g. "OK").',
    '',
    'Active topics:',
  ].join('\n');
  const quotas = [...exhausted].sort(([a], [b]) => a.localeCompare(b)).map(([provider, detail]) => `- ${provider}: ${detail}`);
  const footer = quotas.length ? cutBytes(['', 'Exhausted providers:', ...quotas].join('\n'), Math.floor(maxBytes / 4)) : '';
  const headerBytes = Buffer.byteLength(header, 'utf8');
  const footerBytes = footer ? Buffer.byteLength(`\n${footer}`, 'utf8') : 0;
  const included: string[] = [];
  let usedBytes = headerBytes + footerBytes;
  const noticeBytes = topics.length > 2
    ? Buffer.byteLength(`\n- (${topics.length} more active topics omitted for input budget)`)
    : 0;
  const pairBudget = Math.floor((maxBytes - usedBytes - noticeBytes) / 2) - 1;
  const firstPair = topics.slice(0, 2).map(topic => formatTopicBlock(topic));
  if (firstPair.length === 2 && pairBudget >= 256 && firstPair.reduce((sum, block) => sum + Buffer.byteLength(block), 0) > 2 * pairBudget) {
    firstPair.splice(0, 2, ...topics.slice(0, 2).map(topic => formatTopicBlock(topic, pairBudget)));
  }
  let includedTopics = 0;
  for (const [i, topic] of topics.entries()) {
    const block = firstPair[i] ?? formatTopicBlock(topic);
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
  return { text: cutBytes(result, maxBytes), included: includedTopics };
}

export class ConflictChecker {
  readonly #store: HostStore;
  readonly #host: ConflictCheckerOptions['host'];
  readonly #board: ConflictCheckerOptions['board'];
  readonly #activityOf: ConflictCheckerOptions['activityOf'];
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<ConflictCheckResult> | undefined;

  constructor({ store, host, board, activityOf }: ConflictCheckerOptions) {
    this.#store = store;
    this.#host = host;
    this.#board = board;
    this.#activityOf = activityOf;
  }

  start(): void {
    this.#timer = setInterval(() => {
      void this.checkNow().catch(error => console.error('The check for conflicts between topics failed:', error));
    }, CONFLICT_CHECK_MS);
    this.#timer.unref();
  }

  /** Ends the timer and waits for a check that runs. */
  async stop(): Promise<void> {
    clearInterval(this.#timer);
    await this.#running?.catch(() => {});
  }

  /** Checks now, as the timer does. */
  checkNow(): Promise<ConflictCheckResult> {
    this.#running ??= this.#check().finally(() => { this.#running = undefined; });
    return this.#running;
  }

  async #check(): Promise<ConflictCheckResult> {
    const { tenant, turns: { bots } } = this.#host;
    const main = this.#store.bots().find(bot => !bot.archived);
    if (main === undefined) return { checked: false, activeTopics: 0 };
    const bot = botId(main.id);
    const thread = await bots.thread(tenant, checkThread(bot));
    // The check before has not ended.
    if (thread?.running || (thread?.state.kind === 'open' && thread.state.queue.length > 0)) return { checked: false, activeTopics: 0 };

    const now = Number(this.#host.now());
    const { active, exhausted } = await this.#activeTopics();
    if (active.length < 2) return { checked: false, activeTopics: active.length };
    const { text, included } = conflictCheckRequest(active, exhausted);
    if (included < 2) return { checked: false, activeTopics: active.length };

    const id = checkThread(bot);
    if (thread === null) {
      const title = toTitle('Conflicts between topics');
      await this.#host.command({ intent: { kind: 'open_thread', bot, id, forRoutine: false, title, provider: null, availability: 'available' } });
    } else if (thread.state.kind === 'closed') {
      await this.#host.command({ intent: { kind: 'reopen_thread', thread: id } });
    }
    await this.#ask(id, text);
    // The last topic of this check comes again in the next one, so that it is compared with those that did not fit.
    this.#store.setConflictCheckAt(now, included < active.length ? active.slice(0, included - 1).map(({ topicId }) => topicId) : undefined);
    return { checked: true, activeTopics: active.length };
  }

  async #ask(thread: ThreadId, request: string): Promise<void> {
    const { tenant, turns, now } = this.#host;
    await turns.bots.execute(tenant, {
      intent: { kind: 'trigger', thread, new: turnId(`check/${randomUUID()}`), request, authority: 'bot', audience: DIRECT_OWNER },
    }, now());
  }

  /** The topics with something new, those that wait longest first, so that new activity never holds one back. */
  async #activeTopics(): Promise<{ readonly active: readonly ActiveTopicDigest[]; readonly exhausted: ReadonlyMap<string, string> }> {
    const store = this.#store;
    const last = store.conflictCheckAt();
    const progress = store.conflictCheckProgress();
    const channels = new Map(store.channels().map(channel => [channel.id, channel.name]));
    const names = new Map(store.bots().map(bot => [bot.id, bot.name]));
    const nameOf = (id: string) => names.get(id) ?? id;
    const { threads } = await this.#board.current();
    const exhausted = new Map<string, string>();
    for (const { reason } of threads.values()) {
      if (reason?.kind !== 'provider_exhausted' || reason.provider === undefined) continue;
      exhausted.set(reason.provider, reason.resetsAt === undefined ? 'exhausted' : `exhausted until ${reason.resetsAt}`);
    }

    const active: { readonly digest: ActiveTopicDigest; readonly at: number }[] = [];
    for (const topic of store.liveTopics()) {
      const posts = store.topicPosts(topic.id);
      const files = store.topicFiles(topic.id);
      const { turns, replies, decisions } = await this.#activityOf(topic.id);
      const ends = [...turns.values()].flat().flatMap(({ end }) => (end === null ? [] : [end.at]));
      const at = Math.max(topic.created, ...posts.map(post => post.at), ...files.map(file => file.at), ...decisions.map(decision => decision.at), ...ends);
      if (at <= Math.max(last, progress.get(topic.id) ?? 0)) continue;

      const ownPost = posts.findLast(post => post.author === 'user')?.text;
      const reply = replies.at(-1);
      active.push({
        at,
        digest: {
          topicId: topic.id,
          title: topic.title,
          channelName: channels.get(topic.channelId) ?? topic.channelId,
          bots: store.topicBots(topic.id).map(row => {
            const thread = threads.get(topicThread(topic.id, botId(row.botId)));
            return { name: nameOf(row.botId), status: thread?.status ?? 'idle', ...(thread?.provider === undefined ? {} : { provider: thread.provider }) };
          }),
          files: files.map(file => file.path).slice(0, FILES_PER_TOPIC_MAX),
          ...(ownPost === undefined ? {} : { latestOwnerPost: ownPost }),
          ...(reply === undefined ? {} : { latestBotReply: { bot: nameOf(reply.botId), text: reply.text } }),
          decisions,
        },
      });
    }
    active.sort((a, b) => a.at - b.at || a.digest.topicId.localeCompare(b.digest.topicId));
    return { active: active.map(({ digest }) => digest), exhausted };
  }
}
