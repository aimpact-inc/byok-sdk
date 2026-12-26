import type { PoolClient } from 'pg';
import { CompactVetoError } from '@byok-sdk/host/node';
import type { CollaborationState } from '@byok-sdk/bot-collaboration';
import { compactVeto } from '@byok-sdk/bot-collaboration/rules';
import { liveIntentKey } from './intents';
import { storedKey } from './layout';
import { intentIdentity, retire, retiredIntents } from './retention';

export interface IntentCompactionInput {
  /** Explicit acknowledgement that the intent rows of these Turns may be removed for good. */
  acknowledgedTurnIds: readonly string[];
}
export interface IntentCompaction { compactedIntents: number; alreadyCompactedIntents: number }

/** The distinct, valid Turn ids of `input`; throws on a malformed input. */
export function acknowledgedTurnIds(input: IntentCompactionInput): string[] {
  if (!Array.isArray(input?.acknowledgedTurnIds)) throw new Error('Acknowledged Turn ids must be an array');
  const turnIds: string[] = [...new Set(input.acknowledgedTurnIds)];
  if (turnIds.some(id => typeof id !== 'string' || !id.trim())) throw new Error('Invalid acknowledged Turn id');
  return turnIds;
}

/**
 * Removes the settled intent rows of the acknowledged Turns (#793 S8). The caller
 * holds the scope lock and passes the state of its transaction. Each removed row leaves a permanent intent tombstone in the
 * same transaction, so the Turn can never freeze again. A refusal or a throw writes nothing.
 *
 * Routine intents are refused: K4 compacts a routine intent with its occurrence, retiring the slot and giving the intent
 * tombstone the slot's expiry (`ledger.ts` compact), and H does not compact occurrences.
 */
export async function decideCompaction(client: PoolClient, scopeKey: string, state: CollaborationState,
  input: IntentCompactionInput): Promise<IntentCompaction> {
  const turnIds = acknowledgedTurnIds(input);
  const live = (id: string) => liveIntentKey(state.turns, id);
  const keys = [...new Set(turnIds.flatMap(id => [id, live(id)]))];
  const found = await client.query<{ key: string; source: string; conclusion: string | null }>(
    'SELECT key, source, conclusion FROM intent WHERE scope = $1 AND key = ANY($2::text[])', [scopeKey, keys.map(storedKey)]);
  const rows = new Map(found.rows.map(row => [row.key, row]));
  const present = turnIds.filter(id => rows.has(storedKey(live(id))));
  const retired = await retiredIntents(client, scopeKey, turnIds.filter(id => !rows.has(storedKey(live(id)))).map(live));
  for (const id of turnIds) {
    if (!rows.has(storedKey(live(id))) && !retired.has(live(id))) throw new Error('Acknowledged intent not found');
  }
  // The K8 veto sees both the declined resume and its live replacement before either is removed.
  const removals = keys.filter(key => rows.has(storedKey(key)));
  for (const key of removals) {
    const reason = compactVeto(state, key, { hasIntent: id => rows.has(storedKey(live(id))), receipt: taskId => state.replies[taskId] });
    if (reason !== undefined) throw new CompactVetoError(key, reason);
    const row = rows.get(storedKey(key))!;
    if (row.source === 'routine') throw new Error('H does not compact routine intents');
    if (row.conclusion === null) throw new Error('Only settled intents can be compacted');
  }
  // K4 compacts an intent with the execution of every generation (`ledger.ts` compact), so its earlier ones go with it (#975 D1).
  for (const key of removals) {
    await client.query('DELETE FROM intent_execution WHERE scope = $1 AND key = $2', [scopeKey, storedKey(key)]);
    await client.query('DELETE FROM intent WHERE scope = $1 AND key = $2', [scopeKey, storedKey(key)]);
  }
  await retire(client, scopeKey, 'intent', removals.map(intentIdentity));
  return { compactedIntents: present.length, alreadyCompactedIntents: turnIds.length - present.length };
}
