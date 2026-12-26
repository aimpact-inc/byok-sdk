import { utf8ByteLength } from '../rules/utf8.js';
import {
  extensionRowMapKey,
  StoreConflictError,
  type ExtensionRowStore,
  type RowChange,
  type RowCheck,
  type RowKey,
  type RunChangeInput,
  type RunMail,
  type RunStore,
  type TenantId,
  type Versioned,
} from '@byok-sdk/core';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import {
  BOT_AREAS,
  botClock,
  botHasStoppedSince,
  CARD_END_UNCLEAR_INDEX,
  cardStepEndsAt,
  isThreadActive,
  placesForCard,
  placesForCardEnd,
  placesForQuestion,
  placesForRoot,
  placesForRule,
  placesForThread,
  ROOT_REPORTS_DUE_INDEX,
  rootContinuationTotal,
  RULE_OWNER_INDEX,
  ruleRowKey,
  slotsRowKey,
  targetConnectionId,
  threadFindIndex,
  threadMayCloseAt,
  threadRowStatus,
  wakeForCardEnd,
  wakeForRoot,
  wakeForThread,
  type ThreadFind,
} from './rows.js';
import {
  BOT_ACTIVE_THREADS_LIMIT,
  BOT_WORKERS_MAX,
  BotRowRefusalError,
  CARD_APPROVAL_START_MS,
  CARD_ERROR_MAX_CHARS,
  CARD_PENDING_MS,
  CARD_RUN_MAX_MS,
  CARD_RUN_MIN_MS,
  CARD_UNKNOWN_FIND_MS,
  DEFAULT_ROOT_MAX_MS,
  DEVICE_SLOTS_FOR_MAIN,
  DEVICE_SLOTS_MAX,
  FORWARDS_PER_TURN_MAX,
  minRowAuthority,
  REACTIONS_PER_MESSAGE_MAX,
  REACTIONS_PER_TURN_MAX,
  ROOT_MESSAGES_MAX,
  ROOT_OPEN_THREADS_MAX,
  ROOT_THREAD_CONTINUATIONS_MAX,
  ROOT_TOTAL_CONTINUATIONS_MAX,
  THREAD_ASKS_MAX,
  THREAD_QUEUE_MAX,
  THREAD_REPORT_DEBOUNCE_MS,
  type ActionKind,
  type BotCallOptions,
  type BotEffect,
  type BotMode,
  type BotRow,
  type BotRowReply,
  type BotStanding,
  type CardActionOutcome,
  type CardActionReport,
  type CardApproval,
  type CardEndRow,
  type CardEnding,
  type CardLostReason,
  type CardNotRunReason,
  type CardProposal,
  type CardRow,
  type CardStep,
  type CardTarget,
  type CoalescedMessage,
  type ForwardQuote,
  type HeldSession,
  type LastTurnSummary,
  type OutgoingRow,
  type QuestionAnswers,
  type QuestionEndRow,
  type QuestionRow,
  type QueuedTurnEntry,
  type ReactionsRow,
  type ReceiptRow,
  type RootLimits,
  type RootRow,
  type RoutineLinkRow,
  type RowAuthority,
  type RowSessionResetReason,
  type RowTurnFailure,
  type RowTurnSource,
  type RuleRow,
  type RuleScope,
  type RunningTurnEntry,
  type RunSetup,
  type SessionPlan,
  type SessionSlot,
  type SlotHolder,
  type SlotsOf,
  type SlotsRow,
  type ThreadAsk,
  type ThreadOriginKind,
  type ThreadProviderReplacement,
  type ThreadRow,
  type ThreadRowStatus,
  type TurnEndRefusal,
  type TurnEndRow,
  type TurnEnding,
  type TurnLane,
  type TurnRow,
  type UntoldEntry,
} from './types.js';
import type { InputImageBlobRef } from '@byok-sdk/protocol';
import type { Json } from '../rules/turn.js';

const MAX_CONFLICTS = 32;

export interface CoalesceInputPolicy {
  readonly windowMs: number;
  readonly maxItems: number;
  readonly maxBytes: number;
  readonly maxImages?: number;
}

export interface BotDeedOpenThread {
  readonly kind: 'open_thread';
  readonly threadId: string;
  readonly turnId: string;
  readonly title: string;
  readonly provider: string;
  readonly reason: string;
  readonly request: string;
  readonly replaces?: ThreadProviderReplacement;
}

export interface BotDeedMessageThread {
  readonly kind: 'message_thread';
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
}

export interface BotDeedContinueThread {
  readonly kind: 'continue_thread';
  readonly turnId: string;
  readonly request: string;
}

export interface BotDeedRetitleThread {
  readonly kind: 'retitle_thread';
  readonly threadId: string;
  readonly title: string;
}

export interface BotDeedRetargetThread {
  readonly kind: 'retarget_thread';
  readonly threadId: string;
  readonly provider: string;
  readonly reason: string;
}

export interface BotDeedForward {
  readonly kind: 'forward';
  readonly threadId: string;
  readonly turnId: string;
  readonly quote: ForwardQuote;
  readonly note?: string;
}

export interface BotDeedReact {
  readonly kind: 'react';
  readonly targetTurnId: string;
  readonly messageId: string;
  readonly emoji: string;
}

export interface BotDeedResolveThread {
  readonly kind: 'resolve_thread';
  readonly threadId: string;
}

export type BotDeed =
  | BotDeedOpenThread
  | BotDeedMessageThread
  | BotDeedContinueThread
  | BotDeedRetitleThread
  | BotDeedRetargetThread
  | BotDeedForward
  | BotDeedReact
  | BotDeedResolveThread;

export type BotNewAsk =
  | {
      readonly kind: 'question';
      readonly id: string;
      readonly owner: string;
      readonly text: string;
      readonly answers: QuestionAnswers;
    }
  | {
      readonly kind: 'card';
      readonly id: string;
      readonly owner: string;
      readonly digest: string;
      readonly proposal: CardProposal;
    };

export type EndTurnReport =
  | {
      readonly kind: 'succeeded';
      readonly reply?: string;
      readonly statusNote?: string;
      readonly sessionRef?: string;
      readonly memoryWarning?: readonly string[];
      readonly deeds?: readonly BotDeed[];
      readonly asks?: readonly BotNewAsk[];
      readonly availableProviders?: readonly string[];
      readonly usage?: { readonly durationMs?: number; readonly tokens?: number };
    }
  | {
      readonly kind: 'failed';
      readonly failure?: RowTurnFailure;
      readonly reason?: string;
      readonly sessionRef?: string;
      readonly memoryWarning?: readonly string[];
      readonly usage?: { readonly durationMs?: number; readonly tokens?: number };
    }
  | {
      readonly kind: 'cancelled';
      readonly by: 'turn_stopped' | 'bot_stopped' | 'expired';
      readonly sessionRef?: string;
      readonly usage?: { readonly durationMs?: number; readonly tokens?: number };
    }
  | {
      readonly kind: 'not_started';
      readonly reason?: string;
      readonly sessionLost?: boolean;
    };

export interface CardOfferSpec {
  readonly kind: ActionKind;
  readonly target: CardTarget;
  readonly runMs: number;
}

function sameCardTarget(a: CardTarget, b: CardTarget): boolean {
  return a.target === b.target && targetConnectionId(a) === targetConnectionId(b);
}

export interface BotCommitOutcome {
  readonly reply: BotRowReply;
  readonly effects: readonly BotEffect[];
  readonly replayed: boolean;
}

interface ParsedRow<T> {
  readonly revision: number;
  readonly value: T;
}

function decodeRow<T>(loaded: ReadonlyMap<string, Versioned<string>>, area: string, key: string): ParsedRow<T> | null {
  const entry = loaded.get(extensionRowMapKey(area, key));
  if (entry === undefined) return null;
  return { revision: entry.revision, value: JSON.parse(entry.value) as T };
}

function rowChange(
  area: string,
  key: string,
  expected: number | null,
  body: unknown,
  places: readonly { readonly index: string; readonly group: string; readonly at: bigint }[] = [],
  wake: bigint | null = null,
): RowChange {
  return { area, key, expected, body: JSON.stringify(body), places, wake };
}

function makeThreadChange(thread: ThreadRow, expected: number | null): RowChange {
  return rowChange(BOT_AREAS.thread, thread.id, expected, thread, placesForThread(thread), wakeForThread(thread));
}

function makeRootChange(root: RootRow, expected: number | null): RowChange {
  return rowChange(BOT_AREAS.root, root.id, expected, root, placesForRoot(root), wakeForRoot(root));
}

function makeRuleChange(rule: RuleRow, expected: number | null): RowChange {
  const key = ruleRowKey(rule.owner, rule.scope, rule.action, rule.target);
  return rowChange(BOT_AREAS.rule, key, expected, rule, placesForRule(rule), null);
}

function makeCardEndChange(end: CardEndRow, expected: number | null): RowChange {
  return rowChange(BOT_AREAS.cardEnd, end.card, expected, end, placesForCardEnd(end), wakeForCardEnd(end));
}

function emptyRoot(id: string, bot: string, ofMain: boolean): RootRow {
  return {
    id,
    bot,
    ofMain,
    spentDurationMs: 0,
    spentTokens: 0,
    running: {},
    limits: {},
    openedThreads: 0,
    sentMessages: 0,
    threadContinuations: {},
    reports: null,
    toldInTurnId: null,
  };
}

function emptySlots(of: SlotsOf): SlotsRow {
  return { of, holders: [] };
}

function rootSpentAt(root: RootRow, now: number): { readonly durationMs: number; readonly tokens: number } {
  let activeMs = 0;
  for (const startedAt of Object.values(root.running)) {
    activeMs += Math.max(0, now - startedAt);
  }
  return {
    durationMs: root.spentDurationMs + activeMs,
    tokens: root.spentTokens,
  };
}

function isRootExhausted(root: RootRow, defaults: RootLimits, now: number): boolean {
  const spent = rootSpentAt(root, now);
  const maxMs = root.limits.maxDurationMs ?? defaults.maxDurationMs ?? DEFAULT_ROOT_MAX_MS;
  const maxTokens = root.limits.maxTokens ?? defaults.maxTokens;
  if (maxMs !== undefined && spent.durationMs >= maxMs) return true;
  if (maxTokens !== undefined && spent.tokens >= maxTokens) return true;
  return false;
}

function ruleCovers(
  rule: RuleRow | null,
  owner: string,
  botId: string,
  kind: ActionKind,
  target: CardTarget,
): boolean {
  if (rule === null || !kind.repeatable) return false;
  if (rule.owner !== owner) return false;
  if (rule.scope.scope === 'bot' && rule.scope.botId !== botId) return false;
  if (rule.action !== kind.action) return false;
  if (targetConnectionId(rule.target) !== targetConnectionId(target)) return false;
  return rule.allowedDigest === kind.actionDigest;
}

function insertQueuedTurn(
  queue: readonly QueuedTurnEntry[],
  entry: QueuedTurnEntry,
  isMain: boolean,
  atHead = false,
): QueuedTurnEntry[] {
  const next = [...queue];
  // Settled #18: NotStarted requeues at the head of its lane.
  if (atHead) {
    if (entry.lane === 'foreground') {
      next.unshift(entry);
    } else {
      const firstBg = next.findIndex((item) => item.lane === 'background');
      if (firstBg < 0) next.push(entry);
      else next.splice(firstBg, 0, entry);
    }
    return next;
  }
  // Improvement #7: default expiry answer on main stays behind already-queued work until owner input arrives.
  if (isMain && entry.isDefaultAnswer) {
    next.push(entry);
    return next;
  }
  if (entry.lane === 'foreground') {
    // Owner input on main pulls any trailing default answers into foreground ahead of background work.
    if (isMain) {
      const fg: QueuedTurnEntry[] = [];
      const bg: QueuedTurnEntry[] = [];
      for (const item of next) {
        if (item.lane === 'foreground' || item.isDefaultAnswer) {
          fg.push(item.isDefaultAnswer ? { ...item, isDefaultAnswer: false } : item);
        } else {
          bg.push(item);
        }
      }
      fg.push(entry);
      return [...fg, ...bg];
    }
    const firstBg = next.findIndex((item) => item.lane === 'background');
    if (firstBg < 0) next.push(entry);
    else next.splice(firstBg, 0, entry);
    return next;
  }
  next.push(entry);
  return next;
}

/**
 * Slots reserved in a thread's 64-slot queue: queued turns + open asks + 1 reserved slot while the
 * currently running turn still has `tries === 0` and can requeue once on `NotStarted` (Settled #1, #6, #18).
 */
function threadReservedSlots(thread: ThreadRow, queueOverride?: readonly QueuedTurnEntry[]): number {
  if (thread.state.state !== 'open') return 0;
  const queueLen = queueOverride !== undefined ? queueOverride.length : thread.state.queue.length;
  const runningRequeueSlot = thread.running !== null && thread.running.tries === 0 ? 1 : 0;
  return queueLen + thread.state.asks.length + runningRequeueSlot;
}

function threadWorksForRoot(thread: ThreadRow, rootId: string): boolean {
  if (thread.state.state !== 'open') return false;
  const openAsks = thread.state.asks.filter((ask) => ask.root === rootId);
  const queued = thread.state.queue.filter((q) => q.root === rootId);
  const needsOwner = openAsks.some((ask) => ask.kind === 'question' || ask.step.step === 'pending')
    || queued.some((q) => q.block !== null);
  const running = thread.running !== null && thread.running.root === rootId;
  const goesOn = running || openAsks.length > 0 || queued.length > 0;
  return goesOn && !needsOwner;
}

function flushUntoldForRoot(
  thread: ThreadRow,
  root: RootRow,
  bot: BotRow | null,
  now: number,
): { readonly thread: ThreadRow; readonly root: RootRow | null } {
  if (!root.ofMain || thread.origin.kind === 'main') return { thread, root: null };
  if (threadWorksForRoot(thread, root.id)) return { thread, root: null };
  const kept: UntoldEntry[] = [];
  const told: UntoldEntry[] = [];
  for (const item of thread.untold) {
    if (item.root !== root.id) {
      kept.push(item);
    } else if (bot === null || !botHasStoppedSince(bot, item.at)) {
      told.push(item);
    }
  }
  const nextThread: ThreadRow = kept.length === thread.untold.length ? thread : { ...thread, untold: kept };
  if (told.length === 0) return { thread: nextThread, root: null };
  let baseReports = root.reports;
  if (baseReports !== null && bot !== null && botHasStoppedSince(bot, baseReports.since)) {
    baseReports = null;
  }
  const turns = baseReports ? [...baseReports.turns] : [];
  let authority: RowAuthority = baseReports ? baseReports.authority : 'owner';
  let since = baseReports ? baseReports.since : now;
  const dueAt = baseReports ? baseReports.dueAt : now + THREAD_REPORT_DEBOUNCE_MS;
  for (const item of told) {
    if (!turns.includes(item.turn)) turns.push(item.turn);
    authority = minRowAuthority(authority, item.authority);
    if (item.at < since) since = item.at;
  }
  const nextRoot: RootRow = {
    ...root,
    reports: { bot: thread.bot, turns, authority, since, dueAt },
  };
  return { thread: nextThread, root: nextRoot };
}

function addSlotHolder(slots: SlotsRow, holder: SlotHolder): SlotsRow {
  if (slots.holders.some((h) => h.by === holder.by && h.id === holder.id)) return slots;
  return { ...slots, holders: [...slots.holders, holder] };
}

function removeSlotHolder(slots: SlotsRow, holder: SlotHolder): SlotsRow {
  const filtered = slots.holders.filter((h) => !(h.by === holder.by && h.id === holder.id));
  return filtered.length === slots.holders.length ? slots : { ...slots, holders: filtered };
}

function sameSetupForResume(a: RunSetup, b: RunSetup): RowSessionResetReason | null {
  if (a.provider !== b.provider) return 'retarget';
  if (a.runtime !== b.runtime) return 'runtime_changed';
  const accA = a.account.kind === 'named' ? `n:${a.account.name}` : 'd';
  const accB = b.account.kind === 'named' ? `n:${b.account.name}` : 'd';
  if (accA !== accB) return 'account_changed';
  if (a.opening !== b.opening) return 'opening_changed';
  return null;
}

function isValidTitle(title: string): boolean {
  const trimmed = title.trim();
  return trimmed.length > 0 && [...title].length <= 80;
}

function checkTitle(title: string): string {
  if (!isValidTitle(title)) {
    throw new BotRowRefusalError('invalid_input', 'Thread title must be 1..80 code points and non-blank');
  }
  return title;
}

function buildOutgoingChanges(effects: readonly BotEffect[], now: number): RowChange[] {
  return effects.map((effect, index) => {
    const key = hash(['outgoing', now, index, effect]);
    const row: OutgoingRow = { key, effect, waitsSince: now };
    return rowChange(BOT_AREAS.outgoing, key, null, row, [], BigInt(now));
  });
}

function cutError(error: string): string {
  return [...error].slice(0, CARD_ERROR_MAX_CHARS).join('');
}

export interface BotRowStoreOptions {
  /** Optional RunStore when committing `RunChangeInput` + extension rows + mail atomically in ONE transaction. */
  readonly runStore?: RunStore;
  readonly defaultLimits?: RootLimits;
  readonly deviceLimit?: number;
}

/**
 * Row-based Bot Collaboration Store over `@byok-sdk/core`'s `ExtensionRowStore` / `RunStore`.
 *
 * Every command reads and writes **O(1) rows** regardless of conversation history length,
 * enforces the complete B-2 read-only `RowCheck` matrix, and commits atomically on BOTH
 * SQLite (`SqliteRunStore`/`SqliteExtensionRowStore`) and Postgres (`PostgresRunStore`/`PostgresExtensionRowStore`).
 */
export class BotRowStore {
  readonly #rows: ExtensionRowStore;
  readonly #runStore?: RunStore;
  readonly #defaultLimits: RootLimits;
  readonly #deviceLimit: number;

  constructor(store: ExtensionRowStore, options: BotRowStoreOptions = {}) {
    this.#rows = store;
    this.#runStore = options.runStore;
    this.#defaultLimits = options.defaultLimits ?? { maxDurationMs: DEFAULT_ROOT_MAX_MS };
    this.#deviceLimit = options.deviceLimit ?? DEVICE_SLOTS_MAX;
  }

  /** Executes a single read-decide-commit loop with conflict retry (up to 32 races). */
  async #run(
    tenant: TenantId,
    options: BotCallOptions | undefined,
    step: () => Promise<{
      readonly checks: readonly RowCheck[];
      readonly changes: readonly RowChange[];
      readonly runs?: readonly RunChangeInput[];
      readonly mail?: RunMail;
      readonly reply: BotRowReply;
      readonly effects: readonly BotEffect[];
      readonly turnId?: string;
    }>,
  ): Promise<BotCommitOutcome> {
    const request = options?.request;
    const basis = options?.basis ?? [];
    const beside = options?.beside ?? [];

    for (let attempt = 0; attempt < MAX_CONFLICTS; attempt += 1) {
      if (request !== undefined) {
        const existing = await this.#rows.loadRow(tenant, BOT_AREAS.receipt, request.key);
        if (existing !== null) {
          const receipt = JSON.parse(existing.value) as ReceiptRow;
          if (receipt.digest !== request.digest) {
            throw new BotRowRefusalError('request_conflict', `Request ${request.key} already used with a different digest`);
          }
          return { reply: receipt.reply, effects: [], replayed: true };
        }
      }

      const plan = await step();
      const allChecks: RowCheck[] = [...plan.checks, ...basis];
      const allChanges: RowChange[] = [...plan.changes, ...beside];

      if (request !== undefined) {
        const receipt: ReceiptRow = {
          key: request.key,
          digest: request.digest,
          reply: plan.reply,
          ...(plan.turnId === undefined ? {} : { turnId: plan.turnId }),
          expiresAt: null,
        };
        allChanges.push(rowChange(BOT_AREAS.receipt, request.key, null, receipt));
      }

      const hasRunOrMail = (plan.runs !== undefined && plan.runs.length > 0) || plan.mail !== undefined;
      if (allChanges.length === 0 && !hasRunOrMail) {
        return { reply: plan.reply, effects: plan.effects, replayed: false };
      }
      if (hasRunOrMail && this.#runStore === undefined) {
        throw new BotRowRefusalError('invalid_input', 'BotRowStore requires a RunStore to commit run changes or mail');
      }

      try {
        if (hasRunOrMail) {
          await this.#runStore!.commit(tenant, {
            runs: plan.runs ?? [],
            checks: allChecks,
            rows: allChanges,
            ...(plan.mail === undefined ? {} : { mail: plan.mail }),
          });
        } else {
          await this.#rows.writeRows(tenant, { checks: allChecks, rows: allChanges });
        }
        return { reply: plan.reply, effects: plan.effects, replayed: false };
      } catch (error) {
        if (!(error instanceof StoreConflictError)) throw error;
        // If caller basis changed, fail immediately with `outdated` so caller refreshes its view.
        if (basis.length > 0) {
          const basisKeys: RowKey[] = basis.map((b) => ({ area: b.area, key: b.key }));
          const current = await this.#rows.loadRows(tenant, basisKeys);
          for (const b of basis) {
            const found = current.get(extensionRowMapKey(b.area, b.key));
            const actualRev = found === undefined ? null : found.revision;
            if (actualRev !== b.revision) {
              throw new BotRowRefusalError('outdated', `Caller basis row ${b.area}/${b.key} changed`);
            }
          }
        }
      }
    }
    throw new StoreConflictError(`BotRowStore exceeded ${MAX_CONFLICTS} optimistic commit retries`);
  }

  /** Creates a Bot and its main thread atomically in ONE commit. */
  async createBot(
    tenant: TenantId,
    input: {
      readonly botId: string;
      readonly mainThreadId: string;
      readonly title?: string;
      readonly mode?: BotMode;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    const title = checkTitle(input.title ?? 'Main');
    return this.#run(tenant, options, async () => {
      const bot: BotRow = {
        id: input.botId,
        main: input.mainThreadId,
        standing: 'active',
        mode: input.mode ?? 'auto',
        stoppedAt: null,
      };
      const main: ThreadRow = {
        id: input.mainThreadId,
        bot: input.botId,
        origin: { kind: 'main' },
        title,
        createdAt: input.now,
        turns: 0,
        provider: null,
        providerReason: null,
        replaces: null,
        account: null,
        state: {
          state: 'open',
          queue: [],
          asks: [],
          session: { owner: 'none' },
          shelf: null,
        },
        running: null,
        last: null,
        quietSince: null,
        cleared: null,
        untold: [],
      };
      return {
        checks: [],
        changes: [
          rowChange(BOT_AREAS.bot, bot.id, null, bot),
          makeThreadChange(main, null),
        ],
        reply: { kind: 'thread', threadId: main.id },
        effects: [],
      };
    });
  }

  /** Settled #14: Pause / archive / resume Bot, recording `stoppedAt` and emitting `withdraw_work`. */
  async setStanding(
    tenant: TenantId,
    input: { readonly botId: string; readonly standing: BotStanding; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const loaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.bot, key: input.botId }]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, input.botId);
      if (bot === null) throw new BotRowRefusalError('not_found', `Bot ${input.botId} not found`);
      if (bot.value.standing === 'archived' && input.standing !== 'archived') {
        throw new BotRowRefusalError('bot_archived', 'Archived Bot cannot resume');
      }
      if (bot.value.standing === input.standing) {
        return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      }
      const stopping = input.standing !== 'active';
      const ts = botClock(bot.value, input.now);
      const nextBot: BotRow = {
        ...bot.value,
        standing: input.standing,
        stoppedAt: stopping ? ts : bot.value.stoppedAt,
      };
      const effects: BotEffect[] = stopping ? [{ effect: 'withdraw_work', bot: input.botId }] : [];
      return {
        checks: [],
        changes: [
          rowChange(BOT_AREAS.bot, nextBot.id, bot.revision, nextBot),
          ...buildOutgoingChanges(effects, ts),
        ],
        reply: { kind: 'done' },
        effects,
      };
    });
  }

  async setMode(
    tenant: TenantId,
    input: { readonly botId: string; readonly mode: BotMode },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const loaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.bot, key: input.botId }]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, input.botId);
      if (bot === null) throw new BotRowRefusalError('not_found', `Bot ${input.botId} not found`);
      if (bot.value.mode === input.mode) {
        return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      }
      const nextBot: BotRow = { ...bot.value, mode: input.mode };
      return {
        checks: [],
        changes: [rowChange(BOT_AREAS.bot, nextBot.id, bot.revision, nextBot)],
        reply: { kind: 'done' },
        effects: [],
      };
    });
  }

  /** Opens an owner or routine thread in O(1) reads/writes. */
  async openThread(
    tenant: TenantId,
    input: {
      readonly botId: string;
      readonly threadId: string;
      readonly title: string;
      readonly origin: Extract<ThreadOriginKind, { kind: 'owner' | 'routine' }>;
      readonly provider?: string | null;
      readonly replaces?: ThreadProviderReplacement | null;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    const title = checkTitle(input.title);
    return this.#run(tenant, options, async () => {
      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.bot, key: input.botId },
        { area: BOT_AREAS.thread, key: input.threadId },
      ]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, input.botId);
      if (bot === null) throw new BotRowRefusalError('not_found', `Bot ${input.botId} not found`);
      if (bot.value.standing === 'suspended') throw new BotRowRefusalError('bot_suspended', 'Bot is suspended');
      if (bot.value.standing === 'archived') throw new BotRowRefusalError('bot_archived', 'Bot is archived');
      if (decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, input.threadId) !== null) {
        throw new BotRowRefusalError('id_taken', `Thread ${input.threadId} already exists`);
      }
      const ts = botClock(bot.value, input.now);
      const thread: ThreadRow = {
        id: input.threadId,
        bot: input.botId,
        origin: input.origin,
        title,
        createdAt: ts,
        turns: 0,
        provider: input.provider ?? null,
        providerReason: null,
        replaces: input.replaces ?? null,
        account: null,
        state: {
          state: 'open',
          queue: [],
          asks: [],
          session: { owner: 'none' },
          shelf: null,
        },
        running: null,
        last: null,
        quietSince: null,
        cleared: null,
        untold: [],
      };
      const changes: RowChange[] = [makeThreadChange(thread, null)];
      if (input.origin.kind === 'routine') {
        const link: RoutineLinkRow = {
          id: input.origin.routineId,
          bot: input.botId,
          threadId: input.threadId,
          active: true,
          updatedAt: ts,
        };
        changes.push(rowChange(BOT_AREAS.routine, link.id, null, link));
      }
      return {
        checks: [],
        changes,
        reply: { kind: 'thread', threadId: thread.id },
        effects: [],
      };
    });
  }

  /**
   * Sends a message into an open thread with direct queued-turn coalescing
   * (Improvement #3, Settled #1 queue cap 64, Settled #2 coalesces across model/profile change,
   * Settled #3 body-only byte cap, Settled #14 `botClock`).
   */
  async send(
    tenant: TenantId,
    input: {
      readonly threadId: string;
      readonly turnId: string;
      readonly messageId: string;
      readonly sender: string;
      readonly text: string;
      readonly images?: readonly InputImageBlobRef[];
      readonly authority?: RowAuthority;
      readonly coalesce?: CoalesceInputPolicy;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const threadLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(threadLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (thread.value.state.state !== 'open') throw new BotRowRefusalError('thread_closed', 'Thread is closed');

      const keys: RowKey[] = [{ area: BOT_AREAS.bot, key: thread.value.bot }];
      const tailQueued = thread.value.state.queue.at(-1);
      if (tailQueued !== undefined && tailQueued.joinsUntil !== null) {
        keys.push({ area: BOT_AREAS.turn, key: tailQueued.turn });
      }
      const loaded = await this.#rows.loadRows(tenant, keys);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, thread.value.bot);
      if (bot === null) throw new BotRowRefusalError('not_found', `Bot ${thread.value.bot} not found`);
      if (bot.value.standing === 'suspended') throw new BotRowRefusalError('bot_suspended', 'Bot is suspended');
      if (bot.value.standing === 'archived') throw new BotRowRefusalError('bot_archived', 'Bot is archived');

      const ts = botClock(bot.value, input.now);
      const authority: RowAuthority = input.authority ?? 'owner';
      const msgBytes = utf8ByteLength(input.text);
      const incomingMsg: CoalescedMessage = {
        id: input.messageId,
        text: input.text,
        receivedAt: ts,
        ...(input.images === undefined ? {} : { images: input.images }),
      };

      // Improvement #3 + Settled #2 & #3: coalesce directly into open queued turn if policy permits.
      if (input.coalesce !== undefined && tailQueued !== undefined && tailQueued.joinsUntil !== null && ts < tailQueued.joinsUntil) {
        const tailTurn = decodeRow<TurnRow>(loaded, BOT_AREAS.turn, tailQueued.turn);
        if (
          tailTurn !== null
          && tailTurn.value.source.kind === 'send'
          && tailTurn.value.source.sender === input.sender
          && tailTurn.value.authority === authority
        ) {
          const nextCount = tailTurn.value.source.messages.length + 1;
          const nextBodyBytes = tailTurn.value.source.bodyBytes + msgBytes;
          const existingImages = tailTurn.value.source.messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
          const nextImages = existingImages + (input.images?.length ?? 0);
          const maxImages = input.coalesce.maxImages ?? 16;
          if (
            nextCount <= input.coalesce.maxItems
            && nextBodyBytes <= input.coalesce.maxBytes
            && nextImages <= maxImages
          ) {
            const mergedTurn: TurnRow = {
              ...tailTurn.value,
              source: {
                kind: 'send',
                sender: input.sender,
                messages: [...tailTurn.value.source.messages, incomingMsg],
                bodyBytes: nextBodyBytes,
              },
            };
            const closeWindow = nextCount >= input.coalesce.maxItems;
            const openState = thread.value.state;
            const nextQueue = closeWindow
              ? openState.queue.map((q, i) => i === openState.queue.length - 1 ? { ...q, joinsUntil: null } : q)
              : openState.queue;
            const nextThread: ThreadRow = {
              ...thread.value,
              state: { ...openState, queue: nextQueue },
            };
            return {
              checks: [],
              changes: [
                makeThreadChange(nextThread, thread.revision),
                rowChange(BOT_AREAS.turn, mergedTurn.id, tailTurn.revision, mergedTurn),
              ],
              reply: { kind: 'turn', turnId: mergedTurn.id },
              effects: [],
              turnId: mergedTurn.id,
            };
          }
        }
      }

      // Settled #1 & #6 (Correction #20): queue + open ask slots <= 64.
      // Settled #1 & #6 & #18 (Correction #20): queue + open asks + running NotStarted requeue slot <= 64.
      if (threadReservedSlots(thread.value) >= THREAD_QUEUE_MAX) {
        throw new BotRowRefusalError('queue_full', `Thread queue + open asks reached limit ${THREAD_QUEUE_MAX}`);
      }

      const isMain = thread.value.origin.kind === 'main';
      const busy = thread.value.running !== null || thread.value.state.queue.length > 0;
      const joinsUntil = input.coalesce !== undefined && busy ? ts + input.coalesce.windowMs : null;
      const lane: TurnLane = authority === 'owner' ? 'foreground' : 'background';
      const ordinal = thread.value.turns + 1;
      const turn: TurnRow = {
        id: input.turnId,
        bot: thread.value.bot,
        thread: thread.value.id,
        root: input.turnId,
        ordinal,
        authority,
        source: { kind: 'send', sender: input.sender, messages: [incomingMsg], bodyBytes: msgBytes },
        createdAt: ts,
      };
      const queued: QueuedTurnEntry = {
        turn: turn.id,
        root: turn.root,
        since: ts,
        lane,
        joinsUntil,
        block: null,
        tries: 0,
      };
      const nextQueue = insertQueuedTurn(thread.value.state.queue, queued, isMain);
      const nextThread: ThreadRow = {
        ...thread.value,
        turns: ordinal,
        state: { ...thread.value.state, queue: nextQueue },
      };
      const root = emptyRoot(turn.root, thread.value.bot, isMain);
      return {
        checks: [],
        changes: [
          makeThreadChange(nextThread, thread.revision),
          rowChange(BOT_AREAS.turn, turn.id, null, turn),
          makeRootChange(root, null),
        ],
        reply: { kind: 'turn', turnId: turn.id },
        effects: [],
        turnId: turn.id,
      };
    });
  }

  /** Queues a background/routine/dream trigger turn (Settled #18: supersedes waiting routine turn in same commit). */
  async trigger(
    tenant: TenantId,
    input: {
      readonly threadId: string;
      readonly turnId: string;
      readonly request: string;
      readonly authority: RowAuthority;
      readonly isDream?: boolean;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (thread.value.state.state !== 'open') throw new BotRowRefusalError('thread_closed', 'Thread is closed');

      const bLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.bot, key: thread.value.bot }]);
      const bot = decodeRow<BotRow>(bLoaded, BOT_AREAS.bot, thread.value.bot);
      if (bot === null) throw new BotRowRefusalError('not_found', `Bot ${thread.value.bot} not found`);
      if (bot.value.standing === 'suspended') throw new BotRowRefusalError('bot_suspended', 'Bot is suspended');
      if (bot.value.standing === 'archived') throw new BotRowRefusalError('bot_archived', 'Bot is archived');

      const ts = botClock(bot.value, input.now);
      const changes: RowChange[] = [];
      let queue = [...thread.value.state.queue];

      // Supersede any unstarted waiting trigger turn in a routine thread in the SAME commit.
      if (thread.value.origin.kind === 'routine') {
        const kept: QueuedTurnEntry[] = [];
        for (const item of queue) {
          if (item.lane === 'background') {
            const endRow: TurnEndRow = {
              turn: item.turn,
              thread: thread.value.id,
              bot: thread.value.bot,
              at: ts,
              ending: { kind: 'superseded' },
              refused: [],
            };
            changes.push(rowChange(BOT_AREAS.turnEnd, endRow.turn, null, endRow));
          } else {
            kept.push(item);
          }
        }
        queue = kept;
      }

      if (threadReservedSlots(thread.value, queue) >= THREAD_QUEUE_MAX) {
        throw new BotRowRefusalError('queue_full', `Thread queue + open asks reached limit ${THREAD_QUEUE_MAX}`);
      }

      const ordinal = thread.value.turns + 1;
      const isMain = thread.value.origin.kind === 'main';
      const turn: TurnRow = {
        id: input.turnId,
        bot: thread.value.bot,
        thread: thread.value.id,
        root: input.turnId,
        ordinal,
        authority: input.authority,
        source: input.isDream ? { kind: 'dream', request: input.request } : { kind: 'trigger', request: input.request },
        createdAt: ts,
      };
      const queued: QueuedTurnEntry = {
        turn: turn.id,
        root: turn.root,
        since: ts,
        lane: 'background',
        joinsUntil: null,
        block: null,
        tries: 0,
        ...(input.isDream ? { isDream: true } : {}),
      };
      const nextThread: ThreadRow = {
        ...thread.value,
        turns: ordinal,
        state: { ...thread.value.state, queue: insertQueuedTurn(queue, queued, isMain) },
      };
      const root = emptyRoot(turn.root, thread.value.bot, isMain);
      changes.push(
        makeThreadChange(nextThread, thread.revision),
        rowChange(BOT_AREAS.turn, turn.id, null, turn),
        makeRootChange(root, null),
      );
      return {
        checks: [],
        changes,
        reply: { kind: 'turn', turnId: turn.id },
        effects: [],
        turnId: turn.id,
      };
    });
  }

  /**
   * Improvement #17: Owner forward creates a new Turn keyed by request Receipt (NOT `(message, thread)` hash),
   * preserving original quoted authority via `minRowAuthority('owner', quote.authority)`.
   */
  async forward(
    tenant: TenantId,
    input: {
      readonly threadId: string;
      readonly turnId: string;
      readonly quote: ForwardQuote;
      readonly note?: string;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.thread, key: input.threadId },
        { area: BOT_AREAS.turn, key: input.quote.turnId },
      ]);
      const thread = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (thread.value.state.state !== 'open') throw new BotRowRefusalError('thread_closed', 'Thread is closed');
      const sourceTurn = decodeRow<TurnRow>(loaded, BOT_AREAS.turn, input.quote.turnId);
      if (sourceTurn === null) throw new BotRowRefusalError('not_found', `Quoted turn ${input.quote.turnId} not found`);

      const bLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.bot, key: thread.value.bot }]);
      const bot = decodeRow<BotRow>(bLoaded, BOT_AREAS.bot, thread.value.bot);
      if (bot === null) throw new BotRowRefusalError('not_found', `Bot ${thread.value.bot} not found`);
      if (bot.value.standing === 'suspended') throw new BotRowRefusalError('bot_suspended', 'Bot is suspended');
      if (bot.value.standing === 'archived') throw new BotRowRefusalError('bot_archived', 'Bot is archived');

      // Settled #1 & #6 & #18 (Correction #20): queue + open asks + running NotStarted requeue slot <= 64.
      if (threadReservedSlots(thread.value) >= THREAD_QUEUE_MAX) {
        throw new BotRowRefusalError('queue_full', `Thread queue + open asks reached limit ${THREAD_QUEUE_MAX}`);
      }

      // Forwarding a forward preserves the original quote!
      const effectiveQuote: ForwardQuote = sourceTurn.value.source.kind === 'forward'
        ? sourceTurn.value.source.quote
        : input.quote;
      const authority = minRowAuthority('owner', effectiveQuote.authority);
      const ts = botClock(bot.value, input.now);
      const ordinal = thread.value.turns + 1;
      const isMain = thread.value.origin.kind === 'main';
      const turn: TurnRow = {
        id: input.turnId,
        bot: thread.value.bot,
        thread: thread.value.id,
        root: input.turnId,
        ordinal,
        authority,
        source: {
          kind: 'forward',
          quote: effectiveQuote,
          ...(input.note === undefined ? {} : { note: input.note }),
        },
        createdAt: ts,
      };
      const queued: QueuedTurnEntry = {
        turn: turn.id,
        root: turn.root,
        since: ts,
        lane: 'foreground',
        joinsUntil: null,
        block: null,
        tries: 0,
      };
      const nextThread: ThreadRow = {
        ...thread.value,
        turns: ordinal,
        state: { ...thread.value.state, queue: insertQueuedTurn(thread.value.state.queue, queued, isMain) },
      };
      const root = emptyRoot(turn.root, thread.value.bot, isMain);
      return {
        checks: [],
        changes: [
          makeThreadChange(nextThread, thread.revision),
          rowChange(BOT_AREAS.turn, turn.id, null, turn),
          makeRootChange(root, null),
        ],
        reply: { kind: 'turn', turnId: turn.id },
        effects: [],
        turnId: turn.id,
      };
    });
  }

  /**
   * Starts the head turn of a thread:
   * - B-2 RowCheck: checks `Bot` revision when starting; checks `Root` (+ caller config `basis`) when blocking on budget!
   * - Improvement #4: atomically claims `Slots` (`bot/<id>` cap 8 for workers, `device/<id>` cap 16 w/ 1 reserved for main).
   * - Improvement #6 + Settled #5 & #16: single-owner `SessionSlot`, resumes main when `setup.canResume` is true, never resumes across `ClearContext`.
   * - Optionally writes `RunChangeInput` + `mail` in the SAME transaction via `RunStore.commit`!
   */
  async start(
    tenant: TenantId,
    input: {
      readonly threadId: string;
      readonly expectedTurnId: string;
      readonly runId: string;
      readonly deviceId: string;
      readonly setup: RunSetup;
      readonly homeTaken?: boolean;
      readonly limits?: RootLimits;
      readonly runChange?: RunChangeInput;
      readonly mail?: RunMail;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (thread.value.state.state !== 'open') throw new BotRowRefusalError('thread_closed', 'Thread is closed');
      if (thread.value.running !== null) throw new BotRowRefusalError('turn_not_next', 'Thread already has a running turn');
      const head = thread.value.state.queue[0];
      if (head === undefined || head.turn !== input.expectedTurnId) {
        throw new BotRowRefusalError('turn_not_next', `Turn ${input.expectedTurnId} is not at queue head`);
      }

      const botSlotsKey = slotsRowKey({ of: 'bot', id: thread.value.bot });
      const devSlotsKey = slotsRowKey({ of: 'device', id: input.deviceId });
      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.bot, key: thread.value.bot },
        { area: BOT_AREAS.root, key: head.root },
        { area: BOT_AREAS.slots, key: botSlotsKey },
        { area: BOT_AREAS.slots, key: devSlotsKey },
      ]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, thread.value.bot);
      const root = decodeRow<RootRow>(loaded, BOT_AREAS.root, head.root);
      if (bot === null || root === null) throw new BotRowRefusalError('not_found', 'Missing Bot or Root row');

      const ts = botClock(bot.value, input.now);

      // Settled #14: if Bot stopped after turn queued, drain pre-stop queue without overwriting `last` (Settled #4).
      if (botHasStoppedSince(bot.value, head.since)) {
        const kept: QueuedTurnEntry[] = [];
        const changes: RowChange[] = [];
        for (const item of thread.value.state.queue) {
          if (botHasStoppedSince(bot.value, item.since)) {
            const endRow: TurnEndRow = {
              turn: item.turn,
              thread: thread.value.id,
              bot: thread.value.bot,
              at: ts,
              ending: { kind: 'cancelled', by: 'bot_stopped' },
              refused: [],
            };
            changes.push(rowChange(BOT_AREAS.turnEnd, endRow.turn, null, endRow));
          } else {
            kept.push(item);
          }
        }
        const nextThread: ThreadRow = {
          ...thread.value,
          quietSince: ts,
          state: { ...thread.value.state, queue: kept },
        };
        changes.push(makeThreadChange(nextThread, thread.revision));
        return { checks: [], changes, reply: { kind: 'done' }, effects: [] };
      }

      const limits = input.limits ?? this.#defaultLimits;
      if (isRootExhausted(root.value, limits, ts)) {
        const nextQueue = thread.value.state.queue.map((q, i) =>
          i === 0 ? { ...q, block: { why: 'budget_exhausted' as const } } : q,
        );
        const blockedThread: ThreadRow = {
          ...thread.value,
          state: { ...thread.value.state, queue: nextQueue },
        };
        // Settled #15: blocking head turn for budget exhaustion stops autonomous progress -> flush untold reports!
        const flushedSelf = flushUntoldForRoot(blockedThread, root.value, bot.value, ts);
        const extraFlushed = await this.#flushUntoldForThread(
          tenant,
          flushedSelf.thread,
          bot.value,
          ts,
          new Set([root.value.id]),
        );
        const changes: RowChange[] = [makeThreadChange(extraFlushed.thread, thread.revision)];
        if (flushedSelf.root !== null) {
          changes.push(makeRootChange(flushedSelf.root, root.revision));
        }
        changes.push(...extraFlushed.changes);
        const checks: RowCheck[] = [];
        // B-2 RowCheck: budget exhaustion MUST check `Root` (when untouched; mutated root already enforces expected revision),
        // and check `Bot` when any root report is flushed.
        if (flushedSelf.root === null) {
          checks.push({ area: BOT_AREAS.root, key: root.value.id, revision: root.revision });
        }
        if (flushedSelf.root !== null || extraFlushed.changes.length > 0) {
          checks.push({ area: BOT_AREAS.bot, key: bot.value.id, revision: bot.revision });
        }
        return {
          checks,
          changes,
          reply: { kind: 'done' },
          effects: [],
        };
      }

      const isMain = thread.value.origin.kind === 'main';
      if (isMain && input.homeTaken) {
        throw new BotRowRefusalError('slot_full_home', 'Home writer queue is currently taken');
      }

      const botSlots = decodeRow<SlotsRow>(loaded, BOT_AREAS.slots, botSlotsKey);
      const devSlots = decodeRow<SlotsRow>(loaded, BOT_AREAS.slots, devSlotsKey);
      const curBotSlots = botSlots?.value ?? emptySlots({ of: 'bot', id: thread.value.bot });
      const curDevSlots = devSlots?.value ?? emptySlots({ of: 'device', id: input.deviceId });

      if (!isMain && curBotSlots.holders.length >= BOT_WORKERS_MAX) {
        throw new BotRowRefusalError('slot_full_bot', `Bot worker concurrency limit (${BOT_WORKERS_MAX}) reached`);
      }
      const devCap = isMain ? this.#deviceLimit : Math.max(0, this.#deviceLimit - DEVICE_SLOTS_FOR_MAIN);
      if (curDevSlots.holders.length >= devCap) {
        throw new BotRowRefusalError('slot_full_device', `Device concurrency limit (${devCap}) reached`);
      }

      // Session resume check (Settled #5 main canResume + Improvement #6 single-owner session slot).
      const effects: BotEffect[] = [];
      let sessionPlan: SessionPlan = { mode: 'fresh' };
      let nextSessionSlot: SessionSlot = { owner: 'run', runId: input.runId, session: null };
      if (thread.value.state.session.owner === 'thread') {
        const held = thread.value.state.session.session;
        let reset: RowSessionResetReason | null = null;
        if (!input.setup.canResume) {
          reset = 'runtime_changed';
        } else if (held.device !== input.deviceId) {
          reset = 'device_changed';
        } else {
          reset = sameSetupForResume(held.setup, input.setup);
        }
        if (reset === null) {
          sessionPlan = { mode: 'resume', sessionRef: held.sessionRef };
          nextSessionSlot = { owner: 'run', runId: input.runId, session: held };
        } else {
          sessionPlan = { mode: 'fresh', reset };
          effects.push({ effect: 'release_session', device: held.device, sessionRef: held.sessionRef });
        }
      }

      const running: RunningTurnEntry = {
        turn: head.turn,
        root: head.root,
        lane: head.lane,
        tries: head.tries,
        ...(head.isDream ? { isDream: true } : {}),
        run: input.runId,
        since: ts,
        claimedAt: null,
        device: input.deviceId,
        setup: input.setup,
        session: sessionPlan,
        cancelling: false,
      };
      const nextThread: ThreadRow = {
        ...thread.value,
        provider: isMain ? null : (thread.value.provider ?? input.setup.provider),
        account: input.setup.account,
        running,
        state: {
          ...thread.value.state,
          queue: thread.value.state.queue.slice(1),
          session: nextSessionSlot,
        },
      };

      const holder: SlotHolder = { by: 'thread', id: thread.value.id };
      const changes: RowChange[] = [
        makeThreadChange(nextThread, thread.revision),
        rowChange(BOT_AREAS.slots, devSlotsKey, devSlots?.revision ?? null, addSlotHolder(curDevSlots, holder)),
        ...buildOutgoingChanges(effects, ts),
      ];
      if (!isMain) {
        changes.push(
          rowChange(BOT_AREAS.slots, botSlotsKey, botSlots?.revision ?? null, addSlotHolder(curBotSlots, holder)),
        );
      }

      // B-2 RowCheck: Start MUST check `Bot` revision so a concurrent SetStanding(paused) never leaks an uncancelled run!
      return {
        checks: [{ area: BOT_AREAS.bot, key: bot.value.id, revision: bot.revision }],
        changes,
        ...(input.runChange === undefined ? {} : { runs: [input.runChange] }),
        ...(input.mail === undefined ? {} : { mail: input.mail }),
        reply: { kind: 'done' },
        effects,
      };
    });
  }

  /** Marks a running turn claimed by a device and starts live Root duration accounting. */
  async claimed(
    tenant: TenantId,
    input: { readonly threadId: string; readonly runId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      const running = thread.value.running;
      if (running === null || running.run !== input.runId) {
        return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      }
      if (running.claimedAt !== null) {
        return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      }
      const rLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.root, key: running.root }]);
      const root = decodeRow<RootRow>(rLoaded, BOT_AREAS.root, running.root);
      if (root === null) throw new BotRowRefusalError('not_found', `Root ${running.root} not found`);

      const nextThread: ThreadRow = {
        ...thread.value,
        running: { ...running, claimedAt: input.now },
      };
      const nextRoot: RootRow = {
        ...root.value,
        running: { ...root.value.running, [input.runId]: input.now },
      };
      return {
        checks: [],
        changes: [
          makeThreadChange(nextThread, thread.revision),
          makeRootChange(nextRoot, root.revision),
        ],
        reply: { kind: 'done' },
        effects: [],
      };
    });
  }

  /**
   * Ends a running turn:
   * - Settled #18 (`not_started`): requeues ONCE at head of lane, frees slots, swaps session if lost; 2nd time ends `declined`.
   * - Settled #17 (`outside` authority): refuses ALL deeds, cards, and rules before checking any deed; only reply & `ask_user` allowed.
   * - Settled #14 (`turn_stopped` / `bot_stopped`): stops all follow-up deeds; on `turn_stopped`, asks still stage without standing rules; on `bot_stopped`, asks refused.
   * - Correction #10: `resolve_thread` deed explicitly refused (`not_own_thread`) and logged in `TurnEnd.refused`.
   * - Correction #18: keeps BOTH `THREAD_CONTINUATION_LIMIT = 4` AND `ROOT_CONTINUATION_LIMIT = 16` by summing `threadContinuations`.
   * - Correction #20 + Settled #6: max 16 open asks per thread, each reserving a slot in the 64-turn thread queue.
   * - Improvement #16: observed `open_thread` recorded in `TurnEnd.refused` with `reason: 'observe'` & full `detail`.
   * - B-2 RowCheck: checks `Bot` + BOTH `Rule` rows (bot-scope & all-scope, including `revision: null` absence!) for every action proposal!
   * - Settled #15 + Correction #19: per-root completion via `Thread.untold`, 3s debounce, `turnId` only.
   */
  async end(
    tenant: TenantId,
    input: {
      readonly threadId: string;
      readonly runId: string;
      readonly report: EndTurnReport;
      readonly limits?: RootLimits;
      readonly runChange?: RunChangeInput;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      const running = thread.value.running;
      if (running === null || running.run !== input.runId) {
        return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      }

      const isMain = thread.value.origin.kind === 'main';
      const botSlotsKey = slotsRowKey({ of: 'bot', id: thread.value.bot });
      const devSlotsKey = slotsRowKey({ of: 'device', id: running.device });

      const keysToLoad: RowKey[] = [
        { area: BOT_AREAS.bot, key: thread.value.bot },
        { area: BOT_AREAS.turn, key: running.turn },
        { area: BOT_AREAS.root, key: running.root },
        { area: BOT_AREAS.slots, key: devSlotsKey },
      ];
      if (!isMain) keysToLoad.push({ area: BOT_AREAS.slots, key: botSlotsKey });

      // Pre-load named target threads, reaction rows, and standing rules (for B-2 RowChecks).
      const extraThreadIds = new Set<string>();
      const reactionTurnIds = new Set<string>();
      const ruleKeysToCheck = new Map<string, { readonly owner: string; readonly scope: RuleScope; readonly kind: ActionKind; readonly target: CardTarget }>();

      if (input.report.kind === 'succeeded') {
        for (const deed of input.report.deeds ?? []) {
          if (deed.kind === 'message_thread' || deed.kind === 'retitle_thread' || deed.kind === 'retarget_thread' || deed.kind === 'forward') {
            if (deed.threadId !== thread.value.id) extraThreadIds.add(deed.threadId);
          } else if (deed.kind === 'react') {
            reactionTurnIds.add(deed.targetTurnId);
          }
        }
        for (const ask of input.report.asks ?? []) {
          if (ask.kind === 'card' && ask.proposal.proposal === 'action') {
            const botScope: RuleScope = { scope: 'bot', botId: thread.value.bot };
            const allScope: RuleScope = { scope: 'all' };
            const kBot = ruleRowKey(ask.owner, botScope, ask.proposal.kind.action, ask.proposal.target);
            const kAll = ruleRowKey(ask.owner, allScope, ask.proposal.kind.action, ask.proposal.target);
            ruleKeysToCheck.set(kBot, { owner: ask.owner, scope: botScope, kind: ask.proposal.kind, target: ask.proposal.target });
            ruleKeysToCheck.set(kAll, { owner: ask.owner, scope: allScope, kind: ask.proposal.kind, target: ask.proposal.target });
          }
        }
      }

      for (const id of extraThreadIds) keysToLoad.push({ area: BOT_AREAS.thread, key: id });
      for (const id of reactionTurnIds) {
        keysToLoad.push({ area: BOT_AREAS.turn, key: id });
        keysToLoad.push({ area: BOT_AREAS.reactions, key: id });
      }
      for (const rk of ruleKeysToCheck.keys()) keysToLoad.push({ area: BOT_AREAS.rule, key: rk });

      const loaded = await this.#rows.loadRows(tenant, keysToLoad);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, thread.value.bot);
      const turn = decodeRow<TurnRow>(loaded, BOT_AREAS.turn, running.turn);
      const root = decodeRow<RootRow>(loaded, BOT_AREAS.root, running.root);
      const devSlots = decodeRow<SlotsRow>(loaded, BOT_AREAS.slots, devSlotsKey);
      const botSlots = isMain ? null : decodeRow<SlotsRow>(loaded, BOT_AREAS.slots, botSlotsKey);
      if (bot === null || turn === null || root === null) {
        throw new BotRowRefusalError('not_found', 'Missing Bot, Turn, or Root row');
      }

      const ts = botClock(bot.value, input.now);
      const effects: BotEffect[] = [];
      const checks: RowCheck[] = [];
      const changes: RowChange[] = [];
      const holder: SlotHolder = { by: 'thread', id: thread.value.id };

      if (devSlots !== null) {
        const freed = removeSlotHolder(devSlots.value, holder);
        if (freed !== devSlots.value) changes.push(rowChange(BOT_AREAS.slots, devSlotsKey, devSlots.revision, freed));
      }
      if (!isMain && botSlots !== null) {
        const freed = removeSlotHolder(botSlots.value, holder);
        if (freed !== botSlots.value) changes.push(rowChange(BOT_AREAS.slots, botSlotsKey, botSlots.revision, freed));
      }

      // Settled #18: Report::NotStarted requeues ONCE at head of its lane unless stopped, closed, or superseded.
      if (input.report.kind === 'not_started') {
        const stopped = running.cancelling || botHasStoppedSince(bot.value, running.since);
        const isOpen = thread.value.state.state === 'open';
        const routineHasNewer = isOpen
          && thread.value.origin.kind === 'routine'
          && thread.value.state.queue.some((q) => q.lane === 'background');
        const canRequeue = isOpen && !stopped && !routineHasNewer && running.tries === 0;

        // Release session if lost or closing; keep intact session if not lost.
        let nextSession: SessionSlot = { owner: 'none' };
        if (isOpen && thread.value.state.session.owner === 'run') {
          const held = thread.value.state.session.session;
          if (held !== null) {
            if (input.report.sessionLost) {
              effects.push({ effect: 'release_session', device: held.device, sessionRef: held.sessionRef });
            } else {
              nextSession = { owner: 'thread', session: held };
            }
          }
        }

        // Remove any root active entry if present.
        const nextRootRunning = { ...root.value.running };
        delete nextRootRunning[running.run];
        const nextRoot: RootRow = { ...root.value, running: nextRootRunning };
        if (Object.keys(nextRootRunning).length !== Object.keys(root.value.running).length) {
          changes.push(makeRootChange(nextRoot, root.revision));
        }

        if (canRequeue && thread.value.state.state === 'open') {
          const requeued: QueuedTurnEntry = {
            turn: running.turn,
            root: running.root,
            since: running.since,
            lane: running.lane,
            joinsUntil: null,
            block: null,
            tries: 1,
            ...(running.isDream ? { isDream: true } : {}),
          };
          const nextQueue = insertQueuedTurn(thread.value.state.queue, requeued, isMain, true);
          // If ClearContext ran while this turn was running and session was lost, add turn to cleared.waitingTurnIds (Settled #16).
          const nextCleared = thread.value.cleared !== null && input.report.sessionLost
            && !thread.value.cleared.waitingTurnIds.includes(running.turn)
            ? { ...thread.value.cleared, waitingTurnIds: [...thread.value.cleared.waitingTurnIds, running.turn] }
            : thread.value.cleared;
          const nextThread: ThreadRow = {
            ...thread.value,
            running: null,
            cleared: nextCleared,
            state: { ...thread.value.state, queue: nextQueue, session: nextSession },
          };
          changes.push(makeThreadChange(nextThread, thread.revision), ...buildOutgoingChanges(effects, ts));
          return {
            checks: [],
            changes,
            ...(input.runChange === undefined ? {} : { runs: [input.runChange] }),
            reply: { kind: 'done' },
            effects,
          };
        }

        // Second time or stopped/closed/superseded -> end permanently.
        const ending: TurnEnding = routineHasNewer
          ? { kind: 'superseded' }
          : stopped
            ? { kind: 'cancelled', by: botHasStoppedSince(bot.value, running.since) ? 'bot_stopped' : 'turn_stopped' }
            : { kind: 'declined', ...(input.report.reason === undefined ? {} : { reason: input.report.reason }) };
        const endRow: TurnEndRow = {
          turn: running.turn,
          thread: thread.value.id,
          bot: thread.value.bot,
          at: ts,
          ending,
          refused: [],
        };
        let nextThreadBase: ThreadRow = {
          ...thread.value,
          running: null,
          quietSince: ts,
          last: ending.kind === 'cancelled' || ending.kind === 'superseded'
            ? thread.value.last
            : { turn: running.turn, at: ts, kind: 'declined', viewed: false },
          state: thread.value.state.state === 'open'
            ? { ...thread.value.state, session: nextSession }
            : thread.value.state,
        };
        // Settled #15 (GK4B-012): flush untold reports whose root now has no autonomous work left on this thread!
        let curRootNotStarted = nextRoot;
        let rootDirty = Object.keys(nextRootRunning).length !== Object.keys(root.value.running).length;
        const flushedOwn = flushUntoldForRoot(nextThreadBase, curRootNotStarted, bot.value, ts);
        nextThreadBase = flushedOwn.thread;
        if (flushedOwn.root !== null) {
          curRootNotStarted = flushedOwn.root;
          rootDirty = true;
        }
        const extraFlushed = await this.#flushUntoldForThread(tenant, nextThreadBase, bot.value, ts, new Set([curRootNotStarted.id]));
        nextThreadBase = extraFlushed.thread;
        if (rootDirty) {
          const existingIdx = changes.findIndex(c => c.area === BOT_AREAS.root && c.key === curRootNotStarted.id);
          const rootChange = makeRootChange(curRootNotStarted, root.revision);
          if (existingIdx >= 0) changes[existingIdx] = rootChange;
          else changes.push(rootChange);
        }
        changes.push(
          makeThreadChange(nextThreadBase, thread.revision),
          rowChange(BOT_AREAS.turnEnd, endRow.turn, null, endRow),
          ...extraFlushed.changes,
          ...buildOutgoingChanges(effects, ts),
        );
        return {
          checks: extraFlushed.checks,
          changes,
          ...(input.runChange === undefined ? {} : { runs: [input.runChange] }),
          reply: { kind: 'done' },
          effects,
        };
      }

      // Settle Root budget (Improvement #8: remove from `running`, no `settled` list).
      const prevClaimed = root.value.running[running.run];
      const nextRunningMap = { ...root.value.running };
      delete nextRunningMap[running.run];
      const usageMs = input.report.usage?.durationMs
        ?? (prevClaimed !== undefined ? Math.max(0, ts - prevClaimed) : 0);
      const usageTokens = input.report.usage?.tokens ?? 0;
      let curRoot: RootRow = {
        ...root.value,
        spentDurationMs: root.value.spentDurationMs + Math.max(0, usageMs),
        spentTokens: root.value.spentTokens + Math.max(0, usageTokens),
        running: nextRunningMap,
      };
      const prevSpentMs = rootSpentAt(root.value, ts).durationMs;
      const newSpentMs = rootSpentAt(curRoot, ts).durationMs;
      if (newSpentMs < prevSpentMs) {
        effects.push({ effect: 'retry_blocked', root: curRoot.id });
      }

      // Session ownership handoff (Improvement #6 + Settled #16 ClearContext).
      const clearedDuringRun = thread.value.cleared !== null && thread.value.cleared.at >= running.since;
      const isOpen = thread.value.state.state === 'open';
      let nextSession: SessionSlot = { owner: 'none' };
      const reportedRef = input.report.sessionRef;
      const previousHeld = isOpen && thread.value.state.session.owner === 'run'
        ? thread.value.state.session.session
        : null;

      if (input.report.kind === 'succeeded' && isOpen && !clearedDuringRun && reportedRef !== undefined && running.setup.canResume) {
        const keptSession: HeldSession = { device: running.device, setup: running.setup, sessionRef: reportedRef };
        nextSession = { owner: 'thread', session: keptSession };
        if (previousHeld !== null && (previousHeld.sessionRef !== reportedRef || previousHeld.device !== running.device)) {
          effects.push({ effect: 'release_session', device: previousHeld.device, sessionRef: previousHeld.sessionRef });
        }
      } else {
        if (reportedRef !== undefined) {
          effects.push({ effect: 'release_session', device: running.device, sessionRef: reportedRef });
        }
        if (previousHeld !== null && (previousHeld.sessionRef !== reportedRef || previousHeld.device !== running.device)) {
          effects.push({ effect: 'release_session', device: previousHeld.device, sessionRef: previousHeld.sessionRef });
        }
      }

      // Process deeds & asks on succeeded turns.
      const refused: TurnEndRefusal[] = [];
      let curThread: ThreadRow = {
        ...thread.value,
        running: null,
        quietSince: ts,
        state: thread.value.state.state === 'open'
          ? { ...thread.value.state, session: nextSession }
          : thread.value.state,
      };
      const modifiedThreads = new Map<string, { revision: number | null; row: ThreadRow }>();
      const modifiedReactions = new Map<string, { revision: number | null; row: ReactionsRow }>();

      const botStopped = botHasStoppedSince(bot.value, running.since);
      const turnStopped = running.cancelling;
      const limits = input.limits ?? this.#defaultLimits;

      if (input.report.kind === 'succeeded') {
        const deeds = input.report.deeds ?? [];
        const asks = input.report.asks ?? [];
        const availableSet = input.report.availableProviders ? new Set(input.report.availableProviders) : null;
        let forwardCount = 0;
        let reactCount = 0;
        let continuedInThisTurn = false;
        let activeCountCache: number | null = null;

        // Settled #17: Outside authority refuses ALL deeds before checking any deed!
        for (const deed of deeds) {
          if (turn.value.authority === 'outside') {
            refused.push({ action: deed.kind, reason: 'outside_authority', detail: deed as unknown as Json });
            continue;
          }
          if (botStopped) {
            refused.push({ action: deed.kind, reason: 'bot_stopped', detail: deed as unknown as Json });
            continue;
          }
          if (turnStopped) {
            refused.push({ action: deed.kind, reason: 'turn_stopped', detail: deed as unknown as Json });
            continue;
          }
          if (curThread.state.state !== 'open') {
            refused.push({ action: deed.kind, reason: 'thread_closed', detail: deed as unknown as Json });
            continue;
          }

          if (deed.kind === 'resolve_thread') {
            // Correction #10: intentionally refuse `resolve_thread`!
            refused.push({ action: 'resolve_thread', reason: 'not_own_thread', detail: deed as unknown as Json });
            continue;
          }

          if (deed.kind === 'open_thread') {
            if (!isMain) {
              refused.push({ action: 'open_thread', reason: 'not_main_thread', detail: deed as unknown as Json });
              continue;
            }
            const ownerTriggered = (turn.value.source.kind === 'send' || (turn.value.source.kind === 'answer' && turn.value.source.by === 'owner'))
              && turn.value.authority === 'owner';
            if (bot.value.mode === 'observe' && !ownerTriggered) {
              // Improvement #16: observed actions stored in TurnEnd.refused with reason 'observe' and full detail!
              refused.push({ action: 'open_thread', reason: 'observe', detail: deed as unknown as Json });
              continue;
            }
            if (availableSet !== null && !availableSet.has(deed.provider)) {
              refused.push({ action: 'open_thread', reason: 'provider_unavailable', detail: deed as unknown as Json });
              continue;
            }
            if (activeCountCache === null) {
              const { index, group } = threadFindIndex({ kind: 'active', botId: bot.value.id });
              activeCountCache = await this.#rows.countPlaces(tenant, BOT_AREAS.thread, index, group);
            }
            if (activeCountCache >= BOT_ACTIVE_THREADS_LIMIT) {
              refused.push({ action: 'open_thread', reason: 'bot_active_thread_limit', detail: deed as unknown as Json });
              continue;
            }
            if (curRoot.openedThreads >= ROOT_OPEN_THREADS_MAX) {
              refused.push({ action: 'open_thread', reason: 'thread_budget_exhausted', detail: deed as unknown as Json });
              continue;
            }
            if (isRootExhausted(curRoot, limits, ts)) {
              refused.push({ action: 'open_thread', reason: 'budget_exhausted', detail: deed as unknown as Json });
              continue;
            }
            if (!isValidTitle(deed.title)) {
              refused.push({ action: 'open_thread', reason: 'invalid_title', detail: deed as unknown as Json });
              continue;
            }
            const newTurn: TurnRow = {
              id: deed.turnId,
              bot: bot.value.id,
              thread: deed.threadId,
              root: curRoot.id,
              ordinal: 1,
              authority: turn.value.authority,
              source: { kind: 'thread_open', request: deed.request },
              createdAt: ts,
            };
            const newThread: ThreadRow = {
              id: deed.threadId,
              bot: bot.value.id,
              origin: { kind: 'bot', openedIn: curThread.id },
              title: deed.title,
              createdAt: ts,
              turns: 1,
              provider: deed.provider,
              providerReason: deed.reason,
              replaces: deed.replaces ?? null,
              account: null,
              state: {
                state: 'open',
                queue: [{
                  turn: newTurn.id,
                  root: curRoot.id,
                  since: ts,
                  lane: 'background',
                  joinsUntil: null,
                  block: null,
                  tries: 0,
                }],
                asks: [],
                session: { owner: 'none' },
                shelf: null,
              },
              running: null,
              last: null,
              quietSince: null,
              cleared: null,
              untold: [],
            };
            curRoot = { ...curRoot, openedThreads: curRoot.openedThreads + 1 };
            activeCountCache += 1;
            modifiedThreads.set(newThread.id, { revision: null, row: newThread });
            changes.push(rowChange(BOT_AREAS.turn, newTurn.id, null, newTurn));
            continue;
          }

          if (deed.kind === 'message_thread') {
            if (!isMain) {
              refused.push({ action: 'message_thread', reason: 'not_main_thread', detail: deed as unknown as Json });
              continue;
            }
            const targetEntry = modifiedThreads.get(deed.threadId)
              ?? (() => {
                const found = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, deed.threadId);
                return found ? { revision: found.revision, row: found.value } : undefined;
              })();
            if (targetEntry === undefined || targetEntry.row.bot !== bot.value.id) {
              refused.push({ action: 'message_thread', reason: 'thread_not_found', detail: deed as unknown as Json });
              continue;
            }
            if (targetEntry.row.origin.kind === 'main') {
              refused.push({ action: 'message_thread', reason: 'main_thread', detail: deed as unknown as Json });
              continue;
            }
            if (targetEntry.row.state.state !== 'open') {
              refused.push({ action: 'message_thread', reason: 'thread_closed', detail: deed as unknown as Json });
              continue;
            }
            if (threadReservedSlots(targetEntry.row) >= THREAD_QUEUE_MAX) {
              refused.push({ action: 'message_thread', reason: 'queue_full', detail: deed as unknown as Json });
              continue;
            }
            if (curRoot.sentMessages >= ROOT_MESSAGES_MAX) {
              refused.push({ action: 'message_thread', reason: 'thread_message_budget_exhausted', detail: deed as unknown as Json });
              continue;
            }
            if (isRootExhausted(curRoot, limits, ts)) {
              refused.push({ action: 'message_thread', reason: 'budget_exhausted', detail: deed as unknown as Json });
              continue;
            }
            const nextOrd = targetEntry.row.turns + 1;
            const msgTurn: TurnRow = {
              id: deed.turnId,
              bot: bot.value.id,
              thread: targetEntry.row.id,
              root: curRoot.id,
              ordinal: nextOrd,
              authority: minRowAuthority(turn.value.authority, 'bot'),
              source: { kind: 'thread_message', request: deed.text },
              createdAt: ts,
            };
            const updatedTarget: ThreadRow = {
              ...targetEntry.row,
              turns: nextOrd,
              state: {
                ...targetEntry.row.state,
                queue: insertQueuedTurn(targetEntry.row.state.queue, {
                  turn: msgTurn.id,
                  root: curRoot.id,
                  since: ts,
                  lane: 'background',
                  joinsUntil: null,
                  block: null,
                  tries: 0,
                }, false),
              },
            };
            curRoot = { ...curRoot, sentMessages: curRoot.sentMessages + 1 };
            modifiedThreads.set(updatedTarget.id, { revision: targetEntry.revision, row: updatedTarget });
            changes.push(rowChange(BOT_AREAS.turn, msgTurn.id, null, msgTurn));
            continue;
          }

          if (deed.kind === 'continue_thread') {
            if (isMain) {
              refused.push({ action: 'continue_thread', reason: 'main_thread', detail: deed as unknown as Json });
              continue;
            }
            if (continuedInThisTurn) {
              refused.push({ action: 'continue_thread', reason: 'continuation_once_per_turn', detail: deed as unknown as Json });
              continue;
            }
            const perThread = curRoot.threadContinuations[curThread.id] ?? 0;
            // Correction #18: BOTH per-thread limit 4 AND per-root limit 16 (computed by summing threadContinuations)!
            if (perThread >= ROOT_THREAD_CONTINUATIONS_MAX) {
              refused.push({ action: 'continue_thread', reason: 'thread_continuation_limit', detail: deed as unknown as Json });
              continue;
            }
            if (rootContinuationTotal(curRoot) >= ROOT_TOTAL_CONTINUATIONS_MAX) {
              refused.push({ action: 'continue_thread', reason: 'root_continuation_limit', detail: deed as unknown as Json });
              continue;
            }
            if (isRootExhausted(curRoot, limits, ts)) {
              refused.push({ action: 'continue_thread', reason: 'budget_exhausted', detail: deed as unknown as Json });
              continue;
            }
            if (threadReservedSlots(curThread) >= THREAD_QUEUE_MAX) {
              refused.push({ action: 'continue_thread', reason: 'queue_full', detail: deed as unknown as Json });
              continue;
            }
            const nextOrd = curThread.turns + 1;
            const contTurn: TurnRow = {
              id: deed.turnId,
              bot: bot.value.id,
              thread: curThread.id,
              root: curRoot.id,
              ordinal: nextOrd,
              authority: turn.value.authority,
              source: { kind: 'continuation', request: deed.request },
              createdAt: ts,
            };
            curThread = {
              ...curThread,
              turns: nextOrd,
              state: {
                ...curThread.state,
                queue: insertQueuedTurn(curThread.state.queue, {
                  turn: contTurn.id,
                  root: curRoot.id,
                  since: ts,
                  lane: 'foreground',
                  joinsUntil: null,
                  block: null,
                  tries: 0,
                }, false),
              },
            };
            curRoot = {
              ...curRoot,
              threadContinuations: { ...curRoot.threadContinuations, [curThread.id]: perThread + 1 },
            };
            continuedInThisTurn = true;
            changes.push(rowChange(BOT_AREAS.turn, contTurn.id, null, contTurn));
            continue;
          }

          if (deed.kind === 'retitle_thread' || deed.kind === 'retarget_thread') {
            if (!isMain) {
              refused.push({ action: deed.kind, reason: 'not_main_thread', detail: deed as unknown as Json });
              continue;
            }
            const targetEntry = modifiedThreads.get(deed.threadId)
              ?? (() => {
                const found = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, deed.threadId);
                return found ? { revision: found.revision, row: found.value } : undefined;
              })();
            if (targetEntry === undefined || targetEntry.row.bot !== bot.value.id) {
              refused.push({ action: deed.kind, reason: 'thread_not_found', detail: deed as unknown as Json });
              continue;
            }
            if (targetEntry.row.origin.kind === 'main' || targetEntry.row.state.state !== 'open') {
              refused.push({ action: deed.kind, reason: targetEntry.row.origin.kind === 'main' ? 'main_thread' : 'thread_closed', detail: deed as unknown as Json });
              continue;
            }
            if (deed.kind === 'retitle_thread') {
              if (!isValidTitle(deed.title)) {
                refused.push({ action: 'retitle_thread', reason: 'invalid_title', detail: deed as unknown as Json });
                continue;
              }
              modifiedThreads.set(targetEntry.row.id, {
                revision: targetEntry.revision,
                row: { ...targetEntry.row, title: deed.title },
              });
            } else {
              if (availableSet !== null && !availableSet.has(deed.provider)) {
                refused.push({ action: 'retarget_thread', reason: 'provider_unavailable', detail: deed as unknown as Json });
                continue;
              }
              // Changing provider clears blocks on all waiting turns so they retry immediately.
              const unblocked = targetEntry.row.state.queue.map((q) => ({ ...q, block: null }));
              modifiedThreads.set(targetEntry.row.id, {
                revision: targetEntry.revision,
                row: {
                  ...targetEntry.row,
                  provider: deed.provider,
                  providerReason: deed.reason,
                  replaces: null,
                  state: { ...targetEntry.row.state, queue: unblocked },
                },
              });
            }
            continue;
          }

          if (deed.kind === 'forward') {
            if (!isMain) {
              refused.push({ action: 'forward', reason: 'not_main_thread', detail: deed as unknown as Json });
              continue;
            }
            if (forwardCount >= FORWARDS_PER_TURN_MAX) {
              refused.push({ action: 'forward', reason: 'forward_limit', detail: deed as unknown as Json });
              continue;
            }
            if (isRootExhausted(curRoot, limits, ts)) {
              refused.push({ action: 'forward', reason: 'budget_exhausted', detail: deed as unknown as Json });
              continue;
            }
            const targetEntry = modifiedThreads.get(deed.threadId)
              ?? (() => {
                const found = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, deed.threadId);
                return found ? { revision: found.revision, row: found.value } : undefined;
              })();
            if (targetEntry === undefined || targetEntry.row.bot !== bot.value.id || targetEntry.row.state.state !== 'open' || targetEntry.row.id === curThread.id) {
              refused.push({ action: 'forward', reason: 'thread_not_found', detail: deed as unknown as Json });
              continue;
            }
            if (threadReservedSlots(targetEntry.row) >= THREAD_QUEUE_MAX) {
              refused.push({ action: 'forward', reason: 'queue_full', detail: deed as unknown as Json });
              continue;
            }
            const nextOrd = targetEntry.row.turns + 1;
            const fwdTurn: TurnRow = {
              id: deed.turnId,
              bot: bot.value.id,
              thread: targetEntry.row.id,
              root: curRoot.id,
              ordinal: nextOrd,
              authority: minRowAuthority(turn.value.authority, deed.quote.authority),
              source: {
                kind: 'forward',
                quote: deed.quote,
                ...(deed.note === undefined ? {} : { note: deed.note }),
              },
              createdAt: ts,
            };
            modifiedThreads.set(targetEntry.row.id, {
              revision: targetEntry.revision,
              row: {
                ...targetEntry.row,
                turns: nextOrd,
                state: {
                  ...targetEntry.row.state,
                  queue: insertQueuedTurn(targetEntry.row.state.queue, {
                    turn: fwdTurn.id,
                    root: curRoot.id,
                    since: ts,
                    lane: 'background',
                    joinsUntil: null,
                    block: null,
                    tries: 0,
                  }, false),
                },
              },
            });
            changes.push(rowChange(BOT_AREAS.turn, fwdTurn.id, null, fwdTurn));
            forwardCount += 1;
            continue;
          }

          if (deed.kind === 'react') {
            if (reactCount >= REACTIONS_PER_TURN_MAX) {
              refused.push({ action: 'react', reason: 'reaction_limit', detail: deed as unknown as Json });
              continue;
            }
            const targetTurn = deed.targetTurnId === turn.value.id
              ? turn.value
              : decodeRow<TurnRow>(loaded, BOT_AREAS.turn, deed.targetTurnId)?.value;
            if (targetTurn === undefined || targetTurn.thread !== curThread.id || targetTurn.source.kind !== 'send' || targetTurn.authority !== 'owner') {
              refused.push({ action: 'react', reason: 'not_reactable', detail: deed as unknown as Json });
              continue;
            }
            const existing: { revision: number | null; row: ReactionsRow } = modifiedReactions.get(targetTurn.id) ?? (() => {
              const found = decodeRow<ReactionsRow>(loaded, BOT_AREAS.reactions, targetTurn.id);
              return found
                ? { revision: found.revision, row: found.value }
                : { revision: null, row: { turn: targetTurn.id, bot: bot.value.id, thread: curThread.id, byMessage: {} } };
            })();
            const curEmojis = existing.row.byMessage[deed.messageId] ?? [];
            if (!curEmojis.includes(deed.emoji)) {
              if (curEmojis.length >= REACTIONS_PER_MESSAGE_MAX) {
                refused.push({ action: 'react', reason: 'reaction_limit', detail: deed as unknown as Json });
                continue;
              }
              modifiedReactions.set(targetTurn.id, {
                revision: existing.revision,
                row: {
                  ...existing.row,
                  byMessage: { ...existing.row.byMessage, [deed.messageId]: [...curEmojis, deed.emoji] },
                },
              });
            }
            reactCount += 1;
          }
        }

        // Process asks (questions + cards): Settled #6 & #14 & #17 + Correction #20 + B-2 Rule RowChecks!
        for (const ask of asks) {
          if (botStopped) {
            refused.push({ action: ask.kind, reason: 'bot_stopped', detail: ask as unknown as Json });
            continue;
          }
          if (curThread.state.state !== 'open') {
            refused.push({ action: ask.kind, reason: 'thread_closed', detail: ask as unknown as Json });
            continue;
          }
          // Settled #17: `outside` can ask_user, NEVER cards/rules!
          if (ask.kind === 'card' && turn.value.authority === 'outside') {
            refused.push({ action: 'card', reason: 'outside_authority', detail: ask as unknown as Json });
            continue;
          }
          if (ask.kind === 'card' && isMain) {
            refused.push({ action: 'card', reason: 'main_thread', detail: ask as unknown as Json });
            continue;
          }
          // Correction #20 & Settled #6: max 16 open asks per thread AND each reserves a slot in the 64-turn queue!
          if (curThread.state.asks.length >= THREAD_ASKS_MAX) {
            refused.push({ action: ask.kind, reason: 'open_asks_limit', detail: ask as unknown as Json });
            continue;
          }
          if (threadReservedSlots(curThread) >= THREAD_QUEUE_MAX) {
            refused.push({ action: ask.kind, reason: 'queue_full', detail: ask as unknown as Json });
            continue;
          }

          if (ask.kind === 'question') {
            const expiresAt = ask.answers.answers === 'choice' && ask.answers.default !== undefined
              ? ts + ask.answers.default.afterMs
              : null;
            const qRow: QuestionRow = {
              id: ask.id,
              bot: bot.value.id,
              thread: curThread.id,
              turn: turn.value.id,
              root: curRoot.id,
              owner: ask.owner,
              authority: turn.value.authority,
              text: ask.text,
              answers: ask.answers,
              createdAt: ts,
            };
            const threadAsk: ThreadAsk = {
              kind: 'question',
              id: qRow.id,
              root: curRoot.id,
              turn: turn.value.id,
              expiresAt,
              createdAt: ts,
            };
            curThread = {
              ...curThread,
              state: { ...curThread.state, asks: [...curThread.state.asks, threadAsk] },
            };
            changes.push(rowChange(BOT_AREAS.question, qRow.id, null, qRow, placesForQuestion(qRow)));
          } else {
            const cRow: CardRow = {
              id: ask.id,
              bot: bot.value.id,
              thread: curThread.id,
              turn: turn.value.id,
              root: curRoot.id,
              owner: ask.owner,
              authority: turn.value.authority,
              digest: ask.digest,
              proposal: ask.proposal,
              createdAt: ts,
            };
            let step: CardStep = { step: 'pending', expiresAt: ts + CARD_PENDING_MS };
            // Settled #8, #9, #12, #14: standing rules match `'owner'` & `'bot'` turns (never `'outside'`, never `propose_rule`, never `turnStopped`).
            if (ask.proposal.proposal === 'action' && !turnStopped) {
              const botScope: RuleScope = { scope: 'bot', botId: bot.value.id };
              const allScope: RuleScope = { scope: 'all' };
              const kBot = ruleRowKey(ask.owner, botScope, ask.proposal.kind.action, ask.proposal.target);
              const kAll = ruleRowKey(ask.owner, allScope, ask.proposal.kind.action, ask.proposal.target);
              const rBot = decodeRow<RuleRow>(loaded, BOT_AREAS.rule, kBot);
              const rAll = decodeRow<RuleRow>(loaded, BOT_AREAS.rule, kAll);
              // B-2 RowCheck: MUST check BOTH Rule rows (including `revision: null` absence!) + Bot!
              checks.push(
                { area: BOT_AREAS.bot, key: bot.value.id, revision: bot.revision },
                { area: BOT_AREAS.rule, key: kBot, revision: rBot?.revision ?? null },
                { area: BOT_AREAS.rule, key: kAll, revision: rAll?.revision ?? null },
              );
              const matchedScope: RuleScope | null = ruleCovers(rBot?.value ?? null, ask.owner, bot.value.id, ask.proposal.kind, ask.proposal.target)
                ? botScope
                : ruleCovers(rAll?.value ?? null, ask.owner, bot.value.id, ask.proposal.kind, ask.proposal.target)
                  ? allScope
                  : null;
              if (matchedScope !== null) {
                step = { step: 'approved', approval: { by: { kind: 'rule', scope: matchedScope }, at: ts } };
              }
            }
            const threadAsk: ThreadAsk = {
              kind: 'card',
              id: cRow.id,
              root: curRoot.id,
              turn: turn.value.id,
              step,
            };
            curThread = {
              ...curThread,
              state: { ...curThread.state, asks: [...curThread.state.asks, threadAsk] },
            };
            changes.push(rowChange(BOT_AREAS.card, cRow.id, null, cRow, placesForCard(cRow)));
          }
        }
      }

      const ending: TurnEnding = input.report.kind === 'succeeded'
        ? {
            kind: 'succeeded',
            ...(input.report.reply === undefined ? {} : { reply: input.report.reply }),
            ...(input.report.statusNote === undefined ? {} : { statusNote: input.report.statusNote }),
          }
        : input.report.kind === 'failed'
          ? {
              kind: 'failed',
              ...(input.report.failure === undefined ? {} : { failure: input.report.failure }),
              ...(input.report.reason === undefined ? {} : { reason: input.report.reason }),
            }
          : { kind: 'cancelled', by: input.report.by };

      const lastSummary: LastTurnSummary = {
        turn: running.turn,
        at: ts,
        kind: ending.kind,
        viewed: false,
        ...(input.report.kind === 'failed' && input.report.failure !== undefined ? { failure: input.report.failure } : {}),
        ...(input.report.kind !== 'cancelled' && input.report.memoryWarning !== undefined ? { memoryWarning: input.report.memoryWarning } : {}),
        ...(running.session.mode === 'fresh' && running.session.reset !== undefined ? { sessionReset: running.session.reset } : {}),
        ...(input.report.kind === 'succeeded' && input.report.statusNote !== undefined ? { statusNote: input.report.statusNote } : {}),
      };
      curThread = { ...curThread, last: lastSummary };

      // Settled #15: keep untold for main-origin roots, flush to `Root.reports` once this root has no more autonomous work on this thread.
      const shouldTellMain = curRoot.ofMain
        && !isMain
        && !botStopped
        && !turnStopped
        && (
          ending.kind === 'succeeded'
          || ending.kind === 'failed'
          || (input.report.kind !== 'cancelled' && (input.report.memoryWarning?.length ?? 0) > 0)
        );
      if (shouldTellMain) {
        curThread = {
          ...curThread,
          untold: [...curThread.untold, { root: curRoot.id, turn: running.turn, authority: turn.value.authority, at: ts }],
        };
      }
      const flushed = flushUntoldForRoot(curThread, curRoot, bot.value, ts);
      curThread = flushed.thread;
      if (flushed.root !== null) curRoot = flushed.root;

      const endRow: TurnEndRow = {
        turn: running.turn,
        thread: curThread.id,
        bot: bot.value.id,
        at: ts,
        ending,
        refused,
        ...(input.report.kind !== 'cancelled' && input.report.memoryWarning !== undefined ? { memoryWarning: input.report.memoryWarning } : {}),
        ...(running.session.mode === 'fresh' && running.session.reset !== undefined ? { sessionReset: running.session.reset } : {}),
      };

      changes.push(
        makeThreadChange(curThread, thread.revision),
        rowChange(BOT_AREAS.turnEnd, endRow.turn, null, endRow),
        makeRootChange(curRoot, root.revision),
        ...buildOutgoingChanges(effects, ts),
      );
      for (const [, entry] of modifiedThreads) {
        changes.push(makeThreadChange(entry.row, entry.revision));
      }
      for (const [, entry] of modifiedReactions) {
        changes.push(rowChange(BOT_AREAS.reactions, entry.row.turn, entry.revision, entry.row));
      }

      return {
        checks,
        changes,
        ...(input.runChange === undefined ? {} : { runs: [input.runChange] }),
        reply: { kind: 'done' },
        effects,
      };
    });
  }

  /**
   * Settled #14 (`Withdraw`): withdraws pre-stop work of one thread after `SetStanding(suspended|archived)`.
   * B-2 RowCheck: checks `Bot` revision so a concurrent resume only withdraws pre-stop work!
   * Interrupts running pre-stop runs via `cancel_run` effect, cancels pre-stop queued turns WITHOUT overwriting `last`,
   * and ends pre-stop approved cards as `not_run(bot_stopped)`!
   */
  async withdraw(
    tenant: TenantId,
    input: { readonly threadId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      const bLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.bot, key: thread.value.bot }]);
      const bot = decodeRow<BotRow>(bLoaded, BOT_AREAS.bot, thread.value.bot);
      if (bot === null) throw new BotRowRefusalError('not_found', `Bot ${thread.value.bot} not found`);

      const ts = botClock(bot.value, input.now);
      const effects: BotEffect[] = [];
      const changes: RowChange[] = [];
      let mutated = false;
      let nextThread = thread.value;

      if (nextThread.running !== null && !nextThread.running.cancelling && botHasStoppedSince(bot.value, nextThread.running.since)) {
        const running = nextThread.running;
        nextThread = { ...nextThread, running: { ...running, cancelling: true } };
        effects.push({ effect: 'cancel_run', run: running.run, device: running.device });
        mutated = true;
      }

      if (nextThread.state.state === 'open') {
        const keptQueue: QueuedTurnEntry[] = [];
        for (const item of nextThread.state.queue) {
          if (botHasStoppedSince(bot.value, item.since)) {
            mutated = true;
            const endRow: TurnEndRow = {
              turn: item.turn,
              thread: nextThread.id,
              bot: nextThread.bot,
              at: ts,
              ending: { kind: 'cancelled', by: 'bot_stopped' },
              refused: [],
            };
            changes.push(rowChange(BOT_AREAS.turnEnd, endRow.turn, null, endRow));
          } else {
            keptQueue.push(item);
          }
        }
        const keptAsks: ThreadAsk[] = [];
        for (const ask of nextThread.state.asks) {
          if (ask.kind === 'card' && ask.step.step === 'approved' && botHasStoppedSince(bot.value, ask.step.approval.at)) {
            mutated = true;
            const endRow: CardEndRow = {
              card: ask.id,
              bot: nextThread.bot,
              thread: nextThread.id,
              at: ts,
              ending: {
                ending: 'approved',
                approval: ask.step.approval,
                outcome: { outcome: 'not_run', why: 'bot_stopped' },
              },
            };
            changes.push(makeCardEndChange(endRow, null));
          } else if (ask.kind === 'question' && botHasStoppedSince(bot.value, ask.createdAt)) {
            // GK4B3-004: withdraw pre-stop unanswered questions atomically so their ask reservations are released on stop/resume.
            mutated = true;
            const endRow: QuestionEndRow = {
              question: ask.id,
              bot: nextThread.bot,
              thread: nextThread.id,
              at: ts,
              ending: { ending: 'closed', reason: 'bot_stopped' },
            };
            changes.push(rowChange(BOT_AREAS.questionEnd, endRow.question, null, endRow));
          } else {
            keptAsks.push(ask);
          }
        }
        if (mutated) {
          const keptUntold = nextThread.untold.filter((u) => !botHasStoppedSince(bot.value, u.at));
          nextThread = {
            ...nextThread,
            quietSince: ts,
            untold: keptUntold,
            state: { ...nextThread.state, queue: keptQueue, asks: keptAsks },
          };
        }
      }

      if (!mutated) return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      changes.push(makeThreadChange(nextThread, thread.revision), ...buildOutgoingChanges(effects, ts));
      // B-2 RowCheck: Withdraw MUST check `Bot` revision!
      return {
        checks: [{ area: BOT_AREAS.bot, key: bot.value.id, revision: bot.revision }],
        changes,
        reply: { kind: 'done' },
        effects,
      };
    });
  }

  /**
   * Blocks the head turn (`NoOffer`) — B-2 RowCheck enforces caller's `basis` (config row version).
   */
  async block(
    tenant: TenantId,
    input: { readonly threadId: string; readonly turnId: string; readonly reason: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (thread.value.state.state !== 'open') throw new BotRowRefusalError('thread_closed', 'Thread is closed');
      const head = thread.value.state.queue[0];
      if (head === undefined || head.turn !== input.turnId) {
        throw new BotRowRefusalError('turn_not_next', `Turn ${input.turnId} is not at queue head`);
      }
      const nextQueue = thread.value.state.queue.map((q, i) =>
        i === 0 ? { ...q, block: { why: 'no_offer' as const, reason: input.reason } } : q,
      );
      const blockedThread: ThreadRow = {
        ...thread.value,
        state: { ...thread.value.state, queue: nextQueue },
      };
      // Settled #15 (GK4B-012): a blocked turn stops autonomous progress for its root -> flush untold reports!
      const flushed = await this.#flushUntoldForThread(tenant, blockedThread, null, input.now);
      return {
        checks: flushed.checks,
        changes: [makeThreadChange(flushed.thread, thread.revision), ...flushed.changes],
        reply: { kind: 'done' },
        effects: [],
      };
    });
  }

  /**
   * Settled #4 & #14 (`CancelTurn`):
   * - If turn is queued (unstarted): cancels WITHOUT overwriting `thread.last`, updates `quietSince`.
   * - If turn is running: sets `cancelling = true` and emits `cancel_run`.
   * - If turn already ended: cancels its self-continuation turn if queued/running (Settled #14).
   */
  async cancelTurn(
    tenant: TenantId,
    input: { readonly threadId: string; readonly turnId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);

      const effects: BotEffect[] = [];
      const changes: RowChange[] = [];

      if (thread.value.running !== null && thread.value.running.turn === input.turnId) {
        if (thread.value.running.cancelling) return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
        const nextThread: ThreadRow = {
          ...thread.value,
          running: { ...thread.value.running, cancelling: true },
        };
        effects.push({ effect: 'cancel_run', run: thread.value.running.run, device: thread.value.running.device });
        changes.push(makeThreadChange(nextThread, thread.revision), ...buildOutgoingChanges(effects, input.now));
        return { checks: [], changes, reply: { kind: 'done' }, effects };
      }

      if (thread.value.state.state === 'open') {
        const idx = thread.value.state.queue.findIndex((q) => q.turn === input.turnId);
        if (idx >= 0) {
          const removed = thread.value.state.queue[idx]!;
          const nextQueue = thread.value.state.queue.filter((_, i) => i !== idx);
          const baseThread: ThreadRow = {
            ...thread.value,
            quietSince: input.now,
            // Settled #4: cancelling an unstarted turn does NOT overwrite `last`!
            state: { ...thread.value.state, queue: nextQueue },
          };
          const flushed = await this.#flushUntoldForThread(tenant, baseThread, null, input.now);
          const endRow: TurnEndRow = {
            turn: removed.turn,
            thread: flushed.thread.id,
            bot: flushed.thread.bot,
            at: input.now,
            ending: { kind: 'cancelled', by: 'turn_stopped' },
            refused: [],
          };
          changes.push(
            makeThreadChange(flushed.thread, thread.revision),
            rowChange(BOT_AREAS.turnEnd, endRow.turn, null, endRow),
            ...flushed.changes,
          );
          return { checks: flushed.checks, changes, reply: { kind: 'done' }, effects: [] };
        }

        // Settled #14: if target turn already ended, cancel its self-continuation turn if present.
        const originLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.turn, key: input.turnId }]);
        const origin = decodeRow<TurnRow>(originLoaded, BOT_AREAS.turn, input.turnId);
        if (origin !== null && origin.value.thread === thread.value.id) {
          if (thread.value.running !== null && thread.value.running.root === origin.value.root && !thread.value.running.cancelling) {
            const runTurn = decodeRow<TurnRow>(
              await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.turn, key: thread.value.running.turn }]),
              BOT_AREAS.turn,
              thread.value.running.turn,
            );
            if (runTurn?.value.source.kind === 'continuation') {
              const nextThread: ThreadRow = { ...thread.value, running: { ...thread.value.running, cancelling: true } };
              effects.push({ effect: 'cancel_run', run: thread.value.running.run, device: thread.value.running.device });
              changes.push(makeThreadChange(nextThread, thread.revision), ...buildOutgoingChanges(effects, input.now));
              return { checks: [], changes, reply: { kind: 'done' }, effects };
            }
          }
          for (let i = 0; i < thread.value.state.queue.length; i += 1) {
            const q = thread.value.state.queue[i]!;
            if (q.root !== origin.value.root) continue;
            const qTurn = decodeRow<TurnRow>(
              await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.turn, key: q.turn }]),
              BOT_AREAS.turn,
              q.turn,
            );
            if (qTurn?.value.source.kind === 'continuation') {
              const nextQueue = thread.value.state.queue.filter((_, j) => j !== i);
              const baseThread: ThreadRow = { ...thread.value, quietSince: input.now, state: { ...thread.value.state, queue: nextQueue } };
              const flushed = await this.#flushUntoldForThread(tenant, baseThread, null, input.now);
              const endRow: TurnEndRow = {
                turn: q.turn,
                thread: flushed.thread.id,
                bot: flushed.thread.bot,
                at: input.now,
                ending: { kind: 'cancelled', by: 'turn_stopped' },
                refused: [],
              };
              changes.push(
                makeThreadChange(flushed.thread, thread.revision),
                rowChange(BOT_AREAS.turnEnd, endRow.turn, null, endRow),
                ...flushed.changes,
              );
              return { checks: flushed.checks, changes, reply: { kind: 'done' }, effects: [] };
            }
          }
        }
      }

      return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
    });
  }

  /**
   * Settled #15 + Correction #19 (`Command::Report`):
   * Delivers pending per-root thread reports (`turnIds` only, rendered on read) to main thread after 3s debounce.
   * B-2 RowCheck: when merging into an undispatched waiting main turn, checks main `Thread` revision!
   */
  async report(
    tenant: TenantId,
    input: {
      readonly rootId: string;
      readonly newTurnId: string;
      readonly limits?: RootLimits;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const rLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.root, key: input.rootId }]);
      const root = decodeRow<RootRow>(rLoaded, BOT_AREAS.root, input.rootId);
      if (root === null) throw new BotRowRefusalError('not_found', `Root ${input.rootId} not found`);
      const reports = root.value.reports;
      if (reports === null || input.now < reports.dueAt) {
        throw new BotRowRefusalError('not_due', 'Root reports are not due');
      }

      const bLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.bot, key: reports.bot }]);
      const bot = decodeRow<BotRow>(bLoaded, BOT_AREAS.bot, reports.bot);
      if (bot === null) throw new BotRowRefusalError('not_found', `Bot ${reports.bot} not found`);

      const ts = botClock(bot.value, input.now);
      const clearedRoot: RootRow = { ...root.value, reports: null };

      // Settled #15: pre-stop reports are suppressed and do not auto-start main thread work!
      if (botHasStoppedSince(bot.value, reports.since)) {
        return {
          checks: [],
          changes: [makeRootChange(clearedRoot, root.revision)],
          reply: { kind: 'done' },
          effects: [],
        };
      }

      const limits = input.limits ?? this.#defaultLimits;
      if (isRootExhausted(root.value, limits, ts)) {
        throw new BotRowRefusalError('budget_exhausted', 'Root budget exhausted for thread report');
      }

      const mainKeys: RowKey[] = [{ area: BOT_AREAS.thread, key: bot.value.main }];
      if (root.value.toldInTurnId !== null) {
        mainKeys.push({ area: BOT_AREAS.turn, key: root.value.toldInTurnId });
      }
      const mLoaded = await this.#rows.loadRows(tenant, mainKeys);
      const main = decodeRow<ThreadRow>(mLoaded, BOT_AREAS.thread, bot.value.main);
      if (main === null || main.value.state.state !== 'open') {
        throw new BotRowRefusalError('not_found', 'Main thread missing');
      }

      // If an undispatched report turn is still queued on main, merge turnIds directly into it + RowCheck main Thread!
      if (root.value.toldInTurnId !== null) {
        const waitingEntry = main.value.state.queue.find(
          (q) => q.turn === root.value.toldInTurnId && !botHasStoppedSince(bot.value, q.since),
        );
        if (waitingEntry !== undefined) {
          const waitingTurn = decodeRow<TurnRow>(mLoaded, BOT_AREAS.turn, waitingEntry.turn);
          if (waitingTurn !== null && waitingTurn.value.source.kind === 'reports') {
            const mergedTurnIds = [...waitingTurn.value.source.turnIds];
            for (const tid of reports.turns) if (!mergedTurnIds.includes(tid)) mergedTurnIds.push(tid);
            const updatedTurn: TurnRow = {
              ...waitingTurn.value,
              authority: minRowAuthority(waitingTurn.value.authority, reports.authority),
              source: { kind: 'reports', turnIds: mergedTurnIds },
            };
            // B-2 RowCheck: merging into waiting main turn MUST check main `Thread` revision!
            return {
              checks: [{ area: BOT_AREAS.thread, key: main.value.id, revision: main.revision }],
              changes: [
                rowChange(BOT_AREAS.turn, updatedTurn.id, waitingTurn.revision, updatedTurn),
                makeRootChange(clearedRoot, root.revision),
              ],
              reply: { kind: 'turn', turnId: updatedTurn.id },
              effects: [],
              turnId: updatedTurn.id,
            };
          }
        }
      }

      if (threadReservedSlots(main.value) >= THREAD_QUEUE_MAX) {
        throw new BotRowRefusalError('queue_full', 'Main thread queue is full');
      }

      const nextOrd = main.value.turns + 1;
      const newTurn: TurnRow = {
        id: input.newTurnId,
        bot: bot.value.id,
        thread: main.value.id,
        root: root.value.id,
        ordinal: nextOrd,
        authority: reports.authority,
        source: { kind: 'reports', turnIds: [...reports.turns] },
        createdAt: ts,
      };
      const nextMain: ThreadRow = {
        ...main.value,
        turns: nextOrd,
        state: {
          ...main.value.state,
          queue: insertQueuedTurn(main.value.state.queue, {
            turn: newTurn.id,
            root: root.value.id,
            since: ts,
            lane: 'foreground',
            joinsUntil: null,
            block: null,
            tries: 0,
          }, true),
        },
      };
      const nextRoot: RootRow = { ...clearedRoot, toldInTurnId: newTurn.id };
      return {
        checks: [],
        changes: [
          makeThreadChange(nextMain, main.revision),
          rowChange(BOT_AREAS.turn, newTurn.id, null, newTurn),
          makeRootChange(nextRoot, root.revision),
        ],
        reply: { kind: 'turn', turnId: newTurn.id },
        effects: [],
        turnId: newTurn.id,
      };
    });
  }

  /**
   * Settled #16 (`ClearContext`): clears main-thread context without deleting history.
   * Queued turns stay in `cleared.waitingTurnIds`; running turn finishes without resuming its session.
   */
  async clearContext(
    tenant: TenantId,
    input: { readonly threadId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (thread.value.origin.kind !== 'main') {
        throw new BotRowRefusalError('not_main_thread', 'ClearContext is allowed only on the main thread');
      }
      if (thread.value.state.state !== 'open') throw new BotRowRefusalError('thread_closed', 'Thread is closed');

      const effects: BotEffect[] = [];
      let nextSession = thread.value.state.session;
      if (nextSession.owner === 'thread') {
        effects.push({ effect: 'release_session', device: nextSession.session.device, sessionRef: nextSession.session.sessionRef });
        nextSession = { owner: 'none' };
      }
      const waitingTurnIds = thread.value.state.queue.map((q) => q.turn);
      const nextThread: ThreadRow = {
        ...thread.value,
        cleared: { at: input.now, afterOrdinal: thread.value.turns, waitingTurnIds },
        state: { ...thread.value.state, session: nextSession },
      };
      return {
        checks: [],
        changes: [makeThreadChange(nextThread, thread.revision), ...buildOutgoingChanges(effects, input.now)],
        reply: { kind: 'done' },
        effects,
      };
    });
  }

  /**
   * Closes an open non-main thread:
   * - B-2 RowCheck: checks `bot.routine` row revision for routine threads!
   * - Settled #4: cancelling queued turns does NOT overwrite `last`.
   * - Expires pending cards, cancels approved/acting cards, closes open questions, releases thread session, flushes untold reports!
   */
  async closeThread(
    tenant: TenantId,
    input: { readonly threadId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#closeThread(tenant, input, false, options);
  }

  /** Auto-closes an idle thread once `threadMayCloseAt <= now`, checked atomically against the committed thread revision. */
  async closeIdleThread(
    tenant: TenantId,
    input: { readonly threadId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#closeThread(tenant, input, true, options);
  }

  async #closeThread(
    tenant: TenantId,
    input: { readonly threadId: string; readonly now: number },
    requireIdle: boolean,
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (requireIdle) {
        const due = threadMayCloseAt(thread.value);
        if (due === null || input.now < due) {
          throw new BotRowRefusalError('not_due', 'Thread is not due for idle close');
        }
      }
      if (thread.value.origin.kind === 'main') throw new BotRowRefusalError('main_thread', 'Main thread never closes');
      if (thread.value.state.state === 'closed') {
        return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      }

      const checks: RowCheck[] = [];
      const extraKeys: RowKey[] = [];
      if (thread.value.origin.kind === 'routine') {
        extraKeys.push({ area: BOT_AREAS.routine, key: thread.value.origin.routineId });
      }
      const untoldRootIds = [...new Set(thread.value.untold.map((u) => u.root))];
      if (untoldRootIds.length > 0) {
        extraKeys.push({ area: BOT_AREAS.bot, key: thread.value.bot });
        for (const rid of untoldRootIds) extraKeys.push({ area: BOT_AREAS.root, key: rid });
      }
      const loaded = extraKeys.length ? await this.#rows.loadRows(tenant, extraKeys) : new Map<string, Versioned<string>>();
      const bot = untoldRootIds.length > 0 ? decodeRow<BotRow>(loaded, BOT_AREAS.bot, thread.value.bot) : null;
      if (bot !== null) {
        checks.push({ area: BOT_AREAS.bot, key: bot.value.id, revision: bot.revision });
      }

      if (thread.value.origin.kind === 'routine') {
        const routine = decodeRow<RoutineLinkRow>(loaded, BOT_AREAS.routine, thread.value.origin.routineId);
        if (routine !== null && routine.value.active) {
          throw new BotRowRefusalError('routine_open', 'End the routine before closing its thread');
        }
        // B-2 RowCheck: CloseThread MUST check routine row revision!
        checks.push({
          area: BOT_AREAS.routine,
          key: thread.value.origin.routineId,
          revision: routine?.revision ?? null,
        });
      }

      const effects: BotEffect[] = [];
      const changes: RowChange[] = [];

      for (const q of thread.value.state.queue) {
        const endRow: TurnEndRow = {
          turn: q.turn,
          thread: thread.value.id,
          bot: thread.value.bot,
          at: input.now,
          ending: { kind: 'cancelled', by: 'thread_closed' },
          refused: [],
        };
        changes.push(rowChange(BOT_AREAS.turnEnd, endRow.turn, null, endRow));
      }

      for (const ask of thread.value.state.asks) {
        if (ask.kind === 'question') {
          const qEnd: QuestionEndRow = {
            question: ask.id,
            bot: thread.value.bot,
            thread: thread.value.id,
            at: input.now,
            ending: { ending: 'closed' },
          };
          changes.push(rowChange(BOT_AREAS.questionEnd, qEnd.question, null, qEnd));
        } else {
          let ending: CardEnding;
          if (ask.step.step === 'pending') {
            ending = { ending: 'expired' };
          } else if (ask.step.step === 'approved') {
            ending = {
              ending: 'approved',
              approval: ask.step.approval,
              outcome: { outcome: 'not_run', why: 'thread_closed' },
            };
          } else {
            ending = {
              ending: 'approved',
              approval: ask.step.approval,
              outcome: { outcome: 'unknown', why: 'cancelled', at: input.now, later: { later: 'open' } },
            };
            effects.push({ effect: 'stop_action', card: ask.id });
          }
          changes.push(makeCardEndChange({
            card: ask.id,
            bot: thread.value.bot,
            thread: thread.value.id,
            at: input.now,
            ending,
          }, null));
        }
      }

      if (thread.value.state.session.owner === 'thread') {
        effects.push({
          effect: 'release_session',
          device: thread.value.state.session.session.device,
          sessionRef: thread.value.state.session.session.sessionRef,
        });
      }

      let closedThread: ThreadRow = {
        ...thread.value,
        state: { state: 'closed', at: input.now },
      };

      for (const rid of untoldRootIds) {
        const r = decodeRow<RootRow>(loaded, BOT_AREAS.root, rid);
        if (r === null) continue;
        const flushed = flushUntoldForRoot(closedThread, r.value, bot?.value ?? null, input.now);
        closedThread = flushed.thread;
        if (flushed.root !== null) changes.push(makeRootChange(flushed.root, r.revision));
      }

      changes.push(makeThreadChange(closedThread, thread.revision), ...buildOutgoingChanges(effects, input.now));
      return { checks, changes, reply: { kind: 'done' }, effects };
    });
  }

  async reopenThread(
    tenant: TenantId,
    input: { readonly threadId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (thread.value.state.state === 'open') throw new BotRowRefusalError('thread_open', 'Thread is already open');
      const nextThread: ThreadRow = {
        ...thread.value,
        quietSince: input.now,
        state: {
          state: 'open',
          queue: [],
          asks: [],
          session: { owner: 'none' },
          shelf: null,
        },
      };
      return {
        checks: [],
        changes: [makeThreadChange(nextThread, thread.revision)],
        reply: { kind: 'done' },
        effects: [],
      };
    });
  }

  async renameThread(
    tenant: TenantId,
    input: { readonly threadId: string; readonly title: string },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    const title = checkTitle(input.title);
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (thread.value.origin.kind === 'main') throw new BotRowRefusalError('main_thread', 'Main thread cannot be renamed');
      const nextThread: ThreadRow = { ...thread.value, title };
      return {
        checks: [],
        changes: [makeThreadChange(nextThread, thread.revision)],
        reply: { kind: 'done' },
        effects: [],
      };
    });
  }

  /** Improvement #9: `viewThread` names the exact `turnId` viewed so concurrent new results stay unseen! */
  async viewThread(
    tenant: TenantId,
    input: { readonly threadId: string; readonly turnId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const tLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.thread, key: input.threadId }]);
      const thread = decodeRow<ThreadRow>(tLoaded, BOT_AREAS.thread, input.threadId);
      if (thread === null) throw new BotRowRefusalError('not_found', `Thread ${input.threadId} not found`);
      if (thread.value.last === null || thread.value.last.turn !== input.turnId || thread.value.last.viewed) {
        return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      }
      const nextThread: ThreadRow = {
        ...thread.value,
        quietSince: input.now,
        last: { ...thread.value.last, viewed: true },
      };
      return {
        checks: [],
        changes: [makeThreadChange(nextThread, thread.revision)],
        reply: { kind: 'done' },
        effects: [],
      };
    });
  }

  /** Updates per-root budget limits and emits `retry_blocked` for that root. */
  async setLimits(
    tenant: TenantId,
    input: { readonly rootId: string; readonly limits: RootLimits; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const rLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.root, key: input.rootId }]);
      const root = decodeRow<RootRow>(rLoaded, BOT_AREAS.root, input.rootId);
      if (root === null) throw new BotRowRefusalError('not_found', `Root ${input.rootId} not found`);
      const nextRoot: RootRow = { ...root.value, limits: input.limits };
      const effects: BotEffect[] = [{ effect: 'retry_blocked', root: root.value.id }];
      return {
        checks: [],
        changes: [makeRootChange(nextRoot, root.revision), ...buildOutgoingChanges(effects, input.now)],
        reply: { kind: 'done' },
        effects,
      };
    });
  }

  /**
   * Owner card decision — Improvements #13 (Correction #13), #14, #15:
   * - `reject`: settles card + creates `action_result` Turn in ONE commit!
   * - `approve` on `propose_rule`: writes `Rule` row + `CardEnd(done)` + `action_result` Turn in ONE commit (NO 15s external connector)!
   * - `approve_always` on `action`: writes `Thread(step=approved)` + `Rule` row in ONE commit!
   */
  async decideCard(
    tenant: TenantId,
    input: {
      readonly cardId: string;
      readonly by: string;
      readonly shownDigest: string;
      readonly verdict: 'approve' | 'approve_always' | 'reject';
      readonly actionResultTurnId: string;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const cLoaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.card, key: input.cardId },
        { area: BOT_AREAS.cardEnd, key: input.cardId },
      ]);
      const card = decodeRow<CardRow>(cLoaded, BOT_AREAS.card, input.cardId);
      if (card === null) throw new BotRowRefusalError('not_found', `Card ${input.cardId} not found`);
      if (card.value.owner !== input.by) throw new BotRowRefusalError('not_the_owner', 'Only the card owner can decide');
      if (card.value.digest !== input.shownDigest) {
        throw new BotRowRefusalError('card_differs', 'Shown card digest does not match stored card');
      }

      const existingEnd = decodeRow<CardEndRow>(cLoaded, BOT_AREAS.cardEnd, input.cardId);
      const keys: RowKey[] = [
        { area: BOT_AREAS.bot, key: card.value.bot },
        { area: BOT_AREAS.thread, key: card.value.thread },
      ];
      const botScope: RuleScope = { scope: 'bot', botId: card.value.bot };
      const rKey = ruleRowKey(input.by, botScope, card.value.proposal.kind.action, card.value.proposal.target);
      if (input.verdict === 'approve_always' || card.value.proposal.proposal === 'rule') {
        keys.push({ area: BOT_AREAS.rule, key: rKey });
      }
      const loaded = await this.#rows.loadRows(tenant, keys);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, card.value.bot);
      const thread = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, card.value.thread);
      if (bot === null || thread === null) throw new BotRowRefusalError('not_found', 'Missing Bot or Thread row');

      const openAsk = thread.value.state.state === 'open'
        ? thread.value.state.asks.find((a): a is Extract<ThreadAsk, { kind: 'card' }> => a.kind === 'card' && a.id === card.value.id)
        : undefined;

      if (openAsk === undefined) {
        if (existingEnd === null) throw new BotRowRefusalError('card_not_ready', 'Card is no longer open');
        if (existingEnd.value.ending.ending === 'expired') throw new BotRowRefusalError('too_late', 'Card expired');
        if (existingEnd.value.ending.ending === 'rejected' && input.verdict === 'reject') {
          return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
        }
        if (existingEnd.value.ending.ending === 'approved' && input.verdict === 'approve') {
          return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
        }
        throw new BotRowRefusalError('already_decided', 'Card already decided');
      }

      if (openAsk.step.step !== 'pending') {
        if (input.verdict === 'approve') return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
        throw new BotRowRefusalError('already_decided', 'Card already approved');
      }

      const ts = botClock(bot.value, input.now);
      if (ts >= openAsk.step.expiresAt) throw new BotRowRefusalError('too_late', 'Card expired');
      if (bot.value.standing === 'suspended') throw new BotRowRefusalError('bot_suspended', 'Bot is suspended');
      if (bot.value.standing === 'archived') throw new BotRowRefusalError('bot_archived', 'Bot is archived');

      const approval: CardApproval = { by: { kind: 'owner' }, at: ts };

      if (input.verdict === 'reject') {
        return this.#finishCardInSameCommit(
          bot.value,
          thread,
          card.value,
          input.actionResultTurnId,
          { ending: 'rejected' },
          ts,
          [],
        );
      }

      if (card.value.proposal.proposal === 'rule') {
        if (input.verdict === 'approve_always') {
          throw new BotRowRefusalError('always_ask', 'Cannot approve_always a rule proposal');
        }
        if (!card.value.proposal.kind.repeatable) {
          throw new BotRowRefusalError('always_ask', 'Action is not repeatable');
        }
        const existingRule = decodeRow<RuleRow>(loaded, BOT_AREAS.rule, rKey);
        const nextRule: RuleRow = {
          id: existingRule?.value.id ?? hash(['rule', rKey]),
          owner: input.by,
          scope: botScope,
          action: card.value.proposal.kind.action,
          target: card.value.proposal.target,
          allowedDigest: card.value.proposal.kind.actionDigest,
          changedAt: ts,
        };
        const ruleChanges = existingRule?.value.allowedDigest === nextRule.allowedDigest
          ? []
          : [makeRuleChange(nextRule, existingRule?.revision ?? null)];
        // Improvement #14: single-commit propose_rule approval + Rule row + CardEnd + action_result Turn!
        return this.#finishCardInSameCommit(
          bot.value,
          thread,
          card.value,
          input.actionResultTurnId,
          { ending: 'approved', approval, outcome: { outcome: 'done' } },
          ts,
          ruleChanges,
        );
      }

      const changes: RowChange[] = [];
      if (input.verdict === 'approve_always') {
        if (!card.value.proposal.kind.repeatable) {
          throw new BotRowRefusalError('always_ask', 'Action cannot have a standing rule');
        }
        const existingRule = decodeRow<RuleRow>(loaded, BOT_AREAS.rule, rKey);
        const nextRule: RuleRow = {
          id: existingRule?.value.id ?? hash(['rule', rKey]),
          owner: input.by,
          scope: botScope,
          action: card.value.proposal.kind.action,
          target: card.value.proposal.target,
          allowedDigest: card.value.proposal.kind.actionDigest,
          changedAt: ts,
        };
        if (existingRule?.value.allowedDigest !== nextRule.allowedDigest) {
          changes.push(makeRuleChange(nextRule, existingRule?.revision ?? null));
        }
      }

      const nextAsks = thread.value.state.state === 'open'
        ? thread.value.state.asks.map((a) =>
            a.kind === 'card' && a.id === card.value.id
              ? { ...a, step: { step: 'approved' as const, approval } }
              : a,
          )
        : [];
      const nextThread: ThreadRow = {
        ...thread.value,
        state: thread.value.state.state === 'open'
          ? { ...thread.value.state, asks: nextAsks }
          : thread.value.state,
      };
      changes.push(makeThreadChange(nextThread, thread.revision));
      return { checks: [], changes, reply: { kind: 'done' }, effects: [] };
    });
  }

  /**
   * Claims an approved card action before execution (B-2 #10 & Settled #7, #8, #14):
   * - B-2 RowCheck: checks `Bot` revision AND `Rule` revision (when rule-approved)!
   * - If `botStopped` / past 24h approval deadline (`too_late`) / `rule_revoked` / `contract_changed` / `not_offered`:
   *   ends card as `not_run` + creates `action_result` Turn in ONE commit!
   * - Otherwise moves step to `acting` with `claim` & `until`, returning `Reply::Act`.
   */
  async startCard(
    tenant: TenantId,
    input: {
      readonly cardId: string;
      readonly claim: string;
      readonly offer: CardOfferSpec | null;
      readonly actionResultTurnId: string;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    if (input.offer !== null && (input.offer.runMs < CARD_RUN_MIN_MS || input.offer.runMs > CARD_RUN_MAX_MS)) {
      throw new BotRowRefusalError('invalid_input', 'Card run deadline out of bounds (1s..15m)');
    }
    return this.#run(tenant, options, async () => {
      const cLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.card, key: input.cardId }]);
      const card = decodeRow<CardRow>(cLoaded, BOT_AREAS.card, input.cardId);
      if (card === null) throw new BotRowRefusalError('not_found', `Card ${input.cardId} not found`);
      if (card.value.proposal.proposal !== 'action') {
        throw new BotRowRefusalError('card_not_ready', 'Rule proposals do not start external actions');
      }

      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.bot, key: card.value.bot },
        { area: BOT_AREAS.thread, key: card.value.thread },
      ]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, card.value.bot);
      const thread = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, card.value.thread);
      if (bot === null || thread === null || thread.value.state.state !== 'open') {
        throw new BotRowRefusalError('card_not_ready', 'Card thread not open');
      }

      const ask = thread.value.state.asks.find(
        (a): a is Extract<ThreadAsk, { kind: 'card' }> => a.kind === 'card' && a.id === card.value.id,
      );
      if (ask === undefined || ask.step.step !== 'approved') {
        throw new BotRowRefusalError('card_not_ready', 'Card is not in approved state');
      }

      const approval = ask.step.approval;
      const checks: RowCheck[] = [{ area: BOT_AREAS.bot, key: bot.value.id, revision: bot.revision }];

      let ruleRevoked = false;
      if (approval.by.kind === 'rule') {
        const rKey = ruleRowKey(card.value.owner, approval.by.scope, card.value.proposal.kind.action, card.value.proposal.target);
        const rLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.rule, key: rKey }]);
        const rule = decodeRow<RuleRow>(rLoaded, BOT_AREAS.rule, rKey);
        // B-2 RowCheck: Card::Start MUST check `Rule` revision!
        checks.push({ area: BOT_AREAS.rule, key: rKey, revision: rule?.revision ?? null });
        if (!ruleCovers(rule?.value ?? null, card.value.owner, bot.value.id, card.value.proposal.kind, card.value.proposal.target)) {
          ruleRevoked = true;
        }
      }

      const ts = botClock(bot.value, input.now);
      let notRun: CardNotRunReason | null = null;
      if (botHasStoppedSince(bot.value, approval.at)) notRun = 'bot_stopped';
      else if (ts >= approval.at + CARD_APPROVAL_START_MS) notRun = 'too_late';
      else if (ruleRevoked) notRun = 'rule_revoked';
      else if (input.offer === null) notRun = 'not_offered';
      else if (input.offer.kind.action !== card.value.proposal.kind.action) {
        throw new BotRowRefusalError('invalid_input', 'Offer action name mismatch');
      } else if (input.offer.kind.actionDigest !== card.value.proposal.kind.actionDigest) {
        notRun = 'contract_changed';
      } else if (!sameCardTarget(input.offer.target, card.value.proposal.target)) {
        notRun = 'contract_changed';
      } else if (!input.offer.kind.repeatable && approval.by.kind === 'rule') {
        notRun = 'rule_revoked';
      }

      if (notRun !== null) {
        const outcome = this.#finishCardInSameCommit(
          bot.value,
          thread,
          card.value,
          input.actionResultTurnId,
          { ending: 'approved', approval, outcome: { outcome: 'not_run', why: notRun } },
          ts,
          [],
        );
        return { ...outcome, checks: [...checks, ...outcome.checks] };
      }

      const until = ts + input.offer!.runMs;
      const nextAsks = thread.value.state.asks.map((a) =>
        a.kind === 'card' && a.id === card.value.id
          ? { ...a, step: { step: 'acting' as const, approval, claim: input.claim, until } }
          : a,
      );
      const nextThread: ThreadRow = {
        ...thread.value,
        state: { ...thread.value.state, asks: nextAsks },
      };
      return {
        checks,
        changes: [makeThreadChange(nextThread, thread.revision)],
        reply: { kind: 'act', cardId: card.value.id, claim: input.claim, until },
        effects: [],
      };
    });
  }

  /**
   * Settles a card run (Correction #13: ONE commit writes `CardEnd` + `action_result` Turn!)
   * AND handles late discovery on `Unknown` cards (Settled #13: first late `find` report moves
   * `Later::Open -> Later::Learned` WITHOUT creating a new Turn; subsequent reports are no-ops!).
   */
  async endCard(
    tenant: TenantId,
    input: {
      readonly cardId: string;
      readonly report: CardActionReport;
      readonly actionResultTurnId: string;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const cLoaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.card, key: input.cardId },
        { area: BOT_AREAS.cardEnd, key: input.cardId },
      ]);
      const card = decodeRow<CardRow>(cLoaded, BOT_AREAS.card, input.cardId);
      if (card === null) throw new BotRowRefusalError('not_found', `Card ${input.cardId} not found`);

      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.bot, key: card.value.bot },
        { area: BOT_AREAS.thread, key: card.value.thread },
      ]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, card.value.bot);
      const thread = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, card.value.thread);
      if (bot === null || thread === null) throw new BotRowRefusalError('not_found', 'Missing Bot or Thread row');

      const ts = botClock(bot.value, input.now);
      const normalized: CardActionReport = input.report.kind === 'failed'
        ? { kind: 'failed', error: cutError(input.report.error) }
        : input.report;

      const openAsk = thread.value.state.state === 'open'
        ? thread.value.state.asks.find((a): a is Extract<ThreadAsk, { kind: 'card' }> => a.kind === 'card' && a.id === card.value.id)
        : undefined;

      if (openAsk === undefined) {
        // Settled #13: Unknown card accepts FIRST later discovery into `Later::Learned`, spawns NO new Turn!
        const existingEnd = decodeRow<CardEndRow>(cLoaded, BOT_AREAS.cardEnd, input.cardId);
        if (existingEnd === null) throw new BotRowRefusalError('card_not_ready', 'Card end row missing');
        const ending = existingEnd.value.ending;
        if (
          ending.ending === 'approved'
          && ending.outcome.outcome === 'unknown'
          && ending.outcome.later.later === 'open'
        ) {
          // GK4B2-018: at or beyond the 24h cutoff, close as not_found_out and reject the late result without creating a turn.
          const finalReport: CardActionReport = ts >= ending.outcome.at + CARD_UNKNOWN_FIND_MS
            ? { kind: 'not_found_out' }
            : normalized;
          const updatedEnd: CardEndRow = {
            ...existingEnd.value,
            ending: {
              ...ending,
              outcome: {
                ...ending.outcome,
                later: { later: 'learned', at: ts, report: finalReport },
              },
            },
          };
          return {
            checks: [],
            changes: [makeCardEndChange(updatedEnd, existingEnd.revision)],
            reply: { kind: 'done' },
            effects: [],
          };
        }
        return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      }

      if (openAsk.step.step !== 'acting') {
        throw new BotRowRefusalError('card_not_ready', 'Card is not acting');
      }

      const outcome: CardActionOutcome = normalized.kind === 'done'
        ? { outcome: 'done', ...(normalized.result === undefined ? {} : { result: normalized.result }) }
        : normalized.kind === 'failed'
          ? { outcome: 'failed', error: normalized.error }
          : { outcome: 'unknown', why: 'deadline', at: ts, later: { later: 'learned', at: ts, report: normalized } };

      return this.#finishCardInSameCommit(
        bot.value,
        thread,
        card.value,
        input.actionResultTurnId,
        { ending: 'approved', approval: openAsk.step.approval, outcome },
        ts,
        [],
      );
    });
  }

  /** Loses an acting claim (`host_restarted` | `start_timeout`), fenced by `claim` id. */
  async loseCard(
    tenant: TenantId,
    input: {
      readonly cardId: string;
      readonly claim: string;
      readonly why: 'host_restarted' | 'start_timeout';
      readonly actionResultTurnId: string;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const cLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.card, key: input.cardId }]);
      const card = decodeRow<CardRow>(cLoaded, BOT_AREAS.card, input.cardId);
      if (card === null) throw new BotRowRefusalError('not_found', `Card ${input.cardId} not found`);
      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.bot, key: card.value.bot },
        { area: BOT_AREAS.thread, key: card.value.thread },
      ]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, card.value.bot);
      const thread = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, card.value.thread);
      if (bot === null || thread === null || thread.value.state.state !== 'open') {
        throw new BotRowRefusalError('card_not_ready', 'Card is not acting');
      }
      const ask = thread.value.state.asks.find(
        (a): a is Extract<ThreadAsk, { kind: 'card' }> => a.kind === 'card' && a.id === card.value.id,
      );
      if (ask === undefined || ask.step.step !== 'acting') {
        throw new BotRowRefusalError('card_not_ready', 'Card is not acting');
      }
      if (ask.step.claim !== input.claim) {
        throw new BotRowRefusalError('claimed_by_another', 'Card is claimed by another process');
      }
      const ts = botClock(bot.value, input.now);
      const lostWhy: CardLostReason = ts >= ask.step.until ? 'deadline' : input.why;
      return this.#finishCardInSameCommit(
        bot.value,
        thread,
        card.value,
        input.actionResultTurnId,
        {
          ending: 'approved',
          approval: ask.step.approval,
          outcome: { outcome: 'unknown', why: lostWhy, at: ts, later: { later: 'open' } },
        },
        ts,
        [],
      );
    });
  }

  /** Owner cancels an approved or acting card in ONE commit (with `action_result` Turn!). */
  async cancelCard(
    tenant: TenantId,
    input: {
      readonly cardId: string;
      readonly by: string;
      readonly actionResultTurnId: string;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const cLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.card, key: input.cardId }]);
      const card = decodeRow<CardRow>(cLoaded, BOT_AREAS.card, input.cardId);
      if (card === null) throw new BotRowRefusalError('not_found', `Card ${input.cardId} not found`);
      if (card.value.owner !== input.by) throw new BotRowRefusalError('not_the_owner', 'Only card owner can cancel');
      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.bot, key: card.value.bot },
        { area: BOT_AREAS.thread, key: card.value.thread },
      ]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, card.value.bot);
      const thread = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, card.value.thread);
      if (bot === null || thread === null || thread.value.state.state !== 'open') {
        throw new BotRowRefusalError('card_not_ready', 'Card is not open');
      }
      const ask = thread.value.state.asks.find(
        (a): a is Extract<ThreadAsk, { kind: 'card' }> => a.kind === 'card' && a.id === card.value.id,
      );
      if (ask === undefined || ask.step.step === 'pending') {
        throw new BotRowRefusalError('card_not_ready', 'Card is not approved or acting');
      }
      const ts = botClock(bot.value, input.now);
      const late = ts >= cardStepEndsAt(ask.step);
      const ending: CardEnding = ask.step.step === 'approved'
        ? {
            ending: 'approved',
            approval: ask.step.approval,
            outcome: { outcome: 'not_run', why: late ? 'too_late' : 'cancelled' },
          }
        : {
            ending: 'approved',
            approval: ask.step.approval,
            outcome: { outcome: 'unknown', why: late ? 'deadline' : 'cancelled', at: ts, later: { later: 'open' } },
          };
      return this.#finishCardInSameCommit(bot.value, thread, card.value, input.actionResultTurnId, ending, ts, []);
    });
  }

  /**
   * Expires any card whose step deadline passed:
   * - `pending` -> `expired` (silent, no Turn).
   * - `approved` (24h Settled #7) -> `not_run(too_late)` + `action_result` Turn.
   * - `acting` (deadline Settled #13) -> `unknown(deadline, later=open)` + `action_result` Turn, NO `stop_action`!
   */
  async expireCard(
    tenant: TenantId,
    input: { readonly cardId: string; readonly actionResultTurnId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const cLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.card, key: input.cardId }]);
      const card = decodeRow<CardRow>(cLoaded, BOT_AREAS.card, input.cardId);
      if (card === null) throw new BotRowRefusalError('not_found', `Card ${input.cardId} not found`);
      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.bot, key: card.value.bot },
        { area: BOT_AREAS.thread, key: card.value.thread },
      ]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, card.value.bot);
      const thread = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, card.value.thread);
      if (bot === null || thread === null || thread.value.state.state !== 'open') {
        throw new BotRowRefusalError('not_due', 'Card is not open');
      }
      const ask = thread.value.state.asks.find(
        (a): a is Extract<ThreadAsk, { kind: 'card' }> => a.kind === 'card' && a.id === card.value.id,
      );
      if (ask === undefined) throw new BotRowRefusalError('not_due', 'Card already ended');
      const ts = botClock(bot.value, input.now);
      if (ts < cardStepEndsAt(ask.step)) throw new BotRowRefusalError('not_due', 'Card deadline not reached');
      const ending: CardEnding = ask.step.step === 'pending'
        ? { ending: 'expired' }
        : ask.step.step === 'approved'
          ? { ending: 'approved', approval: ask.step.approval, outcome: { outcome: 'not_run', why: 'too_late' } }
          : { ending: 'approved', approval: ask.step.approval, outcome: { outcome: 'unknown', why: 'deadline', at: ts, later: { later: 'open' } } };
      return this.#finishCardInSameCommit(bot.value, thread, card.value, input.actionResultTurnId, ending, ts, []);
    });
  }

  /** Settled #13: after 24h, closes an open `Unknown` card as `Later::Learned(NotFoundOut)`. */
  async expireUnknownCard(
    tenant: TenantId,
    input: { readonly cardId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const loaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.cardEnd, key: input.cardId }]);
      const end = decodeRow<CardEndRow>(loaded, BOT_AREAS.cardEnd, input.cardId);
      if (end === null) throw new BotRowRefusalError('not_found', `CardEnd ${input.cardId} not found`);
      const ending = end.value.ending;
      if (
        ending.ending !== 'approved'
        || ending.outcome.outcome !== 'unknown'
        || ending.outcome.later.later !== 'open'
        || input.now < ending.outcome.at + CARD_UNKNOWN_FIND_MS
      ) {
        throw new BotRowRefusalError('not_due', 'Unknown card is not due for NotFoundOut');
      }
      const nextEnd: CardEndRow = {
        ...end.value,
        ending: {
          ...ending,
          outcome: {
            ...ending.outcome,
            later: { later: 'learned', at: input.now, report: { kind: 'not_found_out' } },
          },
        },
      };
      return {
        checks: [],
        changes: [makeCardEndChange(nextEnd, end.revision)],
        reply: { kind: 'done' },
        effects: [],
      };
    });
  }

  /**
   * Owner answers a question (Settled #11: `'owner'` authority + NEW RootRow!)
   * OR question expires to default (Settled #10 & #14: inherits origin authority & root/budget, never expires if from before Bot stop!).
   */
  async answerQuestion(
    tenant: TenantId,
    input: {
      readonly questionId: string;
      readonly by: string;
      readonly answer: string;
      readonly answerTurnId: string;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const qLoaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.question, key: input.questionId },
        { area: BOT_AREAS.questionEnd, key: input.questionId },
      ]);
      const question = decodeRow<QuestionRow>(qLoaded, BOT_AREAS.question, input.questionId);
      if (question === null) throw new BotRowRefusalError('not_found', `Question ${input.questionId} not found`);
      if (question.value.owner !== input.by) throw new BotRowRefusalError('not_the_owner', 'Only owner can answer');

      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.bot, key: question.value.bot },
        { area: BOT_AREAS.thread, key: question.value.thread },
        { area: BOT_AREAS.root, key: question.value.root },
      ]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, question.value.bot);
      const thread = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, question.value.thread);
      const askingRoot = decodeRow<RootRow>(loaded, BOT_AREAS.root, question.value.root);
      if (bot === null || thread === null) throw new BotRowRefusalError('not_found', 'Missing Bot or Thread row');

      const openAsk = thread.value.state.state === 'open'
        ? thread.value.state.asks.find((a): a is Extract<ThreadAsk, { kind: 'question' }> => a.kind === 'question' && a.id === question.value.id)
        : undefined;

      if (openAsk === undefined) {
        const existingEnd = decodeRow<QuestionEndRow>(qLoaded, BOT_AREAS.questionEnd, input.questionId);
        if (existingEnd === null) throw new BotRowRefusalError('not_found', 'Question already closed');
        if (existingEnd.value.ending.ending === 'closed') {
          if (existingEnd.value.ending.reason === 'bot_stopped') {
            throw new BotRowRefusalError('bot_stopped', 'Bot stopped after question was asked');
          }
          throw new BotRowRefusalError('thread_closed', 'Question thread closed');
        }
        if (existingEnd.value.ending.answer === input.answer) {
          return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
        }
        throw new BotRowRefusalError('already_answered', 'Question already answered differently');
      }

      if (bot.value.standing !== 'active') {
        throw new BotRowRefusalError('bot_stopped', 'Bot is suspended or archived');
      }
      if (botHasStoppedSince(bot.value, openAsk.createdAt)) {
        throw new BotRowRefusalError('bot_stopped', 'Bot stopped after question was asked');
      }
      const ts = botClock(bot.value, input.now);
      if (openAsk.expiresAt !== null && ts >= openAsk.expiresAt) {
        throw new BotRowRefusalError('too_late', 'Question expired');
      }
      if (question.value.answers.answers === 'text') {
        if (!input.answer.trim()) throw new BotRowRefusalError('invalid_answer', 'Answer cannot be blank');
      } else if (!question.value.answers.options.some((o) => o.id === input.answer)) {
        throw new BotRowRefusalError('invalid_answer', 'Answer is not one of the choices');
      }

      const isMain = thread.value.origin.kind === 'main';
      const nextOrd = thread.value.turns + 1;
      // Settled #11: owner's own answer gets `'owner'` authority and starts a NEW root/budget!
      const answerTurn: TurnRow = {
        id: input.answerTurnId,
        bot: bot.value.id,
        thread: thread.value.id,
        root: input.answerTurnId,
        ordinal: nextOrd,
        authority: 'owner',
        source: { kind: 'answer', questionId: question.value.id, answer: input.answer, by: 'owner' },
        createdAt: ts,
      };
      const remainingAsks = thread.value.state.state === 'open'
        ? thread.value.state.asks.filter((a) => !(a.kind === 'question' && a.id === question.value.id))
        : [];
      const nextQueue = thread.value.state.state === 'open'
        ? insertQueuedTurn(thread.value.state.queue, {
            turn: answerTurn.id,
            root: answerTurn.root,
            since: ts,
            lane: 'foreground',
            joinsUntil: null,
            block: null,
            tries: 0,
          }, isMain)
        : [];
      const nextThread: ThreadRow = {
        ...thread.value,
        turns: nextOrd,
        state: thread.value.state.state === 'open'
          ? { ...thread.value.state, asks: remainingAsks, queue: nextQueue }
          : thread.value.state,
      };
      const qEnd: QuestionEndRow = {
        question: question.value.id,
        bot: bot.value.id,
        thread: thread.value.id,
        at: ts,
        ending: { ending: 'answered', answer: input.answer, by: 'owner' },
      };
      // Settled #15 (GK4B-011): owner's answer starts a new root/budget while preserving the asking root's `ofMain`!
      const ofMain = askingRoot !== null ? askingRoot.value.ofMain : isMain;
      const newRoot = emptyRoot(answerTurn.root, bot.value.id, ofMain);
      return {
        // GK4B4-002: fence against concurrent SetStanding(suspended/active) modifying the Bot row.
        checks: [{ area: BOT_AREAS.bot, key: bot.value.id, revision: bot.revision }],
        changes: [
          makeThreadChange(nextThread, thread.revision),
          rowChange(BOT_AREAS.questionEnd, qEnd.question, null, qEnd),
          rowChange(BOT_AREAS.turn, answerTurn.id, null, answerTurn),
          makeRootChange(newRoot, null),
        ],
        reply: { kind: 'turn', turnId: answerTurn.id },
        effects: [],
        turnId: answerTurn.id,
      };
    });
  }

  /** Settled #10 & #14: expires an unanswered question with its default option (inherits authority & root; blocked if from before Bot stop!). */
  async expireQuestion(
    tenant: TenantId,
    input: { readonly questionId: string; readonly answerTurnId: string; readonly now: number },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const qLoaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.question, key: input.questionId }]);
      const question = decodeRow<QuestionRow>(qLoaded, BOT_AREAS.question, input.questionId);
      if (question === null) throw new BotRowRefusalError('not_found', `Question ${input.questionId} not found`);
      if (question.value.answers.answers !== 'choice' || question.value.answers.default === undefined) {
        throw new BotRowRefusalError('not_due', 'Question has no expiry default');
      }
      const loaded = await this.#rows.loadRows(tenant, [
        { area: BOT_AREAS.bot, key: question.value.bot },
        { area: BOT_AREAS.thread, key: question.value.thread },
      ]);
      const bot = decodeRow<BotRow>(loaded, BOT_AREAS.bot, question.value.bot);
      const thread = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, question.value.thread);
      if (bot === null || thread === null || thread.value.state.state !== 'open') {
        throw new BotRowRefusalError('not_due', 'Question thread not open');
      }
      const openAsk = thread.value.state.asks.find(
        (a): a is Extract<ThreadAsk, { kind: 'question' }> => a.kind === 'question' && a.id === question.value.id,
      );
      if (openAsk === undefined || openAsk.expiresAt === null) {
        throw new BotRowRefusalError('not_due', 'Question not open or has no expiry');
      }
      // Settled #14: pre-stop questions NEVER auto-expire to default!
      if (botHasStoppedSince(bot.value, openAsk.createdAt)) {
        throw new BotRowRefusalError('not_due', 'Question predates Bot stop and waits for owner');
      }
      const ts = botClock(bot.value, input.now);
      if (ts < openAsk.expiresAt) throw new BotRowRefusalError('not_due', 'Question not yet expired');

      const defaultOption = question.value.answers.default.option;
      const isMain = thread.value.origin.kind === 'main';
      const nextOrd = thread.value.turns + 1;
      // Settled #10: inherits asking turn's authority (incl. 'outside') and root/budget!
      const answerTurn: TurnRow = {
        id: input.answerTurnId,
        bot: bot.value.id,
        thread: thread.value.id,
        root: question.value.root,
        ordinal: nextOrd,
        authority: question.value.authority,
        source: { kind: 'answer', questionId: question.value.id, answer: defaultOption, by: 'default' },
        createdAt: ts,
      };
      const remainingAsks = thread.value.state.asks.filter((a) => !(a.kind === 'question' && a.id === question.value.id));
      const nextQueue = insertQueuedTurn(thread.value.state.queue, {
        turn: answerTurn.id,
        root: answerTurn.root,
        since: ts,
        lane: 'foreground',
        joinsUntil: null,
        block: null,
        tries: 0,
        ...(isMain ? { isDefaultAnswer: true } : {}),
      }, isMain);
      const nextThread: ThreadRow = {
        ...thread.value,
        turns: nextOrd,
        state: { ...thread.value.state, asks: remainingAsks, queue: nextQueue },
      };
      const qEnd: QuestionEndRow = {
        question: question.value.id,
        bot: bot.value.id,
        thread: thread.value.id,
        at: ts,
        ending: { ending: 'answered', answer: defaultOption, by: 'default' },
      };
      return {
        // GK4B4-002: fence against concurrent SetStanding(suspended/active) modifying the Bot row.
        checks: [{ area: BOT_AREAS.bot, key: bot.value.id, revision: bot.revision }],
        changes: [
          makeThreadChange(nextThread, thread.revision),
          rowChange(BOT_AREAS.questionEnd, qEnd.question, null, qEnd),
          rowChange(BOT_AREAS.turn, answerTurn.id, null, answerTurn),
        ],
        reply: { kind: 'turn', turnId: answerTurn.id },
        effects: [],
        turnId: answerTurn.id,
      };
    });
  }

  /** Creates or updates a standing rule row in `bot.rule`. */
  async allowRule(
    tenant: TenantId,
    input: {
      readonly owner: string;
      readonly scope: RuleScope;
      readonly kind: ActionKind;
      readonly target: CardTarget;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    if (!input.kind.repeatable) {
      throw new BotRowRefusalError('always_ask', `Action ${input.kind.action} cannot have a standing rule`);
    }
    return this.#run(tenant, options, async () => {
      const rKey = ruleRowKey(input.owner, input.scope, input.kind.action, input.target);
      const loaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.rule, key: rKey }]);
      const existing = decodeRow<RuleRow>(loaded, BOT_AREAS.rule, rKey);
      const ruleId = existing?.value.id ?? hash(['rule', rKey]);
      if (existing !== null && existing.value.allowedDigest === input.kind.actionDigest) {
        return { checks: [], changes: [], reply: { kind: 'rule', ruleId }, effects: [] };
      }
      const nextRule: RuleRow = {
        id: ruleId,
        owner: input.owner,
        scope: input.scope,
        action: input.kind.action,
        target: input.target,
        allowedDigest: input.kind.actionDigest,
        changedAt: input.now,
      };
      return {
        checks: [],
        changes: [makeRuleChange(nextRule, existing?.revision ?? null)],
        reply: { kind: 'rule', ruleId },
        effects: [],
      };
    });
  }

  /** Revokes a standing rule while preserving the row so its revision monotonically advances. */
  async revokeRule(
    tenant: TenantId,
    input: {
      readonly owner: string;
      readonly scope: RuleScope;
      readonly action: string;
      readonly target: CardTarget;
      readonly now: number;
    },
    options?: BotCallOptions,
  ): Promise<BotCommitOutcome> {
    return this.#run(tenant, options, async () => {
      const rKey = ruleRowKey(input.owner, input.scope, input.action, input.target);
      const loaded = await this.#rows.loadRows(tenant, [{ area: BOT_AREAS.rule, key: rKey }]);
      const existing = decodeRow<RuleRow>(loaded, BOT_AREAS.rule, rKey);
      if (existing === null) throw new BotRowRefusalError('not_found', 'Standing rule not found');
      if (existing.value.owner !== input.owner) throw new BotRowRefusalError('not_the_owner', 'Only owner can revoke rule');
      if (existing.value.allowedDigest === null) {
        return { checks: [], changes: [], reply: { kind: 'done' }, effects: [] };
      }
      const nextRule: RuleRow = {
        ...existing.value,
        allowedDigest: null,
        changedAt: input.now,
      };
      return {
        checks: [],
        changes: [makeRuleChange(nextRule, existing.revision)],
        reply: { kind: 'done' },
        effects: [],
      };
    });
  }

  /** O(page) indexed lookup of active standing rules for one owner. */
  async listRules(tenant: TenantId, owner: string, limit = 100): Promise<RuleRow[]> {
    const places = await this.#rows.places(tenant, BOT_AREAS.rule, RULE_OWNER_INDEX, owner, { limit });
    if (places.length === 0) return [];
    const loaded = await this.#rows.loadRows(tenant, places.map((p) => ({ area: BOT_AREAS.rule, key: p.key })));
    const result: RuleRow[] = [];
    for (const p of places) {
      const parsed = decodeRow<RuleRow>(loaded, BOT_AREAS.rule, p.key);
      if (parsed !== null && parsed.value.allowedDigest !== null) result.push(parsed.value);
    }
    return result;
  }

  /** O(page) indexed lookup of threads matching `find`. */
  async findThreads(tenant: TenantId, find: ThreadFind, limit = 50): Promise<ThreadRow[]> {
    const { index, group } = threadFindIndex(find);
    const places = await this.#rows.places(tenant, BOT_AREAS.thread, index, group, { limit });
    if (places.length === 0) return [];
    const loaded = await this.#rows.loadRows(tenant, places.map((p) => ({ area: BOT_AREAS.thread, key: p.key })));
    const result: ThreadRow[] = [];
    for (const p of places) {
      const parsed = decodeRow<ThreadRow>(loaded, BOT_AREAS.thread, p.key);
      if (parsed !== null) result.push(parsed.value);
    }
    return result;
  }

  /** O(page) indexed lookup of `Unknown` cards still awaiting `find` discovery (Settled #13). */
  async findUnclearCards(tenant: TenantId, botId: string, limit = 50): Promise<CardEndRow[]> {
    const places = await this.#rows.places(tenant, BOT_AREAS.cardEnd, CARD_END_UNCLEAR_INDEX, botId, { limit });
    if (places.length === 0) return [];
    const loaded = await this.#rows.loadRows(tenant, places.map((p) => ({ area: BOT_AREAS.cardEnd, key: p.key })));
    const result: CardEndRow[] = [];
    for (const p of places) {
      const parsed = decodeRow<CardEndRow>(loaded, BOT_AREAS.cardEnd, p.key);
      if (parsed !== null) result.push(parsed.value);
    }
    return result;
  }

  /** O(page) indexed lookup of roots with due thread reports (`Settled #15`). */
  async findDueReports(tenant: TenantId, botId: string, limit = 50): Promise<RootRow[]> {
    const places = await this.#rows.places(tenant, BOT_AREAS.root, ROOT_REPORTS_DUE_INDEX, botId, { limit });
    if (places.length === 0) return [];
    const loaded = await this.#rows.loadRows(tenant, places.map((p) => ({ area: BOT_AREAS.root, key: p.key })));
    const result: RootRow[] = [];
    for (const p of places) {
      const parsed = decodeRow<RootRow>(loaded, BOT_AREAS.root, p.key);
      if (parsed !== null) result.push(parsed.value);
    }
    return result;
  }

  /** O(1) single-row status read for a thread. */
  async getThreadStatus(tenant: TenantId, threadId: string): Promise<ThreadRowStatus | null> {
    const row = await this.#rows.loadRow(tenant, BOT_AREAS.thread, threadId);
    if (row === null) return null;
    return threadRowStatus(JSON.parse(row.value) as ThreadRow);
  }

  /** O(1) point readers for tests & renderers. */
  async loadBot(tenant: TenantId, botId: string): Promise<Versioned<BotRow> | null> {
    const row = await this.#rows.loadRow(tenant, BOT_AREAS.bot, botId);
    return row === null ? null : { revision: row.revision, value: JSON.parse(row.value) as BotRow };
  }

  async loadThread(tenant: TenantId, threadId: string): Promise<Versioned<ThreadRow> | null> {
    const row = await this.#rows.loadRow(tenant, BOT_AREAS.thread, threadId);
    return row === null ? null : { revision: row.revision, value: JSON.parse(row.value) as ThreadRow };
  }

  async loadTurn(tenant: TenantId, turnId: string): Promise<Versioned<TurnRow> | null> {
    const row = await this.#rows.loadRow(tenant, BOT_AREAS.turn, turnId);
    return row === null ? null : { revision: row.revision, value: JSON.parse(row.value) as TurnRow };
  }

  async loadTurnEnd(tenant: TenantId, turnId: string): Promise<Versioned<TurnEndRow> | null> {
    const row = await this.#rows.loadRow(tenant, BOT_AREAS.turnEnd, turnId);
    return row === null ? null : { revision: row.revision, value: JSON.parse(row.value) as TurnEndRow };
  }

  async loadCard(tenant: TenantId, cardId: string): Promise<Versioned<CardRow> | null> {
    const row = await this.#rows.loadRow(tenant, BOT_AREAS.card, cardId);
    return row === null ? null : { revision: row.revision, value: JSON.parse(row.value) as CardRow };
  }

  async loadCardEnd(tenant: TenantId, cardId: string): Promise<Versioned<CardEndRow> | null> {
    const row = await this.#rows.loadRow(tenant, BOT_AREAS.cardEnd, cardId);
    return row === null ? null : { revision: row.revision, value: JSON.parse(row.value) as CardEndRow };
  }

  async loadRoot(tenant: TenantId, rootId: string): Promise<Versioned<RootRow> | null> {
    const row = await this.#rows.loadRow(tenant, BOT_AREAS.root, rootId);
    return row === null ? null : { revision: row.revision, value: JSON.parse(row.value) as RootRow };
  }

  /**
   * Correction #13: finishes a card (`CardEnd`) AND creates its `action_result` Turn in ONE commit!
   * Settled #13: deadline expiry emits NO `stop_action`; only cancel/start_timeout emit `stop_action`.
   * Settled #14: pre-stop approved cards end silently without spawning an `action_result` Turn.
   */
  #finishCardInSameCommit(
    bot: BotRow,
    thread: ParsedRow<ThreadRow>,
    card: CardRow,
    actionResultTurnId: string,
    ending: CardEnding,
    now: number,
    extraChanges: readonly RowChange[],
  ): {
    readonly checks: readonly RowCheck[];
    readonly changes: readonly RowChange[];
    readonly reply: BotRowReply;
    readonly effects: readonly BotEffect[];
    readonly turnId?: string;
  } {
    const effects: BotEffect[] = [];
    if (
      ending.ending === 'approved'
      && ending.outcome.outcome === 'unknown'
      && (ending.outcome.why === 'cancelled' || ending.outcome.why === 'start_timeout')
    ) {
      effects.push({ effect: 'stop_action', card: card.id });
    }

    const silent = ending.ending === 'expired'
      || (ending.ending === 'approved' && botHasStoppedSince(bot, ending.approval.at))
      || thread.value.state.state !== 'open';

    const cardEnd: CardEndRow = {
      card: card.id,
      bot: card.bot,
      thread: card.thread,
      at: now,
      ending,
    };

    const changes: RowChange[] = [...extraChanges, makeCardEndChange(cardEnd, null)];

    if (thread.value.state.state !== 'open') {
      changes.push(...buildOutgoingChanges(effects, now));
      return { checks: [], changes, reply: { kind: 'done' }, effects };
    }

    const remainingAsks = thread.value.state.asks.filter((a) => !(a.kind === 'card' && a.id === card.id));
    if (silent) {
      const nextThread: ThreadRow = {
        ...thread.value,
        untold: thread.value.untold.filter((u) => !botHasStoppedSince(bot, u.at)),
        state: { ...thread.value.state, asks: remainingAsks },
      };
      changes.push(makeThreadChange(nextThread, thread.revision), ...buildOutgoingChanges(effects, now));
      return { checks: [], changes, reply: { kind: 'done' }, effects };
    }

    const nextOrd = thread.value.turns + 1;
    const isMain = thread.value.origin.kind === 'main';
    const resultTurn: TurnRow = {
      id: actionResultTurnId,
      bot: card.bot,
      thread: card.thread,
      root: card.root,
      ordinal: nextOrd,
      authority: card.authority,
      source: { kind: 'action_result', cardId: card.id },
      createdAt: now,
    };
    const nextQueue = insertQueuedTurn(thread.value.state.queue, {
      turn: resultTurn.id,
      root: resultTurn.root,
      since: now,
      lane: 'foreground',
      joinsUntil: null,
      block: null,
      tries: 0,
    }, isMain);
    const nextThread: ThreadRow = {
      ...thread.value,
      turns: nextOrd,
      state: { ...thread.value.state, asks: remainingAsks, queue: nextQueue },
    };
    changes.push(
      makeThreadChange(nextThread, thread.revision),
      rowChange(BOT_AREAS.turn, resultTurn.id, null, resultTurn),
      ...buildOutgoingChanges(effects, now),
    );
    return {
      checks: [],
      changes,
      reply: { kind: 'done' },
      effects,
      turnId: resultTurn.id,
    };
  }

  /**
   * Shared Settled #15 helper (GK4B-012): flushes any `thread.untold` entries whose root no longer has
   * autonomous work on `thread` (e.g. after `block`, `cancelTurn`, or final `NotStarted` decline).
   */
  async #flushUntoldForThread(
    tenant: TenantId,
    thread: ThreadRow,
    knownBot: BotRow | null,
    now: number,
    skipRootIds?: ReadonlySet<string>,
  ): Promise<{ readonly thread: ThreadRow; readonly changes: readonly RowChange[]; readonly checks: readonly RowCheck[] }> {
    if (thread.origin.kind === 'main' || thread.untold.length === 0) {
      return { thread, changes: [], checks: [] };
    }
    const rootIds = [...new Set(thread.untold.map(u => u.root))].filter(id => !skipRootIds?.has(id));
    if (rootIds.length === 0) {
      return { thread, changes: [], checks: [] };
    }
    const keys: RowKey[] = rootIds.map(id => ({ area: BOT_AREAS.root, key: id }));
    if (knownBot === null) keys.push({ area: BOT_AREAS.bot, key: thread.bot });
    const loaded = await this.#rows.loadRows(tenant, keys);
    const botRowLoaded = knownBot === null ? decodeRow<BotRow>(loaded, BOT_AREAS.bot, thread.bot) : null;
    const botRow = knownBot ?? botRowLoaded?.value ?? null;
    const ts = botRow !== null ? botClock(botRow, now) : now;
    let curThread = thread;
    const changes: RowChange[] = [];
    let touchedRoot = false;
    for (const rootId of rootIds) {
      const rootLoaded = decodeRow<RootRow>(loaded, BOT_AREAS.root, rootId);
      if (rootLoaded === null) continue;
      const flushed = flushUntoldForRoot(curThread, rootLoaded.value, botRow, ts);
      curThread = flushed.thread;
      if (flushed.root !== null) {
        changes.push(makeRootChange(flushed.root, rootLoaded.revision));
        touchedRoot = true;
      }
    }
    const checks: RowCheck[] = touchedRoot && botRowLoaded !== null
      ? [{ area: BOT_AREAS.bot, key: botRowLoaded.value.id, revision: botRowLoaded.revision }]
      : [];
    return { thread: curThread, changes, checks };
  }
}

export { isThreadActive, threadRowStatus };
