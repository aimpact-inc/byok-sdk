/**
 * The Host child: serves the bridge on stdio around the composed server and
 * daemon. Its bundle (scripts/package/bundle-host.mjs) runs under Node in dev
 * and as the packaged SEA. stdout carries only bridge lines, so diagnostics go
 * to stderr.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { bundledSdkHelperHost, resolveSdkHosting, runSdkReservedHelperCommand, sdkPackagingAssetLayout, type SdkHostingOptions } from '@byok-sdk/client';
import { resolveHostLayout } from '@byok-sdk/client/host-layout';
import brand from '../../brand.config.ts';
import manifest from '../../package.json' with { type: 'json' };
import { joinHandlers } from '../bridge/domain.ts';
import { encodeMessage, type HostBridgeEvent, type HostState } from '../bridge/protocol.ts';
import { serveBridge, type BridgeHandlers } from '../bridge/server.ts';
import { composeHost, HostEnrollmentRefusedError, HostStoppedError, runningHostState, stoppedDaemonConfig, type ComposedHost, type HostCompositionOptions } from './compose.ts';
import { exportDiagnostics } from './settings/device.ts';
import { isKeysCommand, runKeysCommand } from './keys/commands.ts';
import { runRestoreCommand, runSnapshotCommand, runSnapshotStatusCommand, runStartFreshCommand } from './recovery.ts';
import { RESTORE_COMMAND, SNAPSHOT_COMMAND, SNAPSHOT_STATUS_COMMAND, START_FRESH_COMMAND } from '../recovery/protocol.ts';
import { EFFECTS_RUNNER_COMMAND } from '../effects/protocol.ts';
import { HostStoreRefusedError } from './precheck.ts';
import { INBOUND_MCP_STDIO } from './connect/types.ts';
import { runInboundMcpStdio } from './connect/stdio.ts';
import { runPageMcpServer } from './pages/mcp-server.ts';
import { PAGE_MCP_COMMAND } from './pages/protocol.ts';
import { runWidgetMcpServer } from './widgets/mcp-server.ts';
import { MARKET_DATA_MCP_COMMAND, marketDataToolset, marketSnapshotSources, runMarketDataMcpServer } from './market-data/mcp-server.ts';
import { WIDGET_MCP_COMMAND } from './widgets/protocol.ts';
import { runEffectsRunner } from '../effects/runner/main.ts';
import { platformSecretStore } from './keys/secret-store.ts';
import { cfCommandOf, cfInstallLayout, cloudflareCliProvisioning, createCloudflareCliRunner, ensureCloudflareCli } from '../watch/cf-cli.ts';
import { CLOUDFLARE_CUSTODY_COMMAND, WATCH_CREDENTIAL_NAMESPACE } from '../watch/custody/protocol.ts';
import { runCloudflareCustodyCommand } from '../watch/custody/role.ts';
import { WATCH_SOURCE_SECRETS } from '../watch/sources.ts';
import { embeddedWatchTemplate } from '../watch/template-embed.ts';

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
      if (!closing) methods = { status, 'settings.exportDiagnostics': track(async () => exportDiagnostics(options.hostStorageRoot, await stoppedDaemonConfig(options), { reportsDir: options.reportsDir, host: { state: 'stopped', reason: stopped.reason, storeRefused: stopped.storeRefused } })) };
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
function watchesOf(executable: string | undefined, entry: string | undefined): Pick<HostCompositionOptions, 'watches'> {
  const template = embeddedWatchTemplate();
  if (!template || executable === undefined) return {};
  return { watches: { template, custody: { command: executable, args: [...(entry === undefined ? [] : [entry]), CLOUDFLARE_CUSTODY_COMMAND] } } };
}

/** Host composition options a fork may supply through `extensions/host.ts`. */
export type HostCompositionExtensions = Pick<
  HostCompositionOptions,
  'connect' | 'usage' | 'productToolsets' | 'snapshotSources' | 'reportExtensions' | 'mcpToolRules'
>;

export interface HostExtensionContext {
  readonly productId: string;
  readonly productName: string;
  readonly releaseVersion: string;
  readonly layout: ReturnType<typeof resolveHostLayout>;
  readonly helperHost: ReturnType<typeof bundledSdkHelperHost>;
  readonly assetRoot: string;
  readonly nativeAssetRoot: string | undefined;
}

export interface HostArgvRoleContext extends HostExtensionContext {
  readonly args: readonly string[];
}

export interface DesktopHostExtensions extends HostCompositionExtensions {
  /** Handles custom re-entered argv commands after built-in Host roles; return an exit code to claim the command, or `undefined` to decline. */
  readonly runArgvRole?: (context: HostArgvRoleContext) => number | undefined | Promise<number | undefined>;
  /** Builds Host composition extensions from the resolved runtime context; mutually exclusive with static composition fields. */
  readonly createExtensions?: (context: HostExtensionContext) => HostCompositionExtensions | Promise<HostCompositionExtensions>;
}

const COMPOSITION_EXTENSION_KEYS = ['connect', 'usage', 'productToolsets', 'snapshotSources', 'reportExtensions', 'mcpToolRules'] as const;

function pickCompositionExtensions(source: HostCompositionExtensions): HostCompositionExtensions {
  return {
    ...(source.connect === undefined ? {} : { connect: source.connect }),
    ...(source.usage === undefined ? {} : { usage: source.usage }),
    ...(source.snapshotSources === undefined ? {} : { snapshotSources: source.snapshotSources }),
    ...(source.productToolsets === undefined ? {} : { productToolsets: source.productToolsets }),
    ...(source.reportExtensions === undefined ? {} : { reportExtensions: source.reportExtensions }),
    ...(source.mcpToolRules === undefined ? {} : { mcpToolRules: source.mcpToolRules }),
  };
}

async function resolveCompositionExtensions(
  extensions: DesktopHostExtensions,
  context: HostExtensionContext,
): Promise<HostCompositionExtensions> {
  const hasStatic = COMPOSITION_EXTENSION_KEYS.some(key => extensions[key] !== undefined);
  if (extensions.createExtensions !== undefined) {
    if (hasStatic) {
      throw new Error('DesktopHostExtensions cannot set both createExtensions and static composition fields');
    }
    return pickCompositionExtensions(await extensions.createExtensions(context));
  }
  return pickCompositionExtensions(extensions);
}

/** Runs this process as the SDK helper, market data or widget MCP server, effects runner, keys/recovery command or fork argv role its argv names; otherwise as the Host, exiting 0 once it closed. */
export async function runDesktopHost(
  exit: (code: number) => void,
  extensions: DesktopHostExtensions = {},
): Promise<void> {
  if (await runSdkReservedHelperCommand()) return;
  const args = process.argv.slice(2);
  // The market data, widget and pages MCP servers and the effects runner need no Host layout: the runner's paths arrive in its `open` message.
  if (args[0] === MARKET_DATA_MCP_COMMAND) {
    exit(await runMarketDataMcpServer(args.slice(1)));
    return;
  }
  if (args[0] === WIDGET_MCP_COMMAND) {
    exit(await runWidgetMcpServer(args.slice(1)));
    return;
  }
  if (args[0] === PAGE_MCP_COMMAND) {
    exit(await runPageMcpServer(args.slice(1)));
    return;
  }
  if (args[0] === EFFECTS_RUNNER_COMMAND) {
    exit(await runEffectsRunner(args.slice(1)));
    return;
  }
  const layout = resolveHostLayout({ productId: brand.productId, productName: brand.productName });
  let cachedHosting: ReturnType<typeof hostedBesideExecutable> | undefined;
  const sdkHostingOf = () => (cachedHosting ??= hostedBesideExecutable());
  const extensionContext = (): HostExtensionContext => {
    const sdkHosting = sdkHostingOf();
    return {
      productId: brand.productId,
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
      secrets: platformSecretStore<string>(nativeAssetRoot === undefined ? {} : { nativeAssetRoot }).scope(WATCH_CREDENTIAL_NAMESPACE),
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
    const keysExit = await runKeysCommand(
      args,
      layout.hostStorageRoot,
      nativeAssetRoot === undefined ? undefined : { nativeAssetRoot },
    );
    if (keysExit !== undefined) {
      exit(keysExit);
      return;
    }
  }
  if (args[0] === START_FRESH_COMMAND) {
    const compositionExtensions = await resolveCompositionExtensions(extensions, extensionContext());
    const nativeAssetRoot = resolveSdkHosting(sdkHostingOf()).daemon.nativeAssetRoot;
    exit(await runStartFreshCommand(args, { layout, productId: brand.productId, productAccount: compositionExtensions.connect?.productAccount,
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
  if (args.length > 0 && extensions.runArgvRole !== undefined) {
    const roleExit = await extensions.runArgvRole({ ...extensionContext(), args });
    if (roleExit !== undefined) {
      exit(roleExit);
      return;
    }
  }
  const compositionExtensions = await resolveCompositionExtensions(extensions, extensionContext());
  const sdkHosting = sdkHostingOf();
  const { executable, entry } = sdkHosting.helperHost;
  await superviseHost({
    ...compositionExtensions,
    snapshotSources: [...marketSnapshotSources, ...(compositionExtensions.snapshotSources ?? [])],
    productToolsets: [marketDataToolset(executable, entry === undefined ? [] : [entry]), ...(compositionExtensions.productToolsets ?? [])],
    productId: brand.productId,
    productName: brand.productName,
    releaseVersion: manifest.version,
    storeDir: layout.storeDir,
    hostStorageRoot: layout.hostStorageRoot,
    reportsDir: path.join(homedir(), 'Downloads'),
    sdkHosting,
    widgetServer: { command: executable, args: [...(entry === undefined ? [] : [entry]), WIDGET_MCP_COMMAND] },
    pageServer: { command: executable, args: [...(entry === undefined ? [] : [entry]), PAGE_MCP_COMMAND] },
    effectsRunner: { command: executable, args: [...(entry === undefined ? [] : [entry]), EFFECTS_RUNNER_COMMAND] },
    effectsToolsFetch: fetch,
    ...watchesOf(executable, entry),
    ...(brand.googleOAuth && { google: { clients: brand.googleOAuth, externalOrigins: brand.externalOrigins } }),
    ...(brand.microsoftOAuth && { microsoft: { ...brand.microsoftOAuth, externalOrigins: brand.externalOrigins } }),
    installCloudflareCli: ensureCloudflareCli,
  });
  exit(0);
}
