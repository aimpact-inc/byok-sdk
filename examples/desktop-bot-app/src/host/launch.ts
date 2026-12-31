/**
 * The Host child: serves the bridge on stdio around the composed server and
 * daemon. Its bundle (scripts/package/bundle-host.mjs) runs under Node in dev
 * and as the packaged SEA. stdout carries only bridge lines, so diagnostics go
 * to stderr.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  type SdkHostingOptions,
  resolveSdkHosting,
  runSdkReservedHelperCommand,
} from '@byok-sdk/cli';
import {
  type DesktopHostExtensions as SdkDesktopHostExtensions,
  type HostArgvRoleContext,
  type HostCompositionExtensions as SdkHostCompositionExtensions,
  type HostExtensionContext,
  SDK_HOST_COMPOSITION_EXTENSION_KEYS,
  validateDesktopHostExtensions,
  validateHostCompositionExtensions,
} from '@byok-sdk/device';
import { bundledSdkHelperHost } from '@byok-sdk/platform';
import { sdkPackagingAssetLayout } from '@byok-sdk/worker';
import { DeviceRoot } from '@byok-sdk/device';
import brand from '../../brand.config.ts';
import manifest from '../../package.json' with { type: 'json' };
import { joinHandlers } from '../bridge/domain.ts';
import { encodeMessage, type HostBridgeEvent, type HostState } from '../bridge/protocol.ts';
import { serveBridge, type BridgeHandlers } from '../bridge/server.ts';
import { composeHost, HostEnrollmentRefusedError, HostStoppedError, runningHostState, stoppedDeviceConfig, type ComposedHost, type HostCompositionOptions } from './compose.ts';
import type { ActionGroup, ConfirmableExtension, ExtensionDeps } from './bots/contract.ts';
import { exportDiagnostics } from './settings/device.ts';
import { hostIdentity } from './identity.ts';
const resolveHostLayout = DeviceRoot.resolveLayout;
import { isKeysCommand, runKeysCommand } from './keys/commands.ts';
import { runRestoreCommand, runSnapshotCommand, runSnapshotStatusCommand, runStartFreshCommand } from './recovery.ts';
import { RESTORE_COMMAND, SNAPSHOT_COMMAND, SNAPSHOT_STATUS_COMMAND, START_FRESH_COMMAND } from '../recovery/protocol.ts';
import { EFFECTS_RUNNER_COMMAND } from '../effects/protocol.ts';
import { HostStoreRefusedError } from './precheck.ts';
import { INBOUND_MCP_STDIO } from './connect/types.ts';
import { runInboundMcpStdio } from './connect/stdio.ts';
import { runOutlookMcpServer } from './outlook/mcp-server.ts';
import { OUTLOOK_MCP_COMMAND } from './outlook/protocol.ts';
import { runPluginCheckMcpServer } from './plugins/mcp-server.ts';
import { PLUGIN_CHECK_MCP_COMMAND } from './plugins/creator-protocol.ts';
import { runPageMcpServer } from './pages/mcp-server.ts';
import { PAGE_MCP_COMMAND } from './pages/protocol.ts';
import { runWidgetMcpServer } from './widgets/mcp-server.ts';
import { WIDGET_MCP_COMMAND } from './widgets/protocol.ts';
import { runEffectsRunner } from '../effects/runner/main.ts';
import { platformSecretStore } from './keys/secret-store.ts';
import { cfCommandOf, cfInstallLayout, cloudflareCliProvisioning, createCloudflareCliRunner, ensureCloudflareCli } from '../watch/cf-cli.ts';
import { CLOUDFLARE_CUSTODY_COMMAND, WATCH_CREDENTIAL_NAMESPACE } from '../watch/custody/protocol.ts';
import { runCloudflareCustodyCommand } from '../watch/custody/role.ts';
import { WATCH_SOURCE_SECRETS } from '../watch/sources.ts';
import { embeddedWatchTemplate } from '../watch/template-embed.ts';
import { runWatchMcpServer } from './watch/mcp-server.ts';
import { createWatchPlugin } from './watch/plugin.ts';
import { WATCH_MCP_COMMAND } from './bots/watch-tool.ts';

/**
 * Composes the Host after main's hello and pushes its state on every change,
 * and again, unchanged, whenever a domain's views changed (main turns each push
 * into one coalesced renderer hint). Resolves once the Host is closed after
 * main's `shutdown` or a closed pipe. A missing SDK asset, a refused store, a
 * refused embedded pairing or a daemon halt leaves the Host `stopped` with the
 * reason and nothing composed; any other composition failure rejects, so the
 * process exits non-zero and main restarts it.
 */
export async function superviseHost(
  { installCloudflareCli, ...options }: Omit<HostCompositionOptions, 'onChanged' | 'onEvent' | 'shutdownSignal' | 'cloudflareCli'>
    & { readonly installCloudflareCli?: typeof ensureCloudflareCli },
  io: { input: Readable; output: Writable } = { input: process.stdin, output: process.stdout },
): Promise<void> {
  let state: HostState = { state: 'starting', pid: process.pid };
  const shutdown = new AbortController();
  const cloudflareCli = installCloudflareCli && cloudflareCliProvisioning(signal =>
    installCloudflareCli(options.hostStorageRoot, { signal }));
  const emit = (event: HostBridgeEvent) => {
    io.output.write(encodeMessage(event));
  };
  const push = (next: HostState) => {
    state = next;
    emit({ event: 'state', state });
  };
  let composing: Promise<ComposedHost | undefined> = Promise.resolve(undefined);
  const status = () => state;
  /** The bridge methods: `status`, and the domain methods while the Host runs (cleared when closing starts). */
  let methods: Record<string, (params: unknown) => unknown> = { status };
  /** Domain calls in flight; closing waits for them before the domains close. */
  const inflight = new Set<Promise<unknown>>();
  const track = (handler: (params: unknown) => unknown) => (params: unknown) => {
    const call = Promise.resolve().then(() => handler(params));
    inflight.add(call);
    // The caller gets the outcome through the bridge reply; this only forgets the settled call.
    call.then(() => inflight.delete(call), () => inflight.delete(call));
    return call;
  };
  let crash: (error: unknown) => void = () => {};
  const crashed = new Promise<never>((_resolve, reject) => { crash = reject; });

  const compose = async (): Promise<ComposedHost | undefined> => {
    let host: ComposedHost;
    try {
      // A domain's view change re-sends the unchanged state: main turns every state push into one coalesced renderer hint.
      host = await composeHost({
        ...options, ...(cloudflareCli ? { cloudflareCli } : {}),
        onChanged: () => push(state), onEvent: emit, shutdownSignal: shutdown.signal,
      });
    } catch (error) {
      if (!(error instanceof HostStoreRefusedError || error instanceof HostStoppedError)) throw error;
      // A stopped Host still exports diagnostics, with the config it would have run its daemon with.
      const enrollmentRefused = error instanceof HostEnrollmentRefusedError;
      const stopped = {
        state: 'stopped', pid: process.pid, reason: error.message,
        storeRefused: error instanceof HostStoreRefusedError || enrollmentRefused,
        ...(enrollmentRefused && error.reason === 'store_not_bound' ? { storeNotBound: true as const } : {}),
      } as const;
      if (!closing) methods = { status, 'settings.exportDiagnostics': track(async () => exportDiagnostics(options.hostStorageRoot, await stoppedDeviceConfig(options), { reportsDir: options.reportsDir, host: { state: 'stopped', reason: stopped.reason, storeRefused: stopped.storeRefused } })) };
      push(stopped);
      return undefined;
    }
    const observe = () => {
      const next = runningHostState(host.daemon);
      if (JSON.stringify(next) !== JSON.stringify(state)) push(next);
    };
    let served: typeof methods;
    try {
      served = joinHandlers({ status }, Object.fromEntries(Object.entries(host.domains.handlers).map(([name, handler]) => [name, track(handler as (params: unknown) => unknown)])));
    } catch (error) {
      await host.close();
      throw error;
    }
    host.daemon.subscribe(observe);
    observe();
    if (!closing) methods = served;
    // Provision only after the Host accepted and opened its stores (ADR-058 D5).
    cloudflareCli?.start(shutdown.signal);
    return host;
  };

  let closing: Promise<void> | undefined;
  const close = () => {
    methods = { status };
    shutdown.abort();
    return closing ??= (async () => {
      const host = await composing;
      await Promise.allSettled(inflight);
      await host?.close();
    })();
  };

  await Promise.race([crashed, serveBridge({
    greeted: () => {
      push(state);
      composing = compose();
      composing.catch(crash);
    },
    // Read on every call: the domain methods exist only while the Host runs, and are `unknown_method` before and after.
    get methods() { return methods as BridgeHandlers['methods']; },
    shutdown: close,
  }, io)]);
  await close();
}

/** bundle-host.mjs writes the SDK assets beside the Host executable: the CommonJS bundle in dev, the SEA in a package. */
function hostedBesideExecutable(): SdkHostingOptions & { helperHost: ReturnType<typeof bundledSdkHelperHost> } {
  const helperHost = bundledSdkHelperHost();
  return { assetRoot: path.dirname(helperHost.entry ?? helperHost.executable), helperHost };
}

/** Resolves the packaged `native/` root beside the Host executable for keys commands without probing Pi/memory assets. */
export function keysNativeAssetRoot(
  assetRoot: string = hostedBesideExecutable().assetRoot,
  targetPlatform: NodeJS.Platform = process.platform,
): string | undefined {
  return targetPlatform === 'win32' ? path.join(assetRoot, sdkPackagingAssetLayout.native) : undefined;
}

/** The embedded watch template and the custody role's re-entry; a Host bundle without a template has no watches. */
function watchesOf(executable: string | undefined, entry: string | undefined): Pick<HostCompositionOptions, 'watchPlugin'> {
  const template = embeddedWatchTemplate();
  if (!template || executable === undefined) return {};
  return {
    watchPlugin: createWatchPlugin({
      template,
      custody: { command: executable, args: [...(entry === undefined ? [] : [entry]), CLOUDFLARE_CUSTODY_COMMAND] },
    }),
  };
}

/** Host composition options a fork may supply through `extensions/host.ts`. */
export type HostCompositionExtensions = SdkHostCompositionExtensions & Pick<
  HostCompositionOptions,
  'connect' | 'usage' | 'reportExtensions' | 'confirmableExtensions' | 'productMethods'
>;

export type { ActionGroup, ConfirmableExtension, ExtensionDeps, HostArgvRoleContext, HostExtensionContext };

export type DesktopHostExtensions = SdkDesktopHostExtensions<HostCompositionExtensions>;

const DESKTOP_ONLY_EXTENSION_KEYS = ['connect', 'usage', 'reportExtensions', 'confirmableExtensions', 'productMethods'] as const;
const COMPOSITION_EXTENSION_KEYS = [
  ...SDK_HOST_COMPOSITION_EXTENSION_KEYS,
  ...DESKTOP_ONLY_EXTENSION_KEYS,
] as const satisfies readonly (keyof HostCompositionExtensions)[];

// Compile-time guard: every key of HostCompositionExtensions must be forwarded by pickCompositionExtensions.
type MissingCompositionExtensionKey = Exclude<keyof HostCompositionExtensions, (typeof COMPOSITION_EXTENSION_KEYS)[number]>;
const _allCompositionExtensionKeysListed: MissingCompositionExtensionKey extends never ? true : never = true;
void _allCompositionExtensionKeysListed;

function pickCompositionExtensions(source: HostCompositionExtensions): HostCompositionExtensions {
  const picked: Record<string, unknown> = {};
  for (const key of COMPOSITION_EXTENSION_KEYS) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked as HostCompositionExtensions;
}

async function resolveCompositionExtensions(
  extensions: DesktopHostExtensions,
  context: HostExtensionContext,
): Promise<HostCompositionExtensions> {
  validateDesktopHostExtensions(extensions, DESKTOP_ONLY_EXTENSION_KEYS);
  const resolved = extensions.createExtensions !== undefined
    ? await extensions.createExtensions(context)
    : extensions;
  const picked = pickCompositionExtensions(resolved);
  validateHostCompositionExtensions(picked);
  return picked;
}

/** Runs this process as the SDK helper, built-in MCP server, effects runner, keys/recovery command or fork argv role its argv names; otherwise as the Host, exiting 0 once it closed. */
export async function runDesktopHost(
  exit: (code: number) => void,
  extensions: DesktopHostExtensions = {},
): Promise<void> {
  if (await runSdkReservedHelperCommand()) return;
  const args = process.argv.slice(2);
  const identity = hostIdentity(brand);
  const storageLayout = () => resolveHostLayout({ productId: identity.storageProductId, productName: identity.storageName });
  // The built-in MCP servers and the effects runner need no Host layout: the runner's paths arrive in its `open` message.
  if (args[0] === WIDGET_MCP_COMMAND) {
    let reportFactory = 'reportExtensions' in extensions ? extensions.reportExtensions : undefined;
    if ('createExtensions' in extensions && extensions.createExtensions !== undefined) {
      const layout = storageLayout();
      const sdkHosting = hostedBesideExecutable();
      const resolved = await resolveCompositionExtensions(extensions, {
        productId: identity.storageProductId,
        productName: brand.productName,
        releaseVersion: manifest.version,
        layout,
        helperHost: sdkHosting.helperHost,
        assetRoot: sdkHosting.assetRoot,
        nativeAssetRoot: keysNativeAssetRoot(sdkHosting.assetRoot),
      });
      reportFactory = resolved.reportExtensions;
    }
    const assemblies = reportFactory?.widgetAssembly === undefined ? [] : [reportFactory.widgetAssembly];
    exit(await runWidgetMcpServer(args.slice(1), assemblies));
    return;
  }
  if (args[0] === PAGE_MCP_COMMAND) {
    exit(await runPageMcpServer(args.slice(1)));
    return;
  }
  if (args[0] === OUTLOOK_MCP_COMMAND) {
    exit(await runOutlookMcpServer(args.slice(1)));
    return;
  }
  if (args[0] === PLUGIN_CHECK_MCP_COMMAND) {
    exit(await runPluginCheckMcpServer(args.slice(1)));
    return;
  }
  if (args[0] === WATCH_MCP_COMMAND) {
    exit(await runWatchMcpServer(args.slice(1)));
    return;
  }
  if (args[0] === EFFECTS_RUNNER_COMMAND) {
    exit(await runEffectsRunner(args.slice(1)));
    return;
  }
  const layout = storageLayout();
  let cachedHosting: ReturnType<typeof hostedBesideExecutable> | undefined;
  const sdkHostingOf = () => (cachedHosting ??= hostedBesideExecutable());
  const extensionContext = (): HostExtensionContext => {
    const sdkHosting = sdkHostingOf();
    return {
      productId: identity.storageProductId,
      productName: brand.productName,
      releaseVersion: manifest.version,
      layout,
      helperHost: sdkHosting.helperHost,
      assetRoot: sdkHosting.assetRoot,
      nativeAssetRoot: keysNativeAssetRoot(sdkHosting.assetRoot),
    };
  };
  if (args[0] === CLOUDFLARE_CUSTODY_COMMAND) {
    // ADR-058 D5: the request travels on stdin only, and only this role reads watch data-source secrets and the admin key.
    if (args.length !== 1) throw new Error(`${CLOUDFLARE_CUSTODY_COMMAND} takes no arguments`);
    const nativeAssetRoot = keysNativeAssetRoot();
    exit(await runCloudflareCustodyCommand(process.stdin, process.stdout, () => ({
      secrets: platformSecretStore<string>({ secretServicePrefix: identity.secretServicePrefix, nativeAssetRoot }).scope(WATCH_CREDENTIAL_NAMESPACE),
      template: embeddedWatchTemplate(), sourceSecrets: WATCH_SOURCE_SECRETS,
      cf: createCloudflareCliRunner(cfCommandOf(cfInstallLayout(layout.hostStorageRoot).binDir)),
    })));
    return;
  }
  if (args[0] === INBOUND_MCP_STDIO) {
    exit(await runInboundMcpStdio(layout.hostStorageRoot, args.slice(1)));
    return;
  }
  if (isKeysCommand(args[0])) {
    const nativeAssetRoot = keysNativeAssetRoot();
    const keysExit = await runKeysCommand(args, layout.hostStorageRoot, { secretServicePrefix: identity.secretServicePrefix, nativeAssetRoot });
    if (keysExit !== undefined) {
      exit(keysExit);
      return;
    }
  }
  if (args[0] === START_FRESH_COMMAND) {
    const compositionExtensions = await resolveCompositionExtensions(extensions, extensionContext());
    const nativeAssetRoot = resolveSdkHosting(sdkHostingOf()).daemon.nativeAssetRoot;
    exit(await runStartFreshCommand(args, { layout, productId: identity.storageProductId, secretServicePrefix: identity.secretServicePrefix, productAccount: compositionExtensions.connect?.productAccount,
      ...(nativeAssetRoot === undefined ? {} : { nativeAssetRoot }) }));
    return;
  }
  if (args[0] === SNAPSHOT_COMMAND) {
    exit(await runSnapshotCommand(args, { layout }));
    return;
  }
  if (args[0] === SNAPSHOT_STATUS_COMMAND) {
    exit(await runSnapshotStatusCommand(args, { layout }));
    return;
  }
  if (args[0] === RESTORE_COMMAND) {
    exit(await runRestoreCommand(args, { layout }));
    return;
  }
  // A stale helper invocation must never start a second supervisor after an extension is removed.
  if (args.length > 0) {
    const roleExit = await extensions.runArgvRole?.({ ...extensionContext(), args });
    exit(roleExit ?? 1);
    return;
  }
  const compositionExtensions = await resolveCompositionExtensions(extensions, extensionContext());
  const sdkHosting = sdkHostingOf();
  const { executable, entry } = sdkHosting.helperHost;
  await superviseHost({
    ...compositionExtensions,
    productId: identity.storageProductId,
    productName: brand.productName,
    secretServicePrefix: identity.secretServicePrefix,
    releaseVersion: manifest.version,
    versionsOn057: brand.versionsOn057,
    storeDir: layout.storeDir,
    hostStorageRoot: layout.hostStorageRoot,
    reportsDir: path.join(homedir(), 'Downloads'),
    sdkHosting,
    widgetServer: { command: executable, args: [...(entry === undefined ? [] : [entry]), WIDGET_MCP_COMMAND] },
    pageServer: { command: executable, args: [...(entry === undefined ? [] : [entry]), PAGE_MCP_COMMAND] },
    outlookServer: { command: executable, args: [...(entry === undefined ? [] : [entry]), OUTLOOK_MCP_COMMAND] },
    pluginCheckServer: { command: executable, args: [...(entry === undefined ? [] : [entry]), PLUGIN_CHECK_MCP_COMMAND] },
    watchServer: { command: executable, args: [...(entry === undefined ? [] : [entry]), WATCH_MCP_COMMAND] },
    effectsRunner: { command: executable, args: [...(entry === undefined ? [] : [entry]), EFFECTS_RUNNER_COMMAND] },
    effectsToolsFetch: fetch,
    ...watchesOf(executable, entry),
    ...(brand.googleOAuth && { google: { clients: brand.googleOAuth, externalOrigins: brand.externalOrigins } }),
    ...(brand.microsoftOAuth && { microsoft: { ...brand.microsoftOAuth, externalOrigins: brand.externalOrigins } }),
    ...(brand.dingtalkRobot && { dingtalkRobot: brand.dingtalkRobot }),
    ...(brand.wecomRobot && { wecomRobot: brand.wecomRobot }),
    installCloudflareCli: ensureCloudflareCli,
  });
  exit(0);
}
