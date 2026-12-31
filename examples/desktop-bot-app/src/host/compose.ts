import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type SdkHosting,
  SdkHostingAssetsMissingError,
  type SdkHostingOptions,
  resolveSdkHosting,
} from '@byok-sdk/cli';
import {
  BadToolset,
  DEFAULT_GATEWAY_LIMITS,
  type DeviceEngineOptions,
  EmbeddedPairingError,
  HaltError,
  IdentityError,
  type HostCompositionExtensions as SdkHostCompositionExtensions,
  type HostReadOperationDeclaration,
  type McpToolAuthorizer,
  type ModelProviderSecretName,
  type OpenedDevice,
  RemoteMcpStore,
  RemoteSecret,
  type Secrets,
  createHomeProfileConsumer,
  openDevice,
  validateHostCompositionExtensions,
} from '@byok-sdk/device';
import { type DeviceCredentialBackend, type KeyStore } from '@byok-sdk/platform';
import {
  DaemonConfigInvalidError,
  type Runtime,
  type RuntimeEnvironment,
  type RuntimeEnvironmentPolicy,
  type RuntimeModelCatalog,
} from '@byok-sdk/runtime';
import { createRuntimes } from '@byok-sdk/worker';
import { daemonRuntimeAccess, filePortStore } from './personal-host.ts';
import { type EmbeddedHost, listenLoopback, openEmbeddedHost } from '@byok-sdk/host/node';
import type { ConfirmableExtension, WatchPluginFactory } from './bots/contract.ts';
import { KEEP_MS } from './bots/open.ts';
import type { HostBridgeEvent, HostState } from '../bridge/protocol.ts';
import { AGENT_EGRESS_POLICY } from './conversation/catalog.ts';
import { openNotionUrl } from './notion/browser.ts';
import { NOTION_MCP_URL, type ReadNotionPageArtifact } from './notion/service.ts';
import type { UsageOptions } from './usage/types.ts';
import { createPermissionsController, permissionsFile, PermissionsDamagedError, permissionsStore, readPermissions } from './permissions/domain.ts';
import { productToolsetPolicy } from './permissions/product-toolsets.ts';
import { openRunWithoutAsking } from './permissions/run-without-asking.ts';
import { connectedToolRules, productToolRules, toolDecisionStore } from './permissions/tool-rules.ts';
import { guardPhoneCommits } from './connect/commit-fence.ts';
import type { ConnectOptions } from './connect/domain.ts';
import { guardRemoteHandlers } from './connect/mobile-remote.ts';
import type { RemoteOnboardingService } from './connect/remote-onboarding.ts';
import { createRemoteBridge, scopeRemoteBridgeHost, type RemoteBridgeHost } from './connect/remote-bridge.ts';
import { composeDomains, type ComposedDomains, type HostCloudflareCliProvisioning, type HostContext } from './domains.ts';
import { EFFECTS_READER_TOOLSET_IDS, EFFECTS_TOOLSET_AUDIENCE } from '../effects/protocol.ts';
import { effectsMcpToolRules, effectsReservedToolsets } from './effects/mcp-endpoint.ts';
import type { RunnerCommand } from './effects/runner-process.ts';
import { EffectsService } from './effects/service.ts';
import { EffectsSettingsDamagedError, effectsSettingsFile, effectsSettingsStore } from './effects/settings.ts';
import { DriveArtifacts } from './drive/service.ts';
import { renderDrivePdf } from './drive/pdf.ts';
import { GoogleOAuth, type GoogleOAuthClients } from './google/oauth.ts';
import { GoogleConnection } from './google/service.ts';
import { MicrosoftOAuth } from './microsoft/oauth.ts';
import { Outlook } from './microsoft/outlook.ts';
import { MicrosoftConnection } from './microsoft/service.ts';
import { OneDriveArtifacts } from './onedrive/service.ts';
import { ciMacosKeychainPath, platformSecretStore } from './keys/secret-store.ts';
import { EffectsTools } from './effects/tools.ts';
import { validateProductMethods, type ProductMethodsExtension } from './product/types.ts';
import { keysDbPath, piByokLauncher } from './keys/launcher.ts';
import { HostStoreRefusedError, precheckHostStores } from './precheck.ts';
import { registerHeadlessRoutineHost, unregisterHeadlessRoutineHost, type HeadlessRoutineHostHandle } from './routines/headless-registry.ts';
import type { ReadOperationRuntimeEvidence } from './routines/types.ts';
import { defaultReportExtensions } from './reports/defaults.ts';
import type { ReportExtensionsFactory } from './reports/extensions.ts';
import { McpToolsetsController, reservedToolsetConflict } from './settings/domain.ts';
import { EXTERNAL_EFFECT_SERVER_NAMES, externalEffectRefusal } from './settings/mcp-identify.ts';
import { daemonToolsets, McpToolsetsDamagedError, mcpToolsetsFile, mcpToolsetsStore } from './settings/mcp-store.ts';
import { DAMAGED_SKILLS_MESSAGE, readSkillsLibrary, SkillsController } from './settings/skills-controller.ts';
import { SkillsDamagedError, skillsFile, skillsStore } from './settings/skills-store.ts';
import {
  CHECK_PLUGIN_FOLDER_TOOL, PLUGIN_CHECK_TOOLSET_AUDIENCE, PLUGIN_CHECK_TOOLSET_ID, pluginCheckToolset,
  type PluginCheckServerCommand,
} from './plugins/creator-protocol.ts';
import { upgradeFrom057 } from './upgrade/from-057.ts';
import { latePluginCheckRoute } from './plugins/creator.ts';
import { PluginsService } from './plugins/service.ts';
import { openPluginsStore, pluginsCopyRoot, PluginsDamagedError, pluginsFile } from './plugins/store.ts';
import {
  OUTLOOK_AGENDA_TOOL, OUTLOOK_TOOL_ROUTES, OUTLOOK_TOOLSET_AUDIENCE, OUTLOOK_TOOLSET_ID, outlookToolset, type OutlookServerCommand,
} from './outlook/protocol.ts';
import { lateOutlookRoute } from './outlook/service.ts';
import {
  PAGE_TOOL_ROUTES, PAGE_TOOLSET_AUDIENCE, PAGE_TOOLSET_ID, pageToolset, READ_PAGE_TOOL, type PageServerCommand,
} from './pages/protocol.ts';
import { latePageRoute } from './pages/service.ts';
import {
  READ_REPORT_TOOL, RENDER_WIDGET_TOOL, WIDGET_TOOL_ROUTES, WIDGET_TOOLSET_AUDIENCE, WIDGET_TOOLSET_ID, widgetToolset, type WidgetServerCommand,
} from './widgets/protocol.ts';
import { lateWidgetRoute } from './widgets/service.ts';
import { type ConnectHttpFn, localTool, type RemoteOAuthPort, remoteSecrets, toMcpRemoteClient, ToolConnections } from './tools/connections.ts';
import { catalogRuntimePath, catalogToolsRoot } from './tools/dependency-plan.ts';
import { lateTaskFileSink, observeAdapterFiles } from './channels/touched-files.ts';
import { HostStore, hostStoreRefusal, StoreFormatError } from './store/store.ts';
import { lateWatchRoute, WATCH_LIST_TOOL, WATCH_TOOLSET_AUDIENCE, WATCH_TOOLSET_ID, watchToolset, type WatchServerCommand } from './bots/watch-tool.ts';

/** How many runs this computer takes at once. */
const DEVICE_LIMIT = 16;

export interface HostCompositionOptions extends SdkHostCompositionExtensions {
  /** `HostIdentity.storageProductId`: the device enrollment and local stores. */
  readonly productId: string;
  /** The product's display name. */
  readonly productName: string;
  /** `HostIdentity.secretServicePrefix`; omitted, the SDK default prefix of the default profile. */
  readonly secretServicePrefix?: string;
  readonly connect?: ConnectOptions;
  readonly usage?: UsageOptions;
  /** The app's release version, reported as the daemon's Local Agent release. */
  readonly releaseVersion: string;
  /** `versionsOn057` of `brand.config.ts`. Omitted, only a user whom the updater brought here keeps the data of 0.57. */
  readonly versionsOn057?: readonly string[];
  /** `resolveHostLayout` output: the SDK's `storeDir` and the Host's `hostStorageRoot`. */
  readonly storeDir: string;
  readonly hostStorageRoot: string;
  /**
   * Where Export problem report saves its file, so people find it: the app passes the user's Downloads folder. Omitted
   * or missing, the report stays in the Host's own `host/diagnostics` folder.
   */
  readonly reportsDir?: string;
  /**
   * This Host's SDK asset root and the re-entry of its own executable for SDK helpers (`resolveSdkHosting` input).
   * Omitted, the Host runs without SDK assets, as the tests do.
   */
  readonly sdkHosting?: SdkHostingOptions;
  /**
   * How to start the widget MCP server. Omitted, the Host has no widget toolset, so no template requires one and the
   * widget route does not exist.
   */
  readonly widgetServer?: WidgetServerCommand;
  /**
   * How to start the pages MCP server (ADR-0070 D3). Omitted, the Host has no pages toolset and its routes do not exist.
   */
  readonly pageServer?: PageServerCommand;
  /**
   * How to start the Outlook MCP server (ADR-0087). Omitted, the Host has no Outlook toolset and its routes do not exist.
   */
  readonly outlookServer?: OutlookServerCommand;
  readonly pluginCheckServer?: PluginCheckServerCommand;
  /** How to start the MCP server with which a Bot looks at its watches. Without {@link watchPlugin} it is not used. */
  readonly watchServer?: WatchServerCommand;
  /** Optional runtime account/source/binding evidence resolver for read-only operation dry-run and grant digests. */
  readonly resolveReadOperationEvidence?: (op: HostReadOperationDeclaration) => ReadOperationRuntimeEvidence | undefined;
  /** How to start the external-operations runner (ADR-058 D5): this Host's executable under `byok-effects-runner`. */
  readonly effectsRunner: RunnerCommand;
  /**
   * How the Host downloads the browser and computer programs from the npm registry (ADR-058 D7): `fetch` in the app.
   * The tests pass one that refuses, so no test reaches the network.
   */
  readonly effectsToolsFetch: typeof fetch;
  /**
   * Optional composable watch plugin factory (ADR-059 D5, `#3525`). Omitted, no Bot can propose a watch, nothing needs
   * `@byok-sdk/watch-worker`, and Settings › Connectors omits Cloudflare.
   */
  readonly watchPlugin?: WatchPluginFactory;
  readonly google?: { readonly clients: GoogleOAuthClients; readonly externalOrigins: readonly string[] };
  readonly microsoft?: { readonly clientId: string; readonly externalOrigins: readonly string[] };
  /** Brand-owned DingTalk enterprise robot device registration source (`#3223`). Omitted hides DingTalk robot push. */
  readonly dingtalkRobot?: { readonly source: string };
  /** Optional WeCom intelligent robot QR source override (`#3223`; defaults to `@wecom/cli` `wecom_cli_external`). */
  readonly wecomRobot?: { readonly source?: string };
  /** Readiness of the Host-installed Cloudflare CLI and its usage skill (ADR-058 D1, D5). */
  readonly cloudflareCli?: HostCloudflareCliProvisioning;
  /**
   * The report extension points (ADR-056 D12): block registry, storage outlet, optional custom gen-ui catalogs/number
   * comparator, and optional Markdown block renderer. Omitted, the public app's defaults (`reports/defaults.ts`).
   */
  readonly reportExtensions?: ReportExtensionsFactory;
  /** Optional actions of a product that its Bots can propose. */
  readonly confirmableExtensions?: readonly ConfirmableExtension[];
  /** Optional fork methods `product.call` serves to the fork's own sidebar pages (#3290, ADR-0091 D2). */
  readonly productMethods?: readonly ProductMethodsExtension[];
  /**
   * Optional runtimes injected directly instead of calling `createRuntimes` (e.g. headless tests in
   * standalone ESM forks without `vi.spyOn`). Still wrapped with catalog tools and task file observation.
   */
  readonly adapters?: readonly Runtime[];
  /** Optional clock of the Bots, for deterministic tests without a window. */
  readonly now?: () => number;
  /** Enrollment custody; omitted, the daemon uses this product's OS credential store. */
  readonly deviceCredentials?: DeviceCredentialBackend;
  /** Resolves a Bot-owned ADR-0070 HTML artifact from the Host's Page store. */
  readonly readNotionPageArtifact?: ReadNotionPageArtifact;
  /** CI-only macOS keychain override (defaults to `BYOK_CI_MACOS_KEYCHAIN_PATH` when `CI=true` on macOS). */
  readonly macosKeychainPath?: string;
  /** Called when a bridge domain's views changed (`HostContext.changed`). */
  readonly onChanged: () => void;
  /** Called when a domain emits a structured Host bridge push event (e.g. `watch.auth`). */
  readonly onEvent?: (event: HostBridgeEvent) => void;
  /** Aborted when Host shutdown begins, before in-flight bridge RPCs settle. */
  readonly shutdownSignal?: AbortSignal;
}

/** The running server, daemon and bridge domains of one Host process. */
export interface ComposedHost {
  readonly daemon: OpenedDevice;
  readonly domains: ComposedDomains;
  readonly remoteBridge: RemoteBridgeHost;
  /**
   * In-process writes to the user toolset registry, for the Host owner's own code. No bridge writes a command toolset:
   * people add tools by address in Settings, or import them from their own Claude or Codex.
   */
  readonly toolsets: Pick<McpToolsetsController, 'saveToolset'>;
  /** Closes the domains, then the daemon, the loopback listener, the Host and its stores. */
  close(): Promise<void>;
}

export function runningHostState(daemon: OpenedDevice): HostState {
  const status = daemon.status();
  return status.lifecycle.phase === 'halted'
    ? { state: 'stopped', pid: process.pid, reason: `Daemon halted: ${status.lifecycle.reason}`, storeRefused: false }
    : { state: 'running', pid: process.pid, activeWork: status.activeTaskCount };
}

/** The Host cannot run with this store or enrollment; restarting would fail the same way. */
export class HostStoppedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HostStoppedError';
  }
}

/**
 * The embedded server refused the stores' device enrollment: it does not list the stored device (`device_unknown`,
 * as after its database was lost), it lists devices while the store holds none (`enrollment_missing`), or the store's
 * device record has lost its OS credential (`re_pair_required`), or the OS entry belongs to another store
 * (`store_not_bound`). Pairing writes nothing on a refusal. Start fresh moves both sides aside and lets the next
 * launch pair a new device. For `store_not_bound` it also explicitly clears the other store's OS entry.
 */
export class HostEnrollmentRefusedError extends HostStoppedError {
  readonly reason: EmbeddedPairingError['reason'];

  constructor(error: EmbeddedPairingError | { readonly reason: EmbeddedPairingError['reason']; readonly cause?: unknown }) {
    super(`Pairing with the embedded server refused: ${error.reason}`, { cause: error instanceof Error ? error : error.cause });
    this.name = 'HostEnrollmentRefusedError';
    this.reason = error.reason;
  }
}

/**
 * Desktop apps start without the user's login shell, so every runtime takes
 * its environment from it. Pi gets the same policy and no `PI_PACKAGE_DIR`:
 * the SDK sets that from `runtimes.pi.packageDir` (the asset root's) alone.
 */
const LOGIN_SHELL: RuntimeEnvironmentPolicy = { base: 'login-shell' };

type DriverHostLike = {
  readonly driverDescriptor?: unknown;
  readonly detect?: (signal?: AbortSignal) => Promise<unknown>;
  readonly runtimeEnvironment?: () => Promise<RuntimeEnvironment>;
  readonly projectMcpEnvironment?: (env: Readonly<Record<string, string>>) => Readonly<Record<string, string>>;
  readonly listModels?: (options?: { signal?: AbortSignal }) => Promise<RuntimeModelCatalog>;
};

function withCatalogTools(runtime: Runtime, toolsRoot: string): Runtime {
  const host = runtime as Runtime & DriverHostLike;
  const wrapped: Runtime & DriverHostLike = {
    descriptor: () => runtime.descriptor(),
    probe: async launch => runtime.probe({ ...launch, env: await catalogRuntimePath(toolsRoot, launch.env) }),
    start: async (launch, signal) => runtime.start({ ...launch, env: await catalogRuntimePath(toolsRoot, launch.env) }, signal),
    ...(runtime.prepare === undefined ? {} : { prepare: runtime.prepare.bind(runtime) }),
    ...(host.driverDescriptor === undefined ? {} : { driverDescriptor: host.driverDescriptor }),
    ...(host.detect === undefined ? {} : { detect: host.detect.bind(runtime) }),
    ...(host.listModels === undefined ? {} : { listModels: host.listModels.bind(runtime) }),
    ...(runtime.accountStatus === undefined ? {} : { accountStatus: runtime.accountStatus.bind(runtime) }),
    ...(runtime.accountUsage === undefined ? {} : { accountUsage: runtime.accountUsage.bind(runtime) }),
    ...(host.projectMcpEnvironment === undefined ? {} : { projectMcpEnvironment: host.projectMcpEnvironment.bind(runtime) }),
    ...(host.runtimeEnvironment === undefined ? {} : {
      async runtimeEnvironment() {
        const environment = await host.runtimeEnvironment!();
        return { ...environment, env: await catalogRuntimePath(toolsRoot, environment.env) };
      },
    }),
  };
  return wrapped;
}

function keyStoreSecrets(store: KeyStore<string>): Secrets {
  const scoped = store.scope('mcp-remote');
  return {
    async read(name) {
      const value = await scoped.read(name);
      return value === undefined ? undefined : Buffer.from(value, 'base64');
    },
    write: (name, bytes) => scoped.write(name, Buffer.from(bytes).toString('base64')),
    delete: async name => { await scoped.delete(name); },
  };
}

function memorySecrets(): Secrets {
  const map = new Map<string, Uint8Array>();
  return {
    async read(name) { return map.get(name); },
    async write(name, bytes) { map.set(name, new Uint8Array(bytes)); },
    async delete(name) { map.delete(name); },
  };
}

const serverInfoAllowed = (name: string | undefined): boolean =>
  typeof name === 'string' && name.length > 0 && !(EXTERNAL_EFFECT_SERVER_NAMES as readonly string[]).includes(name);

const remoteServerId = (url: string): string =>
  'r-' + createHash('sha256').update(url).digest('hex').slice(0, 32);

function createRemoteOAuthPort(storeDir: string, secrets: Secrets): RemoteOAuthPort {
  const store = RemoteMcpStore.open({ path: storeDir }, secrets).withServerInfoCheck(serverInfoAllowed);
  return {
    async status(url) {
      const record = await store.getServer(remoteServerId(url));
      return record?.hasSecret ? 'connected' : 'none';
    },
    probe: (url, options) => RemoteMcpStore.probeAuth(url, options),
    async authorize({ serverUrl, signal, openUrl }) {
      const id = remoteServerId(serverUrl);
      const existing = await store.getServer(id);
      await store.putServer(
        id,
        { name: id, url: serverUrl, auth: { mode: 'oauth' } },
        existing?.hasSecret ? { kind: 'keep' } : { kind: 'clear' },
      );
      try {
        await store.loginOAuth(id, {}, {
          async open(request) {
            signal?.throwIfAborted();
            const result = await openUrl(request.authorizationUrl);
            if (result && !result.ok) throw new Error('Could not open sign-in page');
          },
        });
        return { state: 'succeeded' };
      } catch (error) {
        if (signal?.aborted) return { state: 'cancelled' };
        return { state: 'failed', code: 'oauth_failed', message: error instanceof Error ? error.message : String(error) };
      }
    },
    async connect(url, _signal) {
      const server = await store.connect(remoteServerId(url), DEFAULT_GATEWAY_LIMITS);
      return toMcpRemoteClient(server, 'verified');
    },
    async disconnect(url) {
      await store.removeServer(remoteServerId(url));
    },
  };
}

const connectHttpViaStore: ConnectHttpFn = async (spec, signal) => {
  signal.throwIfAborted();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'byok-mcp-probe-'));
  try {
    const store = RemoteMcpStore.open({ path: dir }, memorySecrets()).withServerInfoCheck(serverInfoAllowed);
    const authHeader = Object.entries(spec.headers ?? {}).find(([key]) => key.toLowerCase() === 'authorization')?.[1];
    const bearer = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1];
    await store.putServer(
      'probe',
      { name: 'probe', url: spec.url, auth: bearer ? { mode: 'bearer-token' } : { mode: 'none' } },
      bearer ? { kind: 'set', secret: new RemoteSecret(bearer) } : { kind: 'clear' },
    );
    signal.throwIfAborted();
    const server = await store.connect('probe', DEFAULT_GATEWAY_LIMITS);
    if (signal.aborted) {
      await server.close().catch(() => {});
      signal.throwIfAborted();
    }
    return toMcpRemoteClient(server, 'verified');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** @throws {HostStoreRefusedError} for a file that this app cannot read. It stays as it is. */
function openHostStore(file: string, now?: () => number): HostStore {
  try {
    return HostStore.open(file, now);
  } catch (error) {
    if (error instanceof StoreFormatError) throw new HostStoreRefusedError(hostStoreRefusal(path.resolve(file), error));
    throw error;
  }
}

/** A missing SDK asset cannot heal by restarting: the Host stops with the missing paths. */
function hostingOf(options: SdkHostingOptions | undefined): SdkHosting | undefined {
  try {
    return options && resolveSdkHosting(options);
  } catch (error) {
    if (error instanceof SdkHostingAssetsMissingError) throw new HostStoppedError(error.message, { cause: error });
    throw error;
  }
}

const launcherOf = (hosting: SdkHosting | undefined, hostStorageRoot: string, secretServicePrefix: string | undefined, macosKeychainPath?: string) =>
  (hosting
    ? { piByokLauncher: piByokLauncher(hosting.daemon.sdkHelperHost, hostStorageRoot, { secretServicePrefix, ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }) }) }
    : {});

/** The DeviceEngineOptions the Host runs its device with; `serverUrl` is the embedded server's loopback URL. */
function hostDaemonConfig(
  options: Pick<HostCompositionOptions, 'productId' | 'productName' | 'secretServicePrefix' | 'storeDir' | 'hostStorageRoot' | 'releaseVersion' | 'macosKeychainPath' | 'deviceCredentials'>,
  hosting: SdkHosting | undefined, serverUrl: string,
  registries?: Pick<DeviceEngineOptions, 'mcpToolsets' | 'hostReservedToolsets' | 'readerToolsetDefaults' | 'resolveOfferOptions' | 'skills' | 'runWithoutAsking'>): DeviceEngineOptions {
  const macosKeychainPath = options.macosKeychainPath ?? ciMacosKeychainPath();
  // DeviceEngineOptions.deviceCredentials conflicts with an injected credential backend (`create-daemon/config.ts`).
  const deviceCredentials = options.deviceCredentials === undefined && macosKeychainPath !== undefined
    ? { deviceCredentials: { macosKeychainPath } }
    : {};
  return {
    productId: options.productId,
    productName: options.productName,
    // The Host pairs only with its own embedded server, so the app name identifies the device; a machine
    // hostname can exceed the 64-character pairing bound.
    deviceName: options.productName,
    serverUrl,
    storeDir: options.storeDir,
    // The instructions of a Bot go into its Agent home (`AGENTS.md`, plus `CLAUDE.md` for Claude Code); without them no Bot becomes ready.
    agentHome: {
      hostStorageRoot: options.hostStorageRoot,
      projection: createHomeProfileConsumer({
        renderAdditionalFiles: ({ projection }) => [{ name: 'CLAUDE.md', body: projection.persona }],
      }),
    },
    agentEgress: { policy: AGENT_EGRESS_POLICY },
    maxConcurrentTasks: DEVICE_LIMIT,
    // Per-MCP-tool authorization is enforced through `resolveOfferOptions().mcpToolRules` across all runtimes (ADR-058 D1).
    // The Host's own widget/pages/outlook toolsets and Pi's built-in `todo` tracker (session-only `pi.appendEntry`,
    // projected by `todoProgress`) are explicitly allowed so file-scoped turns do not stall on progress updates.
    toolAuthorization: {
      default: 'all',
      rules: {
        allowWithoutAsking: [
          { id: 'desktop-widgets', match: { mcpServer: WIDGET_TOOLSET_ID } },
          { id: 'desktop-pages', match: { mcpServer: PAGE_TOOLSET_ID } },
          { id: 'desktop-outlook', match: { mcpServer: OUTLOOK_TOOLSET_ID } },
          { id: 'desktop-plugins', match: { mcpServer: PLUGIN_CHECK_TOOLSET_ID } },
          { id: 'desktop-watches', match: { mcpServer: WATCH_TOOLSET_ID } },
          { id: 'pi-todo', match: { toolName: 'todo' } },
        ],
      },
    },
    deviceAssertion: { audiences: [WIDGET_TOOLSET_AUDIENCE, PAGE_TOOLSET_AUDIENCE, OUTLOOK_TOOLSET_AUDIENCE, PLUGIN_CHECK_TOOLSET_AUDIENCE, WATCH_TOOLSET_AUDIENCE, EFFECTS_TOOLSET_AUDIENCE] },
    localAgentRelease: { version: options.releaseVersion },
    ...hosting?.daemon,
    ...deviceCredentials,
    ...launcherOf(hosting, options.hostStorageRoot, options.secretServicePrefix, macosKeychainPath),
    ...registries,
  };
}

/**
 * The same DeviceEngineOptions for a Host that stopped before its device ran, for the SDK
 * support bundle: the server URL is the loopback address of the port the Host keeps
 * beside its stores, where `listenLoopback` serves it. A Host that never claimed a
 * port has no device to diagnose.
 */
export async function stoppedDeviceConfig(options: Omit<HostCompositionOptions, 'onChanged'>): Promise<DeviceEngineOptions> {
  const file = path.join(options.hostStorageRoot, 'host', 'loopback-port');
  const port = await filePortStore(file, message => new HostStoppedError(message)).read();
  if (port === null) throw new Error(`No loopback port at ${file}: this Host never ran, so there is no device to diagnose`);
  return hostDaemonConfig(options, hostingOf(options.sdkHosting), `http://127.0.0.1:${port}`);
}

/**
 * Resolves the SDK assets, prechecks the stores, then composes the embedded Host on loopback and the daemon paired
 * to it. Pairing is the daemon's own reconciliation with this Host (`pairEmbedded`): a fresh store pairs
 * against an empty Host, a paired store whose device the Host lists goes on, and every other state stops the Host.
 *
 * The Host needs what its Bots can do, and that needs the daemon. So the listener and the daemon come first, the daemon
 * without a connection, and until the Host is open the listener answers 503.
 */
export async function composeHost(options: HostCompositionOptions): Promise<ComposedHost> {
  let remote: ReturnType<typeof createRemoteBridge> | undefined;
  const changed = () => {
    options.onChanged();
    remote?.changed();
  };
  // Fail closed before opening stores or listeners if any SDK extension declarations are invalid.
  validateHostCompositionExtensions(options);
  validateProductMethods(options.productMethods);
  const hosting = hostingOf(options.sdkHosting);
  const macosKeychainPath = options.macosKeychainPath ?? ciMacosKeychainPath();
  const hostDir = path.join(options.hostStorageRoot, 'host');
  const hostDb = path.join(hostDir, 'host.sqlite');
  const hostStoreDb = path.join(hostDir, 'store.sqlite');
  await upgradeFrom057({
    productId: options.productId, storeDir: options.storeDir, hostStorageRoot: options.hostStorageRoot, versions: options.versionsOn057 ?? [],
    makeWatches: options.watchPlugin?.from057,
    stopped: (message, cause) => new HostStoppedError(message, { cause }),
  });
  await precheckHostStores({
    storeDir: options.storeDir,
    hostDb,
    keysDb: keysDbPath(options.hostStorageRoot),
    hostStoreDb,
  });
  const toolsetStore = mcpToolsetsStore(mcpToolsetsFile(options.hostStorageRoot));
  const toolsets = await toolsetStore.read().catch((error: unknown) => {
    if (error instanceof McpToolsetsDamagedError) throw new HostStoppedError(error.message, { cause: error });
    throw error;
  });
  // Product toolsets may not take the id or server name of the Host's own widget, pages, outlook, watch, and external-operations toolsets.
  const productToolsets = productToolsetPolicy(options.productToolsets ?? [], [WIDGET_TOOLSET_ID, PAGE_TOOLSET_ID, OUTLOOK_TOOLSET_ID, PLUGIN_CHECK_TOOLSET_ID, WATCH_TOOLSET_ID, ...EFFECTS_READER_TOOLSET_IDS]);
  const conflict = reservedToolsetConflict(toolsets, productToolsets.names);
  if (conflict !== undefined) {
    throw new HostStoppedError(`MCP toolset ${JSON.stringify(conflict)} in ${toolsetStore.file} uses an id or a server name that this app reserves`);
  }
  const permissions = await readPermissions(permissionsFile(options.hostStorageRoot)).catch((error: unknown) => {
    if (error instanceof PermissionsDamagedError) throw new HostStoppedError(error.message, { cause: error });
    throw error;
  });
  const toolDecisions = toolDecisionStore(permissions.tools ?? {});
  const runWithoutAsking = await openRunWithoutAsking(options.hostStorageRoot);
  // The Host starts only with a registry it would admit today (ADR-058 D6): one rule for a saved file and a new save.
  const externalEffect = await externalEffectRefusal(toolsets.toolsets);
  if (externalEffect) {
    throw new HostStoppedError(`${externalEffect.message} Remove the toolset from ${toolsetStore.file} to start the Host.`, { cause: externalEffect });
  }
  const pluginStore = await openPluginsStore(pluginsFile(options.hostStorageRoot)).catch((error: unknown) => {
    if (error instanceof PluginsDamagedError) throw new HostStoppedError(error.message, { cause: error });
    throw error;
  });
  const skillStore = skillsStore(skillsFile(options.hostStorageRoot));
  const library = await readSkillsLibrary(skillStore, pluginStore.isDisabled).catch((error: unknown) => {
    if (error instanceof SkillsDamagedError) throw new HostStoppedError(DAMAGED_SKILLS_MESSAGE, { cause: error });
    throw error;
  });
  const effectsStore = effectsSettingsStore(effectsSettingsFile(options.hostStorageRoot));
  const effectsSettings = await effectsStore.read().catch((error: unknown) => {
    if (error instanceof EffectsSettingsDamagedError) throw new HostStoppedError(error.message, { cause: error });
    throw error;
  });
  await mkdir(hostDir, { recursive: true, mode: 0o700 });
  const watches = options.watchPlugin && await options.watchPlugin({
    hostStorageRoot: options.hostStorageRoot,
    changed,
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    ...(options.cloudflareCli ? { cloudflareCli: options.cloudflareCli } : {}),
  });

  const shutdown = new AbortController();
  const forwardShutdown = () => shutdown.abort();
  if (options.shutdownSignal?.aborted) {
    shutdown.abort();
  } else {
    options.shutdownSignal?.addEventListener('abort', forwardShutdown, { once: true });
  }
  const effectsTools = new EffectsTools({ root: path.join(options.hostStorageRoot, 'tools'), changed, fetch: options.effectsToolsFetch });
  const effects = new EffectsService({
    hostStorageRoot: options.hostStorageRoot,
    runner: options.effectsRunner,
    store: effectsStore,
    settings: effectsSettings,
    tools: effectsTools,
    changed,
    ...(hosting?.daemon.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: hosting.daemon.nativeAssetRoot }),
    shutdownSignal: shutdown.signal,
  });

  const widgets = options.widgetServer && lateWidgetRoute();
  const pages = options.pageServer && latePageRoute();
  const outlookTools = options.outlookServer && lateOutlookRoute();
  const pluginCheck = options.pluginCheckServer && latePluginCheckRoute();
  const watchTool = watches && options.watchServer && lateWatchRoute();
  let store: HostStore | undefined;
  let listener: Awaited<ReturnType<typeof listenLoopback>> | undefined;
  let daemon: OpenedDevice | undefined;
  let host: EmbeddedHost | undefined;
  let areDomainsOpening = false;
  let domains: ComposedDomains | undefined;
  let relay: Promise<void> | undefined;
  /** Each part only uses what is closed after it. It goes on after an error and throws the first one. */
  const close = async () => {
    shutdown.abort();
    options.shutdownSignal?.removeEventListener('abort', forwardShutdown);
    const errors: unknown[] = [];
    for (const part of [
      async () => relay,
      async () => remote?.drain(),
      async () => domains?.close(),
      // The domains close these two, also when they do not open.
      async () => { if (!areDomainsOpening) await watches?.close(); },
      async () => { if (!areDomainsOpening) await effects.close(); },
      async () => daemon?.close(),
      async () => listener?.close(),
      async () => host?.close(),
      async () => store?.close(),
    ]) await part().catch((error: unknown) => errors.push(error));
    if (errors.length > 0) throw errors[0];
  };
  try {
    const hostStore = store = openHostStore(hostStoreDb, options.now);
    const listening = listener = await listenLoopback({
      portStore: filePortStore(path.join(hostDir, 'loopback-port'), message => new HostStoppedError(message)),
      createHandler: () => request =>
        widgets?.matches(request) ? widgets.handle(request)
          : pages?.matches(request) ? pages.handle(request)
            : outlookTools?.matches(request) ? outlookTools.handle(request)
              : pluginCheck?.matches(request) ? pluginCheck.handle(request)
                : watchTool?.matches(request) ? watchTool.handle(request)
                  : effects.matchesRoute(request) ? effects.handleRoute(request)
                    : host?.fetch(request) ?? Response.json({ error: 'unavailable' }, { status: 503 }),
    });
    const launcher = launcherOf(hosting, options.hostStorageRoot, options.secretServicePrefix, macosKeychainPath);
    const toolsRoot = catalogToolsRoot(options.hostStorageRoot);
    const touchedFiles = lateTaskFileSink();
    const rawAdapters = options.adapters ?? createRuntimes({
      ...hosting?.adapters,
      ...launcher,
      runtimes: {
        pi: { ...hosting?.adapters.runtimes.pi, runtimeEnvironment: LOGIN_SHELL },
        claude: { runtimeEnvironment: LOGIN_SHELL },
        codex: { runtimeEnvironment: LOGIN_SHELL },
        agy: { runtimeEnvironment: LOGIN_SHELL },
      },
    });
    const adapters = rawAdapters.map(adapter => observeAdapterFiles(withCatalogTools(adapter, toolsRoot), touchedFiles.record));
    // ADR-057 D2: `main` answers with widgets, so render_widget counts as a read there (it only shows the
    // reply in this conversation). Report mutations stay writes.
    const widgetRules = options.widgetServer
      ? Object.keys(WIDGET_TOOL_ROUTES).map(tool => ({
          server: WIDGET_TOOLSET_ID,
          tool,
          access: tool === READ_REPORT_TOOL || tool === RENDER_WIDGET_TOOL ? 'read' as const : 'write' as const,
          decision: 'allow' as const,
        }))
      : [];
    // ADR-0070 D3: read_page is a read (available on main); create_page and update_page are allowed writes in threads.
    const pageRules = options.pageServer
      ? Object.keys(PAGE_TOOL_ROUTES).map(tool => ({
          server: PAGE_TOOLSET_ID,
          tool,
          access: tool === READ_PAGE_TOOL ? 'read' as const : 'write' as const,
          decision: 'allow' as const,
        }))
      : [];
    // ADR-0087: outlook_agenda is a read; outlook_create_draft is an allowed write (drafts never send).
    const outlookRules = options.outlookServer
      ? Object.keys(OUTLOOK_TOOL_ROUTES).map(tool => ({
          server: OUTLOOK_TOOLSET_ID,
          tool,
          access: tool === OUTLOOK_AGENDA_TOOL ? 'read' as const : 'write' as const,
          decision: 'allow' as const,
        }))
      : [];
    const pluginCheckRules = options.pluginCheckServer
      ? [{ server: PLUGIN_CHECK_TOOLSET_ID, tool: CHECK_PLUGIN_FOLDER_TOOL, access: 'read' as const, decision: 'allow' as const }]
      : [];
    const watchRules = watchTool ? [{ server: WATCH_TOOLSET_ID, tool: WATCH_LIST_TOOL, access: 'read' as const, decision: 'allow' as const }] : [];
    // Read for each offer, so the owner's decision about a tool holds for the next turn without a restart.
    const offerMcpToolRules = () => {
      const overrides = toolDecisions.current();
      return Object.freeze([
        ...widgetRules, ...pageRules, ...outlookRules, ...pluginCheckRules, ...watchRules, ...effectsMcpToolRules(overrides),
        ...productToolRules(productToolsets.mcpToolRules, overrides), ...connectedToolRules(mcpToolsets.connectedServers(), overrides), ...(options.mcpToolRules ?? []),
      ]);
    };
    let boundMcpToolAuthorizer: McpToolAuthorizer | undefined;
    const mcpToolAuthorizer = {
      bind(authorizer: McpToolAuthorizer): void {
        if (boundMcpToolAuthorizer !== undefined) throw new Error('MCP tool authorizer is already bound');
        boundMcpToolAuthorizer = authorizer;
      },
    };
    let resourceFolders: Parameters<HostContext['bindResourceFolders']>[0] | undefined;
    const authorizeMcpToolCall: McpToolAuthorizer = async call => boundMcpToolAuthorizer === undefined
      ? { decision: 'deny', code: 'tool_authorization_unavailable', reason: 'Host MCP tool authorizer is not bound yet' }
      : boundMcpToolAuthorizer(call);
    const baseConfig = hostDaemonConfig(options, hosting, listening.serverUrl, {
      mcpToolsets: daemonToolsets(toolsets, pluginStore.isDisabled),
      skills: library.verified,
      hostReservedToolsets: {
        ...productToolsets.configs,
        ...(options.widgetServer ? { [WIDGET_TOOLSET_ID]: widgetToolset(options.widgetServer, listening.serverUrl) } : {}),
        ...(options.pageServer ? { [PAGE_TOOLSET_ID]: pageToolset(options.pageServer, listening.serverUrl) } : {}),
        ...(options.outlookServer ? { [OUTLOOK_TOOLSET_ID]: outlookToolset(options.outlookServer, listening.serverUrl) } : {}),
        ...(options.pluginCheckServer ? { [PLUGIN_CHECK_TOOLSET_ID]: pluginCheckToolset(options.pluginCheckServer, listening.serverUrl) } : {}),
        ...(watchTool && options.watchServer ? { [WATCH_TOOLSET_ID]: watchToolset(options.watchServer, listening.serverUrl) } : {}),
        ...effectsReservedToolsets(options.effectsRunner, listening.serverUrl),
      },
      // The daemon asks for each offer, so the owner's change holds for the next task without a restart.
      runWithoutAsking: () => runWithoutAsking.current() === 'on',
      readerToolsetDefaults: [...EFFECTS_READER_TOOLSET_IDS, ...(options.pluginCheckServer ? [PLUGIN_CHECK_TOOLSET_ID] : [])],
      resolveOfferOptions: offer => {
        if (resourceFolders === undefined) throw new Error('The folders of the Bots are not known yet');
        const resolved = {
          // The main thread and a night write to the home of the Bot, and such a run cannot have folders.
          resourceFolders: offer.homeAccess === 'memory-reader' ? resourceFolders(offer.agentRef.agentId) : [],
          mcpToolRules: offerMcpToolRules(), authorizeMcpToolCall,
          // Claude publishes pages with its own tool and the Host keeps the HTML (ADR-0070 D8).
          ...(pages ? { nativeArtifacts: pages.nativeArtifacts({ taskId: offer.attempt, agentRef: offer.agentRef }) } : {}),
        };
        const cf = options.cloudflareCli?.state;
        if (cf?.status !== 'ready') return resolved;
        const { binDir, skillId, skillDir } = cf.installation;
        return { ...resolved, cloudflareCli: { binDir, skillId, skillDir } };
      },
    });
    const secretStore = platformSecretStore<string>({
      secretServicePrefix: options.secretServicePrefix,
      ...(baseConfig.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: baseConfig.nativeAssetRoot }),
      ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
    });
    const oauth = createRemoteOAuthPort(options.storeDir, keyStoreSecrets(secretStore));
    const toolConnections = new ToolConnections({
      productId: options.productId, oauth, connectHttp: connectHttpViaStore, shutdown: shutdown.signal,
      remote: remoteSecrets(secretStore),
      local: localTool(options.secretServicePrefix, baseConfig.sdkHelperHost, baseConfig.nativeAssetRoot),
    }, toolsets);
    const daemonConfig: DeviceEngineOptions = { ...baseConfig, resolveMcpConnection: toolConnections.resolve };
    try {
      daemon = await openDevice({
        rootPath: options.storeDir,
        settings: { productId: options.productId, deviceName: options.productName, serverUrl: listening.serverUrl },
        runtimes: adapters.map(runtime => ({ runtime })),
        providerSecrets: platformSecretStore<ModelProviderSecretName>({
          secretServicePrefix: options.secretServicePrefix,
          ...(baseConfig.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: baseConfig.nativeAssetRoot }),
          ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
        }),
        engine: daemonConfig,
        ...(options.deviceCredentials === undefined ? {} : {
          credentials: options.deviceCredentials,
          engineOverrides: { deviceCredentials: options.deviceCredentials },
        }),
      });
    } catch (error) {
      const toolsetsInvalid = error instanceof BadToolset
        || (error instanceof Error && error.name === 'McpToolsetValidationError')
        || (error instanceof DaemonConfigInvalidError
          && error.issues.every(({ path }) => path === 'mcpToolsets' || path.startsWith('mcpToolsets.')));
      if (toolsetsInvalid) {
        const damaged = new McpToolsetsDamagedError(toolsetStore.file, error instanceof Error ? error.message : String(error), error);
        throw new HostStoppedError(damaged.message, { cause: damaged });
      }
      if (error instanceof DaemonConfigInvalidError
        && error.issues.every(({ path }) => path === 'skills' || path.startsWith('skills.'))) {
        const damaged = new SkillsDamagedError(skillStore.file, error.message, error);
        throw new HostStoppedError(DAMAGED_SKILLS_MESSAGE, { cause: damaged });
      }
      throw error;
    }
    const started = daemon;
    const permissionsController = createPermissionsController({
      permissions: permissionsStore(permissions), toolDecisions, productToolsets,
      connectedServers: () => mcpToolsets.connectedServers(), hostStorageRoot: options.hostStorageRoot, changed,
    });
    const mcpToolsets = new McpToolsetsController(started, toolsetStore, toolsets, changed, pluginStore,
      [
        ...(options.widgetServer ? [WIDGET_TOOLSET_ID] : []),
        ...(options.pageServer ? [PAGE_TOOLSET_ID] : []),
        ...(options.outlookServer ? [OUTLOOK_TOOLSET_ID] : []),
        ...(options.pluginCheckServer ? [PLUGIN_CHECK_TOOLSET_ID] : []),
        ...(watchTool ? [WATCH_TOOLSET_ID] : []),
        ...EFFECTS_READER_TOOLSET_IDS,
        ...productToolsets.requiredIds,
      ],
      productToolsets.rows.filter(row => row.attachment === 'selectable'), productToolsets.names, productToolsets.defaults,
      toolConnections, permissionsController);
    const skills = new SkillsController(started, skillStore, library, changed, pluginStore.isDisabled);
    const plugins = new PluginsService({
      store: pluginStore,
      copyRoot: pluginsCopyRoot(options.hostStorageRoot),
      mcpToolsets,
      skills,
      toolConnections,
      permissions: permissionsController,
      changed,
    });
    const runtime = daemonRuntimeAccess(started, adapters, shutdown.signal);
    const { google: googleConfig, microsoft: microsoftConfig } = options;
    const productHash = createHash('sha256').update(options.productId).digest('hex');
    const secrets = platformSecretStore<string>({
      secretServicePrefix: options.secretServicePrefix,
      nativeAssetRoot: hosting?.daemon.nativeAssetRoot,
      ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
    });
    const connectorsOf = (store: HostStore) => {
      if (!googleConfig && !microsoftConfig) return {};
      const renderPdf = (html: string) => renderDrivePdf(effectsTools, html);
      const common = { secrets, store, shutdownSignal: shutdown.signal, changed };
      const google = googleConfig && new GoogleConnection({
        ...common, oauth: new GoogleOAuth(googleConfig),
        credentialName: `google-oauth-${productHash}`, externalOrigins: googleConfig.externalOrigins,
        onAuthEvent: auth => options.onEvent?.({ event: 'google.auth', auth }),
      });
      const drive = google && googleConfig && new DriveArtifacts({
        google, store, productName: options.productName, externalOrigins: googleConfig.externalOrigins, renderPdf,
      });
      const microsoft = microsoftConfig && new MicrosoftConnection({
        ...common, oauth: new MicrosoftOAuth(microsoftConfig),
        credentialName: `microsoft-oauth-${productHash}`, externalOrigins: microsoftConfig.externalOrigins,
        onAuthEvent: auth => options.onEvent?.({ event: 'microsoft.auth', auth }),
      });
      const onedrive = microsoft && microsoftConfig && new OneDriveArtifacts({
        microsoft, store, externalOrigins: microsoftConfig.externalOrigins, renderPdf, shutdownSignal: shutdown.signal,
      });
      const outlook = microsoft && new Outlook(microsoft);
      return { google, drive, microsoft, onedrive, outlook };
    };
    let startMobileRemote: ((bridge: RemoteBridgeHost) => Promise<void>) | undefined;
    let remoteOnboardingService: RemoteOnboardingService | undefined;
    let headlessRoutineHost: HeadlessRoutineHostHandle | undefined;
    let composedHost: ComposedHost | undefined;
    areDomainsOpening = true;
    domains = await composeDomains({
      store: hostStore, deviceLimit: DEVICE_LIMIT,
      openHost: async ({ rows, ear, observer }) => host = await openEmbeddedHost({
        productId: options.productId,
        path: hostDb,
        keepMs: KEEP_MS,
        store: own => rows.over(guardPhoneCommits(own)),
        follower: ear,
        observer,
        // The answer of a turn is in the result of its run. A message beside it only lets the owner follow the text.
        agentMessage: { consume: async () => ({ outcome: 'accepted' }) },
        hostMcpTaskContext: { enabled: true },
        onError: error => console.error('Work of the Host in the background failed, it is tried again:', error),
      }),
      connectDevice: async opened => {
        await started.pairEmbedded({
          pairing: { createPairingCode: () => opened.createPairingCode() },
          machines: { list: () => opened.app.listMachines(opened.tenant) },
        });
        await started.start();
        await started.whenOpen({ signal: shutdown.signal });
      },
      daemon: started, daemonConfig, adapters, runtime, bindResourceFolders: folders => { resourceFolders = folders; },
      touchedFiles: { bind: touchedFiles.bind },
      shutdownSignal: shutdown.signal, storeDir: options.storeDir, hostStorageRoot: options.hostStorageRoot,
      ...(options.reportsDir === undefined ? {} : { reportsDir: options.reportsDir }),
      secrets,
      bindMobileRemoteStarter: starter => { startMobileRemote = starter; },
      remoteOnboarding: () => remoteOnboardingService,
      bindRemoteOnboarding: service => { remoteOnboardingService = service; },
      loopbackPort: () => Number(new URL(listening.serverUrl).port),
      connect: options.connect, usage: options.usage, productToolsets,
      productToolsetSpecs: options.productToolsets ?? [],
      ...(options.mcpToolRules === undefined ? {} : { extraMcpToolRules: options.mcpToolRules }),
      ...(options.resolveReadOperationEvidence === undefined ? {} : { resolveReadOperationEvidence: options.resolveReadOperationEvidence }),
      mcpToolAuthorizer,
      bindHeadlessRoutineHost: handle => { headlessRoutineHost = handle; },
      permissionsController, runWithoutAsking, toolDecisions, sdkHelperHost: options.sdkHosting?.helperHost,
      ...(widgets ? { widgets } : {}),
      snapshotSources: options.snapshotSources ?? [],
      ...(pages ? { pages } : {}),
      ...(outlookTools ? { outlookTools } : {}),
      ...(pluginCheck ? { pluginCheck } : {}),
      ...(watchTool ? { watchTool } : {}),
      reportExtensions: options.reportExtensions ?? defaultReportExtensions,
      ...(options.readOperations === undefined ? {} : { readOperations: options.readOperations }),
      ...(options.reportDeclarations === undefined ? {} : { reportDeclarations: options.reportDeclarations }),
      ...(options.confirmableActions === undefined ? {} : { confirmableActions: options.confirmableActions }),
      ...(options.confirmableExtensions === undefined ? {} : { confirmableExtensions: options.confirmableExtensions }),
      ...(options.productMethods === undefined ? {} : { productMethods: options.productMethods }),
      ...(options.now === undefined ? {} : { now: options.now }),
      mcpToolsets, skills, plugins, toolConnections,
      effects,
      ...(watches ? { watches } : {}),
      changed,
      onEvent: options.onEvent,
      onDraft: draft => remote?.emit({ kind: 'draft', ...draft }),
    }, {
      oauth,
      serverUrl: NOTION_MCP_URL,
      productName: options.productName,
      ...(options.readNotionPageArtifact === undefined ? {} : { readPage: options.readNotionPageArtifact }),
      openUrl: openNotionUrl,
      onAuth: auth => options.onEvent?.({ event: 'notion.auth', auth }),
    }, {
      secrets,
      credentialName: `wechat-ilink-${productHash}`,
      onAuth: auth => options.onEvent?.({ event: 'wechat.auth', auth }),
    }, {
      secrets,
      credentialName: `dingtalk-robot-${productHash}`,
      ...(options.dingtalkRobot === undefined ? {} : { registrationSource: options.dingtalkRobot.source }),
      onAuth: auth => options.onEvent?.({ event: 'dingtalkRobot.auth', auth }),
    }, {
      secrets,
      credentialName: `wecom-robot-${productHash}`,
      ...(options.wecomRobot?.source === undefined ? {} : { qrSource: options.wecomRobot.source }),
      onAuth: auth => options.onEvent?.({ event: 'wecomRobot.auth', auth }),
    }, connectorsOf(hostStore));
    const status = () => runningHostState(started);
    const bridge = createRemoteBridge({ ...guardRemoteHandlers(domains.handlers), status }, status, shutdown.signal);
    remote = bridge;
    await startMobileRemote?.(bridge.host);
    let previous = status();
    const unobserve = started.subscribe(() => {
      const state = status();
      if (JSON.stringify(state) === JSON.stringify(previous)) return;
      previous = state;
      bridge.emit({ kind: 'state', state });
    });
    if (shutdown.signal.aborted) unobserve();
    else shutdown.signal.addEventListener('abort', unobserve, { once: true });
    const account = options.connect?.productAccount;
    const attach = account?.attachRemoteBridge;
    if (account && attach && !shutdown.signal.aborted) {
      const detach = new AbortController();
      const adapterSignal = AbortSignal.any([shutdown.signal, detach.signal]);
      const adapterHost = scopeRemoteBridgeHost(bridge.host, adapterSignal, {
        isAllowed: () => account.status().state === 'connected',
        deniedMessage: 'Product account connection is disconnected or requires re-authentication.',
      });
      relay = (async () => {
        try {
          await attach.call(account, adapterHost, adapterSignal);
        } catch (error) {
          if (!adapterSignal.aborted) console.error('Remote bridge attachment failed', error);
          detach.abort();
        }
      })();
    }
    const hostClose = async () => {
      if (composedHost !== undefined) unregisterHeadlessRoutineHost(composedHost);
      await close();
    };
    composedHost = { daemon: started, domains, remoteBridge: bridge.host, toolsets: mcpToolsets, close: hostClose };
    if (headlessRoutineHost !== undefined) registerHeadlessRoutineHost(composedHost, headlessRoutineHost);
    return composedHost;
  } catch (error) {
    await close();
    if (error instanceof HaltError) throw new HostStoppedError(`Daemon halted at start: ${error.reason}`, { cause: error });
    if (error instanceof EmbeddedPairingError) throw new HostEnrollmentRefusedError(error);
    if (error instanceof IdentityError) {
      if (error.code === 'entry') throw new HostEnrollmentRefusedError({ reason: 're_pair_required', cause: error });
      if (error.code === 'installed_elsewhere') throw new HostEnrollmentRefusedError({ reason: 'store_not_bound', cause: error });
    }
    throw error;
  }
}
