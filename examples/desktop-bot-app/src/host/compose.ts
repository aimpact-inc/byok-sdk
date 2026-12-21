import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  connectMcpHttp, createDaemonWithAdapters, DaemonConfigInvalidError, DaemonHaltError, EmbeddedPairingError, McpRemoteOAuth, McpToolsetValidationError,
  resolveSdkHosting, SdkHostingAssetsMissingError, validateHostCompositionExtensions,
  type Daemon, type DaemonConfig, type DeviceCredentialBackend, type HostCompositionExtensions as SdkHostCompositionExtensions,
  type HostMcpToolAuthorizer, type HostReadOperationDeclaration, type McpToolsetConnectionResolver, type RuntimeAdapter,
  type RuntimeEnvironmentPolicy, type SdkHosting, type SdkHostingOptions,
} from '@byok-sdk/client';
import clientPackage from '@byok-sdk/client/package.json' with { type: 'json' };
import { createRuntimeAdapters, delegateAdmissionDetection } from '@byok-sdk/client/adapters';
import type { PluginGenUiValidator } from '@byok-sdk/client/plugin-profile';
import { createBotPersonaProjection } from '@byok-sdk/bot-collaboration';
import {
  daemonRuntimeAccess, filePortStore, lateServerConsumers, personalHostLedgerTenant,
} from '@byok-sdk/bot-collaboration/personal-host';
import { createByokServer, listenLoopback } from '@byok-sdk/server';
import nshPin from '../../scripts/nsh-pin.json' with { type: 'json' };
import type { HostBridgeEvent, HostState } from '../bridge/protocol.ts';
import { AGENT_EGRESS_POLICY } from './conversation/catalog.ts';
import { openNotionUrl } from './notion/browser.ts';
import { NOTION_MCP_URL, type ReadNotionPageArtifact } from './notion/service.ts';
import type { UsageOptions } from './usage/types.ts';
import { permissionsFile, PermissionsDamagedError, permissionsStore, readPermissions } from './permissions/domain.ts';
import { pluginGenUiValidator } from './creator/genui.ts';
import { PluginMetrics, pluginMetricsFile } from './plugins/metrics.ts';
import { desktopPluginPolicy } from './plugins/policy.ts';
import { PluginService } from './plugins/service.ts';
import { PluginUiSlots } from './plugins/slots.ts';
import { installedPluginsFile, installedPluginsStore } from './plugins/store.ts';
import { productToolsetPolicy } from './permissions/product-toolsets.ts';
import { productToolRules, toolDecisionStore } from './permissions/tool-rules.ts';
import type { ConnectOptions } from './connect/domain.ts';
import { guardRemoteHandlers } from './connect/mobile-remote.ts';
import type { RemoteOnboardingService } from './connect/remote-onboarding.ts';
import { createRemoteBridge, scopeRemoteBridgeHost, type RemoteBridgeHost } from './connect/remote-bridge.ts';
import { composeDomains, type ComposedDomains } from './domains.ts';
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
import { validateConfirmableExtensions, type ConfirmableExtension } from './k8/conversation.ts';
import { validateProductMethods, type ProductMethodsExtension } from './product/types.ts';
import { keysDbPath, piByokLauncher } from './keys/launcher.ts';
import { precheckHostStores } from './precheck.ts';
import { registerHeadlessRoutineHost, unregisterHeadlessRoutineHost, type HeadlessRoutineHostHandle } from './routines/headless-registry.ts';
import type { ReadOperationRuntimeEvidence } from './routines/types.ts';
import { defaultReportExtensions } from './reports/defaults.ts';
import type { ReportExtensionsFactory } from './reports/extensions.ts';
import { McpToolsetsController, reservedToolsetConflict } from './settings/domain.ts';
import { externalEffectRefusal } from './settings/mcp-identify.ts';
import { daemonToolsets, McpToolsetsDamagedError, mcpToolsetsFile, mcpToolsetsStore } from './settings/mcp-store.ts';
import { DAMAGED_SKILLS_MESSAGE, readSkillsLibrary, SkillsController } from './settings/skills-controller.ts';
import { SkillsDamagedError, skillsFile, skillsStore } from './settings/skills-store.ts';
import type { WatchTemplate } from '@byok-sdk/watch-worker/custody';
import { cfCommandOf, requireCloudflareCli, type CloudflareCliProvisioning } from '../watch/cf-cli.ts';
import { WATCH_CATALOG } from '../watch/sources.ts';
import { WatchBindingDamagedError, watchBindingFile, watchBindingStore } from './watch/binding.ts';
import { custodyProcess, type CustodyCommand } from './watch/custody-process.ts';
import { WatchService } from './watch/service.ts';
import {
  OUTLOOK_AGENDA_TOOL, OUTLOOK_TOOL_ROUTES, OUTLOOK_TOOLSET_AUDIENCE, OUTLOOK_TOOLSET_ID, outlookToolset, type OutlookServerCommand,
} from './outlook/protocol.ts';
import { lateOutlookRoute } from './outlook/service.ts';
import {
  PAGE_TOOL_ROUTES, PAGE_TOOLSET_AUDIENCE, PAGE_TOOLSET_ID, pageToolset, READ_PAGE_TOOL, type PageServerCommand,
} from './pages/protocol.ts';
import { latePageRoute } from './pages/service.ts';
import { CREATOR_ROLES, CREATOR_TOOLSET_ID, creatorToolset, type CreatorServerCommand } from './creator/protocol.ts';
import { lateCreatorRoute } from './creator/service.ts';
import {
  READ_REPORT_TOOL, RENDER_WIDGET_TOOL, WIDGET_TOOL_ROUTES, WIDGET_TOOLSET_AUDIENCE, WIDGET_TOOLSET_ID, widgetToolset, type WidgetServerCommand,
} from './widgets/protocol.ts';
import { lateWidgetRoute } from './widgets/service.ts';
import { localTool, remoteSecrets, ToolConnections } from './tools/connections.ts';
import { catalogRuntimePath, catalogToolsRoot } from './tools/dependency-plan.ts';
import { lateTaskFileSink, observeAdapterFiles } from './groups/touched-files.ts';
import { observeAdapterEvents } from './adapter-events.ts';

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
   * How to start this Host's executable for the Creator MCP roles (#3408); each role appends its own command. Omitted,
   * the Host has no Creator toolset and its routes do not exist.
   */
  readonly creatorServer?: CreatorServerCommand;
  /**
   * How to start the Outlook MCP server (ADR-0087). Omitted, the Host has no Outlook toolset and its routes do not exist.
   */
  readonly outlookServer?: OutlookServerCommand;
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
   * The watch Worker template this Host ships (ADR-059 D5) and how to start the `byok-cloudflare-custody` role (ADR-058
   * D5). Omitted, K8 gets no watch section or branch, and Settings › Connectors omits Cloudflare.
   */
  readonly watches?: { readonly template: WatchTemplate; readonly custody: CustodyCommand };
  readonly google?: { readonly clients: GoogleOAuthClients; readonly externalOrigins: readonly string[] };
  readonly microsoft?: { readonly clientId: string; readonly externalOrigins: readonly string[] };
  /** Brand-owned DingTalk enterprise robot device registration source (`#3223`). Omitted hides DingTalk robot push. */
  readonly dingtalkRobot?: { readonly source: string };
  /** Optional WeCom intelligent robot QR source override (`#3223`; defaults to `@wecom/cli` `wecom_cli_external`). */
  readonly wecomRobot?: { readonly source?: string };
  /** Readiness of the Host-installed Cloudflare CLI and its usage skill (ADR-058 D1, D5). */
  readonly cloudflareCli?: CloudflareCliProvisioning;
  /**
   * The report extension points (ADR-056 D12): block registry, storage outlet, optional custom gen-ui catalogs/number
   * comparator, and optional Markdown block renderer. Omitted, the public app's defaults (`reports/defaults.ts`).
   */
  readonly reportExtensions?: ReportExtensionsFactory;
  /** Optional product-supplied K8 `confirmable_action` branches, guidance, draft choices, and card connectors. */
  readonly confirmableExtensions?: readonly ConfirmableExtension[];
  /** Optional fork methods `product.call` serves to the fork's own sidebar pages (#3290, ADR-0091 D2). */
  readonly productMethods?: readonly ProductMethodsExtension[];
  /**
   * Optional runtime adapters injected directly instead of calling `createRuntimeAdapters` (e.g. headless tests in
   * standalone ESM forks without `vi.spyOn`). Still wrapped with catalog tools and task file observation.
   */
  readonly adapters?: readonly RuntimeAdapter[];
  /** Optional clock injected into K8 and conversation domain checks for deterministic headless tests. */
  readonly now?: () => number;
  /** Enrollment custody; omitted, the daemon uses this product's OS credential store. */
  readonly deviceCredentials?: DeviceCredentialBackend;
  /** Resolves a Bot-owned ADR-0070 HTML artifact from the Host's Page store. */
  readonly readNotionPageArtifact?: ReadNotionPageArtifact;
  /** CI-only macOS keychain override (defaults to `BYOK_CI_MACOS_KEYCHAIN_PATH` when `CI=true` on macOS). */
  readonly macosKeychainPath?: string;
  /** Absolute folder of the plugins this app ships, one folder each (#3411). Unset, the app ships none. */
  readonly bundledPlugins?: string;
  /** Called when a bridge domain's views changed (`HostContext.changed`). */
  readonly onChanged: () => void;
  /** Called when a domain emits a structured Host bridge push event (e.g. `watch.auth`). */
  readonly onEvent?: (event: HostBridgeEvent) => void;
  /** Aborted when Host shutdown begins, before in-flight bridge RPCs settle. */
  readonly shutdownSignal?: AbortSignal;
}

/** The running server, daemon and bridge domains of one Host process. */
export interface ComposedHost {
  readonly daemon: Daemon;
  readonly domains: ComposedDomains;
  readonly remoteBridge: RemoteBridgeHost;
  /**
   * In-process writes to the user toolset registry, for the Host owner's own code. No bridge writes a command toolset:
   * people add tools by address in Settings, or import them from their own Claude or Codex.
   */
  readonly toolsets: Pick<McpToolsetsController, 'saveToolset'>;
  /** Closes the domains, then stops the daemon, the loopback listener and the server. */
  close(): Promise<void>;
}

export function runningHostState(daemon: Daemon): HostState {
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

  constructor(error: EmbeddedPairingError) {
    super(`Pairing with the embedded server refused: ${error.reason}`, { cause: error });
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
/** The one plugin Profile of this Personal Host desktop; plugin connection IDs are derived under it. */
const DESKTOP_PLUGIN_PROFILE = 'personal-desktop';

function withCatalogTools(adapter: RuntimeAdapter, toolsRoot: string): RuntimeAdapter {
  const runtime: RuntimeAdapter = {
    descriptor: adapter.descriptor,
    detect: adapter.detect.bind(adapter),
    prepare: adapter.prepare.bind(adapter),
    ...(adapter.listModels === undefined ? {} : { listModels: adapter.listModels.bind(adapter) }),
    ...(adapter.accountUsage === undefined ? {} : { accountUsage: adapter.accountUsage.bind(adapter) }),
    ...(adapter.projectMcpEnvironment === undefined ? {} : { projectMcpEnvironment: adapter.projectMcpEnvironment.bind(adapter) }),
    async runtimeEnvironment() {
      const environment = await adapter.runtimeEnvironment();
      return { ...environment, env: await catalogRuntimePath(toolsRoot, environment.env) };
    },
  };
  delegateAdmissionDetection(runtime, adapter);
  return runtime;
}

/** The Host's watches over the binding record it keeps. A damaged record does not stop the Host: Settings › Connectors shows it and a disconnect clears it. */
async function watchService(
  watches: NonNullable<HostCompositionOptions['watches']>,
  hostStorageRoot: string,
  changed: () => void,
  options: Pick<HostCompositionOptions, 'cloudflareCli' | 'onEvent'>,
): Promise<WatchService> {
  const store = watchBindingStore(watchBindingFile(hostStorageRoot));
  let binding = null;
  let damaged: WatchBindingDamagedError | undefined;
  try {
    binding = await store.read();
  } catch (error) {
    if (!(error instanceof WatchBindingDamagedError)) throw error;
    damaged = error;
  }
  return WatchService.create({
    store, binding, template: watches.template, catalog: WATCH_CATALOG,
    custody: custodyProcess(watches.custody),
    cf: () => cfCommandOf(requireCloudflareCli(options.cloudflareCli).binDir),
    ...(options.cloudflareCli ? { cfProvisioned: options.cloudflareCli.settled } : {}),
    onAuthEvent: auth => options.onEvent?.({ event: 'watch.auth', auth }),
    changed,
    ...(damaged ? { damaged: damaged.message } : {}),
  });
}

type OfferOptionsResolver = NonNullable<DaemonConfig['resolveOfferOptions']>;
type OfferMcpToolRules = NonNullable<NonNullable<ReturnType<OfferOptionsResolver>>['mcpToolRules']>;

/**
 * Single `DaemonConfig.resolveOfferOptions` hook merging K8's reader resource folders with the Host's
 * widget and effects `mcpToolRules` (ADR-057 D2, ADR-058 D1).
 */
export function lateOfferOptions(
  mcpToolRules: () => OfferMcpToolRules,
  authorizeMcpToolCall?: (offer: Parameters<OfferOptionsResolver>[0]) => HostMcpToolAuthorizer | undefined,
): {
  readonly resolve: OfferOptionsResolver;
  bind(resolver: OfferOptionsResolver): void;
} {
  let k8Resolver: OfferOptionsResolver | undefined;
  return {
    resolve: offer => {
      if (k8Resolver === undefined) throw new Error('Offer options resolver is not bound yet');
      const k8 = k8Resolver(offer);
      // Read per offer so the owner's per-tool decisions apply to the next Turn without a restart.
      const rules = mcpToolRules();
      const hostAuthorizer = authorizeMcpToolCall?.(offer);
      const k8Authorizer = k8?.authorizeMcpToolCall;
      const combinedAuthorizer: HostMcpToolAuthorizer | undefined =
        hostAuthorizer === undefined ? k8Authorizer
        : k8Authorizer === undefined ? hostAuthorizer
        : async call => {
            const hostVerdict = await hostAuthorizer(call);
            if (hostVerdict !== undefined && (typeof hostVerdict !== 'object' || hostVerdict === null || hostVerdict.decision !== 'allow')) {
              return hostVerdict;
            }
            return await k8Authorizer(call);
          };
      return {
        ...(k8 ?? {}),
        mcpToolRules: rules,
        ...(combinedAuthorizer === undefined ? {} : { authorizeMcpToolCall: combinedAuthorizer }),
      };
    },
    bind: resolver => {
      if (k8Resolver !== undefined) throw new Error('Offer options resolver is already bound');
      k8Resolver = resolver;
    },
  };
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

/** The DaemonConfig the Host runs its daemon with; `serverUrl` is the embedded server's loopback URL. */
function hostDaemonConfig(
  options: Pick<HostCompositionOptions, 'productId' | 'productName' | 'secretServicePrefix' | 'storeDir' | 'hostStorageRoot' | 'releaseVersion' | 'macosKeychainPath' | 'deviceCredentials'>,
  hosting: SdkHosting | undefined, serverUrl: string,
  registries?: Pick<DaemonConfig, 'mcpToolsets' | 'hostReservedToolsets' | 'readerToolsetDefaults' | 'resolveOfferOptions' | 'skills'>): DaemonConfig {
  const macosKeychainPath = options.macosKeychainPath ?? ciMacosKeychainPath();
  // DaemonConfig.deviceCredentials conflicts with an injected credential backend (`create-daemon/config.ts`).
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
    // K8 projects each Bot's persona into its Agent home (`AGENTS.md`, plus `CLAUDE.md` for Claude Code); without it no Bot becomes ready.
    agentHome: {
      hostStorageRoot: options.hostStorageRoot,
      projection: createBotPersonaProjection({
        renderAdditionalFiles: ({ projection }) => [{ name: 'CLAUDE.md', body: projection.persona }],
      }),
    },
    agentEgress: { policy: AGENT_EGRESS_POLICY },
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
          ...CREATOR_ROLES.map(role => ({ id: `desktop-${role.server}`, match: { mcpServer: role.server } })),
          { id: 'pi-todo', match: { toolName: 'todo' } },
        ],
      },
    },
    deviceAssertion: {
      audiences: [WIDGET_TOOLSET_AUDIENCE, PAGE_TOOLSET_AUDIENCE, OUTLOOK_TOOLSET_AUDIENCE, EFFECTS_TOOLSET_AUDIENCE, ...CREATOR_ROLES.map(role => role.audience)],
    },
    localAgentRelease: { version: options.releaseVersion },
    ...hosting?.daemon,
    ...deviceCredentials,
    ...launcherOf(hosting, options.hostStorageRoot, options.secretServicePrefix, macosKeychainPath),
    ...registries,
  };
}

/**
 * The same DaemonConfig for a Host that stopped before its daemon ran, for the SDK
 * support bundle: the server URL is the loopback address of the port the Host keeps
 * beside its stores, where `listenLoopback` serves it. A Host that never claimed a
 * port has no device to diagnose.
 */
export async function stoppedDaemonConfig(options: Omit<HostCompositionOptions, 'onChanged'>): Promise<DaemonConfig> {
  const file = path.join(options.hostStorageRoot, 'host', 'loopback-port');
  const port = await filePortStore(file, message => new HostStoppedError(message)).read();
  if (port === null) throw new Error(`No loopback port at ${file}: this Host never ran, so there is no device to diagnose`);
  return hostDaemonConfig(options, hostingOf(options.sdkHosting), `http://127.0.0.1:${port}`);
}

/**
 * Resolves the SDK assets, prechecks the stores, then composes the embedded server on loopback and the daemon paired
 * to it (#1499 s1.4). Pairing is the daemon's own reconciliation with this server (`pairEmbedded`): a fresh store pairs
 * against an empty server, a paired store whose device the server lists goes on, and every other state stops the Host.
 */
export async function composeHost(options: HostCompositionOptions): Promise<ComposedHost> {
  let remote: ReturnType<typeof createRemoteBridge> | undefined;
  const changed = () => {
    options.onChanged();
    remote?.changed();
  };
  // Fail closed before opening stores or listeners if any SDK extension declarations or custom confirmable actions are invalid.
  validateHostCompositionExtensions(options);
  validateConfirmableExtensions(options.confirmableExtensions);
  validateProductMethods(options.productMethods);
  const hosting = hostingOf(options.sdkHosting);
  const macosKeychainPath = options.macosKeychainPath ?? ciMacosKeychainPath();
  const hostDir = path.join(options.hostStorageRoot, 'host');
  const serverDb = path.join(hostDir, 'server.sqlite');
  const hostStoreDb = path.join(hostDir, 'store.sqlite');
  const k8LedgerDb = path.join(hostDir, 'k8.sqlite');
  await precheckHostStores({
    storeDir: options.storeDir,
    serverDb,
    keysDb: keysDbPath(options.hostStorageRoot),
    hostStoreDb,
    k8LedgerDb,
    k8LedgerTenant: personalHostLedgerTenant(options.productId),
  });
  const toolsetStore = mcpToolsetsStore(mcpToolsetsFile(options.hostStorageRoot));
  const toolsets = await toolsetStore.read().catch((error: unknown) => {
    if (error instanceof McpToolsetsDamagedError) throw new HostStoppedError(error.message, { cause: error });
    throw error;
  });
  // Product toolsets may not take the id or server name of the Host's own widget, pages, outlook, Creator and external-operations toolsets.
  const productToolsets = productToolsetPolicy(options.productToolsets ?? [], [
    WIDGET_TOOLSET_ID, PAGE_TOOLSET_ID, OUTLOOK_TOOLSET_ID, CREATOR_TOOLSET_ID, ...CREATOR_ROLES.map(role => role.server), ...EFFECTS_READER_TOOLSET_IDS,
  ]);
  const conflict = reservedToolsetConflict(toolsets, productToolsets.names);
  if (conflict !== undefined) {
    throw new HostStoppedError(`MCP toolset ${JSON.stringify(conflict)} in ${toolsetStore.file} uses an id or a server name that this app reserves`);
  }
  const permissions = await readPermissions(permissionsFile(options.hostStorageRoot)).catch((error: unknown) => {
    if (error instanceof PermissionsDamagedError) throw new HostStoppedError(error.message, { cause: error });
    throw error;
  });
  const toolDecisions = toolDecisionStore(permissions.tools ?? {});
  // The Host starts only with a registry it would admit today (ADR-058 D6): one rule for a saved file and a new save.
  const externalEffect = await externalEffectRefusal(toolsets.toolsets);
  if (externalEffect) {
    throw new HostStoppedError(`${externalEffect.message} Remove the toolset from ${toolsetStore.file} to start the Host.`, { cause: externalEffect });
  }
  const skillStore = skillsStore(skillsFile(options.hostStorageRoot));
  const library = await readSkillsLibrary(skillStore).catch((error: unknown) => {
    if (error instanceof SkillsDamagedError) throw new HostStoppedError(DAMAGED_SKILLS_MESSAGE, { cause: error });
    throw error;
  });
  const effectsStore = effectsSettingsStore(effectsSettingsFile(options.hostStorageRoot));
  const effectsSettings = await effectsStore.read().catch((error: unknown) => {
    if (error instanceof EffectsSettingsDamagedError) throw new HostStoppedError(error.message, { cause: error });
    throw error;
  });
  await mkdir(hostDir, { recursive: true, mode: 0o700 });
  const watches = options.watches && await watchService(options.watches, options.hostStorageRoot, changed, options);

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
  const creator = options.creatorServer && lateCreatorRoute();
  const outlookTools = options.outlookServer && lateOutlookRoute();
  const late = lateServerConsumers();
  const server = createByokServer({
    productId: options.productId, storage: { kind: 'sqlite', path: serverDb },
    wake: late.wake, agentMessage: late.agentMessage,
    hostMcpTaskContext: { enabled: true },
  });
  const listener = await listenLoopback({
    portStore: filePortStore(path.join(hostDir, 'loopback-port'), message => new HostStoppedError(message)),
    createHandler: () => request =>
      widgets?.matches(request) ? widgets.handle(request)
        : pages?.matches(request) ? pages.handle(request)
          : creator?.matches(request) ? creator.handle(request)
            : outlookTools?.matches(request) ? outlookTools.handle(request)
              : effects.matchesRoute(request) ? effects.handleRoute(request)
                : server.hono.fetch(request),
  }).catch(async (error: unknown) => {
    await server.close();
    throw error;
  });
  let daemon: Daemon | undefined;
  let domains: ComposedDomains | undefined;
  let plugins: PluginService | undefined;
  let relay: Promise<void> | undefined;
  const close = async () => {
    shutdown.abort();
    options.shutdownSignal?.removeEventListener('abort', forwardShutdown);
    late.refuse(new Error('The Host closed before the conversation opened'));
    try {
      await relay;
      await remote?.drain();
      if (domains) await domains.close();
      else await effects.close();
      await plugins?.close();
    } finally {
      await stopDaemon();
    }
  };
  const stopDaemon = async () => {
    try {
      await daemon?.stop();
    } finally {
      await listener.close();
      await server.close();
    }
  };
  try {
    const launcher = launcherOf(hosting, options.hostStorageRoot, options.secretServicePrefix, macosKeychainPath);
    const toolsRoot = catalogToolsRoot(options.hostStorageRoot);
    const touchedFiles = lateTaskFileSink();
    // #3406: the Host's plugin GenUI checks come from the gen-ui runtime it renders with, which the report extensions
    // give once the Host store opens; they are built then, before the plugins start, and nothing reads them earlier.
    let builtPluginGenUi: PluginGenUiValidator | undefined;
    const pluginGenUi = (): PluginGenUiValidator => {
      if (builtPluginGenUi === undefined) throw new Error('The plugin GenUI checks are read before the plugins start');
      return builtPluginGenUi;
    };
    const pluginSlots = new PluginUiSlots({
      checkLeafProps: (catalogId, component, props) => pluginGenUi().checkLeafProps(catalogId, component, props),
    });
    const rawAdapters = options.adapters ?? createRuntimeAdapters({
      ...hosting?.adapters,
      ...launcher,
      runtimes: {
        pi: { ...hosting?.adapters.runtimes.pi, runtimeEnvironment: LOGIN_SHELL },
        claude: { runtimeEnvironment: LOGIN_SHELL },
        codex: { runtimeEnvironment: LOGIN_SHELL },
        agy: { runtimeEnvironment: LOGIN_SHELL },
      },
    });
    const adapters = rawAdapters.map(adapter => observeAdapterEvents(
      observeAdapterFiles(withCatalogTools(adapter, toolsRoot), touchedFiles.record),
      (taskId, event) => pluginSlots.observe(taskId, event),
    ));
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
    // #3408, #3409: the Creator's tools read Host definitions or change only the calling conversation's drafts.
    const creatorRules = options.creatorServer
      ? CREATOR_ROLES.flatMap(role => role.tools.map(tool => ({ server: role.server, tool: tool.name, access: tool.access, decision: 'allow' as const })))
      : [];
    const offerMcpToolRules = () => {
      const overrides = toolDecisions.current();
      return Object.freeze([
        ...widgetRules, ...pageRules, ...outlookRules, ...creatorRules, ...effectsMcpToolRules(overrides),
        ...productToolRules(productToolsets.mcpToolRules, overrides), ...(options.mcpToolRules ?? []),
        // #3411: the published plugin generation's rules; none allows without asking.
        ...(plugins?.toolsets.mcpToolRules() ?? []),
      ]);
    };
    let boundMcpToolAuthorizer: HostMcpToolAuthorizer | undefined;
    const mcpToolAuthorizer = {
      bind(authorizer: HostMcpToolAuthorizer): void {
        if (boundMcpToolAuthorizer !== undefined) throw new Error('MCP tool authorizer is already bound');
        boundMcpToolAuthorizer = authorizer;
      },
    };
    const offerOptions = lateOfferOptions(offerMcpToolRules, () => call => {
      // #3411: a plugin tool answers only the Bots the person chose for it.
      const pluginVerdict = plugins?.toolsets.authorizeMcpToolCall(call);
      if (pluginVerdict !== undefined) return pluginVerdict;
      if (boundMcpToolAuthorizer === undefined) {
        return { decision: 'deny', code: 'tool_authorization_unavailable', reason: 'Host MCP tool authorizer is not bound yet' };
      }
      return boundMcpToolAuthorizer(call);
    });
    const baseConfig = hostDaemonConfig(options, hosting, listener.serverUrl, {
      mcpToolsets: daemonToolsets(toolsets),
      skills: library.verified,
      hostReservedToolsets: {
        ...productToolsets.configs,
        ...(options.widgetServer ? { [WIDGET_TOOLSET_ID]: widgetToolset(options.widgetServer, listener.serverUrl) } : {}),
        ...(options.pageServer ? { [PAGE_TOOLSET_ID]: pageToolset(options.pageServer, listener.serverUrl) } : {}),
        ...(options.creatorServer ? { [CREATOR_TOOLSET_ID]: creatorToolset(options.creatorServer, listener.serverUrl) } : {}),
        ...(options.outlookServer ? { [OUTLOOK_TOOLSET_ID]: outlookToolset(options.outlookServer, listener.serverUrl) } : {}),
        ...effectsReservedToolsets(options.effectsRunner, listener.serverUrl),
      },
      readerToolsetDefaults: [...EFFECTS_READER_TOOLSET_IDS],
      resolveOfferOptions: offer => {
        // Claude publishes pages with its own tool and the Host keeps the HTML (ADR-0070 D8).
        const resolved = { ...offerOptions.resolve(offer), ...(pages ? { nativeArtifacts: pages.nativeArtifacts(offer) } : {}) };
        const cf = options.cloudflareCli?.state;
        if (cf?.status !== 'ready') return resolved;
        const { binDir, skillId, skillDir } = cf.installation;
        return { ...resolved, cloudflareCli: { binDir, skillId, skillDir } };
      },
    });
    const oauth = new McpRemoteOAuth({
      productId: options.productId,
      storeDir: options.storeDir,
      ...(baseConfig.deviceCredentials ?? {}),
      ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
      ...(baseConfig.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: baseConfig.nativeAssetRoot }),
    });
    const toolConnections = new ToolConnections({
      productId: options.productId, oauth, connectHttp: connectMcpHttp, shutdown: shutdown.signal,
      remote: remoteSecrets(platformSecretStore<string>({
        secretServicePrefix: options.secretServicePrefix,
        ...(baseConfig.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: baseConfig.nativeAssetRoot }),
        ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
      })),
      local: localTool(options.secretServicePrefix, baseConfig.sdkHelperHost, baseConfig.nativeAssetRoot),
    }, toolsets);
    const secrets = platformSecretStore<string>({
      secretServicePrefix: options.secretServicePrefix,
      nativeAssetRoot: hosting?.daemon.nativeAssetRoot,
      ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
    });
    const log = (message: string) => console.error(message);
    const pluginService = new PluginService({
      store: installedPluginsStore(installedPluginsFile(options.hostStorageRoot)),
      // #3412: counts only, kept on this device.
      metrics: await PluginMetrics.open(pluginMetricsFile(options.hostStorageRoot), { log, ...(options.now === undefined ? {} : { now: options.now }) }),
      // Read at every compile: the person's Skills and toolsets reserve their names as they change.
      policy: () => desktopPluginPolicy({
        productId: options.productId, profileId: DESKTOP_PLUGIN_PROFILE, hostByokVersion: clientPackage.version,
        nshRuntimeVersion: nshPin.version, hostStorageRoot: options.hostStorageRoot,
        // No plugin read operation or evidence source has been reviewed on this desktop yet.
        reviewedReadBindings: [], reviewedSnapshotBindings: [],
        reservedSkillIds: skills.hostSkillIds(), reservedToolsetIds: mcpToolsets.reservedPluginToolsetNames(),
        reservedReportKinds: (options.reportDeclarations ?? []).map(declaration => declaration.kind),
        genUi: pluginGenUi(),
      }),
      ...(options.bundledPlugins === undefined ? {} : { bundledRoot: options.bundledPlugins }),
      productId: options.productId, secretStore: secrets, oauth, connectHttp: connectMcpHttp, shutdown: shutdown.signal,
      log, changed, ...(options.now === undefined ? {} : { now: options.now }),
    });
    plugins = pluginService;
    // The person's own connections first, then the published plugin generation's: the daemon, the task gateway and
    // the routine checks all resolve a connection reference here.
    const resolveMcpConnection: McpToolsetConnectionResolver = ref => toolConnections.resolve(ref) ?? pluginService.toolsets.resolve(ref);
    const daemonConfig = { ...baseConfig, resolveMcpConnection };
    try {
      daemon = createDaemonWithAdapters(daemonConfig, adapters, options.deviceCredentials ? { deviceCredentials: options.deviceCredentials } : {});
    } catch (error) {
      const toolsetsInvalid = error instanceof McpToolsetValidationError
        || (error instanceof DaemonConfigInvalidError
          && error.issues.every(({ path }) => path === 'mcpToolsets' || path.startsWith('mcpToolsets.')));
      if (toolsetsInvalid) {
        const damaged = new McpToolsetsDamagedError(toolsetStore.file, error.message, error);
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
    const mcpToolsets = new McpToolsetsController(started, toolsetStore, toolsets, changed,
      [
        ...(options.widgetServer ? [WIDGET_TOOLSET_ID] : []),
        ...(options.pageServer ? [PAGE_TOOLSET_ID] : []),
        ...(options.outlookServer ? [OUTLOOK_TOOLSET_ID] : []),
        ...EFFECTS_READER_TOOLSET_IDS,
        ...productToolsets.requiredIds,
      ],
      [
        ...productToolsets.rows.filter(row => row.attachment === 'selectable'),
        // Creator has no home of its own yet: a person selects it on a Bot, and it starts on none.
        ...(options.creatorServer ? [{ id: CREATOR_TOOLSET_ID, label: 'Creator', description: 'Lets this Bot look up what plugins can use in this app and draft plugins in the conversation.' }] : []),
      ],
      productToolsets.names, productToolsets.defaults, toolConnections.disconnect);
    const skills = new SkillsController(started, skillStore, library, changed);
    const runtime = daemonRuntimeAccess(started, adapters, shutdown.signal);
    await started.pairEmbedded(server);
    await started.start();
    const { google: googleConfig, microsoft: microsoftConfig } = options;
    const productHash = createHash('sha256').update(options.productId).digest('hex');
    let startMobileRemote: ((bridge: RemoteBridgeHost) => Promise<void>) | undefined;
    let remoteOnboardingService: RemoteOnboardingService | undefined;
    let headlessRoutineHost: HeadlessRoutineHostHandle | undefined;
    let composedHost: ComposedHost | undefined;
    domains = await composeDomains({
      daemon: started, daemonConfig, adapters, runtime, offerOptions: { bind: offerOptions.bind },
      touchedFiles: { bind: touchedFiles.bind },
      shutdownSignal: shutdown.signal, server, storeDir: options.storeDir, hostStorageRoot: options.hostStorageRoot,
      ...(options.reportsDir === undefined ? {} : { reportsDir: options.reportsDir }),
      consumers: { bind: late.bind },
      secrets,
      bindMobileRemoteStarter: starter => { startMobileRemote = starter; },
      remoteOnboarding: () => remoteOnboardingService,
      bindRemoteOnboarding: service => { remoteOnboardingService = service; },
      loopbackPort: () => Number(new URL(listener.serverUrl).port),
      connect: options.connect, usage: options.usage, productToolsets,
      productToolsetSpecs: options.productToolsets ?? [],
      ...(options.mcpToolRules === undefined ? {} : { extraMcpToolRules: options.mcpToolRules }),
      ...(options.resolveReadOperationEvidence === undefined ? {} : { resolveReadOperationEvidence: options.resolveReadOperationEvidence }),
      mcpToolAuthorizer,
      bindHeadlessRoutineHost: handle => { headlessRoutineHost = handle; },
      permissions: permissionsStore(permissions), toolDecisions, sdkHelperHost: options.sdkHosting?.helperHost,
      ...(widgets ? { widgets } : {}),
      snapshotSources: options.snapshotSources ?? [],
      ...(pages ? { pages } : {}),
      ...(creator ? { creator } : {}),
      ...(outlookTools ? { outlookTools } : {}),
      reportExtensions: options.reportExtensions ?? defaultReportExtensions,
      ...(options.readOperations === undefined ? {} : { readOperations: options.readOperations }),
      ...(options.reportDeclarations === undefined ? {} : { reportDeclarations: options.reportDeclarations }),
      ...(options.confirmableActions === undefined ? {} : { confirmableActions: options.confirmableActions }),
      ...(options.confirmableExtensions === undefined ? {} : { confirmableExtensions: options.confirmableExtensions }),
      ...(options.productMethods === undefined ? {} : { productMethods: options.productMethods }),
      ...(options.now === undefined ? {} : { now: options.now }),
      mcpToolsets, skills, toolConnections, resolveMcpConnection, plugins: pluginService, pluginSlots,
      // Publish the installed plugins once the daemon runs: their toolsets join its registry, their Skills its own and
      // their cards the conversation's slots.
      startPlugins: async genui => {
        builtPluginGenUi = pluginGenUiValidator(genui);
        await pluginService.start({ registry: mcpToolsets, skills: skills.pluginSkillsParticipant(), slots: pluginSlots.participant() });
        return builtPluginGenUi;
      },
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
    }, store => {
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
    });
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
    if (error instanceof DaemonHaltError) throw new HostStoppedError(`Daemon halted at start: ${error.reason}`, { cause: error });
    if (error instanceof EmbeddedPairingError) throw new HostEnrollmentRefusedError(error);
    throw error;
  }
}
