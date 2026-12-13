/**
 * Linearization fence between phone revocation and Host mutation commits
 * (ADR-0079 D3/D4, #3091). When a revocation wins a race, pending writes from
 * that phone fail closed before touching HostStore, K8 ledger, or server task
 * approvals, while unaffected local desktop/Bot work continues uninterrupted.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export class PhoneRevokedError extends Error {
  readonly code = 'phone_revoked';
  constructor(message = 'Phone pairing was revoked') {
    super(message);
    this.name = 'PhoneRevokedError';
  }
}

interface CommitFenceContext {
  readonly phoneId: string;
  readonly signal: AbortSignal;
  readonly coordinator: PhoneCommitCoordinator;
  /**
   * Set once the owner's K8 ledger command commits synchronously so subsequent
   * background `BotCollaboration.process()` work on other tasks is never disrupted
   * if the phone disconnects or is revoked afterward.
   */
  ledgerCommitted: boolean;
  assertAuthorized(): void;
}

const commitFenceStorage = new AsyncLocalStorage<CommitFenceContext>();

export class PhoneCommitCoordinator {
  readonly #fenced = new Set<string>();
  readonly #controllers = new Map<string, Set<AbortController>>();
  readonly #activeLocalCommits = new Map<string, Set<Promise<unknown>>>();

  isFenced(phoneId: string): boolean {
    return this.#fenced.has(phoneId);
  }

  markRevoked(phoneIds: readonly string[]): void {
    for (const phoneId of phoneIds) {
      this.#fenced.add(phoneId);
    }
  }

  registerSessionController(phoneId: string, controller: AbortController): () => void {
    if (this.#fenced.has(phoneId)) {
      controller.abort(new PhoneRevokedError());
      return () => {};
    }
    let set = this.#controllers.get(phoneId);
    if (set === undefined) {
      set = new Set();
      this.#controllers.set(phoneId, set);
    }
    set.add(controller);
    return () => {
      const current = this.#controllers.get(phoneId);
      if (current === undefined) return;
      current.delete(controller);
      if (current.size === 0) this.#controllers.delete(phoneId);
    };
  }

  /**
   * Synchronously fences `phoneId` and aborts all active session calls, then awaits
   * any already-entered local SQLite/file commit slot for `phoneId`. Never waits on
   * slow handlers or Bot turns that have not reached their commit boundary.
   */
  async beginRevocation(phoneId: string): Promise<void> {
    this.#fenced.add(phoneId);
    const controllers = this.#controllers.get(phoneId);
    if (controllers !== undefined) {
      for (const controller of [...controllers]) {
        controller.abort(new PhoneRevokedError());
      }
    }
    const inflight = this.#activeLocalCommits.get(phoneId);
    if (inflight !== undefined && inflight.size > 0) {
      await Promise.allSettled([...inflight]);
    }
  }

  runCall<T>(phoneId: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    if (this.#fenced.has(phoneId) || signal.aborted) {
      return Promise.reject(new PhoneRevokedError());
    }
    const ctx: CommitFenceContext = {
      phoneId,
      signal,
      coordinator: this,
      ledgerCommitted: false,
      assertAuthorized: () => {
        if (this.#fenced.has(phoneId) || signal.aborted) {
          throw new PhoneRevokedError();
        }
      },
    };
    return commitFenceStorage.run(ctx, fn);
  }

  trackLocalCommit<T>(phoneId: string, assertAuthorized: () => void, fn: () => Promise<T> | T): Promise<T> {
    assertAuthorized();
    let set = this.#activeLocalCommits.get(phoneId);
    if (set === undefined) {
      set = new Set();
      this.#activeLocalCommits.set(phoneId, set);
    }
    const work = Promise.resolve().then(() => {
      assertAuthorized();
      return fn();
    });
    set.add(work);
    return work.finally(() => {
      const current = this.#activeLocalCommits.get(phoneId);
      if (current !== undefined) {
        current.delete(work);
        if (current.size === 0) this.#activeLocalCommits.delete(phoneId);
      }
    });
  }
}

/**
 * Throws `PhoneRevokedError` if the current async context belongs to a phone call
 * whose pairing was revoked or session was aborted. No-op for local desktop or Bot work.
 */
export function assertPhoneCommitAuthorized(): void {
  commitFenceStorage.getStore()?.assertAuthorized();
}

/**
 * Serializes a short local commit (such as `server.tasks.approve` / `allowTool`) with
 * `beginRevocation` when running on behalf of a phone session.
 */
export function runLocalCommitUnderPhoneFence<T>(fn: () => Promise<T> | T): Promise<T> {
  const ctx = commitFenceStorage.getStore();
  if (ctx === undefined) return Promise.resolve().then(fn);
  return ctx.coordinator.trackLocalCommit(ctx.phoneId, ctx.assertAuthorized, fn);
}

/**
 * Guards the synchronous K8 `HostLedger.transaction` for the initial owner command
 * of a phone session without blocking follow-on background Bot passes.
 */
export function guardPhoneLedgerTransaction<T>(fn: () => T): T {
  const ctx = commitFenceStorage.getStore();
  if (ctx === undefined || ctx.ledgerCommitted) return fn();
  ctx.assertAuthorized();
  const result = fn();
  ctx.ledgerCommitted = true;
  return result;
}
