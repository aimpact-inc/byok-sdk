import type { ByokServer } from '@byok-sdk/server';
import {
  hash,
  project,
  type ApplicationRows,
  type ExecutionServer,
  type HostExecutionCore,
  type HostLedger,
  type Json,
  type LedgerState,
} from '@byok-sdk/server/execution-core';
import { turnForIntent } from './rules/turn.js';
import { intentFor, stateOf, type CollaborationState, type Turn } from './model.js';
import type { ThreadRuntimeFacts } from './rules/threads.js';
import type { CheckedOffer } from './schema.js';
import { observeDevices, type DelegationTimers, type RootBudgetPolicy } from './delegation.js';
import {
  cardRunning,
  checkReply,
  CONNECTOR_OUTCOME_UNKNOWN,
  endCardRun,
  replyCheckDue,
  settleCardCall,
  settleCardRun,
  type Command,
  type CommandPorts,
  type ReplyCheck,
} from './rules/commands.js';
import { claimCardRuns, type CardStart, type CommitResult } from './commit.js';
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
import { settleWatchCardInLedger, type WatchOptions } from './watches.js';
import { settleWatchCheck, type WatchContext } from './rules/watches.js';
import { dueQuotaReads, recordQuotaRead, type BotExecutionTemplate } from './providers.js';
import { awaitsOffer } from './host-sync.js';
import { turnOf } from './host-intents.js';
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
  readonly deliverPort: (state: CollaborationState, taskId: string) => Pick<CommandPorts, 'deliver' | 'promote'>;
  readonly watch?: WatchOptions;
  readonly watchContext: () => WatchContext | undefined;
  readonly offer: () => CheckedOffer;
  readonly timers: DelegationTimers;
  readonly rootBudget: () => RootBudgetPolicy;
  readonly connectorStartTimeoutMs: number;
  readonly deliveryTimeoutMs: number;
  readonly runs: Map<string, AbortController>;
  readonly unread: Set<string>;
  readonly intentFailures: Map<string, IntentOutcomeError>;
  readonly setApprovals: (next: Map<string, NonNullable<ThreadRuntimeFacts['toolApproval']>>) => void;
  readonly deliverCancels: () => Promise<void>;
  readonly deliverTurnCancels: () => Promise<void>;
  readonly syncWithHistory: () => Promise<boolean>;
  readonly pinThreadSessions: () => void;
  readonly reportIntentFailures: () => IntentOutcomeError | undefined;
  readonly mayFreeze: (s: LedgerState, state: CollaborationState, turn: Turn) => boolean;
  readonly process: () => Promise<void>;
}

export async function receiveInboundMessage(
  ctx: HostFlushContext,
  message: InboundMessage,
): Promise<{ kind: InboundClass; id?: string }> {
  if (ctx.isClosed()) throw new Error('Bot Host is closed');
  const kind = classifyInbound(message, ctx.owner.id, ctx.options.channel?.self), { channel, conversation, platformMessageId, sender } = message;
  if (kind === 'echo') {
    // A send can be waiting for this echo. Do not queue it behind that send.
    ctx.write(s => {
      const state = stateOf(s.application), matches = echoCandidates(state, message);
      if (matches.length !== 1 || !acceptDeliveryEcho(matches[0]!, platformMessageId)) state.audit.push(`Delivery unmatched_echo: ${channel} ${platformMessageId}`.slice(0, 1024));
      cleanReplyTokens(s, state, ctx.now());
    });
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
  await ctx.exclusive(async () => ctx.write(s => {
    const state = stateOf(s.application);
    if (filtered) rememberFilteredInbound(state, message, filtered);
    state.audit.push(`Inbound ${kind}: ${channel} ${conversation.kind}:${conversation.id} ${platformMessageId}${who}`.slice(0, 1024));
  }));
  return { kind };
}

export async function refreshToolApprovals(ctx: HostFlushContext): Promise<void> {
  if (!ctx.server.tasks.get) return;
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

export async function refreshAccountQuota(ctx: HostFlushContext): Promise<void> {
  const runtime = ctx.options.runtime;
  if (!runtime?.accountUsage) return;
  const now = ctx.now(), state = ctx.snapshot();
  const requests = [...dueQuotaReads(state, ctx.models(), runtime, now)].filter(([, target]) => deviceRefusal(state, target.deviceId) === undefined);
  const readings = await Promise.all(requests.map(async ([id, { deviceId, runtimeId, account }]) => ({
    id, usage: await runtime.accountUsage!(deviceId, runtimeId, account).catch(() => undefined),
  })));
  if (readings.length) ctx.write(s => {
    const state = stateOf(s.application);
    for (const { id, usage } of readings) recordQuotaRead(state, id, usage, now);
  });
}

/** Example reconcile loop (§3.10). K4 arms no scan after a settled intent, so the Host checks replies itself. */
export async function flushDelegationReplies(ctx: HostFlushContext): Promise<void> {
  for (const d of Object.values(ctx.snapshot().delegations)) {
    if (!replyCheckDue(d, ctx.now())) continue;
    // A compacted chain intent has no readback evidence. It takes the failed readback path and cannot stop the pass.
    const intent = intentFor(ctx.ledger.snapshot(), d.chainTurnIds.at(-1)!);
    let check: ReplyCheck = { failed: true };
    if (intent) try {
      if (!ctx.server.tasks.agentMessage) throw new Error('Agent message readback API required');
      check = {
        taskId: intent.taskId,
        failed: false,
        readback: await ctx.server.tasks.agentMessage(intent.taskId, intent.execution.deviceId, intent.execution.payload.agentRef),
      };
    } catch { check = { taskId: intent.taskId, failed: true }; }
    ctx.write(s => {
      const state = stateOf(s.application);
      checkReply(state, state.delegations[d.id]!, check, ctx.now(), (key: string, value: Json) => project(s, key, value), ctx.timers.uncertainAfterMs, ctx.rootBudget());
    });
  }
}

export function reapCardRuns(runs: Map<string, AbortController>, snapshot: () => CollaborationState): void {
  const cards = snapshot().cards;
  for (const [id, controller] of runs) {
    const card = cards[id];
    if (card && cardRunning(card)) continue;
    runs.delete(id);
    if (!card || card.runEnd) controller.abort(new Error(CONNECTOR_OUTCOME_UNKNOWN));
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
        const row = stateOf(s.application).cards[card.id];
        if (!row || !cardRunning(row)) return;
        if ('end' in failure) endCardRun(row, failure.end); else settleCardCall(row, { error: failure.error });
      });
      // The start timeout commits before the abort, so a settle that the abort triggers finds the run ended and is refused.
      if ('end' in failure) controller.abort(new Error(CONNECTOR_OUTCOME_UNKNOWN));
      await ctx.process();
    });
  }).catch(() => {});
}

export function flushHostCards(ctx: HostFlushContext): void {
  reapCardRuns(ctx.runs, ctx.snapshot);
  const starts = claimCardRuns(ctx.ledger, ctx.offer(), ctx.now(), id => ctx.runs.has(id));
  for (const card of starts) startHostCard(ctx, card);
}

export async function settleHostCard(ctx: HostFlushContext, cardId: string, outcome: CardSettle): Promise<CardSettleResult> {
  const result = ctx.write(s => {
    const card = stateOf(s.application).cards[cardId], now = ctx.now(), settled = settleCardRun(card, outcome, now);
    // ADR-059 D9: a watch card's success writes its watch row in the settle transaction.
    if (settled.outcome === 'settled') settleWatchCardInLedger(s, card!, now);
    return settled;
  });
  await ctx.process();
  return result;
}

/**
 * ADR-059 D9: each `watch_create` and `watch_update` proposal runs its dry run on the Worker outside any transaction, then
 * one transaction makes its card or records `watch_dry_run_failed:<code>` in the proposing thread.
 */
export async function flushHostWatchChecks(ctx: HostFlushContext): Promise<boolean> {
  const options = ctx.watch;
  if (!options) return false;
  let autoConfirmed = false;
  for (const check of Object.values(ctx.snapshot().watches?.checks ?? {})) {
    let result: Parameters<typeof settleWatchCheck>[2];
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      result = await Promise.race([
        Promise.resolve().then(() => options.dryRun(check.config, controller.signal)),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('watch_dry_run_timeout')); }, options.dryRunTimeoutMs!); }),
      ]);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      result = {
        ok: false,
        code: typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code
          : error instanceof Error && error.message === 'watch_dry_run_timeout' ? 'watch_dry_run_timeout' : 'watch_unreachable',
      };
    } finally { clearTimeout(timer); }
    ctx.write(s => {
      const state = stateOf(s.application);
      const card = settleWatchCheck(state, check.id, result, ctx.watchContext(), ctx.now(), (key, value) => project(s, key, value),
        ctx.options.matchStandingRule);
      if (card?.state === 'confirmed') autoConfirmed = true;
      if (card && card.state === 'pending') ctx.deliverPort(state, check.taskId).deliver?.(state.turns[card.turnId]!, `card:${card.id}`, card.action.summary, false);
    });
  }
  return autoConfirmed;
}

export async function flushHostDeliveries(ctx: HostFlushContext): Promise<void> {
  const port = ctx.options.channel?.port;
  if (!port) return;
  const deliveries = ctx.snapshot().channel?.deliveries ?? {}, superseded = supersededDeliveryIds(deliveries);
  if (port.readback) for (const old of Object.values(deliveries).filter(row => row.state === 'unknown' && !superseded.has(row.id))) {
    try {
      const result = await port.readback(old.id);
      ctx.write(s => {
        const current = stateOf(s.application).channel?.deliveries ?? {}, row = current[old.id];
        if (row && !supersededDeliveryIds(current).has(row.id)) readbackDelivery(row, old.attempts, result, ctx.now());
      });
    } catch { continue; } // Missing readback evidence leaves this row unknown.
  }
  for (const old of Object.values(ctx.snapshot().channel?.deliveries ?? {})) {
    const claim = ctx.write(s => {
      const state = stateOf(s.application), row = state.channel!.deliveries[old.id]!;
      if (row.state !== 'pending' || (row.nextAttemptAt ?? 0) > ctx.now()) return;
      const route = deliveryRoute(state, row, ctx.now());
      if (!route) { refuseRoute(state, row); return; }
      if (startDelivery(row, ctx.now())) return { row, route };
    });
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
  ctx.write(s => cleanReplyTokens(s, stateOf(s.application), ctx.now()));
}

export async function refreshDelegationDevices(ctx: HostFlushContext): Promise<void> {
  if (!ctx.server.machines) return;
  if (!Object.values(ctx.snapshot().delegations).some(d => !d.verdict && !d.cancel && (d.status === 'queued' || d.status === 'waiting_device'))) return;
  // A discovery failure must not block execution or invent an offline fact.
  let devices: Awaited<ReturnType<ByokServer['machines']['list']>>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    devices = await Promise.race([
      ctx.server.machines.list(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Device discovery timed out')), 1000); }),
    ]);
  } catch { return; } finally { clearTimeout(timer); }
  ctx.write(s => observeDevices(s, stateOf(s.application), new Map(devices.map(d => [d.deviceId, d.connected])),
    (key, value) => project(s, key, value)));
}

/**
 * A failed K4 drain does not stop the rest of the pass, so deliveries and reply checks still move their due times.
 * The pass does not repeat after it, and it rethrows the first drain error for the caller and the SDK hook.
 */
export async function runHostPass(ctx: HostFlushContext): Promise<void> {
  // An exported domain runs nothing: no sync, send, expiry or K4 drain changes what it holds (#975).
  if (ctx.snapshot().switchExport) return;
  ctx.unread.clear();
  await refreshAccountQuota(ctx);
  let failure: { error: unknown } | undefined;
  let more: boolean;
  do {
    // A failed delivery keeps `delivered = false`. The timer retries it.
    await ctx.deliverCancels().catch(() => {});
    await ctx.deliverTurnCancels().catch(() => {});
    const admitted = await ctx.syncWithHistory();
    ctx.pinThreadSessions();
    await flushHomes(ctx.server, ctx.ledger, ctx.now);
    ctx.intentFailures.clear();
    try { await ctx.core.drain(); } catch (error) { failure ??= { error }; }
    await refreshToolApprovals(ctx);
    const refused = ctx.reportIntentFailures();
    if (refused) failure ??= { error: refused };
    // A delegation cancel or idle auto-close cancel applied in this drain commits pending cancels.
    await ctx.deliverCancels().catch(() => {});
    await ctx.deliverTurnCancels().catch(() => {});
    let materialized = await ctx.syncWithHistory();
    await refreshDelegationDevices(ctx);
    flushHostCards(ctx);
    if (await flushHostWatchChecks(ctx)) flushHostCards(ctx);
    materialized = await ctx.syncWithHistory() || materialized;
    await flushDelegationReplies(ctx);
    materialized = await ctx.syncWithHistory() || materialized;
    ctx.pinThreadSessions();
    await flushHostDeliveries(ctx);
    const ledger = ctx.ledger.snapshot();
    // An immediate runtime terminal can create another turn on any pass.
    // Drain to a fixed point, so no application-only turn can lose its wake.
    const state = stateOf(ledger.application);
    more = admitted || materialized || Object.values(ledger.intents).some(intent => intent.phase === 'queued' && intent.cancelReason && !intent.conclusion)
      || Object.values(state.turns).some(turn => turn.status !== 'blocked' && awaitsOffer(ledger, state, turn) && ctx.mayFreeze(ledger, state, turn) && !ctx.unread.has(turn.id));
  } while (more && !failure);
  if (failure) throw failure.error;
}
