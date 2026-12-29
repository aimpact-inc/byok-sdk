/**
 * Host-side pure watch rules (ADR-059, ADR-063, ADR-0094 §2).
 *
 * Owned by `@byok-sdk/watch-worker/host` so `@byok-sdk/bot-collaboration` core
 * carries zero watch state, rules, or types, and the Worker root entry never
 * pulls in Host/Node code.
 *
 * Hits are delivered to the Bot's `main` thread with `authority: 'outside'`: the
 * Bot can tell the owner and ask, and work starts only after the owner's answer (D7).
 */
import { createHash } from 'node:crypto';
import {
  BOT_WATCH_MAX,
  checkWatchConfig,
  checkWatchPushFanout,
  projectWatchUsage,
  WATCH_ACTIONS,
  watchDraftSchemas,
  type WatchAction,
  type WatchCatalog,
  type WatchCondition,
  type WatchConfig,
  type WatchInboxHit,
  type WatchPullConfig,
  type WatchResultSchema,
  type WatchRunStatus,
  type WatchSourceDescriptor,
  type WatchUsageProjection,
} from '../contract.js';

/** Canonical JSON digest matching execution-core's key-sorted sha256 hex format. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** The ContextPack / Host connection states (ADR-059 D9). `unsupported`: Topology H Host (D6). */
export type WatchConnection = 'none' | 'connected' | 'upgrade_needed' | 'unsupported';
/** Where a data-source secret is (D9): only `in_worker` lets a create or update proceed. */
export type WatchSecretState = 'in_worker' | 'in_custody' | 'missing';
export type WatchState = 'active' | 'paused' | 'removed';

/** One watch stored in the plugin's `watch_settings` table. Each version's config is immutable (D1). */
export interface Watch {
  readonly id: string;
  readonly botId: string;
  readonly version: number;
  readonly config: WatchConfig;
  readonly state: WatchState;
  readonly createdAt: number;
}

/** Disposition of a persisted hit in `watch_hits` (ADR-059 D7). */
export type WatchHitDisposition =
  | 'turn'
  | 'pending'
  | 'awaiting_write'
  | 'superseded'
  | 'removed'
  | 'paused'
  | 'unknown_watch'
  | 'bot_inactive';

/** Intended watch mutation persisted BEFORE calling custody so lost receipts never misclassify hits (`F2`). */
export interface WatchPendingWrite {
  readonly watchId: string;
  readonly botId: string;
  readonly action: WatchAction;
  readonly version: number;
  readonly config: WatchConfig;
  readonly targetState: WatchState;
  readonly bindingId?: string;
  readonly generation?: number;
  readonly cardId?: string;
  readonly createdAt: number;
}

/** One hit persisted in the plugin's `watch_hits` table. Identity: `(bindingId, generation, seq)`. */
export interface WatchHit extends Omit<WatchInboxHit, 'previous'> {
  readonly id: string;
  readonly bindingId: string;
  readonly botId?: string;
  readonly previous?: number;
  readonly disposition: WatchHitDisposition;
  readonly turnKey?: string;
  readonly turnRequest?: string;
  readonly turnId?: string;
  readonly turnCommitted: boolean;
  readonly ackedAt?: number;
  readonly createdAt: number;
}

/**
 * - `applied`: the write of the card is in `watch_settings`. It is set in the same transaction.
 * - `cancelled`: the connection went away while nobody knew whether the write had arrived. Nobody can find out any more.
 */
export type WatchCheckStatus = 'checking' | 'ready' | 'failed' | 'applied' | 'cancelled';

/** Dry-run proposal or confirmation-card write payload stored in `watch_checks`. */
export interface WatchCheck {
  readonly checkId: string;
  readonly botId: string;
  readonly action: WatchAction;
  readonly watchId: string;
  readonly version: number;
  readonly config: WatchConfig;
  readonly targetState: WatchState;
  readonly preview?: WatchCardPreview;
  readonly status: WatchCheckStatus;
  readonly errorCode?: string;
  readonly cardId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WatchPullPreview {
  readonly value: number;
  readonly asOf: number;
  readonly checkedAt: number;
  readonly satisfied: boolean;
  readonly nextCheckAt: number | null;
  readonly usage: WatchUsageProjection;
}

export interface WatchPushPreview {
  readonly pushPath: string;
  readonly vendor: string;
  readonly usage: WatchUsageProjection;
}

export type WatchCardPreview = WatchPullPreview | WatchPushPreview;

/** What a confirmed watch card writes to the Worker and then to `watch_settings`. */
export interface WatchCardWrite {
  readonly watchId: string;
  readonly version: number;
  readonly config: WatchConfig;
  readonly state: WatchState;
  readonly preview?: WatchCardPreview;
}

/** The Host's current watch facts (ADR-059 D9). */
export interface WatchFacts {
  readonly connection: WatchConnection;
  /** Bots permitted by the owner to use the Cloudflare connection (ADR-059 D14). */
  readonly bots: readonly string[];
  readonly secrets: Readonly<Record<string, WatchSecretState>>;
  readonly status?: { readonly readAt: number; readonly watches: readonly WatchRunStatus[] };
}

/** Facts plus the catalog matching the Host's shipped template. */
export interface WatchContext extends WatchFacts {
  readonly catalog: WatchCatalog;
  readonly hostBranches: readonly string[];
}

/** One action that a Bot can propose: the form of its draft, and how long it may run. */
export interface WatchConfirmableSpec {
  readonly action: WatchAction;
  readonly draft: WatchResultSchema;
  readonly runDeadlineMs: number;
}

export type WatchErrorCode =
  | 'watch_not_connected'
  | 'watch_not_enabled'
  | 'watch_upgrade_needed'
  | 'watch_topology_unsupported'
  | 'watch_not_found'
  | 'watch_limit'
  | 'watch_push_fanout_limit'
  | 'watch_state'
  | 'watch_secret_missing'
  | 'watch_dry_run_failed'
  | 'watch_config_invalid'
  | 'watch_source_unknown'
  | 'watch_params_invalid'
  | 'watch_every_invalid'
  | 'watch_window_invalid';

/** A refused watch action. `reason` leads with `code`. */
export class WatchError extends Error {
  constructor(readonly code: WatchErrorCode, readonly reason: string = code) {
    super(reason);
    this.name = 'WatchError';
  }
}

/** Code a Topology H Host refuses with (ADR-059 D6). */
export const WATCH_TOPOLOGY_UNSUPPORTED = 'watch_topology_unsupported';
/** ADR-058 D4: how long a `watch_*` action may run: one Worker admin write through custody. */
export const WATCH_RUN_DEADLINE_MS = 60_000;
/** A new configuration may need a dry run before the write. */
const WATCH_CONFIG_RUN_DEADLINE_MS = 90_000;

/** A Host-made watch id: 64 hex characters, inside the contract's id bound. */
export function newWatchId(seed: string): string {
  return digest(['watch', seed]);
}

/** Deterministic hit id from its `(bindingId, generation, seq)` identity (ADR-059 D1). */
export function watchHitId(bindingId: string, generation: number, seq: number): string {
  return digest(['watch-hit', bindingId, generation, seq]);
}

/**
 * Deterministic turn key derived from the first hit id of a hit group.
 * Passed as the idempotency key to the Host turn-start API so a crash before
 * Worker ack never creates a second turn.
 */
export function watchTurnKey(firstHitId: string): string {
  return digest(['watch-hit-turn', firstHitId]);
}

export function isWatchAction(action: string): action is WatchAction {
  return (WATCH_ACTIONS as readonly string[]).includes(action);
}

const isPullConfig = (config: WatchConfig): config is WatchPullConfig => config.every !== undefined;

const samePushTarget = (a: Pick<WatchConfig, 'source'>, b: Pick<WatchConfig, 'source'>): boolean =>
  a.source.id === b.source.id
  && Object.keys(a.source.params).length === Object.keys(b.source.params).length
  && Object.entries(a.source.params).every(([name, value]) => b.source.params[name] === value);

/**
 * The actions of the watch plugin (ADR-059 D9). `watchIds` are the ids that update, pause, resume and remove can name;
 * with none there is only `watch_create`.
 */
export function watchBranches(catalog: WatchCatalog, watchIds: readonly string[]): WatchConfirmableSpec[] {
  return watchDraftSchemas(catalog, watchIds).map(branch => ({
    ...branch,
    runDeadlineMs: branch.action === 'watch_create' || branch.action === 'watch_update' ? WATCH_CONFIG_RUN_DEADLINE_MS : WATCH_RUN_DEADLINE_MS,
  }));
}

/** Usage estimate of the whole Worker with `config` as the version of `watchId` (ADR-059 D10). */
export function watchUsage(
  watches: readonly Watch[],
  catalog: WatchCatalog,
  watchId: string,
  config: WatchConfig,
): WatchUsageProjection {
  const others = watches.filter(row => row.id !== watchId && row.state === 'active').map(row => row.config);
  return projectWatchUsage([...others, config], catalog);
}

/** Validates a watch action proposal against connection, Bot enablement, catalog, secrets, limits, and state. */
export function validateWatchProposal(input: {
  readonly watches: readonly Watch[];
  readonly botId: string;
  readonly action: WatchAction;
  readonly draft: unknown;
  readonly context: WatchContext | undefined;
  readonly pendingCreates?: number;
  readonly pendingPushPeers?: readonly { readonly watchId: string; readonly config: WatchConfig }[];
  readonly newIdSeed?: string;
}): WatchCardWrite & { readonly source: WatchSourceDescriptor } {
  const ctx = input.context;
  if (!ctx || ctx.connection === 'none') throw new WatchError('watch_not_connected');
  if (ctx.connection === 'unsupported') throw new WatchError('watch_topology_unsupported');
  if (ctx.connection === 'upgrade_needed') throw new WatchError('watch_upgrade_needed');
  if (!ctx.bots.includes(input.botId)) throw new WatchError('watch_not_enabled');

  const draft = (input.draft !== null && typeof input.draft === 'object' && !Array.isArray(input.draft)
    ? input.draft : {}) as { watchId?: unknown; config?: unknown };

  const live = input.watches.filter(row => row.state !== 'removed');
  const ownLive = live.filter(row => row.botId === input.botId);

  const requireOwnWatch = (watchId: unknown): Watch => {
    const row = typeof watchId === 'string' ? ownLive.find(candidate => candidate.id === watchId) : undefined;
    if (!row) throw new WatchError('watch_not_found');
    return row;
  };

  if (input.action === 'watch_create' || input.action === 'watch_update') {
    const check = checkWatchConfig(draft.config, ctx.catalog);
    if (!check.ok) throw new WatchError(check.code, `${check.code}: ${check.message}`);
    for (const name of check.source.secrets) {
      if (ctx.secrets[name] !== 'in_worker') throw new WatchError('watch_secret_missing', `watch_secret_missing:${name}`);
    }
    let watchId: string;
    let version: number;
    if (input.action === 'watch_create') {
      if (ownLive.length + (input.pendingCreates ?? 0) >= BOT_WATCH_MAX) throw new WatchError('watch_limit');
      watchId = newWatchId(input.newIdSeed ?? JSON.stringify([input.botId, check.config]));
      version = 1;
    } else {
      const row = requireOwnWatch(draft.watchId);
      watchId = row.id;
      version = row.version + 1;
    }
    if (check.source.channel.mode === 'signed_vendor_push') {
      const peers = new Map<string, WatchConfig>();
      const record = (id: string, config: WatchConfig) => {
        if (id !== watchId && (!peers.has(id) || samePushTarget(config, check.config))) {
          peers.set(id, config);
        }
      };
      for (const row of live) record(row.id, row.config);
      for (const peer of input.pendingPushPeers ?? []) record(peer.watchId, peer.config);
      if (checkWatchPushFanout(check.config, peers.values()) !== null) {
        throw new WatchError('watch_push_fanout_limit');
      }
    }
    return { watchId, version, config: check.config, state: 'active', source: check.source };
  }

  const row = requireOwnWatch(draft.watchId);
  const source = ctx.catalog.find(entry => entry.id === row.config.source.id);
  if (!source) throw new WatchError('watch_source_unknown');
  const target: WatchState = input.action === 'watch_pause' ? 'paused'
    : input.action === 'watch_resume' ? 'active' : 'removed';
  if (target !== 'removed' && row.state === target) {
    throw new WatchError('watch_state', `watch_state: the watch is already ${target}`);
  }
  return { watchId: row.id, version: row.version, config: row.config, state: target, source };
}

/** How a Host-rendered request shows a condition: only owner-confirmed values (ADR-059 D7). */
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
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(instant).map(part => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${tz}`;
}

/**
 * ADR-059 D7 / ADR-0094 §2: the request of a watch hit Turn delivered to the Bot's `main` thread.
 * Rendered strictly from owner-confirmed config, catalog metadata, and finite numbers; no external
 * free text ever enters it. Every hit carries its data time.
 */
export function watchRequest(
  watch: Pick<Watch, 'config'>,
  source: WatchSourceDescriptor | undefined,
  hits: readonly Pick<WatchInboxHit, 'value' | 'asOf' | 'checkedAt' | 'previous'>[],
): string {
  const tz = source?.tz ?? 'UTC';
  const unit = source?.unit ?? '';
  const params = Object.entries(watch.config.source.params).map(([key, value]) => `${key}=${value}`).join(', ');
  const lines = hits.map(hit => {
    const prev = hit.previous === null || hit.previous === undefined ? '' : ` (previous check ${hit.previous})`;
    return `- ${hit.value}${unit ? ` ${unit}` : ''}${prev}, data as of ${watchTime(hit.asOf, tz)}, checked ${watchTime(hit.checkedAt, tz)}`;
  });
  const last = hits.at(-1)!;
  return [
    `Watch hit: ${watch.config.title}`,
    `Source: ${source?.label ?? watch.config.source.id}${params ? ` (${params})` : ''}. Condition: ${conditionText(watch.config.condition, unit)}; sustain ${watch.config.sustain}, cooldown ${watch.config.cooldown}.`,
    'Hits, oldest first:',
    ...lines,
    `Data as of ${watchTime(last.asOf, tz)}. State this data time in your reply.`,
    'Tell the owner what happened, or ask what to do. More work starts only after an answer of the owner.',
  ].join('\n');
}

/** Structured watch context summary for a Host composing the watch plugin (ADR-059 D9, ADR-063 D1). */
export function watchContextPack(watches: readonly Watch[], botId: string, context: WatchContext) {
  const status = new Map((context.status?.watches ?? []).map(row => [row.watchId, row]));
  const own = watches.filter(row => row.botId === botId && row.state !== 'removed');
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
    watches: own.map(row => {
      const run = status.get(row.id);
      return {
        id: row.id,
        title: row.config.title,
        version: row.version,
        state: row.state,
        source: row.config.source,
        condition: row.config.condition,
        ...(isPullConfig(row.config) ? { every: row.config.every, window: row.config.window } : {}),
        sustain: row.config.sustain,
        cooldown: row.config.cooldown,
        ...(run && run.version === row.version
          ? {
              status: {
                health: run.health,
                lastValue: run.lastValue,
                lastAsOf: run.lastAsOf,
                lastCheckedAt: run.lastCheckedAt,
                nextCheckAt: run.nextCheckAt,
                lastError: run.lastError,
                pendingHits: run.pendingHits,
                readAt: context.status!.readAt,
              },
            }
          : {}),
      };
    }),
  };
}

/**
 * When a Bot should propose a watch, for the instructions of every Bot. The text never changes, so it says nothing about
 * the connection of now. `listTool` is the tool with which the Bot reads {@link watchContextPack}.
 */
export function watchPromptGuidance(listTool: string): string {
  return [
    'Watches: when the owner wants to hear when a number reaches a condition, prefer a watch to a scheduled routine.',
    "A watch runs on the owner's own Cloudflare Worker, also while this computer is off, and costs no model tokens until it hits.",
    'Never ask for, accept or repeat a Cloudflare token or an API key. If one is pasted, do not use it and point to Settings.',
    `The tool ${listTool} tells the connection, the data sources with their params, and your watches with their ids. Where you do not have this tool, open a thread that looks it up.`,
    'With connection connected, propose watch_create, watch_update, watch_pause, watch_resume or watch_remove. Use only the configured data sources and their params.',
    'Pull sources (do_alarm_pull) take every (never below cadence; daily uses release) and window; push sources (signed_vendor_push) omit both.',
    'Use sustain 2 or more for noisy pull prices (1 when one reading or push alert suffices), and always a cooldown.',
    'Ask one question when the level, the instrument or the scope is unclear. Never guess a level.',
    'A source secret that is not in_worker blocks the watch: ask the owner to add it in Settings when missing, or propose cloudflare_put_secret when in_custody.',
    "Usage figures are estimates from Cloudflare's published free tier, not measurements. Do not suggest a paid plan unless the owner asks.",
    'With connection none, say in one sentence what connecting gives and point the owner to the Cloudflare card in Settings.',
    'If the owner does not connect, offer a scheduled routine instead, and say that each run is a model call that costs tokens.',
    'With connection upgrade_needed, watches cannot change until the owner upgrades the Worker in Settings.',
    'With connection unsupported, this Host cannot run watches: offer a scheduled routine.',
  ].join('\n');
}
