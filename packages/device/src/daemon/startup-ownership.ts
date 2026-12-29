import type { AbortedStart } from './runtime-start.js';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import { isRuntimeDisposalFailure } from '@byok-sdk/platform/internal';

/** One startup ownership entry retained after a failed disposal attempt (T36). */
export interface StuckStartupRecord {
  readonly taskId: string;
  readonly runtimeId: string;
  readonly stage: string;
  readonly reason: string;
  readonly retainedSince: string;
  readonly retries: number;
}

/** Resources owned by startup until synchronous transfer to an active task. */
export interface StartupOwner {
  runtimeId: string;
  dispose: () => Promise<void>;
  settle?: () => Promise<void>;
  /** Runs only after `!abortedStart?.running()` and `dispose()` confirm worker stop, before `awaitTerminalCommit`. */
  settleAfterDispose?: () => Promise<void>;
  release: () => Promise<void>;
  abortedStart?: AbortedStart;
}

interface StartupOwnershipDeps {
  isOfferInFlight(taskId: string): boolean;
  allowRetry(): boolean;
  awaitTerminalCommit(taskId: string): Promise<void> | undefined;
  onRegistered(taskId: string): void;
  onDisposed(taskId: string): void | Promise<void>;
  onDisposalFailure(taskId: string, runtimeId: string, failure: RuntimeDisposalFailure): void;
}

/** One owner map, one disposal attempt per task, and one retry timer. */
export class StartupOwnership {
  private readonly owners = new Map<string, StartupOwner>();
  private readonly disposals = new Map<string, Promise<boolean>>();
  private readonly stuck = new Map<string, StuckStartupRecord>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: StartupOwnershipDeps) {}

  get count(): number { return this.owners.size; }

  has(taskId: string): boolean { return this.owners.has(taskId); }

  stuckRecords(): readonly StuckStartupRecord[] {
    return Object.freeze([...this.stuck.values()]);
  }

  register(taskId: string, owner: StartupOwner): void {
    this.owners.set(taskId, owner);
    this.deps.onRegistered(taskId);
  }

  /** The caller registers the active task on the same synchronous path. */
  transferToActive(taskId: string): void {
    this.owners.delete(taskId);
    this.stuck.delete(taskId);
  }

  stopRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  dispose(taskId: string): Promise<boolean> {
    const existing = this.disposals.get(taskId);
    if (existing) return existing;
    const attempt = this.disposeOnce(taskId).finally(() => this.disposals.delete(taskId));
    this.disposals.set(taskId, attempt);
    return attempt;
  }

  /** TaskRunner must first wait for offer settlements and active task cleanup. */
  async disposeAll(): Promise<void> {
    for (const [taskId, owner] of this.owners) {
      await owner.abortedStart?.settled;
      if (!await this.dispose(taskId)) throw new RuntimeDisposalFailure({
        stage: 'quiescence', reason: 'startup runtime ownership remains quarantined',
      });
    }
  }

  private async disposeOnce(taskId: string): Promise<boolean> {
    const owner = this.owners.get(taskId);
    if (!owner) return true;
    let disposed = false;
    try {
      await owner.settle?.();
      // A pending start has not returned its owner. A grace timeout alone
      // does not prove cleanup: dispose must still return its real receipt.
      if (!owner.abortedStart?.running()) {
        await owner.dispose();
        await owner.settleAfterDispose?.();
        await this.deps.awaitTerminalCommit(taskId);
        await owner.release();
        disposed = true;
      }
    } catch (caught) {
      const failure = isRuntimeDisposalFailure(caught) ? caught : new RuntimeDisposalFailure({
        stage: 'quiescence', reason: 'startup runtime disposal has not been confirmed',
      }, { cause: caught });
      const prior = this.stuck.get(taskId);
      this.stuck.set(taskId, Object.freeze({
        taskId,
        runtimeId: owner.runtimeId,
        stage: failure.stage,
        reason: failure.message,
        retainedSince: prior?.retainedSince ?? new Date().toISOString(),
        retries: (prior?.retries ?? 0) + 1,
      }));
      this.deps.onDisposalFailure(taskId, owner.runtimeId, failure);
      console.error(
        `[byok/client] startup ownership retained for ${taskId}: runtime=${owner.runtimeId} stage=${failure.stage} reasonBytes=${Buffer.byteLength(failure.message, 'utf8')}`,
      );
    }
    if (!disposed) {
      this.armRetry();
      return false;
    }
    if (this.owners.get(taskId) === owner) this.owners.delete(taskId);
    this.stuck.delete(taskId);
    await this.deps.onDisposed(taskId);
    return true;
  }

  private armRetry(): void {
    if (this.retryTimer || !this.deps.allowRetry()) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      for (const taskId of this.owners.keys()) {
        if (!this.deps.isOfferInFlight(taskId)) void this.dispose(taskId);
      }
    }, 1_000);
    this.retryTimer.unref?.();
  }
}
