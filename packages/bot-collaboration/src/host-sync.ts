import type { HandoffPackBudgets } from '@byok-sdk/protocol';
import {
  canonical,
  hash,
  project,
  type ApplicationRows,
  type HostLedger,
  type Json,
  type LedgerState,
} from '@byok-sdk/server/execution-core';
import { inactive } from './rules/team.js';
import { turnForIntent } from './rules/turn.js';
import { intentFor, stateOf, type CollaborationState, type Thread, type Turn } from './model.js';
import {
  BOT_ACTIVE_THREADS_MAX,
  isMainThread,
  threadStatus,
  type ThreadOverviewMeta,
  type ThreadRuntimeFacts,
  type ThreadStatus,
} from './rules/threads.js';
import { autoCloseIdleThreads, recordThreadSession, settleThreadCleanups } from './rules/thread-actions.js';
import { consumeRootReports, defaultReportSummary, flushThreadReports, latestThreadReport, recordThreadTurnReport } from './rules/mailbox.js';
import { threadFacts } from './thread-status.js';
import { backgroundThread, contextTurns, type CheckedOffer, type ContextTurn } from './schema.js';
import { intentRows } from './intents.js';
import { rootBudgetExhausted, type RootBudgetPolicy } from './rules/budget.js';
import { collaborationDue, reportCardDecisions } from './rules/commands.js';
import { supersedeWaitingRoutine, syncTurnInLedger, terminalFailure } from './commit.js';
import { botRoutines } from './routines.js';
import { dreamReads, reconcileDreamRoutines, syncDreams, type DreamPolicy } from './dream.js';
import { syncHead, syncTail } from './adapter-steps.js';
import { capacityHold, executorTurn, threadHead } from './thread-scheduling.js';
import { botDeviceRefusal, deviceRefusal, homeSent } from './topology.js';
import type { CoalescePolicy } from './coalesce.js';
import type { Principal } from './channel.js';
import { queueNeedsYouNotice } from './delivery-routing.js';
import {
  accountOf,
  assignThreadProviders,
  availableProviders,
  boundThreadProvider,
  coordinatorAccounts,
  markQuotaFailure,
  providerExhaustion,
  quotaDue,
  resolveTurnExecution,
  selectThreadProviders,
  threadWithheld,
  type BotExecutionTemplate,
} from './providers.js';
import type { BotOptions, MessageServer } from './host.js';

/** Phase 1 of a history-mode sync: the injected rows of each Turn that can freeze its offer next, by Turn id. */
export interface InjectedHistory {
  turns: ReadonlyMap<string, { rows: ContextTurn[]; background?: ContextTurn[]; digest: string }>;
  dreams: ReadonlyMap<string, readonly ContextTurn[] | null>;
}

export interface HostSyncContext {
  readonly server: MessageServer;
  readonly ledger: HostLedger;
  readonly options: BotOptions;
  readonly now: () => number;
  readonly models: () => Record<string, BotExecutionTemplate>;
  readonly providersFor: (
    ledger: LedgerState,
    state: CollaborationState,
    botId: string,
    now?: number,
    limit?: number,
  ) => ReturnType<typeof availableProviders>;
  readonly owner: Principal;
  readonly offer: () => CheckedOffer;
  readonly coalesce?: CoalescePolicy;
  readonly dreaming: DreamPolicy | undefined;
  readonly historyTimeoutMs: number;
  readonly contextMaxBytes: number;
  readonly contextTurnLimit: number;
  readonly instructionMaxBytes: number;
  readonly handoff: HandoffPackBudgets;
  readonly deviceConcurrency: number;
  readonly rootBudget: () => RootBudgetPolicy;
  readonly approvals: () => Map<string, NonNullable<ThreadRuntimeFacts['toolApproval']>>;
  readonly unread: Set<string>;
  readonly pendingTurnCancels: Set<string>;
  readonly sessionPins: Map<string, string>;
}

/** A history read still open after `ms` counts as a failed read, so a stalled authority cannot hold the Host queue. */
function bounded<T>(read: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('History read timed out')), Math.max(0, ms)); });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

/** A Turn that has no offer yet and can freeze one: not concluded, failed or held, and its Bot is active with its profile applied. */
export function awaitsOffer(ledger: LedgerState, state: CollaborationState, turn: Turn): boolean {
  const bot = state.team.bots[turn.botId];
  return !turn.conclusion && !turn.held && !intentFor(ledger, turn.id) && turn.status !== 'failed' && !!bot && !inactive(bot) && bot.readyRevision === bot.revision;
}

/** Picks the immutable mailbox report summary text for a concluded executor Turn (ADR-057 D6). */
function executorReportSummary(s: LedgerState, state: CollaborationState, turn: Turn, status: ThreadStatus): string {
  const intent = intentFor(s, turn.id);
  const envelope = intent ? s.executions[intent.taskId]?.terminal?.envelope : undefined;
  if (envelope?.type === 'task.complete') {
    const finalMessage = 'finalMessage' in envelope.payload && typeof envelope.payload.finalMessage === 'string' ? envelope.payload.finalMessage : undefined;
    const summary = 'summary' in envelope.payload && typeof envelope.payload.summary === 'string' ? envelope.payload.summary : undefined;
    const text = finalMessage ?? summary;
    if (text && text.trim()) return text;
  } else if (envelope?.type === 'task.fail' && 'reason' in envelope.payload && typeof envelope.payload.reason === 'string' && envelope.payload.reason.trim()) {
    return envelope.payload.reason;
  }
  if (status.reason?.kind === 'question') {
    const q = state.questions[status.reason.questionId];
    if (q?.value.question.trim()) return q.value.question;
  }
  if (status.reason?.kind === 'card') {
    const c = state.cards[status.reason.cardId];
    if (c?.action.summary.trim()) return c.action.summary;
  }
  return defaultReportSummary(status);
}

export function schedulerFactsForThread(ctx: HostSyncContext, s: LedgerState, thread: Thread): ThreadRuntimeFacts {
  const state = stateOf(s.application), turn = threadHead(s, state, thread.id);
  const deviceId = state.team.bots[thread.botId]?.execution.deviceId;
  const exhausted = deviceId && thread.provider
    ? providerExhaustion(state, ctx.options.runtime, ctx.models(), thread.botId, deviceId, thread.provider, ctx.now()) : undefined;
  const providerExhausted = exhausted ? {
    turnId: exhausted.turnId,
    provider: exhausted.provider,
    resetsAt: new Date(exhausted.until).toISOString(),
    scope: exhausted.scope,
  } : null;
  const scope = turn && deviceId && !intentFor(s, turn.id) ? capacityHold(s, state, turn, deviceId, ctx.deviceConcurrency) : undefined;
  const toolApproval = turn && ctx.approvals().get(turn.id);
  return {
    providerExhausted,
    ...(toolApproval ? { toolApproval } : {}),
    ...(scope && turn ? { concurrencyFull: { turnId: turn.id, scope } } : {}),
  };
}

/** A thread's next offer is frozen only when it can start. This keeps slot waits outside K4's offer deadline. */
export function mayFreezeTurn(ctx: HostSyncContext, s: LedgerState, state: CollaborationState, turn: Turn): boolean {
  if (!executorTurn(turn)) return true;
  if (threadHead(s, state, turn.threadId!)?.id !== turn.id) return false;
  if (state.team.homeOperations.some(op => op.botId === turn.botId && op.status === 'pending')) return false;
  const deviceId = state.team.bots[turn.botId]?.execution.deviceId;
  const key = turn.threadId && state.threads[turn.threadId]?.provider;
  if (deviceId && key && providerExhaustion(state, ctx.options.runtime, ctx.models(), turn.botId, deviceId, key, ctx.now())) return false;
  return deviceId === undefined || capacityHold(s, state, turn, deviceId, ctx.deviceConcurrency) === undefined;
}

export function observeThreadTerminalInHost(
  ctx: HostSyncContext,
  s: LedgerState,
  state: CollaborationState,
  turn: Turn,
  now: number,
): void {
  if (turn.conclusion !== undefined || !turn.provider) return;
  const intent = intentFor(s, turn.id);
  if (!intent?.conclusion) return;
  const terminal = s.executions[intent.taskId]?.terminal?.envelope;
  if (terminal?.type === 'task.decline' && terminal.payload.code === 'agent_home_reader_busy') {
    state.audit.push(`Host reader capacity exceeded: ${turn.id}`);
  }
  const failure = terminalFailure(s, turn.id);
  if (intent.conclusion === 'failed' && failure?.class === 'quota') {
    markQuotaFailure(state, ctx.models(), { id: turn.id, botId: turn.botId, provider: turn.provider },
      intent.execution.deviceId, accountOf(intent.execution), failure, now, ctx.options.runtime);
  }
  if (!executorTurn(turn)) return;
  const thread = state.threads[turn.threadId!];
  if (!thread || terminal?.type !== 'task.complete' || terminal.payload.sealed !== undefined) return;
  const { executor, sessionRef } = terminal.payload;
  const account = accountOf(intent.execution);
  if (sessionRef) recordThreadSession(state, turn, {
    provider: turn.provider,
    runtimeId: executor.id,
    ...(account === null ? {} : { account }),
    profileRevision: intent.execution.payload.agentRef.profileRevision,
    sessionRef,
  });
}

export function pinBotThreadSessions(ctx: HostSyncContext, ledger?: LedgerState): void {
  const runtime = ctx.options.runtime;
  if (!runtime?.pinReaderSessions) return;
  const current = ledger ?? ctx.ledger.snapshot(), state = stateOf(current.application);
  const routines = botRoutines(Object.values(current.routines));
  for (const bot of Object.values(state.team.bots)) {
    const threads = Object.values(state.threads).filter(thread => thread.botId === bot.id && thread.origin !== 'main');
    const sessions = threads.flatMap(thread => {
      if (!thread.session || thread.state !== 'open' || thread.review?.kind === 'park') return [];
      const facts = threadFacts(current, thread.id, ctx.owner.id, routines, schedulerFactsForThread(ctx, current, thread));
      const status = threadStatus(thread, facts).status;
      const open = status === 'working' || status === 'needs_you' || status === 'waiting';
      const recent = facts.turns.reduce((last, turn) => Math.max(last, turn.endedAt ?? 0), thread.createdAt);
      return [{ ref: thread.session.sessionRef, open, recent }];
    });
    // A closed thread keeps its previous pin until its last running Turn settles.
    for (const cleanup of Object.values(state.threadCleanups ?? {})) {
      if (cleanup.botId === bot.id && cleanup.status === 'waiting_turn' && cleanup.session) {
        sessions.push({ ref: cleanup.session.sessionRef, open: true, recent: cleanup.closedAt });
      }
    }
    sessions.sort((a, b) => Number(b.open) - Number(a.open) || b.recent - a.recent);
    const refs = [...new Set(sessions.map(session => session.ref))].slice(0, BOT_ACTIVE_THREADS_MAX);
    const agent = bot.execution.payload.agentRef;
    const digest = hash([agent, threads.map(thread => [thread.id, thread.state, thread.session?.sessionRef ?? null]), refs]);
    if (ctx.sessionPins.get(bot.id) === digest) continue;
    runtime.pinReaderSessions(bot.execution.deviceId, agent, refs);
    ctx.sessionPins.set(bot.id, digest);
  }
}

export async function readExternalHistory(ctx: HostSyncContext, ledger?: LedgerState): Promise<InjectedHistory | undefined> {
  const read = ctx.options.history;
  if (!read) return undefined;
  const current = ledger ?? ctx.ledger.snapshot(), state = stateOf(current.application);
  const injected = {
    turns: new Map<string, { rows: ContextTurn[]; background?: ContextTurn[]; digest: string }>(),
    dreams: new Map<string, readonly ContextTurn[] | null>(),
  };
  for (const turn of Object.values(state.turns)) {
    if (!awaitsOffer(current, state, turn) || !mayFreezeTurn(ctx, current, state, turn) || ctx.unread.has(turn.id)) continue;
    if (rootBudgetExhausted(state, turn.root, ctx.rootBudget(), ctx.now())) continue;
    try {
      // ADR-057 D4: the read names the Turn's thread, and a row of another thread refuses the whole history. A `bot`
      // thread's first Turn also reads its parent thread as background, from the same authority.
      const threadId = turn.threadId, parent = backgroundThread(state, turn);
      const rows = contextTurns(await bounded(read({ botId: turn.botId, threadId, turnId: turn.id }), ctx.historyTimeoutMs), threadId);
      const background = parent === undefined ? undefined
        : contextTurns(await bounded(read({ botId: turn.botId, threadId: parent, turnId: turn.id }), ctx.historyTimeoutMs), parent);
      injected.turns.set(turn.id, background ? { rows, background, digest: hash(canonical({ rows, background })) } : { rows, digest: hash(canonical(rows)) });
    } catch { ctx.unread.add(turn.id); }
  }
  for (const { key, botId, turnId } of dreamReads(state)) {
    // A dream reads every thread of its Bot (D4): one memory per Bot.
    injected.dreams.set(key, await bounded(read({ botId, threadId: null, turnId }), ctx.historyTimeoutMs).then(rows => contextTurns(rows, null)).catch(() => null));
  }
  return injected;
}

export function syncCollaborationLedger(
  ctx: HostSyncContext,
  s: LedgerState,
  rows: ApplicationRows,
  injected?: InjectedHistory,
): boolean {
  const state = stateOf(s.application);
  // A Host intent record lives as long as K4 keeps the intent, so a replay stays exact until K4 compacts it.
  // Its accepted message records (#1356) go with it.
  for (const key of Object.keys(state.hostIntents ?? {})) {
    if (s.intents[hash(key)]) continue;
    delete state.hostIntents![key];
    for (const [taskId, reply] of Object.entries(state.replies)) if (reply.turnId === key) delete state.replies[taskId];
  }
  const now = ctx.now();
  const emit = (key: string, value: Json) => project(s, key, value);
  const expiredQuestions = syncHead(state, ctx.coalesce, now, emit);
  reconcileDreamRoutines(s, ctx.dreaming, ctx.models(), now);
  const routines = botRoutines(Object.values(s.routines));
  const hasIntent = (turnId: string) => !!intentFor(s, turnId);
  const canDispatch = (botId: string, root: string) => {
    const bot = state.team.bots[botId];
    return !!bot && !inactive(bot) && botDeviceRefusal(state, botId) === undefined
      && !rootBudgetExhausted(state, root, ctx.rootBudget(), now);
  };
  // ADR-057 D6: same-root owner input Turns on `main` consume their own root's pending reports; due per-root reports flush.
  for (const turn of Object.values(state.turns)) {
    if (!turn.conclusion && !hasIntent(turn.id) && turn.source === 'user' && isMainThread(state, turn.botId, turn.threadId)) {
      consumeRootReports(state, turn, hasIntent, now);
    }
  }
  const flushedBefore = flushThreadReports(state, hasIntent, now, canDispatch);
  const openBefore = new Set(Object.values(state.turns).filter(turn => !turn.conclusion).map(turn => turn.id));
  const blockedBefore = new Set(Object.values(state.turns).filter(turn => turn.status === 'blocked').map(turn => turn.id));
  const limits = { turnLimit: ctx.contextTurnLimit, contextMaxBytes: ctx.contextMaxBytes, instructionMaxBytes: ctx.instructionMaxBytes, handoff: ctx.handoff };
  const terminalSync = Object.values(state.turns).some(turn => !turn.conclusion && !!intentFor(s, turn.id)?.conclusion);
  if (terminalSync) for (const turn of Object.values(state.turns)) observeThreadTerminalInHost(ctx, s, state, turn, now);
  const models = ctx.models(), modelKeys = Object.keys(models), runtime = ctx.options.runtime;
  const bound = (deviceId: string) => deviceRefusal(state, deviceId) === undefined;
  const boundProvider = (botId: string, key: string) => boundThreadProvider(state, botId, key, models, runtime, now, bound);
  assignThreadProviders(state, botId => selectThreadProviders(state, botId, models, runtime, now, bound));
  const statusOfThread = (thread: Thread): ThreadStatus =>
    threadStatus(thread, threadFacts(s, thread.id, ctx.owner.id, routines, schedulerFactsForThread(ctx, s, thread)));
  const overviewMeta = (botId: string): Record<string, ThreadOverviewMeta> => {
    const meta: Record<string, ThreadOverviewMeta> = {};
    for (const thread of Object.values(state.threads)) {
      if (thread.botId !== botId || thread.state !== 'open' || thread.origin === 'main') continue;
      const status = statusOfThread(thread);
      const latestReport = latestThreadReport(state, thread.id);
      meta[thread.id] = {
        status: status.status,
        ...(status.reason === undefined ? {} : { reason: status.reason }),
        ...(latestReport === undefined ? {} : { latestReportSummary: latestReport.summary }),
      };
    }
    return meta;
  };
  const extraContextCache = new Map<string, Readonly<Record<string, Json>> | undefined>();
  const extraContext = ctx.options.contextSections
    ? (botId: string) => {
      if (extraContextCache.has(botId)) return extraContextCache.get(botId);
      const value = ctx.options.contextSections!(botId);
      extraContextCache.set(botId, value);
      return value;
    }
    : undefined;
  const extraInstructionCache = new Map<string, string | undefined>();
  const extraInstruction = ctx.options.extraInstruction
    ? (botId: string) => {
      if (extraInstructionCache.has(botId)) return extraInstructionCache.get(botId);
      const value = ctx.options.extraInstruction!(botId);
      extraInstructionCache.set(botId, value);
      return value;
    }
    : undefined;
  let materialized = false;
  for (const turn of Object.values(state.turns)) {
    if (supersedeWaitingRoutine(s, turn, now)) { materialized = true; continue; }
    const prior = intentFor(s, turn.id);
    if (!prior && !turn.conclusion && !mayFreezeTurn(ctx, s, state, turn)) continue;
    const main = isMainThread(state, turn.botId, turn.threadId);
    const providers = main ? ctx.providersFor(s, state, turn.botId, now) : [];
    materialized = syncTurnInLedger(ctx.ledger, s, rows, turn, {
      now,
      models: modelKeys,
      providers: providers.map(provider => provider.key),
      ...(main ? { threadOverviewMeta: overviewMeta(turn.botId), providerSummaries: providers.map(provider => provider.summary) } : {}),
      limits,
      historyMode: !!ctx.options.history,
      history: injected?.turns.get(turn.id),
      routines,
      offer: ctx.offer(),
      draftChoices: ctx.options.draftChoices,
      ...(ctx.options.confirmableForBot ? { confirmableForBot: ctx.options.confirmableForBot } : {}),
      ...(extraContext ? { extraContext } : {}),
      ...(extraInstruction ? { extraInstruction } : {}),
      anotherAccount: failed => main ? coordinatorAccounts(state, failed.botId, models, runtime, now).length > 0
        : failed.provider !== undefined && boundProvider(failed.botId, failed.provider) !== undefined,
      rootBudget: ctx.rootBudget(),
    }, candidate => resolveTurnExecution(state, candidate, models, runtime, boundProvider, now,
      (botId, key) => threadWithheld(state, botId, key, models, runtime, bound))) || materialized;
  }
  // After the Turns of this pass, so a dream queues behind them.
  const dreamed = syncDreams(s, {
    tenant: ctx.ledger.tenant,
    policy: ctx.dreaming,
    models: ctx.models(),
    instructionMaxBytes: ctx.instructionMaxBytes,
    now,
    refused: botId => botDeviceRefusal(state, botId) !== undefined,
    history: injected?.dreams,
    historyMode: !!ctx.options.history,
  });
  reportCardDecisions(state, emit);
  // ADR-057 D6 & D10 R9: record immutable executor reports for newly concluded executor Turns, and emit IM needs_you notices.
  for (const turn of Object.values(state.turns)) {
    if (turn.threadId === undefined || isMainThread(state, turn.botId, turn.threadId)) continue;
    const thread = state.threads[turn.threadId];
    if (!thread) continue;
    if (openBefore.has(turn.id) && turn.conclusion !== undefined) {
      const status = statusOfThread(thread);
      recordThreadTurnReport(state, turn, status, executorReportSummary(s, state, turn, status), now, hasIntent);
      if (ctx.options.channel && status.status === 'needs_you' && status.reason
        && (status.reason.kind === 'failed' || status.reason.kind === 'provider_exhausted')) {
        queueNeedsYouNotice(s, state, turn, intentFor(s, turn.id)?.taskId ?? turn.id, status.reason.kind, now, ctx.options.channel.threadLink);
      }
    } else if (!blockedBefore.has(turn.id) && turn.status === 'blocked' && !turn.conclusion) {
      if (ctx.options.channel) {
        queueNeedsYouNotice(s, state, turn, intentFor(s, turn.id)?.taskId ?? turn.id, 'blocked', now, ctx.options.channel.threadLink);
      }
    }
  }
  const flushedAfter = flushThreadReports(state, hasIntent, now, canDispatch);
  settleThreadCleanups(state, now, emit);
  const autoClosed = autoCloseIdleThreads(state, {
    intent: id => intentRows(s).intent(id),
    submitted: turnId => { const intent = intentFor(s, turnId); return !!intent && !(intent.phase === 'queued' && intent.attempts === 0); },
  }, now, emit, statusOfThread);
  for (const turnId of autoClosed.cancel) ctx.pendingTurnCancels.add(turnId);
  syncTail(state, s, now, emit);
  return expiredQuestions || terminalSync || materialized || dreamed || flushedBefore.length > 0 || flushedAfter.length > 0 || autoClosed.cancel.length > 0;
}

export function computeNextTimerDelayMs(ctx: HostSyncContext, ledger?: LedgerState): number | undefined {
  // Durable state is authority. The timer only retries outbox work, expires cards and seals input batches at their window end.
  const current = ledger ?? ctx.ledger.snapshot(), state = stateOf(current.application);
  const routines = botRoutines(Object.values(current.routines));
  const statusOfThread = (thread: Thread) => threadStatus(thread, threadFacts(current, thread.id, ctx.owner.id, routines, schedulerFactsForThread(ctx, current, thread)));
  const canDispatch = (botId: string, root: string) =>
    !inactive(state.team.bots[botId]) && botDeviceRefusal(state, botId) === undefined
    && !rootBudgetExhausted(state, root, ctx.rootBudget(), ctx.now());
  // K4 retries a failed wake call from its own timer.
  const due = [
    ...(ctx.options.channel ? Object.values(state.channel?.deliveries ?? {}).filter(row => row.state === 'pending').map(row => row.nextAttemptAt ?? ctx.now()) : []),
    ...Object.values(state.channel?.inbounds ?? {}).filter(row => row.reply?.token).map(row => row.reply!.expiresAt),
    ...collaborationDue(state, statusOfThread, canDispatch),
    ...quotaDue(state, ctx.now()),
    ...(ctx.server.tasks.get && Object.values(current.intents).some(intent =>
      intent.phase === 'inflight' && intent.execution.payload.homeAccess === 'memory-reader' && turnForIntent(state.turns, intent.key) !== undefined) ? [ctx.now() + 1000] : []),
    // #957: a refused device waits only for the readback of a sent write; it never gets a new one.
    ...state.team.homeOperations.filter(op => op.status === 'pending' && (homeSent(op) || !deviceRefusal(state, op.request.deviceId)))
      .map(op => Math.max(ctx.now() + 1000, op.retryAt ?? 0)),
    ...ctx.unread.size ? [ctx.now() + 1000] : [],
  ];
  if (!due.length) return undefined;
  return Math.max(1, Math.min(60_000, Math.min(...due) - ctx.now()));
}
