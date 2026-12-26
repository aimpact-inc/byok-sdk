import { turnForIntent, turnIntentKey } from './rules/turn.js';
import { utf8ByteLength } from './rules/utf8.js';
import {
  type Json,
  type LedgerState,
  occurrenceIntentKey,
  occurrenceOfIntentKey,
  taskId,
} from '@byok-sdk/host';
import type {
  ApplicationRows,
  CompactVeto,
  CompactionResult,
  HostLedger,
  HostLedgerOptions,
} from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { intentFor, type CollaborationState, type Turn } from './model.js';
import { BOT_DREAM, BOT_ROUTINE, routineOccurrence } from './routines.js';
import { compactVeto } from './rules/commands.js';
import { botCollaborationRowCodec } from './row-codec.js';

/**
 * K4 compacted the intent of this Turn, so its identity can never run again (#816). The intent tombstone proves it.
 * A routine Turn's tombstone expires with its slot, but K4 removes its occurrence with the intent, and a routine Turn is
 * written with its occurrence. So a routine Turn without its occurrence was compacted too.
 */
export function turnIntentRetired(ledger: HostLedger, s: Pick<LedgerState, 'occurrences'>, turn: Turn, now: number): boolean {
  return ledger.hasTombstone('intent', turnIntentKey(turn), now) || turn.source === 'routine' && !s.occurrences[routineOccurrence(turn)];
}

/**
 * The K8 compact veto (#816). `botLedgerOptions` registers it; the Host checks this identity.
 * It runs the K8 rule `compactVeto` (rules/compaction.ts) on the ledger's K4 intents and execution receipts.
 */
export const botCompactVeto: CompactVeto = (ledger, key) => {
  // Read only: `stateOf` would create the collaboration row inside the compaction.
  const state = ledger.application.collaboration as unknown as CollaborationState | undefined;
  if (state === undefined) return undefined;
  // #975: an exported domain keeps what it exported, so nothing of it is compacted.
  if (state.switchExport) return 'switch_exported';
  return compactVeto(state, key, { hasIntent: turnId => !!intentFor(ledger, turnId),
    receipt: taskId => ledger.executions[taskId]?.messageReceipt });
};

/** The format of K8 state in a Host ledger: its `k8` row of `host_store_format` (ADR-057 D11, #3524 Step 4b row-based). */
export const K8_FORMAT = 13;
/**
 * The options of every Bot ledger: the K8 compact veto, the row-based K8 application codec, and the `k8` format row.
 * Open it with `new HostLedger(file, tenant, botLedgerOptions)`, or `{ ...botLedgerOptions, projectionOutboxLimits }` to add options.
 */
export const botLedgerOptions: Readonly<HostLedgerOptions> = Object.freeze({
  compactVeto: botCompactVeto,
  expectedFormats: Object.freeze({ k8: K8_FORMAT }),
  applicationCodec: botCollaborationRowCodec,
});

function occurrenceHookType(ledger: LedgerState, occurrenceKey: string): string | undefined {
  const occurrence = ledger.occurrences[occurrenceKey];
  if (!occurrence) return undefined;
  return ledger.routines[hash(occurrence.routineId)]?.definition.hostOccurrence?.type;
}

/**
 * Selects settled K4 intent keys and hook-only occurrence keys that K8 has finished reporting
 * and can pass atomically to `ledger.compact(...)`. Derived keys of a Turn (`:fresh`, `:account-N`)
 * are included together iff every intent of that Turn is settled, flushed, and passes `botCompactVeto`.
 * Never inspects or mutates caller `hostIntents` ownership.
 */
export function settledCompactionTargets(ledger: LedgerState): {
  acknowledgedIntentKeys: string[];
  acknowledgedOccurrenceKeys: string[];
} {
  const state = ledger.application.collaboration as unknown as CollaborationState | undefined;
  if (state === undefined || state.switchExport) {
    return { acknowledgedIntentKeys: [], acknowledgedOccurrenceKeys: [] };
  }
  const hostIntents = state.hostIntents;
  const pendingIntents = new Set<string>();
  const pendingProjections = new Set<string>();
  const pendingHostJobs = new Set<string>();
  for (const row of Object.values(ledger.outbox)) {
    if (row.kind === 'intent') pendingIntents.add(row.intentId);
    else if (row.kind === 'projection') pendingProjections.add(row.id);
    else if (row.kind === 'host-job') pendingHostJobs.add(row.occurrenceKey);
  }
  const occurrenceOwners = new Map<string, number>();
  const byTurn = new Map<string, { turn: Turn; intents: LedgerState['intents'][string][] }>();
  const dreamIntents: LedgerState['intents'][string][] = [];
  for (const intent of Object.values(ledger.intents)) {
    if (intent.occurrence) {
      occurrenceOwners.set(intent.occurrence, (occurrenceOwners.get(intent.occurrence) ?? 0) + 1);
    }
    if (hostIntents && Object.hasOwn(hostIntents, intent.key)) continue;
    const turn = turnForIntent(state.turns, intent.key);
    if (turn) {
      let group = byTurn.get(turn.id);
      if (!group) byTurn.set(turn.id, group = { turn, intents: [] });
      group.intents.push(intent);
      continue;
    }
    const occKey = occurrenceOfIntentKey(intent.key);
    if (occKey !== undefined && occurrenceHookType(ledger, occKey) === BOT_DREAM) {
      dreamIntents.push(intent);
    }
  }
  const intentReady = (intent: LedgerState['intents'][string]): boolean => {
    if (intent.phase !== 'settled' || !intent.conclusion) return false;
    if (pendingIntents.has(intent.id) || pendingProjections.has(`intent:${intent.key}`)) return false;
    if (!Number.isSafeInteger(intent.generation) || intent.generation < 0 || intent.generation >= intent.retry.maxAttempts
      || intent.taskId !== taskId(intent.key, intent.generation)) return false;
    if (intent.occurrence !== undefined) {
      const occ = ledger.occurrences[intent.occurrence];
      if (!occ || occ.key !== intent.occurrence || occ.intentId !== intent.id || !occ.conclusion
        || occurrenceOwners.get(intent.occurrence) !== 1) return false;
    }
    return botCompactVeto(ledger, intent.key) === undefined;
  };
  const acknowledgedIntentKeys: string[] = [];
  for (const { turn, intents } of byTurn.values()) {
    if (turn.conclusion === undefined || turn.reported !== true) continue;
    if (pendingProjections.has(`bot-turn:${turn.id}`)) continue;
    if (!intents.every(intentReady)) continue;
    for (const intent of intents) acknowledgedIntentKeys.push(intent.key);
  }
  for (const intent of dreamIntents) {
    if (!intent.occurrence || intent.key !== occurrenceIntentKey(intent.occurrence)) continue;
    if (intentReady(intent)) acknowledgedIntentKeys.push(intent.key);
  }
  const acknowledgedOccurrenceKeys: string[] = [];
  for (const occurrence of Object.values(ledger.occurrences)) {
    if (!occurrence.hook || occurrence.intentId || !occurrence.conclusion) continue;
    if (pendingHostJobs.has(occurrence.key) || occurrenceOwners.has(occurrence.key)) continue;
    const type = occurrenceHookType(ledger, occurrence.key);
    if (type !== BOT_DREAM && type !== BOT_ROUTINE) continue;
    if (botCompactVeto(ledger, occurrenceIntentKey(occurrence.key)) !== undefined) continue;
    acknowledgedOccurrenceKeys.push(occurrence.key);
  }
  return {
    acknowledgedIntentKeys: acknowledgedIntentKeys.sort(),
    acknowledgedOccurrenceKeys: acknowledgedOccurrenceKeys.sort(),
  };
}

/**
 * Selects Turns whose frozen outcome schema no K8 rule can read again: the Turn is concluded, reported and
 * projection-flushed, no Host intent maps to it, and every K4 intent of it is gone or in `compactedIntentKeys`.
 * Only `applyTurnOutcome` reads `schemas[turnId]`, on a K4 terminal, and a compacted intent's tombstone refuses any
 * further terminal of that Turn.
 */
export function settledSchemaTurnIds(ledger: LedgerState, compactedIntentKeys: ReadonlySet<string>): string[] {
  const state = ledger.application.collaboration as unknown as CollaborationState | undefined;
  if (state === undefined || state.switchExport) return [];
  const blocked = new Set<string>();
  for (const key of Object.keys(state.hostIntents ?? {})) {
    const turn = turnForIntent(state.turns, key);
    if (turn) blocked.add(turn.id);
  }
  for (const intent of Object.values(ledger.intents)) {
    if (compactedIntentKeys.has(intent.key)) continue;
    const turn = turnForIntent(state.turns, intent.key);
    if (turn) blocked.add(turn.id);
  }
  for (const row of Object.values(ledger.outbox)) {
    if (row.kind === 'projection' && row.id.startsWith('bot-turn:')) blocked.add(row.id.slice('bot-turn:'.length));
  }
  const turnIds: string[] = [];
  for (const turn of Object.values(state.turns)) {
    if (turn.conclusion === undefined || turn.reported !== true || blocked.has(turn.id)) continue;
    if (Object.hasOwn(state.schemas, turn.id)) turnIds.push(turn.id);
  }
  return turnIds.sort();
}

/** The result of a `compact` that has nothing to compact. */
export function unchangedCompaction(ledger: LedgerState): CompactionResult {
  const bytes = utf8ByteLength(JSON.stringify(ledger));
  return { compactedIntents: 0, alreadyCompactedIntents: 0, executions: 0, occurrences: 0,
    expiredTombstones: 0, beforeBytes: bytes, afterBytes: bytes };
}

/**
 * Moves every schema that `settledSchemaTurnIds` selects on the transaction state, after K4 compaction, to the
 * `schemas` application rows, where retention also puts them. Returns the ledger body bytes after the move.
 */
export function archiveSettledSchemas(s: LedgerState, rows: ApplicationRows): number {
  const turnIds = settledSchemaTurnIds(s, new Set());
  if (turnIds.length) {
    const schemas = (s.application.collaboration as unknown as CollaborationState).schemas;
    for (const turnId of turnIds) {
      rows.put('schemas', turnId, schemas[turnId] as unknown as Json);
      delete schemas[turnId];
    }
  }
  return utf8ByteLength(JSON.stringify(s));
}
