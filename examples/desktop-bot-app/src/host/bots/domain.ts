/**
 * The Bots of the app behind the bridge: the board, the chats, the routines, the channels and the rules.
 *
 * It works in two steps, because an action that the owner allowed before a restart goes on at once and can need any
 * other part of the app: {@link createBotsDomain} opens the Host and connects this computer to it, and
 * {@link BotsDomain.start} lets the Bots work when everything else is there.
 */
import { hostname } from 'node:os';
import { botId } from '@byok-sdk/bot-collaboration';
import { hash } from '@byok-sdk/kernel';
import { serverTenantId } from '@byok-sdk/store/sqlite';
import brand from '../../../brand.config.ts';
import type { MethodHandlers } from '../../bridge/domain.ts';
import type { BoardMethods } from '../../bridge/domains/board.ts';
import type { BotMethods } from '../../bridge/domains/bot.ts';
import type { ChannelMethods } from '../../bridge/domains/channel.ts';
import type { ExtensionMethods } from '../../bridge/domains/extension.ts';
import type { RoutineMethods } from '../../bridge/domains/routine.ts';
import type { RulesMethods } from '../../bridge/domains/rules.ts';
import type { ThreadMethods } from '../../bridge/domains/thread.ts';
import type { TopicMethods } from '../../bridge/domains/topic.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { EFFECTS_READER_TOOLSET_IDS } from '../../effects/protocol.ts';
import { agentHomesDir } from '../../recovery/stores.ts';
import { AttemptWatch } from '../activity/live.ts';
import { autonomyParams, autonomyView } from '../autonomy/view.ts';
import { TopicService } from '../channels/service.ts';
import { topicFileRecorder } from '../channels/touched-files.ts';
import { remoteSetupActions } from '../connect/remote-onboarding.ts';
import { connectorSwitches } from '../connectors/bot-switches.ts';
import { cardActivity, cardItem } from '../conversation/cards.ts';
import { modelCatalog } from '../conversation/catalog.ts';
import { createBotActions } from '../conversation/create-bot.ts';
import { CREATE_BOT_ACTION } from '../conversation/create-bot-guidance.ts';
import { ConversationService } from '../conversation/service.ts';
import type { BotsContext, HostDomain } from '../domains.ts';
import { approvalToolTarget } from '../permissions/tool-rules.ts';
import { installPluginActions } from '../plugins/creator.ts';
import { PLUGIN_CHECK_TOOLSET_ID } from '../plugins/creator-protocol.ts';
import type { PrepareConversationInput, PrepareConversationResult } from '../product/types.ts';
import { genUiRuntimeOf, ReportService } from '../reports/service.ts';
import { BotResources } from '../resources/service.ts';
import { RoutineGrants, routineHandlers } from '../routines/grants.ts';
import { headlessRoutineHost } from '../routines/headless-registry.ts';
import { StandingRulesService } from '../rules/service.ts';
import { settingsFile, settingsStore, type HostSettings } from '../settings/store.ts';
import { type BotEntryEligibility, canBotTakeEntry, newBotDefaults, StoreConflictError } from '../store/store.ts';
import type { TurnUsageSink } from '../usage/types.ts';
import { WATCH_TOOLSET_ID } from './watch-tool.ts';
import { checkExtension } from './action-registry.ts';
import { type FullPicture, ThreadBoard } from './board.ts';
import { type ActionGroupFactory, type EndedTurn, OWNER, type Roster } from './contract.ts';
import { prepareBots } from './open.ts';
import { serveOwnTools } from './own-tools.ts';
import type { Providers } from './providers.ts';
import { watchPort } from './watch-port.ts';

type BotsMethods = BoardMethods & BotMethods & ThreadMethods & RoutineMethods & ExtensionMethods & ChannelMethods & TopicMethods & RulesMethods;

/** What the other domains take from the Bots. */
export interface BotsParts {
  readonly live: AttemptWatch;
  readonly providers: Pick<Providers, 'view' | 'setConfiguration' | 'clearExhaustion'>;
  /** Gets a message ready in a thread of a Bot and shows the thread to the owner. */
  prepare(input: PrepareConversationInput): Promise<PrepareConversationResult>;
  /** The next turns work with these settings. */
  applySettings(settings: HostSettings): Promise<void>;
}

export interface BotsDomain extends HostDomain<BotsMethods> {
  readonly parts: BotsParts;
  /** Lets the Bots work. Call it once, when all other domains are open. */
  start(): Promise<void>;
  close(): Promise<void>;
}

const onError = (error: unknown): void => console.error('Work of the Bots in the background failed, it is tried again:', error);

/** Always given by the daemon to the threads that need them, so a turn does not ask for them. */
const GIVEN_BY_DAEMON: readonly string[] = [PLUGIN_CHECK_TOOLSET_ID, ...EFFECTS_READER_TOOLSET_IDS];

export async function createBotsDomain(context: BotsContext): Promise<BotsDomain> {
  const { store, daemon, mcpToolsets: toolsets, skills, plugins, watches, effects, productToolsets, changed, shutdownSignal } = context;
  const now = context.now ?? (() => Date.now());
  const agentHomes = agentHomesDir(context);
  let settings = await settingsStore(settingsFile(context.hostStorageRoot)).read();
  const catalogOf = async () => modelCatalog(brand.models, context.adapters, await context.profiles.load());
  let catalog = await catalogOf();

  const eligibility: BotEntryEligibility = {
    supports: (kind, model) => catalog.choices.some(choice => choice.id === model && (kind === 'skills' ? choice.skills : choice.mcpToolsets)),
    canAddToolset: (current, id) => {
      try { return toolsets.checkBotToolsets([...current, id]) === undefined; } catch { return false; }
    },
  };
  const canTake = (kind: 'skills' | 'toolsets', bot: { readonly model: string }, id: string, current: readonly string[]) =>
    canBotTakeEntry(eligibility, kind, bot.model, current, id);
  const botDefaults: ConstructorParameters<typeof ConversationService>[0]['newBotDefaults'] = (model, picked) =>
    newBotDefaults(eligibility, toolsets.defaultToolsetIds, plugins.entries('all'), model, picked);
  store.syncDefaultToolsets(toolsets.defaultToolsetIds, toolsets.selectableProductIds);
  store.seedPluginDefaults(plugins.entries('enabled'), canTake);
  const resources = new BotResources({
    store, hostStorageRoot: context.hostStorageRoot,
    supports: id => catalog.choices.some(choice => choice.id === store.bot(id)?.model && choice.resources),
  });
  context.bindResourceFolders(id => resources.folders(id));
  const hasCloudflare = () => store.connectorBots('cloudflare');
  await watches?.prepare({ enabledBots: hasCloudflare });

  const groupsOf: Parameters<typeof prepareBots>[0]['groups'] = ({ askedBy, roster }) => [
    createBotActions({
      askedBy, roster, store, toolsets, skills, changed, newBotDefaults: botDefaults, models: () => catalog.choices,
      toolLabels: () => new Map(productToolsets.rows.map(({ id, label }) => [id, label])),
    }),
    installPluginActions({ askedBy, plugins, store, agentHomes, changed }),
    remoteSetupActions({ askedBy, onboarding: context.remoteOnboarding }),
    ...(watches === undefined ? [] : [watches.actions({ askedBy })]),
    ...(context.confirmableExtensions ?? []).map(({ extensionId, actions }) => {
      const group = actions({ askedBy, store, cliConnectors: context.cliConnectors, notion: context.notion, now, changed });
      checkExtension(extensionId, group);
      return group;
    }),
  ];
  const device = (): string => {
    const { installation: deviceId } = daemon.status();
    if (deviceId === undefined) throw new Error('This computer is not connected to the Host yet');
    return deviceId;
  };
  let nudge = (): void => {};
  const prepared = prepareBots({
    tenant: serverTenantId(context.daemonConfig.productId), store, device, deviceLimit: context.deviceLimit, runtime: context.runtime, adapters: context.adapters,
    catalog: () => catalog,
    tools: {
      givenTo: bot => [
        ...toolsets.reservedIds.filter(id => id !== WATCH_TOOLSET_ID && !GIVEN_BY_DAEMON.includes(id)),
        ...(context.watchTool && watches?.connected() && hasCloudflare().includes(bot) ? [WATCH_TOOLSET_ID] : []),
      ],
      isToolsetOff: id => toolsets.isPluginToolsetUnavailable(id),
      isSkillOff: id => skills.isDisabledPluginSkill(id),
      versionOf: ids => {
        const saved = toolsets.savedToolsets();
        return hash(ids.map(id => [id, saved[id] ?? productToolsets.configs[id] ?? null]));
      },
    },
    runsWithoutAsking: () => context.runWithoutAsking.current() === 'on',
    nightModels: () => settings.dreaming.models,
    guidance: () => ({ brand: brand.instruction, hasWidgets: context.widgets !== undefined, offersNext: settings.nextPrompt.enabled, more: [] }),
    groups: groupsOf,
    nudge: () => nudge(),
    now, onError,
  });
  const { roster, product, providers, actions: { groups } } = prepared;
  const embedded = await context.openHost(prepared);
  const { host, callers, turnLog } = prepared.open({
    runs: embedded.runs, app: embedded.app, clock: { now: () => new Date(now()) }, signal: shutdownSignal, serverUrl: () => context.daemonConfig.serverUrl,
  });
  context.touchedFiles.bind(topicFileRecorder({ host, store }));

  const live = new AttemptWatch({ host, toolOf: summary => approvalToolTarget(summary, productToolsets, toolsets.connectedServers()) });
  const board = new ThreadBoard({
    host, store, live, turnLog, providers, roster, deviceLimit: context.deviceLimit, onError,
    cardWords: (card, bot) => {
      const view = { card, end: null };
      return { undoability: cardItem(view, null, groups, bot).undoability, activity: cardActivity(view, groups, bot) };
    },
    desktopQueueReason: thread => effects.desktopQueueReason({ threadId: thread }),
  });
  nudge = () => board.nudge();
  live.onChanged(nudge);
  let picture: FullPicture | undefined;
  board.onChanged(next => {
    picture = next;
    changed();
    watches?.drainPendingHits();
  });
  const usage = context.usage?.turnUsageSink;
  if (usage) turnLog.onEnded(ended => tellUsage(usage, ended));
  // Before the board starts, because it listens to the turns that end.
  const topics = new TopicService({ store, host, board, turnLog, live, spend: product.spending, changed });
  const port = watches && watchPort({
    host, roster, turnLog,
    picture: () => {
      if (picture === undefined) throw new Error('The board has no picture yet');
      return picture;
    },
  });
  const service = new ConversationService({
    host, store, board, roster, product, groups, brand, agentHomes, changed,
    genui: genUiRuntimeOf(context.reportExtensions),
    models: () => catalog.choices, providers: () => catalog.providers,
    checkToolsets: (ids, revision) => toolsets.checkBotToolsets(ids, revision),
    newBotDefaults: botDefaults,
    hasResources: id => resources.has(id),
    archived: id => effects.botArchived(id),
    deviceName: hostname().replace(/\.local$/iu, ''),
    topicNeedsYou: () => topics.needsYou(),
    isWatchHit: turn => watches?.hasHitTurn(turn) ?? false,
    onDraft: draft => context.onDraft?.(draft),
  });
  const reports = new ReportService({
    store, extensions: context.reportExtensions,
    changed: () => {
      changed();
      context.autoSave?.triggerAll();
    },
  });
  const ownTools = serveOwnTools(context, callers);
  if (watches) context.watchTool?.bind(watches.listHandler(callers));

  const grants = new RoutineGrants({
    store, host, callers, productToolsets, toolDecisions: context.toolDecisions, productToolsetSpecs: context.productToolsetSpecs,
    userToolsets: () => toolsets.savedToolsets(),
    isConnectionAvailable: (toolsetId, serverName, connectionId) => {
      const resolved = context.toolConnections?.resolve({ toolsetId, serverName, connectionId });
      return resolved !== undefined && !resolved.signal.aborted;
    },
    ...(context.extraMcpToolRules === undefined ? {} : { extraMcpToolRules: context.extraMcpToolRules }),
    ...(context.readOperations === undefined ? {} : { readOperations: context.readOperations }),
    ...(context.confirmableActions === undefined ? {} : { confirmableActions: context.confirmableActions }),
    ...(context.resolveReadOperationEvidence === undefined ? {} : { resolveReadOperationEvidence: context.resolveReadOperationEvidence }),
  });
  context.mcpToolAuthorizer?.bind(call => grants.authorize(call));
  context.bindHeadlessRoutineHost?.(headlessRoutineHost(host));

  const running = async () => {
    const uses = [];
    for (const [attempt, { bot }] of (await board.current()).running) {
      const offer = await host.runs.offer(host.tenant, attempt);
      uses.push({ botId: String(bot), toolsets: offer?.requiredToolsets ?? [], skills: offer?.requiredSkills ?? [] });
    }
    return uses;
  };
  toolsets.bindPolicy({ bots: () => store.bots(), running });
  skills.bindPolicy({ bots: () => store.bots(), running });
  plugins.bindBotHooks({
    detachEntries: ({ skillIds, toolsetIds }) => roster.changed(store.detachBotEntries(skillIds, toolsetIds)),
    syncBots: () => {
      store.seedPluginDefaults(plugins.entries('enabled'), canTake);
      return roster.changed('all');
    },
    notAddedTo: (kind, id) => store.bots().filter(bot => {
      const list = (kind === 'toolsets' ? bot.toolsets : bot.skills) ?? [];
      return !bot.archived && !list.includes(id) && !canTake(kind, bot, id, list);
    }).map(bot => bot.id).sort(),
  });
  await effects.bind({
    store, daemon, callers, threadTitle: thread => picture?.threads.get(thread)?.title ?? null,
  }, store.bots().filter(bot => bot.archived).map(bot => bot.id));
  // A run that went on while the app was closed can use a tool as soon as this computer is connected.
  await context.connectDevice(embedded);

  const allAgain = () => roster.changed('all').then(changed);
  const unsubscribe = [
    context.profiles.subscribe(async () => {
      catalog = await catalogOf();
      await allAgain();
    }),
    context.runWithoutAsking.subscribe(() => void allAgain().catch(onError)),
  ];

  const prepare = async (params: unknown): Promise<PrepareConversationResult> => {
    const { botId: bot, threadId, text, turnId } = await service.prepare(params);
    context.onEvent?.({ event: 'thread.prepared', botId: bot, threadId, text, sent: turnId !== null });
    return { threadId, turnId };
  };
  /** Nothing else changes the tools, the skills or the Bots meanwhile. The toolsets always come first. */
  const alone = <T>(work: () => Promise<T>) => toolsets.exclusive(() => skills.exclusive(work));
  const shown = async <T>(work: Promise<T>): Promise<T> => {
    const result = await work;
    changed();
    return result;
  };
  const handlers: MethodHandlers<BotsMethods> = {
    'board.view': params => service.view(params),
    'bot.save': params => toolsets.exclusive(() => skills.exclusive(check => service.saveBot(params, check))),
    'bot.archive': params => alone(() => service.archiveBot(params)),
    'bot.memory': params => service.memory(params),
    'bot.setDreaming': params => service.setDreaming(params),
    'bot.memoryFile': params => service.memoryFile(params),
    'bot.pageFile': params => ownTools.pages.pageFile(params),
    'bot.library': params => service.library(params),
    ...autonomyHandlers({ host, store, roster, changed }),
    'bot.resources': params => resources.view(params),
    // Whether a Bot can have folders depends on its model, so nobody may change the model meanwhile.
    'bot.linkFolder': params => shown(alone(() => resources.linkFolder(params))),
    'bot.addFile': params => shown(alone(() => resources.addFile(params))),
    'bot.removeResource': params => shown(resources.remove(params)),
    'bot.setFolderAccess': params => shown(resources.setFolderAccess(params)),
    ...connectorSwitches(context, bot => roster.changed([bot])),
    'thread.send': params => service.send(params),
    'thread.prepare': prepare,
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
    ...routineHandlers({ host, store, grants, board }),
    ...topics.handlers,
    ...new StandingRulesService({ host, repeatable: [CREATE_BOT_ACTION, ...watches?.standingRuleActions() ?? []] }).handlers,
  };

  return {
    handlers,
    parts: {
      live, providers, prepare,
      applySettings: async next => {
        settings = next;
        await allAgain();
      },
    },
    async start() {
      await roster.repair();
      for (const source of [host.turns.waking(onError), host.turns.actions, host.routines, host.dreaming]) embedded.wake(source);
      await board.start();
      await topics.recover();
      await service.resendPresses();
      if (port) await watches?.bind(port);
    },
    async close() {
      for (const stop of unsubscribe) stop();
      await topics.close();
      service.close();
      await ownTools.close();
      await board.close();
      await live.close();
      // Whatever still changes a Bot is done then.
      await roster.changed([]);
    },
  };
}

function autonomyHandlers({ host, store, roster, changed }: {
  readonly host: Parameters<typeof headlessRoutineHost>[0];
  readonly store: BotsContext['store'];
  readonly roster: Pick<Roster, 'setMode'>;
  readonly changed: () => void;
}): MethodHandlers<Pick<BotMethods, 'bot.autonomy' | 'bot.setAutonomy'>> {
  return {
    'bot.autonomy': async params => {
      const id = typeof params === 'object' && params !== null && 'botId' in params ? params.botId : undefined;
      if (typeof id !== 'string' || id === '') throw new BridgeError('invalid_params', 'bot.autonomy needs { botId }');
      const bot = store.bot(id) === undefined ? null : await host.turns.bots.bot(host.tenant, botId(id));
      if (bot === null) throw new StoreConflictError(`Unknown Bot ${id}`);
      return autonomyView(bot.mode, (await host.views.observed(host.tenant, OWNER, bot.id)).items);
    },
    'bot.setAutonomy': async params => {
      const { botId: id, autonomy } = autonomyParams(params);
      if (store.bot(id) === undefined) throw new StoreConflictError(`Unknown Bot ${id}`);
      await roster.setMode(botId(id), autonomy);
      changed();
      return null;
    },
  };
}

/** Tells the product what a turn used, once a device has worked on it. */
async function tellUsage(sink: TurnUsageSink, { bot, thread, view: { turn, end }, attempt, usage }: EndedTurn): Promise<void> {
  if (attempt === null || end === null) return;
  const { ending } = end;
  if (ending.kind === 'superseded' || (ending.kind === 'failed' && (ending.failure.kind === 'declined' || ending.failure.kind === 'expired'))) return;
  await sink.recordTurnUsage({
    botId: bot, threadId: thread, turnId: turn.id, taskId: attempt, usage, terminalState: ending.kind === 'succeeded' ? 'complete' : ending.kind,
  });
}
