import { hash } from '@byok-sdk/server/execution-core/canonical';
import type { Authority } from './coalesce.js';
import { frame } from './frame.js';
import { botStoppedSince } from './team.js';
import { isMainThread, lowerAuthority, mainThreadId, type Thread, type ThreadMemoryWarning, type ThreadStatus, type ThreadStatusReason,
  type ThreadStatusValue, type ThreadsState } from './threads.js';
import { addTurn, stampTurnEnded, THREAD_QUEUE_LIMIT, threadQueueLoad, type Turn, type TurnsState } from './turn.js';

/**
 * Per-root executor-to-`main` mailbox as pure rules (ADR-057 D1, D6).
 *
 * When an executor thread Turn ends with status `ready_for_review` or `needs_you` (including failure and
 * `provider_exhausted`), or carries a `memory_warning` side fact, an immutable report snapshot is appended to `main`'s
 * inbox carrying its source `root` and `authority`.
 *
 * Debouncing and coalescing are strictly per `(botId, root)`:
 * - Within 3 s, reports of the same `(botId, root)` merge into at most one undispatched `thread_report` Turn on `main`,
 *   which runs under that `root` with the lowest `authority`.
 * - Reports of different roots never merge: each gets its own `thread_report` Turn charged to its own root.
 * - An owner input Turn on `main` consumes pending reports of its own root only; pending reports of other roots stay
 *   unconsumed (visible read-only in `main`'s `threads` overview) and still get their own `thread_report` Turns.
 * - `status_note` alone never enqueues a report.
 */
export const THREAD_REPORT_DEBOUNCE_MS = 3_000;
export const THREAD_REPORT_SUMMARY_MAX_LENGTH = 300;

/**
 * Immutable report pointer placed in `main`'s inbox (Correction #19 & Settled #15).
 * Stores `turnId` and structural status facts only — summary is rendered on read instead of
 * duplicating turn/reply content in storage!
 */
export interface ThreadReport {
  readonly id: string;
  readonly botId: string;
  readonly threadId: string;
  readonly status: ThreadStatusValue;
  readonly reason?: ThreadStatusReason;
  readonly turnId: string;
  /** Source root inherited from `turnId` (ADR-057 D1, D6). */
  readonly root: string;
  /** Source authority inherited from `turnId` (`outside` < `bot` < `owner`). */
  readonly authority: Authority;
  readonly createdAt: number;
  /** Bot stop generation active when this report's source turn ran (GK4B3-005; absent before first stop). */
  readonly botEpoch?: number;
  readonly memoryWarning?: ThreadMemoryWarning;
  /** `main` Turn id (`thread_report` or same-root owner `user` Turn) that consumed this report. */
  consumedBy?: string;
  /** Retired without dispatch when the Bot stopped after this report was created (`GK4B3-005`). */
  suppressed?: 'bot_stopped';
}

export interface MailboxState {
  /** Immutable reports keyed by `id = hash(['thread-report', turnId])`, in insertion order. */
  reports: Record<string, ThreadReport>;
}

export interface MailboxTurnState extends TurnsState {
  mailbox?: MailboxState;
  sequence: number;
}

/** Trims and bounds a report summary snapshot to at most 300 code points. */
export function reportSummarySnapshot(text: string): string {
  return [...text.trim()].slice(0, THREAD_REPORT_SUMMARY_MAX_LENGTH).join('');
}

/** Default report summary when no closing reply text exists (e.g. failure, quota, memory warning). */
export function defaultReportSummary(status: ThreadStatus): string {
  if (status.reason) {
    switch (status.reason.kind) {
      case 'failed':
        return status.reason.reason ?? status.reason.failureClass ?? `Turn ${status.reason.conclusion}`;
      case 'provider_exhausted':
        return status.reason.provider ? `Provider ${status.reason.provider} exhausted` : 'Provider exhausted';
      case 'blocked':
        return status.reason.reason;
      case 'question':
        return `Needs answer (${status.reason.questionId})`;
      case 'card':
        return `Needs confirmation (${status.reason.cardId})`;
      case 'reply':
        return 'Completed and ready for review';
      default:
        break;
    }
  }
  if (status.memoryWarning) {
    return `Reader memory warning: ${status.memoryWarning.paths.join(', ')}`;
  }
  return status.status;
}

/** Whether an executor thread Turn ending with `status` enqueues a mailbox report for `main` (ADR-057 D6). */
export function shouldReportThreadTurn(thread: Pick<Thread, 'origin'>, status: ThreadStatus): boolean {
  if (thread.origin === 'main') return false;
  return status.status === 'ready_for_review' || status.status === 'needs_you' || status.memoryWarning !== undefined;
}

/** Renders a concise summary on read for `report` from its live turn/terminal/question/card/status (Correction #19: no duplicated stored summary!). */
export function renderThreadReportSummary(
  state: Pick<ThreadsState, 'threads'> & {
    readonly turns?: Readonly<Record<string, { readonly botId?: string; readonly outcome?: Turn['outcome'] }>>;
    readonly questions?: Readonly<Record<string, { readonly value: { readonly question: string } }>>;
    readonly cards?: Readonly<Record<string, { readonly action: { readonly summary: string } }>>;
  },
  report: ThreadReport,
  resolveTurnText?: (turnId: string) => string | undefined,
): string {
  const turn = state.turns?.[report.turnId];
  const outcome = turn?.outcome && typeof turn.outcome === 'object' && !Array.isArray(turn.outcome)
    ? (turn.outcome as { status_note?: unknown })
    : undefined;
  const note = typeof outcome?.status_note === 'string' && outcome.status_note.trim() ? outcome.status_note : undefined;
  const terminalRaw = !note ? resolveTurnText?.(report.turnId) : undefined;
  const terminalText = typeof terminalRaw === 'string' && terminalRaw.trim() ? terminalRaw : undefined;
  const questionText = report.reason?.kind === 'question'
    ? state.questions?.[report.reason.questionId]?.value.question.trim() || undefined
    : undefined;
  const cardText = report.reason?.kind === 'card'
    ? state.cards?.[report.reason.cardId]?.action.summary.trim() || undefined
    : undefined;
  const raw = note ?? terminalText ?? questionText ?? cardText ?? defaultReportSummary({
    threadId: report.threadId,
    status: report.status,
    ...(report.reason === undefined ? {} : { reason: report.reason }),
    ...(report.memoryWarning === undefined ? {} : { memoryWarning: report.memoryWarning }),
  });
  return reportSummarySnapshot(raw);
}

/** Length-framed Request text for a `thread_report` Turn carrying one or more reports of the same root. */
export function threadReportRequest(
  state: Pick<ThreadsState, 'threads'> & { readonly turns?: Readonly<Record<string, Turn>> },
  reports: readonly ThreadReport[],
  resolveTurnText?: (turnId: string) => string | undefined,
): string {
  return reports.map((report, index) => {
    const title = state.threads[report.threadId]?.title ?? report.threadId;
    return frame(`thread report ${index + 1}`, {
      threadId: report.threadId,
      title,
      status: report.status,
      ...(report.reason === undefined ? {} : { reason: report.reason.kind }),
      turnId: report.turnId,
      ...(report.memoryWarning === undefined ? {} : { memoryWarning: [...report.memoryWarning.paths] }),
    }, renderThreadReportSummary(state, report, resolveTurnText));
  }).join('\n');
}

function reportBotOf(
  state: { readonly team?: { readonly bots?: Readonly<Record<string, object>> } },
  botId: string,
): { readonly stoppedAt?: number; readonly stopEpoch?: number } | undefined {
  return state.team?.bots?.[botId] as { readonly stoppedAt?: number; readonly stopEpoch?: number } | undefined;
}

function reportStoppedSince(
  state: { readonly team?: { readonly bots?: Readonly<Record<string, object>> } },
  report: Pick<ThreadReport, 'botId' | 'createdAt' | 'botEpoch'>,
): boolean {
  return botStoppedSince(reportBotOf(state, report.botId), report.createdAt, report.botEpoch);
}

function findUndispatchedReportTurn(
  state: Pick<TurnsState, 'turns' | 'team'>,
  botId: string,
  root: string,
  hasIntent: (turnId: string) => boolean,
): Turn | undefined {
  const mainId = mainThreadId(botId);
  const bot = reportBotOf(state, botId);
  return Object.values(state.turns).find(
    turn => turn.botId === botId
      && turn.threadId === mainId
      && turn.source === 'thread_report'
      && turn.root === root
      && !turn.conclusion
      && !hasIntent(turn.id)
      && !botStoppedSince(bot, turn.createdAt, turn.botEpoch),
  );
}

function mergeReportsIntoTurn(
  state: MailboxTurnState,
  turn: Turn,
  added: readonly ThreadReport[],
  resolveTurnText?: (turnId: string) => string | undefined,
): void {
  for (const report of added) {
    report.consumedBy = turn.id;
    turn.authority = lowerAuthority(turn.authority ?? 'bot', report.authority);
  }
  const all = Object.values(state.mailbox?.reports ?? {}).filter(report => report.consumedBy === turn.id);
  turn.request = threadReportRequest(state, all, resolveTurnText);
}

/**
 * Enqueues an immutable report in `main`'s inbox when an executor thread Turn ends with `ready_for_review`,
 * `needs_you`, or a `memory_warning` side fact. Idempotent by `turn.id`. If an undispatched `thread_report` Turn
 * for the same `(botId, root)` already exists, merges immediately into it.
 */
export function recordThreadTurnReport(
  state: MailboxTurnState,
  turn: Turn,
  status: ThreadStatus,
  summary: string,
  now: number,
  hasIntent: (turnId: string) => boolean,
  resolveTurnText?: (turnId: string) => string | undefined,
): ThreadReport | undefined {
  if (turn.threadId === undefined || turn.conclusion === undefined) return undefined;
  const thread = state.threads[turn.threadId];
  if (!thread || !shouldReportThreadTurn(thread, status)) return undefined;
  // Settled #15: only report work dispatched from main (`ofMain !== false`), skipping owner direct executor messages & routines.
  const budget = state.budgets[turn.root];
  if (budget?.ofMain === false) return undefined;
  const bot = reportBotOf(state, turn.botId);
  // GK4B3-005: pre-stop turns never enqueue new mailbox reports after Bot stop/resume.
  if (botStoppedSince(bot, turn.createdAt ?? now, turn.botEpoch)) return undefined;
  const id = hash(['thread-report', turn.id]);
  if (state.mailbox && Object.hasOwn(state.mailbox.reports, id)) return undefined;
  const botEpoch = turn.botEpoch ?? bot?.stopEpoch;
  const report: ThreadReport = {
    id,
    botId: turn.botId,
    threadId: turn.threadId,
    status: status.status,
    ...(status.reason === undefined ? {} : { reason: status.reason }),
    turnId: turn.id,
    root: turn.root,
    authority: turn.authority ?? 'bot',
    createdAt: now,
    ...(botEpoch === undefined ? {} : { botEpoch }),
    ...(status.memoryWarning === undefined ? {} : { memoryWarning: status.memoryWarning }),
  };
  (state.mailbox ??= { reports: {} }).reports[id] = report;
  const existing = findUndispatchedReportTurn(state, turn.botId, turn.root, hasIntent);
  if (existing) {
    const resolver = resolveTurnText ?? ((tid: string) => (tid === turn.id && summary.trim() ? summary : undefined));
    mergeReportsIntoTurn(state, existing, [report], resolver);
  }
  return report;
}

/**
 * ADR-057 D6 per-root rule: an undispatched owner `user` Turn on `main` consumes pending reports of its own
 * `(botId, root)` only. Pending reports of other roots are untouched and still receive their own `thread_report` Turns.
 */
export function consumeRootReports(
  state: MailboxTurnState,
  mainTurn: Turn,
  hasIntent: (turnId: string) => boolean,
  now: number,
): ThreadReport[] {
  if (!isMainThread(state, mainTurn.botId, mainTurn.threadId)
    || mainTurn.source !== 'user'
    || mainTurn.conclusion !== undefined
    || hasIntent(mainTurn.id)) {
    return [];
  }
  const mailbox = state.mailbox;
  if (!mailbox) return [];
  const existingReportTurn = findUndispatchedReportTurn(state, mainTurn.botId, mainTurn.root, hasIntent);
  const consumed: ThreadReport[] = [];
  for (const report of Object.values(mailbox.reports)) {
    if (report.botId !== mainTurn.botId || report.root !== mainTurn.root || report.suppressed !== undefined) continue;
    if (report.consumedBy === undefined && reportStoppedSince(state, report)) {
      report.suppressed = 'bot_stopped';
      continue;
    }
    if (report.consumedBy === undefined || (existingReportTurn && report.consumedBy === existingReportTurn.id)) {
      report.consumedBy = mainTurn.id;
      consumed.push(report);
    }
  }
  if (existingReportTurn) {
    existingReportTurn.status = 'delivered';
    existingReportTurn.conclusion = 'delivered';
    stampTurnEnded(state, existingReportTurn, now);
  }
  return consumed;
}

/**
 * Settled #15 (`GK4B2-009`): records a concluded main-origin executor turn on `thread.untold[root]`
 * so each root flushes independently once its own autonomous work on `thread` ends or needs owner input.
 */
export function recordUntoldTurn(state: MailboxTurnState, turn: Turn): boolean {
  if (turn.threadId === undefined || turn.conclusion === undefined) return false;
  const thread = state.threads[turn.threadId];
  if (!thread || thread.origin === 'main' || thread.state !== 'open') return false;
  if (state.budgets[turn.root]?.ofMain === false) return false;
  if (botStoppedSince(reportBotOf(state, turn.botId), turn.createdAt, turn.botEpoch)) return false;
  const ownerCancelled = turn.conclusion === 'cancelled' && turn.cancelReason !== 'expired';
  if (ownerCancelled && !turn.memoryWarning?.length) return false;
  const untold = thread.untold ??= {};
  const list = untold[turn.root] ??= [];
  if (list.includes(turn.id)) return false;
  list.push(turn.id);
  return true;
}

/** Whether `root` still has remaining autonomous work (open non-blocked turn, acting card, or preparing card) on `threadId`. */
export function rootHasAutonomousWorkOnThread(
  state: Pick<TurnsState, 'turns' | 'cards' | 'pendingCards' | 'inputBatches'>,
  threadId: string,
  root: string,
): boolean {
  for (const t of Object.values(state.turns)) {
    if (t.threadId === threadId && t.root === root && !t.conclusion && t.status !== 'blocked') return true;
  }
  for (const batch of Object.values(state.inputBatches ?? {})) {
    if (batch.threadId === threadId && batch.id === root && batch.state === 'open') return true;
  }
  for (const c of Object.values(state.cards ?? {})) {
    if (c.state === 'confirmed' && c.conclusion === undefined) {
      const origin = state.turns[c.turnId];
      if (origin?.threadId === threadId && origin.root === root) return true;
    }
  }
  for (const p of Object.values(state.pendingCards ?? {})) {
    const origin = state.turns[p.turnId];
    if ((p.threadId ?? origin?.threadId) === threadId && origin?.root === root) return true;
  }
  return false;
}

function untoldTurnReportStatus(
  state: Pick<TurnsState, 'turns' | 'questions' | 'cards'>,
  thread: Pick<Thread, 'id' | 'provider'>,
  turn: Turn,
): ThreadStatus {
  const memoryWarning = turn.memoryWarning?.length ? { turnId: turn.id, paths: turn.memoryWarning } : undefined;
  const withSide = (status: ThreadStatusValue, reason?: ThreadStatusReason): ThreadStatus => ({
    threadId: thread.id,
    status,
    ...(reason === undefined ? {} : { reason }),
    ...(memoryWarning === undefined ? {} : { memoryWarning }),
  });
  for (const q of Object.values(state.questions ?? {})) {
    if (q.turnId === turn.id && q.answer === undefined && !q.closed) {
      return withSide('needs_you', { kind: 'question', questionId: q.id });
    }
  }
  for (const c of Object.values(state.cards ?? {})) {
    if (c.turnId === turn.id && c.state === 'pending') {
      return withSide('needs_you', { kind: 'card', cardId: c.id });
    }
  }
  const ownerCancelled = turn.conclusion === 'cancelled' && turn.cancelReason !== 'expired';
  if (turn.conclusion === 'succeeded' || turn.conclusion === 'delivered') {
    return withSide('ready_for_review', { kind: 'reply', turnId: turn.id, seq: turn.endSeq ?? 0 });
  }
  if (!ownerCancelled && turn.conclusion !== undefined) {
    if (turn.failure?.class === 'quota') {
      return withSide('needs_you', {
        kind: 'provider_exhausted',
        turnId: turn.id,
        ...(thread.provider === undefined ? {} : { provider: thread.provider }),
        ...(turn.failure.resetsAt === undefined ? {} : { resetsAt: turn.failure.resetsAt }),
        ...(turn.failure.scope === undefined ? {} : { scope: turn.failure.scope }),
      });
    }
    return withSide('needs_you', {
      kind: 'failed',
      turnId: turn.id,
      conclusion: turn.conclusion,
      ...(turn.failure === undefined ? {} : {
        failureClass: turn.failure.class,
        ...(turn.failure.reason === undefined ? {} : { reason: turn.failure.reason }),
      }),
    });
  }
  return withSide('idle');
}

/**
 * Settled #15 (`GK4B2-009`): flushes every root in `thread.untold` that no longer has autonomous work on `thread`,
 * recording a report for EVERY completed turn ID of that root regardless of other queued roots on the same thread.
 */
export function flushThreadUntoldReports(
  state: MailboxTurnState,
  thread: Thread,
  now: number,
  hasIntent: (turnId: string) => boolean,
  resolveTurnText?: (turnId: string) => string | undefined,
): ThreadReport[] {
  if (thread.origin === 'main' || !thread.untold) return [];
  if (thread.state !== 'open') {
    delete thread.untold;
    return [];
  }
  const flushed: ThreadReport[] = [];
  for (const [rootId, turnIds] of Object.entries(thread.untold)) {
    if (rootHasAutonomousWorkOnThread(state, thread.id, rootId)) continue;
    for (const turnId of turnIds) {
      const turn = state.turns[turnId];
      if (!turn || turn.conclusion === undefined) continue;
      // GK4B3-005: retire pre-stop untold turns without materializing reports after resume.
      if (botStoppedSince(reportBotOf(state, turn.botId), turn.createdAt ?? now, turn.botEpoch)) continue;
      const status = untoldTurnReportStatus(state, thread, turn);
      const report = recordThreadTurnReport(
        state,
        turn,
        status,
        defaultReportSummary(status),
        now,
        hasIntent,
        resolveTurnText,
      );
      if (report) flushed.push(report);
    }
    delete thread.untold[rootId];
  }
  if (Object.keys(thread.untold).length === 0) delete thread.untold;
  return flushed;
}

/**
 * Per-root 3 s debounce flush: merges pending same-root reports into any existing undispatched `thread_report` Turn
 * of that `(botId, root)`, or materializes one `thread_report` Turn per `(botId, root)` whose oldest pending report
 * reached `createdAt + THREAD_REPORT_DEBOUNCE_MS <= now`. Defers without throwing when `main`'s queue is full (`GK4B2-008`).
 */
export function flushThreadReports(
  state: MailboxTurnState,
  hasIntent: (turnId: string) => boolean,
  now: number,
  canDispatch?: (botId: string, root: string) => boolean,
  resolveTurnText?: (turnId: string) => string | undefined,
): string[] {
  const mailbox = state.mailbox;
  if (!mailbox) return [];
  const groups = new Map<string, ThreadReport[]>();
  for (const report of Object.values(mailbox.reports)) {
    if (report.consumedBy !== undefined || report.suppressed !== undefined) continue;
    // GK4B3-005: retire pre-stop pending reports before dispatch so stopped work cannot restart on resume.
    if (reportStoppedSince(state, report)) {
      report.suppressed = 'bot_stopped';
      continue;
    }
    const key = `${report.botId}\0${report.root}`;
    const list = groups.get(key);
    if (list) list.push(report);
    else groups.set(key, [report]);
  }
  const created: string[] = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    const mainId = mainThreadId(first.botId);
    if (state.threads[mainId]?.state !== 'open') continue;
    if (canDispatch && !canDispatch(first.botId, first.root)) continue;
    const existing = findUndispatchedReportTurn(state, first.botId, first.root, hasIntent);
    if (existing) {
      mergeReportsIntoTurn(state, existing, group, resolveTurnText);
      continue;
    }
    if (first.createdAt + THREAD_REPORT_DEBOUNCE_MS > now) continue;
    // GK4B2-008: defer materializing when main's queue has no unreserved slot so existing work drains first.
    if (threadQueueLoad(state, mainId).total >= THREAD_QUEUE_LIMIT) continue;
    const id = hash(['thread_report', first.botId, first.root, first.id]);
    const authority = group.reduce<Authority>((acc, report) => lowerAuthority(acc, report.authority), 'owner');
    const request = threadReportRequest(state, group, resolveTurnText);
    addTurn(state, {
      id,
      root: first.root,
      source: 'thread_report',
      request,
      botId: first.botId,
      threadId: mainId,
      authority,
    });
    for (const report of group) report.consumedBy = id;
    created.push(id);
  }
  return created;
}

/** Pending unconsumed reports, optionally filtered by `botId` and/or `root`. */
export function pendingThreadReports(
  state: { readonly mailbox?: MailboxState; readonly team?: { readonly bots?: Readonly<Record<string, object>> } },
  botId?: string,
  root?: string,
): ThreadReport[] {
  return Object.values(state.mailbox?.reports ?? {}).filter(
    report => report.consumedBy === undefined
      && report.suppressed === undefined
      && !reportStoppedSince(state, report)
      && (botId === undefined || report.botId === botId)
      && (root === undefined || report.root === root),
  );
}

/** Reports consumed by `turnId`, in insertion order. */
export function consumedThreadReports(
  state: { readonly mailbox?: MailboxState },
  turnId: string,
): ThreadReport[] {
  return Object.values(state.mailbox?.reports ?? {}).filter(report => report.consumedBy === turnId);
}

/** Most recent immutable report snapshot for `threadId` (pending or consumed), for `main`'s `threads` overview. */
export function latestThreadReport(
  state: { readonly mailbox?: MailboxState },
  threadId: string,
): ThreadReport | undefined {
  let latest: ThreadReport | undefined;
  for (const report of Object.values(state.mailbox?.reports ?? {})) {
    if (report.threadId === threadId) latest = report;
  }
  return latest;
}

/** Earliest debounce flush time per `(botId, root)` with pending unconsumed reports. */
export function mailboxDue(
  state: { readonly mailbox?: MailboxState } & Partial<Pick<TurnsState, 'turns' | 'questions' | 'cards' | 'pendingCards' | 'inputBatches' | 'team'>>,
  canDispatch?: (botId: string, root: string) => boolean,
): number[] {
  const earliest = new Map<string, number>();
  for (const report of Object.values(state.mailbox?.reports ?? {})) {
    if (report.consumedBy !== undefined || report.suppressed !== undefined) continue;
    if (reportStoppedSince(state, report)) continue;
    if (canDispatch && !canDispatch(report.botId, report.root)) continue;
    if (state.turns && threadQueueLoad(state as Pick<TurnsState, 'turns' | 'questions' | 'cards' | 'pendingCards' | 'inputBatches'>, mainThreadId(report.botId)).total >= THREAD_QUEUE_LIMIT) {
      continue;
    }
    const key = `${report.botId}\0${report.root}`;
    const prev = earliest.get(key);
    if (prev === undefined || report.createdAt < prev) earliest.set(key, report.createdAt);
  }
  return [...earliest.values()].map(createdAt => createdAt + THREAD_REPORT_DEBOUNCE_MS);
}
