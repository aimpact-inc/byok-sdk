/**
 * Bounded process-local duplicate tracker for live-only inbound frames
 * (`task.progress` and plaintext `task.artifact`, ADR-0018).
 *
 * Isolating this in-process collection under `stores/in-process-*.ts` keeps
 * `tenant-stores.ts` and inbound handlers stateless while preserving duplicate
 * suppression and observer semantics with zero database writes.
 */
import type { LiveEnvelopeDedup } from '../coordination.js';

const LIVE_DEDUP_MAX_SCOPES = 4_096;
const LIVE_DEDUP_MAX_IDS_PER_SCOPE = 10_000;

class BoundedLiveEnvelopeDedup implements LiveEnvelopeDedup {
  readonly #scopes = new Map<string, Set<string>>();

  checkAndRecord(scopeKey: string, envelopeId: string): boolean {
    let ids = this.#scopes.get(scopeKey);
    if (ids !== undefined) {
      // Refresh scope recency.
      this.#scopes.delete(scopeKey);
      this.#scopes.set(scopeKey, ids);
      if (ids.has(envelopeId)) return true;
    } else {
      ids = new Set<string>();
      this.#scopes.set(scopeKey, ids);
      while (this.#scopes.size > LIVE_DEDUP_MAX_SCOPES) {
        const oldestScope = this.#scopes.keys().next().value;
        if (oldestScope === undefined) break;
        this.#scopes.delete(oldestScope);
      }
    }
    ids.add(envelopeId);
    while (ids.size > LIVE_DEDUP_MAX_IDS_PER_SCOPE) {
      const oldestId = ids.values().next().value;
      if (oldestId === undefined) break;
      ids.delete(oldestId);
    }
    return false;
  }
}

export function createInProcessLiveDedup(): LiveEnvelopeDedup {
  return new BoundedLiveEnvelopeDedup();
}
