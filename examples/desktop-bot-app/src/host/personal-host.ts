// Headless Personal Host composition (`@byok-sdk/bot-collaboration/personal-host`): composes only the SDK side of one
// personal Host — the embedded server on loopback and paired daemon (`personal-host-device.ts`), plus the K8 L Host on
// its ledger (`personal-host-bot.ts`). Windows, tray, PDF, browser, product accounts, vendor connectors and remote entry
// stay with the product, which passes them through the extension ports below. It listens on loopback only and grants no
// tool by default: a product that wants auto-allowed tools says so in `daemon.toolAuthorization`.
import type { Daemon, DaemonConfig, createDaemonWithAdapters } from '@byok-sdk/device';
import type { DeviceCredentialBackend } from '@byok-sdk/platform';
import type { RuntimeAdapter } from '@byok-sdk/runtime';
import type { CreateByokServerOptions } from '@byok-sdk/host';
import type { ByokServer } from '@byok-sdk/host/node';
import type { Json } from '@byok-sdk/host';
import type { HostLedger } from '@byok-sdk/host/node';
import type { BotCollaboration, BotOptions } from '@byok-sdk/bot-collaboration/node';
import { createBotPersonaProjection } from '@byok-sdk/device';
import {
  type PersonalHostBotContext,
  connectPersonalHostBot,
  lateServerConsumers,
  personalHostLedgerTenant,
} from '@byok-sdk/bot-collaboration/node';
import {
  PersonalHostPairingError,
  type PersonalHostPaths,
  createDaemonRuntimeAccess,
  filePortStore,
  openPersonalHostDevice,
  personalHostPaths,
} from '@byok-sdk/cli';
import type { BotRuntimeAccess } from '@byok-sdk/bot-collaboration';

export { filePortStore, personalHostPaths, PersonalHostPairingError, type PersonalHostPaths };
export { lateServerConsumers, personalHostLedgerTenant, type PersonalHostBotContext };

/** Daemon settings the module owns; the product sets every other `DaemonConfig` field through `daemon`. */
type OwnedDaemonKeys = 'productId' | 'productName' | 'deviceName' | 'serverUrl' | 'storeDir' | 'localAgentRelease' | 'agentEgress';

export interface PersonalHostOptions {
  readonly productId: string;
  readonly productName: string;
  /** Reported as the daemon's Local Agent release. */
  readonly releaseVersion: string;
  /** Root of the SDK stores ({@link personalHostPaths}). */
  readonly storageRoot: string;
  /** The runtimes this device runs. The product chooses them: a headless Host has no login shell to borrow. */
  readonly adapters: readonly RuntimeAdapter[];
  /** The Agents' network policy. Required: the module has no default egress. */
  readonly agentEgress: NonNullable<DaemonConfig['agentEgress']>;
  /** Enrollment custody; omitted, the daemon uses this product's OS credential store. */
  readonly deviceCredentials?: DeviceCredentialBackend;
  /** Optional error factory invoked when the loopback port file is damaged or vanishes during claim. */
  readonly portFileError?: (message: string) => Error;
  /**
   * Extension port: the rest of the daemon configuration (toolsets, tool authorization, skills, device assertion, SDK
   * hosting). `agentHome.projection` defaults to the Bot persona projection. `resolveOfferOptions` runs after K8's and
   * may add to its result.
   */
  readonly daemon?: Omit<Partial<DaemonConfig>, OwnedDaemonKeys>;
  /** Daemon test hooks (`createDaemonWithAdapters` third argument, without `deviceCredentials`). */
  readonly daemonRuntime?: Omit<NonNullable<Parameters<typeof createDaemonWithAdapters>[2]>, 'deviceCredentials'>;
  /** Embedded server settings the product may tune; storage, wake and Agent message consumers are the module's. */
  readonly server?: Pick<CreateByokServerOptions, 'longPollHoldMs' | 'hostMcpTaskContext'>;
  /**
   * Extension port: the product's own loopback routes. Called with the server URL; the returned handler sees each
   * request first and returns `undefined` to pass it to the SDK server.
   */
  readonly routes?: (serverUrl: string) => (request: Request) => Response | Promise<Response> | undefined;
  /**
   * Optional projection sink. When provided and `bot(...).onOutbox` is omitted, a default `onOutbox` flushes each
   * durable projection through this sink before running `retainSettled()` and `compact()`. When neither is provided,
   * `onOutbox` stays unset so durable projections remain pending in `outbox`.
   */
  readonly deliverProjection?: (id: string, value: Json) => Promise<void> | void;
  /** The K8 Host's options. `runtime` defaults to the daemon-backed access. */
  readonly bot: (context: PersonalHostBotContext) => BotOptions;
}

export interface PersonalHost {
  readonly paths: PersonalHostPaths;
  readonly server: ByokServer;
  readonly daemon: Daemon;
  readonly ledger: HostLedger;
  readonly bot: BotCollaboration;
  readonly serverUrl: string;
  readonly deviceId: string;
  /** Closes K8, the daemon (and the runtime sessions it owns), the listener, the server, then the ledger. Idempotent. */
  close(): Promise<void>;
}

/**
 * `BotRuntimeAccess` from the daemon and the adapters it runs (ADR-064 D5/D6, ADR-066): descriptors, Turn admission
 * against the daemon's observed runtimes, accounts and their quota, and reader session pins.
 */
export function daemonRuntimeAccess(
  daemon: Pick<Daemon, 'status' | 'pinReaderSessions' | 'accounts'>,
  adapters: readonly RuntimeAdapter[],
  shutdownSignal?: AbortSignal,
): BotRuntimeAccess {
  return createDaemonRuntimeAccess(daemon, adapters, shutdownSignal);
}

/**
 * Opens one headless Personal Host: the embedded server on a loopback port kept beside its stores, the daemon paired to
 * that server (`pairEmbedded`: a fresh store pairs, a paired store whose device the server lists goes on, every other
 * state throws `PersonalHostPairingError`), then the K8 Host on its ledger, which recovers its own work. A failure at
 * any step closes what opened before it.
 */
export async function openPersonalHost(options: PersonalHostOptions): Promise<PersonalHost> {
  const late = lateServerConsumers();
  let boundOfferOptions: BotCollaboration['resolveOfferOptions'] | undefined;
  return openPersonalHostDevice(
    {
      ...options,
      wake: late.wake,
      agentMessage: late.agentMessage,
      defaultAgentHomeProjection: createBotPersonaProjection(),
      baseResolveOfferOptions: offer => {
        if (boundOfferOptions === undefined) throw new Error('Offer options resolver is not bound yet');
        return boundOfferOptions(offer);
      },
      onCloseBeforeDevice: () => {
        late.refuse(new Error('The Personal Host closed before K8 opened'));
      },
    },
    ({ paths, server, deviceId, runtime, shutdownSignal, registerCloseBeforeDevice, registerCloseAfterServer }) =>
      connectPersonalHostBot({
        productId: options.productId,
        k8Ledger: paths.k8Ledger,
        server,
        deviceId,
        runtime,
        shutdownSignal,
        late,
        deliverProjection: options.deliverProjection,
        bot: options.bot,
        onOfferOptions: resolver => { boundOfferOptions = resolver; },
        registerCloseBeforeDevice,
        registerCloseAfterServer,
      }),
  );
}
