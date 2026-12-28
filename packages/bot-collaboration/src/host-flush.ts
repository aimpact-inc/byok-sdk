import type { ByokServer } from '@byok-sdk/host/node';
import { type Json, type LedgerState, project } from '@byok-sdk/host';
import type {
  ApplicationRows,
  ExecutionServer,
  HostExecutionCore,
  HostLedger,
} from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { json, THREAD_OPEN_ASKS_LIMIT, THREAD_QUEUE_LIMIT, threadQueueLoad, turnForIntent } from './rules/turn.js';
import { botStoppedSince, inactive } from './rules/team.js';
import {
  confirmableActionDigest,
  defaultActionDigest,
  isValidActionDigest,
  isValidStandingRuleTarget,
  NO_ACCOUNT_TARGET,
  resolveActiveStandingRuleId,
} from './rules/standing-rules.js';
import { stateOf, type Card, type CollaborationState, type Turn } from './model.js';
import type { ThreadRuntimeFacts } from './rules/threads.js';
import { confirmableSpecOf, outcomeOffer, type CheckedOffer } from './schema.js';
import {
  cardRunning,
  CONNECTOR_OUTCOME_UNKNOWN,
  endCardRun,
  recordCardLaterOutcome,
  settleCardCall,
  settleCardRun,
  type Command,
  type CommandPorts,
} from './rules/commands.js';
import { claimCardRuns, hasClaimableCardRun, type CardStart, type CommitResult } from './commit.js';
import type { CardSettle, CardSettleResult } from './rules/cards.js';
import type { IntentOutcomeError } from './adapter-steps.js';
import { flushHomes, type HomeServer } from './home-projections.js';
import { deviceRefusal } from './topology.js';
import {
  classifyInbound,
  inboundKey,
  verified,
  type InboundClass,
  type InboundMessage,
  type Principal,
  type PrincipalArg,
} from './channel.js';
import { acceptDeliveryEcho, readbackDelivery, settleDelivery, startDelivery, unknownDelivery } from './delivery.js';
import { supersededDeliveryIds } from './delivery-superseded.js';
import {
  cleanReplyTokens,
  deliveryRoute,
  echoCandidates,
  refuseRoute,
  rememberFilteredInbound,
  rememberInbound,
} from './delivery-routing.js';
import { dueQuotaReads, recordQuotaRead, type BotExecutionTemplate } from './providers.js';
import { awaitsOffer, type HostSyncContext } from './host-sync.js';
import { turnOf } from './host-intents.js';
import {
  applyK8DeliveryReadback,
  claimK8CardRunsInRows,
  claimK8DeliveryInRows,
  cleanK8ReplyTokensInRows,
  deferK8DeliveryReadbacks,
  hasMoreHostPassWorkFromRows,
  hasOpenHostWorkFromRows,
  hasPendingK8Homes,
  readK8OpenDeliveriesForFlush,
  readK8PendingCards,
  readK8UnknownCards,
  reapK8CardRuns,
  receiveEchoInRows,
  receiveFilteredInRows,
  recordK8CardLaterOutcome,
  settleK8CardInRows,
  settleK8DeliveryInRows,
  usesK8RowStore,
} from './k8-row-ops.js';
import type { BotOptions, MessageServer } from './host.js';

export interface HostFlushContext {
  readonly server: ExecutionServer & HomeServer & MessageServer & Partial<Pick<ByokServer, 'machines'>>;
  readonly ledger: HostLedger;
  readonly core: HostExecutionCore;
  readonly options: BotOptions;
  readonly now: () => number;
  readonly models: () => Record<string, BotExecutionTemplate>;
  readonly snapshot: () => CollaborationState;
  readonly write: <T>(apply: (state: LedgerState, rows: ApplicationRows) => T) => T;
  readonly exclusive: <T>(work: () => Promise<T>) => Promise<T>;
  readonly isClosed: () => boolean;
  readonly owner: Principal;
  readonly ownerOnly: (by: PrincipalArg, action: string, target: string) => Principal;
  readonly commitOwner: (
    commandId: string,
    command: Command,
    extra?: (s: LedgerState, state: CollaborationState) => Partial<CommandPorts>,
  ) => CommitResult;
  readonly deliverPort: (ledger: LedgerState, state: CollaborationState, taskId: string) => Pick<CommandPorts, 'deliver' | 'promote' | 'withholdStaged'>;
  readonly offer: () => CheckedOffer;
  readonly connectorStartTimeoutMs: number;
  readonly deliveryTimeoutMs: number;
  readonly runs: Map<string, AbortController>;
  readonly unread: Set<string>;
  readonly intentFailures: Map<string, IntentOutcomeError>;
  readonly setApprovals: (next: Map<string, NonNullable<ThreadRuntimeFacts['toolApproval']>>) => void;
  readonly deliverTurnCancels: () => Promise<boolean>;
  readonly syncWithHistory: (ledger?: LedgerState) => Promise<boolean>;
  readonly pinThreadSessions: (ledger?: LedgerState) => void;
  readonly reportIntentFailures: () => IntentOutcomeError | undefined;
  readonly mayFreeze: (s: LedgerState, state: CollaborationState, turn: Turn) => boolean;
  readonly process: () => Promise<void>;
  readonly syncCtx: () => HostSyncContext;
}

export async function receiveInboundMessage(
  ctx: HostFlushContext,
  message: InboundMessage,
): Promise<{ kind: InboundClass; id?: string }> {
  if (ctx.isClosed()) throw new Error('Bot Host is closed');
  const kind = classifyInbound(message, ctx.owner.id, ctx.options.channel?.self), { channel, conversation, platformMessageId, sender } = message;
  if (kind === 'echo') {
    // A send can be waiting for this echo. Do not queue it behind that send.
    if (usesK8RowStore(ctx.ledger)) {
      receiveEchoInRows(ctx.ledger, message, ctx.now());
    } else {
      ctx.write(s => {
        const state = stateOf(s.application), matches = echoCandidates(state, message);
        if (matches.length !== 1 || !acceptDeliveryEcho(matches[0]!, platformMessageId)) state.audit.push(`Delivery unmatched_echo: ${channel} ${platformMessageId}`.slice(0, 1024));
        cleanReplyTokens(s, state, ctx.now());
      });
    }
    return { kind };
  }
  if (kind === 'owner_input') return ctx.exclusive(async () => {
    const principal = ctx.ownerOnly([sender], 'input', conversation.id);
    const key = inboundKey(message);
    const command: Command = { kind: 'receive', inbound: kind, key, botId: conversation.id, request: message.text, sender: principal.id };
    const result = ctx.commitOwner(hash(['receive', key]), command,
      (_s, state) => ({ remember: root => rememberInbound(state, message, root) }));
    await ctx.process();
    return { kind, id: turnOf(result) };
  });
  const who = verified(sender) ? ` ${sender.kind}:${sender.id}` : '';
  // #1229 item 3: a refused human message gets a durable inbound row too, so it never lacks a destination.
  const filtered = kind === 'unverified_sender' || kind === 'not_owner' ? kind : undefined;
  const auditLine = `Inbound ${kind}: ${channel} ${conversation.kind}:${conversation.id} ${platformMessageId}${who}`.slice(0, 1024);
  await ctx.exclusive(async () => {
    if (usesK8RowStore(ctx.ledger)) {
      receiveFilteredInRows(ctx.ledger, message, filtered, auditLine);
      return;
    }
    ctx.write(s => {
      const state = stateOf(s.application);
      if (filtered) rememberFilteredInbound(state, message, filtered);
      state.audit.push(auditLine);
    });
  });
  return { kind };
}

export async function refreshToolApprovals(ctx: HostFlushContext): Promise<void> {
  if (!ctx.server.tasks.get) return;
  if (usesK8RowStore(ctx.ledger)) {
    const readerIntents = ctx.ledger.openIntents().filter(
      intent => intent.phase === 'inflight' && intent.execution.payload.homeAccess === 'memory-reader',
    );
    if (readerIntents.length === 0) {
      if (ctx.syncCtx().approvals().size > 0) ctx.setApprovals(new Map());
      return;
    }
  }
  const ledger = ctx.ledger.snapshot(), state = stateOf(ledger.application);
  const open = Object.values(ledger.intents).filter(intent => intent.phase === 'inflight'
    && intent.execution.payload.homeAccess === 'memory-reader' && turnForIntent(state.turns, intent.key) !== undefined);
  const observed = await Promise.all(open.map(async intent => {
    const task = await ctx.server.tasks.get!(intent.taskId).catch(() => undefined);
    return { intent, approvalId: task?.pendingApprovalId };
  }));
  ctx.setApprovals(new Map(observed.flatMap(({ intent, approvalId }) => approvalId === undefined
    ? [] : [[turnForIntent(state.turns, intent.key)!.id, { taskId: intent.taskId, approvalId }]])));
}

export async function refreshAccountQuota(ctx: HostFlushContext, ledger?: LedgerState): Promise<boolean> {
  const runtime = ctx.options.runtime;
  if (!runtime?.accountUsage) return false;
  const now = ctx.now(), state = stateOf((ledger ?? ctx.ledger.snapshot()).application);
  const requests = [...dueQuotaReads(state, ctx.models(), runtime, now)].filter(([, target]) => deviceRefusal(state, target.deviceId) === undefined);
  if (requests.length === 0) return false;
  const readings = await Promise.all(requests.map(async ([id, { deviceId, runtimeId, account }]) => ({
    id, usage: await runtime.accountUsage!(deviceId, runtimeId, account).catch(() => undefined),
  })));
  if (readings.length) ctx.write(s => {
    const state = stateOf(s.application);
    for (const { id, usage } of readings) recordQuotaRead(state, id, usage, now);
  });
  return true;
}

export function reapCardRuns(runs: Map<string, AbortController>, snapshot: () => CollaborationState): void {
  if (runs.size === 0) return;
  const cards = snapshot().cards;
  for (const [id, controller] of runs) {
    const card = cards[id];
    if (card && cardRunning(card)) continue;
    runs.delete(id);
    // Settled #13: a run deadline does not cancel the connector's in-flight work; only cancel/restart/timeout abort.
    if (!card || (card.runEnd && card.runEnd !== 'deadline')) controller.abort(new Error(CONNECTOR_OUTCOME_UNKNOWN));
  }
}

export function startHostCard(ctx: HostFlushContext, card: CardStart): void {
  const controller = new AbortController();
  ctx.runs.set(card.id, controller);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), ctx.connectorStartTimeoutMs); });
  void Promise.race([Promise.resolve().then(() => ctx.options.connector.start(card, controller.signal)), late]).then(
    value => value === 'late' ? { end: 'start_timeout' as const } : undefined, (error: unknown) => ({ error }),
  ).then(failure => {
    clearTimeout(timer);
    if (!failure || ctx.isClosed()) return;
    return ctx.exclusive(async () => {
      ctx.write(s => {
        const state = stateOf(s.application);
        const row = state.cards[card.id];
        if (!row || !cardRunning(row)) return;
        const emit = (key: string, value: Json) => project(s, key, value);
        if ('end' in failure) endCardRun(row, failure.end, ctx.now(), state, emit);
        else settleCardCall(row, { error: failure.error }, state, emit);
      });
      // The start timeout commits before the abort, so a settle that the abort triggers finds the run ended and is refused.
      if ('end' in failure) controller.abort(new Error(CONNECTOR_OUTCOME_UNKNOWN));
      await ctx.process();
    });
  }).catch(() => {});
}

/** T31 + Settled #13: poll `connector.find` for open `unknown` cards and record the first learned outcome (no new Turn). */
export async function findHostUnknownCards(ctx: HostFlushContext, ledger?: LedgerState): Promise<boolean> {
  const connector = ctx.options.connector;
  if (!connector.find) return false;
  const candidates = usesK8RowStore(ctx.ledger)
    ? readK8UnknownCards(ctx.ledger)
    : Object.values(stateOf((ledger ?? ctx.ledger.snapshot()).application).cards).filter(
      card => card.outcome?.kind === 'unknown' && card.outcome.later.kind === 'open',
    );
  if (candidates.length === 0) return false;
  let touched = false;
  for (const card of candidates) {
    if (ctx.isClosed()) break;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(undefined); }, ctx.connectorStartTimeoutMs);
    });
    let learned: CardSettle | undefined;
    try {
      learned = await Promise.race([
        Promise.resolve().then(() => connector.find!({ id: card.id, action: card.action.action, draft: card.action.draft }, controller.signal)),
        deadline,
      ]);
    } catch {
      learned = undefined;
    } finally {
      clearTimeout(timer);
    }
    if (!learned || ctx.isClosed()) continue;
    const recorded = usesK8RowStore(ctx.ledger)
      ? recordK8CardLaterOutcome(ctx.ledger, card.id, learned, ctx.now())
      : ctx.write(s => {
        const state = stateOf(s.application);
        const live = state.cards[card.id];
        const ok = recordCardLaterOutcome(live, learned!, ctx.now());
        // GK4B-009: distinct deterministic projection id (`:learned`) so late `find` never collides with `:confirmed`.
        if (ok && live) project(s, `card:${live.id}:learned`, json(live));
        return ok;
      });
    if (recorded) touched = true;
  }
  return touched;
}

export function flushHostCards(ctx: HostFlushContext, ledger?: LedgerState): boolean {
  if (usesK8RowStore(ctx.ledger)) {
    reapK8CardRuns(ctx.ledger, ctx.runs);
    const starts = claimK8CardRunsInRows(
      ctx.ledger,
      ctx.offer(),
      ctx.now(),
      id => ctx.runs.has(id),
      ctx.options.confirmableForBot,
      {
        owner: ctx.owner.id,
        ...(ctx.options.matchStandingRule ? { matchStandingRule: ctx.options.matchStandingRule } : {}),
      },
    );
    for (const card of starts) startHostCard(ctx, card);
    return starts.length > 0;
  }
  const current = ledger ?? ctx.ledger.snapshot();
  const state = stateOf(current.application);
  reapCardRuns(ctx.runs, () => state);
  if (!hasClaimableCardRun(state.cards, id => ctx.runs.has(id))) return false;
  const starts = claimCardRuns(
    ctx.ledger,
    ctx.offer(),
    ctx.now(),
    id => ctx.runs.has(id),
    current,
    ctx.options.confirmableForBot,
    {
      owner: ctx.owner.id,
      ...(ctx.options.matchStandingRule ? { matchStandingRule: ctx.options.matchStandingRule } : {}),
    },
  );
  for (const card of starts) startHostCard(ctx, card);
  return true;
}

const DEFAULT_CARD_PREPARE_TIMEOUT_MS = 15_000;

/**
 * Resolves `state.pendingCards` asynchronously through `connector.prepareCard` outside the ledger
 * transaction, then commits either the staged `Card` (applying standing rules) or a thread `Rejection`.
 */
export async function flushHostPendingCards(
  ctx: HostFlushContext,
  ledger?: LedgerState,
): Promise<{ touched: boolean; autoConfirmed: boolean }> {
  const prepare = ctx.options.connector.prepareCard;
  const pending = usesK8RowStore(ctx.ledger)
    ? readK8PendingCards(ctx.ledger)
    : Object.values(stateOf((ledger ?? ctx.ledger.snapshot()).application).pendingCards ?? {});
  if (pending.length === 0) return { touched: false, autoConfirmed: false };
  const timeoutMs = ctx.options.cardPrepareTimeoutMs ?? DEFAULT_CARD_PREPARE_TIMEOUT_MS;
  let touched = false;
  let autoConfirmed = false;
  for (const item of pending) {
    if (ctx.isClosed()) break;
    let outcome: { readonly ok: true } | { readonly ok: false; readonly reason: string };
    if (!prepare) {
      outcome = { ok: false, reason: 'card_prepare_unsupported' };
    } else {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('card_prepare_timeout')); }, timeoutMs);
      });
      try {
        outcome = await Promise.race([Promise.resolve().then(() => prepare(item, controller.signal)), deadline]);
      } catch (error) {
        outcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
      } finally {
        clearTimeout(timer);
      }
    }
    if (ctx.isClosed()) break;
    const confirmed = ctx.write(s => {
      const state = stateOf(s.application);
      const live = state.pendingCards?.[item.id];
      if (!live) return false;
      delete state.pendingCards![item.id];
      if (Object.keys(state.pendingCards!).length === 0) delete state.pendingCards;
      const bot = state.team.bots[live.botId];
      const turn = state.turns[live.turnId];
      // #648 (GK4B2-010): pre-stop pending preparations never revive after suspend/resume.
      if (!turn || inactive(bot) || botStoppedSince(bot, turn.createdAt, turn.botEpoch)) return false;
      if (state.threads[live.threadId]?.state === 'closed') {
        state.rejected.push({ botId: live.botId, threadId: live.threadId, taskId: live.taskId, action: 'confirmable_action', reason: 'thread_closed' });
        return false;
      }
      if (!outcome.ok) {
        state.rejected.push({ botId: live.botId, threadId: live.threadId, taskId: live.taskId, action: 'confirmable_action', reason: outcome.reason });
        return false;
      }
      // Defense-in-depth after releasing the pendingCard reservation: enforce both 16-ask and 64-slot thread limits (GK4B2-007).
      const { openAsks, total } = threadQueueLoad(state, live.threadId);
      if (openAsks >= THREAD_OPEN_ASKS_LIMIT) {
        state.rejected.push({ botId: live.botId, threadId: live.threadId, taskId: live.taskId, action: 'confirmable_action', reason: 'open_asks_limit' });
        return false;
      }
      if (total >= THREAD_QUEUE_LIMIT) {
        state.rejected.push({ botId: live.botId, threadId: live.threadId, taskId: live.taskId, action: 'confirmable_action', reason: 'queue_full' });
        return false;
      }
      const now = ctx.now();
      let actionDigest = live.actionDigest;
      let target = live.target;
      if (actionDigest === undefined || target === undefined) {
        const baseOffer = ctx.offer();
        const botOffer = ctx.options.confirmableForBot
          ? outcomeOffer({
              ...(baseOffer.actions ? { actions: baseOffer.actions } : {}),
              ...(baseOffer.timeZones ? { timeZones: baseOffer.timeZones } : {}),
              confirmable: ctx.options.confirmableForBot(live.botId, baseOffer.confirmable ?? []),
            })
          : baseOffer;
        const spec = confirmableSpecOf(botOffer, live.action.action);
        if (actionDigest === undefined) {
          actionDigest = spec !== undefined ? confirmableActionDigest(spec) : defaultActionDigest(live.action.action);
        }
        if (target === undefined) {
          target = spec?.target === undefined ? NO_ACCOUNT_TARGET : spec.target;
        }
      }
      if (!isValidActionDigest(actionDigest) || !isValidStandingRuleTarget(target)) {
        state.rejected.push({
          botId: live.botId,
          threadId: live.threadId,
          taskId: live.taskId,
          action: 'confirmable_action',
          reason: 'invalid_card_contract',
          detail: live.action.draft,
          turnId: live.turnId,
          at: now,
        });
        return false;
      }
      const card: Card = {
        id: live.id,
        turnId: live.turnId,
        action: { action: live.action.action, summary: live.action.summary, draft: live.action.draft },
        state: 'pending',
        expiresAt: now + 86_400_000,
        actionDigest,
        target,
        ...(bot?.stopEpoch === undefined ? {} : { botEpoch: bot.stopEpoch }),
      };
      const matchedRuleId = resolveActiveStandingRuleId(state, {
        owner: ctx.owner.id,
        botId: live.botId,
        action: live.action.action,
        actionDigest,
        target,
        ...(ctx.options.matchStandingRule ? { matchStandingRule: ctx.options.matchStandingRule } : {}),
      });
      if (matchedRuleId !== undefined) {
        card.state = 'confirmed';
        card.decidedAt = now;
        card.confirmedBy = 'rule';
        card.confirmedRuleId = matchedRuleId;
      }
      state.cards[card.id] = card;
      project(s, `card:${card.id}`, json(card));
      if (card.state === 'pending') {
        ctx.deliverPort(s, state, live.taskId).deliver?.(turn, `card:${card.id}`, live.action.summary, false);
      }
      return card.state === 'confirmed';
    });
    touched = true;
    if (confirmed) autoConfirmed = true;
  }
  return { touched, autoConfirmed };
}

export async function settleHostCard(ctx: HostFlushContext, cardId: string, outcome: CardSettle): Promise<CardSettleResult> {
  const result = usesK8RowStore(ctx.ledger)
    ? settleK8CardInRows(ctx.ledger, cardId, outcome, ctx.now())
    : ctx.write(s => {
      const state = stateOf(s.application);
      return settleCardRun(state.cards[cardId], outcome, ctx.now(), state, (key, value) => project(s, key, value));
    });
  await ctx.process();
  return result;
}

function hasCleanableReplyToken(ledger: LedgerState, state: CollaborationState, now: number): boolean {
  const inbounds = state.channel?.inbounds;
  if (!inbounds) return false;
  const tokenRows = Object.values(inbounds).filter(row => row.reply?.token && row.root !== undefined);
  if (tokenRows.length === 0) return false;
  // Clone only `inbounds` so `cleanReplyTokens` stays read-only on `ledger` and the rest of `state`.
  const probe: CollaborationState = { ...state, channel: { ...state.channel!, inbounds: structuredClone(inbounds) } };
  cleanReplyTokens(ledger, probe, now);
  return tokenRows.some(row => !probe.channel!.inbounds[row.id]!.reply?.token);
}

export async function flushHostDeliveries(ctx: HostFlushContext, ledger?: LedgerState): Promise<boolean> {
  const port = ctx.options.channel?.port;
  if (!port) return false;
  if (usesK8RowStore(ctx.ledger) && ledger === undefined) {
    const hasReadback = port.readback !== undefined;
    let open = readK8OpenDeliveriesForFlush(ctx.ledger, { includeUnknown: hasReadback });
    if (open.unknownToReadback.length === 0 && open.pendingDue.length === 0 && !open.hasActiveReplyTokens) {
      return false;
    }
    let touched = false;
    if (port.readback && open.unknownToReadback.length > 0) {
      const deferred: Array<{ readonly id: string; readonly attempts: number }> = [];
      for (const old of open.unknownToReadback) {
        try {
          const result = await port.readback(old.id);
          if (result === 'unsupported') {
            deferred.push({ id: old.id, attempts: old.attempts });
          } else {
            applyK8DeliveryReadback(ctx.ledger, old.id, old.attempts, result, ctx.now());
            touched = true;
          }
        } catch {
          deferred.push({ id: old.id, attempts: old.attempts });
        }
      }
      // GK4B5-002: advance unresolved readback cursor in one atomic batch so consecutive flushes progress fairly.
      if (deferred.length > 0) {
        deferK8DeliveryReadbacks(ctx.ledger, deferred, ctx.now());
      }
    }
    if (touched) open = readK8OpenDeliveriesForFlush(ctx.ledger, { includeUnknown: false });
    for (const old of open.pendingDue) {
      if ((old.nextAttemptAt ?? 0) > ctx.now()) continue;
      const claim = claimK8DeliveryInRows(ctx.ledger, old.id, ctx.now());
      touched = true;
      if (!claim) continue;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('delivery_timeout')); }, ctx.deliveryTimeoutMs);
      });
      try {
        const result = await Promise.race([
          Promise.resolve().then(() => port.send({ deliveryId: claim.row.id, route: claim.route, body: claim.row.body }, controller.signal)), deadline,
        ]);
        settleK8DeliveryInRows(ctx.ledger, claim.row.id, claim.row.attempts, { result }, ctx.now());
      } catch {
        settleK8DeliveryInRows(ctx.ledger, claim.row.id, claim.row.attempts, { unknownCode: controller.signal.aborted ? 'send_timeout' : 'send_failed' }, ctx.now());
      } finally { clearTimeout(timer); }
    }
    if (cleanK8ReplyTokensInRows(ctx.ledger, ctx.now())) touched = true;
    return touched;
  }
  let current = ledger ?? ctx.ledger.snapshot();
  let touched = false;
  const deliveries = stateOf(current.application).channel?.deliveries ?? {}, superseded = supersededDeliveryIds(deliveries);
  if (port.readback) for (const old of Object.values(deliveries).filter(row => row.state === 'unknown' && !superseded.has(row.id))) {
    try {
      const result = await port.readback(old.id);
      ctx.write(s => {
        const currentDeliveries = stateOf(s.application).channel?.deliveries ?? {}, row = currentDeliveries[old.id];
        if (row && !supersededDeliveryIds(currentDeliveries).has(row.id)) readbackDelivery(row, old.attempts, result, ctx.now());
      });
      touched = true;
    } catch { continue; } // Missing readback evidence leaves this row unknown.
  }
  if (touched) current = ctx.ledger.snapshot();
  for (const old of Object.values(stateOf(current.application).channel?.deliveries ?? {})) {
    if (old.state !== 'pending' || (old.nextAttemptAt ?? 0) > ctx.now()) continue;
    const claim = ctx.write(s => {
      const state = stateOf(s.application), row = state.channel!.deliveries[old.id]!;
      if (row.state !== 'pending' || (row.nextAttemptAt ?? 0) > ctx.now()) return;
      const route = deliveryRoute(state, row, ctx.now());
      if (!route) { refuseRoute(state, row); return; }
      if (startDelivery(row, ctx.now())) return { row, route };
    });
    touched = true;
    if (!claim) continue;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('delivery_timeout')); }, ctx.deliveryTimeoutMs);
    });
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => port.send({ deliveryId: claim.row.id, route: claim.route, body: claim.row.body }, controller.signal)), deadline,
      ]);
      ctx.write(s => settleDelivery(stateOf(s.application).channel!.deliveries[claim.row.id]!, claim.row.attempts, result, ctx.now()));
    } catch {
      // send has started: neither an exception nor a deadline proves absence.
      ctx.write(s => unknownDelivery(stateOf(s.application).channel!.deliveries[claim.row.id]!, claim.row.attempts,
        controller.signal.aborted ? 'send_timeout' : 'send_failed'));
    } finally { clearTimeout(timer); }
  }
  if (touched) current = ctx.ledger.snapshot();
  if (hasCleanableReplyToken(current, stateOf(current.application), ctx.now())) {
    ctx.write(s => cleanReplyTokens(s, stateOf(s.application), ctx.now()));
    touched = true;
  }
  return touched;
}

/**
 * A failed K4 drain does not stop the rest of the pass, so deliveries still move their due times.
 * The pass does not repeat after it, and it rethrows the first drain error for the caller and the SDK hook.
 * Returns the latest ledger snapshot observed in the pass so `armTimer` can reuse it.
 */
export async function runHostPass(ctx: HostFlushContext): Promise<LedgerState | undefined> {
  const syncCtx = ctx.syncCtx();
  const rowMode = usesK8RowStore(ctx.ledger) && !ctx.options.history && syncCtx.dreaming === undefined;
  if (rowMode) {
    const probe = hasOpenHostWorkFromRows(syncCtx, ctx.intentFailures.size, syncCtx.pendingTurnCancels.size, ctx.runs.size);
    if (probe.exported || !probe.hasWork) return undefined;
    ctx.unread.clear();
    if (ctx.options.runtime?.accountUsage) await refreshAccountQuota(ctx);
    let failure: { error: unknown } | undefined;
    let more: boolean;
    do {
      await ctx.deliverTurnCancels().catch(() => true);
      const admitted = await ctx.syncWithHistory();
      if (ctx.options.runtime?.pinReaderSessions) ctx.pinThreadSessions();
      if (hasPendingK8Homes(ctx.ledger)) await flushHomes(ctx.server, ctx.ledger, ctx.now);
      ctx.intentFailures.clear();
      try { await ctx.core.drain(); } catch (error) { failure ??= { error }; }
      await refreshToolApprovals(ctx);
      const refused = ctx.reportIntentFailures();
      if (refused) failure ??= { error: refused };
      await ctx.deliverTurnCancels().catch(() => {});
      let materialized = await ctx.syncWithHistory();
      let cardsTouched = flushHostCards(ctx);
      await findHostUnknownCards(ctx);
      const pendingResult = await flushHostPendingCards(ctx);
      if (pendingResult.autoConfirmed) cardsTouched = flushHostCards(ctx) || cardsTouched;
      if (cardsTouched || pendingResult.touched) {
        materialized = await ctx.syncWithHistory() || materialized;
      }
      if (ctx.options.runtime?.pinReaderSessions) ctx.pinThreadSessions();
      await flushHostDeliveries(ctx);
      more = admitted || materialized || hasMoreHostPassWorkFromRows(syncCtx, ctx.mayFreeze);
    } while (more && !failure);
    if (failure) throw failure.error;
    return undefined;
  }

  let ledger = ctx.ledger.snapshot();
  // An exported domain runs nothing: no sync, send, expiry or K4 drain changes what it holds (#975).
  if (stateOf(ledger.application).switchExport) return ledger;
  ctx.unread.clear();
  if (await refreshAccountQuota(ctx, ledger)) ledger = ctx.ledger.snapshot();
  let failure: { error: unknown } | undefined;
  let more: boolean;
  do {
    const cancelledBefore = await ctx.deliverTurnCancels().catch(() => true);
    const admitted = await ctx.syncWithHistory(cancelledBefore ? undefined : ledger);
    ledger = ctx.ledger.snapshot();
    ctx.pinThreadSessions(ledger);
    if (await flushHomes(ctx.server, ctx.ledger, ctx.now, ledger)) ledger = ctx.ledger.snapshot();
    ctx.intentFailures.clear();
    try { await ctx.core.drain(); } catch (error) { failure ??= { error }; }
    await refreshToolApprovals(ctx);
    const refused = ctx.reportIntentFailures();
    if (refused) failure ??= { error: refused };
    // An idle auto-close cancel applied in this drain commits pending Turn cancels.
    await ctx.deliverTurnCancels().catch(() => {});
    let materialized = await ctx.syncWithHistory();
    ledger = ctx.ledger.snapshot();
    let cardsTouched = flushHostCards(ctx, ledger);
    if (cardsTouched) ledger = ctx.ledger.snapshot();
    if (await findHostUnknownCards(ctx, ledger)) ledger = ctx.ledger.snapshot();
    const pendingResult = await flushHostPendingCards(ctx, ledger);
    if (pendingResult.autoConfirmed) cardsTouched = flushHostCards(ctx) || cardsTouched;
    if (cardsTouched || pendingResult.touched) {
      materialized = await ctx.syncWithHistory() || materialized;
      ledger = ctx.ledger.snapshot();
    }
    ctx.pinThreadSessions(ledger);
    if (await flushHostDeliveries(ctx, ledger)) ledger = ctx.ledger.snapshot();
    // An immediate runtime terminal can create another turn on any pass.
    // Drain to a fixed point, so no application-only turn can lose its wake.
    const state = stateOf(ledger.application);
    more = admitted || materialized || Object.values(ledger.intents).some(intent => intent.phase === 'queued' && intent.cancelReason && !intent.conclusion)
      || Object.values(state.turns).some(turn => turn.status !== 'blocked' && awaitsOffer(ledger, state, turn) && ctx.mayFreeze(ledger, state, turn) && !ctx.unread.has(turn.id));
  } while (more && !failure);
  if (failure) throw failure.error;
  return ledger;
}
