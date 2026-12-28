import path from 'node:path';
import {
  type CollaborationState,
  botRoutines,
  stateOf,
  threadFacts,
} from '@byok-sdk/bot-collaboration';
import {
  type Autonomy,
  type Card,
  type ConfirmableSpec,
  type MessageRef,
  PROPOSE_RULE_ACTION,
  type ProposeRuleDraft,
  ThreadError,
  type Turn,
  type TurnCancelResult,
  turnForIntent,
  turnIntentKey,
} from '@byok-sdk/bot-collaboration/host-kit';
import { mainThreadId, threadReview } from '@byok-sdk/bot-collaboration/rules';
import { DEFAULT_GENUI_RUNTIME, type GenUiRuntime } from '../genui/config.ts';
import { reportView, widgetView } from '../genui/project.ts';
import { widgetIdOf } from '../reports/defaults.ts';
import type { ByokServer } from '@byok-sdk/host/node';
import { LiveTimelineFold, todoProgress, type TodoProgress } from '../activity/cards.ts';
import type { LedgerState } from '@byok-sdk/host';
import { hash } from '@byok-sdk/kernel';
import type { BotResourceModelRefusal, BotSkillRefusal, BotToolsetRefusal } from '../../bridge/domains/bot.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { isRemoteBridgeCaller, RemoteMethodForbiddenError } from '../connect/caller-origin.ts';
import {
  OWNER_PRINCIPAL, RESERVED_CONFIRMABLE_ACTIONS, validateConfirmableExtensions, type ConfirmableExtension, type Conversation,
} from '../k8/conversation.ts';
import { addRuleParams, StandingRulesService } from '../rules/service.ts';
import { INSTALL_PLUGIN_ACTION } from '../plugins/creator-protocol.ts';
import { pluginInstallSubject } from '../plugins/creator.ts';
import type { PluginInstallSubject } from './card-types.ts';
import type { CheckBotSkills } from '../settings/skills-controller.ts';
import { StoreConflictError, WidgetActionInputError, type HostStore, type NewBotDefaults } from '../store/store.ts';
import type { BotProfile, ReportRecord, TranscriptEntry, TurnRecord, WidgetRecord } from '../store/types.ts';
import { compareNewestFirst, newestFirst, type ArtifactPlace } from '../threads/artifacts.ts';
import type { PendingApprovals } from '../task-links.ts';
import type { ConversationBrand, ModelChoice, RolePreset } from './catalog.ts';
import { saveBotRecord, selectedSkills, selectedToolsets } from './create-bot.ts';
import { DraftFollowers, type DraftTarget } from './drafts.ts';
import { memoryFilePath, readMemoryFiles, readMemoryNote } from './memory.ts';
import { splitReply } from './next-prompt.ts';
import { forwardParts } from '../threads/forward.ts';
import { threadReportParts } from '../threads/report.ts';
import {
  cardActivity, cardItem, cardPhase, sanitizeExtensionCardPreview, type CardCatalogLabels, type ExtensionCardValidationResult,
} from './cards.ts';
import { groupThreads, progressTurn, ThreadIndex, type ThreadApproval } from '../threads/project.ts';
import type { TopicNeedsYou } from '../channels/budget.ts';
import type { BoardView, BotMemory, ProviderLabel } from './types.ts';
import {
  botPreview, botViews, conversationItems, showsEnd, turnEnd, type ArtifactItem, type BotLibrary, type BotPreview, type ForwardTarget, type PromptItem,
  type DraftUpdate, type ReportPlacement, type ThreadView, type WorkingTask,
} from './view.ts';

export type { BoardView };

/** Lone UTF-16 surrogates cannot round-trip unchanged through SQLite TEXT bindings. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value === '') throw new BridgeError('invalid_params', `${name} must be a non-empty string`);
  return value;
};
/** A string that may be empty: an optional profile field such as the persona (#2704). */
const plainText = (value: unknown, name: string): string => {
  if (typeof value !== 'string') throw new BridgeError('invalid_params', `${name} must be a string`);
  return value;
};
const record = (params: unknown, method: string): Record<string, unknown> => {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new BridgeError('invalid_params', `${method} needs an object`);
  return params as Record<string, unknown>;
};

/** A K8 thread refusal (a closed thread, `main`, a budget) reaches the renderer with its stable code first. */
async function threadCommand<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ThreadError) throw new BridgeError('invalid_params', error.message);
    throw error;
  }
}

/** A forward target list keeps at most this many threads of the same Bot (K8 enumerates as many for a Bot's forward). */
const FORWARD_SAME_BOT_MAX = 8;

type CheckToolsets = (ids: readonly string[], revision?: string) => BotToolsetRefusal | undefined;

/**
 * The Host side of the conversation UI: validates the renderer's params once, runs the store-first commands of
 * {@link Conversation} and K8's owner commands, and projects the view model. Every change the view reads (commands,
 * consumed wakes and messages, drafts) calls `changed`, the Host's view-change signal, and the renderer reads again.
 */
export class ConversationService {
  readonly #conversation: Conversation;
  readonly #store: HostStore;
  readonly #server: Pick<ByokServer, 'tasks'>;
  readonly #roles: readonly RolePreset[];
  readonly #models: () => readonly ModelChoice[];
  readonly #providers: () => readonly ModelChoice[];
  readonly #drafts: DraftFollowers;
  /** The server's terminal of each ended Turn's task, by Turn id, read once: a terminal never changes. */
  readonly #terminals = new Map<string, { readonly reason?: string; readonly at: number }>();
  /** Each task's creation time, by task id: it never changes. */
  readonly #created = new Map<string, number>();
  readonly #pendingApprovals: () => Promise<PendingApprovals>;
  readonly #todoProgress?: (taskId: string) => TodoProgress | undefined;
  readonly #liveProgress = new Map<string, { readonly fold: LiveTimelineFold; readonly abort: AbortController }>();
  readonly #hasResources: (botId: string) => boolean;
  readonly #changed: () => void;
  readonly #agentHomes: string;
  readonly #checkToolsets: CheckToolsets;
  readonly #newBotDefaults?: NewBotDefaults;
  readonly #archived: (botId: string) => Promise<void>;
  readonly #deviceName: string;
  readonly #desktopQueueReason?: (threadId: string) => string | undefined;
  readonly #previewWatchCard?: (card: Card) => import('./card-types.ts').WatchSubject | undefined;
  readonly #isWatchHitTurn?: (turnId: string) => boolean;
  readonly #toolLabels: () => ReadonlyMap<string, string>;
  readonly #skillLabels: () => ReadonlyMap<string, string>;
  readonly #topicNeedsYou?: () => readonly TopicNeedsYou[];
  readonly #standingRules: StandingRulesService;
  readonly #genui: GenUiRuntime;
  readonly #confirmableByAction = new Map<string, { readonly extension: ConfirmableExtension; readonly branch: ConfirmableSpec }>();

  constructor(options: {
    conversation: Conversation; store: HostStore; server: Pick<ByokServer, 'tasks'>; brand: Pick<ConversationBrand, 'roles'>;
    /** The catalog's current choices: it changes when the keys profiles do. */
    models: () => readonly ModelChoice[]; changed: () => void;
    /**
     * The catalog's classified thread providers (`<runtime>:<logical id>`, ADR-064 D2). Not Bot choices: `board.view`
     * labels them in `providerLabels` beside `models`. Defaults to none.
     */
    providers?: () => readonly ModelChoice[];
    onDraft?: (draft: DraftUpdate) => void;
    /** The directory of the Agent homes, one per Bot id. */
    agentHomes: string;
    checkToolsets: CheckToolsets;
    newBotDefaults?: NewBotDefaults;
    /** The pending approvals of the activity domain's tracked tasks (`TaskLinks.approvals`). */
    pendingApprovals: () => Promise<PendingApprovals>;
    /** Live in-process todo progress reader from the activity domain (`TaskLinks.todoProgress`). */
    todoProgress?: (taskId: string) => TodoProgress | undefined;
    /** Whether the Bot has resources (#2713): such a Bot keeps a model that can take them. */
    hasResources: (botId: string) => boolean;
    /** After a Bot's archive committed: its Host-side leftovers go (the external-operations session, profile and screenshots). */
    archived: (botId: string) => Promise<void>;
    /** The computer's name, which {@link BoardView} carries. */
    deviceName: string;
    /** Queue reason when a thread waits behind another Host-wide desktop operation (ADR-058 D4). */
    desktopQueueReason?: (threadId: string) => string | undefined;
    /** Optional watch-plugin card previewer; omitted when the watch plugin is not composed. */
    previewWatchCard?: (card: Card) => import('./card-types.ts').WatchSubject | undefined;
    /** Optional watch-plugin predicate identifying `bot`-authority `main` Turns created by a watch hit. */
    isWatchHitTurn?: (turnId: string) => boolean;
    /** Display labels for selectable toolsets, used to project `create_bot` confirmation cards. */
    toolLabels: () => ReadonlyMap<string, string>;
    /** Display labels for verified skills, used to project `create_bot` confirmation cards. */
    skillLabels: () => ReadonlyMap<string, string>;
    /** Resolved gen-ui runtime for report headers and summaries (includes any custom domain catalogs). */
    genui?: GenUiRuntime;
    /** Unarchived channel topics needing owner action (e.g. budget warning), surfaced in the overview inbox. */
    topicNeedsYou?: () => readonly TopicNeedsYou[];
    /** Standing auto-confirm rules service (ADR-0084); defaults to a service over `store`. */
    standingRules?: StandingRulesService;
    /** Validated confirmable extensions used to project sanitized card previews and guard `thread.decideCard`. */
    confirmableExtensions?: readonly ConfirmableExtension[];
  }) {
    this.#previewWatchCard = options.previewWatchCard;
    this.#isWatchHitTurn = options.isWatchHitTurn;
    this.#toolLabels = options.toolLabels;
    this.#skillLabels = options.skillLabels;
    this.#genui = options.genui ?? DEFAULT_GENUI_RUNTIME;
    this.#topicNeedsYou = options.topicNeedsYou;
    this.#standingRules = options.standingRules ?? new StandingRulesService(options.store, options.changed, undefined, options.conversation.bot);
    if (!this.#standingRules.hasBot) this.#standingRules.bindBot(options.conversation.bot);
    if (options.confirmableExtensions !== undefined && options.confirmableExtensions.length > 0) {
      validateConfirmableExtensions(options.confirmableExtensions);
      for (const extension of options.confirmableExtensions) {
        for (const branch of extension.branches) {
          this.#confirmableByAction.set(branch.action, { extension, branch });
        }
      }
    }
    this.#desktopQueueReason = options.desktopQueueReason;
    this.#hasResources = options.hasResources;
    this.#archived = options.archived;
    this.#deviceName = options.deviceName;
    this.#pendingApprovals = options.pendingApprovals;
    this.#todoProgress = options.todoProgress;
    this.#changed = options.changed;
    this.#agentHomes = options.agentHomes;
    this.#conversation = options.conversation;
    this.#store = options.store;
    this.#server = options.server;
    this.#roles = options.brand.roles;
    this.#checkToolsets = options.checkToolsets;
    this.#newBotDefaults = options.newBotDefaults;
    this.#models = options.models;
    this.#providers = options.providers ?? (() => []);
    this.#drafts = new DraftFollowers(options.server, () => this.changed(), options.onDraft);
  }

  /** Something the view reads changed. */
  changed(): void {
    this.#changed();
  }

  close(): void {
    this.#drafts.close();
    for (const entry of this.#liveProgress.values()) entry.abort.abort();
    this.#liveProgress.clear();
  }

  /**
   * The workspace (`board.view`, DESIGN.md §23): the rail, the board's thread groups, and with a Bot selected its
   * thread groups and one thread's conversation (`threadId` null: its `main`). One snapshot of K8 and the store feeds
   * them all, so the rail, the groups, the header and the thread cards never disagree.
   */
  async view(params: unknown): Promise<BoardView> {
    const { botId, threadId } = record(params, 'board.view');
    if ((botId !== null && typeof botId !== 'string') || (threadId !== null && typeof threadId !== 'string') || (botId === null && threadId !== null)) {
      throw new BridgeError('invalid_params', 'board.view needs { botId: string | null, threadId: string | null }, threadId null without a Bot');
    }
    const approvals = await this.#pendingApprovals();
    const ledger = this.#conversation.bot.ledger.snapshot();
    const state = stateOf(ledger.application);
    const statuses = new Map(Object.keys(state.threads).map(id => [id, this.#conversation.bot.threadStatus(id, OWNER_PRINCIPAL)] as const));
    const asked = new Set(Object.values(state.questions).map(question => question.turnId));
    const owners = this.#conversation.taskOwners(approvals.byTask.keys(), ledger);
    const approvalsByTurn = new Map<string, ThreadApproval[]>();
    for (const [taskId, list] of approvals.byTask) {
      const turnId = owners.get(taskId)?.turnId;
      if (turnId !== undefined) approvalsByTurn.set(turnId, [...approvalsByTurn.get(turnId) ?? [], ...list.map(approval => ({ ...approval, taskId }))]);
    }
    const cardLabels: CardCatalogLabels = {
      models: new Map(this.#models().map(choice => [choice.id, choice.label])),
      tools: this.#toolLabels(),
      skills: this.#skillLabels(),
    };
    const rows = this.#store.bots();
    const records = new Map(rows.map(row => [row.id, this.#store.turns(row.id)] as const));
    const progressByTurn = await this.#progressByTurn(ledger, state, rows.map(row => row.id), records);
    const resolveExtension = (card: Card) => this.#resolveExtensionCard(card, state);
    const pluginSubjects = new Map<string, PluginInstallSubject>();
    await Promise.all((Object.values(state.cards) as Card[])
      .filter(card => card.action.action === INSTALL_PLUGIN_ACTION)
      .map(async card => {
        const botId = state.turns[card.turnId]?.botId;
        if (botId === undefined) return;
        pluginSubjects.set(card.id, await pluginInstallSubject(card, cardPhase(card), {
          botId, agentHomes: this.#agentHomes, resources: this.#store.resources(botId),
        }));
      }));
    const resolvePlugin = (card: Card) => pluginSubjects.get(card.id);
    const resolveWatch = this.#previewWatchCard;
    const index = new ThreadIndex({
      bots: rows, ledger, state, viewer: OWNER_PRINCIPAL, records, times: this.#store.threadTimes(),
      approvals: approvalsByTurn, progress: progressByTurn,
      cardActivity: cardId => Object.hasOwn(state.cards, cardId) ? cardActivity(state.cards[cardId]!, resolveExtension, resolvePlugin, resolveWatch) : undefined,
      cardAsk: cardId => {
        if (!Object.hasOwn(state.cards, cardId)) return undefined;
        const { summary, undoability } = cardItem(state.cards[cardId]!, cardLabels, resolveExtension, resolvePlugin, resolveWatch);
        return { summary, undoability };
      },
      statusOf: id => statuses.get(id),
      ...(this.#desktopQueueReason === undefined ? {} : { desktopQueueReason: this.#desktopQueueReason }),
    });
    const activities = new Map(rows.flatMap(row => {
      const activity = index.activity(row.id);
      return activity === undefined ? [] : [[row.id, activity] as const];
    }));
    const bots = botViews(rows, state, {
      previews: await this.#previews(asked), pendingApprovals: approvals.byBot,
      mainThreadIds: new Map(rows.map(row => [row.id, mainThreadId(row.id)])), activities,
    });
    const listed = bots.filter(bot => !bot.archived).map(bot => bot.id);
    const groups = index.groups(listed, { omitIdle: true });
    // The owner's full board, independent of the bounded overview sent to a model.
    const now = Date.now();
    let nextReviewAt: number | undefined;
    const reviews = botId === null ? listed.flatMap(id => index.threads(id).flatMap(row => {
      const status = statuses.get(row.id);
      if (!status) return [];
      const endedAt = status.reason?.kind === 'reply' ? state.turns[status.reason.turnId]?.endedAt : undefined;
      const entry = threadReview(state.threads[row.id]!, status, endedAt);
      if (!entry || (!entry.parked && row.approvals.length > 0)) return [];
      if (entry.dueAt !== null && entry.dueAt > now) {
        nextReviewAt = Math.min(nextReviewAt ?? entry.dueAt, entry.dueAt);
        return [];
      }
      return [{ threadId: row.id, botId: id, title: row.title ?? '', parked: entry.parked, endSeq: entry.endSeq }];
    })).sort((a, b) => Number(a.parked) - Number(b.parked) || a.endSeq - b.endSeq) : [];
    const selected = bots.find(bot => bot.id === botId);
    const shown = selected ? index.thread(threadId ?? selected.mainThreadId) : undefined;
    const thread = shown?.botId === selected?.id ? shown : undefined;
    const open = thread ? Object.values(state.turns).filter(turn => turn.threadId === thread.id && turn.conclusion === undefined) : [];
    const hiddenActionIds = selected && thread && thread.id === selected.mainThreadId
      ? new Set(this.#store.botHiddenInputs(selected.id).map(row => row.actionId))
      : undefined;
    const hiddenRootSet = selected && thread && thread.id === selected.mainThreadId
      ? new Set(this.#conversation.hiddenRoots(selected.id).keys())
      : undefined;
    const intents = open.flatMap(turn => {
      if (hiddenRootSet?.has(turn.root)) return [];
      const intent = this.#conversation.bot.core.intent(turn.id);
      return intent ? [{ turn, intent }] : [];
    });
    // Drafts follow the running Turns of each thread read (the centre's `main`, a right-panel thread).
    if (thread) this.#drafts.follow(thread.id, intents.flatMap(({ turn, intent }) => {
      if (intent.phase !== 'inflight') return [];
      const target: DraftTarget = { botId: turn.botId, threadId: thread.id, turnId: turn.id, taskId: intent.taskId,
        deviceId: intent.execution.deviceId, agentRef: intent.execution.payload.agentRef };
      return [target];
    }));
    let view: ThreadView | undefined;
    if (selected && thread) {
      const mine = (turnId: string) => index.threadOf(turnId) === thread.id;
      const entries = this.#store.transcript(thread.id);
      const ended = (records.get(selected.id) ?? []).filter(turn => turn.threadId === thread.id);
      const hiddenTurnIds = hiddenRootSet && (hiddenRootSet.size > 0 || (hiddenActionIds?.size ?? 0) > 0)
        ? (() => {
          const ids = new Set<string>();
          for (const record of ended) if (hiddenRootSet.has(record.root)) ids.add(record.turnId);
          for (const turn of open) if (hiddenRootSet.has(turn.root)) ids.add(turn.id);
          for (const entry of entries) {
            if (entry.kind === 'input' && entry.turnId !== undefined && hiddenActionIds?.has(entry.actionId)) ids.add(entry.turnId);
          }
          return ids;
        })()
        : undefined;
      const taskReasons = new Map<string, string>();
      for (const record of ended.filter(turn => turn.projection.conclusion !== 'succeeded')) {
        const reason = (await this.#terminal(record.turnId, record))?.reason;
        if (reason !== undefined) taskReasons.set(record.turnId, reason);
      }
      const tasks = new Map<string, WorkingTask>();
      for (const { turn, intent } of intents) {
        const startedAt = await this.#startedAt(intent.taskId);
        tasks.set(turn.id, {
          taskId: intent.taskId, deviceId: intent.execution.deviceId, ...(startedAt === undefined ? {} : { startedAt }),
          approvals: approvals.byTask.get(intent.taskId) ?? [],
        });
      }
      const reactions = new Map<string, readonly string[]>();
      for (const [key, emoji] of Object.entries(state.reactions)) {
        if (emoji.length > 0) reactions.set(key, [...emoji]);
      }
      view = conversationItems(thread, {
        entries, ended, open,
        widgets: this.#store.widgets(selected.id).filter(widget => widget.threadId === thread.id).map(widget => ({ anchor: widget.anchor, turnId: widget.turnId, item: this.#widgetView(selected.id, widget) })),
        reports: this.#placeReports(selected.id, this.#store.reports(selected.id).filter(report => report.threadId === thread.id)).map(({ placement }) => placement),
        pages: this.#store.pages(selected.id).filter(page => page.threadId === thread.id).map(page => ({
          anchor: page.anchor,
          item: {
            kind: 'page' as const,
            key: page.id,
            pageId: page.pageId,
            title: page.title,
            version: page.version,
            versions: page.versions,
          },
        })),
        questions: Object.values(state.questions).filter(question => mine(question.turnId)),
        drafts: this.#drafts.drafts(), taskReasons, tasks, cards: index.cards(thread.id),
        confirmations: Object.values(state.cards).filter(card => mine(card.turnId))
          .map(card => ({ turnId: card.turnId, item: cardItem(card, cardLabels, resolveExtension, resolvePlugin, resolveWatch) })),
        prompts: prompts([...ended.map(record => record.projection), ...open], index, this.#isWatchHitTurn),
        forwardTargets: forwardTargets(index, thread.id, selected.id, listed),
        liveTurns: new Set(Object.keys(state.turns)),
        reactions,
        ...(hiddenActionIds?.size ? { hiddenActionIds } : {}),
        ...(hiddenTurnIds?.size ? { hiddenTurnIds } : {}),
      });
    }
    const topicNeedsYou = this.#topicNeedsYou?.() ?? [];
    // ADR-064 D4 (#3270): every model key this Host lists, labelled, so a remote client labels `provider` keys; and for
    // the selected Bot, the keys `open_thread` accepts now, read from the same list K8 checks a pin against.
    const providerLabels: ProviderLabel[] = [...this.#models(), ...this.#providers()].map(choice => ({ key: choice.id, label: choice.label }));
    const labelOf = new Map(providerLabels.map(entry => [entry.key, entry.label]));
    const threadProviders = (id: string): ProviderLabel[] =>
      this.#conversation.bot.threadProviders(id).map(key => ({ key, label: labelOf.get(key) ?? key }));
    return {
      bots, roles: this.#roles, models: this.#models(), providerLabels, groups,
      ...(reviews.length ? { reviews } : {}),
      ...(nextReviewAt === undefined ? {} : { nextReviewAt }),
      needsYou: (groups.find(group => group.status === 'needs_you')?.total ?? 0) + topicNeedsYou.length,
      topicNeedsYou,
      ...(selected ? { bot: { botId: selected.id, groups: groupThreads(index.threads(selected.id)), threadProviders: threadProviders(selected.id) } } : {}),
      ...(view ? { thread: view } : {}),
      busy: bots.some(bot => bot.state === 'working' || bot.state === 'profile_updating' || bot.state === 'runtime_unavailable'),
      deviceName: this.#deviceName,
    };
  }

  /** Creates a Bot under the renderer's id (reused on retry) or edits one. K8's snapshot rules and the catalog judge it. */
  async saveBot(params: unknown, checkSkills: CheckBotSkills): Promise<null | BotToolsetRefusal | BotSkillRefusal | BotResourceModelRefusal> {
    const value = record(params, 'bot.save');
    const preset = value.preset === undefined ? undefined : text(value.preset, 'preset');
    if (preset !== undefined && (LONE_SURROGATE.test(preset) || !this.#roles.some(role => role.id === preset))) {
      throw new BridgeError('invalid_params', `Unknown role preset: ${preset}`);
    }
    const profile: BotProfile = {
      id: text(value.id, 'id'), name: text(value.name, 'name'), role: text(value.role, 'role'), persona: plainText(value.persona, 'persona'), model: text(value.model, 'model'),
      ...(preset === undefined ? {} : { preset }),
    };
    const selection = value.toolsets === undefined ? undefined : selectedToolsets(value.toolsets);
    const revision = selection === undefined ? undefined : text(value.toolsetsRevision, 'toolsetsRevision');
    const skills = value.skills === undefined ? undefined : selectedSkills(value.skills);
    const skillsRevision = skills === undefined && value.skillsRevision === undefined
      ? undefined : text(value.skillsRevision, 'skillsRevision');
    if (value.dreaming !== undefined && typeof value.dreaming !== 'boolean') throw new BridgeError('invalid_params', 'dreaming must be a boolean');
    let autonomy: Autonomy | undefined;
    if (value.autonomy !== undefined) {
      if (value.autonomy !== 'auto' && value.autonomy !== 'observe') {
        throw new BridgeError('invalid_params', 'autonomy must be auto or observe');
      }
      autonomy = value.autonomy;
    }
    return saveBotRecord({
      conversation: this.#conversation,
      store: this.#store,
      models: this.#models,
      checkToolsets: this.#checkToolsets,
      ...(this.#newBotDefaults ? { newBotDefaults: this.#newBotDefaults } : {}),
      checkSkills,
      hasResources: this.#hasResources,
      changed: () => this.changed(),
    }, {
      profile,
      ...(selection === undefined ? {} : { toolsets: selection }),
      ...(revision === undefined ? {} : { toolsetsRevision: revision }),
      ...(skills === undefined ? {} : { skills }),
      ...(skillsRevision === undefined ? {} : { skillsRevision }),
      ...(value.dreaming === undefined ? {} : { dreaming: value.dreaming }),
      ...(autonomy === undefined ? {} : { autonomy }),
    });
  }

  async archiveBot(params: unknown): Promise<null> {
    const id = text(record(params, 'bot.archive').id, 'id');
    await this.#conversation.archiveBot(id);
    await this.#archived(id);
    this.changed();
    return null;
  }

  /** One owner input to any open thread of the Bot (ADR-057 D7: the thread is always named, never implied). */
  async send(params: unknown): Promise<{ turnId: string }> {
    const value = record(params, 'thread.send');
    const [actionId, botId, threadId, body] = [text(value.actionId, 'actionId'), text(value.botId, 'botId'), text(value.threadId, 'threadId'), text(value.text, 'text')];
    try {
      return { turnId: await threadCommand(() => this.#conversation.send(actionId, botId, threadId, body)) };
    } finally {
      this.changed();
    }
  }

  /**
   * `thread.prepare` (#3291, ADR-0091 D1): resolves the thread `text` is for (an existing thread of the Bot, a new one
   * opened under `requestId`, or `main`) and sends it only with `send: true`. The caller pushes `thread.prepared`.
   */
  async prepare(params: unknown): Promise<{ botId: string; threadId: string; text: string; turnId: string | null }> {
    const value = record(params, 'thread.prepare');
    const [requestId, botId, body] = [text(value.requestId, 'requestId'), text(value.botId, 'botId'), text(value.text, 'text')];
    if (value.send !== undefined && typeof value.send !== 'boolean') throw new BridgeError('invalid_params', 'send must be a boolean');
    if (value.threadId !== undefined && value.newThreadTitle !== undefined) {
      throw new BridgeError('invalid_params', 'thread.prepare takes threadId or newThreadTitle, not both');
    }
    let threadId: string;
    if (value.newThreadTitle !== undefined) {
      ({ threadId } = await this.openThread({ requestId, botId, title: value.newThreadTitle }));
    } else {
      threadId = value.threadId === undefined ? mainThreadId(botId) : text(value.threadId, 'threadId');
      if (this.#conversation.bot.snapshot().threads[threadId]?.botId !== botId) {
        throw new BridgeError('invalid_params', 'thread.prepare: the thread is not one of this Bot');
      }
    }
    if (value.send !== true) return { botId, threadId, text: body, turnId: null };
    const { turnId } = await this.send({ actionId: requestId, botId, threadId, text: body });
    return { botId, threadId, text: body, turnId };
  }

  /** Advances one thread's context epoch: later Turns of that thread no longer see its rows above. */
  clear(params: unknown): null {
    const value = record(params, 'thread.clear');
    const botId = text(value.botId, 'botId');
    const threadId = text(value.threadId, 'threadId');
    if (this.#conversation.bot.snapshot().threads[threadId]?.botId !== botId) throw new BridgeError('invalid_params', 'thread.clear: the thread is not one of this Bot');
    this.#conversation.clear(text(value.actionId, 'actionId'), botId, threadId);
    this.changed();
    return null;
  }

  /** Opens an owner thread under the renderer's request id (reused on retry), optionally pinning a provider. It starts no Turn. */
  async openThread(params: unknown): Promise<{ threadId: string }> {
    const value = record(params, 'thread.open');
    const [requestId, botId, title] = [text(value.requestId, 'requestId'), text(value.botId, 'botId'), text(value.title, 'title')];
    const provider = value.provider === undefined ? undefined : text(value.provider, 'provider');
    const threadId = await threadCommand(() => this.#conversation.openThread(botId, requestId, title, provider));
    this.changed();
    return { threadId };
  }

  /** Renames any non-`main` thread (ADR-057 D9). */
  async renameThread(params: unknown): Promise<null> {
    const value = record(params, 'thread.rename');
    const [threadId, title] = [text(value.threadId, 'threadId'), text(value.title, 'title')];
    await threadCommand(() => this.#conversation.renameThread(threadId, title));
    this.changed();
    return null;
  }

  async closeThread(params: unknown): Promise<null> {
    const threadId = text(record(params, 'thread.close').threadId, 'threadId');
    await threadCommand(() => this.#conversation.closeThread(threadId));
    this.changed();
    return null;
  }

  async reviewThread(params: unknown): Promise<boolean> {
    const { threadId, endSeq, action } = record(params, 'thread.review');
    if (typeof endSeq !== 'number' || !Number.isSafeInteger(endSeq) || endSeq < 1
      || (action !== 'close' && action !== 'park' && action !== 'later' && action !== 'resume')) {
      throw new BridgeError('invalid_params', 'Invalid result or inbox action');
    }
    const id = text(threadId, 'threadId');
    if (action !== 'resume') {
      const approvals = await this.#pendingApprovals();
      const owners = this.#conversation.taskOwners(approvals.byTask.keys()), state = this.#conversation.bot.snapshot();
      for (const [taskId, pending] of approvals.byTask) {
        const turn = owners.get(taskId)?.turnId;
        if (pending.length && turn && state.turns[turn]?.threadId === id) return false;
      }
    }
    const applied = await threadCommand(() => this.#conversation.reviewThread(id, endSeq, action));
    this.changed();
    return applied;
  }

  async reopenThread(params: unknown): Promise<null> {
    const threadId = text(record(params, 'thread.reopen').threadId, 'threadId');
    await threadCommand(() => this.#conversation.reopenThread(threadId));
    this.changed();
    return null;
  }

  /** The owner saw the thread: K8 records the ledger position, which ends its `ready_for_review` (ADR-057 D6). */
  async markViewed(params: unknown): Promise<null> {
    const threadId = text(record(params, 'thread.markViewed').threadId, 'threadId');
    await threadCommand(() => this.#conversation.markThreadViewed(threadId));
    this.changed();
    return null;
  }

  /**
   * Forwards one input or reply of a thread to another thread (ADR-057 D4b). The item is the transcript's: an input K8
   * took quotes by reference, a reply also sends its transcript body, which K8 checks against the reply's `contentHash`.
   */
  async forward(params: unknown): Promise<{ turnId: string }> {
    const value = record(params, 'thread.forward');
    const botId = text(value.botId, 'botId');
    const threadId = text(value.threadId, 'threadId');
    const itemKey = text(value.itemKey, 'itemKey');
    const target = { botId: text(value.toBotId, 'toBotId'), threadId: text(value.toThreadId, 'toThreadId') };
    if (value.note !== undefined && typeof value.note !== 'string') throw new BridgeError('invalid_params', 'note must be a string');
    const note = typeof value.note === 'string' && value.note.trim() !== '' ? value.note : undefined;
    const seq = Number(itemKey.slice(1));
    const entry = itemKey.startsWith('e') && Number.isSafeInteger(seq) && `e${seq}` === itemKey ? this.#store.entry(seq) : undefined;
    if (!entry || entry.botId !== botId || entry.threadId !== threadId || entry.kind === 'clear') {
      throw new BridgeError('invalid_params', 'thread.forward: no input or reply of this thread has this key');
    }
    if (entry.turnId === undefined) throw new BridgeError('invalid_params', 'thread.forward: the input has no Turn yet');
    const ref: MessageRef = entry.kind === 'input' ? { turnId: entry.turnId, inputId: entry.turnId } : { turnId: entry.turnId };
    try {
      return { turnId: await threadCommand(() => this.#conversation.forward(ref, {
        ...target, ...(note === undefined ? {} : { note }), ...(entry.kind === 'reply' ? { body: entry.text } : {}),
      })) };
    } finally {
      this.changed();
    }
  }

  async cancel(params: unknown): Promise<TurnCancelResult & { drainError?: { message: string } }> {
    const result = await this.#conversation.bot.cancelTurn(text(record(params, 'thread.cancel').turnId, 'turnId'));
    if ('drainError' in result) {
      console.error('Cancellation committed; drain failed. Failed jobs remain pending for retry on the next drain.', result.drainError);
    }
    this.changed();
    // Only the cancellation outcome and a fixed summary cross the renderer boundary.
    return {
      turnId: result.turnId, result: result.result,
      ...(result.conclusion === undefined ? {} : { conclusion: result.conclusion }),
      ...('drainError' in result ? { drainError: { message: 'Cancellation completed. Some background work will be retried.' } } : {}),
    };
  }

  #resolveExtensionCard(
    card: Card,
    state: Pick<CollaborationState, 'turns'>,
  ): ExtensionCardValidationResult | undefined {
    const entry = this.#confirmableByAction.get(card.action.action);
    if (entry === undefined) return undefined;
    const turn = state.turns[card.turnId];
    if (!turn) return { ok: false, error: 'card_owner_missing: Card owner turn is unavailable' };
    let rawPreview;
    try {
      rawPreview = entry.extension.preview({ card, botId: turn.botId, store: this.#store });
    } catch {
      return { ok: false, error: 'card_preview_invalid: Extension preview threw an error' };
    }
    return sanitizeExtensionCardPreview({
      extensionId: entry.extension.extensionId,
      branch: entry.branch,
      card,
      preview: rawPreview,
    });
  }

  /**
   * The owner confirms or declines a pending card (ADR-058 D1: the one authority of the owner's yes). K8 throws a refusal
   * after its process pass; it reaches the renderer as `invalid_params` led by its code: `card_expired`, `card_decided`.
   * Extension and unknown cards require the local desktop owner (`RemoteMethodForbiddenError` for paired phone / Web relay).
   */
  async decideCard(params: unknown): Promise<null> {
    const value = record(params, 'thread.decideCard');
    for (const key of Object.keys(value)) {
      if (key !== 'cardId' && key !== 'decision' && key !== 'always') {
        throw new BridgeError('invalid_params', 'thread.decideCard takes { cardId, decision, always? }');
      }
    }
    const cardId = text(value.cardId, 'cardId');
    if (value.decision !== 'confirmed' && value.decision !== 'rejected') throw new BridgeError('invalid_params', 'decision must be confirmed or rejected');
    if (value.always !== undefined && typeof value.always !== 'boolean') throw new BridgeError('invalid_params', 'always must be a boolean');
    const decision = value.decision;
    const always = value.always === true;
    if (always && decision !== 'confirmed') throw new BridgeError('invalid_params', 'always requires decision confirmed');
    const snapshot = this.#conversation.bot.snapshot();
    if (!Object.hasOwn(snapshot.cards, cardId)) throw new BridgeError('invalid_params', `card_not_found: Card ${cardId} not found`);
    const card = snapshot.cards[cardId]!;
    const turn = snapshot.turns[card.turnId];
    if (!turn) throw new BridgeError('invalid_params', `card_not_found: Card ${cardId} has no owning turn`);
    const botId = turn.botId;
    const action = card.action.action;
    const isBuiltIn = RESERVED_CONFIRMABLE_ACTIONS.has(action);
    if ((!isBuiltIn || action === INSTALL_PLUGIN_ACTION) && isRemoteBridgeCaller()) {
      throw new RemoteMethodForbiddenError('desktop');
    }
    if (always) {
      // Validate Bot + allowlist fail-closed before invoking single-commit ApproveAlways (Improvement #15).
      addRuleParams({ botId, action }, candidate => this.#standingRules.isAllowed(candidate));
    }
    if (always && snapshot.team.bots[botId]?.archived) {
      throw new BridgeError('invalid_params', `Bot ${botId} is archived`);
    }
    if (action === PROPOSE_RULE_ACTION && decision === 'confirmed') {
      const proposed = (card.action.draft as unknown as ProposeRuleDraft | undefined)?.action;
      if (typeof proposed !== 'string' || !this.#standingRules.isAllowed(proposed)) {
        throw new BridgeError('invalid_params', `standing_rule_action_not_allowed: Standing rules are not allowed for ${String(proposed)}`);
      }
    }
    if (!isBuiltIn && decision === 'confirmed') {
      const entry = this.#confirmableByAction.get(action);
      if (entry === undefined) {
        throw new BridgeError('invalid_params', `card_action_unknown: Action ${action} is not registered and cannot be confirmed`);
      }
      if (card.state === 'pending' && this.#conversation.now() < card.expiresAt) {
        if (snapshot.team.bots[botId]?.archived) {
          throw new BridgeError('invalid_params', `bot_archived: Bot ${botId} is archived`);
        }
        const resolved = this.#resolveExtensionCard(card, snapshot);
        if (!resolved || !resolved.ok) {
          throw new BridgeError('invalid_params', resolved?.error ?? 'card_preview_invalid: Extension preview is unavailable');
        }
        const pinnedReport = resolved.card.subject.report;
        if (pinnedReport !== undefined) {
          const current = this.#store.report(botId, pinnedReport.reportId);
          if (!current) {
            throw new BridgeError('invalid_params', `report_not_found: Report ${pinnedReport.reportId} is no longer available`);
          }
          if (current.record.rev !== pinnedReport.rev) {
            throw new BridgeError(
              'invalid_params',
              `report_revision_changed: Report ${pinnedReport.reportId} changed from rev ${pinnedReport.rev} to rev ${current.record.rev}`,
            );
          }
        }
        const refusal = entry.extension.checkBeforeConfirm?.({ card, botId, store: this.#store });
        if (typeof refusal === 'string' && refusal.trim() !== '') {
          throw new BridgeError('invalid_params', refusal);
        }
      }
    }
    try {
      try {
        await (always
          ? this.#conversation.bot.decide(cardId, decision, { always: true })
          : this.#conversation.bot.decide(cardId, decision));
      } catch (error) {
        const current = this.#conversation.bot.snapshot().cards[cardId];
        if (current?.state === 'expired') throw new BridgeError('invalid_params', `card_expired: ${(error as Error).message}`);
        if (current !== undefined && current.state !== 'pending') throw new BridgeError('invalid_params', `card_decided: ${(error as Error).message}`);
        throw error;
      }
    } finally {
      this.changed();
    }
    return null;
  }

  /**
   * The owner stops a confirmed card (ADR-058 D4). A card that is not running or waiting to start refuses with
   * `card_not_running`.
   */
  async cancelCard(params: unknown): Promise<null> {
    const cardId = text(record(params, 'thread.cancelCard').cardId, 'cardId');
    try {
      await this.#conversation.bot.cancelCard(cardId);
    } catch (error) {
      const card = this.#conversation.bot.snapshot().cards[cardId];
      if (card === undefined || card.state !== 'confirmed' || card.result !== undefined || card.error !== undefined) {
        throw new BridgeError('invalid_params', `card_not_running: ${(error as Error).message}`);
      }
      throw error;
    } finally {
      this.changed();
    }
    return null;
  }

  async act(params: unknown): Promise<{ turnId: string } | null> {
    const value = record(params, 'thread.act');
    if (Object.keys(value).length !== 5 || !Object.hasOwn(value, 'values')) {
      throw new BridgeError('invalid_params', 'thread.act needs botId, itemKey, action, actionKey and values');
    }
    const botId = text(value.botId, 'botId');
    const itemKey = text(value.itemKey, 'itemKey');
    const action = text(value.action, 'action');
    const actionKey = text(value.actionKey, 'actionKey');

    if (itemKey.startsWith('q')) {
      const values = record(value.values, 'Question action values');
      if (action !== 'answer' || Object.keys(values).length !== 1) {
        throw new BridgeError('invalid_params', 'A question action must be answer with { answer }');
      }
      const questionId = text(itemKey.slice(1), 'questionId');
      const answer = text(values.answer, 'answer');
      await threadCommand(() => this.#conversation.bot.answer(questionId, answer));
      this.changed();
      return null;
    }
    if (itemKey.startsWith('w')) {
      let turnId: string;
      try {
        turnId = await this.#conversation.submitWidgetAction({ botId, widgetId: itemKey, action, actionKey, values: value.values });
      } catch (error) {
        if (error instanceof WidgetActionInputError) throw new BridgeError('invalid_params', error.message);
        throw error;
      }
      this.changed();
      return { turnId };
    }
    throw new BridgeError('invalid_params', 'Unknown conversation item kind');
  }

  /** A Bot's memory files in its Agent home and its last dream. An archived Bot keeps its home, so it answers too. */
  async memory(params: unknown): Promise<BotMemory> {
    const input = record(params, 'bot.memory');
    const botId = text(input.botId, 'botId');
    const asked = input.note === undefined || input.note === null ? undefined : text(input.note, 'note');
    if (!this.#store.bots().some(bot => bot.id === botId)) throw new StoreConflictError(`Unknown Bot ${botId}`);
    const last = this.#conversation.bot.snapshot().dreams?.bots[botId]?.last, next = this.#conversation.bot.nextDream(botId);
    const home = path.join(this.#agentHomes, botId);
    const files = await readMemoryFiles(home);
    let note: BotMemory['note'];
    if (asked !== undefined) {
      note = await readMemoryNote(home, files.notes?.files ?? [], asked).catch(() => undefined);
      if (note === undefined) throw new BridgeError('invalid_params', `Bot ${botId} has no note ${asked}`);
    }
    return {
      ...files,
      ...(note === undefined ? {} : { note }),
      lastDream: last === undefined ? null : {
        outcome: last.outcome, at: new Date(last.at).toISOString(),
        ...(last.reason === undefined ? {} : { reason: last.reason }),
        ...(last.template === undefined ? {} : { template: last.template, fallback: last.fallback }),
      },
      nextDream: next === undefined ? null : new Date(next).toISOString(),
    };
  }

  /**
   * Shell only (#2704): the path of a Bot's `MEMORY.md`, which the shell opens in its default app or shows in the file
   * manager. The renderer names only the Bot, so it cannot have the shell open any other path.
   */
  async memoryFile(params: unknown): Promise<{ path: string }> {
    const botId = text(record(params, 'bot.memoryFile').botId, 'botId');
    if (!this.#store.bots().some(bot => bot.id === botId)) throw new StoreConflictError(`Unknown Bot ${botId}`);
    const file = await memoryFilePath(path.join(this.#agentHomes, botId));
    if (file === null) throw new BridgeError('method_failed', `Bot ${botId} has no MEMORY.md`);
    return { path: file };
  }

  /**
   * Reports with their summary envelopes. Every stored record was admitted by this build, so one that no longer restores
   * is a Host defect: it is logged, and that one report is placed without an envelope so that the rest of the
   * conversation is still shown. Callers pass only the reports they show.
   */
  /** A widget as a thread lists it; one whose stored record gen-ui refuses is a Host defect, logged and shown without a surface. */
  #widgetView(botId: string, widget: WidgetRecord) {
    return widgetView(
      widget,
      code => console.error(`Widget ${widget.id} of Bot ${botId} is stored with a record gen-ui refuses (${code}); it is shown without a surface.`),
      this.#genui,
    );
  }

  #placeReports(botId: string, reports: readonly ReportRecord[]): { readonly threadId: string; readonly placement: ReportPlacement }[] {
    return reports.map(report => ({
      threadId: report.threadId,
      placement: {
        anchor: report.anchor,
        turnId: report.turnId,
        cites: report.spec.sources.flatMap(source => widgetIdOf(source.binding) ?? []),
        item: reportView(
          report,
          code => console.error(`Report ${report.id} of Bot ${botId} is stored with a record gen-ui refuses (${code}); it is shown without an envelope.`),
          this.#genui,
        ),
      },
    }));
  }

  /**
   * A Bot's Library (`bot.library`, #2733): its widgets and reports by thread, each thread's newest first, the thread
   * with the newest artifact first. Only threads K8 knows are listed, since only they open. An archived Bot answers too.
   */
  async library(params: unknown): Promise<BotLibrary> {
    const botId = text(record(params, 'bot.library').botId, 'botId');
    if (!this.#store.bots().some(bot => bot.id === botId)) throw new StoreConflictError(`Unknown Bot ${botId}`);
    const threads = stateOf(this.#conversation.bot.ledger.snapshot().application).threads;
    const byThread = new Map<string, (ArtifactPlace & { readonly item: ArtifactItem })[]>();
    const add = (threadId: string, anchor: number, item: ArtifactItem) => {
      const thread = Object.hasOwn(threads, threadId) ? threads[threadId] : undefined;
      if (thread?.botId !== botId) return;
      byThread.set(threadId, [...(byThread.get(threadId) ?? []), { anchor, key: item.key, item }]);
    };
    for (const widget of this.#store.widgets(botId)) add(widget.threadId, widget.anchor, this.#widgetView(botId, widget));
    for (const { threadId, placement } of this.#placeReports(botId, this.#store.reports(botId))) add(threadId, placement.anchor, placement.item);
    for (const page of this.#store.pages(botId)) {
      add(page.threadId, page.anchor, {
        kind: 'page',
        key: page.id,
        pageId: page.pageId,
        title: page.title,
        version: page.version,
        versions: page.versions,
      });
    }
    const listed = [...byThread].map(([threadId, artifacts]) => ({ threadId, artifacts: newestFirst(artifacts) }))
      .sort((a, b) => compareNewestFirst(a.artifacts[0]!, b.artifacts[0]!));
    return {
      botId,
      threads: listed.map(({ threadId, artifacts }) => {
        const thread = threads[threadId]!;
        return { threadId, title: thread.origin === 'main' ? null : thread.title, artifacts: artifacts.map(({ item }) => item) };
      }),
    };
  }

  /** Each Bot's rail preview: its latest entry, or a later Turn that ended with a status row once its end time is known. */
  async #previews(asked: ReadonlySet<string>): Promise<Map<string, BotPreview>> {
    const { entries, turns } = this.#store.latest();
    const latest = new Map(entries.map(entry => [entry.botId, entry]));
    // `turns` is in conversation order, so the last status row of a Bot wins.
    const ended = new Map<string, TurnRecord>();
    for (const record of turns) if (showsEnd(record, asked)) ended.set(record.botId, record);
    const previews = new Map<string, BotPreview>();
    for (const botId of new Set([...latest.keys(), ...ended.keys()])) {
      const record = ended.get(botId);
      const at = record && (await this.#terminal(record.turnId, record))?.at;
      const preview = botPreview(latest.get(botId), record && at !== undefined ? { conclusion: turnEnd(record, undefined).conclusion, at } : undefined);
      if (preview) previews.set(botId, preview);
    }
    return previews;
  }

  /**
   * Todo progress of each listed Bot's threads: stored counts once settled, else the fold of `progressTurn`'s activity timeline.
   */
  async #progressByTurn(
    ledger: LedgerState,
    state: CollaborationState,
    botIds: readonly string[],
    records: ReadonlyMap<string, readonly TurnRecord[]>,
  ): Promise<Map<string, TodoProgress>> {
    const storedByTurn = new Map<string, TurnRecord>();
    for (const list of records.values()) for (const row of list) storedByTurn.set(row.turnId, row);
    const taskByTurn = new Map<string, string>();
    for (const intent of Object.values(ledger.intents)) {
      taskByTurn.set(turnForIntent(state.turns, intent.key)?.id ?? intent.key, intent.taskId);
    }
    const listed = new Set(botIds);
    const routines = botRoutines(Object.values(ledger.routines));
    const progress = new Map<string, TodoProgress>();
    await Promise.all(Object.values(state.threads).filter(thread => listed.has(thread.botId)).map(async thread => {
      const facts = threadFacts(ledger, thread.id, OWNER_PRINCIPAL, routines);
      const turnId = progressTurn(facts);
      if (turnId === undefined) return;
      const stored = storedByTurn.get(turnId);
      if (facts.running === undefined && stored?.projection.conclusion !== undefined) {
        if (stored.todoProgress !== undefined) progress.set(turnId, stored.todoProgress);
        return;
      }
      const taskId = taskByTurn.get(turnId) ?? stored?.taskId;
      if (taskId === undefined) return;
      const found = this.#readTodoProgress(taskId);
      if (found !== undefined) progress.set(turnId, found);
    }));
    return progress;
  }

  #readTodoProgress(taskId: string): TodoProgress | undefined {
    if (this.#todoProgress !== undefined) return this.#todoProgress(taskId);
    let tracked = this.#liveProgress.get(taskId);
    if (tracked === undefined) {
      const fold = new LiveTimelineFold(taskId);
      const abort = new AbortController();
      tracked = { fold, abort };
      this.#liveProgress.set(taskId, tracked);
      void (async () => {
        try {
          for await (const entry of this.#server.tasks.events(taskId, { signal: abort.signal })) {
            fold.apply(entry.cursor, entry.event);
          }
        } catch {
          // Live progress is ephemeral; terminal turns fall back to persisted `HostStore.todoProgress`.
        } finally {
          if (this.#liveProgress.get(taskId) === tracked) {
            this.#liveProgress.delete(taskId);
          }
        }
      })();
    }
    const snapshot = tracked.fold.snapshot();
    return snapshot === undefined ? undefined : todoProgress(snapshot);
  }

  /**
   * The terminal display reason and end time (epoch ms) of an ended Turn: stored facts first so compacted K4 intents
   * stay readable, else the live K4 intent or stored task id against the server.
   */
  async #terminal(turnId: string, stored?: TurnRecord): Promise<{ readonly reason?: string; readonly at: number } | undefined> {
    const known = this.#terminals.get(turnId);
    if (known) return known;
    const record = stored ?? this.#store.turn(turnId);
    if (record?.terminalAt !== undefined) {
      const terminal = { ...(record.terminalReason === undefined ? {} : { reason: record.terminalReason }), at: record.terminalAt };
      this.#terminals.set(turnId, terminal);
      return terminal;
    }
    const ledger = this.#conversation.bot.ledger.snapshot();
    const turn = stateOf(ledger.application).turns[turnId];
    const taskId = (turn && ledger.intents[hash(turnIntentKey(turn))]?.taskId)
      ?? this.#conversation.bot.core.intent(turnId)?.taskId
      ?? record?.taskId;
    if (taskId === undefined) return undefined;
    const task = await this.#server.tasks.get(taskId);
    if (task?.result === undefined || task.terminalAt === undefined) return undefined;
    const terminal = { ...(task.result.reason === undefined ? {} : { reason: task.result.reason }), at: Date.parse(task.terminalAt) };
    this.#terminals.set(turnId, terminal);
    return terminal;
  }

  /** When the server created a task (epoch ms), or `undefined` before it is offered. */
  async #startedAt(taskId: string): Promise<number | undefined> {
    const known = this.#created.get(taskId);
    if (known !== undefined) return known;
    const task = await this.#server.tasks.get(taskId);
    if (!task) return undefined;
    const at = Date.parse(task.createdAt);
    this.#created.set(taskId, at);
    return at;
  }
}

/**
 * The requests of a thread's Turns that no owner input of the thread wrote: a Bot-opened thread's first request, a
 * forward (owner or Bot), a routine run and a watch hit. A forward shows the quoted message, its author, its
 * source thread and its note.
 */
function prompts(
  turns: readonly Turn[],
  index: ThreadIndex,
  isWatchHitTurn?: (turnId: string) => boolean,
): Map<string, Omit<PromptItem, 'key' | 'folded'>> {
  const result = new Map<string, Omit<PromptItem, 'key' | 'folded'>>();
  for (const turn of turns) {
    if (turn.forwardedFrom !== undefined) {
      const parts = forwardParts(turn.request);
      const source = index.thread(index.threadOf(turn.forwardedFrom.turnId) ?? '');
      // Forwarded Bot replies carry their accepted bytes in K8 so contentHash matched; strip the next-prompt marker for display.
      const text = parts === undefined ? turn.request : parts.author === 'bot' ? splitReply(parts.text).text : parts.text;
      result.set(turn.id, {
        kind: 'prompt', origin: 'forward', text,
        forward: {
          author: parts?.author ?? (turn.authority === 'owner' ? 'owner' : 'bot'),
          ...(source === undefined ? {} : { from: { botId: source.botId, threadId: source.id, title: source.title } }),
          ...(parts?.note === undefined ? {} : { note: parts.note }),
        },
      });
    } else if (turn.source === 'thread_open' || turn.source === 'thread_message' || turn.source === 'thread_report'
      || turn.source === 'routine') {
      const reports = turn.source === 'thread_report' ? threadReportParts(turn.request) : undefined;
      result.set(turn.id, reports === undefined
        ? { kind: 'prompt', origin: turn.source, text: turn.request }
        : { kind: 'prompt', origin: turn.source, text: reports.map(report => report.summary).join('\n\n'), reports });
    } else if (turn.source === 'user' && turn.authority === 'bot' && isWatchHitTurn?.(turn.id)) {
      result.set(turn.id, { kind: 'prompt', origin: 'watch', text: turn.request });
    }
  }
  return result;
}

/** Where a message of `threadId` can go: the Bot's other open threads, most recent first, then every other listed Bot's `main`. */
function forwardTargets(index: ThreadIndex, threadId: string, botId: string, listed: readonly string[]): ForwardTarget[] {
  const same = index.threads(botId).filter(thread => thread.id !== threadId && thread.state === 'open')
    .sort((a, b) => b.at - a.at).slice(0, FORWARD_SAME_BOT_MAX);
  const mains = listed.filter(id => id !== botId).flatMap(id => index.threads(id).filter(thread => thread.origin === 'main'));
  return [...same, ...mains].map(thread => ({ botId: thread.botId, threadId: thread.id, title: thread.title }));
}
