import { type HandoffPackBudgets, buildHandoffPack } from './handoff-pack.js';
import { type Json, type LedgerState, time } from '@byok-sdk/host';
import { MIN_TOMBSTONE_RETENTION_MS } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { DEFAULT_CONTEXT_TURN_LIMIT, handoffFrameBytes, handoffTurn, turnReactionNote } from './rules/context.js';
import { reactionMessageKey, turnReactionRefs } from './rules/threads.js';
import { latestThreadReport } from './rules/mailbox.js';
import { intentFor, type CollaborationState, type Turn } from './model.js';
import { routineOccurrence } from './routines.js';
import { refuseUnmigratedWouldDo } from './rules/autonomy.js';
import { supersededDeliveryIds } from './delivery-superseded.js';
import { utf8ByteLength } from './rules/utf8.js';

/**
 * Explicit retention (#798). The Host acknowledges settled roots. One call moves every row of each root out of the
 * state into per-id rows, and retires the root's Turn and input ids for good. It never runs on its own.
 * Command records answer replays for `retentionMs` after they move; the other rows stay.
 */
export interface RetentionInput {
  /**
   * Root ids come from the `root` field of Turn projections. A root that is already archived counts again harmlessly.
   */
  acknowledgedRoots: readonly string[];
  now: number;
  /** At least seven days: the replay window of the moved command records. */
  retentionMs: number;
}
/** The ContextPack limits of the Host. Rows in the window of a Bot stay in the state. */
export interface RetentionLimits {
  contextTurnLimit: number;
  /** The budgets of the Bot history: the ones the Host freezes with, so its Turns read only what stays. */
  handoff: HandoffPackBudgets;
}
/** K4 facts by Turn id. */
export interface RetentionFacts {
  /** The Turn still has its K4 intent. */
  hasIntent(turnId: string): boolean;
  /** The routine occurrence of a routine Turn is not concluded yet. */
  occurrenceOpen(turnId: string): boolean;
}
/** Where retention writes, in the same transaction as the state. L: the K4 application row port. */
export interface RetentionStore {
  put(namespace: string, id: string, value: Json, expiresAt?: number): void;
  expire(namespace: string, now: number): number;
  retire(namespace: string, id: string): void;
  isRetired(namespace: string, id: string): boolean;
}
export interface RetentionResult {
  archivedRoots: number; alreadyArchivedRoots: number; archivedRows: number;
  archivedCommands: number; expiredCommands: number; beforeBytes: number; afterBytes: number;
}
/**
 * The whole call changes nothing. `protected_root`: the root is still in use; acknowledge it again after it settles.
 */
export type RetentionRefusedCode = 'protected_root';
export class RetentionRefused extends Error {
  constructor(readonly code: RetentionRefusedCode, readonly root: string, reason: string) {
    super(`Retention refused: ${reason}`); this.name = 'RetentionRefused';
  }
}
const OPEN_DELIVERY = new Set(['staged', 'pending', 'sending', 'unknown']);
const values = <T>(rows: Record<string, T> | undefined): T[] => Object.values(rows ?? {});
const own = <T>(rows: Record<string, T> | undefined, id: string): T | undefined => rows && Object.hasOwn(rows, id) ? rows[id] : undefined;

/**
 * The ids that the next ContextPacks of each open thread can still read (ADR-057 §4): the turns of its handoff pack, up to
 * its newest, and its last cards and questions. The pack leaves out the Turns that can still freeze, and its total always
 * gives `earlier` all of `earlyBytes`. A freeze has no more than that, a Cross-Bot Turn often less, and its extra Turns only
 * start `earlier` at a newer turn. So no freeze reads a turn older than this pack.
 * A closed thread's next ContextPack is the fresh offer after a reopen: its digest reads the thread's last `limit` ended
 * Turns by `endSeq` (ADR-057 D7), so those stay, with their reports.
 */
function contextWindow(state: CollaborationState, limit: number, handoff: HandoffPackBudgets): Set<string> {
  const kept = new Set<string>(), byThread = new Map<string, { turns: Turn[]; cards: string[]; questions: string[] }>();
  const ended = new Map<string, Turn[]>();
  for (const turn of values(state.turns)) {
    if (turn.threadId === undefined || turn.endSeq === undefined || state.threads[turn.threadId]?.state !== 'closed') continue;
    ended.set(turn.threadId, [...ended.get(turn.threadId) ?? [], turn]);
  }
  for (const turns of ended.values()) for (const turn of turns.sort((a, b) => a.endSeq! - b.endSeq!).slice(-limit)) kept.add(turn.id);
  const of = (turn: Turn) => {
    let rows = byThread.get(turn.threadId!);
    if (!rows) byThread.set(turn.threadId!, rows = { turns: [], cards: [], questions: [] });
    return rows;
  };
  const open = (turn: Turn) => turn.threadId !== undefined && state.threads[turn.threadId]?.state === 'open';
  // A frozen Turn is `processing` (its offer is in K4) or concluded. Queued and blocked Turns can still freeze.
  for (const turn of values(state.turns)) if ((turn.conclusion || turn.status === 'processing') && open(turn)) of(turn).turns.push(turn);
  for (const card of values(state.cards)) { const turn = own(state.turns, card.turnId); if (turn && open(turn)) of(turn).cards.push(card.turnId); }
  for (const question of values(state.questions)) { const turn = own(state.turns, question.turnId); if (turn && open(turn)) of(turn).questions.push(question.turnId); }
  const rows = Math.min(limit, DEFAULT_CONTEXT_TURN_LIMIT);
  for (const thread of byThread.values()) {
    const totalBytes = Math.max(handoff.totalBytes, handoff.recentBytes + handoff.earlyBytes + handoffFrameBytes(thread.turns.length));
    const pack = buildHandoffPack(thread.turns.map(turn => handoffTurn(turn, turnReactionNote(turn, state.reactions))), { ...handoff, totalBytes });
    // `omittedTurns` counts the older turns, and a newest turn that did not fit, which an empty `recent` shows.
    const oldest = pack.omittedTurns - (pack.recent.length ? 0 : 1);
    for (const turn of thread.turns.slice(oldest)) kept.add(turn.id);
    for (const id of [...thread.cards.slice(-rows), ...thread.questions.slice(-rows)]) kept.add(id);
  }
  return kept;
}
interface Members {
  root: string;
  turns: Turn[]; replies: string[]; reactions: string[]; reports: string[];
  cards: string[]; questions: string[]; inputs: string[]; batch?: string; inbounds: string[]; deliveries: string[]; wouldDo: string[];
}
/** Every row of root `root`. */
function members(state: CollaborationState, root: string): Members {
  const turns = values(state.turns).filter(turn => turn.root === root), ids = new Set(turns.map(turn => turn.id));
  const replies = Object.entries(state.replies).filter(([, reply]) => ids.has(reply.turnId)).map(([taskId]) => taskId);
  // #2751: reactions live as long as K8's live state holds their message's Turn.
  const reactions = [...new Set(turns.flatMap(turn => turnReactionRefs(turn).map(reactionMessageKey)))].filter(key => own(state.reactions, key) !== undefined);
  const reports = values(state.mailbox?.reports).filter(report => report.root === root).map(report => report.id);
  const batch = own(state.inputBatches, root);
  return {
    root, turns, replies, reactions, reports,
    cards: values(state.cards).filter(card => ids.has(card.turnId)).map(card => card.id),
    questions: values(state.questions).filter(question => ids.has(question.turnId)).map(question => question.id),
    ...(batch ? { batch: batch.id } : {}), inputs: batch ? [...batch.inputIds] : [],
    // A filtered inbound has no root (#1229), so a root acknowledgement does not move it; it stays with its audit row.
    inbounds: values(state.channel?.inbounds).filter(row => row.root === root).map(row => row.id),
    deliveries: values(state.channel?.deliveries).filter(row => ids.has(row.turnId)).map(row => row.id),
    wouldDo: values(state.wouldDo).filter(row => ids.has(row.turnId)).map(row => row.id),
  };
}
/** The first reason that the root is still in use, or `undefined`. */
function protection(state: CollaborationState, m: Members, facts: RetentionFacts, window: Set<string>, superseded: ReadonlySet<string>, now: number): string | undefined {
  for (const turn of m.turns) {
    if (!turn.conclusion) return 'A Turn of the root is not concluded';
    if (facts.hasIntent(turn.id) && !turn.reported) return 'A Turn of the root is not reported';
    if (turn.source === 'routine' && facts.occurrenceOpen(turn.id)) return 'A routine occurrence of the root is open';
  }
  const active = state.budgets[m.root]?.active;
  if (active && Object.keys(active).length > 0) {
    return 'A budget run of the root is active';
  }
  if (m.reports.some(id => state.mailbox!.reports[id]!.consumedBy === undefined && state.mailbox!.reports[id]!.suppressed === undefined)) {
    return 'A mailbox report of the root is unconsumed';
  }
  for (const id of m.cards) {
    const card = state.cards[id]!;
    // GK4B4-005: protect roots holding an open unknown card until late discovery settles (`learned` or `not_found_out`).
    const unknownOpen = card.outcome?.kind === 'unknown' && card.outcome.later.kind === 'open';
    if (
      card.state === 'pending'
      || (card.state === 'confirmed' && card.result === undefined && card.error === undefined && card.outcome === undefined)
      || unknownOpen
    ) {
      return 'A card of the root is not settled';
    }
  }
  if (m.turns.some(turn => values(state.pendingCards).some(pending => pending.turnId === turn.id))) {
    return 'A pending card check of the root is not settled';
  }
  // A question closed with its thread (D4a) is settled: no answer can arrive.
  if (m.questions.some(id => state.questions[id]!.answer === undefined && !state.questions[id]!.closed)) return 'A question of the root is unanswered';
  const batch = m.batch === undefined ? undefined : state.inputBatches![m.batch]!;
  if (batch && (batch.state === 'open' || batch.revision !== 2)) return 'The input batch of the root is not settled';
  if (m.deliveries.some(id => !superseded.has(id) && OPEN_DELIVERY.has(state.channel!.deliveries[id]!.state))) return 'A delivery of the root is not settled';
  if (m.inbounds.some(id => { const reply = state.channel!.inbounds[id]!.reply; return !!reply?.token && reply.expiresAt > now; })) {
    return 'An inbound reply route of the root is live';
  }
  if (m.turns.some(turn => window.has(turn.id))) return 'The root is in the ContextPack window of its Bot';
  return undefined;
}
/** Moves rows of one map. */
function move<T>(store: RetentionStore, namespace: string, rows: Record<string, T> | undefined, ids: readonly string[]): number {
  if (!rows) return 0;
  for (const id of ids) { store.put(namespace, id, rows[id] as unknown as Json); delete rows[id]; }
  return ids.length;
}
/** Bytes of the state, for the result. */
const bytes = (state: CollaborationState) => utf8ByteLength(JSON.stringify(state));

/**
 * Selects live roots outside the ContextPack window whose `protection(...)` is cleared
 * and whose Turns have no pending `bot-turn:<id>` projection in `ledger.outbox`.
 */
export function retainableRoots(ledger: LedgerState, limits: RetentionLimits, now: number): string[] {
  const state = ledger.application.collaboration as unknown as CollaborationState | undefined;
  if (state === undefined || state.switchExport) return [];
  const at = time(now);
  if (!Number.isSafeInteger(limits.contextTurnLimit) || limits.contextTurnLimit < 1) throw new Error('Invalid ContextPack limits');
  refuseUnmigratedWouldDo(state);
  const pendingTurns = new Set<string>();
  for (const row of Object.values(ledger.outbox)) {
    if (row.kind === 'projection' && row.id.startsWith('bot-turn:')) pendingTurns.add(row.id.slice('bot-turn:'.length));
  }
  const roots = new Set<string>();
  for (const turn of values(state.turns)) roots.add(turn.root);
  for (const id of Object.keys(state.inputBatches ?? {})) roots.add(id);
  for (const root of Object.keys(state.budgets ?? {})) roots.add(root);
  if (roots.size === 0) return [];
  const window = contextWindow(state, limits.contextTurnLimit, limits.handoff);
  const superseded = supersededDeliveryIds(state.channel?.deliveries ?? {});
  const facts: RetentionFacts = {
    hasIntent: turnId => !!intentFor(ledger, turnId),
    occurrenceOpen: turnId => {
      const occurrence = ledger.occurrences[routineOccurrence({ id: turnId })];
      return !!occurrence && !occurrence.conclusion;
    },
  };
  const eligible: string[] = [];
  for (const root of roots) {
    const m = members(state, root);
    if (m.turns.some(turn => pendingTurns.has(turn.id))) continue;
    if (protection(state, m, facts, window, superseded, at) !== undefined) continue;
    eligible.push(root);
  }
  return eligible.sort();
}

export function retainRoots(state: CollaborationState, input: RetentionInput, limits: RetentionLimits, facts: RetentionFacts,
  store: RetentionStore): RetentionResult {
  const now = time(input.now), retention = time(input.retentionMs);
  if (retention < MIN_TOMBSTONE_RETENTION_MS) throw new Error('Retention must be at least seven days');
  const expiresAt = time(now + retention);
  if (!Array.isArray(input.acknowledgedRoots)) throw new Error('Acknowledged roots must be an array');
  const roots = [...new Set(input.acknowledgedRoots)];
  if (roots.some(root => typeof root !== 'string' || !root)) throw new Error('Invalid acknowledged root');
  if (!Number.isSafeInteger(limits.contextTurnLimit) || limits.contextTurnLimit < 1) throw new Error('Invalid ContextPack limits');
  refuseUnmigratedWouldDo(state);
  const result: RetentionResult = { archivedRoots: 0, alreadyArchivedRoots: 0, archivedRows: 0, archivedCommands: 0,
    expiredCommands: store.expire('commands', now), beforeBytes: bytes(state), afterBytes: 0 };
  // Decide every root on the state before this call, then move. A refusal throws before any move.
  const window = contextWindow(state, limits.contextTurnLimit, limits.handoff), selected: Members[] = [];
  const superseded = supersededDeliveryIds(state.channel?.deliveries ?? {});
  for (const root of roots) {
    const m = members(state, root);
    if (!m.turns.length && m.batch === undefined && !own(state.budgets, root)) {
      if (!store.isRetired('root', root)) throw new Error('Acknowledged root not found');
      result.alreadyArchivedRoots++; continue;
    }
    const reason = protection(state, m, facts, window, superseded, now);
    if (reason) throw new RetentionRefused('protected_root', root, reason);
    selected.push(m);
  }
  for (const m of selected) {
    const turnIds = m.turns.map(turn => turn.id), consumed = new Set(turnIds);
    // ADR-057 D6: keep the latest report snapshot of any still-open thread in live mailbox state; archive all other consumed reports.
    const archivableReports = m.reports.filter(id => {
      const report = state.mailbox?.reports[id];
      if (!report) return false;
      return !(state.threads[report.threadId]?.state === 'open' && latestThreadReport(state, report.threadId)?.id === id);
    });
    result.archivedRows += move(store, 'turns', state.turns, turnIds) + move(store, 'schemas', state.schemas, turnIds.filter(id => own(state.schemas, id)))
      + move(store, 'budgets', state.budgets, own(state.budgets, m.root) ? [m.root] : [])
      + move(store, 'replies', state.replies, m.replies)
      + move(store, 'reactions', state.reactions, m.reactions)
      + move(store, 'threadReports', state.mailbox?.reports, archivableReports)
      + move(store, 'cards', state.cards, m.cards) + move(store, 'questions', state.questions, m.questions)
      + move(store, 'inputs', state.inputs, m.inputs) + move(store, 'inputBatches', state.inputBatches, m.batch === undefined ? [] : [m.batch])
      + move(store, 'inbounds', state.channel?.inbounds, m.inbounds) + move(store, 'deliveries', state.channel?.deliveries, m.deliveries)
      + move(store, 'wouldDo', state.wouldDo, m.wouldDo);
    // A rejection has no id. Its hash is its id; equal rows are equal evidence.
    const rejected = state.rejected.filter(row => row.consumedBy !== undefined && consumed.has(row.consumedBy));
    for (const row of rejected) store.put('rejected', hash(['rejected', row]), row as unknown as Json);
    state.rejected = state.rejected.filter(row => !rejected.includes(row));
    result.archivedRows += rejected.length;
    for (const id of turnIds) store.retire('turn', id);
    for (const id of m.inputs) store.retire('input', id);
    store.retire('root', m.root);
    result.archivedRoots++;
  }
  result.archivedRows += retainRootless(state, store);
  // A record moves when its root has moved, or when it has no root. It then answers replays until it expires.
  for (const [id, record] of Object.entries(state.commands ?? {})) {
    if (record.root !== undefined && !store.isRetired('root', record.root)) continue;
    store.put('commands', id, record as unknown as Json, expiresAt);
    delete state.commands![id];
    result.archivedCommands++;
  }
  result.afterBytes = bytes(state);
  return result;
}
/** Rows outside any root: audit lines, revoked push routes and settled persona deliveries. They stay as history. */
function retainRootless(state: CollaborationState, store: RetentionStore): number {
  let count = 0;
  if (state.audit.length) {
    store.put('audit', hash(['audit', state.revision ?? 0, state.audit]), state.audit);
    count += state.audit.length; state.audit = [];
  }
  const routes = state.channel?.pushRoutes ?? {}, used = new Set(values(state.channel?.deliveries).map(row => row.route.kind === 'push' ? row.route.pushRouteId : ''));
  count += move(store, 'pushRoutes', routes, Object.keys(routes).filter(id => routes[id]!.revokedAt !== undefined && !used.has(id)));
  // Keep pending work, the newest applied delivery of each Bot (it proves that a persona was applied) and failures of the current revision.
  const newest = new Map<string, number>();
  for (const op of state.team.homeOperations) if (op.status === 'applied') newest.set(op.botId, Math.max(newest.get(op.botId) ?? 0, op.sequence));
  const settled = state.team.homeOperations.filter(op => op.status === 'applied' ? newest.get(op.botId) !== op.sequence
    : op.status === 'failed' && op.request.payload.agentRef.profileRevision !== state.team.bots[op.botId]?.revision);
  for (const op of settled) store.put('homeOperations', String(op.sequence), op as unknown as Json);
  state.team.homeOperations = state.team.homeOperations.filter(op => !settled.includes(op));
  return count + settled.length;
}
