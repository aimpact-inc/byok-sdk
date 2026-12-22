/**
 * The Host side of the board, bot and thread bridge domains (`src/bridge/domains/{board,bot,thread}.ts`, #2711): one K8
 * conversation answers all three. Owned by A2b #1806; handlers by A3 #1807.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import path from 'node:path';
import type { BotCollaboration, ProviderConfiguration } from '@byok-sdk/bot-collaboration';
import { autonomyOf, stateOf, turnForIntent, turnIntentKey, wouldDoRows, type DraftChoices } from '@byok-sdk/bot-collaboration/host-kit';
import type { RuntimeModelEntry } from '@byok-sdk/client/adapters';
import { mergeModelProfile } from '@byok-sdk/protocol';
import { occurrenceIntentKey } from '@byok-sdk/server/execution-core';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import brand from '../../../brand.config.ts';
import type { BoardMethods } from '../../bridge/domains/board.ts';
import type { BotMethods } from '../../bridge/domains/bot.ts';
import type { ExtensionMethods } from '../../bridge/domains/extension.ts';
import type { GroupMethods } from '../../bridge/domains/group.ts';
import type { TopicMethods } from '../../bridge/domains/topic.ts';
import type { RoutineMethods } from '../../bridge/domains/routine.ts';
import type { ThreadMethods } from '../../bridge/domains/thread.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { EFFECTS_READER_TOOLSET_IDS } from '../../effects/protocol.ts';
import { agentHomesDir } from '../../recovery/stores.ts';
import { executionCatalog } from '../conversation/catalog.ts';
import { createBotConnector, createBotDraftChoices } from '../conversation/create-bot.ts';
import { ConversationService } from '../conversation/service.ts';
import type { HostDomain, HostContext } from '../domains.ts';
import { composeReport, genUiRuntimeOf, patchReport, readReport, ReportService } from '../reports/service.ts';
import { dreamingOption, settingsFile, settingsStore } from '../settings/store.ts';
import type { ProviderExhaustionView, ProviderModelView, ProviderQuotaSummary, ProvidersView } from '../settings/types.ts';
import { autonomyParams, autonomyView } from '../autonomy/view.ts';
import { CLI_CONNECTORS } from '../../bridge/domains/cli-connectors.ts';
import type { BotConnectorView } from '../../bridge/domains/bot.ts';
import { isAutoSaveService } from '../connectors/auto-save.ts';
import {
  checkConnectorSwitch, connectorsParams, connectorsView, driveConnection, MICROSOFT_CONNECTORS, microsoftConnection, notionConnection,
  setConnectorParams,
} from '../connectors/view.ts';
import { ConflictChecker } from '../groups/conflict-check.ts';
import { TopicService } from '../groups/service.ts';
import { budgetParams, groupProfile, idParam, pinParams, similarParams, topicPost } from '../groups/view.ts';
import {
  extensionDryRunParams, RoutineAuthorizationService, routineDryRunParams, routineGrantsParams, setRoutineGrantParams,
} from '../routines/grants.ts';
import { lifecycleParams, routineViews } from '../routines/view.ts';
import { BotResources } from '../resources/service.ts';
import type { BotPluginToolset } from '../plugins/types.ts';
import type { BotRow } from '../store/types.ts';
import { StoreConflictError } from '../store/store.ts';
import { OUTLOOK_AGENDA_ROUTE, OUTLOOK_CREATE_DRAFT_ROUTE } from '../outlook/protocol.ts';
import { OutlookService } from '../outlook/service.ts';
import { PAGE_CREATE_ROUTE, PAGE_READ_ROUTE, PAGE_UPDATE_ROUTE } from '../pages/protocol.ts';
import { PageService } from '../pages/service.ts';
import { CreatorService, serverCreatorAuthorizer } from '../creator/service.ts';
import { REPORT_PATCH_ROUTE, REPORT_READ_ROUTE, REPORT_ROUTE, WIDGET_ROUTE } from '../widgets/protocol.ts';
import { WidgetService } from '../widgets/service.ts';
import { Conversation, routineTimeZones, validateConfirmableExtensions } from './conversation.ts';

/**
 * The Bot whose K8 Turn an offer runs, under the agent the offer names; undefined for every other task, such as a
 * dream, which runs without the Bot's toolsets.
 */
function turnBotOf(bot: BotCollaboration, offer: { readonly taskId: string; readonly agentRef: { readonly agentId: string } }): string | undefined {
  const snapshot = bot.ledger.snapshot();
  const intent = Object.values(snapshot.intents).find(row => row.taskId === offer.taskId);
  if (intent === undefined || intent.execution.payload.agentRef.agentId !== offer.agentRef.agentId) return undefined;
  const turn = turnForIntent(stateOf(snapshot.application).turns, intent.key);
  return turn?.botId === offer.agentRef.agentId ? turn.botId : undefined;
}

/**
 * Opens the K8 conversation on this device's catalog, then binds the server's consumers to it. The
 * catalog takes the Host's composed runtime adapters and the keys profiles read at Host start, and is rebuilt on every
 * custody receipt (`ProviderProfiles`).
 * Closing first drains the widget calls, then ends the external-operation sessions, then closes the conversation (and its K8 ledger) before domain composition closes the store; the daemon stops after every domain closed.
 */
export async function createK8Domain(context: HostContext): Promise<HostDomain<BoardMethods & BotMethods & ThreadMethods & RoutineMethods & ExtensionMethods & GroupMethods & TopicMethods>> {
  const { deviceId } = context.daemon.status();
  if (deviceId === undefined) throw new Error('The daemon has no device id after start');
  const hostDir = path.join(context.hostStorageRoot, 'host');
  const store = context.store;
  const now = () => (context.now ? context.now() : Date.now());
  const confirmableExtensions = context.confirmableExtensions ?? [];
  // Fail closed before opening K8 if any custom confirmable action collides or duplicates.
  validateConfirmableExtensions(confirmableExtensions);
  const extraGuidance = confirmableExtensions
    .map(extension => extension.guidance)
    .filter((guidance): guidance is string => typeof guidance === 'string' && guidance.trim() !== '');
  // The next-message switch (owner 2026-12-18): read at start, then applied by the settings domain on each change.
  let nextPrompt = false;
  let profiles: Parameters<typeof executionCatalog>[3] = [];
  const catalogOf = () =>
    executionCatalog(
      brand, deviceId, context.adapters, profiles,
      context.mcpToolsets.reservedIds.filter(id => !(EFFECTS_READER_TOOLSET_IDS as readonly string[]).includes(id)),
      { remoteSetup: context.remoteOnboarding !== undefined, nextPrompt, ...(extraGuidance.length === 0 ? {} : { extraGuidance }) },
    );
  let catalog: ReturnType<typeof executionCatalog>;
  let opened: Conversation | undefined;
  let conversation: Conversation;
  let closed = false;
  const effects = context.effects;
  const { watches, google, microsoft } = context;
  const toolsets = context.mcpToolsets;
  const skills = context.skills;
  // ADR-043 revised: Bot resource folders stay in the Host store and reach executor reader Turns through K8 `resolveOfferOptions`.
  const resources = new BotResources({
    store, hostStorageRoot: context.hostStorageRoot,
    supports: botId => {
      const model = store.bots().find(bot => bot.id === botId)?.model;
      return catalog.choices.some(choice => choice.id === model && choice.resources);
    },
  });
  // #3400: the plugin toolsets a Bot's Turns get: those its installed plugins chose it for, while it is listed and its
  // model takes toolsets. The same choice is the plugin authorizer's on every call.
  const pluginToolsetsOf = (bot: Pick<BotRow, 'id' | 'model' | 'archived'>): readonly BotPluginToolset[] =>
    bot.archived || !catalog.choices.some(choice => choice.id === bot.model && choice.mcpToolsets) ? [] : context.plugins.botToolsets(bot.id);
  // ADR-059 D14: the connection is device-wide; the Bots that may use it are the store's switches.
  const watchOptions = watches?.k8Options(() => store.connectorBots('cloudflare'));
  // ADR-0080: a Bot's new reply may call another Bot into a topic; the scan starts once the posts left over are given again.
  const topics = new TopicService({ store, conversation: () => conversation, changed: context.changed });
  const conflicts = new ConflictChecker({
    store, conversation: () => conversation, runtime: context.runtime, changed: context.changed,
  });
  let topicsLive = false;
  const changed = () => {
    context.changed();
    if (topicsLive) topics.scan();
  };
  const reportExtensions = context.reportExtensions;
  const genui = genUiRuntimeOf(reportExtensions);
  // #3408: the Creator answers from the same gen-ui runtime this conversation renders with, and checks drafts with the
  // plugin GenUI checks the plugin loader uses; #3409: a task's drafts
  // belong to its Turn's thread. #3410: it exists before K8 opens, so a thread that closed before a restart still has its
  // Creator session reclaimed when K8 settles at open; live preview reads go through the installed toolsets' gateway.
  const creator = new CreatorService({
    authorize: serverCreatorAuthorizer(context.server, context.daemonConfig.serverUrl),
    callerOf: ({ taskId, agentRef }) => conversation.widgetCaller(taskId, agentRef),
    genui,
    genUi: context.pluginGenUi,
    facts: {
      productId: context.daemonConfig.productId,
      hostStorageRoot: context.hostStorageRoot,
      reservedSkillIds: () => skills.verifiedSkills().map(skill => skill.id),
      reservedToolsetIds: () => toolsets.reservedPluginToolsetNames(),
      reservedReportKinds: (context.reportDeclarations ?? []).map(declaration => declaration.kind),
    },
    connectLive: (toolset, lineageId, signal) => context.plugins.toolsets.connectPreview(toolset, lineageId, signal),
    // #3412: a draft is offered to the person for install, and Creator's steps are counted, through the plugins.
    plugins: context.plugins.creator,
    now,
    shutdownSignal: context.shutdownSignal,
  });
  // Bound before K8 opens: a `create_bot` card K8 recovers checks its selection against the plugin toolsets the new Bot
  // gets. `active` is read only by a change in Settings, which the person makes once the Host is open.
  toolsets.bindPolicy({
    bots: () => store.bots(),
    active: () => conversation.activeToolsetUses(),
    pluginToolsets: botId => context.plugins.botToolsets(botId).map(({ id }) => id),
  });
  try {
    // The dreaming setting applies from this start on; a damaged settings file stops the Host here.
    const settings = await settingsStore(settingsFile(context.hostStorageRoot)).read();
    nextPrompt = settings.nextPrompt.enabled;
    profiles = await context.profiles.load();
    catalog = catalogOf();
    store.syncDefaultToolsets(toolsets.defaultToolsetIds, toolsets.selectableProductIds);
    conversation = opened = await Conversation.open({
      server: context.server, turnUsageSink: context.usage?.turnUsageSink, productId: context.daemonConfig.productId, ledgerFile: path.join(hostDir, 'k8.sqlite'), store,
      execution: catalog.execution, models: catalog.models, dreaming: dreamingOption(settings.dreaming),
      runtime: context.runtime,
      resourceFolders: botId => resources.folders(botId),
      onBotCreated: bot => context.offerOptions.bind(offer => {
        const options = bot.resolveOfferOptions(offer);
        // #3400: a Bot's Turn gets the plugin toolsets chosen for it, read again from the published generation for
        // every offer; they are never copied into its profile or its Turn.
        const botId = turnBotOf(bot, offer);
        const row = botId === undefined ? undefined : store.bots().find(candidate => candidate.id === botId);
        const toolsets = row === undefined ? [] : pluginToolsetsOf(row).map(({ id }) => id);
        return toolsets.length === 0 ? options : { ...options, toolsets };
      }),
      changed,
      timeZones: routineTimeZones(),
      draftChoices: botId => {
        const merged: Record<string, Readonly<Record<string, readonly string[]>>> = {
          ...createBotDraftChoices({
            models: catalog.choices.map(choice => choice.id),
            tools: toolsets.botToolsetIds(),
            skills: skills.verifiedSkills().map(skill => skill.id),
          }),
        };
        for (const extension of confirmableExtensions) {
          if (extension.draftChoices === undefined) continue;
          const allowed = new Set(extension.branches.map(branch => branch.action));
          for (const [action, fields] of Object.entries(extension.draftChoices(botId))) {
            if (!allowed.has(action)) {
              throw new Error(`Confirmable extension returned draftChoices for undeclared action ${JSON.stringify(action)}`);
            }
            merged[action] = fields;
          }
        }
        return merged as DraftChoices;
      },
      botCreator: (port, live) => createBotConnector({
        store,
        models: () => catalog.choices,
        toolsets,
        defaultToolsets: toolsets.defaultToolsetIds,
        skills,
        hasResources: botId => resources.has(botId),
        changed: context.changed,
        closed: () => closed,
        newBotId: randomUUID,
      }, port, live),
      standingRules: context.standingRules,
      creator: creator.conversation,
      ...(context.remoteOnboarding === undefined ? {} : { remoteOnboarding: context.remoteOnboarding }),
      ...(confirmableExtensions.length === 0 ? {} : {
        confirmableExtensions: confirmableExtensions.map(extension => ({
          extensionId: extension.extensionId,
          branches: extension.branches,
          preview: extension.preview,
          ...(extension.validateDraft === undefined ? {} : { validateDraft: extension.validateDraft }),
          ...(extension.checkBeforeConfirm === undefined ? {} : { checkBeforeConfirm: extension.checkBeforeConfirm }),
          connector: port => extension.connector({
            store,
            port,
            cliConnectors: context.cliConnectors,
            notion: context.notion,
            changed: context.changed,
            closed: () => closed,
            now,
          }),
        })),
      }),
      ...(context.now === undefined ? {} : { now: context.now }),
      ...(watches ? { watches: {
        options: watchOptions!, connected: () => watches.connected(), confirmable: () => watches.confirmable(),
        connector: port => watches.connector(port),
      } } : {}),
    });
    context.touchedFiles.bind((taskId, paths) => conversation.recordTaskFiles(taskId, paths));
    await effects.bind({
      store,
      daemon: context.daemon,
      server: context.server,
      serverUrl: context.daemonConfig.serverUrl,
      activeTurn: (taskId, agentRef) => conversation.widgetCaller(taskId, agentRef).activeTurn(),
      threadTitle: threadId => conversation.bot.snapshot().threads[threadId]?.title ?? null,
      askPerson: (task, reason) => conversation.bot.askFromTask(task, reason),
    }, store.bots().filter(bot => bot.archived).map(bot => bot.id));
    // ADR-059 D6: the inbox reader starts once K8 can commit what it reads.
    await watches?.bind({
      recordWatchHits: (bindingId, hits) => conversation.bot.recordWatchHits(bindingId, hits),
      watchRows: () => conversation.bot.watchRows(),
      setWatchState: (watchId, state) => conversation.bot.setWatchState(watchId, state),
      watchCard: cardId => {
        const card = conversation.bot.snapshot().cards[cardId];
        return card?.watch && { watchId: card.watch.watchId, version: card.watch.version, config: card.watch.config as never, state: card.watch.state };
      },
      hitTurns: threadId => Object.values(conversation.bot.snapshot().turns).filter(turn => turn.source === 'watch' && turn.threadId === threadId).length,
      offerChanged: () => conversation.offerChanged(),
    });
  } catch (error) {
    await watches?.close();
    await effects.close();
    await opened?.close();
    await creator.close();
    throw error;
  }
  await topics.recover();
  await topics.sweepStaleTopics();
  topics.startSweep();
  topicsLive = true;
  conflicts.start();
  skills.bindPolicy({
    bots: () => store.bots(),
    active: () => conversation.activeSkillUses(),
  });
  const service = new ConversationService({
    conversation, store, server: context.server, brand, models: () => catalog.choices, providers: () => catalog.providers, changed: context.changed,
    onDraft: context.onDraft,
    defaultToolsets: toolsets.defaultToolsetIds,
    agentHomes: agentHomesDir(context), checkToolsets: (ids, revision, botId) => toolsets.checkBotToolsets(ids, revision, botId),
    pendingApprovals: () => context.tasks.approvals(), archived: botId => effects.botArchived(botId),
    desktopQueueReason: threadId => effects.desktopQueueReason({ threadId }),
    hasResources: botId => resources.has(botId),
    deviceName: hostname().replace(/\.local$/i, ''),
    watchFacts: watchOptions ? () => watchOptions.facts() : undefined,
    toolLabels: () => new Map([
      ...toolsets.botToolsetIds().map(id => [id, id] as const),
      ...context.productToolsets.rows.map(row => [row.id, row.label] as const),
    ]),
    skillLabels: () => new Map(skills.verifiedSkills().map(skill => [skill.id, skill.label] as const)),
    genui,
    pluginToolviews: context.pluginSlots,
    pluginToolsets: pluginToolsetsOf,
    topicNeedsYou: () => topics.needsYou(),
    standingRules: context.standingRules,
    ...(confirmableExtensions.length === 0 ? {} : { confirmableExtensions }),
  });
  // #3406: a plugin tool result came in, or a publish switched the plugin cards.
  const unwatchPluginSlots = context.pluginSlots.onChange(() => service.changed());
  // ADR-064 D6: each composer's model gets its facts from the runtime's own model list, read in the background
  // (the adapter caches it); until then a model shows no listed facts. A read that fails or finds the runtime signed
  // out is tried again on a later view, at most once a minute, so signing in brings the choices without a Host
  // restart. A list that was read is read again on a view at most every 5 minutes, so a model the runtime enables
  // later (after a CLI upgrade, a plan change) comes back without a restart; the old list serves meanwhile.
  const modelLists = new Map<string, readonly RuntimeModelEntry[]>();
  const modelReads = new Map<string, { pending: boolean; failedAt?: number; readAt?: number }>();
  const MODEL_RETRY_MS = 60_000;
  const MODEL_REFRESH_MS = 300_000;
  const readModelLists = () => {
    for (const adapter of context.adapters) {
      const runtime = adapter.descriptor.id;
      if (!adapter.listModels) continue;
      const read = modelReads.get(runtime);
      const currentTime = now();
      if (read?.pending === true || (read?.failedAt !== undefined && currentTime - read.failedAt < MODEL_RETRY_MS)
        || (read?.readAt !== undefined && currentTime - read.readAt < MODEL_REFRESH_MS)) continue;
      modelReads.set(runtime, { ...read, pending: true });
      void (async () => {
        try {
          const listed = await adapter.listModels!({ signal: AbortSignal.timeout(30_000) });
          if (listed.kind === 'ok') {
            const changed = JSON.stringify(modelLists.get(runtime)) !== JSON.stringify(listed.models);
            modelLists.set(runtime, listed.models);
            modelReads.set(runtime, { pending: false, readAt: now() });
            if (changed) context.changed();
            return;
          }
        } catch {
          // An unreadable list keeps the last one read (or none) until the next try.
        }
        modelReads.set(runtime, { ...modelReads.get(runtime), pending: false, failedAt: now() });
      })();
    }
  };
  const providersView = (): ProvidersView => {
    readModelLists();
    const currentTime = now();
    const state = conversation.bot.snapshot();
    const configuration: ProviderConfiguration = state.providers?.configuration ?? {};
    const usage = state.providers?.usage ?? {};
    const activeExhausted: ProviderExhaustionView[] = Object.values(state.providers?.exhausted ?? {})
      .filter(mark => mark.until > currentTime)
      .map(mark => ({
        deviceId: mark.deviceId,
        provider: mark.provider,
        until: mark.until,
        turnId: mark.turnId,
        ...(mark.scope === undefined ? {} : { scope: mark.scope }),
      }));
    const exhaustedByKey = new Map(activeExhausted.filter(mark => mark.deviceId === deviceId).map(mark => [mark.provider, mark] as const));
    const models: ProviderModelView[] = [...catalog.choices, ...catalog.providers].map(choice => {
      // `choices` and `providers` are the catalog's own rows: each has its template.
      const template = catalog.models[choice.id]!;
      const { target } = template.payload;
      const selection = target.lane === 'harness' ? target.selection : undefined;
      // The row's model in its runtime's list, matched as the Claude launcher pins one: native id first, then resolved
      // id; the runtime's default for a device-default row. A key-profile row names no listed model.
      const listed = selection?.mode === 'subscription' || selection?.mode === 'device-default' ? modelLists.get(choice.runtime) : undefined;
      const model = selection?.mode === 'subscription'
        ? listed?.find(entry => entry.id === selection.modelId) ?? listed?.find(entry => entry.resolvedId === selection.modelId)
        : listed?.find(entry => entry.default === true || entry.id === 'default');
      const modelUnavailable = listed === undefined ? undefined : model === undefined ? 'not_listed' : model.disabled?.reason;
      const nativeDefault = choice.id === choice.runtime && context.runtime.defaultAccountSubscription?.(deviceId, choice.runtime) === false;
      const descriptor = context.runtime.describe(deviceId, choice.runtime);
      const executor = descriptor?.readerResourceFolders === true
        && descriptor.capabilities.resume === true
        && descriptor.capabilities.durableLane !== true;
      const overlay = configuration.overlays && Object.hasOwn(configuration.overlays, choice.id) ? configuration.overlays[choice.id] : undefined;
      const effective = mergeModelProfile(template.logicalModelId, overlay);
      const rawUsage = nativeDefault ? undefined : usage[hash([deviceId, choice.runtime])];
      const quota: ProviderQuotaSummary | undefined = rawUsage === undefined ? undefined : rawUsage.kind === 'available'
        ? {
          kind: 'available',
          readAt: rawUsage.readAt,
          rateLimited: rawUsage.rateLimited,
          windows: rawUsage.windows.map(window => ({
            usedRatio: window.usedRatio,
            ...(window.scope === undefined ? {} : { scope: window.scope }),
            ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
          })),
        }
        : { kind: rawUsage.kind, readAt: rawUsage.readAt };
      const exhausted = exhaustedByKey.get(choice.id);
      return {
        id: choice.id,
        label: choice.label,
        runtime: choice.runtime,
        ...(template.logicalModelId === undefined ? {} : { logicalModelId: template.logicalModelId }),
        ...(descriptor?.coordinator === undefined ? {} : { coordinator: descriptor.coordinator }),
        executor,
        effort: !nativeDefault && descriptor?.supportsEffort === true,
        ...(!nativeDefault && descriptor?.supportsEffort === true && model?.effortLevels?.length ? { effortLevels: model.effortLevels } : {}),
        ...(model?.displayName === undefined ? {} : { modelName: model.displayName }),
        ...(modelUnavailable === undefined ? {} : { modelUnavailable }),
        admitted: context.runtime.turnAdmitted(template),
        keyProfile: choice.keyProfile,
        effective,
        ...(quota === undefined ? {} : { quota }),
        ...(exhausted === undefined ? {} : { exhausted }),
      };
    });
    return { deviceId, configuration, models, exhausted: activeExhausted };
  };
  context.providers.bind({
    view: providersView,
    setConfiguration: async configuration => {
      try {
        await conversation.setProviderConfiguration(configuration);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Invalid coordinator model:')) {
          throw new BridgeError('invalid_params', `invalid_coordinator_model: ${error.message}`);
        }
        if (error instanceof Error && error.message.startsWith('Invalid thread model')) {
          throw new BridgeError('invalid_params', `invalid_thread_model: ${error.message}`);
        }
        throw error;
      }
      service.changed();
      return providersView();
    },
    clearExhaustion: async (targetDeviceId, provider) => {
      await conversation.clearProviderExhaustion(targetDeviceId, provider);
      service.changed();
      return providersView();
    },
  });
  context.tasks.bindOwners(taskIds => conversation.taskOwners(taskIds));
  context.tasks.bindApprovalResolved(decision => {
    if (conversation.recordToolApprovalDecision(decision)) context.changed();
  });
  // One rebuild at a time, each from the latest profiles and switch, so a slower one never lands last with older inputs.
  let rebuilding: Promise<unknown> = Promise.resolve();
  const recatalog = () => {
    const done = rebuilding.catch(() => undefined).then(async () => {
      const next = catalogOf();
      await conversation.setModels(next.models);
      catalog = next;
      service.changed();
    });
    rebuilding = done;
    return done;
  };
  const unsubscribe = context.profiles.subscribe(async next => {
    profiles = next;
    await recatalog();
  });
  context.nextPrompt.bind(async enabled => {
    nextPrompt = enabled;
    await recatalog();
  });
  context.consumers.bind({
    consume: async (wake, signal) => {
      await conversation.consume(wake, signal);
      service.changed();
    },
    consumeMessage: async input => {
      const result = await conversation.consumeMessage(input);
      service.changed();
      return result;
    },
  });
  const connectorConnections = async (botId: string): Promise<readonly Omit<BotConnectorView, 'enabled'>[]> => {
    const cli = await Promise.all(CLI_CONNECTORS.map(async id => ({
      id, connection: await context.cliConnectors[id].view().then(view => view.state, () => 'interrupted' as const),
      watches: 0,
    })));
    return [
      ...(watches ? [{ id: 'cloudflare' as const, connection: watches.view().connection.state, watches: conversation.bot.liveWatches(botId).length }] : []),
      ...(google ? [{ id: 'google_drive' as const, connection: driveConnection(google.view()), watches: 0 }] : []),
      ...(microsoft ? MICROSOFT_CONNECTORS.map(id => ({ id, connection: microsoftConnection(microsoft.view(), id), watches: 0 })) : []),
      { id: 'notion' as const, connection: notionConnection(await context.notion.view()), watches: 0 },
      ...cli,
    ];
  };
  const reportChanged = () => context.autoSave?.triggerAll();
  const reports = new ReportService({
    store, extensions: reportExtensions,
    changed: () => {
      service.changed();
      reportChanged();
    },
  });
  const widgetAssemblies = reportExtensions.widgetAssembly === undefined ? [] : [reportExtensions.widgetAssembly];
  const widgets = new WidgetService({
    snapshotSources: context.snapshotSources,
    server: context.server, serverUrl: context.daemonConfig.serverUrl, conversation, store, changed: () => service.changed(),
    genui,
    widgetAssemblies,
    composeReport: (args, caller) => {
      const result = composeReport(args, caller, reportExtensions);
      if (result.ok) reportChanged();
      return result;
    },
    patchReport: (args, caller) => {
      const result = patchReport(args, caller, reportExtensions);
      if (result.ok) reportChanged();
      return result;
    },
    readReport: (args, caller) => readReport(args, caller, store, reportExtensions),
    daemon: context.daemon, shutdownSignal: context.shutdownSignal,
  });
  context.widgets?.bind({
    [WIDGET_ROUTE]: widgets.handle, [REPORT_ROUTE]: widgets.compose, [REPORT_PATCH_ROUTE]: widgets.patch, [REPORT_READ_ROUTE]: widgets.read,
  });
  const pages = new PageService({
    server: context.server,
    serverUrl: context.daemonConfig.serverUrl,
    hostStorageRoot: context.hostStorageRoot,
    hostInfo: {
      name: context.daemonConfig.productName,
      version: context.daemonConfig.localAgentRelease?.version ?? '1',
    },
    callerOf: (taskId, agentRef) => conversation.widgetCaller(taskId, agentRef),
    store,
    changed: () => service.changed(),
    shutdownSignal: context.shutdownSignal,
  });
  context.pages?.bind({
    [PAGE_CREATE_ROUTE]: pages.create,
    [PAGE_UPDATE_ROUTE]: pages.update,
    [PAGE_READ_ROUTE]: pages.read,
  }, pages.nativeArtifacts);
  context.creator?.bind(creator.handlers);
  const outlookService = new OutlookService({
    server: context.server,
    serverUrl: context.daemonConfig.serverUrl,
    callerOf: (taskId, agentRef) => conversation.widgetCaller(taskId, agentRef),
    store,
    ...(microsoft === undefined ? {} : { microsoft }),
    ...(context.outlook === undefined ? {} : { outlook: context.outlook }),
    shutdownSignal: context.shutdownSignal,
  });
  context.outlookTools?.bind({
    [OUTLOOK_CREATE_DRAFT_ROUTE]: outlookService.createDraft,
    [OUTLOOK_AGENDA_ROUTE]: outlookService.agenda,
  });
  const routineAuth = new RoutineAuthorizationService({
    store,
    productToolsetSpecs: context.productToolsetSpecs,
    productToolsets: context.productToolsets,
    toolDecisions: context.toolDecisions,
    ...(context.extraMcpToolRules === undefined ? {} : { extraMcpToolRules: context.extraMcpToolRules }),
    ...(context.readOperations === undefined ? {} : { readOperations: context.readOperations }),
    ...(context.confirmableActions === undefined ? {} : { confirmableActions: context.confirmableActions }),
    userToolsets: () => toolsets.savedToolsets(),
    isConnectionAvailable: (toolsetId, serverName, connectionId) => {
      const resolved = context.resolveMcpConnection({ toolsetId, serverName, connectionId });
      return resolved !== undefined && !resolved.signal.aborted;
    },
    ...(context.resolveReadOperationEvidence === undefined ? {} : { resolveReadOperationEvidence: context.resolveReadOperationEvidence }),
    routines: botId => conversation.routines(botId),
    ledgerSnapshot: () => conversation.bot.ledger.snapshot(),
  });
  context.mcpToolAuthorizer?.bind(call => routineAuth.authorizeMcpToolCall(call));
  context.bindHeadlessRoutineHost?.({
    deliverScheduledWake: async (botId, routineId, nowMs) => {
      const ledger = conversation.bot.ledger.snapshot();
      const routine = ledger.routines[hash(routineId)];
      const input = routine?.definition.hostOccurrence?.type === 'bot-routine'
        ? (routine.definition.hostOccurrence.input as { owner?: unknown } | undefined)
        : undefined;
      if (!routine || input?.owner !== botId) {
        throw new Error(`Routine ${routineId} does not exist for Bot ${botId}`);
      }
      if (routine.lifecycle !== 'active' || routine.next === null) {
        throw new Error(`Routine ${routineId} is ${routine.lifecycle} and has no scheduled wake`);
      }
      if (nowMs < routine.next.availableAt) {
        throw new Error(`Clock ${nowMs} has not reached scheduled wake availableAt ${routine.next.availableAt}`);
      }
      const next = routine.next;
      await context.server.wakes.cancel(next.dedupKey);
      const controller = new AbortController();
      await conversation.consume({
        wakeId: `headless-wake:${randomUUID()}`,
        dedupKey: next.dedupKey,
        availableAt: next.availableAt,
        deliveredAt: nowMs,
        delivery: 1,
        ...(next.payload === undefined ? {} : { payload: next.payload }),
      }, controller.signal);
      service.changed();
      const after = conversation.bot.ledger.snapshot();
      const occurrenceKey = after.slots[hash(next.dedupKey)];
      if (occurrenceKey === undefined) {
        throw new Error(`Scheduled wake ${next.dedupKey} did not commit a K4 occurrence`);
      }
      const occurrence = after.occurrences[occurrenceKey];
      const turnId = occurrenceIntentKey(occurrenceKey);
      const turn = conversation.bot.snapshot().turns[turnId];
      if (!occurrence || !turn || turn.threadId === undefined) {
        throw new Error(`Scheduled wake ${next.dedupKey} did not create a routine Turn`);
      }
      return {
        turnId,
        occurrenceKey,
        definitionVersion: occurrence.definitionVersion,
        threadId: turn.threadId,
      };
    },
    updateRoutine: async (botId, input) => {
      await conversation.bot.updateRoutine(botId, input);
      service.changed();
    },
    taskIdForTurn: turnId => {
      const ledger = conversation.bot.ledger.snapshot();
      const turn = stateOf(ledger.application).turns[turnId];
      return (turn && ledger.intents[hash(turnIntentKey(turn))]?.taskId) ?? context.store.turn(turnId)?.taskId;
    },
    turnConcluded: turnId => conversation.bot.snapshot().turns[turnId]?.conclusion !== undefined,
  });
  const prepare = async (params: unknown): Promise<{ threadId: string; turnId: string | null }> => {
    const prepared = await service.prepare(params);
    context.onEvent?.({ event: 'thread.prepared', botId: prepared.botId, threadId: prepared.threadId, text: prepared.text, sent: prepared.turnId !== null });
    return { threadId: prepared.threadId, turnId: prepared.turnId };
  };
  context.conversationPrepare.bind(input => prepare(input));
  return {
    handlers: {
      'board.view': params => service.view(params),
      // Roster mutations take the toolset lock before the skills lock.
      'bot.save': params => toolsets.exclusive(() => skills.exclusive(check => service.saveBot(params, check))),
      'bot.archive': params => toolsets.exclusive(() => skills.exclusive(() => service.archiveBot(params))),
      'bot.memory': params => service.memory(params),
      'bot.memoryFile': params => service.memoryFile(params),
      'bot.pageFile': params => pages.pageFile(params),
      'bot.library': params => service.library(params),
      'bot.autonomy': params => {
        const botId = typeof params === 'object' && params !== null ? (params as { botId?: unknown }).botId : undefined;
        if (typeof botId !== 'string' || botId === '') throw new BridgeError('invalid_params', 'bot.autonomy needs { botId }');
        const state = conversation.bot.snapshot();
        const bot = state.team.bots[botId];
        if (!bot) throw new StoreConflictError(`Unknown Bot ${botId}`);
        return autonomyView(autonomyOf(bot), wouldDoRows(state, botId));
      },
      'bot.resources': params => resources.view(params),
      // Adding a resource checks the Bot's model, so it takes the roster locks: a concurrent bot.save cannot move the
      // Bot to a model without resource folder support between that check and the store commit.
      'bot.linkFolder': params => toolsets.exclusive(() => skills.exclusive(async () => {
        const result = await resources.linkFolder(params);
        service.changed();
        return result;
      })),
      'bot.addFile': params => toolsets.exclusive(() => skills.exclusive(async () => {
        const result = await resources.addFile(params);
        service.changed();
        return result;
      })),
      'bot.removeResource': async params => {
        const result = await resources.remove(params);
        service.changed();
        return result;
      },
      'bot.setFolderAccess': async params => {
        const result = await resources.setFolderAccess(params);
        service.changed();
        return result;
      },
      'bot.connectors': async params => {
        const { botId } = connectorsParams(params);
        return connectorsView(store, botId, await connectorConnections(botId));
      },
      // ADR-059 D14: K8 reads the switches with the watch facts at its next sync, so the Bot's next Turn has them.
      'bot.setConnector': async params => {
        const { botId, connector, enabled } = setConnectorParams(params);
        const connections = await connectorConnections(botId);
        checkConnectorSwitch(connector, connections.find(row => row.id === connector)?.connection, enabled);
        store.setBotConnector(botId, connector, enabled);
        if (enabled && isAutoSaveService(connector)) context.autoSave?.trigger(connector);
        service.changed();
        return connectorsView(store, botId, connections);
      },
      'bot.setAutonomy': async params => {
        const { botId, autonomy } = autonomyParams(params);
        await conversation.setBotAutonomy(botId, autonomy);
        service.changed();
        return null;
      },
      'thread.send': params => service.send(params),
      'thread.prepare': params => prepare(params),
      'thread.clear': params => service.clear(params),
      'thread.open': params => service.openThread(params),
      'thread.rename': params => service.renameThread(params),
      'thread.close': params => service.closeThread(params),
      'thread.reopen': params => service.reopenThread(params),
      'thread.review': params => service.reviewThread(params),
      'thread.markViewed': params => service.markViewed(params),
      'thread.forward': params => service.forward(params),
      'thread.cancel': params => service.cancel(params),
      'thread.decideCard': params => service.decideCard(params),
      'thread.cancelCard': params => service.cancelCard(params),
      'thread.act': params => service.act(params),
      'thread.report': params => reports.read(params),
      'thread.retryReportBlock': params => reports.retryBlock(params),
      'thread.shareOffer': () => reports.shareOffer(),
      'thread.share': params => reports.share(params),
      'routine.list': params => {
        const botId = typeof params === 'object' && params !== null ? (params as { botId?: unknown }).botId : undefined;
        if (typeof botId !== 'string' || botId === '') throw new BridgeError('invalid_params', 'routine.list needs { botId }');
        if (!store.bots().some(bot => bot.id === botId)) throw new StoreConflictError(`Unknown Bot ${botId}`);
        const titles = new Map(conversation.bot.threads(botId).map(thread => [thread.id, thread.title] as const));
        return routineViews(conversation.routines(botId), titles);
      },
      'routine.setLifecycle': async params => {
        const { botId, routineId, lifecycle } = lifecycleParams(params);
        await conversation.setRoutineLifecycle(botId, routineId, lifecycle);
        service.changed();
        return null;
      },
      'routine.dryRun': async params => routineAuth.routineDryRun(routineDryRunParams(params)),
      'routine.grants': async params => routineAuth.routineGrants(routineGrantsParams(params)),
      'routine.setGrant': async params => {
        const result = routineAuth.setRoutineGrant(setRoutineGrantParams(params));
        service.changed();
        return result;
      },
      'extension.dryRun': async params => routineAuth.extensionDryRun(extensionDryRunParams(params)),
      'group.list': () => topics.list(),
      'group.view': params => topics.view(idParam(params, 'group.view', 'groupId')),
      'group.save': params => {
        topics.saveGroup(groupProfile(params));
        return null;
      },
      'group.archive': async params => {
        await topics.archiveGroup(idParam(params, 'group.archive', 'id'));
        service.changed();
        return null;
      },
      'group.topic': params => topics.topic(idParam(params, 'group.topic', 'topicId')),
      'group.post': async params => {
        try {
          return { topicId: await topics.post(topicPost(params)) };
        } finally {
          service.changed();
        }
      },
      'group.pinTopic': params => {
        const { topicId, pinned } = pinParams(params);
        topics.pin(topicId, pinned);
        if (pinned) topics.scan();
        return null;
      },
      'group.archiveTopic': async params => {
        await topics.archiveTopic(idParam(params, 'group.archiveTopic', 'topicId'));
        service.changed();
        return null;
      },
      'topic.setBudget': async params => {
        const { topicId, budget } = budgetParams(params);
        await topics.setBudget(topicId, budget);
        service.changed();
        return null;
      },
      'group.similar': params => {
        const { groupId, text } = similarParams(params);
        return topics.similar(groupId, text);
      },
    },
    close: async () => {
      closed = true;
      topicsLive = false;
      topics.stopSweep();
      await conflicts.stop();
      await topics.settled();
      unsubscribe();
      unwatchPluginSlots();
      service.close();
      await widgets.close();
      await pages.close();
      await creator.close();
      await outlookService.close();
      // Every runner ends before K8 closes; a card cut by it ends unknown at the next start (ADR-058 D4). The inbox reader
      // stops first: an unacked page is read again at the next start and deduped (ADR-059 D6).
      await watches?.close();
      await effects.close();
      await conversation.close();
    },
  };
}
