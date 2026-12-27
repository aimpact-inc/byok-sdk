/**
 * The Host's bridge domains. Each domain owns its methods
 * (`src/bridge/domains/<domain>.ts`) and its handlers
 * (`src/host/<domain>/domain.ts`); this file only composes them. A signal one
 * domain gives another meets here, so no domain imports another.
 */
import path from 'node:path';
import type {
  Daemon,
  DaemonConfig,
  HostConfirmableActionDeclaration,
  HostMcpToolAuthorizer,
  HostReadOperationDeclaration,
  HostReportDeclaration,
} from '@byok-sdk/device';
import type { SdkHelperHostConfig } from '@byok-sdk/platform';
import type { HostMcpToolRule, RuntimeAdapter } from '@byok-sdk/runtime';
import type { SecretStore } from '@byok-sdk/platform';
import type { BotRuntimeAccess, ProviderConfiguration } from '@byok-sdk/bot-collaboration';
import type { AgentMessageInput, BotCollaboration } from '@byok-sdk/bot-collaboration/node';
import type { CardStart } from '@byok-sdk/bot-collaboration';
import type { Card, ConfirmableSpec, PendingCard } from '@byok-sdk/bot-collaboration/host-kit';
import type { ByokServer } from '@byok-sdk/host/node';
import type { DueWake } from '@byok-sdk/store';
import type { Json } from '@byok-sdk/host';
import { joinHandlers, type MethodHandlers, type MethodTable } from '../bridge/domain.ts';
import type { WatchMethods } from '../bridge/domains/watch.ts';
import { BridgeError, MAIN_METHODS, type HostMethods, type MainMethod, type HostBridgeEvent } from '../bridge/protocol.ts';
import { createActivityDomain } from './activity/domain.ts';
import { createAgentsDomain } from './agents/domain.ts';
import type { ToolConnections } from './tools/connections.ts';
import { createToolsDomain } from './tools/domain.ts';
import { createPluginsDomain } from './plugins/domain.ts';
import type { latePluginCheckRoute } from './plugins/creator.ts';
import type { PluginsService } from './plugins/service.ts';
import { createEffectsDomain } from './effects/domain.ts';
import { createConnectDomain, type ConnectOptions } from './connect/domain.ts';
import type { RemoteBridgeHost } from './connect/remote-bridge.ts';
import type { RemoteOnboardingService } from './connect/remote-onboarding.ts';
import type { WatchSubject } from './conversation/card-types.ts';
import type { DraftUpdate } from './conversation/view.ts';
import { createUsageDomain } from './usage/domain.ts';
import { createBrowserDomain } from './browser/domain.ts';
import type { UsageOptions } from './usage/types.ts';
import { createPermissionsDomain, type PermissionsController } from './permissions/domain.ts';
import type { ProductToolsetPolicy } from './permissions/product-toolsets.ts';
import type { RunWithoutAskingStore } from './permissions/run-without-asking.ts';
import type { ToolDecisionStore } from './permissions/tool-rules.ts';
import type { ProductReservedToolsetSpec } from './permissions/types.ts';
import type { HeadlessRoutineHostHandle } from './routines/headless-registry.ts';
import type { ReadOperationRuntimeEvidence } from './routines/types.ts';
import { createRulesDomain } from './rules/domain.ts';
import { StandingRulesService } from './rules/service.ts';
import { HostStore, hostStoreRefusal, StoreFormatError } from './store/store.ts';
import { HostStoreRefusedError } from './precheck.ts';
import { createGoogleDomain } from './google/domain.ts';
import type { GoogleConnection } from './google/service.ts';
import { createMicrosoftDomain } from './microsoft/domain.ts';
import type { MicrosoftConnection } from './microsoft/service.ts';
import { createOneDriveDomain } from './onedrive/domain.ts';
import type { OneDriveArtifacts } from './onedrive/service.ts';
import { createDriveDomain } from './drive/domain.ts';
import type { DriveArtifacts } from './drive/service.ts';
import { createCliConnectorDomain, createCliConnectors, createFeishuPushChannel, type CliConnectors } from './cli-connectors/domain.ts';
import { createReportAutoSave, type ReportAutoSave } from './connectors/auto-save.ts';
import type { Outlook } from './microsoft/outlook.ts';
import { createDingtalkRobotDomain, createImPushDomain, createWecomRobotDomain } from './im-adapter/domain.ts';
import { DingtalkRobotService } from './im-adapter/dingtalk-service.ts';
import { ImPushOutbox } from './im-adapter/outbox.ts';
import { WecomRobotService } from './im-adapter/wecom-service.ts';
import { createNotionDomain } from './notion/domain.ts';
import { NotionService } from './notion/service.ts';
import { createWechatDomain } from './wechat/domain.ts';
import { WechatService } from './wechat/service.ts';
import type { OutlookToolsetHandlers } from './outlook/service.ts';
import type { EffectsService } from './effects/service.ts';
import { createK8Domain } from './k8/domain.ts';
import type { CardPort, ConfirmableExtension } from './k8/conversation.ts';
import { ProviderProfiles } from './keys/catalog.ts';
import { createKeysDomain } from './keys/domain.ts';
import { keysDbPath } from './keys/launcher.ts';
import { createSettingsDomain, type McpToolsetsController } from './settings/domain.ts';
import type { SkillsController } from './settings/skills-controller.ts';
import type { ProvidersView } from './settings/types.ts';
import { TaskLinks } from './task-links.ts';
import type { TaskFileRecorder } from './channels/touched-files.ts';
import type { latePageRoute } from './pages/service.ts';
import type { ReportExtensions, ReportExtensionsFactory } from './reports/extensions.ts';
import type { WidgetToolsetHandlers } from './widgets/service.ts';
import type { SnapshotSource } from './widgets/snapshot.ts';
import { createProductDomain } from './product/domain.ts';
import type { PrepareConversationInput, PrepareConversationResult, ProductMethodsExtension } from './product/types.ts';

/** The embedded server's wake and Agent message consumers. */
export interface ServerConsumers {
  consume(wake: DueWake, signal: AbortSignal): Promise<void>;
  consumeMessage(input: AgentMessageInput): ReturnType<BotCollaboration['consumeMessage']>;
}

/** Provider settings operations owned by the k8 domain and exposed by the settings bridge domain (ADR-064 D3/D5). */
export interface ProvidersPort {
  view(): ProvidersView;
  setConfiguration(configuration: ProviderConfiguration): Promise<ProvidersView>;
  clearExhaustion(deviceId: string, provider: string): Promise<ProvidersView>;
}

export class LateProviders implements ProvidersPort {
  #port: ProvidersPort | undefined;
  bind(port: ProvidersPort): void {
    if (this.#port !== undefined) throw new Error('Providers port is already bound');
    this.#port = port;
  }
  #bound(): ProvidersPort {
    if (this.#port === undefined) throw new Error('Providers port is not bound yet');
    return this.#port;
  }
  view(): ProvidersView { return this.#bound().view(); }
  setConfiguration(configuration: ProviderConfiguration): Promise<ProvidersView> { return this.#bound().setConfiguration(configuration); }
  clearExhaustion(deviceId: string, provider: string): Promise<ProvidersView> { return this.#bound().clearExhaustion(deviceId, provider); }
}

/** `thread.prepare` (#3291), bound once the k8 domain opens, so product methods opened after it can call it. */
export class LateConversationPrepare {
  #prepare: ((input: PrepareConversationInput) => Promise<PrepareConversationResult>) | undefined;
  bind(prepare: (input: PrepareConversationInput) => Promise<PrepareConversationResult>): void {
    if (this.#prepare !== undefined) throw new Error('Conversation prepare is already bound');
    this.#prepare = prepare;
  }
  call(input: PrepareConversationInput): Promise<PrepareConversationResult> {
    if (this.#prepare === undefined) throw new Error('Conversation prepare is not bound yet');
    return this.#prepare(input);
  }
}

/**
 * The next-message switch (owner 2026-12-18), bound once the k8 domain opens: the settings domain saves the switch, then
 * applies it here, so the next Turn's instruction has or lacks the guidance without a restart.
 */
export class LateNextPrompt {
  #apply: ((enabled: boolean) => Promise<void>) | undefined;
  bind(apply: (enabled: boolean) => Promise<void>): void {
    if (this.#apply !== undefined) throw new Error('Next-message switch is already bound');
    this.#apply = apply;
  }
  apply(enabled: boolean): Promise<void> {
    if (this.#apply === undefined) throw new Error('Next-message switch is not bound yet');
    return this.#apply(enabled);
  }
}

/** Structural Cloudflare CLI readiness passed to optional plugins and daemon offers without coupling core composition to `src/watch/*`. */
export interface HostCloudflareCliProvisioning {
  readonly state:
    | { readonly status: 'ready'; readonly installation: { readonly binDir: string; readonly skillId: string; readonly skillDir: string } }
    | { readonly status: 'idle' | 'installing' | 'unavailable' | 'failed'; readonly installation?: undefined };
  readonly settled?: Promise<void>;
}

/** Narrow composable watch plugin port (`R5`): keeps `compose.ts` and `domains.ts` free of `@byok-sdk/watch-worker` and `host/watch/*`. */
export interface HostWatchPlugin {
  prepare(input: {
    readonly enabledBots: () => readonly string[];
    readonly openCards?: () => readonly { readonly id: string; readonly botId: string; readonly action: string; readonly draft: unknown }[];
  }): Promise<void>;
  bind(port: {
    startBotTurn(input: { readonly botId: string; readonly key: string; readonly request: string; readonly authority: 'bot' }): Promise<string>;
    isBotActive(botId: string): boolean;
    isTurnOpen?(turnId: string): boolean;
    mainThreadId(botId: string): string;
    enabledBots?(): readonly string[];
    openCards?(): readonly { readonly id: string; readonly botId: string; readonly action: string; readonly draft: unknown }[];
    classifyPermanentRefusal?(error: unknown): 'superseded' | 'removed' | 'paused' | 'unknown_watch' | 'bot_inactive' | undefined;
    offerChanged(): Promise<void>;
  }): Promise<void>;
  connected(): boolean;
  confirmable(botId: string): readonly ConfirmableSpec[];
  contextSection(botId: string): Readonly<Record<string, Json>> | undefined;
  guidance(botId?: string): string | undefined;
  validateDraft(
    action: string,
    draft: Json,
    botId?: string,
    openCards?: readonly { readonly id: string; readonly botId: string; readonly action: string; readonly draft: Json }[],
  ): string | undefined;
  needsPrepare(action: string, draft: Json): boolean;
  prepareCard(pending: PendingCard, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  connector(port: CardPort): (card: CardStart, signal: AbortSignal) => boolean;
  previewCard(card: Card): WatchSubject | undefined;
  hasHitTurn(turnId: string): boolean;
  drainPendingHits(): void;
  standingRuleActions(): readonly string[];
  liveWatches(botId?: string): readonly unknown[];
  view(): { readonly connection: { readonly state: 'none' | 'interrupted' | 'connected' | 'upgrade_needed' } };
  credentialsChanged(): Promise<void>;
  switchExportRefusal(): string | undefined;
  createDomain(): Promise<HostDomain<WatchMethods>>;
  close(): Promise<void>;
}

/** Optional factory passed via `HostCompositionOptions.watchPlugin` to compose Cloudflare price watches. */
export type HostWatchPluginFactory = (input: {
  readonly hostStorageRoot: string;
  readonly changed: () => void;
  readonly onEvent?: (event: HostBridgeEvent) => void;
  readonly cloudflareCli?: HostCloudflareCliProvisioning;
}) => Promise<HostWatchPlugin>;

function noWatchDomain(): Promise<HostDomain<WatchMethods>> {
  const unavailable = (): never => {
    throw new BridgeError('invalid_params', 'watch_unavailable: this build ships no watch Worker template');
  };
  return Promise.resolve({
    handlers: {
      'watch.view': params => {
        if (params != null) throw new BridgeError('invalid_params', 'watch.view takes no params');
        return null;
      },
      'watch.refresh': unavailable,
      'watch.login': unavailable,
      'watch.cancelLogin': unavailable,
      'watch.logout': unavailable,
      'watch.connect': unavailable,
      'watch.putSecret': unavailable,
      'watch.deleteSecret': unavailable,
      'watch.rotateInboxKey': unavailable,
      'watch.upgradeTemplate': unavailable,
      'watch.restoreWatches': unavailable,
      'watch.disconnect': unavailable,
      'watch.setState': unavailable,
    },
  });
}

/** What a domain composes from: the running Host and the layout and daemon configuration it runs with. */
export interface HostContext {
  readonly daemon: Daemon;
  readonly store: HostStore;
  readonly secrets: SecretStore<string>;
  readonly bindMobileRemoteStarter?: (start: (bridge: RemoteBridgeHost) => Promise<void>) => void;
  /** Late-bound guided remote-access onboarding service, bound by connect domain and read by K8 confirm cards. */
  readonly remoteOnboarding?: () => RemoteOnboardingService | undefined;
  readonly bindRemoteOnboarding?: (service: RemoteOnboardingService) => void;
  /** Active `listenLoopback` port; remote-onboarding fails closed if any tunnel attempts to target it. */
  readonly loopbackPort?: () => number | null;
  readonly connect?: ConnectOptions;
  readonly usage?: UsageOptions;
  /** Only these data producers can back verified finance cards. */
  readonly snapshotSources?: readonly SnapshotSource[];
  readonly productToolsets: ProductToolsetPolicy;
  readonly productToolsetSpecs: readonly ProductReservedToolsetSpec[];
  readonly extraMcpToolRules?: readonly HostMcpToolRule[];
  readonly resolveReadOperationEvidence?: (op: HostReadOperationDeclaration) => ReadOperationRuntimeEvidence | undefined;
  readonly mcpToolAuthorizer?: { bind(authorizer: HostMcpToolAuthorizer): void };
  readonly bindHeadlessRoutineHost?: (handle: HeadlessRoutineHostHandle) => void;
  /** The owner's answer to agents that run without asking: the daemon and K8 read it, `permissions.setRunWithoutAsking` saves it. */
  readonly runWithoutAsking: RunWithoutAskingStore;
  /** The owner's per-tool decisions every offer reads; `permissions.setToolDecision` replaces them. */
  readonly toolDecisions: ToolDecisionStore;
  readonly sdkHelperHost?: SdkHelperHostConfig;
  readonly toolConnections?: ToolConnections;
  readonly daemonConfig: DaemonConfig;
  /** The runtime adapters `composeHost` built for `createDaemonWithAdapters`, reused by on-demand auth probes. */
  readonly adapters: readonly RuntimeAdapter[];
  /** Device runtime capabilities, Turn admission, quota reads and reader session pinning for K8 (ADR-064, ADR-057). */
  readonly runtime: BotRuntimeAccess;
  /** Single `DaemonConfig.resolveOfferOptions` hook, bound once K8 opens so reader resource folders apply. */
  readonly offerOptions: { bind(resolver: NonNullable<DaemonConfig['resolveOfferOptions']>): void };
  /** Lossless runtime `tool_use` file-path sink, bound once K8 opens so topic file touches persist before egress coalescing. */
  readonly touchedFiles: { bind(recorder: TaskFileRecorder): void };
  /** Aborted when Host shutdown starts, before in-flight RPCs are drained, so long probes cancel promptly. */
  readonly shutdownSignal?: AbortSignal;
  readonly server: ByokServer;
  readonly storeDir: string;
  readonly hostStorageRoot: string;
  /** `HostCompositionOptions.reportsDir`: where Export problem report saves its file. */
  readonly reportsDir?: string;
  /** The server exists before any domain, so its deliveries wait until the k8 domain binds the consumers, once. */
  readonly consumers: { bind(consumers: ServerConsumers): void };
  /** The widget toolset's routes, when this Host has the toolset. They answer 503 until the k8 domain binds them. */
  readonly widgets?: { bind(handlers: WidgetToolsetHandlers): void };
  /** The pages toolset's routes, when this Host has the toolset. They answer 503 until the k8 domain binds them. */
  readonly pages?: Pick<ReturnType<typeof latePageRoute>, 'bind'>;
  /** The Outlook toolset's routes, when this Host has the toolset. They answer 503 until the k8 domain binds them. */
  readonly outlookTools?: { bind(handlers: OutlookToolsetHandlers): void };
  /** The plugin-check toolset's route, when configured. Answers 503 until the k8 domain binds it. */
  readonly pluginCheck?: Pick<ReturnType<typeof latePluginCheckRoute>, 'bind'>;
  /** The report extension points (ADR-056 D12), resolved once after `composeDomains` opens the Host store. */
  readonly reportExtensions: ReportExtensions;
  /** Optional pure-data read-only extension operation declarations (0.54 P0-0). */
  readonly readOperations?: readonly HostReadOperationDeclaration[];
  /** Optional pure-data report declarations (0.54 P0-0). */
  readonly reportDeclarations?: readonly HostReportDeclaration[];
  /** Optional pure-data confirmable action declarations (0.54 P0-0). */
  readonly confirmableActions?: readonly HostConfirmableActionDeclaration[];
  /** Optional product-supplied K8 `confirmable_action` branches and connectors. */
  readonly confirmableExtensions?: readonly ConfirmableExtension[];
  /** Optional fork methods `product.call` serves to the fork's own sidebar pages (#3290, ADR-0091 D2). */
  readonly productMethods?: readonly ProductMethodsExtension[];
  /** `thread.prepare`, bound by the k8 domain (#3291, ADR-0091 D1). */
  readonly conversationPrepare: LateConversationPrepare;
  /** The next-message switch, bound by the k8 domain and applied by the settings domain. */
  readonly nextPrompt: LateNextPrompt;
  /** Optional clock override for deterministic headless testing (defaults to `Date.now`). */
  readonly now?: () => number;
  /** A domain's views changed: the Host pushes its state again, so main hints the renderer to pull. */
  changed(): void;
  /** The live revision of a draft followed by the conversation view. */
  onDraft?(draft: DraftUpdate): void;
  onEvent?(event: HostBridgeEvent): void;
  readonly cliConnectors: CliConnectors;
  /** The keys store's profiles: the keys domain reports custody receipts, the k8 domain builds its catalog from them. */
  readonly profiles: ProviderProfiles;
  readonly mcpToolsets: McpToolsetsController;
  readonly skills: SkillsController;
  readonly plugins: PluginsService;
  /** The external operations (ADR-058): the k8 domain binds K8 and the store to them, the effects domain serves their views. */
  readonly effects: EffectsService;
  /** Watches (ADR-059), when this build composes the watch plugin: the k8 domain binds K8 to them, the watch domain serves them. */
  readonly watches?: HostWatchPlugin;
  readonly google?: GoogleConnection;
  readonly drive?: DriveArtifacts;
  readonly microsoft?: MicrosoftConnection;
  readonly onedrive?: OneDriveArtifacts;
  readonly outlook?: Outlook;
  readonly notion: NotionService;
  readonly wechat: WechatService;
  readonly dingtalkRobot: DingtalkRobotService;
  readonly wecomRobot: WecomRobotService;
  readonly imPush: ImPushOutbox;
  readonly autoSave?: ReportAutoSave;
  /** The k8 domain binds each task's Bot and Turn, the activity domain the tasks' pending approvals. */
  readonly tasks: TaskLinks;
  /** The k8 domain owns provider configuration in its ledger; the settings domain exposes it on the bridge. */
  readonly providers: LateProviders;
  /** Single serialized writer for `permissions.json` shared by `permissions.*` and `activity.approve({ always: true })`. */
  readonly permissionsController: PermissionsController;
  /** Single owner-side service for standing auto-confirm rules (ADR-0084) shared by `rules.*`, K8, and `thread.decideCard`. */
  readonly standingRules: StandingRulesService;
}

/** One domain on the Host: a handler for each of its methods that main does not answer, and what it closes before the daemon stops. */
export interface HostDomain<M extends MethodTable<M>> {
  readonly handlers: MethodHandlers<Omit<M, MainMethod>>;
  /** Runs after every domain call in flight has settled; no new call reaches the domain once shutdown began. */
  close?(): Promise<void>;
}

/** The composed domains: one handler per domain method, closed in reverse order of creation. */
export interface ComposedDomains {
  readonly handlers: MethodHandlers<Omit<HostMethods, 'status'>>;
  close(): Promise<void>;
}

/** Closes every domain, last created first; then throws the first failure, or all of them. */
async function closeAll(domains: readonly { close?(): Promise<void> }[]): Promise<void> {
  const failures: unknown[] = [];
  for (const domain of [...domains].reverse()) {
    try {
      await domain.close?.();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Bridge domains failed to close');
}

/**
 * Creates every domain in order. A domain that fails to start closes the ones
 * before it, then the failure propagates. A method two domains answer, or a
 * Host handler for a method main answers, refuses the composition.
 */
type OAuthConnectors = Pick<HostContext, 'google' | 'drive' | 'microsoft' | 'onedrive' | 'outlook'>;

export async function composeDomains(
  host: Omit<HostContext, 'profiles' | 'tasks' | 'providers' | 'store' | 'cliConnectors' | 'notion' | 'wechat' | 'dingtalkRobot' | 'wecomRobot' | 'imPush' | 'autoSave' | 'standingRules' | 'reportExtensions' | 'conversationPrepare' | 'nextPrompt' | keyof OAuthConnectors>
    & { readonly reportExtensions: ReportExtensionsFactory },
  notionOptions: Omit<ConstructorParameters<typeof NotionService>[0], 'store' | 'changed' | 'shutdownSignal' | 'onConnected' | 'renderBlockMarkdown'>,
  wechatOptions: Omit<ConstructorParameters<typeof WechatService>[0], 'store' | 'changed' | 'shutdownSignal'>,
  dingtalkRobotOptions: Omit<ConstructorParameters<typeof DingtalkRobotService>[0], 'stateFile' | 'outbox' | 'changed' | 'shutdownSignal' | 'now'>,
  wecomRobotOptions: Omit<ConstructorParameters<typeof WecomRobotService>[0], 'stateFile' | 'outbox' | 'changed' | 'shutdownSignal' | 'now'>,
  createConnectors: (store: HostStore) => OAuthConnectors,
): Promise<ComposedDomains> {
  const storeFile = path.join(host.hostStorageRoot, 'host', 'store.sqlite');
  let store: HostStore;
  try {
    store = HostStore.open(storeFile, host.now);
  } catch (error) {
    // Schema 19 opens fail-closed without mutating existing stores; propagate format refusals as HostStoreRefusedError.
    if (error instanceof StoreFormatError) throw new HostStoreRefusedError(hostStoreRefusal(path.resolve(storeFile), error));
    throw error;
  }
  const opened: { close?(): Promise<void> }[] = [{ close: async () => store.close() }];
  let autoSave: ReportAutoSave | undefined;
  try {
    const reportExtensions = host.reportExtensions(store);
    const imPush = new ImPushOutbox({
      file: path.join(host.hostStorageRoot, 'host', 'im-push-outbox.json'),
      changed: host.changed,
      ...(host.now === undefined ? {} : { now: host.now }),
      ...(host.shutdownSignal === undefined ? {} : { shutdownSignal: host.shutdownSignal }),
    });
    await imPush.open();
    opened.push({ close: () => imPush.close() });
    const cliConnectors = createCliConnectors(
      host.hostStorageRoot, store, host.onEvent, host.shutdownSignal, id => autoSave?.trigger(id),
      async id => {
        if (id === 'feishu') await imPush.revokeChannelRoutes('feishu');
      },
    );
    const dingtalkRobot = new DingtalkRobotService({
      ...dingtalkRobotOptions,
      stateFile: path.join(host.hostStorageRoot, 'host', 'dingtalk-robot.json'),
      outbox: imPush,
      changed: host.changed,
      ...(host.now === undefined ? {} : { now: host.now }),
      ...(host.shutdownSignal === undefined ? {} : { shutdownSignal: host.shutdownSignal }),
    });
    await dingtalkRobot.open();
    opened.push({ close: () => dingtalkRobot.close() });
    const wecomRobot = new WecomRobotService({
      ...wecomRobotOptions,
      stateFile: path.join(host.hostStorageRoot, 'host', 'wecom-robot.json'),
      outbox: imPush,
      changed: host.changed,
      ...(host.now === undefined ? {} : { now: host.now }),
      ...(host.shutdownSignal === undefined ? {} : { shutdownSignal: host.shutdownSignal }),
    });
    await wecomRobot.open();
    opened.push({ close: () => wecomRobot.close() });
    const notion = new NotionService({
      ...notionOptions, store, changed: host.changed,
      ...(reportExtensions.renderBlockMarkdown === undefined ? {} : { renderBlockMarkdown: reportExtensions.renderBlockMarkdown }),
      ...(host.shutdownSignal === undefined ? {} : { shutdownSignal: host.shutdownSignal }),
      onConnected: () => autoSave?.trigger('notion'),
    });
    const wechat = new WechatService({
      ...wechatOptions, store, changed: host.changed,
      ...(host.shutdownSignal === undefined ? {} : { shutdownSignal: host.shutdownSignal }),
    });
    opened.push({ close: () => wechat.close() });
    autoSave = createReportAutoSave({
      store, notion, cliConnectors, changed: host.changed,
      ...(reportExtensions.renderBlockMarkdown === undefined ? {} : { renderBlockMarkdown: reportExtensions.renderBlockMarkdown }),
      ...(host.shutdownSignal === undefined ? {} : { shutdownSignal: host.shutdownSignal }),
    });
    const runners = autoSave;
    opened.push({ close: () => runners.close() });
    const context: HostContext = {
      ...host,
      ...createConnectors(store),
      reportExtensions,
      store,
      cliConnectors,
      notion,
      wechat,
      dingtalkRobot,
      wecomRobot,
      imPush,
      autoSave,
      profiles: new ProviderProfiles(keysDbPath(host.hostStorageRoot)),
      tasks: new TaskLinks(),
      providers: new LateProviders(),
      conversationPrepare: new LateConversationPrepare(),
      nextPrompt: new LateNextPrompt(),
      standingRules: new StandingRulesService(store, host.changed, host.watches?.standingRuleActions()),
    };
    const open = async <M extends MethodTable<M>>(create: (context: HostContext) => Promise<HostDomain<M>>) => {
      const domain = await create(context);
      opened.push(domain);
      return domain.handlers;
    };
    const handlers: ComposedDomains['handlers'] = joinHandlers(
      await open(createCliConnectorDomain),
      await open(createK8Domain),
      await open(createActivityDomain),
      await open(createSettingsDomain),
      await open(createKeysDomain),
      await open(createEffectsDomain),
      await open(ctx => ctx.watches ? ctx.watches.createDomain() : noWatchDomain()),
      await open(createGoogleDomain),
      await open(createDriveDomain),
      await open(createMicrosoftDomain),
      await open(createOneDriveDomain),
      await open(createConnectDomain),
      await open(createUsageDomain),
      await open(createPermissionsDomain),
      await open(createRulesDomain),
      await open(createAgentsDomain),
      await open(createToolsDomain),
      await open(createPluginsDomain),
      await open(createBrowserDomain),
      await open(createProductDomain),
      await open(async ({ notion }) => createNotionDomain(notion)),
      await open(async ({ wechat }) => createWechatDomain(wechat)),
      await open(async ({ dingtalkRobot }) => createDingtalkRobotDomain(dingtalkRobot)),
      await open(async ({ wecomRobot }) => createWecomRobotDomain(wecomRobot)),
      await open(async ({ imPush, cliConnectors, dingtalkRobot, wecomRobot }) => createImPushDomain(
        imPush,
        channel => {
          if (channel === 'feishu') return createFeishuPushChannel(cliConnectors.feishu);
          if (channel === 'dingtalk_robot') {
            return {
              resolveTarget: async () => dingtalkRobot.ownerStaffId(),
              port: dingtalkRobot.pushPort(),
            };
          }
          if (channel === 'wecom_robot') {
            return {
              resolveTarget: async () => wecomRobot.ownerUserId(),
              port: wecomRobot.pushPort(),
            };
          }
          return undefined;
        },
        channel => {
          if (channel === 'wecom_robot') wecomRobot.ensureCanEnablePushRoute();
        },
      )),
    );
    const misplaced = MAIN_METHODS.find(name => Object.hasOwn(handlers, name));
    if (misplaced) throw new Error(`Bridge method ${misplaced} is answered by main, not the Host`);
    runners.triggerAll();
    return { handlers, close: () => closeAll(opened) };
  } catch (error) {
    await closeAll(opened);
    throw error;
  }
}
