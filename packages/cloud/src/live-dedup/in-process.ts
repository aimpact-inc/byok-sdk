/**
 * Bounded process-local duplicate tracker for live-only inbound frames
 * (`task.progress` and plaintext `task.artifact`, ADR-0018).
 *
 * Scoped to the underlying `CloudStores` instance (via `bindLiveDedup`) with a
 * per-facade fallback for synthetic `TenantStores` objects so both HTTP
 * `POST /byok/messages` and direct `handleInboundEnvelope` callers share the
 * exact same duplicate suppression and observer semantics with zero database
 * writes while keeping `tenant-stores.ts` and handlers stateless.
 */
const LIVE_DEDUP_MAX_SCOPES = 4_096;
const LIVE_DEDUP_MAX_IDS_PER_SCOPE = 10_000;

export interface LiveEnvelopeDedup {
  checkAndRecord(scopeKey: string, envelopeId: string): boolean;
}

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

const liveDedupByOwner = new WeakMap<object, LiveEnvelopeDedup>();
const liveDedupByBound = new WeakMap<object, LiveEnvelopeDedup>();

export function bindLiveDedup(bound: object, owner: object): void {
  let dedup = liveDedupByOwner.get(owner);
  if (dedup === undefined) {
    dedup = new BoundedLiveEnvelopeDedup();
    liveDedupByOwner.set(owner, dedup);
  }
  liveDedupByBound.set(bound, dedup);
}

export function liveDedupFor(bound: object): LiveEnvelopeDedup {
  let dedup = liveDedupByBound.get(bound);
  if (dedup === undefined) {
    dedup = new BoundedLiveEnvelopeDedup();
    liveDedupByBound.set(bound, dedup);
  }
  return dedup;
}
