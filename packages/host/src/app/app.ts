import type { AttemptId, InstallationId, RunId, TenantId } from '@byok-sdk/kernel';
import { principalTenant } from '@byok-sdk/kernel/internal';
import {
  ByokCloudError,
  type ActivityBounds,
  type AgentMessageDraftCursor,
  type BoardItem,
  type BoardItemInput,
  type CoreStores,
  type Clock,
  type CloudCrypto,
  type CloudStores,
  type DeviceAssertionReplayAuthority,
  type DeviceRecord,
  type MaintenanceReport,
  type PairingCodeInfo,
  type PresenceHint,
  type ProofReceiptRetentionOptions,
  type Revocation,
  type TenantReadiness,
  createInProcessMailboxWake,
} from '@byok-sdk/store';
import {
  DEFAULT_ACTIVITY_BOUNDS,
  DEFAULT_BOARD_CHANNEL_MAX_BYTES,
  DEFAULT_BOARD_TITLE_MAX_BYTES,
  DEFAULT_RETENTION_POLICY,
  type ResolvedProofReceiptRetention,
  assertBoardLabels,
  resolveProofReceiptRetention,
} from '@byok-sdk/store/internal';
import { BYOK_CAPABILITIES_PATH, BYOK_CHALLENGE_PATH, BYOK_PAIR_PATH, BYOK_TOKEN_PATH, type CapabilityDeclaration, type PairResponse } from '@byok-sdk/wire';
import {
  BYOK_AGENT_HOME_PROJECTION_COMPLETION_ROUTE,
  BYOK_EVENTS_PATH,
  BYOK_INPUT_PREPARATION_COMPLETION_ROUTE,
  BYOK_INPUT_PREPARATION_STATUS_ROUTE,
  BYOK_MESSAGES_PATH,
} from '@byok-sdk/wire/internal';
import { runMaintenanceSteps } from '../api/maintenance.js';
import { type AuthPlane, PAIRING_CODE_PRODUCT_ID_MAX_LENGTH, createAuthPlane } from '../auth/plane.js';
import type { TokenSigner } from '../auth/tokens.js';
import { CLOUD_CAPABILITIES, assertDeclarationMatchesPorts, capabilityDeclarationForPorts, declares, parseDeclaration } from '../capabilities.js';
import { challengeHandler, pairHandler, tokenHandler } from '../handlers/auth.js';
import { capabilitiesHandler } from '../handlers/capabilities.js';
import type { ByokCloudObserver } from '../inbound.js';
import { type CloudRouteHandler, CloudRouteRegistry, type RouteDescriptor } from '../router/registry.js';
import type { Runs } from '../runs/runs.js';
import { toMachineInfo } from '../snapshot.js';
import type { AuthenticatedTaskAssertion } from '../device-assertion-auth.js';
import type { VerifyHostMcpTaskAssertionInput } from '../task-assertion.js';
import type { AgentMessageDraftEvent, MachineInfo } from '../types.js';
import { homeCompletionHandler, preparationCompletionHandler, preparationStatusHandler } from './controls.js';
import { eventsHandler } from './events.js';
import { DEFAULT_LIVE_KEEP_CHARS, Live, type LiveDeps, type Seen, watchDraft, watchRun } from './live.js';
import { Members } from './members.js';
import { messagesHandler } from './messages.js';
import { type ResourceOptions, mountResources } from './resources.js';
import { type TaskContext, type VerifyTaskAssertion, taskAssertionVerifier } from './task-assertions.js';

export { DEFAULT_MAX_BLOB_BYTES } from './resources.js';

export const DEFAULT_LONG_POLL_HOLD_MS = 50_000;
const REREAD_MS = 5_000;
const PAGE = 50;
const UPKEEP = ['nonces', 'pairingCodes', 'presence', 'agentMessageDraft', 'deviceAssertionReplay', 'quota', 'objects', 'proofReceipts'] as const;

/** A route that needs no login. */
export type PublicRoute =
  | { readonly method: 'POST'; readonly path: typeof BYOK_PAIR_PATH | typeof BYOK_CHALLENGE_PATH | typeof BYOK_TOKEN_PATH }
  | { readonly method: 'GET'; readonly path: typeof BYOK_CAPABILITIES_PATH };

export interface AppOptions extends ResourceOptions {
  readonly runs: Runs;
  readonly stores: CloudStores;
  /** An item of the board with the id of a run goes to review when the device ended the run. */
  readonly core: CoreStores;
  readonly crypto: CloudCrypto;
  readonly tokenSigner: TokenSigner;
  readonly clock: Clock;
  /** The one product of this Host. Without it, the row of the device says which product it belongs to. */
  readonly instanceProductId?: string;
  readonly accessTokenTtlSeconds?: number;
  /** How long a poll without a message is held open. */
  readonly longPollHoldMs?: number;
  /** A held poll and a watch read again at least this often. They find what another process wrote. */
  readonly rereadMs?: number;
  readonly eventsPageLimit?: number;
  readonly activityBounds?: ActivityBounds;
  /** What a client can expect here, and so which routes there are. Without it, everything that the stores allow. */
  readonly capabilities?: CapabilityDeclaration;
  /** Answers 429 when it returns `false`. The SDK has no limit of its own for a request without a login. */
  readonly publicRouteLimiter?: (route: PublicRoute, request: Request) => boolean | Promise<boolean>;
  /** Hears of a device at the start of each poll and with each new message. */
  readonly onContact?: (tenant: TenantId, installation: InstallationId) => Promise<void>;
  /** How much output all runs together keep in memory for a later {@link App.watch}, as characters. */
  readonly liveKeepChars?: number;
  /** Ends every held poll and every watch, because the Host stops. */
  readonly signal?: AbortSignal;
  /** Removes the used request ids of device proofs after some time, see {@link App.runMaintenance}. */
  readonly proofReceiptRetention: ProofReceiptRetentionOptions;
  /** The used ids of task assertions, when the Host checks them. */
  readonly deviceAssertionReplay?: DeviceAssertionReplayAuthority;
  /**
   * Lets {@link App.verifyTaskAssertion} check who calls a tool of this Host, and tells the devices so. It needs
   * {@link instanceProductId} and {@link deviceAssertionReplay}. Every process that serves the same tenant has to
   * share that authority, or an assertion can be used once in each of them.
   */
  readonly taskContext?: TaskContext;
  readonly boardChannelMaxBytes?: number;
  readonly boardTitleMaxBytes?: number;
  readonly observer?: ByokCloudObserver;
}

/** The HTTP side of a Host: devices pair with it, poll their messages and report their work. */
export class App {
  readonly fetch: (request: Request, ...rest: unknown[]) => Response | Promise<Response>;
  readonly capabilities: CapabilityDeclaration;
  readonly members: Members;
  readonly #auth: AuthPlane;
  readonly #options: AppOptions;
  readonly #live: LiveDeps;
  readonly #proofReceiptRetention: ResolvedProofReceiptRetention;
  readonly #registry = new CloudRouteRegistry();
  readonly #verifyTaskAssertion: VerifyTaskAssertion;

  constructor(options: AppOptions) {
    const { runs, stores, clock, tokenSigner } = options;
    const auth = createAuthPlane({
      stores,
      crypto: options.crypto,
      clock,
      tokenSigner,
      ...(options.accessTokenTtlSeconds === undefined ? {} : { accessTokenTtlSeconds: options.accessTokenTtlSeconds }),
    });
    const activityBounds = options.activityBounds ?? DEFAULT_ACTIVITY_BOUNDS;
    const observed = options.observer === undefined ? {} : { observer: options.observer };
    const admission = {
      bearer: {
        tokenSigner,
        devices: stores.devices,
        ...(options.instanceProductId === undefined ? {} : { instanceProductId: options.instanceProductId }),
      },
      rateLimiter: stores.rateLimiter,
    };
    this.#auth = auth;
    this.#options = options;
    this.#verifyTaskAssertion = taskAssertionVerifier(options);
    this.#proofReceiptRetention = resolveProofReceiptRetention(options.proofReceiptRetention);
    const live = new Live(options.liveKeepChars ?? DEFAULT_LIVE_KEEP_CHARS);
    const rereadMs = options.rereadMs ?? REREAD_MS;
    const stop = options.signal === undefined ? {} : { signal: options.signal };
    this.#live = { live, runs, drafts: stores.agentMessageDraft, rereadMs, ...stop };
    this.members = new Members({ runs, stores, clock });
    const ports = { ...options, cloud: stores };
    const declaration = parseDeclaration(options.capabilities ?? capabilityDeclarationForPorts(ports, 1, {
      includeHostMcpTaskContext: options.taskContext !== undefined,
    }));
    assertDeclarationMatchesPorts(declaration, ports);
    if (options.taskContext !== undefined && !declares(declaration, CLOUD_CAPABILITIES.hostMcpTaskContext)) {
      throw new ByokCloudError(
        'capability_port_undeclared', `taskContext needs the capability ${CLOUD_CAPABILITIES.hostMcpTaskContext}, or no device sends an assertion.`,
      );
    }
    this.capabilities = declaration;
    const pair = pairHandler({ auth });
    this.#public({ method: 'POST', path: BYOK_PAIR_PATH }, async (c) => {
      const response = await pair(c);
      if (response.ok) {
        const { tenantId: tenant } = await response.clone().json() as PairResponse;
        // The machine is paired, also when its former device cannot be closed now. The timer of the Host closes it then.
        await this.#finish((revocation) => revocation.tenant === tenant).catch(() => undefined);
      }
      return response;
    });
    this.#public({ method: 'POST', path: BYOK_CHALLENGE_PATH }, challengeHandler({ auth }));
    this.#public({ method: 'POST', path: BYOK_TOKEN_PATH }, tokenHandler({ auth }));
    this.#public({ method: 'GET', path: BYOK_CAPABILITIES_PATH }, capabilitiesHandler({ declaration }));
    const contact = options.onContact === undefined ? {} : { onContact: options.onContact };
    if (declares(declaration, CLOUD_CAPABILITIES.eventsLongPoll)) this.#registry.register({ method: 'GET', path: BYOK_EVENTS_PATH, class: 'device' }, eventsHandler({
      ...admission,
      ...contact,
      runs,
      activityBounds,
      longPollHoldMs: options.longPollHoldMs ?? DEFAULT_LONG_POLL_HOLD_MS,
      rereadMs,
      ...stop,
      pageLimit: options.eventsPageLimit ?? PAGE,
    }));
    if (declares(declaration, CLOUD_CAPABILITIES.messagesBatch)) this.#registry.register({ method: 'POST', path: BYOK_MESSAGES_PATH, class: 'device' }, messagesHandler({
      ...admission,
      ...contact,
      runs,
      live,
      devices: stores.devices,
      drafts: stores.agentMessageDraft,
      board: options.core.board,
      clock,
      activityBounds,
      ...observed,
    }));
    const controls = { ...admission, runs, clock, ...observed };
    this.#registry.register(
      { method: 'PUT', path: BYOK_AGENT_HOME_PROJECTION_COMPLETION_ROUTE, class: 'device' }, homeCompletionHandler(controls),
    );
    this.#registry.register(
      { method: 'PUT', path: BYOK_INPUT_PREPARATION_COMPLETION_ROUTE, class: 'device' }, preparationCompletionHandler(controls),
    );
    this.#registry.register(
      { method: 'GET', path: BYOK_INPUT_PREPARATION_STATUS_ROUTE, class: 'device' }, preparationStatusHandler(controls),
    );
    mountResources(this.#registry, {
      declaration,
      root: { core: options.core, cloud: stores, mailboxWake: createInProcessMailboxWake() },
      bearer: admission.bearer,
      crypto: options.crypto,
      clock,
      members: (device) => this.members.context(principalTenant(device)),
    }, options);
    this.fetch = this.#registry.fetch;
  }

  #public(route: PublicRoute, handler: CloudRouteHandler): void {
    const limiter = this.#options.publicRouteLimiter;
    this.#registry.register({ ...route, class: 'public' }, limiter === undefined ? handler : async (c) => (
      await limiter(route, c.req.raw) ? handler(c) : c.json({ error: 'rate limit exceeded' }, 429)
    ));
  }

  /** Every route, with the credential that it requires. */
  get routes(): readonly RouteDescriptor[] {
    return this.#registry.routes;
  }

  /** What the router really has, to compare with {@link routes}. */
  get mountedRoutes(): readonly { readonly method: string; readonly path: string }[] {
    return this.#registry.mounted;
  }

  listDevices(tenant: TenantId): Promise<readonly DeviceRecord[]> {
    return this.#options.stores.devices.list(tenant);
  }

  /** The devices of a tenant, with what each of them can run and whether it was heard of lately. */
  async listMachines(tenant: TenantId): Promise<readonly MachineInfo[]> {
    const [devices, readiness] = await Promise.all([this.listDevices(tenant), this.readTenantReadiness(tenant)]);
    const presence = new Map(readiness.devices.map((device) => [device.deviceId, device.presence]));
    return devices.map((device) => toMachineInfo(device, presence.get(device.deviceId)));
  }

  /**
   * An address where anybody can read the bytes of a blob for a short time. It is a path of this Host
   * when the Host keeps the bytes itself. `null` when the tenant has no such blob. The caller decides
   * who may ask for it.
   */
  async blobUrl(tenant: TenantId, blobId: string): Promise<string | null> {
    return await this.#options.stores.blobs.getDownloadUrl(tenant, blobId) ?? null;
  }

  /** What devices said about themselves. It gives no rights, and says nothing about work. */
  listPresence(tenant: TenantId): Promise<readonly PresenceHint[]> {
    return this.#options.core.presence.list(tenant);
  }

  readTenantReadiness(tenant: TenantId): Promise<TenantReadiness> {
    return this.#options.stores.devices.readiness(tenant, this.#options.core.presence);
  }

  createBoardItem(tenant: TenantId, input: BoardItemInput): Promise<BoardItem> {
    const { core, boardChannelMaxBytes, boardTitleMaxBytes } = this.#options;
    assertBoardLabels(input.channel, input.title, {
      channelMaxBytes: boardChannelMaxBytes ?? DEFAULT_BOARD_CHANNEL_MAX_BYTES,
      titleMaxBytes: boardTitleMaxBytes ?? DEFAULT_BOARD_TITLE_MAX_BYTES,
    });
    return core.board.create(tenant, input);
  }

  /**
   * Shows a run and what its agent does, until the run ends. It is `null` when the tenant has no such
   * run. After an interruption, a new watch starts with the stored state and the latest output, and
   * goes on from there.
   */
  async watch(tenant: TenantId, run: RunId, options: { readonly signal?: AbortSignal } = {}): Promise<AsyncIterableIterator<Seen> | null> {
    return await this.#options.runs.get(tenant, run) === null ? null : watchRun(this.#live, tenant, run, options.signal);
  }

  /**
   * The message of an agent while the agent still writes it. The text can go back to nothing with a new
   * revision, and only the message that the device sends in the end counts.
   */
  messageDraft(
    tenant: TenantId,
    attempt: AttemptId,
    options: { readonly after?: AgentMessageDraftCursor; readonly signal?: AbortSignal } = {},
  ): AsyncIterableIterator<AgentMessageDraftEvent> {
    return watchDraft(this.#live, tenant, attempt, options.after, options.signal);
  }

  /**
   * Proves which device, which of its running attempts and which Agent calls a tool of this Host, and uses the
   * assertion up. `issuer`, `audience` and `toolset` are what the Host expects, never what the caller says.
   *
   * @throws {HostMcpTaskAssertionError} for every other caller, and without {@link AppOptions.taskContext}.
   */
  verifyTaskAssertion(input: VerifyHostMcpTaskAssertionInput): Promise<AuthenticatedTaskAssertion> {
    return this.#verifyTaskAssertion(input);
  }

  /** A code with which one device can pair, once. */
  async createPairingCode(tenant: TenantId, input: { readonly productId: string; readonly ttlMs?: number }): Promise<PairingCodeInfo> {
    if (input.productId.length > PAIRING_CODE_PRODUCT_ID_MAX_LENGTH) {
      throw new ByokCloudError('pairing_product_id_invalid', `productId must be at most ${PAIRING_CODE_PRODUCT_ID_MAX_LENGTH} characters`);
    }
    return this.#auth.createPairingCode(tenant, input);
  }

  /**
   * Ends the access of a device, closes its open runs and removes the texts that it was given for its
   * agents. After an error, the same call or {@link finishRevocations} finishes the work.
   */
  async revokeDevice(tenant: TenantId, device: string): Promise<void> {
    const { devices } = this.#options.stores;
    await devices.revoke(tenant, device);
    for (const revocation of await devices.revocations()) {
      if (revocation.tenant === tenant && revocation.installation === device) await this.#close(revocation);
    }
  }

  /**
   * Closes what a revocation left open: a pairing whose client went away, a crash or an error. A Host
   * calls it when it starts and then on a timer, because nobody repeats such a request. One that fails
   * stops no other one, and stays for the next call.
   */
  finishRevocations(): Promise<readonly { readonly revocation: Revocation; readonly error: unknown }[]> {
    return this.#finish(() => true);
  }

  async #finish(isMeant: (revocation: Revocation) => boolean): Promise<{ readonly revocation: Revocation; readonly error: unknown }[]> {
    const failed: { revocation: Revocation; error: unknown }[] = [];
    for (const revocation of (await this.#options.stores.devices.revocations()).filter(isMeant)) {
      try {
        await this.#close(revocation);
      } catch (error) {
        failed.push({ revocation, error });
      }
    }
    return failed;
  }

  /**
   * Removes what a tenant no longer needs beside its runs, `limit` rows of each kind at a time. A Host
   * calls it on a timer together with `Runs.clean` and `Runs.prunePreparations`. One kind that fails
   * stops no other one.
   */
  async runMaintenance(input: {
    readonly tenant: TenantId;
    readonly now: string;
    readonly limit?: number;
    /** How long bytes stay that nothing names, a day by default. An upload needs some time to be named. */
    readonly objectOrphanGraceMs?: bigint;
  }): Promise<MaintenanceReport> {
    const { core, stores, clock, crypto, deviceAssertionReplay, observer } = this.#options;
    const { objectOrphanGraceMs = DEFAULT_RETENTION_POLICY.objectOrphanGraceMs, ...rest } = input;
    const report = await runMaintenanceSteps({
      core, cloud: stores, clock, crypto, proofReceiptRetention: this.#proofReceiptRetention,
      ...(deviceAssertionReplay === undefined ? {} : { deviceAssertionReplay }),
    }, { ...rest, policy: { ...DEFAULT_RETENTION_POLICY, objectOrphanGraceMs } }, UPKEEP);
    try {
      observer?.onMaintenance?.(report);
    } catch {
      // It is done, whatever an observer does.
    }
    return report;
  }

  /** Takes one commit for each run and each text, so the record of the revocation goes last. */
  async #close(revocation: Revocation): Promise<void> {
    const { runs, stores, clock } = this.#options;
    const { tenant, installation, cause } = revocation;
    await runs.retire(tenant, installation, cause, BigInt(clock.now().getTime()));
    await runs.forgetDevice(tenant, installation);
    await stores.devices.forget(revocation);
  }
}
