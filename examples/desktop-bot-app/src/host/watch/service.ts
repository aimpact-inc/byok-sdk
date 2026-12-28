/**
 * The Host side of watches (ADR-059) on the desktop: the binding record, the outbound inbox reader, the facts K8 reads,
 * the connector of watch and Cloudflare cards, and the owner's Cloudflare operations. Every Cloudflare write runs in the
 * `byok-cloudflare-custody` role; the Host holds only its inbox key (D6).
 */
import { randomBytes } from 'node:crypto';
import type { CardStart } from '@byok-sdk/bot-collaboration';
import type { Card, ConfirmableSpec, PendingCard } from '@byok-sdk/bot-collaboration/host-kit';
import type { Json } from '@byok-sdk/host';
import {
  analyzeWatchUpgradeImpact, checkWatchConfig, CLOUDFLARE_FREE_TIER, projectWatchUsage, WATCH_ACTIONS, WATCH_ROUTES,
  watchManagedSecrets, type WatchAction, type WatchCatalog, type WatchConfig, type WatchStatus,
} from '@byok-sdk/watch-worker/contract';
import { watchScriptName, watchTemplateDigest, type WatchTemplate } from '@byok-sdk/watch-worker/custody';
import {
  createWatchHitController, isWatchAction, newWatchId, validateWatchProposal, watchBranches, watchContextPack, WatchError,
  WatchPluginStore, watchPromptGuidance, watchUsage,
  type Watch, type WatchContext, type WatchFacts, type WatchHitController, type WatchHitDisposition, type WatchPullPreview, type WatchSecretState, type WatchState,
} from '@byok-sdk/watch-worker/host';
import { createWatchInboxReader, generateWatchInboxKey, WatchInboxError, watchInboxKeyHash, type WatchConnection as ReaderConnection, type WatchInboxReader,
  type WebSocketLike } from '@byok-sdk/watch-worker/inbox';
import {
  CloudflareCliNotReadyError, CLOUDFLARE_DASHBOARD_WORKERS_URL, logoutCloudflare, readCloudflareAuth, startCloudflareLogin,
  type CfCommand, type CloudflareLoginHandle,
} from '../../watch/cf-cli.ts';
import { ACCOUNT_ID, CloudflareCustodyError, type CloudflareCustodyRequest, type CloudflareCustodyResults, type CredentialPresence } from '../../watch/custody/protocol.ts';
import type { WatchSubject } from '../conversation/card-types.ts';
import type { CardPort } from '../k8/conversation.ts';
import type { ConnectedBinding, WatchBinding, WatchBindingStore } from './binding.ts';
import type { AskCustody } from './custody-process.ts';
import type {
  CloudflareAuthState, CloudflareLoginEvent, CloudflareLoginState, WatchConnectionView, WatchRowView, WatchView,
} from './types.ts';

/** The Bot's branch that writes a data-source secret from custody into the Worker (ADR-058 D2, ADR-059 D9). */
export const CLOUDFLARE_PUT_SECRET = 'cloudflare_put_secret';
/** One Cloudflare API call through the role. */
/**
 * Connect failures after which the Worker may exist: `connect_incomplete` from the deploy or the role, no receipt from
 * the role, or a failure with no code of its own. Every other coded refusal came before anything was created.
 */
const CONNECT_OUTCOME_UNKNOWN: ReadonlySet<string> = new Set(['connect_incomplete', 'custody_timeout', 'custody_exited', 'custody_failed']);
/** Errors proving a watch write definitely did NOT land on the Worker (safe to clear `watch_pending_writes`). */
const DEFINITE_WRITE_REFUSALS: ReadonlySet<string> = new Set([
  'watch_not_found', 'watch_upgrade_needed', 'watch_limit', 'watch_push_fanout_limit',
  'watch_secret_missing', 'watch_invalid', 'watch_not_enabled', 'watch_not_connected',
  'watch_cancelled', 'unauthorized', 'forbidden', 'bad_request', 'generation_mismatch',
  'custody_request_invalid', 'input_invalid', 'admin_key_missing', 'cloudflare_unauthorized', 'not_configured',
]);

function isDefiniteWriteRefusal(error: unknown): boolean {
  const code = errorCode(error);
  if (DEFINITE_WRITE_REFUSALS.has(code)) return true;
  if (code !== 'worker_route_error') return false;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status >= 400 && status < 500;
  return /\bfailed with 4\d\d\b/.test(errorText(error));
}

export const CLOUDFLARE_RUN_DEADLINE_MS = 120_000;
/**
 * A brand-new workers.dev Worker answers `503 not_configured` while its two secrets propagate (~25 s). Wait here in
 * the Host rather than in custody, which runs under `CUSTODY_ROLE_DEADLINE_MS` (120 s).
 */
export const WORKER_READY_POLL_MS = 2_000;
export const WORKER_READY_TIMEOUT_MS = 60_000;

/** Summary of an open confirmation card or pending pre-staging card for reservation checks. */
export interface WatchOpenCard {
  readonly id: string;
  readonly botId: string;
  readonly action: string;
  readonly draft: unknown;
}

interface PendingWriteFingerprint {
  readonly action: WatchAction;
  readonly version: number;
  readonly targetState: WatchState;
  readonly bindingId?: string;
  readonly generation?: number;
  readonly createdAt: number;
}

interface PendingWriteSnapshot {
  readonly probeSeq: number;
  readonly bindingId: string;
  readonly generation: number;
  readonly eligible: ReadonlyMap<string, PendingWriteFingerprint>;
}

type StatusRefreshOutcome = 'connected' | 'upgrade_needed' | 'failed';

/** Narrow Host port injected into the watch plugin (zero coupling to `@byok-sdk/bot-collaboration`). */
export interface WatchK8Port {
  /** Starts an independent `bot`-authority Turn on `botId`'s `main` thread, idempotent on `(botId, key)`. */
  startBotTurn(input: {
    readonly botId: string;
    readonly key: string;
    readonly request: string;
    readonly authority: 'bot';
  }): Promise<string>;
  /** Whether `botId` is active (exists, not archived, not suspended). */
  isBotActive(botId: string): boolean;
  /** Whether a previously committed hit Turn is still open (unconcluded) on the Host (ADR-059 D8). */
  isTurnOpen?(turnId: string): boolean;
  /** The `main` thread id of `botId` (hits are delivered to `main`, ADR-059 D7). */
  mainThreadId(botId: string): string;
  /** Bots permitted by the owner to use the Cloudflare connection (ADR-059 D14). */
  enabledBots?(): readonly string[];
  /** Live open cards (`pending`, unsettled `confirmed`, `pendingCards`) for reservation checks (ADR-059 D9/D10). */
  openCards?(): readonly WatchOpenCard[];
  /** Optional classifier for permanent Host turn-start refusals (e.g. archived/suspended Bot). */
  classifyPermanentRefusal?(error: unknown): Exclude<WatchHitDisposition, 'pending' | 'awaiting_write' | 'turn'> | undefined;
  /** The offer changed: Turns frozen after it take the new one. */
  offerChanged(): Promise<void>;
}

/** Pre-`Conversation.open` preparation inputs so restart recovery sees live enablement, secrets, and open cards. */
export interface WatchPrepareInput {
  readonly enabledBots: () => readonly string[];
  readonly openCards?: () => readonly WatchOpenCard[];
}

export interface WatchServiceOptions {
  readonly store: WatchBindingStore;
  /** Plugin-owned SQLite database path (`<hostStorageRoot>/host/watch.sqlite`). Defaults to `:memory:` in isolated tests. */
  readonly dbPath?: string;
  /** The record read at Host start. */
  readonly binding: WatchBinding | null;
  /** The template this Host ships; its SHA-256 is the digest a connected Worker must report (D5). */
  readonly template: WatchTemplate;
  readonly catalog: WatchCatalog;
  readonly custody: AskCustody;
  /** Resolve the Host-owned command or throw its typed provisioning refusal. */
  readonly cf: () => CfCommand;
  readonly cfProvisioned?: Promise<void>;
  /** Emits structured `cf auth login` events over the Host bridge to the UI (ADR-058 D5). */
  readonly onAuthEvent?: (event: CloudflareLoginEvent) => void;
  /** How long `login()` waits for the initial device-code URL and code before returning `starting`. */
  readonly loginChallengeWaitMs?: number;
  /** Base backoff (ms) for background `/v1/status` reconciliation of unresolved `watch_pending_writes` (default 1000 ms). */
  readonly reconcileBackoffMs?: number;
  changed(): void;
  /** The tests inject the Worker. */
  readonly fetch?: typeof fetch;
  readonly openDoorbell?: (url: string, headers: Record<string, string>) => WebSocketLike;
  readonly now?: () => number;
  /** The binding record could not be read: shown until a disconnect clears it. */
  readonly damaged?: string;
}

/** The platform WebSocket, with the `Authorization` header Node's (undici) constructor takes. */
export function platformDoorbell(url: string, headers: Record<string, string>): WebSocketLike {
  const Socket = globalThis.WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocketLike;
  return new Socket(url, { headers });
}

const restoreFailed = (failures: readonly string[]) => new CloudflareCustodyError('watch_restore_failed',
  `Watch restoration is incomplete. Retry restoration: ${failures.join('; ')}`);
const workerNotReady = () => new CloudflareCustodyError('worker_not_ready',
  'The Worker was created, but it has not started answering yet. Refresh checks again.');
const errorCode = (error: unknown): string =>
  error instanceof WatchError ? error.reason : (error as { code?: unknown } | null)?.code as string ?? 'watch_failed';
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);

export class WatchService {
  readonly #options: WatchServiceOptions;
  readonly #watchStore: WatchPluginStore;
  readonly #digest: string;
  readonly #sourceSecrets: readonly string[];
  readonly #optionalSecrets: ReadonlySet<string>;
  #binding: WatchBinding | null;
  #presence: CredentialPresence | undefined;
  #auth: CloudflareAuthState = { status: 'unknown' };
  #login: CloudflareLoginState = { status: 'idle' };
  #activeLogin: CloudflareLoginHandle | undefined;
  #status: { readonly status: WatchStatus; readonly connection: ReaderConnection; readonly readAt: number } | undefined;
  #reader: WatchInboxReader | undefined;
  #controller: WatchHitController | undefined;
  /**
   * The Worker serves a later generation than the binding record names: a switch landed and its receipt was lost. Until
   * an upgrade writes the record, the Host is `upgrade_needed`, so the owner's Update finishes that switch (D5).
   */
  #aheadOfRecord = false;
  /**
   * A same-generation template digest mismatch was observed (e.g. from `/v1/status` or `/v1/dry-run`). Retains
   * `upgrade_needed` across transient follow-up status failures until a newer matching `'connected'` probe succeeds.
   */
  #templateMismatch = false;
  #port: WatchK8Port | undefined;
  #enabledBots: (() => readonly string[]) | undefined;
  #openCards: (() => readonly WatchOpenCard[]) | undefined;
  #prepared = false;
  #cfHooked = false;
  #inFlightConfigWrite: Promise<void> | undefined;
  #activeConfigWriteIds = new Set<string>();
  #statusProbeSeq = 0;
  #lastAppliedStatusSeq = 0;
  #reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  #reconcileFailures = 0;
  #drainingPendingHits = false;
  #drainPendingAgain = false;
  #lastError: { readonly code: string; readonly message: string; readonly at: number } | undefined;
  #closed = false;
  /** Owner operations, one at a time. */
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(options: WatchServiceOptions, digest: string) {
    this.#options = options;
    this.#watchStore = new WatchPluginStore(options.dbPath ?? ':memory:');
    this.#digest = digest;
    this.#binding = options.binding;
    this.#sourceSecrets = [...new Set(options.catalog.flatMap(watchManagedSecrets))];
    const required = new Set(options.catalog.flatMap(source => source.secrets));
    this.#optionalSecrets = new Set(this.#sourceSecrets.filter(name => !required.has(name)));
    if (options.damaged !== undefined) this.#lastError = { code: 'watch_binding_damaged', message: options.damaged, at: Date.now() };
  }

  static async create(options: WatchServiceOptions): Promise<WatchService> {
    return new WatchService(options, await watchTemplateDigest(options.template.bytes));
  }

  get catalog(): WatchCatalog { return this.#options.catalog; }
  /** Plugin-owned SQLite store (`watch.sqlite`). */
  get watchStore(): WatchPluginStore { return this.#watchStore; }

  watchRows(botId?: string): Watch[] { return this.#watchStore.watchRows(botId); }
  liveWatches(botId?: string): Watch[] { return this.#watchStore.liveWatches(botId); }
  hasHitTurn(turnId: string): boolean { return this.#watchStore.hasHitTurn(turnId); }
  /** Coded refusal string when plugin-owned watch state blocks Topology L -> H switch export (`R4`, ADR-059 D6). */
  switchExportRefusal(): string | undefined { return this.#watchStore.switchExportRefusal(); }
  /** Standing-rule actions owned by this plugin (`F4`, injected into `StandingRulesService` only when watches are composed). */
  standingRuleActions(): readonly string[] { return [CLOUDFLARE_PUT_SECRET, ...WATCH_ACTIONS]; }

  /** Full plugin watch context for rule checks, card validation, and guidance. */
  context(): WatchContext {
    return {
      ...this.facts(),
      bots: this.#port?.enabledBots?.() ?? this.#enabledBots?.() ?? [],
      catalog: this.#options.catalog,
      hostBranches: [CLOUDFLARE_PUT_SECRET],
    };
  }

  /**
   * Prompt guidance lines appended to Bot instructions while the watch plugin is composed (ADR-059 D9/D14).
   * When `botId` is supplied, returns `undefined` for Bots without Cloudflare enabled so disabled Bots receive zero
   * watch guidance.
   */
  guidance(botId?: string): string | undefined {
    const ctx = this.context();
    if (botId !== undefined && !ctx.bots.includes(botId)) return undefined;
    if (ctx.connection === 'connected' && !this.connected()) return undefined;
    return watchPromptGuidance(ctx.connection);
  }

  /**
   * Plugin-owned `ContextPack.watches` section for `botId` (ADR-059 D9/D14).
   * Returns `undefined` when `botId` does not have Cloudflare enabled, keeping disabled Bots free of watch context.
   */
  contextSection(botId: string): Readonly<Record<string, Json>> | undefined {
    const ctx = this.context();
    if (!ctx.bots.includes(botId)) return undefined;
    return { watches: watchContextPack(this.#watchStore.watchRows(), botId, ctx) as unknown as Json };
  }

  /** The Host's facts of this moment, without the per-Bot switches. */
  facts(): Omit<WatchFacts, 'bots'> {
    const binding = this.#binding;
    const connected = binding?.state === 'connected';
    const secrets: Record<string, WatchSecretState> = {};
    for (const name of this.#sourceSecrets) {
      secrets[name] = connected && binding.secretsInWorker.includes(name) ? 'in_worker' : this.#presence?.sources[name] ? 'in_custody' : 'missing';
    }
    return {
      connection: !connected ? 'none' : this.#status?.connection === 'upgrade_needed' || this.#aheadOfRecord || this.#templateMismatch ? 'upgrade_needed' : 'connected',
      secrets,
      ...(this.#status ? { status: { readAt: this.#status.readAt, watches: this.#status.status.watches } } : {}),
    };
  }

  /**
   * Per-Bot confirmable branches added while connected and `botId` is enabled (ADR-059 D9/D14):
   * only `botId`'s own live watch IDs (never another Bot's watches) plus `cloudflare_put_secret` when a secret waits in custody.
   */
  confirmable(botId: string): ConfirmableSpec[] {
    const ctx = this.context();
    if (!this.connected() || !ctx.bots.includes(botId)) return [];
    const liveIds = this.#watchStore.liveWatches(botId).map(row => row.id);
    const branches: ConfirmableSpec[] = watchBranches(this.#options.catalog, liveIds) as ConfirmableSpec[];
    const names = Object.entries(ctx.secrets).filter(([, state]) => state === 'in_custody').map(([name]) => name);
    if (names.length) {
      branches.push({
        action: CLOUDFLARE_PUT_SECRET, runDeadlineMs: CLOUDFLARE_RUN_DEADLINE_MS,
        draft: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', enum: names } } },
      });
    }
    return branches;
  }

  /** Pull-source `watch_create` and `watch_update` drafts require an async Worker `/v1/dry-run` before staging a card (ADR-059 D9). */
  needsPrepare(action: string, draft: Json): boolean {
    if (action !== 'watch_create' && action !== 'watch_update') return false;
    const config = (draft !== null && typeof draft === 'object' && !Array.isArray(draft) ? (draft as { config?: unknown }).config : undefined);
    const checked = checkWatchConfig(config, this.#options.catalog);
    return checked.ok && checked.source.channel.mode === 'do_alarm_pull';
  }

  /**
   * Runs the live Worker `/v1/dry-run` for a deferred pull watch card proposal, persisting its `watch_checks` row and
   * `WatchPullPreview` in `watch.sqlite` on success, or returning `watch_dry_run_failed:<code>` on failure (ADR-059 D9).
   */
  async prepareCard(pending: PendingCard, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    const action = pending.action.action;
    if (!isWatchAction(action)) return { ok: true };
    // W-004: settle any pre-existing 'checking' watch_checks row (e.g. from an interrupted run before restart) on every early rejection.
    const failExistingCheck = (reason: string): { readonly ok: false; readonly reason: string } => {
      this.#watchStore.updateWatchCheck(pending.id, { status: 'failed', errorCode: reason, updatedAt: this.#now() });
      return { ok: false, reason };
    };
    const ctx = this.context();
    const { pendingCreates, pendingPushPeers } = this.#pendingReservations(pending.botId, pending.id);
    let write: ReturnType<typeof validateWatchProposal>;
    try {
      write = validateWatchProposal({
        watches: this.#watchStore.watchRows(),
        botId: pending.botId,
        action,
        draft: pending.action.draft,
        context: ctx,
        pendingCreates,
        pendingPushPeers,
        newIdSeed: pending.id,
      });
    } catch (error) {
      return failExistingCheck(error instanceof WatchError ? error.reason : errorText(error));
    }
    if (write.source.channel.mode !== 'do_alarm_pull') return { ok: true };
    if (this.#binding?.state !== 'connected') return failExistingCheck('watch_not_connected');
    if (!this.connected()) {
      const checked = await this.#probeStatus();
      if (checked === 'upgrade_needed' || this.facts().connection === 'upgrade_needed') return failExistingCheck('watch_upgrade_needed');
      if (checked !== 'connected' || !this.connected()) return failExistingCheck('watch_unreachable');
    }
    const startedAt = this.#now();
    this.#watchStore.putWatchCheck({
      checkId: pending.id,
      botId: pending.botId,
      action,
      watchId: write.watchId,
      version: write.version,
      config: write.config,
      targetState: write.state,
      status: 'checking',
      cardId: pending.id,
      createdAt: startedAt,
      updatedAt: startedAt,
    });
    // GK-005: settle the 'checking' row immediately if `signal` aborts while /v1/dry-run is in flight,
    // and guard post-await writes so a late response can never overwrite an already-settled row.
    let settled = false;
    const settleFailed = (code: string): void => {
      if (settled || this.#closed) return;
      settled = true;
      this.#watchStore.putWatchCheck({
        checkId: pending.id,
        botId: pending.botId,
        action,
        watchId: write.watchId,
        version: write.version,
        config: write.config,
        targetState: write.state,
        status: 'failed',
        errorCode: code,
        cardId: pending.id,
        createdAt: startedAt,
        updatedAt: this.#now(),
      });
    };
    const onAbort = (): void => { settleFailed('watch_dry_run_aborted'); };
    if (signal.aborted) {
      onAbort();
      return { ok: false, reason: 'watch_dry_run_failed:watch_dry_run_aborted' };
    }
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await this.#dryRun(write.config);
      if (settled || signal.aborted) {
        settleFailed('watch_dry_run_aborted');
        return { ok: false, reason: 'watch_dry_run_failed:watch_dry_run_aborted' };
      }
      const finishedAt = this.#now();
      if (!result.ok) {
        settled = true;
        if (!this.#closed) {
          this.#watchStore.putWatchCheck({
            checkId: pending.id,
            botId: pending.botId,
            action,
            watchId: write.watchId,
            version: write.version,
            config: write.config,
            targetState: write.state,
            status: 'failed',
            errorCode: result.code,
            cardId: pending.id,
            createdAt: startedAt,
            updatedAt: finishedAt,
          });
        }
        return { ok: false, reason: `watch_dry_run_failed:${result.code}` };
      }
      const preview: WatchPullPreview = {
        value: result.value,
        asOf: result.asOf,
        checkedAt: result.checkedAt,
        satisfied: result.satisfied,
        nextCheckAt: result.nextCheckAt,
        usage: watchUsage(this.#watchStore.watchRows(), this.#options.catalog, write.watchId, write.config),
      };
      settled = true;
      if (!this.#closed) {
        this.#watchStore.putWatchCheck({
          checkId: pending.id,
          botId: pending.botId,
          action,
          watchId: write.watchId,
          version: write.version,
          config: write.config,
          targetState: write.state,
          preview,
          status: 'ready',
          cardId: pending.id,
          createdAt: startedAt,
          updatedAt: finishedAt,
        });
      }
      return { ok: true };
    } catch (error) {
      const code = settled || signal.aborted
        ? 'watch_dry_run_aborted'
        : error instanceof WatchInboxError ? error.code : errorCode(error);
      settleFailed(code);
      return { ok: false, reason: `watch_dry_run_failed:${code}` };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Synchronous pre-staging draft validator for `watch_*` and `cloudflare_put_secret` cards. */
  validateDraft(action: string, draft: Json, botId?: string, openCards?: readonly WatchOpenCard[]): string | undefined {
    const ctx = this.context();
    if (isWatchAction(action)) {
      if (ctx.connection === 'none') return 'watch_not_connected';
      if (ctx.connection === 'upgrade_needed') return 'watch_upgrade_needed';
      if (!this.connected()) return 'watch_unreachable';
      const targetBot = botId ?? '';
      const targetWatchId = action === 'watch_update' && draft !== null && typeof draft === 'object' && !Array.isArray(draft)
        && typeof (draft as { watchId?: unknown }).watchId === 'string'
        ? (draft as { watchId: string }).watchId
        : undefined;
      const { pendingCreates, pendingPushPeers } = this.#pendingReservations(targetBot, undefined, openCards, targetWatchId);
      try {
        validateWatchProposal({
          watches: this.#watchStore.watchRows(),
          botId: targetBot,
          action,
          draft,
          context: ctx,
          pendingCreates,
          pendingPushPeers,
        });
        return undefined;
      } catch (error) {
        return error instanceof WatchError ? error.reason : errorText(error);
      }
    }
    if (action === CLOUDFLARE_PUT_SECRET) {
      if (ctx.connection === 'none') return 'watch_not_connected';
      if (ctx.connection === 'upgrade_needed') return 'watch_upgrade_needed';
      if (!this.connected()) return 'watch_unreachable';
      if (botId !== undefined && !ctx.bots.includes(botId)) return 'watch_not_enabled';
      const name = (draft as { name?: unknown } | null)?.name;
      if (typeof name !== 'string' || ctx.secrets[name] !== 'in_custody') return 'watch_secret_missing';
    }
    return undefined;
  }

  /** Projects a `watch_*` K8 confirmation card into a structured `WatchSubject` without K8 storing `card.watch`. */
  previewCard(card: Card): WatchSubject | undefined {
    const action = card.action.action;
    if (!isWatchAction(action)) return undefined;
    const draft = (card.action.draft !== null && typeof card.action.draft === 'object' && !Array.isArray(card.action.draft)
      ? card.action.draft : {}) as { watchId?: unknown; config?: unknown };
    if (action === 'watch_create' || action === 'watch_update') {
      const check = checkWatchConfig(draft.config, this.#options.catalog);
      if (!check.ok) return undefined;
      const watchId = action === 'watch_create'
        ? newWatchId(card.id)
        : typeof draft.watchId === 'string' ? draft.watchId : undefined;
      if (!watchId) return undefined;
      const cached = this.#watchStore.watchCheckByCard(card.id)?.preview;
      const preview = cached ?? (check.source.channel.mode === 'signed_vendor_push'
        ? {
            pushPath: `${WATCH_ROUTES.push}/${check.source.id}`,
            vendor: check.source.channel.vendor,
            usage: watchUsage(this.#watchStore.watchRows(), this.#options.catalog, watchId, check.config),
          }
        : undefined);
      return {
        kind: 'watch',
        action,
        watchId,
        config: check.config,
        source: { label: check.source.label, unit: check.source.unit },
        ...(preview === undefined ? {} : { preview }),
      };
    }
    const row = typeof draft.watchId === 'string' ? this.#watchStore.watch(draft.watchId) : undefined;
    if (!row) return undefined;
    const source = this.#options.catalog.find(entry => entry.id === row.config.source.id);
    return {
      kind: 'watch',
      action,
      watchId: row.id,
      config: row.config,
      ...(source ? { source: { label: source.label, unit: source.unit } } : {}),
    };
  }

  /**
   * Whether the watch plugin is connected AND verified compatible with this Host's template digest and generation (F3).
   * Fails closed (`false`) when compatibility is mismatched (`upgrade_needed`) or unverified (`#status === undefined`).
   */
  connected(): boolean {
    return this.#binding?.state === 'connected'
      && !this.#aheadOfRecord
      && !this.#templateMismatch
      && this.#status?.connection === 'connected';
  }

  /**
   * Prepares enablement, open-card lookup, credential presence, Cloudflare auth, and live Worker digest compatibility
   * BEFORE `Conversation.open` / `bot.recover()`, so persisted pending pull proposals and confirmed unstarted watch
   * cards recover against a verified matching Worker and fail closed against mismatched/unverified Workers (`R3`, `F3`).
   */
  async prepare(input: WatchPrepareInput): Promise<void> {
    this.#enabledBots = input.enabledBots;
    if (input.openCards) this.#openCards = input.openCards;
    await Promise.all([this.#refreshPresence(), this.#refreshAuth(), this.#probeStatus()]);
    this.#hookCfProvisioned();
    this.#prepared = true;
  }

  /** Binds the Host turn port, drains uncommitted hits from `watch.sqlite`, and starts the inbox reader. */
  async bind(port: WatchK8Port): Promise<void> {
    if (this.#port) throw new Error('Watches are already bound');
    this.#port = port;
    if (port.enabledBots) this.#enabledBots = port.enabledBots;
    if (port.openCards) this.#openCards = port.openCards;
    this.#controller = createWatchHitController({
      store: this.#watchStore,
      catalog: this.#options.catalog,
      host: port,
      now: () => this.#now(),
    });
    if (!this.#prepared) {
      await Promise.all([this.#refreshPresence(), this.#refreshAuth(), this.#probeStatus()]);
      this.#hookCfProvisioned();
      this.#prepared = true;
    } else if (this.#binding?.state === 'connected' && this.#status === undefined) {
      await this.#probeStatus();
    }
    // W-004: settle any leftover 'checking' rows whose PendingCard no longer exists after recovery.
    this.#reconcileOrphanedChecks();
    // Drain any uncommitted pending hits persisted before an earlier crash before pulling new pages.
    await this.#controller.recover().catch(error => this.#failed(error));
    // K8 built its offer before this presence was read: a secret waiting in custody adds `cloudflare_put_secret` now.
    await port.offerChanged();
    this.#startReader();
    if (this.#binding?.state === 'connected' && this.#pendingWritesFor(this.#binding).length > 0) this.#schedulePendingWriteReconcile();
    // A restart after a template switch finishes writing its watches back (D5 step 4).
    if (this.#binding?.state === 'connected' && this.#binding.restoring) void this.restoreWatches().catch(error => this.#failed(error));
  }

  #reconcileOrphanedChecks(): void {
    const open = this.#port?.openCards?.() ?? this.#openCards?.();
    if (!open) return;
    const activeIds = new Set(open.map(card => card.id));
    const now = this.#now();
    for (const check of this.#watchStore.watchChecks('checking')) {
      const id = check.cardId ?? check.checkId;
      if (!activeIds.has(id)) {
        this.#watchStore.updateWatchCheck(check.checkId, {
          status: 'failed',
          errorCode: 'watch_check_interrupted',
          updatedAt: now,
        });
      }
    }
  }

  /** Triggers an async drain of held local pending hits and syncs Worker acks once a watch's open Turn settles (`F1`, ADR-059 D8). */
  drainPendingHits(): void {
    if (this.#closed || !this.#controller) return;
    if (this.#drainingPendingHits) {
      this.#drainPendingAgain = true;
      return;
    }
    const hasPending = this.#watchStore.hasPendingTurnGroups();
    const binding = this.#binding;
    const hasUnacked = binding?.state === 'connected' && this.#reader !== undefined
      && this.#watchStore.hasUnackedCommittedHits(binding.bindingId, binding.generation);
    if (binding?.state === 'connected' && this.#pendingWritesFor(binding).length > 0) this.#schedulePendingWriteReconcile();
    if (!hasPending && !hasUnacked) return;
    this.#drainingPendingHits = true;
    this.#drainPendingAgain = false;
    void (async () => {
      if (hasPending) {
        const committed = await this.#controller!.recover();
        if (committed > 0) this.#options.changed();
      }
      await this.#syncAckThrough();
    })()
      .catch(error => this.#failed(error))
      .finally(() => {
        this.#drainingPendingHits = false;
        if (this.#drainPendingAgain && !this.#closed) {
          this.#drainPendingAgain = false;
          this.drainPendingHits();
        }
      });
  }

  /** The connector of watch cards and `cloudflare_put_secret` (ADR-058 D4): it takes the card over and settles it later. */
  connector(port: CardPort): (card: CardStart, signal: AbortSignal) => boolean {
    return (card, signal) => {
      if (!(WATCH_ACTIONS as readonly string[]).includes(card.action) && card.action !== CLOUDFLARE_PUT_SECRET) return false;
      // Serialize watch card validation and Worker/SQLite writes against concurrent cards, upgrades, and disconnects.
      const run = card.action === CLOUDFLARE_PUT_SECRET
        ? this.#putSecretCard(card)
        : this.#serial(async () => {
          if (this.#closed || signal.aborted) throw new CloudflareCustodyError('watch_cancelled', 'Card cancelled before start');
          return this.#watchCard(card, port);
        });
      void run.then(result => ({ result }), (error: unknown) => ({ error: `${errorCode(error)}: ${errorText(error)}` }))
        .then(async outcome => {
          if (this.#closed || signal.aborted) return;
          await port.settle(card.id, outcome);
          if ('result' in outcome && card.action !== CLOUDFLARE_PUT_SECRET) void this.refresh().catch(error => this.#failed(error));
          this.#options.changed();
        })
        .catch((error: unknown) => { console.error(`Watch card ${card.id} could not settle:`, error); });
      return true;
    };
  }

  view(): WatchView {
    const binding = this.#binding;
    const facts = this.facts();
    const rows = this.#watchStore.liveWatches() as (Watch & { state: 'active' | 'paused' })[];
    const runs = new Map(this.#status?.status.watches.map(run => [run.watchId, run]));
    const watches: WatchRowView[] = rows.map(row => {
      const run = runs.get(row.id);
      return {
        id: row.id, botId: row.botId, threadId: this.#port?.mainThreadId(row.botId) ?? row.botId, title: row.config.title, version: row.version, state: row.state,
        health: run?.health ?? null, lastCheckedAt: run?.lastCheckedAt ?? null, nextCheckAt: run?.nextCheckAt ?? null,
        lastValue: run?.lastValue ?? null, lastAsOf: run?.lastAsOf ?? null, lastError: run?.lastError ?? null,
        pendingHits: run?.pendingHits ?? 0, hitTurns: this.#watchStore.countHitTurns(row.id),
        restoring: binding?.state === 'connected' && binding.restoring?.includes(row.id) === true,
        unit: this.#options.catalog.find(source => source.id === row.config.source.id)?.unit ?? '',
      };
    });
    const activeConfigs = rows.flatMap(row => {
      if (row.state !== 'active') return [];
      const checked = checkWatchConfig(row.config, this.#options.catalog);
      return checked.ok ? [checked.config] : [];
    });
    const projected = projectWatchUsage(activeConfigs, this.#options.catalog);
    const connection: WatchConnectionView = binding === null ? { state: 'none' }
      : binding.state === 'connecting' ? { state: 'interrupted', accountId: binding.accountId, scriptName: watchScriptName(binding.bindingId) }
      : {
        state: facts.connection === 'upgrade_needed' ? 'upgrade_needed' : 'connected', accountId: binding.accountId, url: binding.url,
        scriptName: binding.scriptName, generation: binding.generation,
      };
    const upgradeImpact = connection.state === 'upgrade_needed'
      ? analyzeWatchUpgradeImpact(
        rows.map(row => ({
          id: row.id,
          title: row.config.title,
          state: row.state,
          config: row.config,
          health: runs.get(row.id)?.health ?? null,
        })),
        this.#options.catalog,
        { secrets: facts.secrets, now: this.#now() },
      )
      : null;
    const pushEndpoints = binding?.state === 'connected'
      ? this.#options.catalog.flatMap(source => source.channel.mode === 'signed_vendor_push'
        ? [{
            sourceId: source.id,
            label: source.label,
            vendor: source.channel.vendor,
            url: `${binding.url.replace(/\/+$/, '')}${WATCH_ROUTES.push}/${source.id}`,
          }]
        : [])
      : [];
    return {
      connection,
      auth: this.#auth,
      login: this.#login,
      secrets: this.#sourceSecrets.map(name => ({
        name,
        state: facts.secrets[name]!,
        ...(this.#optionalSecrets.has(name) ? { optional: true } : {}),
      })),
      pushEndpoints,
      watches,
      usage: {
        projected: {
          checksPerDay: projected.checksPerDay, rowWritesPerDay: projected.rowWritesPerDay, requestsPerDay: projected.durableObjectRequestsPerDay,
          pushWatchCount: projected.pushWatchCount,
          rowWritesShare: projected.share.durableObjectRowWrites, requestsShare: projected.share.durableObjectRequests, warn: projected.warn,
        },
        today: this.#status ? { day: this.#status.status.day, ...this.#status.status.usage } : null,
        freeTier: {
          requestsPerDay: CLOUDFLARE_FREE_TIER.durableObjectRequestsPerDay,
          rowWritesPerDay: CLOUDFLARE_FREE_TIER.durableObjectRowWritesPerDay,
          workerRequestsPerDay: CLOUDFLARE_FREE_TIER.workerRequestsPerDay,
        },
      },
      statusReadAt: this.#status?.readAt ?? null,
      lastError: this.#lastError ?? null,
      upgradeImpact,
      links: { workers: CLOUDFLARE_DASHBOARD_WORKERS_URL },
    };
  }

  /** The keys store changed (a credential was saved through keys custody): reread which credentials custody holds. */
  credentialsChanged(): Promise<void> {
    return this.#serial(async () => {
      await this.#refreshPresence();
      await this.#port?.offerChanged();
    });
  }

  /**
   * Starts native Cloudflare sign-in via `cf auth login --no-browser` (default device-code) or `cf auth login`
   * (local browser convenience). Emits structured bridge events and updates `view().login` with the verification URL
   * and one-time code; resolves once the challenge arrives or the login exits early (ADR-058 D5).
   */
  async login(mode: 'device-code' | 'browser' = 'device-code'): Promise<void> {
    if (this.#closed) throw new CloudflareCustodyError('watch_closed', 'Watches are closing');
    const cf = this.#options.cf();
    this.#activeLogin?.cancel();
    const startedAt = this.#now();
    this.#lastError = undefined;
    this.#login = { status: 'starting', mode, startedAt };
    this.#emitAuth({ state: 'starting', mode });
    this.#options.changed();

    let resolveChallenge!: () => void;
    const challenged = new Promise<void>(resolve => { resolveChallenge = resolve; });
    const handle = startCloudflareLogin(cf, mode, {
      onChallenge: ({ verificationUrl, userCode }) => {
        if (this.#activeLogin !== handle) return;
        this.#login = { status: 'challenge', mode: 'device-code', verificationUrl, userCode, startedAt };
        this.#emitAuth({ state: 'challenge', mode: 'device-code', verificationUrl, userCode });
        this.#options.changed();
        resolveChallenge();
      },
    });
    this.#activeLogin = handle;

    const settled = handle.finished.then(async result => {
      if (this.#activeLogin === handle) this.#activeLogin = undefined;
      if (this.#closed) return;
      this.#login = { status: 'idle' };
      if (result.ok) {
        this.#lastError = undefined;
        await this.#refreshAuth();
        this.#emitAuth(this.#auth.status === 'signed_in'
          ? { state: 'succeeded', accounts: this.#auth.accounts, ...(this.#auth.email === undefined ? {} : { email: this.#auth.email }) }
          : { state: 'succeeded', accounts: [] });
      } else if (result.code === 'cloudflare_login_cancelled') {
        this.#emitAuth({ state: 'cancelled' });
      } else {
        this.#lastError = { code: result.code, message: result.message, at: this.#now() };
        this.#emitAuth({ state: 'failed', code: result.code, message: result.message });
      }
      this.#options.changed();
    });
    void settled;

    if (mode === 'device-code') {
      const waitMs = this.#options.loginChallengeWaitMs ?? 15_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        challenged,
        settled,
        new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); timer.unref(); }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Cancels an in-progress `cf auth login` flow. */
  async cancelLogin(): Promise<void> {
    const active = this.#activeLogin;
    if (!active) return;
    active.cancel();
    await active.finished;
  }

  /** Signs out of Cloudflare via `cf auth logout` and refreshes `cf auth whoami` (ADR-058 D5). */
  logout(): Promise<void> {
    return this.#serial(async () => {
      const cf = this.#options.cf();
      await this.cancelLogin();
      await logoutCloudflare(cf);
      await this.#refreshAuth();
    });
  }

  /**
   * `cloudflare_connect` (ADR-058 D5), on the owner's press: a fresh binding id and inbox key, a pending record first so
   * a crash leaves a trace, then the deploy through `cf` in custody, then the record.
   */
  connect(accountId: string): Promise<void> {
    return this.#serial(async () => {
      if (!ACCOUNT_ID.test(accountId)) throw new CloudflareCustodyError('custody_request_invalid', 'The account id is 32 hex characters from the Cloudflare dashboard');
      if (this.#binding !== null) throw new CloudflareCustodyError('watch_already_connected', 'Disconnect the current Worker before connecting another');
      this.#options.cf();
      const bindingId = randomBytes(8).toString('hex');
      const inboxKey = generateWatchInboxKey();
      await this.#write({ state: 'connecting', accountId, bindingId });
      let receipt;
      try {
        receipt = await this.#custody({ op: 'connect', accountId, bindingId, inboxKeyHash: await watchInboxKeyHash(inboxKey) });
      } catch (error) {
        // Only a refusal that proves nothing was created clears the record. When the Worker may exist, the record keeps
        // the binding id: the owner sees its script name, deletes it in the dashboard and clears it with Disconnect, and
        // no second connect can start meanwhile.
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code === 'string' && !CONNECT_OUTCOME_UNKNOWN.has(code)) await this.#write(null);
        throw error;
      } finally {
        await this.#refreshPresence();
      }
      // A new Worker starts with an empty hub; the plugin store still holds the watches of an earlier connection, and
      // they are written back exactly as after a template switch (D5 step 4), so a failed write is retried on refresh and restart.
      const ids = this.#watchStore.liveWatches().map(row => row.id);
      const binding: ConnectedBinding = {
        state: 'connected', accountId, bindingId, url: receipt.url, scriptName: receipt.scriptName, generation: receipt.generation,
        inboxKey, secretsInWorker: [], ...(ids.length ? { restoring: ids } : {}),
      };
      await this.#write(binding);
      const ready = await this.#waitUntilReady(binding);
      if (ready) {
        this.#applyStatus(ready.status, ready.connection, ready.snap);
        if (this.#port && this.connected()) {
          try {
            const failures = await this.#restore();
            if (failures.length) this.#failed(restoreFailed(failures));
          } catch (error) {
            this.#failed(error);
          }
        }
      } else if (!this.#closed) {
        // `restoring` stays in the record: Write them back, or the next start, restores once the Worker answers.
        this.#failed(workerNotReady());
      }
      this.#startReader();
      await this.#port?.offerChanged();
    });
  }

  /** `cloudflare_rotate_inbox_key`: the new key's hash replaces the old one through `cf`, then the reader reconnects with the new key (D6). */
  rotateInboxKey(): Promise<void> {
    return this.#serial(async () => {
      const binding = this.#connected();
      this.#options.cf();
      const inboxKey = generateWatchInboxKey();
      await this.#custody({ op: 'rotate_inbox_key', accountId: binding.accountId, bindingId: binding.bindingId, inboxKeyHash: await watchInboxKeyHash(inboxKey) });
      await this.#stopReader();
      await this.#write({ ...binding, inboxKey });
      this.#startReader();
    });
  }

  /**
   * `cloudflare_upgrade_template` on the owner's press, in ADR-059 D5's order: seal the old generation, read its inbox
   * until a page is empty, deploy this app's template as the next generation via `cf`, write the record, rewrite every
   * watch from the ledger, then resume and read the new generation from cursor 0. A switch that did not happen resumes
   * the old generation. A Worker already serving the next generation (a lost receipt) skips straight to the deploy.
   */
  upgradeTemplate(): Promise<void> {
    return this.#serial(async () => {
      const binding = this.#connected();
      const port = this.#bound();
      if (this.facts().connection !== 'upgrade_needed') throw new CloudflareCustodyError('watch_upgrade_not_needed', 'The Worker already runs this app version\'s template');
      this.#options.cf();
      // W-003: reconcile any pending writes bound to the current generation BEFORE sealing/draining and snapshotting liveWatches().
      if (this.#pendingWritesFor(binding).length > 0) {
        const checked = await this.#refreshStatus();
        if (this.#pendingWritesFor(binding).length > 0) {
          throw new CloudflareCustodyError(
            'watch_unreachable',
            checked === 'failed'
              ? 'Could not reach Worker to reconcile pending watch writes before upgrade'
              : 'Pending watch writes must finish reconciling against the current generation before upgrade',
          );
        }
        if (this.#controller) {
          if (this.#watchStore.hasPendingTurnGroups()) await this.#controller.recover();
          await this.#syncAckThrough();
        }
      }
      // A subsequent failed switch may resume this generation, so finish any pending restoration only if the old generation is still verified compatible.
      if (binding.generation > 1 && binding.restoring && this.connected()) {
        const failures = await this.#restore();
        if (failures.length) throw restoreFailed(failures);
      }
      const next = binding.generation + 1;
      let receipt: CloudflareCustodyResults['upgrade_template'];
      try {
        await this.#sealAndDrain(binding);
        receipt = await this.#custody({ op: 'upgrade_template', accountId: binding.accountId, bindingId: binding.bindingId, url: binding.url, generation: next });
      } catch (error) {
        receipt = await this.#unswitch(binding, next, error);
      }
      await this.#stopReader();
      // D5 step 4: the new hub starts empty; the plugin store is the source of every watch it runs. The record names each watch
      // still to write together with the new generation, so a failed write is retried and never switches again.
      const ids = this.#watchStore.liveWatches().map(row => row.id);
      await this.#write({ ...this.#connected(), generation: receipt.generation, restoring: ids });
      this.#status = undefined;
      this.#aheadOfRecord = false;
      this.#templateMismatch = false;
      this.#lastAppliedStatusSeq = ++this.#statusProbeSeq;
      let failures: string[] = [];
      let restoreError: unknown;
      try {
        const checked = await this.#probeStatus();
        if (checked === 'upgrade_needed') {
          throw new CloudflareCustodyError('watch_upgrade_needed', 'Upgrade the Worker before restoring watches');
        }
        if (checked !== 'connected') {
          throw new CloudflareCustodyError('watch_unreachable', 'Could not verify Worker compatibility before restoring watches');
        }
        failures = await this.#restore();
      } catch (error) {
        restoreError = error;
      } finally {
        this.#startReader();
        await port.offerChanged();
      }
      if (restoreError !== undefined) throw restoreError;
      if (failures.length) throw restoreFailed(failures);
    });
  }

  /** Writes back the ledger watches the current generation's hub still lacks (D5 step 4): the owner's retry. */
  restoreWatches(): Promise<void> {
    return this.#serial(async () => {
      this.#connected();
      // W-002: require a fresh verified 'connected' outcome from this refresh call (never accept stale cached status on error).
      const checked = await this.#refreshStatus();
      if (checked === 'upgrade_needed') {
        throw new CloudflareCustodyError('watch_upgrade_needed', 'Upgrade the Worker before restoring watches');
      }
      if (checked !== 'connected') {
        throw new CloudflareCustodyError('watch_unreachable', 'Could not verify Worker compatibility before restoring watches');
      }
      const failures = await this.#restore();
      await this.#refreshStatus();
      if (failures.length) throw restoreFailed(failures);
    });
  }

  /** Restore the remaining watches and release the upgrade gate once every write has succeeded. */
  async #restore(): Promise<string[]> {
    this.#bound();
    if (this.#binding?.state !== 'connected' || !this.#binding.restoring) return [];
    // GK-002: verify live Worker compatibility before EACH restoration write and before resume_generation,
    // immediately aborting and preserving remaining `restoring` entries if a concurrent dry-run or Worker change
    // reports a generation or template mismatch or unreachability.
    const verifyLiveCompatible = async (): Promise<ConnectedBinding> => {
      this.#connected();
      if (this.#aheadOfRecord || this.#templateMismatch || this.facts().connection === 'upgrade_needed') {
        throw new CloudflareCustodyError('watch_upgrade_needed', 'Upgrade the Worker before restoring watches');
      }
      const checked = await this.#refreshStatus();
      if (checked === 'upgrade_needed' || this.#aheadOfRecord || this.#templateMismatch || this.facts().connection === 'upgrade_needed') {
        throw new CloudflareCustodyError('watch_upgrade_needed', 'Upgrade the Worker before restoring watches');
      }
      if (checked !== 'connected' || !this.connected()) {
        throw new CloudflareCustodyError('watch_unreachable', 'Could not verify Worker compatibility before restoring watches');
      }
      return this.#connected();
    };
    const failures: string[] = [];
    for (const watchId of [...this.#binding.restoring]) {
      const binding = await verifyLiveCompatible();
      const row = this.#watchStore.watch(watchId);
      try {
        if (row && row.state !== 'removed') {
          await this.#custody({ op: 'write_watch', url: binding.url, watchId, put: { version: row.version, config: row.config, state: row.state } });
        }
        await this.#restored(watchId);
      } catch (error) {
        failures.push(`${row?.config.title ?? watchId}: ${errorText(error)}`);
      }
    }
    const { restoring, ...binding } = this.#connected();
    if (binding.generation > 1 && restoring?.length === 0) {
      await verifyLiveCompatible();
      try {
        await this.#custody({ op: 'resume_generation', url: binding.url, generation: binding.generation });
        await this.#write(binding);
      } catch (error) {
        failures.push(`Resume generation ${binding.generation}: ${errorText(error)}`);
      }
    }
    return failures;
  }

  /** The current hub holds the ledger's copy of `watchId` (or the ledger removed it): it leaves `restoring`. */
  async #restored(watchId: string): Promise<void> {
    const { restoring, ...binding } = this.#connected();
    if (!restoring?.includes(watchId)) return;
    const left = restoring.filter(id => id !== watchId);
    await this.#write({ ...binding, ...(left.length || binding.generation > 1 ? { restoring: left } : {}) });
  }

  /** D5 steps 1 and 2. A Worker that already serves a later generation has nothing to seal here. */
  async #sealAndDrain(binding: ConnectedBinding): Promise<void> {
    try {
      await this.#custody({ op: 'seal_generation', url: binding.url, generation: binding.generation });
    } catch (error) {
      if (errorCode(error) === 'generation_mismatch') return;
      throw error;
    }
    if (!this.#reader) this.#startReader();
    await this.#reader?.drain();
    if (this.#controller) {
      if (this.#watchStore.hasPendingTurnGroups()) await this.#controller.recover();
      await this.#syncAckThrough();
    }
  }

  /**
   * The switch failed. If the old generation can resume, it checks again and the owner may retry. If it cannot because
   * the Worker already serves the next generation, the upload landed: the deploy is asked again for its receipt.
   */
  async #unswitch(binding: ConnectedBinding, next: number, error: unknown): Promise<CloudflareCustodyResults['upgrade_template']> {
    try {
      await this.#custody({ op: 'resume_generation', url: binding.url, generation: binding.generation });
    } catch (resumeError) {
      if (errorCode(resumeError) === 'generation_mismatch') {
        return this.#custody({ op: 'upgrade_template', accountId: binding.accountId, bindingId: binding.bindingId, url: binding.url, generation: next });
      }
    }
    throw error;
  }

  /** The owner's press writes a data secret from custody into the Worker; the same write as the Bot's card. */
  putSecret(name: string): Promise<void> {
    return this.#serial(() => this.#putSecret(name).then(() => undefined));
  }

  /** Removes a retired data or push-rotation secret from the Worker and local custody (ADR-063 D2.3, O2). */
  deleteSecret(name: string): Promise<void> {
    return this.#serial(async () => {
      const binding = this.#connected();
      if (!this.#sourceSecrets.includes(name)) {
        throw new CloudflareCustodyError('custody_request_invalid', `${name} is not a data-source secret of this app`);
      }
      await this.#custody({ op: 'delete_secret', accountId: binding.accountId, bindingId: binding.bindingId, name });
      const current = this.#connected();
      if (current.secretsInWorker.includes(name)) {
        await this.#write({ ...current, secretsInWorker: current.secretsInWorker.filter(item => item !== name) });
      }
      await this.#refreshPresence();
      await this.#port?.offerChanged();
    });
  }

  /**
   * `cloudflare_disconnect`: the reader stops, custody deletes the Worker admin key, and the Host deletes its inbox key
   * with the record. The Worker stays until the owner deletes it in the dashboard, and `cf` sign-out is separate via
   * `logout()` (ADR-058 D5).
   */
  disconnect(): Promise<void> {
    return this.#serial(async () => {
      const priorBindingId = this.#binding?.state === 'connected' || this.#binding?.state === 'connecting'
        ? this.#binding.bindingId
        : undefined;
      this.#clearPendingWriteReconcile();
      await this.#stopReader();
      await this.#custody({ op: 'disconnect' });
      // GK-003: once custody tears down the binding, retire its pending writes — including all abandoned rows
      // when disconnecting to recover from a damaged/missing binding record (`priorBindingId === undefined`).
      this.#watchStore.retirePendingWritesForBinding(priorBindingId, this.#reconcileInput());
      await this.#write(null);
      this.#status = undefined;
      this.#aheadOfRecord = false;
      this.#templateMismatch = false;
      this.#lastAppliedStatusSeq = ++this.#statusProbeSeq;
      if (this.#controller && this.#watchStore.hasPendingTurnGroups()) {
        await this.#controller.recover().catch(error => this.#failed(error));
      }
      await this.#refreshPresence();
      await this.#port?.offerChanged();
    });
  }

  /** The owner pauses, resumes or removes a watch in Settings › Connectors: Worker first, then plugin SQLite (ADR-059 D9). */
  setWatchState(watchId: string, state: WatchState): Promise<void> {
    return this.#serial(async () => {
      const port = this.#bound();
      const connectedBinding = this.#binding?.state === 'connected' ? this.#binding : undefined;
      if (!this.#watchStore.watch(watchId) && !this.#watchStore.pendingWrite(watchId, connectedBinding?.bindingId, connectedBinding?.generation)) {
        throw new CloudflareCustodyError('watch_not_found', 'No such watch');
      }
      const binding = await this.#reconcileBeforeWrite(watchId);
      const row = this.#watchStore.watch(watchId);
      if (!row || row.state === 'removed') throw new CloudflareCustodyError('watch_not_found', 'No such watch');
      const action: WatchAction = state === 'removed' ? 'watch_remove' : state === 'paused' ? 'watch_pause' : 'watch_resume';
      await this.#withConfigWrite(watchId, async () => {
        this.#watchStore.putPendingWrite({
          watchId: row.id, botId: row.botId, action, version: row.version, config: row.config, targetState: state,
          bindingId: binding.bindingId, generation: binding.generation, createdAt: this.#now(),
        });
        try {
          if (state === 'removed') await this.#custody({ op: 'remove_watch', url: binding.url, watchId });
          else await this.#custody({ op: 'write_watch', url: binding.url, watchId, put: { version: row.version, config: row.config, state } });
        } catch (error) {
          if (isDefiniteWriteRefusal(error)) {
            this.#watchStore.clearPendingWrite(watchId, this.#reconcileInput());
          } else {
            this.#schedulePendingWriteReconcile();
          }
          throw error;
        }
        this.#watchStore.completePendingWrite(watchId, this.#reconcileInput());
      });
      await port.offerChanged();
      await this.#restored(watchId);
      const failures = this.#connected().restoring?.length === 0 ? await this.#restore() : [];
      await this.#refreshStatus();
      this.drainPendingHits();
      if (failures.length) this.#failed(restoreFailed(failures));
    });
  }

  /** Reads `cf auth whoami` and `/v1/status` now (the Settings › Connectors refresh), reconciles pending writes, and re-drains pending hits. */
  refresh(): Promise<void> {
    return this.#serial(async () => {
      await this.#refreshAuth();
      const checked = await this.#refreshStatus();
      const pendingRestore = this.#binding?.state === 'connected' && this.#binding.restoring !== undefined;
      let restoreError: unknown;
      if (this.#port && pendingRestore) {
        if (checked === 'upgrade_needed') {
          // GK-006: propagate coded compatibility refusal when restoration is pending while keeping `restoring` intact.
          restoreError = new CloudflareCustodyError('watch_upgrade_needed', 'Upgrade the Worker before restoring watches');
        } else if (checked !== 'connected') {
          restoreError = new CloudflareCustodyError('watch_unreachable', 'Could not verify Worker compatibility before restoring watches');
        } else {
          try {
            const failures = await this.#restore();
            if (failures.length) this.#failed(restoreFailed(failures));
          } catch (error) {
            restoreError = error;
          }
        }
      }
      if (this.#controller) {
        if (this.#watchStore.hasPendingTurnGroups()) {
          await this.#controller.recover().catch(error => this.#failed(error));
        }
        await this.#syncAckThrough().catch(error => this.#failed(error));
      }
      if (restoreError !== undefined) throw restoreError;
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearPendingWriteReconcile();
    this.#activeLogin?.cancel();
    await this.#activeLogin?.finished.catch(() => {});
    await this.#stopReader();
    await this.#queue.catch(() => {});
    this.#watchStore.close();
  }

  async #watchCard(card: CardStart, cardPort: CardPort): Promise<Json> {
    const owner = cardPort.owner(card.id);
    if (!owner) throw new CloudflareCustodyError('watch_not_found', `Card ${card.id} has no active Bot owner`);
    const action = card.action as WatchAction;
    const draftObj = card.draft !== null && typeof card.draft === 'object' && !Array.isArray(card.draft)
      ? card.draft as { watchId?: unknown }
      : {};
    const targetWatchId = action === 'watch_create'
      ? newWatchId(card.id)
      : typeof draftObj.watchId === 'string' ? draftObj.watchId : undefined;
    const binding = await this.#reconcileBeforeWrite(targetWatchId);
    const { pendingCreates, pendingPushPeers } = this.#pendingReservations(owner.botId, card.id, undefined, targetWatchId);
    const write = validateWatchProposal({
      watches: this.#watchStore.watchRows(),
      botId: owner.botId,
      action,
      draft: card.draft,
      context: this.context(),
      pendingCreates,
      pendingPushPeers,
      newIdSeed: card.id,
    });
    const result = await this.#withConfigWrite(write.watchId, async () => {
      this.#watchStore.putPendingWrite({
        watchId: write.watchId, botId: owner.botId, action, version: write.version, config: write.config,
        targetState: write.state, bindingId: binding.bindingId, generation: binding.generation, cardId: card.id, createdAt: this.#now(),
      });
      let receipt: unknown;
      try {
        receipt = write.state === 'removed'
          ? await this.#custody({ op: 'remove_watch', url: binding.url, watchId: write.watchId })
          : await this.#custody({ op: 'write_watch', url: binding.url, watchId: write.watchId,
            put: { version: write.version, config: write.config, state: write.state } });
      } catch (error) {
        if (isDefiniteWriteRefusal(error)) {
          this.#watchStore.clearPendingWrite(write.watchId, this.#reconcileInput());
        } else {
          this.#schedulePendingWriteReconcile();
        }
        throw error;
      }
      this.#watchStore.completePendingWrite(write.watchId, this.#reconcileInput());
      this.#watchStore.updateWatchCheck(card.id, { status: 'applied', updatedAt: this.#now() });
      return receipt;
    });
    await this.#port?.offerChanged();
    this.drainPendingHits();
    return result as unknown as Json;
  }

  async #putSecretCard(card: CardStart): Promise<Json> {
    const name = (card.draft as { name?: unknown } | null)?.name;
    if (typeof name !== 'string') throw new Error(`Card ${card.id} names no secret`);
    return this.#serial(() => this.#putSecret(name)) as Promise<Json>;
  }

  async #putSecret(name: string): Promise<Json> {
    const binding = this.#connected();
    if (!this.#sourceSecrets.includes(name)) throw new CloudflareCustodyError('custody_request_invalid', `${name} is not a data-source secret of this app`);
    this.#options.cf();
    const result = await this.#custody({ op: 'put_secret', accountId: binding.accountId, bindingId: binding.bindingId, name });
    const current = this.#connected();
    if (!current.secretsInWorker.includes(name)) await this.#write({ ...current, secretsInWorker: [...current.secretsInWorker, name] });
    await this.#port?.offerChanged();
    return result as unknown as Json;
  }

  #readerBase(binding: ConnectedBinding) {
    return {
      binding: { url: binding.url, bindingId: binding.bindingId, generation: binding.generation, templateDigest: this.#digest },
      inboxKey: binding.inboxKey,
      ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
    };
  }

  async #waitUntilReady(binding: ConnectedBinding): Promise<{
    readonly status: WatchStatus;
    readonly connection: ReaderConnection;
    readonly snap: PendingWriteSnapshot;
  } | null> {
    const probe = createWatchInboxReader({ ...this.#readerBase(binding), commit: async () => {} });
    const deadline = this.#now() + WORKER_READY_TIMEOUT_MS;
    for (;;) {
      const snap = this.#snapshotPendingWrites(binding);
      try {
        const result = await probe.status();
        return { ...result, snap };
      } catch {
        const remaining = deadline - this.#now();
        if (this.#closed || remaining <= 0) return null;
        await new Promise(resolve => setTimeout(resolve, Math.min(WORKER_READY_POLL_MS, remaining)));
      }
    }
  }

  #startReader(): void {
    const binding = this.#binding;
    if (this.#closed || !this.#port || !this.#controller || binding?.state !== 'connected' || this.#reader) return;
    const controller = this.#controller;
    const readerBindingId = binding.bindingId;
    const readerGeneration = binding.generation;
    const baseFetch = this.#options.fetch ?? globalThis.fetch;
    // GK-005: allocate the observation sequence at inbox-poll request START (before awaiting GET /v1/inbox)
    // so a delayed earlier inbox generation mismatch cannot overwrite a newer verified /v1/status response.
    let activeInboxProbeSeq = 0;
    const readerFetch: typeof fetch = (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(rawUrl).pathname;
      if (pathname === WATCH_ROUTES.inbox) {
        activeInboxProbeSeq = ++this.#statusProbeSeq;
      } else if (pathname === WATCH_ROUTES.ack && !this.#canSendRemoteAck(readerBindingId, readerGeneration)) {
        // #511 GK-001: fail closed before network dispatch if generation is mismatched or unverified.
        return Promise.reject(new CloudflareCustodyError(
          'watch_ack_fenced',
          `Refused remote ack for binding ${readerBindingId} generation ${readerGeneration}: generation is unverified or mismatched`,
        ));
      }
      return baseFetch(input, init);
    };
    const reader = createWatchInboxReader({
      ...this.#readerBase(binding),
      fetch: readerFetch,
      // D6 & F1/F2: wait for any in-flight config write, persist unseen hits + commit eligible Bot turn(s), and ack ONLY contiguous committed seqs
      // when the remote Worker's (bindingId, generation) is still verified (#511 GK-001).
      commit: async hits => {
        await this.#waitForConfigWrites();
        const result = await controller.ingestPage(readerBindingId, hits);
        if (this.#binding?.state === 'connected' && this.#pendingWritesFor(this.#binding).length > 0) {
          this.#schedulePendingWriteReconcile();
        }
        this.#options.changed();
        return { ackThrough: this.#canSendRemoteAck(readerBindingId, readerGeneration) ? result.ackThrough : 0 };
      },
      onAck: through => { controller.markAcked(readerBindingId, readerGeneration, through); this.#options.changed(); },
      openDoorbell: this.#options.openDoorbell ?? platformDoorbell,
      onError: error => {
        if (this.#reader !== reader) return;
        if (errorCode(error) === 'watch_inbox_generation_mismatch') {
          const current = this.#binding;
          if (current?.state !== 'connected' || current.bindingId !== readerBindingId || current.generation !== readerGeneration) return;
          this.#applyStatusFailure(error, {
            probeSeq: activeInboxProbeSeq,
            bindingId: readerBindingId,
            generation: readerGeneration,
            eligible: new Map(),
          });
          return;
        }
        this.#failed(error);
      },
    });
    this.#reader = reader;
    reader.start();
    void this.#refreshStatus().catch(() => {});
  }

  /**
   * Single owning boundary deciding whether a remote `POST /v1/inbox/ack` may be sent for `(expectedBindingId, expectedGeneration)`.
   * Allows same-generation template-only mismatches (`upgrade_needed` on matching binding+gen) so pre-upgrade draining completes,
   * and refuses any observed generation mismatch (`#aheadOfRecord`), changed binding, or unverified generation (#511 GK-001).
   */
  #canSendRemoteAck(expectedBindingId: string, expectedGeneration: number): boolean {
    if (this.#closed || this.#aheadOfRecord) return false;
    const binding = this.#binding;
    if (binding?.state !== 'connected' || binding.bindingId !== expectedBindingId || binding.generation !== expectedGeneration) return false;
    const verified = this.#status?.status;
    return verified !== undefined && verified.bindingId === expectedBindingId && verified.generation === expectedGeneration;
  }

  #pendingWritesFor(binding: ConnectedBinding) {
    return this.#watchStore.pendingWrites(binding.bindingId, binding.generation);
  }

  #snapshotPendingWrites(binding: ConnectedBinding): PendingWriteSnapshot {
    const probeSeq = ++this.#statusProbeSeq;
    const eligible = new Map<string, PendingWriteFingerprint>();
    for (const pw of this.#pendingWritesFor(binding)) {
      if (this.#activeConfigWriteIds.has(pw.watchId)) continue;
      eligible.set(pw.watchId, {
        action: pw.action,
        version: pw.version,
        targetState: pw.targetState,
        ...(pw.bindingId === undefined ? {} : { bindingId: pw.bindingId }),
        ...(pw.generation === undefined ? {} : { generation: pw.generation }),
        createdAt: pw.createdAt,
      });
    }
    return { probeSeq, bindingId: binding.bindingId, generation: binding.generation, eligible };
  }

  #applyStatus(status: WatchStatus, connection: ReaderConnection, snap: PendingWriteSnapshot): StatusRefreshOutcome {
    const binding = this.#binding;
    if (binding?.state !== 'connected' || binding.bindingId !== snap.bindingId || binding.generation !== snap.generation) return 'failed';
    if (status.bindingId !== snap.bindingId || status.generation !== snap.generation) return 'failed';
    // R1, W-001 & GK-001: ignore stale out-of-order status responses older than the latest applied observation or mismatch.
    if (snap.probeSeq < this.#lastAppliedStatusSeq) {
      return this.#aheadOfRecord || this.#templateMismatch || this.#status?.connection === 'upgrade_needed'
        ? 'upgrade_needed'
        : this.#status?.connection === 'connected' ? 'connected' : 'failed';
    }
    this.#lastAppliedStatusSeq = snap.probeSeq;
    const wasConnected = this.connected();
    const wasFacts = this.facts().connection;
    this.#status = { status, connection, readAt: this.#now() };
    this.#aheadOfRecord = false;
    this.#templateMismatch = connection === 'upgrade_needed';
    this.#lastError = undefined;
    // W-003: watch-inbox.v1 /v1/status is wire-stable across template upgrades, so reconcile matching-generation pending writes on upgrade_needed too.
    if (connection === 'connected' || connection === 'upgrade_needed') {
      this.#reconcilePendingWrites(status, snap);
    }
    if (this.#watchStore.hasUnackedCommittedHits(binding.bindingId, binding.generation)) {
      this.drainPendingHits();
    }
    if (this.connected() !== wasConnected || this.facts().connection !== wasFacts) {
      void this.#port?.offerChanged().catch(error => this.#failed(error));
    }
    this.#options.changed();
    return connection;
  }

  /**
   * W-001, GK-001 & #515 GK-001: Fences status, dry-run, and custody compatibility failures on the same
   * `(probeSeq, bindingId, generation)` sequence as `#applyStatus`. Accepted `watch_inbox_generation_mismatch`,
   * custody `generation_mismatch`, and `watch_upgrade_needed` advance `#lastAppliedStatusSeq`, clear `#status`,
   * and retain incompatible state until a newer matching probe succeeds; stale failures from older probes or prior
   * bindings/generations are ignored without mutating connection state.
   */
  #applyStatusFailure(error: unknown, snap: PendingWriteSnapshot): StatusRefreshOutcome {
    const binding = this.#binding;
    if (binding?.state !== 'connected' || binding.bindingId !== snap.bindingId || binding.generation !== snap.generation) return 'failed';
    if (snap.probeSeq < this.#lastAppliedStatusSeq) return 'failed';
    const code = errorCode(error);
    if (code === 'watch_inbox_generation_mismatch' || code === 'generation_mismatch' || code === 'watch_upgrade_needed') {
      this.#lastAppliedStatusSeq = snap.probeSeq;
      const wasConnected = this.connected();
      const wasFacts = this.facts().connection;
      this.#status = undefined;
      if (code === 'watch_inbox_generation_mismatch' || code === 'generation_mismatch') this.#aheadOfRecord = true;
      else this.#templateMismatch = true;
      this.#lastError = { code, message: errorText(error), at: this.#now() };
      if (this.connected() !== wasConnected || this.facts().connection !== wasFacts) {
        void this.#port?.offerChanged().catch(err => this.#failed(err));
      }
      this.#options.changed();
      return 'upgrade_needed';
    }
    this.#failed(error);
    return 'failed';
  }

  /**
   * Single owning boundary for custody RPCs (`#515 GK-001`): captures `(probeSeq, bindingId, generation)` before the
   * call and immediately routes any `generation_mismatch` through `#applyStatusFailure` BEFORE any subsequent `await`.
   */
  async #custody<R extends CloudflareCustodyRequest>(request: R): Promise<CloudflareCustodyResults[R['op']]> {
    const binding = this.#binding?.state === 'connected' ? this.#binding : undefined;
    const snap = binding ? this.#snapshotPendingWrites(binding) : undefined;
    try {
      return await this.#options.custody(request);
    } catch (error) {
      if (snap && errorCode(error) === 'generation_mismatch') {
        this.#applyStatusFailure(error, snap);
      }
      throw error;
    }
  }

  #reconcileInput() {
    return {
      catalog: this.#options.catalog,
      isBotActive: (botId: string) => this.#port?.isBotActive(botId) ?? true,
      now: this.#now(),
    };
  }

  /**
   * Reconciles persisted `watch_pending_writes` (e.g. after lost custody receipts or crashes) against authoritative
   * Worker `/v1/status` (`F2`), strictly scoped to pending writes for `(status.bindingId, status.generation)` (`W-003`)
   * that were already eligible when `snap` started (`R1`).
   */
  #reconcilePendingWrites(status: WatchStatus, snap: PendingWriteSnapshot): void {
    const pending = this.#watchStore.pendingWrites();
    if (pending.length === 0) return;
    const input = this.#reconcileInput();
    let resolved = 0;
    let deferredNewer = false;
    for (const pw of pending) {
      if (this.#activeConfigWriteIds.has(pw.watchId)) continue;
      if (
        (pw.bindingId !== undefined && pw.bindingId !== status.bindingId)
        || (pw.generation !== undefined && pw.generation !== status.generation)
      ) {
        // W-003: never reconcile a pending write against a different binding or replacement generation (e.g. empty gen+1).
        continue;
      }
      const captured = snap.eligible.get(pw.watchId);
      if (
        captured === undefined
        || captured.action !== pw.action
        || captured.version !== pw.version
        || captured.targetState !== pw.targetState
        || captured.bindingId !== pw.bindingId
        || captured.generation !== pw.generation
        || captured.createdAt !== pw.createdAt
      ) {
        // R1: this pending write started or changed AFTER this /v1/status request began — never clear it from stale status!
        deferredNewer = true;
        continue;
      }
      const run = status.watches.find(item => item.watchId === pw.watchId);
      const landed = pw.targetState === 'removed'
        ? run === undefined
        : run !== undefined && (run.version > pw.version || (run.version === pw.version && run.state === pw.targetState));
      if (landed) {
        this.#watchStore.completePendingWrite(pw.watchId, input);
        if (pw.cardId) this.#watchStore.updateWatchCheck(pw.cardId, { status: 'applied', updatedAt: input.now });
      } else {
        this.#watchStore.clearPendingWrite(pw.watchId, input);
      }
      resolved += 1;
    }
    if (resolved > 0) {
      if (this.#binding?.state !== 'connected' || this.#pendingWritesFor(this.#binding).length === 0) {
        this.#clearPendingWriteReconcile();
      }
      void this.#port?.offerChanged().catch(error => this.#failed(error));
      this.drainPendingHits();
    }
    if (deferredNewer) this.#schedulePendingWriteReconcile();
  }

  async #reconcileBeforeWrite(targetWatchId?: string): Promise<ConnectedBinding> {
    const initial = this.#connected();
    // GK-001: always verify live Worker compatibility via a fresh /v1/status check before ANY config mutation,
    // even when zero pending writes exist, so stale cached 'connected' never permits writes to a mismatched generation.
    const checked = await this.#refreshStatus();
    if (checked === 'upgrade_needed' || this.facts().connection === 'upgrade_needed') {
      throw new CloudflareCustodyError('watch_upgrade_needed', 'Upgrade the Worker before changing watches');
    }
    if (checked !== 'connected' || !this.connected()) {
      if (this.#pendingWritesFor(initial).length > 0) this.#schedulePendingWriteReconcile();
      throw new CloudflareCustodyError('watch_unreachable', 'Could not verify Worker compatibility before writing watch');
    }
    const binding = this.#connected();
    if (targetWatchId !== undefined && this.#watchStore.pendingWrite(targetWatchId, binding.bindingId, binding.generation) !== undefined) {
      this.#schedulePendingWriteReconcile();
      throw new CloudflareCustodyError('watch_unreachable', 'Previous write to this watch is still pending Worker reconciliation');
    }
    return binding;
  }

  #schedulePendingWriteReconcile(): void {
    if (this.#closed || this.#binding?.state !== 'connected' || this.#reconcileTimer !== undefined) return;
    if (this.#pendingWritesFor(this.#binding).length === 0) return;
    const base = this.#options.reconcileBackoffMs ?? 1_000;
    const delay = Math.min(base * 2 ** this.#reconcileFailures, 60_000);
    this.#reconcileTimer = setTimeout(() => {
      this.#reconcileTimer = undefined;
      if (this.#closed || this.#binding?.state !== 'connected') return;
      if (this.#pendingWritesFor(this.#binding).length === 0) {
        this.#reconcileFailures = 0;
        return;
      }
      void this.#refreshStatus().finally(() => {
        if (this.#closed || this.#binding?.state !== 'connected') return;
        if (this.#pendingWritesFor(this.#binding).length === 0) {
          this.#reconcileFailures = 0;
        } else {
          this.#reconcileFailures += 1;
          this.#schedulePendingWriteReconcile();
        }
      });
    }, delay);
    this.#reconcileTimer.unref();
  }

  #clearPendingWriteReconcile(): void {
    if (this.#reconcileTimer !== undefined) {
      clearTimeout(this.#reconcileTimer);
      this.#reconcileTimer = undefined;
    }
    this.#reconcileFailures = 0;
  }

  async #probeStatus(): Promise<StatusRefreshOutcome> {
    const binding = this.#binding;
    if (this.#closed || binding?.state !== 'connected') return 'failed';
    const snap = this.#snapshotPendingWrites(binding);
    try {
      const probe = createWatchInboxReader({ ...this.#readerBase(binding), commit: async () => {} });
      const { status, connection } = await probe.status();
      return this.#applyStatus(status, connection, snap);
    } catch (error) {
      return this.#applyStatusFailure(error, snap);
    }
  }

  async #requireVerifiedConnected(): Promise<ConnectedBinding> {
    const binding = this.#connected();
    if (this.facts().connection === 'upgrade_needed') {
      throw new CloudflareCustodyError('watch_upgrade_needed', 'Upgrade the Worker before changing watches');
    }
    if (!this.connected()) {
      const checked = await this.#probeStatus();
      if (checked === 'upgrade_needed' || this.facts().connection === 'upgrade_needed') {
        throw new CloudflareCustodyError('watch_upgrade_needed', 'Upgrade the Worker before changing watches');
      }
      if (checked !== 'connected' || !this.connected()) {
        throw new CloudflareCustodyError('watch_unreachable', 'Could not verify Worker compatibility before writing watch');
      }
    }
    return binding;
  }

  async #syncAckThrough(): Promise<void> {
    const binding = this.#binding;
    const reader = this.#reader;
    const controller = this.#controller;
    if (!reader || !controller || binding?.state !== 'connected') return;
    if (!this.#canSendRemoteAck(binding.bindingId, binding.generation)) return;
    if (!this.#watchStore.hasUnackedCommittedHits(binding.bindingId, binding.generation)) return;
    const through = controller.contiguousAckThrough(binding.bindingId, binding.generation);
    if (through > 0) await reader.ackThrough(through);
  }

  async #stopReader(): Promise<void> {
    const reader = this.#reader;
    this.#reader = undefined;
    await reader?.stop();
  }

  async #refreshStatus(): Promise<StatusRefreshOutcome> {
    const binding = this.#binding;
    if (this.#closed || binding?.state !== 'connected') return 'failed';
    if (this.#reader) {
      const snap = this.#snapshotPendingWrites(binding);
      try {
        const { status, connection } = await this.#reader.status();
        return this.#applyStatus(status, connection, snap);
      } catch (error) {
        return this.#applyStatusFailure(error, snap);
      }
    }
    return this.#probeStatus();
  }

  async #refreshPresence(): Promise<void> {
    try {
      this.#presence = await this.#custody({ op: 'status', sources: this.#sourceSecrets });
    } catch (error) {
      this.#failed(error);
    }
    this.#options.changed();
  }

  async #refreshAuth(): Promise<void> {
    try {
      this.#auth = await readCloudflareAuth(this.#options.cf(), { now: () => this.#now() });
    } catch (error) {
      if (!(error instanceof CloudflareCliNotReadyError)) throw error;
      this.#auth = { status: 'cli_missing', message: error.message };
    }
    this.#options.changed();
  }

  #emitAuth(event: CloudflareLoginEvent): void {
    this.#options.onAuthEvent?.(event);
  }

  #failed(error: unknown): void {
    const code = errorCode(error);
    if (code === 'not_configured' && this.#lastError?.code === 'worker_not_ready') return;
    this.#lastError = { code, message: errorText(error), at: this.#now() };
    this.#options.changed();
  }

  async #write(binding: WatchBinding | null): Promise<void> {
    if (binding === null) await this.#options.store.clear();
    else await this.#options.store.write(binding);
    this.#binding = binding;
    this.#options.changed();
  }

  #connected(): ConnectedBinding {
    const binding = this.#binding;
    if (binding?.state !== 'connected') throw new CloudflareCustodyError('watch_not_connected', 'This device is not connected to Cloudflare');
    return binding;
  }

  #bound(): WatchK8Port {
    if (!this.#port) throw new Error('Watches are not bound yet');
    return this.#port;
  }

  #hookCfProvisioned(): void {
    if (this.#cfHooked) return;
    this.#cfHooked = true;
    void this.#options.cfProvisioned?.then(async () => {
      if (!this.#closed) await this.#refreshAuth();
    }).catch(error => this.#failed(error));
  }

  #pendingReservations(
    botId: string,
    excludeCardId?: string,
    explicitOpenCards?: readonly WatchOpenCard[],
    excludeWatchId?: string,
  ): {
    readonly pendingCreates: number;
    readonly pendingPushPeers: readonly { readonly watchId: string; readonly config: WatchConfig }[];
  } {
    let pendingCreates = 0;
    const pendingPushPeers: { readonly watchId: string; readonly config: WatchConfig }[] = [];
    const countedWatchIds = new Set<string>();
    const cards = explicitOpenCards ?? this.#openCards?.() ?? [];
    for (const card of cards) {
      if (card.id === excludeCardId) continue;
      if (card.action !== 'watch_create' && card.action !== 'watch_update') continue;
      const draft = (card.draft !== null && typeof card.draft === 'object' && !Array.isArray(card.draft)
        ? card.draft : {}) as { watchId?: unknown; config?: unknown };
      const watchId = card.action === 'watch_create'
        ? newWatchId(card.id)
        : typeof draft.watchId === 'string' ? draft.watchId : undefined;
      if (watchId && watchId === excludeWatchId) continue;
      if (watchId) countedWatchIds.add(watchId);
      if (card.action === 'watch_create' && card.botId === botId) pendingCreates += 1;
      const checked = checkWatchConfig(draft.config, this.#options.catalog);
      if (checked.ok && checked.source.channel.mode === 'signed_vendor_push' && watchId) {
        pendingPushPeers.push({ watchId, config: checked.config });
      }
    }
    const pendingForBinding = this.#binding?.state === 'connected'
      ? this.#watchStore.pendingWrites(this.#binding.bindingId, this.#binding.generation)
      : [];
    for (const pw of pendingForBinding) {
      if (pw.targetState === 'removed') continue;
      if (pw.watchId === excludeWatchId || (excludeCardId !== undefined && pw.cardId === excludeCardId)) continue;
      if (countedWatchIds.has(pw.watchId)) continue;
      if (pw.action === 'watch_create' && pw.botId === botId && !this.#watchStore.watch(pw.watchId)) {
        pendingCreates += 1;
      }
      if (pw.action === 'watch_create' || pw.action === 'watch_update') {
        const checked = checkWatchConfig(pw.config, this.#options.catalog);
        if (checked.ok && checked.source.channel.mode === 'signed_vendor_push') {
          pendingPushPeers.push({ watchId: pw.watchId, config: checked.config });
        }
      }
    }
    return { pendingCreates, pendingPushPeers };
  }

  /**
   * Runs Worker `/v1/dry-run` with a pre-request `(probeSeq, bindingId, generation)` snapshot fence (`GK-001`, `GK-002`):
   * any generation or template compatibility mismatch observed by dry-run advances `#lastAppliedStatusSeq` and retains
   * incompatible state until a newer matching observation succeeds.
   */
  async #dryRun(config: WatchConfig) {
    const binding = this.#connected();
    const snap = this.#snapshotPendingWrites(binding);
    const runner = this.#reader ?? createWatchInboxReader({ ...this.#readerBase(binding), commit: async () => {} });
    try {
      return await runner.dryRun(config);
    } catch (error) {
      const code = error instanceof WatchInboxError ? error.code : errorCode(error);
      if (code === 'watch_inbox_generation_mismatch' || code === 'watch_upgrade_needed') {
        this.#applyStatusFailure(error, snap);
        if (code === 'watch_upgrade_needed') await this.#refreshStatus();
      }
      throw error;
    }
  }

  async #withConfigWrite<T>(watchId: string, work: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const prev = this.#inFlightConfigWrite;
    this.#inFlightConfigWrite = prev ? prev.then(() => gate) : gate;
    this.#activeConfigWriteIds.add(watchId);
    try {
      return await work();
    } finally {
      this.#activeConfigWriteIds.delete(watchId);
      release();
      if (this.#inFlightConfigWrite === gate) this.#inFlightConfigWrite = undefined;
    }
  }

  async #waitForConfigWrites(): Promise<void> {
    while (this.#inFlightConfigWrite) {
      const current = this.#inFlightConfigWrite;
      await current;
      if (this.#inFlightConfigWrite === current) this.#inFlightConfigWrite = undefined;
    }
  }

  #now(): number { return this.#options.now?.() ?? Date.now(); }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(() => { this.#lastError = undefined; return work(); });
    this.#queue = run.catch(() => {});
    return run.then(result => { this.#options.changed(); return result; }, (error: unknown) => {
      this.#failed(error);
      throw error;
    });
  }
}
