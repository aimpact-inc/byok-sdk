/**
 * A Host for one product in one process of Node, on one SQLite file.
 *
 * A Host of many tenants composes `App` and `Runs` over its own stores, and calls {@link Runs.advance},
 * {@link Runs.clean}, `App.finishRevocations` and `App.runMaintenance` with a timer of its own.
 */
import type { TenantId } from '@byok-sdk/kernel';
import { MIN_RUN_KEEP_MS } from '@byok-sdk/kernel/run';
import type { MaintenanceReport, PairingCodeInfo, RateLimiterOptions, RunStore } from '@byok-sdk/store';
import { composeFacadeStores, serverTenantId } from '@byok-sdk/store/sqlite';
import { type InputImageBlobRef, VERSION, pairDeviceDigest } from '@byok-sdk/wire';
import { MOST_IMAGE_BYTES, byokBlobContentPath } from '@byok-sdk/wire/internal';
import type { AgentMessageConsumers } from './agent-message-disposition.js';
import { Alarm, type Waking } from './alarm.js';
import { App, type AppOptions, DEFAULT_LONG_POLL_HOLD_MS, DEFAULT_MAX_BLOB_BYTES } from './app/app.js';
import { createHmacTokenSigner } from './auth/tokens.js';
import { createWebCrypto } from './auth/web-crypto.js';
import { createImageUploads } from './embedded-input-images.js';
import { INBOUND_REFUSAL_REASONS, type InboundRefusalReason } from './inbound.js';
import { DEFAULT_MAINTENANCE_INTERVAL_MS, MaintenanceScheduler, assertMaintenanceInterval } from './maintenance-scheduler.js';
import { type Follower, Runs } from './runs/runs.js';
import { parseCanonicalTerminalReceipt } from './terminal-result.js';
import { type HostMcpTaskContextOptions, resolveHostMcpTaskContext } from './task-assertion.js';
import type { UploadInputImage } from './types.js';

/** Time beyond a held poll for a device to come back, before it counts as gone. */
const PRESENCE_GRACE_MS = 15_000;

/** What {@link openEmbeddedHost} sets itself. */
type Composed = 'runs' | 'stores' | 'core' | 'crypto' | 'clock' | 'tokenSigner' | 'instanceProductId' | 'blobContentProxy'
  | 'proofReceiptRetention' | 'onContact' | 'presenceMinimumIntervalMs' | 'signal' | 'taskContext';

export interface EmbeddedHostOptions extends Omit<AppOptions, Composed> {
  /** The one product of this Host. */
  readonly productId: string;
  /** The SQLite file. One process at a time can have it open. */
  readonly path: string;
  /** How long the content of an ended run stays, at least seven days. After that, only the outcome is left. */
  readonly keepMs: bigint;
  /**
   * Puts something around the store of the runs, for example to refuse writes. Four methods write: `commit`,
   * `writeRows`, `forgetRun` and `dropAcknowledged`. Each has to refuse for itself, because the given store
   * calls its own methods. Drafts and board items are not in this store.
   */
  readonly store?: (store: RunStore) => RunStore;
  /** Without it, a restart ends every access token, and the devices get new ones. */
  readonly tokenSigner?: AppOptions['tokenSigner'];
  readonly follower?: Follower;
  readonly agentMessage?: AgentMessageConsumers;
  readonly rateLimit?: RateLimiterOptions;
  /**
   * Lets `App.verifyTaskAssertion` check who calls a tool of this Host. Without `replay` and without
   * {@link deviceAssertionReplay}, this process keeps the used ids, and refuses what was issued before it opened the Host.
   */
  readonly hostMcpTaskContext?: HostMcpTaskContextOptions;
  /** Hears once when a device starts to exceed its rate, until a request of it passes again. */
  readonly onRateLimited?: (installation: string, at: string) => void;
  /** Hears of work of the timer that failed. It is tried again. */
  readonly onError?: (error: unknown) => void;
  readonly maintenanceIntervalMs?: number;
  /** Answers `GET /healthz` without a login, and says only that the process is up. */
  readonly healthz?: boolean;
}

/** Counts since the Host was opened, but `presentDevices`. */
export interface EmbeddedHostStats {
  readonly presentDevices: number;
  readonly envelopesIn: number;
  readonly rateLimited: number;
  readonly refused: Readonly<Record<InboundRefusalReason, number>>;
  readonly uptimeMs: number;
}

export interface EmbeddedHost {
  readonly tenant: TenantId;
  readonly app: App;
  readonly runs: Runs;
  /** Every route of {@link app}, and `/healthz`. */
  readonly fetch: (request: Request) => Promise<Response>;
  /**
   * Wakes `source` on its time and soon after a run or a row changed, for example the `Actions` of the product. {@link close}
   * waits for its `advance`, so abort `ActionsOptions.signal` before.
   */
  wake(source: Waking): void;
  /** A code with which one device can pair, once. */
  createPairingCode(input?: { readonly ttlMs?: number }): Promise<PairingCodeInfo>;
  /** Stores an image that the instruction of a run can name. */
  uploadInputImage(image: UploadInputImage): Promise<InputImageBlobRef>;
  /** Removes now what is no longer needed. A timer does it too. */
  maintain(): Promise<MaintenanceReport>;
  stats(): Promise<EmbeddedHostStats>;
  /** Ends every watch and held poll, waits for the timer and closes the file. */
  close(): Promise<void>;
}

export async function openEmbeddedHost(options: EmbeddedHostOptions): Promise<EmbeddedHost> {
  const { productId, path, keepMs, store = (own) => own, tokenSigner, follower, agentMessage, rateLimit, onRateLimited, maintenanceIntervalMs, healthz, hostMcpTaskContext, ...rest } = options;
  const intervalMs = maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
  assertMaintenanceInterval(intervalMs);
  if (keepMs < MIN_RUN_KEEP_MS) throw new RangeError(`keepMs (${keepMs}) must be at least ${MIN_RUN_KEEP_MS} (7 days)`);
  const longPollHoldMs = rest.longPollHoldMs ?? DEFAULT_LONG_POLL_HOLD_MS;
  const presenceTtlMs = rest.presenceTtlMs ?? longPollHoldMs + PRESENCE_GRACE_MS;
  // A device says nothing while its poll is held.
  if (!Number.isSafeInteger(presenceTtlMs) || presenceTtlMs <= longPollHoldMs) {
    throw new RangeError(`presenceTtlMs (${presenceTtlMs}) must be an integer above longPollHoldMs (${longPollHoldMs})`);
  }

  const taskContext = resolveHostMcpTaskContext(hostMcpTaskContext, rest.deviceAssertionReplay);

  const opened = Date.now();
  const tenant = serverTenantId(productId);
  const maxBlobSizeBytes = rest.maxBlobSizeBytes ?? DEFAULT_MAX_BLOB_BYTES;
  const composition = composeFacadeStores({
    tenant,
    maxBlobSizeBytes,
    storage: { kind: 'sqlite', path },
    crypto: createWebCrypto(),
    protocolVersion: VERSION,
    blobContentPath: byokBlobContentPath,
    deviceDigest: pairDeviceDigest,
    parseTerminalReceipt: parseCanonicalTerminalReceipt,
    presenceTtlMs,
    ...(rateLimit === undefined ? {} : { rateLimit }),
    onRateLimited: (installation, at) => onRateLimited?.(installation, at),
  });
  const { core, cloud: stores, clock, crypto, counters } = composition;
  const refused = Object.fromEntries(INBOUND_REFUSAL_REASONS.map((reason) => [reason, 0])) as Record<InboundRefusalReason, number>;
  const stop = new AbortController();
  const onError = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // The timer goes on when nobody can hear of an error.
    }
  };

  let app: App;
  let runs: Runs;
  try {
    runs = new Runs(store(composition.runs), {
      devices: stores.devices,
      drafts: stores.agentMessageDraft,
      board: core.board,
      ...(follower === undefined ? {} : { follower }),
      ...(agentMessage === undefined ? {} : { agentMessage }),
    });
    app = new App({
      ...rest,
      ...(taskContext === undefined ? {} : {
        deviceAssertionReplay: taskContext.replay,
        taskContext: { tenant, ...(taskContext.enforceStartFloor ? { issuedAfterMs: clock.now().getTime() } : {}) },
      }),
      runs,
      core,
      stores,
      clock,
      crypto,
      tokenSigner: tokenSigner ?? createHmacTokenSigner(globalThis.crypto.getRandomValues(new Uint8Array(32)), clock),
      instanceProductId: productId,
      blobContentProxy: composition.blobContentProxy,
      proofReceiptRetention: { authority: composition.proofReceiptAuthority },
      longPollHoldMs,
      presenceTtlMs,
      // A poll and a heartbeat renew the same lease.
      presenceMinimumIntervalMs: 0,
      onContact: composition.renewPresence,
      signal: stop.signal,
      observer: {
        onInboundCommitted: (input) => rest.observer?.onInboundCommitted(input),
        onAgentHomeProjectionCompleted: (input) => rest.observer?.onAgentHomeProjectionCompleted?.(input),
        onMaintenance: (report) => rest.observer?.onMaintenance?.(report),
        onInboundRefused: (input) => {
          refused[input.reason] += 1;
          rest.observer?.onInboundRefused?.(input);
        },
      },
    });
  } catch (error) {
    await composition.close();
    throw error;
  }

  const cleanRuns = async (now: bigint): Promise<void> => {
    let after: Parameters<Runs['clean']>[2] = {};
    for (;;) {
      const { next, failed } = await runs.clean(keepMs, now, after);
      for (const { error } of failed) onError(error);
      if (next === null) return;
      after = { after: next };
    }
  };
  const maintenance = new MaintenanceScheduler(async () => {
    const now = clock.now();
    // One that fails stops no other one.
    await app.finishRevocations().then((failed) => failed.forEach(({ error }) => onError(error)), onError);
    await cleanRuns(BigInt(now.getTime())).catch(onError);
    await runs.prunePreparations(keepMs, BigInt(now.getTime())).catch(onError);
    const report = await app.runMaintenance({ tenant, now: now.toISOString() });
    for (const step of report.steps) {
      if (step.status === 'failed') onError(new Error(`The clean-up of ${step.step} failed: ${step.errorCode}`));
    }
    return report;
  }, intervalMs, onError);
  // What a crash left open does not wait for the timer.
  void maintenance.runNow().catch(onError);
  const alarm = new Alarm(clock, onError, () => composition.runs.listenTenant(tenant));
  alarm.add(runs);
  const uploadInputImage = createImageUploads(composition, tenant, Math.min(MOST_IMAGE_BYTES, maxBlobSizeBytes));

  let closed: Promise<void> | undefined;
  return {
    tenant,
    app,
    runs,
    fetch: async (request) => (
      healthz === true && request.method === 'GET' && new URL(request.url).pathname === '/healthz'
        ? Response.json({ ok: true, uptimeMs: Date.now() - opened })
        : app.fetch(request)
    ),
    wake: (source) => alarm.add(source),
    createPairingCode: (input = {}) => app.createPairingCode(tenant, { ...input, productId }),
    uploadInputImage,
    maintain: () => maintenance.runNow(),
    stats: async () => ({
      presentDevices: (await app.readTenantReadiness(tenant)).observedPresenceCount,
      envelopesIn: counters.envelopesIn,
      rateLimited: counters.rateLimitEvents,
      refused: { ...refused },
      uptimeMs: Date.now() - opened,
    }),
    close: () => {
      stop.abort();
      return closed ??= Promise.all([alarm.close(), maintenance.close()]).then(() => composition.close());
    },
  };
}
