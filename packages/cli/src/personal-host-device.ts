// Host + paired device composition for Personal Host: owns only the embedded Host on loopback, the paired daemon, its
// runtime access bridge, and the open/close lifecycle — zero imports of `bot-collaboration`.
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  type DeviceEngineOptions,
  type DeviceEngineOverrides,
  IdentityError,
  type ModelProviderSecretName,
  type OpenedDevice,
  openDevice,
} from '@byok-sdk/device';
import { EmbeddedPairingError, driverAdapterFromRuntime } from '@byok-sdk/device/internal';
import type { InstallationId } from '@byok-sdk/kernel';
import { openKeyStore, type DeviceCredentialBackend, type KeyStore } from '@byok-sdk/platform';
import type { Runtime } from '@byok-sdk/runtime';
import type { AgentRef, TaskOfferPayload } from '@byok-sdk/wire';
import { harnessSupportsTarget } from '@byok-sdk/wire/internal';
import {
  type EmbeddedHost,
  type EmbeddedHostOptions,
  type LoopbackListener,
  type LoopbackPortStore,
  listenLoopback,
  openEmbeddedHost,
} from '@byok-sdk/host/node';

/** The store files one Personal Host owns. The SDK writes these; product tables live beside them, written only by the product. */
export interface PersonalHostPaths {
  /** The Host's own directory (0700): `host.sqlite`, `loopback-port` and `device-credentials.json`. */
  readonly hostDir: string;
  /** Everything that the embedded Host stores: runs, devices, and the rows of the product and of its Bots. */
  readonly hostDb: string;
  /** The loopback port, claimed once and kept, so the device's Host URL survives a restart. */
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
    hostDb: path.join(hostDir, 'host.sqlite'),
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

/** Work for a device, as far as it decides whether the device can take it. */
export interface DeviceWork {
  readonly deviceId: string;
  readonly payload: Pick<TaskOfferPayload, 'target' | 'requiredToolsets' | 'requiredSkills'>;
}

/**
 * Runtime access from the opened device and the runtimes it runs (ADR-064 D5/D6, ADR-066): descriptors, Turn admission
 * against the device's configured runtimes, accounts and their quota, and reader session pins.
 */
export function createDaemonRuntimeAccess(
  device: Pick<OpenedDevice, 'status' | 'installation' | 'pinReaderSessions' | 'accounts' | 'runtimes'>,
  runtimes: readonly Runtime[],
  shutdownSignal?: AbortSignal,
) {
  const byId = new Map(runtimes.map((runtime) => [runtime.descriptor().id, runtime] as const));
  const localInstallation = () => device.installation;
  /** `withheld`: the runtime could take the Turn, but it never asks and the user lets no agent run without asking. */
  const admission = (work: DeviceWork): 'admitted' | 'withheld' | 'refused' => {
    const installation = localInstallation();
    if (installation === undefined || work.deviceId !== installation) return 'refused';
    const { target } = work.payload;
    if (target.lane !== 'harness') return 'refused';
    const runtime = byId.get(target.harnessId);
    if (!runtime) return 'refused';
    const descriptor = runtime.descriptor();
    const driverDescriptor = driverAdapterFromRuntime(runtime).descriptor;
    if (!harnessSupportsTarget({
      id: descriptor.id,
      capabilities: {
        selectionModes: driverDescriptor.selectionModes,
        defaultModelModes: driverDescriptor.defaultModelModes,
        effort: descriptor.effort,
        serviceTier: driverDescriptor.supportsServiceTier === true,
        serviceTierFallback: driverDescriptor.supportsServiceTierFallback === true,
        byokProviderId: driverDescriptor.byokProviderId,
        accounts: descriptor.accounts !== undefined,
      },
    }, target)) return 'refused';
    if (work.payload.requiredToolsets?.length && !descriptor.mcpServers) return 'refused';
    if (work.payload.requiredSkills?.length && !descriptor.skills) return 'refused';
    const status = device.status();
    const observed = status.runtimes.find(entry => entry.id === target.harnessId);
    if (!observed || !observed.present || observed.outcome !== 'available') return 'refused';
    if (observed.versionVerdict?.state === 'block') return 'refused';
    if (observed.authPresent === false && target.selection.mode !== 'byok-profile') return 'refused';
    return descriptor.onlyWithoutAsking && device.runtimes.consent !== 'everybody' ? 'withheld' : 'admitted';
  };
  return {
    describe(deviceId: string, runtimeId: string) {
      if (deviceId !== localInstallation()) return undefined;
      return byId.get(runtimeId)?.descriptor();
    },
    defaultAccountSubscription(deviceId: string, runtimeId: string) {
      const status = device.status();
      if (deviceId !== status.installation) return undefined;
      return status.runtimes.find(runtime => runtime.id === runtimeId)?.subscriptionAuth;
    },
    turnAdmitted: (work: DeviceWork) => admission(work) === 'admitted',
    turnWithheld: (work: DeviceWork) => admission(work) === 'withheld',
    accounts(deviceId: string, runtimeId: string) {
      if (deviceId !== localInstallation()) return [];
      return device.accounts.list(runtimeId).map(({ id, paused }) => ({ id, paused }));
    },
    async accountUsage(deviceId: string, runtimeId: string, account: string | null) {
      if (deviceId !== localInstallation()) throw new Error('device_mismatch');
      const timeout = AbortSignal.timeout(10_000);
      const signal = shutdownSignal ? AbortSignal.any([shutdownSignal, timeout]) : timeout;
      return device.accounts.usage(runtimeId, account, signal);
    },
    pinReaderSessions(deviceId: string, agentRef: AgentRef, sessionRefs: readonly string[]) {
      if (deviceId !== localInstallation()) return;
      device.pinReaderSessions(agentRef, sessionRefs);
    },
  };
}

/** Device settings the module owns; the product sets every other `DeviceEngineOptions` field through `daemon`. */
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
  readonly runtimes: readonly Runtime[];
  readonly agentEgress: NonNullable<DeviceEngineOptions['agentEgress']>;
  readonly providerSecrets?: KeyStore<ModelProviderSecretName>;
  readonly deviceCredentials?: DeviceCredentialBackend;
  readonly portFileError?: (message: string) => Error;
  readonly daemon?: Omit<Partial<DeviceEngineOptions>, OwnedPersonalHostDaemonKeys>;
  readonly daemonRuntime?: Omit<DeviceEngineOverrides, 'deviceCredentials'>;
  /** The embedded Host. Its file is `hostDb` of {@link personalHostPaths}. */
  readonly host: Omit<EmbeddedHostOptions, 'productId' | 'path'>;
  /** Sees each request first, and returns `undefined` to pass it to the Host. */
  readonly routes?: (serverUrl: string) => (request: Request) => Response | Promise<Response> | undefined;
  readonly defaultAgentHomeProjection?: NonNullable<DeviceEngineOptions['agentHome']>['projection'];
}

export interface PersonalHostDevice {
  readonly paths: PersonalHostPaths;
  readonly host: EmbeddedHost;
  readonly device: OpenedDevice;
  readonly serverUrl: string;
  readonly installation: InstallationId;
  /**
   * Aborts `shutdownSignal`, runs what `registerCloseBeforeDevice` got, then closes the device (and the runtime sessions
   * it owns), the listener and the Host. Idempotent.
   */
  close(): Promise<void>;
}

export interface PersonalHostDeviceContext extends Omit<PersonalHostDevice, 'close'> {
  readonly runtime: ReturnType<typeof createDaemonRuntimeAccess>;
  readonly shutdownSignal: AbortSignal;
  readonly registerCloseBeforeDevice: (hook: () => Promise<void> | void) => void;
}

/** The side of the Host that {@link OpenedDevice.pairEmbedded} pairs with. */
const pairingOf = (host: EmbeddedHost): Parameters<OpenedDevice['pairEmbedded']>[0] => ({
  pairing: { createPairingCode: () => host.createPairingCode() },
  machines: { list: () => host.app.listMachines(host.tenant) },
});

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
 * Opens the embedded Host on loopback, pairs one daemon to it, calls `attach`, starts the daemon, and waits until the
 * Host knows what the device can do. So whatever `attach` prepares is there before the device can report anything.
 * Work that needs the device begins after this returns, for example with `host.wake`: until then the Host refuses
 * each offer. An error at any step closes what opened before it, and so does a daemon that halts.
 */
export async function openPersonalHostDevice<TExtension extends Record<string, unknown>>(
  options: PersonalHostDeviceOptions,
  attach: (context: PersonalHostDeviceContext) => Promise<TExtension>,
): Promise<PersonalHostDevice & TExtension> {
  const paths = personalHostPaths(options.storageRoot);
  await mkdir(paths.hostDir, { recursive: true, mode: 0o700 });
  const shutdown = new AbortController();
  const beforeDeviceClose: Array<() => Promise<void> | void> = [];
  const host = await openEmbeddedHost({ ...options.host, productId: options.productId, path: paths.hostDb });
  let listener: LoopbackListener | undefined;
  let opened: OpenedDevice | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    shutdown.abort();
    try {
      await runCloseHooks(beforeDeviceClose);
    } finally {
      try {
        await opened?.close();
      } finally {
        try { await listener?.close(); } finally { await host.close(); }
      }
    }
  })();
  try {
    listener = await listenLoopback({
      portStore: filePortStore(paths.loopbackPort, options.portFileError),
      createHandler: serverUrl => {
        const routes = options.routes?.(serverUrl);
        return async request => (await routes?.(request)) ?? host.fetch(request);
      },
    });
    const { serverUrl } = listener;
    const deviceCredentials = options.daemon?.deviceCredentials
      ?? (process.platform === 'linux' && options.deviceCredentials === undefined
        ? { filePath: paths.deviceCredentials }
        : undefined);
    const engine: DeviceEngineOptions = {
      ...options.daemon,
      ...(deviceCredentials === undefined ? {} : { deviceCredentials }),
      productId: options.productId,
      productName: options.productName,
      // The device pairs only with its own embedded Host, so the product name identifies the device.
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
    };
    const runtimes = [...options.runtimes];
    const providerSecrets = options.providerSecrets ?? openKeyStore<ModelProviderSecretName>({
      servicePrefix: `${options.productId}.provider`,
    });
    opened = await openDevice({
      rootPath: paths.storeDir,
      settings: {
        serverUrl,
        productId: options.productId,
        deviceName: options.productName,
      },
      runtimes: runtimes.map((runtime) => ({ runtime })),
      providerSecrets,
      engine,
      engineOverrides: {
        ...options.daemonRuntime,
        ...(options.deviceCredentials ? { deviceCredentials: options.deviceCredentials } : {}),
      },
      credentials: options.deviceCredentials,
    });
    const { installation } = await opened.pairEmbedded(pairingOf(host));
    const device = { paths, host, device: opened, serverUrl, installation };
    const extension = await attach({
      ...device,
      runtime: createDaemonRuntimeAccess(opened, runtimes, shutdown.signal),
      shutdownSignal: shutdown.signal,
      registerCloseBeforeDevice: hook => { beforeDeviceClose.push(hook); },
    });
    await opened.start();
    await opened.whenOpen({ signal: shutdown.signal });
    return { ...extension, ...device, close };
  } catch (error) {
    await close();
    if (error instanceof IdentityError) {
      if (error.code === 'entry') throw new EmbeddedPairingError('re_pair_required', { cause: error });
      if (error.code === 'installed_elsewhere') throw new EmbeddedPairingError('store_not_bound', { cause: error });
    }
    throw error;
  }
}
