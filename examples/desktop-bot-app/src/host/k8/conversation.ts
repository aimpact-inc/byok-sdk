import { createHash } from 'node:crypto';
import {
  BotCollaboration, botLedgerOptions, TeamModeError, teamSnapshot as checkTeamSnapshot,
  type AgentMessageInput, type BotExecutionTemplate, type BotOptions, type BotRuntimeAccess, type MessageServer,
  type ProviderConfiguration, type RoutineSummary, type TeamSnapshot, type WatchOptions,
} from '@byok-sdk/bot-collaboration';
import { historyRowFromTurn, PROPOSE_RULE_ACTION, RetentionRefused, stateOf, ThreadError, turnForIntent, type Autonomy, type Card, type CardStart,
  type CollaborationState, type ConfirmableSpec, type ContextTurn, type DraftChoices, type MessageRef, type OutcomeOffer } from '@byok-sdk/bot-collaboration/host-kit';
import { BOT_ACTIVE_THREADS_MAX, type RootBudgetPolicy } from '@byok-sdk/bot-collaboration/rules';
import { WATCH_ACTIONS } from '@byok-sdk/protocol/watch';
import type { ByokServer, DueWake } from '@byok-sdk/server';
import { HostLedger, taskId as k4TaskId, type Json } from '@byok-sdk/server/execution-core';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import type { CliConnectors } from '../cli-connectors/domain.ts';
import { guardPhoneLedgerTransaction, assertPhoneCommitAuthorized } from '../connect/commit-fence.ts';
import { createRemoteSetupConnector, REMOTE_SETUP_BRANCH, type RemoteOnboardingService } from '../connect/remote-onboarding.ts';
import { REMOTE_SETUP_ACTION } from '../connect/remote-onboarding-guidance.ts';
import { CREATE_BOT_BRANCH } from '../conversation/create-bot.ts';
import { CREATE_BOT_ACTION } from '../conversation/create-bot-guidance.ts';
import { cardDecisionRecord, questionDecisionRecord, toolApprovalDecisionRecord } from '../groups/decisions.ts';
import type { NotionService } from '../notion/service.ts';
import { standingRuleConnector, StandingRulesService } from '../rules/service.ts';
import type { HostStore } from '../store/store.ts';
import type { TurnUsageSink } from '../usage/types.ts';
import type { ResolvedToolApproval, TaskOwner } from '../task-links.ts';
import type { BotProfile, HiddenRootKind, InputEntry, Roster, TopicDecisionRecord, TurnProjection, WidgetActionSubmission, WidgetCaller } from '../store/types.ts';
import { CLOUDFLARE_PUT_SECRET } from '../watch/service.ts';

/** K8's side of a card connector (watch and Cloudflare cards), bound after K8 exists. */
export interface CardPort {
  /** The Bot and Turn of a card, or undefined when K8 has no such card or its Bot is archived. */
  owner(cardId: string): { readonly botId: string; readonly turnId: string } | undefined;
  /** K8 `settleCard`. A refusal (`card_not_running`: cancelled, past its deadline) needs nothing more. */
  settle(cardId: string, outcome: { result: Json } | { error: string }): Promise<unknown>;
}

type BotServer = ConstructorParameters<typeof BotCollaboration>[0] & MessageServer & {
  readonly tasks: MessageServer['tasks'] & Pick<ByokServer['tasks'], 'approvals'> & Partial<Pick<ByokServer['tasks'], 'deviceTerminal'>>;
};

/** The principal of every owner command of this Host: the one person at this device. Its last viewed positions decide `ready_for_review`. */
export const OWNER_PRINCIPAL = 'owner';

/** The HostLedger tenant this Host opens its K8 ledger under. */
export const k8LedgerTenant = (productId: string): string => `product:${productId}`;

/** All Bot Turn actions offered on this Host (K8 places `confirmable_action` on executor thread Turns only). */
const TURN_ACTIONS = [
  'continue_thread', 'ask_user', 'confirmable_action', 'propose_rule', 'create_routine', 'update_routine', 'cancel_routine',
  'open_thread', 'message_thread', 'forward_to_thread', 'retitle_thread', 'retarget_thread', 'react',
] as const satisfies readonly NonNullable<NonNullable<OutcomeOffer['actions']>['turn']>[number][];

/**
 * The time zones a Bot may schedule in: the device's own zone first, then UTC. K8 offers them in the outcome schema,
 * so a Bot can name only these. A device without a resolvable IANA zone offers UTC alone.
 */
export function routineTimeZones(local: string | undefined = Intl.DateTimeFormat().resolvedOptions().timeZone): string[] {
  let zone: string | undefined;
  try {
    zone = local && local !== 'UTC' ? new Intl.DateTimeFormat('en-US', { timeZone: local }).resolvedOptions().timeZone : undefined;
  } catch {
    zone = undefined;
  }
  return zone === undefined || zone === 'UTC' || zone === 'Etc/UTC' ? ['UTC'] : [zone, 'UTC'];
}

/** Retention keeps moved command records for K8's replay window, which K8 requires to be at least seven days. */
const RETENTION_MS = 7 * 86_400_000;

export interface ConversationOptions {
  /** The embedded server. Its `wake.consume` and `agentMessage.consume` must call this conversation's `consume` and `consumeMessage`. */
  readonly server: BotServer;
  readonly turnUsageSink?: TurnUsageSink;
  readonly productId: string;
  /** The K8 ledger file, beside the Host store under `<hostStorageRoot>/host/`. The conversation opens and closes it. */
  readonly ledgerFile: string;
  readonly store: HostStore;
  /** K8's base template. Its `agentRef.agentId` names K8's default Bot, which every call here overrides. */
  readonly execution: BotExecutionTemplate;
  /** The brand catalog as K8 `models`: a Bot's `model` is one of these keys. */
  readonly models: Readonly<Record<string, BotExecutionTemplate>>;
  /** Optional initial provider configuration; the K8 ledger owns subsequent edits (ADR-064 D3). */
  readonly providers?: ProviderConfiguration;
  /** Device runtime capabilities, K8 Turn admission, quota reads and reader session pinning (ADR-064 D5/D6, ADR-057 D4). */
  readonly runtime?: BotRuntimeAccess;
  /** Local resource folders granted to a Bot's executor reader Turns (ADR-043 revised). */
  readonly resourceFolders?: NonNullable<BotOptions['resourceFolders']>;
  /** Invoked synchronously after K8 is constructed, before `recover()`, so `DaemonConfig.resolveOfferOptions` can bind immediately. */
  readonly onBotCreated?: (bot: BotCollaboration) => void;
  /** K8's `dreaming` from the user's settings (`dreamingOption`): `false` turns dreaming off and ends open dream routines. */
  readonly dreaming: { readonly models: readonly string[] } | false;
  /** The IANA zones a Bot may schedule routines in ({@link routineTimeZones}). */
  readonly timeZones: readonly string[];
  /** Watches (ADR-059), when this Host ships a watch Worker template. Absent: K8 has no watch section or branch. */
  readonly watches?: ConversationWatches;
  /** Per-Bot draft enum choices evaluated on Turn freeze (fills `create_bot` model/tools/skills from the live catalog). */
  readonly draftChoices: (botId: string) => DraftChoices;
  /** Bot-roster connector chained after the watch connector to handle confirmed `create_bot` cards. */
  readonly botCreator: (port: CardPort, conversation: () => Conversation) => (card: CardStart, signal: AbortSignal) => boolean;
  /** Optional guided mobile remote-access onboarding controller for confirmed `remote_setup` cards (#3093). */
  readonly remoteOnboarding?: () => RemoteOnboardingService | undefined;
  /** Optional product-supplied K8 `confirmable_action` branches and their isolated connectors. */
  readonly confirmableExtensions?: readonly ConversationConfirmable[];
  /** Standing auto-confirm rules service (ADR-0084); defaults to a service over `store`. */
  readonly standingRules?: StandingRulesService;
  /** Signalled after outbox projections reach the store, so views reading it refresh. */
  readonly changed?: () => void;
  readonly now?: () => number;
}

/** Built-in Host and K8 confirmable action names that product extensions may never claim or shadow. */
export const RESERVED_CONFIRMABLE_ACTIONS: ReadonlySet<string> = new Set([
  CREATE_BOT_ACTION,
  REMOTE_SETUP_ACTION,
  PROPOSE_RULE_ACTION,
  CLOUDFLARE_PUT_SECRET,
  ...WATCH_ACTIONS,
]);

/** Runtime services handed to a custom K8 `confirmable_action` extension connector when a confirmed card starts. */
export interface ConfirmableExtensionContext {
  readonly store: HostStore;
  readonly port: CardPort;
  readonly cliConnectors: CliConnectors;
  readonly notion: NotionService;
  readonly changed: () => void;
  readonly closed: () => boolean;
  readonly now: () => number;
}

/** Product-supplied K8 `confirmable_action` extension registered via `extensions/host.ts` or `HostCompositionOptions`. */
export interface ConfirmableExtension {
  /** One or more K8 `confirmable_action` branch specs (`action`, closed draft JSON Schema, `runDeadlineMs`). */
  readonly branches: readonly ConfirmableSpec[];
  /** Optional prompt guidance appended to the Bot's base instruction when this extension is registered. */
  readonly guidance?: string;
  /** Optional dynamic per-Bot draft enum choices merged into K8's `draftChoices` on Turn freeze (scoped strictly to `branches`). */
  readonly draftChoices?: (botId: string) => DraftChoices;
  /**
   * Handles confirmed cards whose `action` belongs to this extension's `branches`.
   * Return `true` when claimed (settling via `port.settle(card.id, ...)`), or `false` to pass.
   */
  connector(context: ConfirmableExtensionContext): (card: CardStart, signal: AbortSignal) => boolean;
}

/** Low-level bound confirmable extension passed to `Conversation.open`. */
export interface ConversationConfirmable {
  readonly branches: readonly ConfirmableSpec[];
  readonly connector: (port: CardPort) => (card: CardStart, signal: AbortSignal) => boolean;
}

/**
 * Validates custom confirmable branches fail-closed: rejects empty action names, collisions with built-in Host/K8
 * actions (including any `watch_*` name), and duplicate actions across extensions.
 */
export function validateConfirmableExtensions(
  extensions: readonly { readonly branches: readonly ConfirmableSpec[] }[] | undefined,
): ConfirmableSpec[] {
  if (extensions === undefined || extensions.length === 0) return [];
  const seen = new Set<string>();
  const specs: ConfirmableSpec[] = [];
  for (const extension of extensions) {
    for (const branch of extension.branches) {
      const action = branch.action;
      if (typeof action !== 'string' || action.trim() === '') {
        throw new Error('Confirmable extension branch action must be a non-empty string');
      }
      if (RESERVED_CONFIRMABLE_ACTIONS.has(action) || action.startsWith('watch_')) {
        throw new Error(`Confirmable extension action ${JSON.stringify(action)} collides with a built-in Host action`);
      }
      if (seen.has(action)) {
        throw new Error(`Duplicate confirmable extension action ${JSON.stringify(action)}`);
      }
      seen.add(action);
      specs.push(branch);
    }
  }
  return specs;
}

/** The Host's own watches add to K8: its `watches` option, the Host's own Cloudflare branches, and their connector. */
export interface ConversationWatches {
  readonly options: WatchOptions;
  /** While connected, K8 adds its `watch_*` branches and the Host adds its Cloudflare branches (ADR-059 D9). */
  connected(): boolean;
  /** The Host's own branches beside K8's watch branches (`cloudflare_put_secret`). */
  confirmable(): readonly ConfirmableSpec[];
  /** Takes over a watch or Cloudflare card and returns true; returns false for any other card. */
  connector(port: CardPort): (card: CardStart, signal: AbortSignal) => boolean;
}

/** The accepted reply of a Turn whose outcome committed, read back from the server and checked against K8's acceptance record. */
export class ReplyReadbackError extends Error {
  readonly turnId: string;
  constructor(turnId: string, reason: string) {
    super(`Reply of Turn ${turnId}: ${reason}`);
    this.turnId = turnId;
    this.name = 'ReplyReadbackError';
  }
}

function teamSnapshot(roster: Roster): TeamSnapshot {
  return {
    revision: roster.revision,
    // K8 has no preset field; strip it at the snapshot boundary.
    bots: roster.bots.map(({ preset: _preset, ...bot }) => ({ ...bot, mainBot: false })),
  };
}
/**
 * What K8 offers every Bot Turn of this Host. A Bot splits work into its own threads, forwards owner input between
 * them (ADR-057 D3, D4b), reacts to human inputs of the thread (ADR-057 §7), and schedules its own routines in the
 * device's zones; each occurrence is a Turn in the routine's own thread (#2713, ADR-057 D8). `confirmable_action`
 * is always offered with the Host's `create_bot` branch (K8 places `confirmable_action` on executor thread Turns only);
 * K8's `watch_*` branches and the Host's Cloudflare branches still join only while watches are connected (ADR-059 D9).
 * Browser and desktop tools run as MCP tools on reader Turns (ADR-058 D1).
 */
export function hostOffer(options: Pick<ConversationOptions, 'timeZones' | 'watches' | 'remoteOnboarding' | 'confirmableExtensions'>): OutcomeOffer {
  const watching = options.watches?.connected() === true;
  const confirmable: ConfirmableSpec[] = [
    CREATE_BOT_BRANCH,
    ...(options.remoteOnboarding === undefined ? [] : [REMOTE_SETUP_BRANCH]),
    ...(watching ? options.watches!.confirmable() : []),
    ...validateConfirmableExtensions(options.confirmableExtensions),
  ];
  return { actions: { turn: [...TURN_ACTIONS] }, confirmable, timeZones: options.timeZones };
}
/** The Bot and Turn of a card, while its Bot is not archived. */
function cardOwner(bot: BotCollaboration, cardId: string): { botId: string; turnId: string } | undefined {
  const { cards, turns, team } = bot.snapshot();
  const card = cards[cardId];
  const turn = card && turns[card.turnId];
  if (!turn || team.bots[turn.botId]?.archived) return undefined;
  return { botId: turn.botId, turnId: turn.id };
}
function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/**
 * K8 integration (#1499 s1.4): K8 `BotCollaboration` in `team: 'external'` mode with the Host store as team and history
 * authority. The store is written first and K8 second, so a restart can always finish a command from the store.
 */
export class Conversation {
  private readonly options: ConversationOptions;
  readonly bot: BotCollaboration;
  /** K8's current `models`: `options.models` until {@link setModels} replaces them. */
  private models: Readonly<Record<string, BotExecutionTemplate>>;
  private closed = false;
  private flushing: Promise<void> | undefined;
  private flushAgain = false;
  private constructor(options: ConversationOptions, bot: BotCollaboration) {
    this.options = options;
    this.bot = bot;
    this.models = options.models;
  }

  /** Opens K8, sends the store's roster, recovers K8 and finishes every send that the store holds but K8 may not. */
  static async open(options: ConversationOptions): Promise<Conversation> {
    let conversation: Conversation | undefined;
    const bound = () => {
      if (!conversation) throw new Error('Conversation is not open yet');
      return conversation;
    };
    const offer = hostOffer(options);
    const rules = options.standingRules ?? new StandingRulesService(options.store, options.changed ?? (() => {}));
    const ledger = new HostLedger(options.ledgerFile, k8LedgerTenant(options.productId), botLedgerOptions);
    const rawLedgerTransaction = ledger.transaction.bind(ledger);
    ledger.transaction = ((work, ...rest) => guardPhoneLedgerTransaction(() => rawLedgerTransaction(work, ...rest))) as typeof ledger.transaction;
    let bot: BotCollaboration;
    try {
      bot = new BotCollaboration(options.server, ledger, {
        botId: options.execution.payload.agentRef.agentId, owner: OWNER_PRINCIPAL, execution: options.execution, models: { ...options.models },
        ...(options.providers === undefined ? {} : { providers: options.providers }),
        ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
        ...(options.resourceFolders === undefined ? {} : { resourceFolders: options.resourceFolders }),
        team: 'external', dreaming: options.dreaming,
        outcome: offer,
        draftChoices: options.draftChoices,
        matchStandingRule: (botId, action) => rules.match(botId, action),
        connector: (() => {
          const port: CardPort = {
            owner: cardId => cardOwner(bound().bot, cardId),
            settle: (cardId, outcome) => bound().bot.settleCard(cardId, outcome),
          };
          const chain = [
            ...(options.watches ? [options.watches.connector(port)] : []),
            options.botCreator(port, bound),
            ...(options.remoteOnboarding
              ? [createRemoteSetupConnector(options.remoteOnboarding, port, () => conversation?.closed ?? true)]
              : []),
            standingRuleConnector({ rules, changed: () => options.changed?.(), closed: () => conversation?.closed ?? true }, port),
            ...(options.confirmableExtensions ?? []).map(extension => {
              const allowed = new Set(extension.branches.map(branch => branch.action));
              const handle = extension.connector(port);
              return (card: CardStart, signal: AbortSignal) => allowed.has(card.action) && handle(card, signal);
            }),
          ];
          return {
            start: (card, signal) => {
              for (const handler of chain) {
                if (handler(card, signal)) return;
              }
              throw new Error(`This Host has no connector for ${card.action}`);
            },
          } satisfies BotOptions['connector'];
        })(),
        ...(options.watches ? { watches: options.watches.options } : {}),
        history: input => bound().history(input),
        onOutbox: signal => bound().settle(signal),
        ...(options.now ? { now: options.now } : {}),
      });
    } catch (error) {
      ledger.close();
      throw error;
    }
    conversation = new Conversation(options, bot);
    options.onBotCreated?.(bot);
    try {
      await options.store.backfillTopicDecisions(() => bound().retainedTopicDecisions());
      await conversation.applyRoster(options.store.roster());
      await bot.recover();
      for (const input of options.store.unboundInputs()) {
        try {
          await conversation.sendInput(input);
        } catch (error) {
          // The entry now keeps the refusal; the Host opens.
          if (!(error instanceof ThreadError)) throw error;
        }
      }
      await conversation.settle();
    } catch (error) {
      await conversation.close();
      throw error;
    }
    return conversation;
  }

  /** Server wake consumer. */
  consume(wake: DueWake, signal: AbortSignal): Promise<void> { return this.bot.consume(wake, signal); }
  /** Server Agent message consumer. */
  consumeMessage(input: AgentMessageInput): ReturnType<BotCollaboration['consumeMessage']> { return this.bot.consumeMessage(input); }

  /**
   * One user send to a thread, keyed by the renderer's action id (reused on retry). The transcript entry commits before
   * K8 sees the input; an input whose K8 commit is unknown is finished at the next open through `inputRoot`. Returns the
   * Turn id. A thread that is not the Bot's, or is closed, refuses before the store writes; one that closes after the
   * write refuses in K8, and the entry keeps K8's code (ADR-057 D4a: nothing moves to `main`).
   */
  async send(actionId: string, botId: string, threadId: string, text: string, rootBudget?: RootBudgetPolicy): Promise<string> {
    assertPhoneCommitAuthorized();
    const thread = Object.hasOwn(this.bot.snapshot().threads, threadId) ? this.bot.snapshot().threads[threadId] : undefined;
    if (thread?.botId !== botId) throw new ThreadError('thread_bot_mismatch', 'The thread is not one of this Bot');
    if (thread.state !== 'open') throw new ThreadError('thread_closed', 'The thread is closed');
    return this.sendInput(this.options.store.recordInput(actionId, botId, threadId, text), rootBudget);
  }

  /** The store returns the original input on replay, even if the action is gone from the current widget. */
  async submitWidgetAction(submission: WidgetActionSubmission): Promise<string> {
    return this.sendInput(this.options.store.recordWidgetAction(submission));
  }

  /** Sends a stored input to K8 once; a refusal of its thread is recorded on the entry and thrown. */
  private async sendInput({ actionId, threadId, text, turnId: bound, refused }: InputEntry, rootBudget?: RootBudgetPolicy): Promise<string> {
    if (bound !== undefined) return bound;
    if (refused !== undefined) throw new ThreadError(refused as ThreadError['code'], 'K8 refused this input');
    const target = { threadId, ...(rootBudget === undefined ? {} : { rootBudget }) };
    let turnId: string;
    try {
      turnId = this.bot.inputRoot(actionId, target) ?? await this.bot.input(actionId, text, target);
    } catch (error) {
      if (error instanceof ThreadError) this.options.store.refuseInput(actionId, error.code);
      throw error;
    }
    this.options.store.bindInput(actionId, turnId);
    return turnId;
  }

  /** Advances one thread's context epoch. Frozen Turns, K8 cards and questions are untouched. */
  clear(actionId: string, botId: string, threadId: string): void { this.options.store.recordClear(actionId, botId, threadId); }

  /** ADR-057 D7 / ADR-064 D4: opens an owner thread under the renderer's request id (reused on retry), optionally pinning a provider. It starts no Turn. */
  openThread(botId: string, requestId: string, title: string, provider?: string): Promise<string> {
    assertPhoneCommitAuthorized();
    return this.bot.openThread(botId, { requestId, title, ...(provider === undefined ? {} : { provider }) });
  }

  async reviewThread(threadId: string, endSeq: number, action: 'close' | 'park' | 'later' | 'resume'): Promise<boolean> {
    const applied = await this.bot.reviewThread(threadId, endSeq, action);
    if (applied && action === 'close') await this.settleThreadCleanups();
    return applied;
  }

  /** ADR-057 D4a / D7: K8 disposes of what is open in the thread and finishes any immediately ready session cleanups. */
  async closeThread(threadId: string): Promise<void> {
    await this.bot.closeThread(threadId);
    await this.settleThreadCleanups();
  }

  reopenThread(threadId: string): Promise<void> { return this.bot.reopenThread(threadId); }

  /** ADR-057 D9: renames any non-`main` thread. */
  renameThread(threadId: string, title: string): Promise<void> { return this.bot.renameThread(threadId, title); }

  /** ADR-064 D3 / D6: persists App-level and Bot-level provider settings in the K8 ledger (single source of truth). */
  setProviderConfiguration(configuration: ProviderConfiguration): Promise<void> {
    return this.bot.setProviderConfiguration(configuration);
  }

  /** ADR-064 D5: clears a provider's runtime exhaustion mark on the named device. */
  clearProviderExhaustion(deviceId: string, provider: string): Promise<void> {
    return this.bot.clearProviderExhaustion(deviceId, provider);
  }

  /** ADR-057 D6: the owner saw the thread up to now; its `ready_for_review` ends until another Turn ends. */
  markThreadViewed(threadId: string): Promise<number> {
    assertPhoneCommitAuthorized();
    return this.bot.markThreadViewed(threadId);
  }

  /**
   * ADR-057 D4b: forwards an owner input or a Bot reply to a thread of any Bot. A Bot reply's body is the transcript's,
   * which K8 checks against the reply's `contentHash`. A repeat of the same message to the same thread is the same Turn.
   */
  forward(ref: MessageRef, target: { botId: string; threadId: string; note?: string; body?: string; rootBudget?: RootBudgetPolicy }): Promise<string> {
    return this.bot.forward(ref, target);
  }

  /**
   * Creates or edits a Bot: the store commits the roster, then K8 receives it. The candidate passes K8's own snapshot check
   * first, and a created or re-pointed Bot needs a catalog template, so K8 never refuses a committed roster at a later open.
   * A Bot whose template left the catalog later keeps it until it is re-pointed: K8 keeps that Bot's Turns blocked.
   */
  async saveBot(profile: BotProfile): Promise<void> {
    await this.applyRoster(this.options.store.saveBot(profile, (candidate, prior) => {
      checkTeamSnapshot(teamSnapshot(candidate));
      if (prior?.model !== profile.model && !Object.hasOwn(this.models, profile.model)) throw new Error(`Unavailable model: ${profile.model}`);
    }));
  }

  /** Applies a Bot's autonomy under the owner principal (K8 `setBotAutonomy`). */
  async setBotAutonomy(botId: string, autonomy: Autonomy): Promise<void> {
    await this.bot.setBotAutonomy(botId, autonomy, { id: OWNER_PRINCIPAL, kind: 'human' });
  }

  /** K8's side of a widget call from one task: its Turn while K8 has committed no cancel and no end for it. */
  widgetCaller(taskId: string, agentRef: { readonly agentId: string; readonly profileRevision: string }): WidgetCaller {
    return {
      activeTurn: () => {
        const intent = Object.values(this.bot.ledger.snapshot().intents).find(row => row.taskId === taskId);
        if (!intent || intent.conclusion !== undefined || intent.cancelReason !== undefined) return undefined;
        const frozen = intent.execution.payload.agentRef;
        if (frozen.agentId !== agentRef.agentId || frozen.profileRevision !== agentRef.profileRevision) return undefined;
        const { turns } = this.bot.snapshot();
        const turn = turns[intent.key];
        if (!turn || turn.conclusion !== undefined || turn.botId !== agentRef.agentId || turn.threadId === undefined) return undefined;
        return { ...turn, threadId: turn.threadId };
      },
      inputRoot: (actionId, threadId) => this.bot.inputRoot(actionId, { threadId }),
    };
  }

  /**
   * The Bot and Turn of each task K8's ledger holds, by task id. An intent's key is its Turn's id; its task id is the
   * current execution generation's, so a Turn that K8 runs again gets a new task id and the earlier one has no owner here.
   */
  taskOwners(): Map<string, TaskOwner> {
    const ledger = this.bot.ledger.snapshot();
    const { turns } = stateOf(ledger.application);
    const owners = new Map<string, TaskOwner>();
    for (const intent of Object.values(ledger.intents)) {
      const turn = turns[intent.key];
      owners.set(intent.taskId, turn
        ? { botId: turn.botId, turnId: turn.id, ...(turn.ordinal === undefined ? {} : { turnOrdinal: turn.ordinal }) }
        : { botId: intent.execution.payload.agentRef.agentId });
    }
    return owners;
  }

  /** K8 can retain a Bot execution when its model disappears, and open work keeps its frozen toolsets. */
  activeToolsetUses(): { botId: string; toolsets: readonly string[] }[] {
    const { intents, executions } = this.bot.ledger.snapshot();
    const { bots } = this.bot.snapshot().team;
    return [
      ...Object.values(bots).filter(bot => !bot.archived).map(bot => ({
        botId: bot.id,
        toolsets: [...(bot.toolsets ?? []), ...(bot.execution.payload.requiredToolsets ?? [])],
      })),
      ...Object.values(intents).filter(intent => intent.conclusion === undefined).map(({ execution, taskId }) => ({
        botId: execution.payload.agentRef.agentId,
        toolsets: [...(execution.payload.requiredToolsets ?? []), ...(executions[taskId]?.input.payload.requiredToolsets ?? [])],
      })),
    ];
  }

  /** A retained model or unfinished intent can still use a skill after its saved selection changes. */
  activeSkillUses(): { botId: string; skills: readonly string[] }[] {
    const { intents, executions } = this.bot.ledger.snapshot();
    const { bots } = this.bot.snapshot().team;
    return [
      ...Object.values(bots).filter(bot => !bot.archived).map(bot => ({
        botId: bot.id,
        skills: [...(bot.skills ?? []), ...(bot.execution.payload.requiredSkills ?? [])],
      })),
      ...Object.values(intents).filter(intent => intent.conclusion === undefined).map(({ execution, taskId }) => ({
        botId: execution.payload.agentRef.agentId,
        skills: [...(execution.payload.requiredSkills ?? []), ...(executions[taskId]?.input.payload.requiredSkills ?? [])],
      })),
    ];
  }

  /** Replaces K8's catalog. K8 refuses a catalog it cannot take and changes nothing; a Bot whose model left keeps its Turns blocked. */
  async setModels(models: Readonly<Record<string, BotExecutionTemplate>>): Promise<void> {
    await this.bot.setModels(models);
    this.models = models;
  }

  /** The Host's offer changed (the watch connection or its secrets): Turns frozen from now on take it. */
  async offerChanged(): Promise<void> {
    const offer = hostOffer(this.options);
    await this.bot.setOffer(offer);
  }

  /** The Bot's routines, each with its thread and next run (K8 `routines`). */
  routines(botId: string): RoutineSummary[] { return this.bot.routines(botId); }

  /** Pauses, resumes or completes one of the Bot's routines. Completing it stops new runs; a running Turn finishes. */
  async setRoutineLifecycle(botId: string, routineId: string, lifecycle: 'active' | 'paused' | 'completed'): Promise<void> {
    await this.bot.setRoutineLifecycle(botId, routineId, lifecycle);
  }

  /** Archives a Bot for good: the store commits the roster, then K8 receives it. */
  async archiveBot(id: string): Promise<void> { await this.applyRoster(this.options.store.archiveBot(id)); }

  /** Current model execution templates registered with K8. */
  modelTemplates(): Readonly<Record<string, BotExecutionTemplate>> { return this.models; }

  /** The id of a Bot's `main` thread, where the owner talks to its coordinator. */
  mainThreadId(botId: string): string { return this.bot.mainThreadId(botId); }

  async close(): Promise<void> {
    this.closed = true;
    try {
      await this.bot.close();
    } finally {
      this.bot.ledger.close();
    }
  }

  /** Sends the roster. On `stale_team` the store wins: it moves the roster above K8's revision and sends it again. */
  private async applyRoster(roster: Roster): Promise<void> {
    if (roster.revision === 0) return;
    try {
      await this.bot.applyTeam(teamSnapshot(roster));
    } catch (error) {
      if (!(error instanceof TeamModeError) || error.code !== 'stale_team') throw error;
      await this.bot.applyTeam(teamSnapshot(this.options.store.raiseRevision(this.bot.snapshot().team.external!.revision)));
    }
  }

  /**
   * K8 `history`: the thread's ended Turns after the thread's clear epoch, with the reply the user saw; `threadId: null`
   * (a dream) reads every thread. Projections flush first. On main, a group topic's Turn reads only that topic's Turns and
   * any other Turn reads none of a topic's (ADR-0080): the topic so far comes in the Turn's own request.
   */
  private async history({ botId, threadId, turnId }: { botId: string; threadId: string | null; turnId: string }): Promise<readonly ContextTurn[]> {
    await this.flushProjections();
    let rows = this.options.store.history(botId, threadId, turnId);
    if (threadId === this.bot.mainThreadId(botId)) {
      const turns = this.bot.snapshot().turns;
      const turn = turns[turnId];
      const topics = this.topicRoots(botId);
      const hidden = this.hiddenRoots(botId);
      // A forward runs before the Host records it: it belongs to the topic of the reply it forwards.
      const source = turn?.forwardedFrom === undefined ? undefined : turns[turn.forwardedFrom.turnId];
      const topic = turn === undefined ? undefined : topics.get(turn.root) ?? (source && this.topicRoots(source.botId).get(source.root));
      if (turn?.source === 'answer' && topic !== undefined) {
        this.options.store.recordTopicForward(turn.root, topic, botId, 'answer');
      }
      if (topic !== undefined) {
        rows = rows.filter(row => topics.get(row.projection.root) === topic);
      } else if (turn !== undefined && hidden.has(turn.root)) {
        rows = rows.filter(row => row.projection.root === turn.root);
      } else {
        const answerRoot = turn?.source === 'answer' ? turn.root : undefined;
        const hiddenOrigin = answerRoot === undefined ? undefined : this.answerHiddenRoot(botId, threadId, answerRoot, hidden);
        rows = hiddenOrigin !== undefined
          ? rows.filter(row => row.projection.root === hiddenOrigin || row.projection.root === answerRoot)
          : rows.filter(row => topics.get(row.projection.root) === undefined && !hidden.has(row.projection.root));
      }
    }
    return rows
      .map(turn => historyRowFromTurn({ ...turn.projection, ...(turn.reply === undefined ? {} : { reply: turn.reply }) }));
  }

  /** The roots of the Bot's `main` Turns that group topics started, each with its topic (ADR-0080). */
  topicRoots(botId: string): Map<string, string> {
    const { inputs, forwards } = this.options.store.botTopicKeys(botId);
    const threadId = this.bot.mainThreadId(botId);
    const turnByAction = new Map<string, string>();
    for (const entry of this.options.store.transcript(threadId)) {
      if (entry.kind === 'input' && entry.turnId !== undefined) turnByAction.set(entry.actionId, entry.turnId);
    }
    const storedTurns = this.options.store.turns(botId);
    const storedByTurn = new Map(storedTurns.map(turn => [turn.turnId, turn]));
    for (const { actionId, topicId } of inputs) {
      const turnId = turnByAction.get(actionId);
      // Bound inputs stay durable in the store after K8's 7-day replay record expires; K8 lookup covers only unbound ones.
      const root = turnId !== undefined
        ? (storedByTurn.get(turnId)?.root ?? turnId)
        : this.bot.inputRoot(actionId, { threadId });
      if (root !== undefined) forwards.set(root, topicId);
    }
    // Carry topic ownership from live answered questions on any thread of this Bot into their answer Turn roots.
    const state = this.bot.snapshot();
    let grew = true;
    while (grew) {
      grew = false;
      for (const question of Object.values(state.questions)) {
        if (question.answer === undefined) continue;
        const origin = state.turns[question.turnId] ?? storedByTurn.get(question.turnId);
        if (!origin || origin.botId !== botId) continue;
        const answerRoot = hash(['answer', question.id]);
        if (forwards.has(answerRoot)) continue;
        const topicId = forwards.get(origin.root);
        if (topicId !== undefined) {
          forwards.set(answerRoot, topicId);
          grew = true;
        }
      }
    }
    return forwards;
  }

  /** Old Hosts acknowledged projections without storing decisions. Read retained evidence once, before recovery. */
  private async retainedTopicDecisions() {
    const ledger = this.bot.ledger.snapshot();
    const state = stateOf(ledger.application);
    const rows: (TopicDecisionRecord & { answerRoot?: string })[] = [];
    const roots = new Map<string, Map<string, string>>();
    const topicOf = (turn: CollaborationState['turns'][string] | undefined) => {
      if (!turn) return undefined;
      let topics = roots.get(turn.botId);
      if (!topics) {
        topics = this.topicRoots(turn.botId);
        roots.set(turn.botId, topics);
      }
      return topics.get(turn.root);
    };
    for (const question of Object.values(state.questions)) {
      if (question.answer === undefined) continue;
      const turn = state.turns[question.turnId];
      const topicId = topicOf(turn);
      if (turn && topicId !== undefined) rows.push({
        ...questionDecisionRecord(topicId, turn.botId, question), answerRoot: hash(['answer', question.id]),
      });
    }
    for (const card of Object.values(state.cards)) {
      const turn = state.turns[card.turnId];
      const topicId = topicOf(turn);
      if (!turn || topicId === undefined) continue;
      const decision = cardDecisionRecord(topicId, turn.botId, card);
      if (decision) rows.push(decision);
    }
    for (const intent of Object.values(ledger.intents)) {
      const turn = turnForIntent(state.turns, intent.key);
      const topicId = topicOf(turn);
      if (!turn || topicId === undefined) continue;
      for (let gen = 0; gen <= intent.generation; gen++) {
        const taskId = gen === intent.generation ? intent.taskId : k4TaskId(intent.key, gen);
        if (gen !== intent.generation && !Object.hasOwn(ledger.executions, taskId)) continue;
        const snapshot = await this.options.server.tasks.approvals(taskId);
        for (const item of snapshot?.items ?? []) {
          if (item.status === 'pending' || item.resolvedAt === undefined) continue;
          rows.push(toolApprovalDecisionRecord(topicId, turn.botId, {
            taskId, approvalId: item.approvalId ?? hash(['resolution', item.sourceEnvelopeIds]),
            kind: item.status === 'approved' ? 'approve' : 'decline',
            question: item.summary ?? '', at: Date.parse(item.resolvedAt),
          }));
        }
      }
    }
    return rows;
  }

  /** Resolves the topic owning `turnId` (if any), following answered-question roots and in-flight forwards. */
  private topicOfTurn(
    turnId: string,
    state: CollaborationState = this.bot.snapshot(),
    seen = new Set<string>(),
  ): { readonly topicId: string; readonly botId: string } | undefined {
    if (seen.has(turnId)) return undefined;
    seen.add(turnId);
    const live = state.turns[turnId];
    const stored = live === undefined ? this.options.store.turn(turnId) : undefined;
    const turn = live ?? stored?.projection;
    if (!turn) return undefined;
    const direct = this.topicRoots(turn.botId).get(turn.root);
    if (direct !== undefined) return { topicId: direct, botId: turn.botId };
    // A forward's Turn can run before `recordTopicForward` commits; trace its `forwardedFrom` source Turn.
    const rootTurn = turn.root === turn.id ? turn : (state.turns[turn.root] ?? this.options.store.turn(turn.root)?.projection);
    if (rootTurn?.forwardedFrom !== undefined) {
      const source = this.topicOfTurn(rootTurn.forwardedFrom.turnId, state, seen);
      if (source !== undefined) return { topicId: source.topicId, botId: turn.botId };
    }
    return undefined;
  }

  /** Resolves the topic owning server `taskId` (if any) via K8's intent ledger. */
  private topicOfTask(taskId: string): { readonly topicId: string; readonly botId: string } | undefined {
    const ledger = this.bot.ledger.snapshot();
    const state = stateOf(ledger.application);
    let turnId: string | undefined;
    for (const intent of Object.values(ledger.intents)) {
      if (intent.taskId === taskId) {
        turnId = turnForIntent(state.turns, intent.key)?.id ?? intent.key;
        break;
      }
      for (let gen = 0; gen < intent.generation; gen++) {
        if (k4TaskId(intent.key, gen) === taskId) {
          turnId = turnForIntent(state.turns, intent.key)?.id ?? intent.key;
          break;
        }
      }
      if (turnId !== undefined) break;
    }
    if (turnId === undefined) return undefined;
    return this.topicOfTurn(turnId, state);
  }

  /** Persists a resolved tool approval in `topic_decisions` when its task belongs to a topic. */
  recordToolApprovalDecision(decision: ResolvedToolApproval): boolean {
    const owner = this.topicOfTask(decision.taskId);
    if (owner === undefined) return false;
    return this.options.store.recordTopicDecision(toolApprovalDecisionRecord(owner.topicId, owner.botId, decision));
  }

  /** Persists touched file paths from a runtime `tool_use` event in `topic_files` when its task belongs to a topic. */
  recordTaskFiles(taskId: string, paths: readonly string[]): void {
    if (!paths.length) return;
    const owner = this.topicOfTask(taskId);
    if (owner === undefined) return;
    this.options.store.recordTopicFiles(owner.topicId, paths);
  }

  /** Roots of hidden background `main` inputs for `botId` (e.g. periodic cross-topic conflict checks). */
  hiddenRoots(botId: string): Map<string, HiddenRootKind> {
    const inputs = this.options.store.botHiddenInputs(botId);
    const roots = new Map<string, HiddenRootKind>();
    if (!inputs.length) return roots;
    const threadId = this.bot.mainThreadId(botId);
    const turnByAction = new Map<string, string>();
    for (const entry of this.options.store.transcript(threadId)) {
      if (entry.kind === 'input' && entry.turnId !== undefined) turnByAction.set(entry.actionId, entry.turnId);
    }
    const storedByTurn = new Map(this.options.store.turns(botId).map(turn => [turn.turnId, turn]));
    for (const { actionId, kind } of inputs) {
      const turnId = turnByAction.get(actionId);
      const root = turnId !== undefined
        ? (storedByTurn.get(turnId)?.root ?? turnId)
        : this.bot.inputRoot(actionId, { threadId });
      if (root !== undefined) roots.set(root, kind);
    }
    return roots;
  }

  private answerHiddenRoot(botId: string, threadId: string, answerRoot: string, hidden: ReadonlyMap<string, HiddenRootKind>): string | undefined {
    if (!hidden.size) return undefined;
    const state = this.bot.snapshot();
    const storedByTurn = new Map(this.options.store.turns(botId).map(turn => [turn.turnId, turn]));
    for (const question of Object.values(state.questions)) {
      if (question.answer === undefined || hash(['answer', question.id]) !== answerRoot) continue;
      const origin = state.turns[question.turnId] ?? storedByTurn.get(question.turnId);
      if (origin && origin.botId === botId && origin.threadId === threadId && hidden.has(origin.root)) {
        return origin.root;
      }
    }
    return undefined;
  }

  /**
   * Flushes K4 outbox projections into the store. A Turn concludes in K8 after its runtime result was already
   * announced, so the store write that ends it must signal the view again (#2949).
   */
  async flushProjections(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true;
      await this.flushing;
      return;
    }
    const run = (async () => {
      let flushed = false;
      do {
        this.flushAgain = false;
        await this.bot.core.flushProjections((id, value) => { flushed = true; return this.deliver(id, value); });
      } while (this.flushAgain);
      if (flushed) this.options.changed?.();
    })().finally(() => {
      if (this.flushing === run) this.flushing = undefined;
    });
    this.flushing = run;
    await run;
  }

  /** Drains projections, completes ready thread cleanups after daemon unpin, and retains ended roots. */
  private async settle(signal?: AbortSignal): Promise<void> {
    await this.flushProjections();
    await this.settleThreadCleanups(signal);
    const retain = (root: string) => this.bot.retain({ acknowledgedRoots: [root], now: (this.options.now ?? Date.now)(), retentionMs: RETENTION_MS });
    for (const root of this.options.store.retainableRoots()) {
      if (signal?.aborted) return;
      try {
        await retain(root);
      } catch (error) {
        // A root that a later Turn still uses stays until that Turn ends and is offered again.
        if (error instanceof RetentionRefused && error.code === 'protected_root') continue;
        throw error;
      }
      this.options.store.markRetained(root);
    }
  }

  /**
   * ADR-057 D7: ensures the daemon has unpinned every closed thread's reader session before completing its durable
   * cleanup intent in K8.
   */
  private async settleThreadCleanups(signal?: AbortSignal): Promise<void> {
    for (const cleanup of this.bot.readyThreadCleanups()) {
      if (signal?.aborted) return;
      this.syncBotReaderPins(cleanup.botId);
      await this.bot.completeThreadCleanup(cleanup.id);
    }
  }

  /** Pushes the Bot's remaining active reader session pins to the daemon so closed sessions are unpinned and reclaimed. */
  private syncBotReaderPins(botId: string): void {
    const pin = this.options.runtime?.pinReaderSessions;
    if (!pin) return;
    const state = this.bot.snapshot();
    const bot = state.team.bots[botId];
    if (!bot) return;
    const refs = new Set<string>();
    for (const thread of Object.values(state.threads)) {
      if (thread.botId === botId && thread.origin !== 'main' && thread.state === 'open' && thread.review?.kind !== 'park' && thread.session) {
        refs.add(thread.session.sessionRef);
      }
    }
    for (const cleanup of Object.values(state.threadCleanups ?? {})) {
      if (cleanup.botId === botId && cleanup.status === 'waiting_turn' && cleanup.session) {
        refs.add(cleanup.session.sessionRef);
      }
    }
    pin(bot.execution.deviceId, bot.execution.payload.agentRef, [...refs].slice(0, BOT_ACTIVE_THREADS_MAX));
  }

  /**
   * One projection. `question:*:answered` and decided `card:*` projections under a topic root persist into
   * `topic_decisions` (and answer roots persist into `topic_forwards`) so topic decisions survive K8 retention.
   * A `bot-turn:` value updates the Turn record; its reply joins the transcript only when the intent concluded
   * `succeeded` with the reply's task id (#1499 R1). A throw keeps the projection for the next flush.
   */
  private async deliver(id: string, value: Json): Promise<void> {
    if (id.startsWith('question:') && id.endsWith(':answered')) {
      const question = value as unknown as CollaborationState['questions'][string];
      const owner = this.topicOfTurn(question.turnId);
      if (owner !== undefined) {
        this.options.store.recordTopicForward(hash(['answer', question.id]), owner.topicId, owner.botId, 'answer');
        this.options.store.recordTopicDecision(questionDecisionRecord(owner.topicId, owner.botId, question));
      }
      return;
    }
    if (id.startsWith('card:')) {
      const card = value as unknown as Card;
      if (card.state !== 'confirmed' && card.state !== 'rejected') return;
      const owner = this.topicOfTurn(card.turnId);
      if (owner === undefined) return;
      const decision = cardDecisionRecord(owner.topicId, owner.botId, card);
      if (decision !== undefined) this.options.store.recordTopicDecision(decision);
      return;
    }
    if (!id.startsWith('bot-turn:')) return;
    const turn = value as unknown as TurnProjection;
    if (turn.source === 'answer') {
      const topicId = this.topicRoots(turn.botId).get(turn.root);
      if (topicId !== undefined) this.options.store.recordTopicForward(turn.root, topicId, turn.botId, 'answer');
    }
    const conclusion = turn.conclusion;
    const terminalState = conclusion === 'succeeded' ? 'complete' : conclusion === 'failed' || conclusion === 'cancelled' ? conclusion : undefined;
    const intent = terminalState === undefined ? undefined : this.bot.core.intent(turn.id);
    if (intent && terminalState && this.options.turnUsageSink) {
      const read = this.options.server.tasks.deviceTerminal;
      if (!read) throw new Error('Turn usage requires the server device terminal reader');
      const terminal = (await read.call(this.options.server.tasks, intent.taskId))?.envelope;
      const usage = terminal && 'usage' in terminal.payload ? terminal.payload.usage ?? null : null;
      await this.options.turnUsageSink.recordTurnUsage({
        botId: turn.botId, threadId: turn.threadId ?? null, turnId: turn.id, taskId: intent.taskId,
        terminalState, usage,
      });
    }
    const accepted = intent?.conclusion === 'succeeded' ? this.bot.snapshot().replies[intent.taskId] : undefined;
    if (!intent || !accepted || accepted.turnId !== turn.id) {
      this.options.store.recordTurn(turn);
      return;
    }
    const message = await this.options.server.tasks.agentMessage?.(intent.taskId, intent.execution.deviceId, intent.execution.payload.agentRef);
    if (!message) throw new ReplyReadbackError(turn.id, 'the server has no message for its task');
    if (message.disposition?.outcome !== 'accepted') throw new ReplyReadbackError(turn.id, 'the server has not accepted its message');
    const payload = message.payload;
    if (!('body' in payload) || typeof payload.body !== 'string') throw new ReplyReadbackError(turn.id, 'the message has no plaintext body');
    if (payload.messageId !== accepted.messageId || payload.contentHash !== accepted.contentHash || sha256(payload.body) !== accepted.contentHash) {
      throw new ReplyReadbackError(turn.id, 'the message does not match the accepted reply');
    }
    this.options.store.recordTurn(turn, { taskId: intent.taskId, text: payload.body });
  }
}
