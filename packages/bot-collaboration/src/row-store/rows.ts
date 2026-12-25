import { NEWEST_FIRST, type RowPlace } from '@byok-sdk/core';
import {
  CARD_APPROVAL_START_MS,
  CARD_UNKNOWN_FIND_MS,
  THREAD_AUTO_CLOSE_AFTER_MS,
  THREAD_REVIEW_AFTER_MS,
  type BotRow,
  type CardEndRow,
  type CardRow,
  type CardStep,
  type CardTarget,
  type QuestionRow,
  type RootRow,
  type RuleRow,
  type RuleScope,
  type SlotsOf,
  type ThreadRow,
  type ThreadRowStatus,
  type TurnLane,
  type TurnRow,
} from './types.js';

/** Extension row area names matching `byok-rust/crates/byok-bot-collaboration/src/store/rows.rs`. */
export const BOT_AREAS = Object.freeze({
  bot: 'bot',
  thread: 'bot.thread',
  turn: 'bot.turn',
  turnEnd: 'bot.turn_end',
  card: 'bot.card',
  cardEnd: 'bot.card_end',
  question: 'bot.question',
  questionEnd: 'bot.question_end',
  rule: 'bot.rule',
  root: 'bot.root',
  reactions: 'bot.reactions',
  slots: 'bot.slots',
  receipt: 'bot.receipt',
  outgoing: 'bot.outgoing',
  routine: 'bot.routine',
  dream: 'bot.dream',
  channelRoute: 'bot.channel.route',
  channelInbound: 'bot.channel.inbound',
  channelDelivery: 'bot.channel.delivery',
  config: 'bot.config',
  meta: 'bot.meta',
});

export type BotArea = (typeof BOT_AREAS)[keyof typeof BOT_AREAS];

/** Secondary index queries over `extension_places` for `bot.thread` (all O(1) / O(page)). */
export type ThreadFind =
  | { readonly kind: 'ready_main'; readonly botId: string }
  | { readonly kind: 'ready'; readonly botId: string; readonly lane: TurnLane }
  | { readonly kind: 'blocked'; readonly botId: string }
  | { readonly kind: 'blocked_by'; readonly rootId: string }
  | { readonly kind: 'with_work'; readonly botId: string }
  | { readonly kind: 'active'; readonly botId: string }
  | { readonly kind: 'open'; readonly botId: string }
  | { readonly kind: 'all'; readonly botId: string }
  | { readonly kind: 'needs_you'; readonly botId: string }
  | { readonly kind: 'unseen'; readonly botId: string }
  | { readonly kind: 'review' }
  | { readonly kind: 'approved' }
  | { readonly kind: 'acting' };

export function threadFindIndex(find: ThreadFind): { readonly index: string; readonly group: string } {
  switch (find.kind) {
    case 'ready_main': return { index: 'ready.main', group: find.botId };
    case 'ready': return { index: find.lane === 'foreground' ? 'ready.foreground' : 'ready.background', group: find.botId };
    case 'blocked': return { index: 'blocked', group: find.botId };
    case 'blocked_by': return { index: 'blocked_by', group: find.rootId };
    case 'with_work': return { index: 'with_work', group: find.botId };
    case 'active': return { index: 'active', group: find.botId };
    case 'open': return { index: 'open', group: find.botId };
    case 'all': return { index: 'all', group: find.botId };
    case 'needs_you': return { index: 'needs_you', group: find.botId };
    case 'unseen': return { index: 'unseen', group: find.botId };
    case 'review': return { index: 'review', group: '' };
    case 'approved': return { index: 'approved', group: '' };
    case 'acting': return { index: 'acting', group: '' };
  }
}

export const TURN_PLACE_INDEX = 'turn';
export const CARD_END_UNCLEAR_INDEX = 'unclear';
export const RULE_OWNER_INDEX = 'owner';
export const ROOT_REPORTS_DUE_INDEX = 'reports.due';

export function targetConnectionId(target: CardTarget): string | null {
  return target.target === 'connection' ? target.id : null;
}

/**
 * Deterministic `Rule` row key: `(owner, scope, action, target.connectionId)`
 * (note: `actionDigest` is stored inside `RuleRow.allowedDigest` so contract updates
 * atomically replace/invalidate the exact same row with monotonic revision checks,
 * OR callers can include `actionDigest` when keying per-digest rules).
 */
export function ruleRowKey(
  owner: string,
  scope: RuleScope,
  action: string,
  target: CardTarget,
): string {
  const scopePart = scope.scope === 'all' ? 'all' : `bot/${scope.botId}`;
  const targetPart = target.target === 'no_account' ? 'none' : `conn/${target.id}`;
  return JSON.stringify([owner, scopePart, action, targetPart]);
}

export function slotsRowKey(of: SlotsOf): string {
  return of.of === 'bot' ? `bot/${of.id}` : `device/${of.id}`;
}

/** Settled #14: whether the owner stopped the Bot at or after `timestamp`. */
export function botHasStoppedSince(bot: Pick<BotRow, 'standing' | 'stoppedAt'>, timestamp: number): boolean {
  return bot.standing !== 'active' || (bot.stoppedAt !== null && timestamp <= bot.stoppedAt);
}

/** Settled #14: Bot clock strictly advances past `stoppedAt` so post-stop work is never cancelled as pre-stop. */
export function botClock(bot: Pick<BotRow, 'stoppedAt'>, now: number): number {
  if (bot.stoppedAt === null) return now;
  return Math.max(now, bot.stoppedAt + 1);
}

/** Correction #18: sum per-thread self-continuation counts (zero duplicate stored `continuation` field). */
export function rootContinuationTotal(root: Pick<RootRow, 'threadContinuations'>): number {
  let sum = 0;
  for (const count of Object.values(root.threadContinuations)) sum += count;
  return sum;
}

/** Settled #16: whether `turn` belongs to the current main-thread context after `ClearContext`. */
export function threadRemembers(thread: Pick<ThreadRow, 'cleared'>, turn: Pick<TurnRow, 'id' | 'ordinal'>): boolean {
  if (thread.cleared === null) return true;
  if (turn.ordinal > thread.cleared.afterOrdinal) return true;
  return thread.cleared.waitingTurnIds.includes(turn.id);
}

export function cardStepEndsAt(step: CardStep): number {
  switch (step.step) {
    case 'pending': return step.expiresAt;
    case 'approved': return step.approval.at + CARD_APPROVAL_START_MS;
    case 'acting': return step.until;
  }
}

export function threadMovedAt(thread: ThreadRow): number {
  if (thread.state.state === 'closed') return thread.state.at;
  let best = thread.createdAt;
  if (thread.last !== null && thread.last.at > best) best = thread.last.at;
  if (thread.running !== null && thread.running.since > best) best = thread.running.since;
  for (const q of thread.state.queue) {
    if (q.since > best) best = q.since;
  }
  return best;
}

/** O(1) thread status derived purely from the single `ThreadRow` without scanning history (Improvement #1). */
export function threadRowStatus(thread: ThreadRow): ThreadRowStatus {
  if (thread.state.state === 'closed') {
    return { threadId: thread.id, status: 'resolved', reason: 'closed' };
  }
  const isMain = thread.origin.kind === 'main';
  const unread = isMain && thread.last !== null && thread.last.kind === 'succeeded' && !thread.last.viewed
    ? true as const
    : undefined;
  const withUnread = (status: ThreadRowStatus['status'], reason?: string): ThreadRowStatus => ({
    threadId: thread.id,
    status,
    ...(reason === undefined ? {} : { reason }),
    ...(unread === undefined ? {} : { unread }),
  });

  const openQuestion = thread.state.asks.find((a) => a.kind === 'question');
  if (openQuestion !== undefined) return withUnread('needs_you', 'question');
  const pendingCard = thread.state.asks.find((a) => a.kind === 'card' && a.step.step === 'pending');
  if (pendingCard !== undefined) return withUnread('needs_you', 'card');
  const blocked = thread.state.queue.find((q) => q.block !== null);
  if (blocked !== undefined) return withUnread('needs_you', blocked.block!.why);
  if (thread.running !== null) return withUnread('working', 'running');
  const actingCard = thread.state.asks.find((a) => a.kind === 'card' && a.step.step !== 'pending');
  if (actingCard !== undefined) return withUnread('acting', 'action');
  if (thread.state.queue.length > 0) return withUnread('waiting', 'queued');
  if (thread.last !== null && (thread.last.kind === 'failed' || thread.last.kind === 'declined' || thread.last.kind === 'expired')) {
    return withUnread('needs_you', thread.last.kind);
  }
  if (!isMain && thread.last !== null && thread.last.kind === 'succeeded' && !thread.last.viewed) {
    return withUnread('ready_for_review', 'reply');
  }
  return withUnread('idle');
}

export function isThreadActive(thread: ThreadRow): boolean {
  if (thread.origin.kind === 'main' || thread.state.state === 'closed') return false;
  const st = threadRowStatus(thread).status;
  return st === 'working' || st === 'acting' || st === 'waiting' || st === 'needs_you';
}

export function threadMayCloseAt(thread: ThreadRow): number | null {
  if (thread.state.state === 'closed') return null;
  if (thread.origin.kind === 'main' || thread.origin.kind === 'routine') return null;
  const status = threadRowStatus(thread).status;
  if (status !== 'idle') return null;
  if (thread.state.shelf?.kind === 'park' && thread.last && thread.state.shelf.turn === thread.last.turn) return null;
  const base = Math.max(thread.quietSince ?? 0, thread.last?.at ?? 0);
  if (base === 0) return null;
  return base + THREAD_AUTO_CLOSE_AFTER_MS;
}

export function threadReviewDueAt(thread: ThreadRow): number | null {
  if (thread.state.state === 'closed' || thread.origin.kind === 'main') return null;
  const status = threadRowStatus(thread).status;
  if (status !== 'ready_for_review' || thread.last === null) return null;
  const shelf = thread.state.shelf;
  if (shelf !== null && shelf.turn === thread.last.turn) {
    if (shelf.kind === 'park') return null;
    return shelf.until;
  }
  return thread.last.at + THREAD_REVIEW_AFTER_MS;
}

function newestFirstAt(ms: number): bigint {
  const big = BigInt(Math.max(0, Math.trunc(ms)));
  return big >= NEWEST_FIRST ? 0n : NEWEST_FIRST - big;
}

/** Secondary `extension_places` entries for `bot.thread` (exact `rows.rs` parity). */
export function placesForThread(thread: ThreadRow): RowPlace[] {
  const places: RowPlace[] = [];
  const push = (find: ThreadFind, at: bigint) => {
    const { index, group } = threadFindIndex(find);
    places.push({ index, group, at });
  };
  const isMain = thread.origin.kind === 'main';
  const moved = newestFirstAt(threadMovedAt(thread));

  if (!isMain) {
    push({ kind: 'all', botId: thread.bot }, moved);
  }
  if (thread.state.state === 'open') {
    if (thread.running !== null || thread.state.queue.length > 0) {
      push({ kind: 'with_work', botId: thread.bot }, BigInt(thread.createdAt));
    }
    const head = thread.state.queue[0];
    if (head !== undefined && thread.running === null) {
      if (head.block === null) {
        if (isMain) push({ kind: 'ready_main', botId: thread.bot }, BigInt(head.since));
        else push({ kind: 'ready', botId: thread.bot, lane: head.lane }, BigInt(head.since));
      } else {
        push({ kind: 'blocked', botId: thread.bot }, BigInt(head.since));
        push({ kind: 'blocked_by', rootId: head.root }, BigInt(head.since));
      }
    }
    if (!isMain) {
      const changed = thread.last?.at ?? thread.createdAt;
      push({ kind: 'open', botId: thread.bot }, newestFirstAt(changed));
    }
    if (isThreadActive(thread)) {
      push({ kind: 'active', botId: thread.bot }, BigInt(thread.createdAt));
    }
    const status = threadRowStatus(thread).status;
    if (status === 'needs_you') push({ kind: 'needs_you', botId: thread.bot }, moved);
    else if (status === 'ready_for_review') push({ kind: 'unseen', botId: thread.bot }, moved);

    const reviewDue = threadReviewDueAt(thread);
    if (reviewDue !== null) push({ kind: 'review' }, BigInt(reviewDue));

    let minApproved: number | null = null;
    let minActing: number | null = null;
    for (const ask of thread.state.asks) {
      if (ask.kind !== 'card') continue;
      if (ask.step.step === 'approved') {
        if (minApproved === null || ask.step.approval.at < minApproved) minApproved = ask.step.approval.at;
      } else if (ask.step.step === 'acting') {
        if (minActing === null || ask.step.until < minActing) minActing = ask.step.until;
      }
    }
    if (minApproved !== null) push({ kind: 'approved' }, BigInt(minApproved));
    if (minActing !== null) push({ kind: 'acting' }, BigInt(minActing));
  }
  return places;
}

export function wakeForThread(thread: ThreadRow): bigint | null {
  if (thread.state.state === 'closed') return null;
  let min: number | null = null;
  const take = (v: number | null) => {
    if (v !== null && (min === null || v < min)) min = v;
  };
  take(threadMayCloseAt(thread));
  take(threadReviewDueAt(thread));
  const head = thread.state.queue[0];
  if (head !== undefined && head.block === null && thread.running === null) {
    take(head.since);
  }
  for (const ask of thread.state.asks) {
    if (ask.kind === 'question') {
      take(ask.expiresAt);
    } else {
      take(cardStepEndsAt(ask.step));
      if (ask.step.step === 'approved') take(ask.step.approval.at);
    }
  }
  return min === null ? null : BigInt(min);
}

export function placesForCard(card: CardRow): RowPlace[] {
  return [{ index: TURN_PLACE_INDEX, group: card.turn, at: 0n }];
}

export function placesForCardEnd(end: CardEndRow): RowPlace[] {
  if (
    end.ending.ending === 'approved'
    && end.ending.outcome.outcome === 'unknown'
    && end.ending.outcome.later.later === 'open'
  ) {
    return [{ index: CARD_END_UNCLEAR_INDEX, group: end.bot, at: newestFirstAt(end.at) }];
  }
  return [];
}

export function wakeForCardEnd(end: CardEndRow): bigint | null {
  if (
    end.ending.ending === 'approved'
    && end.ending.outcome.outcome === 'unknown'
    && end.ending.outcome.later.later === 'open'
  ) {
    return BigInt(end.ending.outcome.at + CARD_UNKNOWN_FIND_MS);
  }
  return null;
}

export function placesForQuestion(question: QuestionRow): RowPlace[] {
  return [{ index: TURN_PLACE_INDEX, group: question.turn, at: 0n }];
}

export function placesForRule(rule: RuleRow): RowPlace[] {
  if (rule.allowedDigest === null) return [];
  return [{ index: RULE_OWNER_INDEX, group: rule.owner, at: newestFirstAt(rule.changedAt) }];
}

export function placesForRoot(root: RootRow): RowPlace[] {
  if (root.reports === null) return [];
  return [{ index: ROOT_REPORTS_DUE_INDEX, group: root.bot, at: BigInt(root.reports.dueAt) }];
}

export function wakeForRoot(root: RootRow): bigint | null {
  return root.reports === null ? null : BigInt(root.reports.dueAt);
}
