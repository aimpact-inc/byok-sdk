import { checkWatchCatalog, type WatchCatalog, type WatchConfig, type WatchDryRunResult } from '@byok-sdk/protocol/watch';
import { project, type LedgerState } from '@byok-sdk/server/execution-core';
import { intentFor, stateOf, type Card } from './model.js';
import { intentRows } from './intents.js';
import { closeThread } from './rules/thread-actions.js';
import { applyWatchCard, isWatchAction, WATCH_TOPOLOGY_UNSUPPORTED, type WatchContext, type WatchFacts } from './rules/watches.js';

/**
 * The Host side of watches (ADR-059) for a Topology L Host. The Host owns the Worker binding: it reads the inbox outbound with
 * `@byok-sdk/watch-worker/inbox`, hands each page to `recordWatchHits` before it acks, and runs every Cloudflare write through
 * its custody role. K8 holds the watch rows, the hit Turns and the cards.
 */
export interface WatchOptions {
  /** The data-source catalog of the template this Host ships. Construction checks it with `checkWatchCatalog`. */
  catalog: WatchCatalog;
  /**
   * The Host's current facts: connection, secret states and the last validated `/v1/status`. K8 reads them once per sync,
   * at each outcome and at each `threadStatus`, and never stores them. Synchronous: the Host keeps them in memory.
   */
  facts(): WatchFacts;
  /**
   * The Host's own confirmable actions that use the Cloudflare connection, such as a data-secret write. A Bot outside
   * `facts().bots` is offered none of them. Each must be a branch the Host's offer can declare, never a `watch_*` one.
   */
  hostBranches: readonly string[];
  /**
   * One dry run on the bound Worker (`WatchInboxReader.dryRun`) for a `watch_create` or `watch_update` proposal (D9). A
   * rejection with a `code` records `watch_dry_run_failed:<code>`; one without records `watch_dry_run_failed:watch_unreachable`.
   */
  dryRun(config: WatchConfig, signal: AbortSignal): Promise<WatchDryRunResult>;
  /** How long a dry run may take before it counts as failed. Default 30_000. */
  dryRunTimeoutMs?: number;
}
/** The checked options. */
export function watchOptions(options: WatchOptions): WatchOptions {
  checkWatchCatalog(options.catalog);
  if (!Array.isArray(options.hostBranches) || options.hostBranches.some(action => typeof action !== 'string' || isWatchAction(action))) {
    throw new Error('Watch hostBranches are Host action names, never watch_* branches');
  }
  const timeout = options.dryRunTimeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error('Invalid watch dry run timeout');
  return { ...options, catalog: structuredClone(options.catalog), hostBranches: [...options.hostBranches], dryRunTimeoutMs: timeout };
}
/** The context of one read: the catalog with the facts of this moment. */
export function watchContext(options: WatchOptions | undefined): WatchContext | undefined {
  if (!options) return undefined;
  const facts = options.facts();
  if (facts.connection === 'unsupported') throw new Error(`${WATCH_TOPOLOGY_UNSUPPORTED}: a Topology L Host never reports the connection unsupported`);
  return { ...facts, catalog: options.catalog, hostBranches: options.hostBranches };
}

/**
 * D4a in a card settle transaction: a removed watch's thread closes, and the unsubmitted K4 intents of its queued Turns are
 * cancelled as the sync step cancels one.
 */
export function closeThreadInLedger(s: LedgerState, threadId: string, now: number): void {
  const state = stateOf(s.application), intents = intentRows(s);
  const submitted = (turnId: string) => { const intent = intentFor(s, turnId); return !!intent && !(intent.phase === 'queued' && intent.attempts === 0); };
  const { cancel } = closeThread(state, threadId, now, { intent: id => intents.intent(id), submitted }, (key, value) => project(s, key, value), false);
  for (const key of cancel) intentFor(s, key)!.cancelReason = 'cancelled';
}
/** D9: a settled watch card writes its watch row in the settle transaction. */
export function settleWatchCardInLedger(s: LedgerState, card: Card, now: number): void {
  applyWatchCard(stateOf(s.application), card, now, (key, value) => project(s, key, value), threadId => closeThreadInLedger(s, threadId, now));
}
