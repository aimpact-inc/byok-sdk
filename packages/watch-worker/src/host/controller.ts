/**
 * Crash-safe hit-confirm-once bridge between `WatchInboxReader` and a Host's
 * general Bot turn-start API (`#3525`, ADR-059 D6/D7, ADR-0094 §2).
 *
 * Protocol:
 * 1. Persist unseen inbox hits + advance `watch_cursors` + freeze deterministic
 *    `(turn_key, turn_request)` onto `watch_hits` (`turn_committed = 0`) in one
 *    plugin SQLite transaction. Worker is NOT acked yet.
 * 2. Deliver every uncommitted group (`disposition = 'pending' AND turn_committed = 0`)
 *    through the injected narrow `WatchHostTurnPort.startBotTurn(...)` using the
 *    persisted `(turn_key, turn_request)` with `authority: 'bot'`.
 * 3. Mark `disposition = 'turn', turn_id, turn_committed = 1` in plugin SQLite.
 * 4. Only now resolve `ingestPage(...)`, allowing `WatchInboxReader` to send
 *    `POST /v1/inbox/ack { through }`.
 * 5. On boot/restart, `recover()` drains any uncommitted groups left behind by
 *    a prior crash before or alongside `WatchInboxReader.start()`.
 *
 * Never imports `@byok-sdk/bot-collaboration`: the Host injects the narrow port.
 */
import type { WatchCatalog, WatchInboxHit } from '../contract.js';
import type { WatchHitDisposition } from './rules.js';
import type { WatchPluginStore } from './store.js';

/** Narrow Host port injected into the watch plugin (zero coupling to `@byok-sdk/bot-collaboration`). */
export interface WatchHostTurnPort {
  /**
   * Starts an independent durable turn on the Bot's `main` thread with `authority: 'bot'` (bypassing input coalescing,
   * e.g. `BotCollaboration.input(key, request, { threadId: mainThreadId(botId), authority: 'bot', coalesce: false })`).
   * Must be idempotent on `(botId, key)` for identical `request` text and return the same `turnId` on replay.
   */
  startBotTurn(input: {
    readonly botId: string;
    readonly key: string;
    readonly request: string;
    readonly authority: 'bot';
  }): Promise<string>;
  /** Whether `botId` is active (exists, not archived, not suspended). */
  isBotActive(botId: string): boolean;
  /**
   * Optional lifecycle check (ADR-059 D8): whether a previously committed hit Turn is still open (unconcluded) on the Host.
   * When true for a watch's latest committed hit Turn, subsequent pending hit groups for that watch stay queued locally in
   * `watch_hits` until the open Turn settles and `recover()` runs.
   */
  isTurnOpen?(turnId: string): boolean;
  /**
   * Optional classifier for permanent Host turn-start refusals (e.g. Bot archived
   * or suspended between hit persistence and turn submission). When it returns a
   * terminal disposition, the group is abandoned instead of retrying forever.
   */
  classifyPermanentRefusal?(error: unknown): Exclude<WatchHitDisposition, 'pending' | 'awaiting_write' | 'turn'> | undefined;
}

export interface WatchHitControllerOptions {
  readonly store: WatchPluginStore;
  readonly catalog: WatchCatalog;
  readonly host: WatchHostTurnPort;
  readonly now?: () => number;
}

export interface WatchHitController {
  /**
   * Persist one inbox page, deliver eligible pending turns, and return `{ added, ackThrough }` where
   * `ackThrough` is the highest contiguous sequence safe to acknowledge to the Worker (`F1`).
   * Pass directly to `createWatchInboxReader({ commit: hits => controller.ingestPage(bindingId, hits) })`.
   */
  ingestPage(bindingId: string, hits: readonly WatchInboxHit[]): Promise<{ readonly added: number; readonly ackThrough: number }>;
  /** Drain any uncommitted pending hits left by an interrupted process or open-turn hold. Returns turns committed. */
  recover(): Promise<number>;
  /** Highest contiguous sequence safe to acknowledge to the Worker for `(bindingId, generation)`. */
  contiguousAckThrough(bindingId: string, generation: number): number;
  /** Stamp `acked_at` on hits confirmed deleted by `POST /v1/inbox/ack`. */
  markAcked(bindingId: string, generation: number, through: number): number;
}

export function createWatchHitController(options: WatchHitControllerOptions): WatchHitController {
  const { store, catalog, host } = options;
  const now = options.now ?? Date.now;
  let queue: Promise<unknown> = Promise.resolve();

  function serial<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work);
    queue = run.catch(() => {});
    return run;
  }

  async function drainPendingInternal(): Promise<number> {
    const pending = store.pendingTurnGroups();
    let committed = 0;
    const busyWatches = new Set<string>();
    const deferredWriteScopes = new Set<string>();
    for (const group of pending) {
      if (busyWatches.has(group.watchId)) continue;
      const writeScopeKey = `${group.bindingId ?? ''}:${group.generation ?? 0}:${group.watchId}`;
      if (!group.attemptStarted && deferredWriteScopes.has(writeScopeKey)) continue;
      // F5: before the first Host admission attempt, revalidate against current watch_settings & Bot state (ADR-059 D7).
      // If Host admission was already attempted before a crash (`attemptStarted === true`), preserve idempotent replay
      // so an already-created Host Turn is reconciled locally rather than silently abandoned.
      if (!group.attemptStarted) {
        // R2 & GK-003: defer unattempted hits while a config write for this watch on the same (bindingId, generation)
        // is still awaiting Worker /v1/status reconciliation, keeping them unacked per F1 without blocking other bindings/generations.
        if (store.pendingWrite(group.watchId, group.bindingId, group.generation) !== undefined) {
          deferredWriteScopes.add(writeScopeKey);
          continue;
        }
        const watch = store.watch(group.watchId);
        const stale: Exclude<WatchHitDisposition, 'pending' | 'awaiting_write' | 'turn'> | undefined = !watch
          ? 'unknown_watch'
          : watch.state === 'removed'
            ? 'removed'
            : group.version !== watch.version
              ? 'superseded'
              : watch.state === 'paused'
                ? 'paused'
                : !host.isBotActive(watch.botId)
                  ? 'bot_inactive'
                  : undefined;
        if (stale !== undefined) {
          store.abandonTurnGroup(group.turnKey, stale);
          continue;
        }
      }
      if (host.isTurnOpen) {
        const latestTurnId = store.latestHitTurnId(group.watchId);
        if (latestTurnId !== undefined && host.isTurnOpen(latestTurnId)) {
          busyWatches.add(group.watchId);
          continue;
        }
      }
      store.markTurnAttemptStarted(group.turnKey);
      let turnId: string;
      try {
        turnId = await host.startBotTurn({
          botId: group.botId,
          key: group.turnKey,
          request: group.turnRequest,
          authority: 'bot',
        });
      } catch (error) {
        const terminal = host.classifyPermanentRefusal?.(error);
        if (terminal !== undefined) {
          store.abandonTurnGroup(group.turnKey, terminal);
          continue;
        }
        throw error;
      }
      store.commitTurnGroup(group.turnKey, turnId);
      committed += 1;
      if (host.isTurnOpen) busyWatches.add(group.watchId);
    }
    return committed;
  }

  return {
    ingestPage(bindingId, hits) {
      return serial(async () => {
        const { added } = store.recordInboxPage(bindingId, hits, {
          catalog,
          isBotActive: botId => host.isBotActive(botId),
          now: now(),
        });
        await drainPendingInternal();
        const generation = hits[0]?.generation;
        const pageLastSeq = hits.length > 0 ? hits[hits.length - 1]!.seq : 0;
        const ackThrough = generation === undefined
          ? 0
          : Math.min(store.contiguousCommittedSeq(bindingId, generation), pageLastSeq);
        return { added, ackThrough };
      });
    },
    recover() {
      return serial(() => drainPendingInternal());
    },
    contiguousAckThrough(bindingId, generation) {
      return store.contiguousCommittedSeq(bindingId, generation);
    },
    markAcked(bindingId, generation, through) {
      return store.markAcked(bindingId, generation, through, now());
    },
  };
}
