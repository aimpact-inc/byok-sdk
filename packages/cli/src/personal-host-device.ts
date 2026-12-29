// Host + paired device composition for Personal Host (future `cli` home): owns only the embedded server on loopback,
// the paired daemon, its runtime access bridge, and the open/close lifecycle — zero imports of `bot-collaboration`.
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  type Daemon,
  type DaemonConfig,
  type DaemonOfferOptions,
  EmbeddedPairingError,
  createDaemonWithAdapters,
} from '@byok-sdk/device';
import type { DeviceCredentialBackend } from '@byok-sdk/platform';
import type { RuntimeAdapter } from '@byok-sdk/runtime';
import { type AgentRef } from '@byok-sdk/wire';
import { harnessSupportsTarget } from '@byok-sdk/wire/internal';
import type { CreateByokServerOptions } from '@byok-sdk/host';
import {
  type ByokServer,
  type LoopbackListener,
  type LoopbackPortStore,
  createByokServer,
  listenLoopback,
} from '@byok-sdk/host/node';
import type { ExecutionTemplate } from '@byok-sdk/host';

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
 * Runtime access from the daemon and the adapters it runs (ADR-064 D5/D6, ADR-066): descriptors, Turn admission
 * against the daemon's observed runtimes, accounts and their quota, and reader session pins.
 */
export function createDaemonRuntimeAccess(
  daemon: Pick<Daemon, 'status' | 'pinReaderSessions' | 'accounts'>,
  adapters: readonly RuntimeAdapter[],
  shutdownSignal?: AbortSignal,
) {
  const byId = new Map(adapters.map(adapter => [adapter.descriptor.id, adapter] as const));
  const localDeviceId = () => daemon.status().deviceId;
  /** `withheld`: the runtime could take the Turn, but it never asks and the user lets no agent run without asking. */
  const admission = (template: ExecutionTemplate): 'admitted' | 'withheld' | 'refused' => {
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
    describe(deviceId: string, runtimeId: string) {
      if (deviceId !== localDeviceId()) return undefined;
      return byId.get(runtimeId)?.descriptor;
    },
    defaultAccountSubscription(deviceId: string, runtimeId: string) {
      const status = daemon.status();
      if (deviceId !== status.deviceId) return undefined;
      return status.runtimes.find(runtime => runtime.id === runtimeId)?.subscriptionAuth;
    },
    turnAdmitted: (template: ExecutionTemplate) => admission(template) === 'admitted',
    turnWithheld: (template: ExecutionTemplate) => admission(template) === 'withheld',
    accounts(deviceId: string, runtimeId: string) {
      if (deviceId !== localDeviceId()) return [];
      return daemon.accounts.list(runtimeId).map(({ id, paused }) => ({ id, paused }));
    },
    async accountUsage(deviceId: string, runtimeId: string, account: string | null) {
      if (deviceId !== localDeviceId()) throw new Error('device_mismatch');
      const timeout = AbortSignal.timeout(10_000);
      const signal = shutdownSignal ? AbortSignal.any([shutdownSignal, timeout]) : timeout;
      return daemon.accounts.usage(runtimeId, account, signal);
    },
    pinReaderSessions(deviceId: string, agentRef: AgentRef, sessionRefs: readonly string[]) {
      if (deviceId !== localDeviceId()) return;
      daemon.pinReaderSessions(agentRef, sessionRefs);
    },
  };
}

/** Daemon settings the module owns; the product sets every other `DaemonConfig` field through `daemon`. */
export type OwnedPersonalHostDaemonKeys =
  | 'productId'
  | 'productName'
  | 'deviceName'
  | 'serverUrl'
  | 'storeDir'
  | 'localAgentRelease'
  | 'agentEgress';

export interface PersonalHostDeviceOptions {
  readonly productId: string;
  readonly productName: string;
  readonly releaseVersion: string;
  readonly storageRoot: string;
  readonly adapters: readonly RuntimeAdapter[];
  readonly agentEgress: NonNullable<DaemonConfig['agentEgress']>;
  readonly deviceCredentials?: DeviceCredentialBackend;
  readonly portFileError?: (message: string) => Error;
  readonly daemon?: Omit<Partial<DaemonConfig>, OwnedPersonalHostDaemonKeys>;
  readonly daemonRuntime?: Omit<NonNullable<Parameters<typeof createDaemonWithAdapters>[2]>, 'deviceCredentials'>;
  readonly server?: Pick<CreateByokServerOptions, 'longPollHoldMs' | 'hostMcpTaskContext'>;
  readonly routes?: (serverUrl: string) => (request: Request) => Response | Promise<Response> | undefined;
  readonly wake?: CreateByokServerOptions['wake'];
  readonly agentMessage?: CreateByokServerOptions['agentMessage'];
  readonly defaultAgentHomeProjection?: NonNullable<DaemonConfig['agentHome']>['projection'];
  readonly baseResolveOfferOptions?: (offer: { readonly taskId: string; readonly agentRef: AgentRef }) => DaemonOfferOptions | undefined;
  readonly onCloseBeforeDevice?: () => Promise<void> | void;
}

export interface PersonalHostDeviceContext {
  readonly paths: PersonalHostPaths;
  readonly server: ByokServer;
  readonly daemon: Daemon;
  readonly serverUrl: string;
  readonly deviceId: string;
  readonly runtime: ReturnType<typeof createDaemonRuntimeAccess>;
  readonly shutdownSignal: AbortSignal;
  readonly registerCloseBeforeDevice: (hook: () => Promise<void> | void) => void;
  readonly registerCloseAfterServer: (hook: () => Promise<void> | void) => void;
}

export interface PersonalHostDevice {
  readonly paths: PersonalHostPaths;
  readonly server: ByokServer;
  readonly daemon: Daemon;
  readonly serverUrl: string;
  readonly deviceId: string;
  close(): Promise<void>;
}

async function runCloseHooks(hooks: readonly (() => Promise<void> | void)[]): Promise<void> {
  let firstError: unknown;
  let hasError = false;
  for (const hook of hooks) {
    try { await hook(); } catch (error) {
      if (!hasError) { firstError = error; hasError = true; }
    }
  }
  if (hasError) throw firstError;
}

/**
 * Opens the embedded server on loopback and pairs one daemon to it, then invokes `attach` to connect
 * higher-level composition (such as Bot collaboration). Guarantees reverse-order teardown on both close and error.
 */
export async function openPersonalHostDevice<TExtension extends Record<string, unknown>>(
  options: PersonalHostDeviceOptions,
  attach: (context: PersonalHostDeviceContext) => Promise<TExtension>,
): Promise<PersonalHostDevice & TExtension> {
  const paths = personalHostPaths(options.storageRoot);
  await mkdir(paths.hostDir, { recursive: true, mode: 0o700 });
  const shutdown = new AbortController();
  const beforeDeviceClose: Array<() => Promise<void> | void> = [];
  const afterServerClose: Array<() => Promise<void> | void> = [];
  if (options.onCloseBeforeDevice) beforeDeviceClose.push(options.onCloseBeforeDevice);
  const server = createByokServer({
    productId: options.productId, storage: { kind: 'sqlite', path: paths.serverDb },
    ...(options.wake === undefined ? {} : { wake: options.wake }),
    ...(options.agentMessage === undefined ? {} : { agentMessage: options.agentMessage }),
    ...options.server,
  });
  let listener: LoopbackListener | undefined;
  let daemon: Daemon | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    shutdown.abort();
    try {
      await runCloseHooks(beforeDeviceClose);
    } finally {
      try {
        await daemon?.stop();
      } finally {
        try { await listener?.close(); } finally {
          try { await server.close(); } finally {
            await runCloseHooks(afterServerClose);
          }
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
    const baseOffer = options.baseResolveOfferOptions;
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
      agentHome: {
        hostStorageRoot: paths.agentHomes,
        ...(options.defaultAgentHomeProjection === undefined ? {} : { projection: options.defaultAgentHomeProjection }),
        ...options.daemon?.agentHome,
      },
      ...(baseOffer !== undefined
        ? {
          resolveOfferOptions: offer => {
            const base = baseOffer(offer);
            return productOffer ? { ...base, ...productOffer(offer) } : base;
          },
        }
        : {}),
    };
    const adapters = [...options.adapters];
    daemon = createDaemonWithAdapters(config, adapters, {
      ...options.daemonRuntime,
      ...(options.deviceCredentials ? { deviceCredentials: options.deviceCredentials } : {}),
    });
    const { deviceId } = await daemon.pairEmbedded(server);
    await daemon.start();
    const runtime = createDaemonRuntimeAccess(daemon, adapters, shutdown.signal);
    const extension = await attach({
      paths, server, daemon, serverUrl, deviceId, runtime, shutdownSignal: shutdown.signal,
      registerCloseBeforeDevice: hook => { beforeDeviceClose.push(hook); },
      registerCloseAfterServer: hook => { afterServerClose.push(hook); },
    });
    const paired = daemon;
    return {
      ...extension,
      paths, server, daemon: paired, serverUrl, deviceId,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
