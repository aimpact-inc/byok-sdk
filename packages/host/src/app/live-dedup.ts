/** Knows again a message that the Host does not store (ADR-0018), as long as this process remembers it. */
const MOST_SCOPES = 4_096;
const MOST_IDS = 10_000;

export class LiveDedup {
  /** The scope that was used last is at the end. */
  readonly #scopes = new Map<string, Set<string>>();

  /** Whether this is the first message with this id in the scope. */
  isNew(scope: string, id: string): boolean {
    const ids = this.#scopes.get(scope) ?? new Set<string>();
    this.#scopes.delete(scope);
    this.#scopes.set(scope, ids);
    dropOldest(this.#scopes, MOST_SCOPES);
    if (ids.has(id)) return false;
    ids.add(id);
    dropOldest(ids, MOST_IDS);
    return true;
  }
}

function dropOldest<K>(kept: Map<K, unknown> | Set<K>, most: number): void {
  for (const key of kept.keys()) {
    if (kept.size <= most) return;
    kept.delete(key);
  }
}
