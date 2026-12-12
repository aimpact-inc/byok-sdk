import { turnForIntent, type AcceptedReply, type Turn } from './turn.js';

/** The collaboration rows that the compact veto reads. */
export interface CompactState {
  readonly turns: Readonly<Record<string, Turn>>;
  readonly replies: Readonly<Record<string, AcceptedReply>>;
  /** The dreams that K8 has not closed, by occurrence key. */
  readonly dreams?: { readonly open: Readonly<Record<string, unknown>> };
}
/** The store facts that the compact veto reads. */
export interface CompactFacts {
  /** The Turn has an intent. */
  hasIntent(turnId: string): boolean;
  /** The receipt that the store keeps for the replay of the task's accepted Agent message. */
  receipt(taskId: string): { readonly messageId: string; readonly contentHash: string } | undefined;
}

/** The occurrence key that an intent key names. K4 `occurrenceIntentKey` owns the format, and a rule cannot import the K4 root entry. */
const occurrenceOf = (key: string) => key.startsWith('occurrence:') ? key.slice('occurrence:'.length) : undefined;

/**
 * Refuses compaction of a Turn's intent with a reason, or allows it with `undefined` (#816, #793 S8).
 * K8 keeps both the initial intent and the fresh replacement until the Turn and its readers settle.
 * A dream intent has no Turn, and K8 reads it until the sync closes the dream, or the next dream repeats the window (#1490).
 * Any other key without a Turn, for example a Host job, is not a K8 key. L's K4 veto and H's compaction both run this rule.
 */
export function compactVeto(state: CompactState, intentKey: string, facts: CompactFacts): string | undefined {
  const occurrence = occurrenceOf(intentKey);
  if (occurrence !== undefined && state.dreams && Object.hasOwn(state.dreams.open, occurrence)) return 'The dream result is not synced';
  const turn = turnForIntent(state.turns, intentKey);
  if (!turn) return undefined;
  const key = turn.id;
  // A Turn without an intent, for example one that ended before promotion, has no result left to report.
  if (!turn.conclusion || facts.hasIntent(key) && !turn.reported) return 'The Turn is not concluded and reported';
  // A receipt is settled when the store holds it for message replay.
  for (const [taskId, reply] of Object.entries(state.replies)) {
    if (reply.turnId !== key) continue;
    const receipt = facts.receipt(taskId);
    if (receipt?.messageId !== reply.messageId || receipt.contentHash !== reply.contentHash) {
      return 'The reply receipt of the Turn is not settled';
    }
  }
  return undefined;
}
