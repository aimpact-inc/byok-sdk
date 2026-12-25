// Headless Personal Host composition (`@byok-sdk/bot-collaboration/personal-host`): composes only the SDK side of one
// personal Host — the embedded server on loopback, the daemon paired to it, the K8 L Host on its ledger, and the order
// in which they open and close. Windows, tray, PDF, browser, product accounts, vendor connectors and remote entry stay
// with the product, which passes them through the extension ports below. It listens on loopback only and grants no tool
// by default: a product that wants auto-allowed tools says so in `daemon.toolAuthorization`.
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  createDaemonWithAdapters, EmbeddedPairingError,
  type Daemon, type DaemonConfig, type DeviceCredentialBackend, type RuntimeAdapter,
} from '@byok-sdk/client';
import { harnessSupportsTarget } from '@byok-sdk/protocol';
import {
  createByokServer, listenLoopback,
  type ByokServer, type CreateByokServerOptions, type DueWake, type LoopbackListener, type LoopbackPortStore,
} from '@byok-sdk/server';
import { HostLedger, type Json } from '@byok-sdk/server/execution-core';
import { botLedgerOptions } from './compaction.js';
import { BotCollaboration, type AgentMessageInput, type BotOptions } from './host.js';
import { SwitchExportedError } from './migration.js';
import { createBotPersonaProjection } from './persona.js';
import type { BotExecutionTemplate, BotRuntimeAccess } from './providers.js';

/** The store files one Personal Host owns. The SDK writes these; product tables live beside them, written only by the product. */
export interface PersonalHostPaths {
  /** The Host's own directory (0700): `server.sqlite`, `k8.sqlite`, `loopback-port` and `device-credentials.json`. */
  readonly hostDir: string;
  /** The embedded server's SQLite store (tasks, wakes, devices). */
  readonly serverDb: string;
  /** The K8 ledger (`HostLedger`, tenant `product:<productId>`). */
  readonly k8Ledger: string;
  /** The loopback port, claimed once and kept, so the device's server URL survives a restart. */
  readonly loopbackPort: string;
  /** The private device credential file (0600), used by default on Linux when no credential backend or config is supplied. */
  readonly deviceCredentials: string;
  /** The daemon's `storeDir`: enrollment, journal and runtime state. */
  readonly storeDir: string;
  /** The daemon's `agentHome.hostStorageRoot`: each Bot's Agent home. */
  readonly agentHomes: string;
}

export const personalHostPaths = (storageRoot: string): PersonalHostPaths => {
  const hostDir = path.join(storageRoot, 'host');
  return {
    hostDir,
    serverDb: path.join(hostDir, 'server.sqlite'),
    k8Ledger: path.join(hostDir, 'k8.sqlite'),
    loopbackPort: path.join(hostDir, 'loopback-port'),
    deviceCredentials: path.join(hostDir, 'device-credentials.json'),
    storeDir: path.join(storageRoot, 'sdk'),
    agentHomes: storageRoot,
  };
};

export const personalHostLedgerTenant = (productId: string): string => `product:${productId}`;

/** What the product decides for its Bot once the device is paired: the execution template needs the device id. */
export interface PersonalHostBotContext {
  readonly deviceId: string;
  /** The daemon-backed runtime access the module passes to K8 (the product may wrap it). */
  readonly runtime: BotRuntimeAccess;
  /** The K8 Host once it exists; a card connector settles through it. Throws before construction. */
  readonly bot: () => BotCollaboration;
}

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

/** The pairing refusal, so a supervisor can tell "re-pair or start fresh" from a crash. */
export { EmbeddedPairingError as PersonalHostPairingError };

/**
 * The loopback port file: claimed once, kept beside the stores; a damaged file stops the Host. A claim writes and syncs a
 * private temp file, then publishes it with a hard link, which never replaces a published port; an interrupted claim
 * leaves at most a temp file, never an empty port file (#3335).
 */
export function filePortStore(
  file: string,
  damaged: (message: string) => Error = message => new Error(message),
): LoopbackPortStore {
  const read = async (): Promise<number | null> => {
    let text: string;
    try { text = await readFile(file, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const port = Number(text);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw damaged(`Loopback port file ${file} is damaged`);
    return port;
  };
  return {
    read,
    claim: async candidate => {
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temp, 'wx', 0o600);
        try { await handle.writeFile(String(candidate)); await handle.sync(); } finally { await handle.close(); }
        try { await link(temp, file); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const port = await read();
          if (port === null) throw damaged(`Loopback port file ${file} vanished during claim`);
          return port;
        }
        await syncDirectory(path.dirname(file));
        return candidate;
      } finally {
        await rm(temp, { force: true });
      }
    },
  };
}

/** Makes a new directory entry durable; Windows cannot open a directory for sync and needs none. */
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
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
  const byId = new Map(adapters.map(adapter => [adapter.descriptor.id, adapter] as const));
  const localDeviceId = () => daemon.status().deviceId;
  /** `withheld`: the runtime could take the Turn, but it never asks and the user lets no agent run without asking. */
  const admission = (template: BotExecutionTemplate): 'admitted' | 'withheld' | 'refused' => {
    const status = daemon.status();
    if (template.deviceId !== status.deviceId) return 'refused';
    const { target } = template.payload;
    if (target.lane !== 'harness') return 'refused';
    const adapter = byId.get(target.harnessId);
    if (!adapter) return 'refused';
    const descriptor = adapter.descriptor;
    if (!harnessSupportsTarget({
      id: descriptor.id,
      capabilities: {
        selectionModes: descriptor.selectionModes,
        defaultModelModes: descriptor.defaultModelModes,
        effort: descriptor.supportsEffort === true,
        serviceTier: descriptor.supportsServiceTier === true,
        serviceTierFallback: descriptor.supportsServiceTierFallback === true,
        byokProviderId: descriptor.byokProviderId,
        accounts: descriptor.accounts !== undefined,
      },
    }, target)) return 'refused';
    if (template.payload.requiredToolsets?.length && descriptor.capabilities.mcpToolsets !== true) return 'refused';
    if (template.payload.requiredSkills?.length && descriptor.capabilities.skills !== true) return 'refused';
    const observed = status.runtimes.find(runtime => runtime.id === target.harnessId);
    if (!observed || !observed.present || observed.outcome !== 'available') return 'refused';
    if (observed.versionVerdict?.state === 'block') return 'refused';
    if (observed.authPresent === false && target.selection.mode !== 'byok-profile') return 'refused';
    return descriptor.onlyWithoutAsking === true && !status.runWithoutAsking ? 'withheld' : 'admitted';
  };
  return {
    describe(deviceId, runtimeId) {
      if (deviceId !== localDeviceId()) return undefined;
      return byId.get(runtimeId)?.descriptor;
    },
    defaultAccountSubscription(deviceId, runtimeId) {
      const status = daemon.status();
      if (deviceId !== status.deviceId) return undefined;
      return status.runtimes.find(runtime => runtime.id === runtimeId)?.subscriptionAuth;
    },
    turnAdmitted: template => admission(template) === 'admitted',
    turnWithheld: template => admission(template) === 'withheld',
    accounts(deviceId, runtimeId) {
      if (deviceId !== localDeviceId()) return [];
      return daemon.accounts.list(runtimeId).map(({ id, paused }) => ({ id, paused }));
    },
    async accountUsage(deviceId, runtimeId, account) {
      if (deviceId !== localDeviceId()) throw new Error('device_mismatch');
      const timeout = AbortSignal.timeout(10_000);
      const signal = shutdownSignal ? AbortSignal.any([shutdownSignal, timeout]) : timeout;
      return daemon.accounts.usage(runtimeId, account, signal);
    },
    pinReaderSessions(deviceId, agentRef, sessionRefs) {
      if (deviceId !== localDeviceId()) return;
      daemon.pinReaderSessions(agentRef, sessionRefs);
    },
  };
}

interface WakeConsumer {
  consume(wake: DueWake, signal: AbortSignal): Promise<void>;
  consumeMessage(input: AgentMessageInput): ReturnType<BotCollaboration['consumeMessage']>;
}

/**
 * The server's wake and Agent message consumers, bound once K8 exists. The server delivers a wake left due by the last
 * run at once, and Agent messages once the daemon runs, both before K8 binds: a delivery waits for the binding, and one
 * still waiting when the Host closes is refused, so the server retries it on the next run.
 */
export function lateServerConsumers(): {
  readonly wake: NonNullable<CreateByokServerOptions['wake']>;
  readonly agentMessage: NonNullable<CreateByokServerOptions['agentMessage']>;
  bind(consumer: WakeConsumer): void;
  refuse(reason: Error): void;
} {
  let bind!: (consumer: WakeConsumer) => void;
  let refuse!: (reason: Error) => void;
  const consumer = new Promise<WakeConsumer>((resolve, reject) => { bind = resolve; refuse = reject; });
  consumer.catch(() => {});
  let bound = false;
  return {
    wake: {
      consume: async (wake, signal) => {
        const ready = await consumer;
        signal.throwIfAborted();
        return ready.consume(wake, signal);
      },
    },
    agentMessage: { consume: async input => (await consumer).consumeMessage(input) },
    bind: next => {
      if (bound) throw new Error('Server consumers are already bound');
      bound = true;
      bind(next);
    },
    refuse,
  };
}

/**
 * Opens one headless Personal Host: the embedded server on a loopback port kept beside its stores, the daemon paired to
 * that server (`pairEmbedded`: a fresh store pairs, a paired store whose device the server lists goes on, every other
 * state throws `PersonalHostPairingError`), then the K8 Host on its ledger, which recovers its own work. A failure at
 * any step closes what opened before it.
 */
export async function openPersonalHost(options: PersonalHostOptions): Promise<PersonalHost> {
  const paths = personalHostPaths(options.storageRoot);
  await mkdir(paths.hostDir, { recursive: true, mode: 0o700 });
  const shutdown = new AbortController();
  const late = lateServerConsumers();
  const server = createByokServer({
    productId: options.productId, storage: { kind: 'sqlite', path: paths.serverDb },
    wake: late.wake, agentMessage: late.agentMessage,
    ...options.server,
  });
  let listener: LoopbackListener | undefined;
  let daemon: Daemon | undefined;
  let ledger: HostLedger | undefined;
  let bot: BotCollaboration | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    shutdown.abort();
    late.refuse(new Error('The Personal Host closed before K8 opened'));
    try {
      await bot?.close();
    } finally {
      try {
        await daemon?.stop();
      } finally {
        try { await listener?.close(); } finally {
          try { await server.close(); } finally { ledger?.close(); }
        }
      }
    }
  })();
  try {
    listener = await listenLoopback({
      portStore: filePortStore(paths.loopbackPort, options.portFileError),
      createHandler: serverUrl => {
        const routes = options.routes?.(serverUrl);
        return async request => (await routes?.(request)) ?? server.hono.fetch(request);
      },
    });
    const serverUrl = listener.serverUrl;
    const productOffer = options.daemon?.resolveOfferOptions;
    const deviceCredentials = options.daemon?.deviceCredentials
      ?? (process.platform === 'linux' && options.deviceCredentials === undefined
        ? { filePath: paths.deviceCredentials }
        : undefined);
    const config: DaemonConfig = {
      ...options.daemon,
      ...(deviceCredentials === undefined ? {} : { deviceCredentials }),
      productId: options.productId,
      productName: options.productName,
      // The daemon pairs only with its own embedded server, so the product name identifies the device.
      deviceName: options.productName,
      serverUrl,
      storeDir: paths.storeDir,
      localAgentRelease: { version: options.releaseVersion },
      agentEgress: options.agentEgress,
      agentHome: { hostStorageRoot: paths.agentHomes, projection: createBotPersonaProjection(), ...options.daemon?.agentHome },
      resolveOfferOptions: offer => {
        if (bot === undefined) throw new Error('Offer options resolver is not bound yet');
        const k8 = bot.resolveOfferOptions(offer);
        return productOffer ? { ...k8, ...productOffer(offer) } : k8;
      },
    };
    const adapters = [...options.adapters];
    daemon = createDaemonWithAdapters(config, adapters, {
      ...options.daemonRuntime,
      ...(options.deviceCredentials ? { deviceCredentials: options.deviceCredentials } : {}),
    });
    const { deviceId } = await daemon.pairEmbedded(server);
    await daemon.start();
    const runtime = daemonRuntimeAccess(daemon, adapters, shutdown.signal);
    ledger = new HostLedger(paths.k8Ledger, personalHostLedgerTenant(options.productId), botLedgerOptions);
    const botOptions = options.bot({
      deviceId, runtime,
      bot: () => { if (bot === undefined) throw new Error('K8 is not open yet'); return bot; },
    });
    const deliverProjection = options.deliverProjection;
    const onOutbox: NonNullable<BotOptions['onOutbox']> | undefined = deliverProjection !== undefined && botOptions.onOutbox === undefined
      ? async signal => {
        const current = bot;
        if (!current || shutdown.signal.aborted || signal.aborted) return;
        try {
          await current.core.flushProjections(async (id, value) => {
            await deliverProjection(id, value);
          });
          if (shutdown.signal.aborted || signal.aborted) return;
          await current.retainSettled();
          if (shutdown.signal.aborted || signal.aborted) return;
          await current.compact();
        } catch (error) {
          if (
            shutdown.signal.aborted
            || signal.aborted
            || error instanceof SwitchExportedError
            || (error instanceof Error && error.message === 'Bot Host is closed')
          ) return;
          throw error;
        }
      }
      : undefined;
    bot = new BotCollaboration(server, ledger, {
      runtime,
      ...botOptions,
      ...(onOutbox === undefined ? {} : { onOutbox }),
    });
    late.bind(bot);
    // Work left open by the last run: running cards end as `restart`, intents and deliveries resume.
    await bot.recover();
    const opened = bot, paired = daemon, ledgerOpened = ledger;
    return {
      paths, server, daemon: paired, ledger: ledgerOpened, bot: opened, serverUrl, deviceId,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
