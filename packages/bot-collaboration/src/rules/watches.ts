import { BOT_WATCH_MAX, checkWatchConfig, checkWatchPushFanout, projectWatchUsage, WATCH_ACTIONS, WATCH_ROUTES, watchDraftSchemas, type WatchAction,
  type WatchCatalog, type WatchCondition, type WatchConfig, type WatchDryRunResult, type WatchHealth, type WatchInboxHit, type WatchPullConfig,
  type WatchRunStatus, type WatchSourceDescriptor, type WatchUsageProjection } from '@byok-sdk/protocol/watch';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import { addTurn, json, type Card, type Json, type Publish, type Rejection, type Turn, type TurnsState } from './turn.js';
import { addThread, threadTitle, type ThreadsState } from './threads.js';
import type { ConfirmableSpec } from './schema.js';
import { applyStandingRule, type MatchStandingRule } from './standing-rules.js';

/**
 * K8 watches as pure rules (ADR-059). A watch is a K8 record, not a K4 routine (D1): its check calendar lives only in the
 * user's Worker, and K8 holds the configuration's authority. A hit enters K8 only through `recordWatchHits` (D13) and
 * becomes a `watch` Turn in the watch's standing thread that can reply, ask the owner, or open an analysis thread (D7).
 */

/** The ContextPack connection states (D9). `unsupported`: a Topology H Host (D6). */
export type WatchConnection = 'none' | 'connected' | 'upgrade_needed' | 'unsupported';
/** Where a data-source secret is (D9): only `in_worker` lets a create or update run its dry run. */
export type WatchSecretState = 'in_worker' | 'in_custody' | 'missing';
export type WatchState = 'active' | 'paused' | 'removed';

/** One watch. `config` is the current version's; a change is a new version (D1). */
export interface Watch {
  id: string; botId: string; threadId: string; version: number; config: WatchConfig; state: WatchState; createdAt: number;
}
/**
 * One hit the Host committed (D1, D6) that still waits for its Turn or sits in an open one. Its identity is
 * `(bindingId, generation, seq)`. A row leaves the ledger when its Turn ends or when it gets no Turn at all; the
 * `watch-hit:<id>` projection is the lasting record, and the per-generation cursor keeps the dedupe.
 */
export interface WatchHit extends Omit<WatchInboxHit, 'previous'> {
  id: string; bindingId: string; previous?: number;
  /** The `watch` Turn that reports it. Absent: it waits for the watch's open Turn to end. */
  turnId?: string;
}
/** Why a committed hit starts no Turn (D7). */
export type WatchHitDisposition = 'turn' | 'pending' | 'superseded' | 'removed' | 'paused' | 'unknown_watch' | 'bot_inactive';
/** A `watch_create` or `watch_update` proposal waiting for its dry run (D9). Its card id is fixed already. */
export interface WatchCheck {
  id: string; turnId: string; taskId: string; action: 'watch_create' | 'watch_update'; summary: string; draft: Json;
  watchId: string; version: number; config: WatchConfig;
}
export interface WatchPullPreview {
  value: number; asOf: number; checkedAt: number; satisfied: boolean; nextCheckAt: number | null; usage: WatchUsageProjection;
}
export interface WatchPushPreview {
  pushPath: string; vendor: string; usage: WatchUsageProjection;
}
export type WatchCardPreview = WatchPullPreview | WatchPushPreview;
/** What a confirmed watch card makes the connector write: the Worker copy of `(watchId, version)` (D1). */
export interface WatchCard {
  watchId: string; version: number; config: WatchConfig; state: WatchState;
  /** The watch's standing thread: the card result links to it (D9). */
  threadId: string;
  /** Create and update: pull dry-run + usage estimate (ADR-059 D9/D10), or push endpoint path + usage disclaimer (ADR-063 O3). */
  preview?: WatchCardPreview;
}
export interface WatchesState {
  rows: Record<string, Watch>;
  hits: Record<string, WatchHit>;
  checks: Record<string, WatchCheck>;
  /** The highest committed seq of each `bindingId:generation`: a hit at or below it is a resend (D6). */
  cursors: Record<string, number>;
}
export interface WatchStateRows extends TurnsState, ThreadsState {
  watches?: WatchesState; cards: Record<string, Card>; rejected: Rejection[];
  team: { bots: Readonly<Record<string, { readonly archived: boolean; readonly participation?: 'suspended' }>> };
}
export function watchesOf(state: { watches?: WatchesState }): WatchesState {
  return state.watches ??= { rows: {}, hits: {}, checks: {}, cursors: {} };
}

/**
 * The Host's watch facts, read once per sync (D9). `status` is the last validated `/v1/status`; its times are facts passed
 * in, never stored (D7).
 */
export interface WatchFacts {
  readonly connection: WatchConnection;
  /**
   * The Bots the owner lets use the Cloudflare connection (the per-Bot connector switch). Any other Bot sees a Host
   * without watches: no guidance, no `watches` section, no `watch_*` branch and none of the Host's `hostBranches`. A hit
   * Turn of a watch it already has still runs (D7).
   */
  readonly bots: readonly string[];
  readonly secrets: Readonly<Record<string, WatchSecretState>>;
  readonly status?: { readonly readAt: number; readonly watches: readonly WatchRunStatus[] };
}
/** The facts with the catalog that matches the Host's template, and the Host's own branches that use the connection. */
export interface WatchContext extends WatchFacts { readonly catalog: WatchCatalog; readonly hostBranches: readonly string[] }

/** The watch context one Bot's Turn sees: none when the owner has not let the Bot use watches, except on a hit Turn. */
export function botWatchContext(context: WatchContext | undefined, botId: string, turn?: Pick<Turn, 'source'>): WatchContext | undefined {
  return context && (turn?.source === 'watch' || context.bots.includes(botId)) ? context : undefined;
}

/** A refused watch action. The rejected action records `reason`, which is the code with its detail. */
export class WatchError extends Error {
  constructor(readonly code: WatchErrorCode, readonly reason: string = code) { super(reason); this.name = 'WatchError'; }
}
export type WatchErrorCode = 'watch_not_connected' | 'watch_not_enabled' | 'watch_upgrade_needed' | 'watch_topology_unsupported' | 'watch_not_found' | 'watch_limit'
  | 'watch_push_fanout_limit' | 'watch_state' | 'watch_secret_missing' | 'watch_dry_run_failed' | 'watch_open' | 'watch_config_invalid' | 'watch_source_unknown'
  | 'watch_params_invalid' | 'watch_every_invalid' | 'watch_window_invalid';
/** The code a Topology H Host refuses with (D6). */
export const WATCH_TOPOLOGY_UNSUPPORTED = 'watch_topology_unsupported';

/** The standing thread of a watch (D1). */
export function watchThreadId(botId: string, watchId: string): string { return hash(['thread', 'watch', botId, watchId]); }
/** A Host-made watch id: 64 hex characters, inside the protocol's id bound. */
export function newWatchId(cardId: string): string { return hash(['watch', cardId]); }
/** The ledger id of one hit: its `(bindingId, generation, seq)` identity (D1). */
export function watchHitId(bindingId: string, generation: number, seq: number): string { return hash(['watch-hit', bindingId, generation, seq]); }
export function isWatchAction(action: string): action is WatchAction { return (WATCH_ACTIONS as readonly string[]).includes(action); }

/** A Bot's watches that are not removed. */
export function liveWatches(state: { watches?: WatchesState }, botId: string): Watch[] {
  return Object.values(state.watches?.rows ?? {}).filter(row => row.botId === botId && row.state !== 'removed');
}

/**
 * The `watch_*` branches of a Turn (D9): only while connected, never on a `watch` Turn, with this Bot's watch ids as the enum.
 */
/** ADR-058 D4: the run deadline of every `watch_*` branch, one Worker admin write through custody. */
export const WATCH_RUN_DEADLINE_MS = 60_000;
export function watchBranches(state: { watches?: WatchesState }, botId: string, context: WatchContext | undefined, turn?: Pick<Turn, 'source'>): ConfirmableSpec[] {
  if (context?.connection !== 'connected' || turn?.source === 'watch') return [];
  return watchDraftSchemas(context.catalog, liveWatches(state, botId).map(row => row.id)).map(branch => ({ ...branch, runDeadlineMs: WATCH_RUN_DEADLINE_MS }));
}

function connected(context: WatchContext | undefined): WatchContext {
  if (!context || context.connection === 'none') throw new WatchError('watch_not_connected');
  if (context.connection === 'unsupported') throw new WatchError('watch_topology_unsupported');
  if (context.connection === 'upgrade_needed') throw new WatchError('watch_upgrade_needed');
  return context;
}
function ownWatch(state: { watches?: WatchesState }, botId: string, watchId: unknown): Watch {
  const row = typeof watchId === 'string' && state.watches && Object.hasOwn(state.watches.rows, watchId) ? state.watches.rows[watchId] : undefined;
  if (!row || row.botId !== botId || row.state === 'removed') throw new WatchError('watch_not_found');
  return row;
}
/** Checks a config with the one validator (D3) and the source's secrets (D9). */
function checkedConfig(config: unknown, context: WatchContext): { config: WatchConfig; source: WatchSourceDescriptor } {
  const check = checkWatchConfig(config, context.catalog);
  if (!check.ok) throw new WatchError(check.code, `${check.code}: ${check.message}`);
  for (const name of check.source.secrets) {
    if (context.secrets[name] !== 'in_worker') throw new WatchError('watch_secret_missing', `watch_secret_missing:${name}`);
  }
  return check;
}
/** Create proposals still in flight for a Bot: dry runs and undecided or running cards. They count against the limit. */
function pendingCreates(state: WatchStateRows, botId: string): number {
  const checks = Object.values(watchesOf(state).checks).filter(check => check.action === 'watch_create' && state.turns[check.turnId]?.botId === botId);
  const cards = Object.values(state.cards).filter(card => card.watch && card.action.action === 'watch_create' && !card.conclusion
    && (card.state === 'pending' || card.state === 'confirmed') && state.turns[card.turnId]?.botId === botId);
  return checks.length + cards.length;
}

const isPullConfig = (config: WatchConfig): config is WatchPullConfig => config.every !== undefined;

const samePushTarget = (a: Pick<WatchConfig, 'source'>, b: Pick<WatchConfig, 'source'>): boolean =>
  a.source.id === b.source.id
  && Object.keys(a.source.params).length === Object.keys(b.source.params).length
  && Object.entries(a.source.params).every(([name, value]) => b.source.params[name] === value);

/** Enforces `WATCH_PUSH_FANOUT_MAX` across distinct watch ids in live rows, checks and active cards (ADR-063 O7). */
function enforcePushFanout(
  state: WatchStateRows,
  target: WatchConfig,
  excludeWatchId: string,
  options: { readonly confirmedCardsOnly?: boolean; readonly excludeCardId?: string } = {},
): void {
  const peers = new Map<string, WatchConfig>();
  const record = (watchId: string, config: WatchConfig) => {
    if (watchId !== excludeWatchId && (!peers.has(watchId) || samePushTarget(config, target))) {
      peers.set(watchId, config);
    }
  };
  for (const row of Object.values(watchesOf(state).rows)) {
    if (row.state !== 'removed') record(row.id, row.config);
  }
  if (!options.confirmedCardsOnly) {
    for (const check of Object.values(watchesOf(state).checks)) record(check.watchId, check.config);
  }
  for (const card of Object.values(state.cards)) {
    if (
      card.id !== options.excludeCardId
      && card.watch
      && !card.conclusion
      && card.watch.state !== 'removed'
      && (options.confirmedCardsOnly ? card.state === 'confirmed' : card.state === 'pending' || card.state === 'confirmed')
    ) {
      record(card.watch.watchId, card.watch.config);
    }
  }
  if (checkWatchPushFanout(target, peers.values()) !== null) throw new WatchError('watch_push_fanout_limit');
}

/**
 * ADR-059 D9, ADR-063 O3/O7: the Host's step for one `watch_*` outcome item, inside the outcome transaction. A pull create
 * or update passes the config check, the Bot limit and the secret check here, and waits as a `WatchCheck` for its dry run.
 * A signed-push create or update checks `WATCH_PUSH_FANOUT_MAX`, skips dry run and becomes a card at once. Pause, resume and
 * remove become a card at once. Throws `WatchError` to refuse; the outcome records it as a rejected action.
 */
export function proposeWatch(state: WatchStateRows, turn: Turn, taskId: string, index: number, item: { action: string; summary: string; draft: Json },
  context: WatchContext | undefined, now: number, publish: Publish, matchStandingRule?: MatchStandingRule): Card | undefined {
  const ctx = connected(context);
  if (!ctx.bots.includes(turn.botId)) throw new WatchError('watch_not_enabled');
  const id = hash([taskId, 'confirmable_action', index]);
  const draft = (item.draft ?? {}) as { watchId?: unknown; config?: unknown };
  if (item.action === 'watch_create' || item.action === 'watch_update') {
    const { config, source } = checkedConfig(draft.config, ctx);
    let watchId: string, version: number;
    if (item.action === 'watch_create') {
      if (liveWatches(state, turn.botId).length + pendingCreates(state, turn.botId) >= BOT_WATCH_MAX) throw new WatchError('watch_limit');
      watchId = newWatchId(id); version = 1;
    } else {
      const row = ownWatch(state, turn.botId, draft.watchId);
      watchId = row.id; version = row.version + 1;
    }
    if (source.channel.mode === 'signed_vendor_push') {
      enforcePushFanout(state, config, watchId);
      const usage = watchUsage(state, ctx.catalog, watchId, config);
      return stageWatchCard(state, turn.botId, {
        id, turnId: turn.id, action: { action: item.action, summary: item.summary, draft: item.draft }, state: 'pending',
        expiresAt: now + 86_400_000,
        watch: {
          watchId, version, config, state: 'active', threadId: watchThreadId(turn.botId, watchId),
          preview: { pushPath: `${WATCH_ROUTES.push}/${source.id}`, vendor: source.channel.vendor, usage },
        },
      }, now, publish, matchStandingRule);
    }
    watchesOf(state).checks[id] = { id, turnId: turn.id, taskId, action: item.action, summary: item.summary, draft: item.draft, watchId, version, config };
    return undefined;
  }
  const row = ownWatch(state, turn.botId, draft.watchId);
  const target: WatchState = item.action === 'watch_pause' ? 'paused' : item.action === 'watch_resume' ? 'active' : 'removed';
  if (target !== 'removed' && row.state === target) throw new WatchError('watch_state', `watch_state: the watch is already ${target}`);
  return stageWatchCard(state, turn.botId, { id, turnId: turn.id, action: { action: item.action, summary: item.summary, draft: item.draft }, state: 'pending', expiresAt: now + 86_400_000,
    watch: { watchId: row.id, version: row.version, config: row.config, state: target, threadId: row.threadId } }, now, publish, matchStandingRule);
}
function stageWatchCard(
  state: WatchStateRows,
  botId: string,
  card: Card,
  now: number,
  publish: Publish,
  matchStandingRule?: MatchStandingRule,
): Card {
  if (matchStandingRule) {
    const bot = state.team.bots[botId];
    if (bot && !bot.archived && bot.participation !== 'suspended') {
      try {
        admitWatchDecision(state, card);
        applyStandingRule(card, botId, matchStandingRule, now);
      } catch (error) {
        if (!(error instanceof WatchError)) throw error;
      }
    }
  }
  return addCard(state, card, publish);
}
function addCard(state: WatchStateRows, card: Card, publish: Publish): Card {
  state.cards[card.id] = card;
  publish(`card:${card.id}`, json(card));
  return card;
}

/** The usage estimate of the whole Worker with `config` as the version of `watchId` (D10). */
export function watchUsage(state: { watches?: WatchesState }, catalog: WatchCatalog, watchId: string, config: WatchConfig): WatchUsageProjection {
  const others = Object.values(state.watches?.rows ?? {}).filter(row => row.id !== watchId && row.state === 'active').map(row => row.config);
  return projectWatchUsage([...others, config], catalog);
}

/**
 * D9: the result of one dry run. Success makes the card, with the reading and the usage estimate. A failure, or a state that
 * changed since the proposal, records the rejected action `watch_dry_run_failed:<code>` in the proposing Turn's thread, so
 * the next Turn there sees it. Returns the card, or undefined when refused.
 */
export function settleWatchCheck(state: WatchStateRows, checkId: string, result: WatchDryRunResult | { readonly ok: false; readonly code: string },
  context: WatchContext | undefined, now: number, publish: Publish, matchStandingRule?: MatchStandingRule): Card | undefined {
  const watches = watchesOf(state), check = watches.checks[checkId];
  if (!check) return undefined;
  delete watches.checks[checkId];
  const turn = state.turns[check.turnId]!;
  const reject = (reason: string): undefined => {
    state.rejected.push({ botId: turn.botId, threadId: turn.threadId!, taskId: check.taskId, action: 'confirmable_action', reason });
    return undefined;
  };
  if (!result.ok) return reject(`watch_dry_run_failed:${result.code}`);
  // The facts may have changed while the dry run ran: the card only shows a config that still passes every check.
  try {
    const ctx = connected(context);
    checkedConfig(check.config, ctx);
    if (check.action === 'watch_update') ownWatch(state, turn.botId, check.watchId);
    const usage = watchUsage(state, ctx.catalog, check.watchId, check.config);
    const card: Card = { id: check.id, turnId: check.turnId, action: { action: check.action, summary: check.summary, draft: check.draft }, state: 'pending',
      expiresAt: now + 86_400_000, watch: { watchId: check.watchId, version: check.version, config: check.config, state: 'active',
        threadId: watchThreadId(turn.botId, check.watchId),
        preview: { value: result.value, asOf: result.asOf, checkedAt: result.checkedAt, satisfied: result.satisfied, nextCheckAt: result.nextCheckAt, usage } } };
    return stageWatchCard(state, turn.botId, card, now, publish, matchStandingRule);
  } catch (error) {
    if (error instanceof WatchError) return reject(`watch_dry_run_failed:${error.code}`);
    throw error;
  }
}
/** D9, ADR-063 O7: a confirmed watch card that would exceed `BOT_WATCH_MAX` or `WATCH_PUSH_FANOUT_MAX` is refused before any Worker write. */
export function admitWatchDecision(state: WatchStateRows, card: Card): void {
  if (!card.watch) return;
  if (card.action.action === 'watch_create') {
    const botId = state.turns[card.turnId]!.botId;
    const confirmed = Object.values(state.cards).filter(row => row.id !== card.id && row.watch && row.action.action === 'watch_create' && row.state === 'confirmed'
      && !row.conclusion && state.turns[row.turnId]?.botId === botId).length;
    if (liveWatches(state, botId).length + confirmed >= BOT_WATCH_MAX) throw new WatchError('watch_limit');
  }
  if ((card.action.action === 'watch_create' || card.action.action === 'watch_update') && !isPullConfig(card.watch.config)) {
    enforcePushFanout(state, card.watch.config, card.watch.watchId, { confirmedCardsOnly: true, excludeCardId: card.id });
  }
}

/**
 * D9: a watch card's connector reported success, so the ledger takes the version it wrote, in the same transaction as the
 * settle. A create opens the standing thread; its first Turn waits for the first hit. A remove closes the thread with
 * `close`. A version older than the ledger's (another card won) changes nothing.
 */
export function applyWatchCard(state: WatchStateRows, card: Card, now: number, publish: Publish, close: (threadId: string) => void): void {
  const write = card.watch;
  if (!write || card.conclusion !== 'succeeded') return;
  applyWatchWrite(state, state.turns[card.turnId]!.botId, write, now, publish, close);
}
/**
 * The one rule that writes a watch row: a settled card and an owner action (`set_watch_state`) both apply through it. Each
 * change is published once as `watch:<id>:<version>:<state>`.
 */
export function applyWatchWrite(state: WatchStateRows, botId: string, write: Pick<WatchCard, 'watchId' | 'version' | 'config' | 'state'>, now: number,
  publish: Publish, close: (threadId: string) => void): void {
  const watches = watchesOf(state), row = Object.hasOwn(watches.rows, write.watchId) ? watches.rows[write.watchId] : undefined;
  if (!row) {
    if (write.state === 'removed') return;
    const threadId = watchThreadId(botId, write.watchId);
    addThread(state, { id: threadId, botId, title: threadTitle(write.config.title), origin: 'watch', createdAt: now });
    watches.rows[write.watchId] = { id: write.watchId, botId, threadId, version: write.version, config: write.config, state: write.state, createdAt: now };
  } else {
    if (row.state === 'removed' || write.version < row.version) return;
    if (write.version === row.version && write.state === row.state) return;
    if (write.version > row.version) {
      row.version = write.version; row.config = write.config;
      state.threads[row.threadId]!.title = threadTitle(write.config.title);
    }
    row.state = write.state;
    if (write.state === 'removed') close(row.threadId);
  }
  const current = watches.rows[write.watchId]!;
  publish(`watch:${current.id}:${current.version}:${current.state}`, json({ owner: current.botId, ...current }));
}

/** How a Host-rendered request shows a condition: only owner-confirmed values (D7). */
function conditionText(condition: WatchCondition, unit: string): string {
  const u = unit ? ` ${unit}` : '';
  switch (condition.op) {
    case 'lt': return `below ${condition.value}${u}`;
    case 'lte': return `at or below ${condition.value}${u}`;
    case 'gt': return `above ${condition.value}${u}`;
    case 'gte': return `at or above ${condition.value}${u}`;
    case 'crosses': return `crosses ${condition.direction === 'up' ? 'above' : 'below'} ${condition.value}${u}`;
    case 'changes': return `changes by at least ${condition.minDelta}${u} from the previous check`;
    case 'pctMove': return `moves at least ${condition.pct}% from ${condition.window === 'day' ? 'the first check of the trading day' : 'the previous check'}`;
  }
}
/** An instant in the source's zone, to the minute: `2026-12-04 11:15 Asia/Hong_Kong`. */
export function watchTime(instant: number, tz: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23' }).formatToParts(instant).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${tz}`;
}
/**
 * D7: the request of a `watch` Turn. The Host renders it from the confirmed config, the catalog and the numbers only; no
 * external text reaches it. Every hit carries its data time.
 */
export function watchRequest(watch: Watch, source: WatchSourceDescriptor | undefined, hits: readonly WatchHit[]): string {
  const tz = source?.tz ?? 'UTC', unit = source?.unit ?? '';
  const params = Object.entries(watch.config.source.params).map(([key, value]) => `${key}=${value}`).join(', ');
  const lines = hits.map(hit => `- ${hit.value}${unit ? ` ${unit}` : ''}${hit.previous === undefined ? '' : ` (previous check ${hit.previous})`}, data as of ${watchTime(hit.asOf, tz)}, checked ${watchTime(hit.checkedAt, tz)}`);
  const last = hits.at(-1)!;
  return [
    `Watch hit: ${watch.config.title}`,
    `Source: ${source?.label ?? watch.config.source.id}${params ? ` (${params})` : ''}. Condition: ${conditionText(watch.config.condition, unit)}; sustain ${watch.config.sustain}, cooldown ${watch.config.cooldown}.`,
    `Hits, oldest first:`,
    ...lines,
    `Data as of ${watchTime(last.asOf, tz)}. State this data time in your reply.`,
    'This Turn can reply, ask the owner with ask_user, or open an analysis thread with open_thread.',
  ].join('\n');
}

/** The facts `recordWatchHits` and `materializeWatchTurns` read. */
export interface WatchHitFacts {
  /** The Turn has a K4 intent: its request is frozen, so new hits wait for the next Turn. */
  hasIntent(turnId: string): boolean;
  readonly catalog: WatchCatalog;
}
/**
 * D6, D13: commits one inbox page of one binding generation, before the Host acks it. A hit at or below the generation's
 * cursor is a resend and changes nothing. Each new hit is published once as `watch-hit:<id>` with its disposition; a hit of
 * a removed or replaced version, or of an unknown watch or an inactive Bot, is recorded and starts no Turn (D7).
 * Returns the number of new hits.
 */
export function recordWatchHits(state: WatchStateRows, bindingId: string, hits: readonly WatchInboxHit[], facts: WatchHitFacts, publish: Publish): number {
  const watches = watchesOf(state);
  let added = 0;
  for (const hit of hits) {
    const key = `${bindingId}:${hit.generation}`;
    // The binding keeps one cursor, at its newest generation. An older generation never delivers again (D5): its hits are
    // resends, whose cursor is gone, so they are refused by generation before the sequence is compared.
    const cursors = Object.keys(watches.cursors).filter(old => old.slice(0, old.lastIndexOf(':')) === bindingId);
    if (cursors.some(old => Number(old.slice(old.lastIndexOf(':') + 1)) > hit.generation)) continue;
    if (hit.seq <= (watches.cursors[key] ?? 0)) continue;
    watches.cursors[key] = hit.seq;
    for (const old of cursors) if (old !== key) delete watches.cursors[old];
    added += 1;
    const id = watchHitId(bindingId, hit.generation, hit.seq);
    const { previous, ...rest } = hit;
    const row: WatchHit = { id, bindingId, ...rest, ...(previous === null ? {} : { previous }) };
    const disposition = hitDisposition(state, row);
    publishHit(state, row, disposition, publish);
    if (disposition === 'pending') watches.hits[id] = row;
  }
  materializeWatchTurns(state, facts, publish);
  return added;
}
/** Where a hit goes now: `pending` while its watch is active at the hit's version and its Bot is active. */
function hitDisposition(state: WatchStateRows, hit: WatchHit): WatchHitDisposition {
  const watches = watchesOf(state);
  const row = Object.hasOwn(watches.rows, hit.watchId) ? watches.rows[hit.watchId] : undefined;
  const bot = row && state.team.bots[row.botId];
  return !row ? 'unknown_watch' : row.state === 'removed' ? 'removed' : hit.version !== row.version ? 'superseded' : row.state === 'paused' ? 'paused'
    : !bot || bot.archived || bot.participation === 'suspended' ? 'bot_inactive' : 'pending';
}
function publishHit(state: WatchStateRows, hit: WatchHit, disposition: WatchHitDisposition, publish: Publish): void {
  const row = Object.hasOwn(watchesOf(state).rows, hit.watchId) ? watchesOf(state).rows[hit.watchId] : undefined;
  const { turnId: _turnId, ...fields } = hit;
  publish(`watch-hit:${hit.id}`, json({ ...fields, disposition, ...(row ? { owner: row.botId, threadId: row.threadId } : {}) }));
}
/**
 * D7: at most one `watch` Turn per watch is open. Pending hits join the watch's open Turn while it has no intent and holds
 * hits of the same version; otherwise they wait for a new Turn after it ends. A waiting hit is checked again first: once its
 * watch is paused, removed or at another version, or its Bot is inactive, it is published with that disposition and dropped,
 * so a Turn never renders a hit with another version's config. Runs at every commit of hits and at every sync. A hit whose
 * Turn ended leaves the ledger; its projection stays.
 */
export function materializeWatchTurns(state: WatchStateRows, facts: WatchHitFacts, publish: Publish): void {
  const watches = state.watches;
  if (!watches) return;
  for (const hit of Object.values(watches.hits)) if (hit.turnId !== undefined && state.turns[hit.turnId]?.conclusion !== undefined) delete watches.hits[hit.id];
  const waiting = new Map<string, WatchHit[]>();
  for (const hit of Object.values(watches.hits)) {
    if (hit.turnId !== undefined) continue;
    const disposition = hitDisposition(state, hit);
    if (disposition !== 'pending') { publishHit(state, hit, disposition, publish); delete watches.hits[hit.id]; continue; }
    waiting.set(hit.watchId, [...waiting.get(hit.watchId) ?? [], hit]);
  }
  for (const [watchId, hits] of waiting) {
    const watch = watches.rows[watchId]!;
    const open = Object.values(state.turns).find(turn => turn.threadId === watch.threadId && turn.source === 'watch' && turn.conclusion === undefined);
    if (open && (facts.hasIntent(open.id) || Object.values(watches.hits).some(hit => hit.turnId === open.id && hit.version !== watch.version))) continue;
    const source = facts.catalog.find(row => row.id === watch.config.source.id);
    const sorted = [...hits].sort((a, b) => a.generation - b.generation || a.seq - b.seq);
    if (open) {
      for (const hit of sorted) hit.turnId = open.id;
      open.request = watchRequest(watch, source, Object.values(watches.hits).filter(hit => hit.turnId === open.id).sort((a, b) => a.generation - b.generation || a.seq - b.seq));
      continue;
    }
    if (state.threads[watch.threadId]?.state !== 'open') { for (const hit of sorted) delete watches.hits[hit.id]; continue; }
    const id = hash(['watch', watchId, sorted[0]!.id]);
    for (const hit of sorted) hit.turnId = id;
    addTurn(state, { id, root: id, source: 'watch', request: watchRequest(watch, source, sorted), botId: watch.botId, threadId: watch.threadId,
      authority: 'bot' });
  }
}

/** The `watches` section of a ContextPack (ADR-059 D9, ADR-063 D1): connection, catalog summary with channel & secret states, and this Bot's watches. */
export function watchContextPack(state: { watches?: WatchesState }, botId: string, context: WatchContext) {
  const status = new Map((context.status?.watches ?? []).map(row => [row.watchId, row]));
  return {
    connection: context.connection,
    sources: context.catalog.map(source => ({
      id: source.id,
      label: source.label,
      unit: source.unit,
      tz: source.tz,
      channel: source.channel.mode === 'do_alarm_pull'
        ? {
            mode: 'do_alarm_pull' as const,
            cadence: source.channel.cadence,
            ...(source.channel.release === undefined ? {} : { release: source.channel.release }),
            calendar: { days: source.channel.calendar.days, sessions: source.channel.calendar.sessions },
          }
        : {
            mode: 'signed_vendor_push' as const,
            vendor: source.channel.vendor,
          },
      params: source.params,
      secrets: source.secrets.map(name => ({ name, state: context.secrets[name] ?? 'missing' })),
    })),
    watches: liveWatches(state, botId).map(row => {
      const run = status.get(row.id);
      return {
        id: row.id, threadId: row.threadId, title: row.config.title, version: row.version, state: row.state, source: row.config.source,
        condition: row.config.condition,
        ...(isPullConfig(row.config) ? { every: row.config.every, window: row.config.window } : {}),
        sustain: row.config.sustain, cooldown: row.config.cooldown,
        ...(run && run.version === row.version ? { status: { health: run.health, lastValue: run.lastValue, lastAsOf: run.lastAsOf, lastCheckedAt: run.lastCheckedAt,
          nextCheckAt: run.nextCheckAt, lastError: run.lastError, pendingHits: run.pendingHits, readAt: context.status!.readAt } } : {}),
      };
    }),
  };
}

/** The idle reason of a watch thread (D7): the watch's state and the last status read. */
export interface WatchThreadFact {
  readonly state: 'active' | 'paused'; readonly health?: WatchHealth; readonly lastCheckedAt?: number; readonly nextCheckAt?: number;
}
export function watchThreadFact(state: { watches?: WatchesState }, threadId: string, facts: WatchFacts | undefined): WatchThreadFact | undefined {
  const row = Object.values(state.watches?.rows ?? {}).find(watch => watch.threadId === threadId);
  if (!row || row.state === 'removed') return undefined;
  const run = facts?.status?.watches.find(status => status.watchId === row.id && status.version === row.version);
  return { state: row.state, ...(run ? { health: run.health } : {}), ...(run?.lastCheckedAt == null ? {} : { lastCheckedAt: run.lastCheckedAt }),
    ...(run?.nextCheckAt == null ? {} : { nextCheckAt: run.nextCheckAt }) };
}
