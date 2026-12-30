/**
 * The Host side of watches (ADR-059) on the desktop: the binding record, the outbound inbox reader, the actions that a Bot
 * can propose, the list of its watches, and the owner's Cloudflare operations. Every Cloudflare write runs in the
 * `byok-cloudflare-custody` role; the Host holds only its inbox key (D6).
 */
import { randomBytes } from 'node:crypto';
import type { BotId } from '@byok-sdk/bot-collaboration';
import type { Card, CardEnd } from '@byok-sdk/bot-collaboration/rules';
import { HostMcpTaskAssertionError } from '@byok-sdk/host';
import type { Action, Call, Outcome } from '@byok-sdk/host/extensions';
import {
  analyzeWatchUpgradeImpact, BOT_WATCH_MAX, checkWatchConfig, CLOUDFLARE_FREE_TIER, projectWatchUsage, WATCH_ACTIONS, WATCH_ROUTES,
  watchManagedSecrets, type WatchAction, type WatchCatalog, type WatchConfig, type WatchSourceDescriptor, type WatchStatus,
} from '@byok-sdk/watch-worker/contract';
import { watchScriptName, watchTemplateDigest, type WatchTemplate } from '@byok-sdk/watch-worker/custody';
import {
  createWatchHitController, isWatchAction, newWatchId, validateWatchProposal, watchBranches, watchContextPack, WatchError,
  WatchPluginStore, watchPromptGuidance, watchUsage,
  type Watch, type WatchCardWrite, type WatchContext, type WatchFacts, type WatchHitController, type WatchPendingWrite, type WatchPullPreview,
  type WatchSecretState, type WatchState,
} from '@byok-sdk/watch-worker/host';
import { createWatchInboxReader, generateWatchInboxKey, WatchInboxError, watchInboxKeyHash, type WatchConnection as ReaderConnection, type WatchInboxReader,
  type WebSocketLike } from '@byok-sdk/watch-worker/inbox';
import {
  CloudflareCliNotReadyError, CLOUDFLARE_DASHBOARD_WORKERS_URL, logoutCloudflare, readCloudflareAuth, startCloudflareLogin,
  type CfCommand, type CloudflareLoginHandle,
} from '../../watch/cf-cli.ts';
import { ACCOUNT_ID, CloudflareCustodyError, type CloudflareCustodyRequest, type CloudflareCustodyResults, type CredentialPresence } from '../../watch/custody/protocol.ts';
import { notDone } from '../bots/action-registry.ts';
import type { ActionGroup, ActionGroupFactory, CardFace, TaskCallers, WatchPort } from '../bots/contract.ts';
import type { CardFailureCode, Undoability } from '../conversation/card-types.ts';
import type { ConnectedBinding, WatchBinding, WatchBindingStore } from './binding.ts';
import type { AskCustody } from './custody-process.ts';
import { WATCH_LIST_TOOL, WATCH_TOOLSET_AUDIENCE, WATCH_TOOLSET_ID, type WatchListHandler, type WatchListOutcome } from '../bots/watch-tool.ts';
import type {
  CloudflareAuthState, CloudflareLoginEvent, CloudflareLoginState, WatchConnectionView, WatchRowView, WatchView,
} from './types.ts';

/** The action that writes the key of a data source from custody into the Worker (ADR-058 D2, ADR-059 D9). */
export const CLOUDFLARE_PUT_SECRET = 'cloudflare_put_secret';
/** One Cloudflare call through the role, which ends after 120 s, and the time to write down that it arrived. */
const PUT_SECRET_LIMIT_MS = 150_000;
/** Stands in a schema for the ids that a Bot can choose. Each turn gets the real ones from {@link ActionGroup.offer}. */
const NO_CHOICE = '_';
/**
 * So long after it was stored, a change that the Worker does not have cannot arrive any more: an action runs 90 s at most,
 * and the custody role is killed 120 s after it started.
 */
export const WRITE_ARRIVES_MS = 90_000 + 120_000;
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
  'custody_request_invalid', 'input_invalid', 'watch_admin_key_missing', 'cloudflare_unauthorized', 'not_configured',
]);

function isDefiniteWriteRefusal(error: unknown): boolean {
  const code = errorCode(error);
  if (DEFINITE_WRITE_REFUSALS.has(code)) return true;
  if (code !== 'worker_route_error') return false;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status >= 400 && status < 500;
  return /\bfailed with 4\d\d\b/.test(errorText(error));
}

/** Errors after which the key of a data source is not in the Worker. */
const DEFINITE_SECRET_REFUSALS: ReadonlySet<string> = new Set([
  'watch_not_connected', 'watch_upgrade_needed', 'watch_unreachable', 'custody_request_invalid', 'watch_secret_missing',
  'cloudflare_unauthorized', 'cloudflare_cli_missing', 'cloudflare_cli_installing', 'cloudflare_cli_unavailable',
]);

const CLOUDFLARE_NOT_READY = 'Cloudflare is not ready on this computer yet. Try again later.';
/**
 * What the owner and the Bot read when an action did not happen, by the code that stands in front of it. An error of the role
 * can hold more than they should see, so a code that is not here becomes `watch_failed`.
 */
const NOT_DONE: Readonly<Partial<Record<CardFailureCode, string>>> = {
  watch_not_connected: 'Cloudflare is not connected. The owner can connect it in Settings, Connectors.',
  watch_not_enabled: 'This Bot may not use Cloudflare. The owner can allow it in the settings of the Bot.',
  watch_upgrade_needed: 'The watches need an update first. The owner can start it in Settings, Connectors.',
  watch_unreachable: 'The watches do not answer now. Try again later.',
  watch_not_found: 'This watch is not there any more.',
  watch_limit: `This Bot has ${BOT_WATCH_MAX} watches already. Remove one first.`,
  watch_push_fanout_limit: 'Too many watches wait for this source already. Remove one first.',
  watch_secret_missing: 'A key of this data source is missing. The owner can add it in Settings, Connectors.',
  watch_state: 'The watch is in this state already.',
  watch_source_unknown: 'This data source is not there any more.',
  watch_config_invalid: 'The settings of the watch do not fit.',
  watch_params_invalid: 'The settings of the watch do not fit this data source.',
  watch_every_invalid: 'This data source cannot be read that often.',
  watch_window_invalid: 'The times of the watch do not fit this data source.',
  watch_unchanged: 'The watch was not changed.',
  card_gone: 'The card is not there any more.',
  watch_cancelled: 'It was stopped before it began.',
  cloudflare_unauthorized: 'The owner has to sign in to Cloudflare first, in Settings, Connectors.',
  cloudflare_cli_missing: CLOUDFLARE_NOT_READY,
  cloudflare_cli_installing: CLOUDFLARE_NOT_READY,
  cloudflare_cli_unavailable: CLOUDFLARE_NOT_READY,
};
const hasWords = (code: string): code is CardFailureCode => Object.hasOwn(NOT_DONE, code);
const notDoneText = (code: string): string => (hasWords(code) ? NOT_DONE[code] : undefined) ?? 'It did not happen.';
const refuse = (code: string): Outcome => notDone(hasWords(code) ? code : 'watch_failed', notDoneText(code));

/** What a card of the watches says it wants. The schema of the action was checked before. */
interface WatchDraft {
  readonly watchId?: string;
  readonly config?: unknown;
}
const secretOf = (draft: string): string => (JSON.parse(draft) as { readonly name: string }).name;

const DESCRIPTIONS: Readonly<Record<WatchAction, string>> = {
  watch_create: 'Creates a watch that tells the owner when a number of a data source reaches a condition. It runs on Cloudflare.',
  watch_update: 'Gives a watch a new configuration.',
  watch_pause: 'Stops the checks of a watch until it is resumed.',
  watch_resume: 'Starts the checks of a paused watch again.',
  watch_remove: 'Removes a watch for good.',
};
const UNDOABILITY: Readonly<Record<WatchAction, Undoability>> = {
  watch_create: 'unknown', watch_update: 'unknown', watch_pause: 'undoable', watch_resume: 'undoable', watch_remove: 'not-undoable',
};

/**
 * A brand-new workers.dev Worker answers `503 not_configured` while its two secrets propagate (~25 s). Wait here in
 * the Host rather than in custody, which runs under `CUSTODY_ROLE_DEADLINE_MS` (120 s).
 */
export const WORKER_READY_POLL_MS = 2_000;
export const WORKER_READY_TIMEOUT_MS = 60_000;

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
  error instanceof WatchError ? error.code : (error as { code?: unknown } | null)?.code as string ?? 'watch_failed';
const isWatchActionWithConfig = (action: WatchAction): boolean => action === 'watch_create' || action === 'watch_update';
const done = (receipt: object): Outcome => ({ kind: 'done', receipt: JSON.stringify(receipt) });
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
  #port: WatchPort | undefined;
  #enabledBots: (() => readonly string[]) | undefined;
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
  /** Ends the requests to the Worker that still run when the reader has stopped. */
  readonly #closing = new AbortController();
  /** Work that nobody waits for, and that uses the store when it is done. */
  readonly #background = new Set<Promise<unknown>>();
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
    // A test read of the last process has no end.
    for (const check of this.#watchStore.watchChecks('checking')) this.#watchStore.deleteWatchCheck(check.checkId);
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
  /** The actions that the owner can allow for good. */
  standingRuleActions(): readonly string[] { return WATCH_ACTIONS; }

  /** What the rules of watches need to know. */
  context(): WatchContext {
    return {
      ...this.facts(),
      bots: this.#enabledBots?.() ?? [],
      catalog: this.#options.catalog,
      hostBranches: [CLOUDFLARE_PUT_SECRET],
    };
  }

  /** Answers {@link WATCH_LIST_TOOL} for the Bot whose turn asks. */
  listHandler(callers: TaskCallers): WatchListHandler {
    const answer = (outcome: WatchListOutcome): Response => Response.json(outcome);
    const inactive = () => answer({ ok: false, failure: { error: 'task_inactive', message: 'This task can no longer list watches' } });
    return async request => {
      const body: unknown = await request.json().catch(() => undefined);
      if (typeof body !== 'object' || body === null || Object.keys(body).length !== 2 || !('assertion' in body) || !('arguments' in body)) {
        return Response.json({ error: 'bad_envelope' }, { status: 400 });
      }
      let caller;
      try {
        ({ caller } = await callers.verify({ assertion: body.assertion, audience: WATCH_TOOLSET_AUDIENCE, toolset: WATCH_TOOLSET_ID }));
      } catch (error) {
        if (!(error instanceof HostMcpTaskAssertionError)) throw error;
        return error.code === 'task_inactive' || error.code === 'toolset_not_offered' ? inactive() : Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      if (caller === null) return inactive();
      if (typeof body.arguments !== 'object' || body.arguments === null || Object.keys(body.arguments).length > 0) {
        return answer({ ok: false, failure: { error: 'invalid_arguments', message: `${WATCH_LIST_TOOL} takes no arguments` } });
      }
      const context = this.context();
      if (!context.bots.includes(caller.bot)) {
        return answer({ ok: false, failure: { error: 'connector_off', message: 'Cloudflare is off for this Bot. The owner can turn it on in the settings of the Bot.' } });
      }
      return answer({ ok: true, value: watchContextPack(this.#watchStore.watchRows(), caller.bot, context) });
    };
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

  /** What a Bot can propose, and what the owner sees of its cards. */
  actions({ askedBy }: Parameters<ActionGroupFactory<object>>[0]): ActionGroup {
    return {
      actions: [
        ...watchBranches(this.#options.catalog, [NO_CHOICE]).map(({ action, draft, runDeadlineMs }): Action => ({
          definition: {
            about: { name: action, description: DESCRIPTIONS[action], inputSchema: JSON.stringify(draft) },
            connector: null, repeatable: true, limitMs: runDeadlineMs,
          },
          check: input => this.#refusal(() => { this.#validate(action, JSON.parse(input) as WatchDraft); }),
          run: async call => {
            const asker = await askedBy(call);
            return asker === null ? refuse('card_gone') : this.#exclusive(() => this.#runWatch(action, call, asker.bot));
          },
          find: call => this.#exclusive(() => this.#findWatch(call.key)),
        })),
        {
          definition: {
            about: {
              name: CLOUDFLARE_PUT_SECRET,
              description: 'Copies the saved key of a data source from this computer to Cloudflare, so that watches can use the source.',
              inputSchema: JSON.stringify({ type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', enum: [NO_CHOICE] } } }),
            },
            connector: null, repeatable: false, limitMs: PUT_SECRET_LIMIT_MS,
          },
          check: input => this.#refusal(() => { this.#requireSavedSecret(secretOf(input)); }),
          run: async call => {
            const asker = await askedBy(call);
            return asker === null ? refuse('card_gone') : this.#exclusive(() => this.#runPutSecret(call, asker.bot));
          },
          find: call => this.#exclusive(async () => {
            const name = secretOf(call.input);
            // The Worker does not tell which keys it has, so only this record can prove it.
            return this.#binding?.state === 'connected' && this.#binding.secretsInWorker.includes(name)
              ? done({ name })
              : { kind: 'unknown', why: 'the Worker does not say which keys it has' };
          }),
        },
      ],
      offer: bot => this.#offer(bot),
      face: (card, end, bot) => this.#face(card, end, bot),
      guidance: watchPromptGuidance(WATCH_LIST_TOOL),
    };
  }

  #offer(bot: BotId): ReturnType<ActionGroup['offer']> {
    const context = this.context();
    if (!this.connected() || !context.bots.includes(bot)) return { names: [], draftChoices: {} };
    const ids = this.#watchStore.liveWatches(bot).map(row => row.id);
    const changes = ids.length === 0 ? [] : WATCH_ACTIONS.filter(action => action !== 'watch_create');
    const saved = Object.entries(context.secrets).filter(([, state]) => state === 'in_custody').map(([name]) => name);
    return {
      names: ['watch_create', ...changes, ...(saved.length === 0 ? [] : [CLOUDFLARE_PUT_SECRET])],
      draftChoices: {
        ...Object.fromEntries(changes.map(action => [action, { watchId: ids }])),
        ...(saved.length === 0 ? {} : { [CLOUDFLARE_PUT_SECRET]: { name: saved } }),
      },
    };
  }

  #face({ id, proposal }: Card, end: CardEnd | null, bot: BotId): CardFace | null {
    if (proposal.kind !== 'action') return null;
    const action = proposal.action.name;
    if (action === CLOUDFLARE_PUT_SECRET) return { subject: { kind: 'secret', name: secretOf(proposal.draft) }, undoability: 'not-undoable' };
    if (!isWatchAction(action)) return null;
    const draft = JSON.parse(proposal.draft) as WatchDraft;
    const watchId = draft.watchId ?? newWatchId(id);
    const undoability = UNDOABILITY[action];
    if (draft.config !== undefined) {
      const checked = checkWatchConfig(draft.config, this.#options.catalog);
      if (!checked.ok) return { subject: { kind: 'unknown', action }, undoability };
      const { config, source } = checked;
      if (end === null) this.#beginTestRead(id, bot, action, watchId, config, source.channel.mode);
      const preview = source.channel.mode === 'signed_vendor_push'
        ? {
            pushPath: `${WATCH_ROUTES.push}/${source.id}`,
            vendor: source.channel.vendor,
            usage: watchUsage(this.#watchStore.watchRows(), this.#options.catalog, watchId, config),
          }
        : this.#watchStore.watchCheckByCard(id)?.preview;
      return {
        subject: { kind: 'watch', action, watchId, config, source: { label: source.label, unit: source.unit }, ...(preview === undefined ? {} : { preview }) },
        undoability,
      };
    }
    const row = this.#watchStore.watch(watchId);
    if (row === undefined) return { subject: { kind: 'unknown', action }, undoability };
    const source = this.#options.catalog.find(entry => entry.id === row.config.source.id);
    return {
      subject: { kind: 'watch', action, watchId, config: row.config, ...(source ? { source: { label: source.label, unit: source.unit } } : {}) },
      undoability,
    };
  }

  /** Reads the number of an open card once in the background, so that the owner sees the value of now before he decides. */
  #beginTestRead(cardId: string, botId: BotId, action: WatchAction, watchId: string, config: WatchConfig, mode: WatchSourceDescriptor['channel']['mode']): void {
    if (mode !== 'do_alarm_pull' || !this.connected() || !this.#isEnabled(botId) || this.#watchStore.watchCheckByCard(cardId) !== undefined) return;
    const row = this.#watchStore.watch(watchId);
    const at = this.#now();
    this.#watchStore.putWatchCheck({
      checkId: cardId, cardId, botId, action, watchId, version: (row?.version ?? 0) + 1, config, targetState: 'active',
      status: 'checking', createdAt: at, updatedAt: at,
    });
    this.#track(this.#testRead(botId, watchId, config).then(read => {
      // The run may have begun in the meantime and has its own row then.
      if (this.#closed || this.#watchStore.watchCheckByCard(cardId)?.status !== 'checking') return;
      this.#watchStore.updateWatchCheck(cardId, 'code' in read
        ? { status: 'failed', errorCode: read.code, updatedAt: this.#now() }
        : { status: 'ready', preview: read, updatedAt: this.#now() });
      this.#options.changed();
    }));
  }

  /** What the source says now, or the code of the reason why it says nothing. */
  async #testRead(botId: BotId, watchId: string, config: WatchConfig): Promise<WatchPullPreview | { readonly code: string }> {
    try {
      const read = await this.#dryRun(botId, config);
      if (!read.ok) return { code: read.code };
      const { value, asOf, checkedAt, satisfied, nextCheckAt } = read;
      return { value, asOf, checkedAt, satisfied, nextCheckAt, usage: watchUsage(this.#watchStore.watchRows(), this.#options.catalog, watchId, config) };
    } catch (error) {
      return { code: errorCode(error) };
    }
  }

  /** Why a Bot cannot propose this now, in words for the Bot. */
  #refusal(check: () => void): string | null {
    try {
      check();
      return null;
    } catch (error) {
      if (error instanceof WatchError) return `${error.reason}. ${notDoneText(error.code)}`;
      if (error instanceof CloudflareCustodyError) return notDoneText(error.code);
      throw error;
    }
  }

  /** @throws {WatchError | CloudflareCustodyError} when the watches cannot be changed now. */
  #requireConnected(): void {
    const { connection } = this.facts();
    if (connection === 'none') throw new WatchError('watch_not_connected');
    if (connection === 'upgrade_needed') throw new WatchError('watch_upgrade_needed');
    if (!this.connected()) throw new CloudflareCustodyError('watch_unreachable', 'The Worker did not answer yet');
  }

  /** Whether the owner lets this Bot use Cloudflare now. He can change it at any time, so ask directly before each request. */
  #isEnabled(botId: BotId): boolean {
    return this.context().bots.includes(botId);
  }

  /** @throws {WatchError} `watch_not_enabled`. */
  #requireEnabled(botId: BotId): void {
    if (!this.#isEnabled(botId)) throw new WatchError('watch_not_enabled');
  }

  /**
   * Checks a proposal. Only a watch that is there tells its Bot. Nobody knows here who proposes a new one, so its card and
   * {@link #runWatch} look at the switch of the Bot.
   */
  #validate(action: WatchAction, draft: WatchDraft): void {
    this.#requireConnected();
    const context = this.context();
    const watch = draft.watchId === undefined ? undefined : this.#watchStore.watch(draft.watchId);
    const botId = watch?.botId ?? '';
    validateWatchProposal({
      watches: this.#watchStore.watchRows(), botId, action, draft, context: watch === undefined ? { ...context, bots: [botId] } : context,
    });
  }

  /** @throws {WatchError | CloudflareCustodyError} when the key is not on this computer, or in the Worker already. */
  #requireSavedSecret(name: string): void {
    this.#requireConnected();
    if (this.facts().secrets[name] !== 'in_custody') throw new WatchError('watch_secret_missing');
  }

  /** Runs under the lock, so that {@link #findWatch} never looks while this can still send. */
  async #runWatch(action: WatchAction, { key, input, signal }: Call, botId: BotId): Promise<Outcome> {
    const draft = JSON.parse(input) as WatchDraft;
    const watchId = draft.watchId ?? newWatchId(key);
    let binding: ConnectedBinding;
    let write: WatchCardWrite;
    try {
      if (this.#closed || signal.aborted) return refuse('watch_cancelled');
      this.#requireEnabled(botId);
      binding = await this.#reconcileBeforeWrite(watchId);
      const validated = validateWatchProposal({
        watches: this.#watchStore.watchRows(), botId, action, draft, context: this.context(),
        ...this.#unsettled(botId, watchId, binding), newIdSeed: key,
      });
      write = validated;
      if (isWatchActionWithConfig(action) && validated.source.channel.mode === 'do_alarm_pull') {
        const read = this.#watchStore.watchCheckByCard(key)?.preview ?? await this.#testRead(botId, watchId, write.config);
        this.#requireEnabled(botId);
        if ('code' in read) return notDone('watch_test_failed', `The test read of the data source did not work (${read.code}).`);
        write = { ...write, preview: read };
      }
    } catch (error) {
      // Nothing was sent.
      return refuse(errorCode(error));
    }
    if (this.#closed || signal.aborted) return refuse('watch_cancelled');
    const at = this.#now();
    const change = { watchId, botId, action, version: write.version, config: write.config, targetState: write.state, cardId: key };
    this.#watchStore.putWatchCheck({ ...change, checkId: key, status: 'ready', ...(write.preview === undefined ? {} : { preview: write.preview }), createdAt: at, updatedAt: at });
    try {
      await this.#send(change, binding);
    } catch (error) {
      this.#failed(error);
      return isDefiniteWriteRefusal(error) ? refuse(errorCode(error)) : { kind: 'unknown', why: `the Worker gave no answer: ${errorCode(error)}` };
    }
    if (!this.#closed) {
      this.drainPendingHits();
      void this.#port?.offerChanged().catch(error => this.#failed(error));
      void this.refresh().catch(error => this.#failed(error));
    }
    return done({ watchId, version: write.version, state: write.state });
  }

  /**
   * What became of the change of a card. Under the lock no run is on its way, so without a stored change nothing was sent.
   * With one, only the Worker can tell.
   */
  async #findWatch(cardId: string): Promise<Outcome> {
    const known = (): Outcome | null => {
      if (this.#watchStore.pendingWrites().some(write => write.cardId === cardId)) return null;
      const check = this.#watchStore.watchCheckByCard(cardId);
      if (check?.status === 'applied') return done({ watchId: check.watchId, version: check.version, state: check.targetState });
      return check?.status === 'cancelled' ? { kind: 'unknown', why: 'Cloudflare was disconnected before the Worker told it' } : refuse('watch_unchanged');
    };
    const now = known();
    if (now !== null) return now;
    await this.#refreshStatus();
    return known() ?? { kind: 'unknown', why: 'the Worker does not have the change, or does not answer' };
  }

  async #runPutSecret({ input, signal }: Call, botId: BotId): Promise<Outcome> {
    if (this.#closed || signal.aborted) return refuse('watch_cancelled');
    if (!this.#isEnabled(botId)) return refuse('watch_not_enabled');
    try {
      const name = secretOf(input);
      this.#requireSavedSecret(name);
      await this.#putSecret(name);
      return done({ name });
    } catch (error) {
      this.#failed(error);
      const code = errorCode(error);
      return DEFINITE_SECRET_REFUSALS.has(code) ? refuse(code) : { kind: 'unknown', why: `Cloudflare gave no clear answer: ${code}` };
    }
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
   * Reads what is there before the first turn starts: the saved keys, the Cloudflare login, and whether the Worker runs
   * the template of this app. A change that waits for its proof is then checked against a Worker that is known to fit.
   */
  async prepare(input: { readonly enabledBots: () => readonly string[] }): Promise<void> {
    this.#enabledBots = input.enabledBots;
    await Promise.all([this.#refreshPresence(), this.#refreshAuth(), this.#probeStatus()]);
    this.#hookCfProvisioned();
  }

  /** Binds the Host turn port, drains uncommitted hits from `watch.sqlite`, and starts the inbox reader. */
  async bind(port: WatchPort): Promise<void> {
    if (this.#port) throw new Error('Watches are already bound');
    this.#port = port;
    this.#controller = createWatchHitController({
      store: this.#watchStore,
      catalog: this.#options.catalog,
      host: port,
      now: () => this.#now(),
    });
    if (this.#binding?.state === 'connected' && this.#status === undefined) await this.#probeStatus();
    // Drain any uncommitted pending hits persisted before an earlier crash before pulling new pages.
    await this.#controller.recover().catch(error => this.#failed(error));
    await port.offerChanged();
    this.#startReader();
    if (this.#binding?.state === 'connected' && this.#pendingWritesFor(this.#binding).length > 0) this.#schedulePendingWriteReconcile();
    // A restart after a template switch finishes writing its watches back (D5 step 4).
    if (this.#binding?.state === 'connected' && this.#binding.restoring) void this.restoreWatches().catch(error => this.#failed(error));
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
    this.#track((async () => {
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
      }));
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
    return this.#serial(async () => { await this.#putSecret(name); });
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
      await this.#send({ watchId: row.id, botId: row.botId, action, version: row.version, config: row.config, targetState: state }, binding);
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
    // The reader still stores the hits that it has. They are acknowledged after the next start: see #canSendRemoteAck.
    await this.#stopReader();
    this.#closing.abort();
    await this.#queue.catch(() => {});
    await Promise.all(this.#background);
    this.#watchStore.close();
  }

  /**
   * Sends one change to the Worker. It is stored first, so that somebody can find out later what became of it when the
   * answer gets lost or the app closes.
   *
   * @throws what the custody role threw. After a {@link isDefiniteWriteRefusal} nothing has changed.
   */
  #send(write: Omit<WatchPendingWrite, 'bindingId' | 'generation' | 'createdAt'>, binding: ConnectedBinding): Promise<void> {
    const { watchId, version, config, targetState } = write;
    return this.#withConfigWrite(watchId, async () => {
      this.#watchStore.putPendingWrite({ ...write, bindingId: binding.bindingId, generation: binding.generation, createdAt: this.#now() });
      try {
        if (targetState === 'removed') await this.#custody({ op: 'remove_watch', url: binding.url, watchId });
        else await this.#custody({ op: 'write_watch', url: binding.url, watchId, put: { version, config, state: targetState } });
      } catch (error) {
        if (isDefiniteWriteRefusal(error)) this.#watchStore.clearPendingWrite(watchId, this.#reconcileInput());
        else this.#schedulePendingWriteReconcile();
        throw error;
      }
      this.#watchStore.completePendingWrite(watchId, this.#reconcileInput());
    });
  }

  async #putSecret(name: string): Promise<CloudflareCustodyResults['put_secret']> {
    const binding = this.#connected();
    if (!this.#sourceSecrets.includes(name)) throw new CloudflareCustodyError('custody_request_invalid', `${name} is not a data-source secret of this app`);
    this.#options.cf();
    const result = await this.#custody({ op: 'put_secret', accountId: binding.accountId, bindingId: binding.bindingId, name });
    const current = this.#connected();
    if (!current.secretsInWorker.includes(name)) await this.#write({ ...current, secretsInWorker: [...current.secretsInWorker, name] });
    await this.#port?.offerChanged();
    return result;
  }

  #readerBase(binding: ConnectedBinding) {
    return {
      binding: { url: binding.url, bindingId: binding.bindingId, generation: binding.generation, templateDigest: this.#digest },
      inboxKey: binding.inboxKey,
      fetch: this.#fetch,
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
      return this.#fetch(input, init);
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
    this.#track(this.#refreshStatus().catch(() => {}));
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
      } else if (input.now - pw.createdAt < WRITE_ARRIVES_MS) {
        // It may still arrive, so nobody may say yet that it did not happen.
        deferredNewer = true;
        continue;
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
      this.#track(this.#refreshStatus().finally(() => {
        if (this.#closed || this.#binding?.state !== 'connected') return;
        if (this.#pendingWritesFor(this.#binding).length === 0) {
          this.#reconcileFailures = 0;
        } else {
          this.#reconcileFailures += 1;
          this.#schedulePendingWriteReconcile();
        }
      }));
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

  #bound(): WatchPort {
    if (!this.#port) throw new Error('Watches are not bound yet');
    return this.#port;
  }

  #hookCfProvisioned(): void {
    void this.#options.cfProvisioned?.then(async () => {
      if (!this.#closed) await this.#refreshAuth();
    }).catch(error => this.#failed(error));
  }

  /** What counts beside the stored watches: changes of which nobody knows yet whether they arrived. */
  #unsettled(botId: string, watchId: string, binding: ConnectedBinding): {
    readonly pendingCreates: number;
    readonly pendingPushPeers: readonly { readonly watchId: string; readonly config: WatchConfig }[];
  } {
    const others = this.#pendingWritesFor(binding).filter(write => write.targetState !== 'removed' && write.watchId !== watchId);
    return {
      pendingCreates: others.filter(write => write.action === 'watch_create' && write.botId === botId && !this.#watchStore.watch(write.watchId)).length,
      pendingPushPeers: others.filter(write => {
        const checked = isWatchActionWithConfig(write.action) ? checkWatchConfig(write.config, this.#options.catalog) : null;
        return checked?.ok === true && checked.source.channel.mode === 'signed_vendor_push';
      }),
    };
  }

  /**
   * Runs Worker `/v1/dry-run` with a pre-request `(probeSeq, bindingId, generation)` snapshot fence (`GK-001`, `GK-002`):
   * any generation or template compatibility mismatch observed by dry-run advances `#lastAppliedStatusSeq` and retains
   * incompatible state until a newer matching observation succeeds.
   */
  async #dryRun(botId: BotId, config: WatchConfig) {
    const binding = this.#connected();
    const snap = this.#snapshotPendingWrites(binding);
    const runner = createWatchInboxReader({
      ...this.#readerBase(binding),
      fetch: async (input, init) => {
        this.#requireEnabled(botId);
        return this.#fetch(input, init);
      },
      commit: async () => {},
    });
    try {
      return await runner.dryRun(config);
    } catch (error) {
      // The reader says only that the Worker did not answer.
      this.#requireEnabled(botId);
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

  readonly #fetch: typeof fetch = (input, init) =>
    (this.#options.fetch ?? globalThis.fetch)(input, { ...init, signal: this.#closing.signal });

  /** Lets {@link close} wait for it. */
  #track(work: Promise<unknown>): void {
    const done = work.catch((error: unknown) => this.#failed(error)).finally(() => this.#background.delete(done));
    this.#background.add(done);
  }

  #now(): number { return this.#options.now?.() ?? Date.now(); }

  /** One change of the connection or of a watch at a time. Whoever has the lock knows that no other change is on its way. */
  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => {});
    return run;
  }

  /** What the owner does himself: a failure stays in {@link view} until the next one. */
  #serial<T>(work: () => Promise<T>): Promise<T> {
    return this.#exclusive(() => { this.#lastError = undefined; return work(); }).then(result => { this.#options.changed(); return result; }, (error: unknown) => {
      this.#failed(error);
      throw error;
    });
  }
}
