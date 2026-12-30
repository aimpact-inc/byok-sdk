/**
 * What the parts of the desktop that work with Bots give to each other. Beside the ids of threads there is no behavior
 * here. The window imports nothing of this file: its types are in `conversation/` and `threads/`.
 */
import type { App, Runs, VerifyHostMcpTaskAssertionInput } from '@byok-sdk/host';
import type { Action, Call as ActionCall } from '@byok-sdk/host/extensions';
import type {
  BotView as PackageBotView, BotId, Call, Dreaming, DraftChoices, Routines, ThreadId, TurnId, TurnView, Turns, Views,
} from '@byok-sdk/bot-collaboration';
import { botId, personId, threadId } from '@byok-sdk/bot-collaboration';
import type { Authority, Card, CardEnd, Mode, Reply, Spent, Status, Turn } from '@byok-sdk/bot-collaboration/rules';
import type { AgentRef, TerminalInferenceUsage } from '@byok-sdk/wire';
import type { AttemptId, RunId, TenantId } from '@byok-sdk/kernel';
import type { WatchMethods } from '../../bridge/domains/watch.ts';
import type { HostBridgeEvent } from '../../bridge/protocol.ts';
import type { TodoProgress } from '../activity/cards.ts';
import type { CliConnectors } from '../cli-connectors/domain.ts';
import type { CardSubject, ToolApprovalView, Undoability } from '../conversation/card-types.ts';
import type { HostCloudflareCliProvisioning, HostDomain } from '../domains.ts';
import type { NotionService } from '../notion/service.ts';
import type { HostStore } from '../store/store.ts';
import type { BotProfile, BotRow } from '../store/types.ts';
import type { ThreadSummary } from '../threads/project.ts';

export type { ActionCall, ToolApprovalView };

/** The one person of the desktop. */
export const OWNER = personId('owner');

/**
 * The Host with the Bots, as every part of the desktop gets it. `bots/open.ts` makes it once at the start.
 *
 * `turns.bots.*` does not ask who reads. An id that came over the bridge goes through `views` or {@link command} first.
 */
export interface BotsHost {
  readonly tenant: TenantId;
  readonly runs: Runs;
  readonly app: Pick<App, 'watch' | 'messageDraft' | 'listMachines' | 'readTenantReadiness'>;
  readonly turns: Turns;
  readonly views: Views;
  readonly routines: Routines;
  readonly dreaming: Dreaming;
  /** Milliseconds since 1970. */
  readonly now: () => bigint;
  /**
   * `turns.command` as the owner, with the time of now.
   *
   * @throws {BotError} when it is refused, with the reason.
   */
  command(call: Omit<Call, 'beside'>): Promise<Reply>;
  /** Tries the blocked turns of a Bot again, after something changed for them that no row tells. {@link Roster.changed} does it too. */
  retry(bot: BotId): Promise<void>;
}

/**
 * Which turn is behind a task of the device. `bots/callers.ts` gives it to every toolset that the Host serves itself.
 *
 * An answer holds for its moment. Ask again after each wait, directly before the write: a turn that ends in the short
 * time between the answer and the write still writes, and nothing worse happens.
 */
export interface TaskCallers {
  /** `null` when the turn has ended or is being cancelled, for another Agent, and for a night. */
  running(taskId: string, agent: AgentRef): Promise<Caller | null>;
  /**
   * Checks the assertion of a call and then asks {@link running}. An assertion can be checked only once, so a tool that
   * waits asks {@link running} again with `taskId` and `agent`.
   *
   * @throws {HostMcpTaskAssertionError} when the call does not come from a task that may use the toolset.
   */
  verify(input: Omit<VerifyHostMcpTaskAssertionInput, 'issuer'>): Promise<{ readonly taskId: string; readonly agent: AgentRef; readonly caller: Caller | null }>;
}

/** The running turn that uses a tool. The writers of `HostStore` take it as it is. */
export interface Caller {
  readonly bot: BotId;
  readonly thread: ThreadId;
  readonly turn: TurnId;
  /** The position of the turn in its thread, from 1 on. */
  readonly ordinal: number;
  readonly source: Turn['source']['kind'];
  /** What the turn may do without asking. */
  readonly authority: Authority;
  /** When the owner cleared the thread the last time, epoch ms. The turn reaches no widget and no report from before. */
  readonly clearedAt: number | null;
}

/** What one feature adds to the actions that a Bot can propose. `bots/action-registry.ts` takes all groups once, at the start. */
export interface ActionGroup {
  readonly actions: readonly Action[];
  /**
   * The names of the actions that this Bot can propose now, and the values that their drafts can have. An action that
   * needs a login is not in it without one. It is asked for each start of a turn, so it only reads memory.
   */
  offer(bot: BotId): { readonly names: readonly string[]; readonly draftChoices: DraftChoices };
  /**
   * What the owner sees of a card of `bot`. `null` for an action of another group. It is asked for each read of a chat, so it only
   * reads memory. For an open card a group can begin to look something up then, and call `changed` when it knows it.
   */
  face(card: Card, end: CardEnd | null, bot: BotId): CardFace | null;
  /** When a Bot should propose these actions. It is a part of the instructions of every Bot. `null` for none. */
  readonly guidance: string | null;
}

/** The part of a card that depends on its action. `conversation/cards.ts` takes local paths out of the one of an extension. */
export interface CardFace {
  readonly subject: CardSubject;
  readonly undoability: Undoability;
}

/**
 * How a feature gives its {@link ActionGroup}: `createBotActions`, `installPluginActions`, `remoteSetupActions`,
 * `WatchPlugin.actions` and every {@link ConfirmableExtension}. `askedBy` tells which turn proposed the card of a call,
 * also when the turn has ended, and `null` when no card belongs to the call.
 */
export type ActionGroupFactory<Deps> = (deps: Deps & { readonly askedBy: (call: ActionCall) => Promise<Asker | null> }) => ActionGroup;

/** Who proposed a card. */
export type Asker = Pick<Caller, 'bot' | 'thread' | 'turn'>;

/** Actions that a product adds to the app. `launch.ts` takes them. */
export interface ConfirmableExtension {
  /** The name of every action of it is `<extensionId>/<action>`. */
  readonly extensionId: string;
  readonly actions: ActionGroupFactory<ExtensionDeps>;
}

/** What the Host gives to a {@link ConfirmableExtension}. */
export interface ExtensionDeps {
  readonly store: HostStore;
  readonly cliConnectors: CliConnectors;
  readonly notion: NotionService;
  /** Epoch ms. */
  readonly now: () => number;
  /** Something that the window shows has changed. */
  changed(): void;
}

/**
 * The one way to change a Bot: `store.sqlite` first, then the Host. `bots/roster.ts` gives it. A crash in between is
 * repaired at the next start.
 */
export interface Roster {
  /**
   * Makes a Bot or edits it, and returns when the next turn works with the new settings.
   *
   * @throws {StoreConflictError} for an archived Bot.
   */
  save(profile: BotProfile): Promise<void>;
  /** Whether the Bot starts work by itself (`auto`) or only suggests it (`observe`). A new Bot only suggests. */
  setMode(bot: BotId, mode: Mode): Promise<void>;
  /** For good. */
  archive(bot: BotId): Promise<void>;
  /**
   * Call it after something changed that a start of a turn depends on: a setting, a model, a login, a tool or a skill, the
   * permission to run without asking. It tells the Host the new state and tries the blocked turns again.
   */
  changed(bots: readonly string[] | 'all'): Promise<void>;
}

/** The threads of all Bots and what they show. `bots/board.ts` gives it. */
export interface Board {
  /**
   * The newest picture. It has everything that was written before the call, and it never waits for a listener of
   * {@link TurnLog}, so a listener can call it.
   */
  current(): Promise<BoardPicture>;
  /** Hears of a new picture that is not the same as the last one, and after the {@link TurnLog} wrote a turn down. */
  onChanged(listener: (picture: BoardPicture) => void): void;
  /** Something that no row tells has changed: a setting, a tool that asks for permission, a login, a topic. */
  nudge(): void;
}

export interface BoardPicture {
  /** Also the archived ones. A Bot is missing until the Host has it. */
  readonly bots: ReadonlyMap<string, BotRow & { readonly view: PackageBotView }>;
  /** As the window shows them, of all Bots. A Bot with very many threads has only the newest ones here. */
  readonly threads: ReadonlyMap<string, ThreadSummary>;
  /** What the package says about a thread, with the facts of this moment. */
  readonly statusOf: (thread: string) => Status | undefined;
}

/** One turn that ended. */
export interface EndedTurn {
  readonly bot: BotId;
  readonly thread: ThreadId;
  readonly view: TurnView;
  /** The last attempt of its run. `null` when the turn never had one. */
  readonly attempt: AttemptId | null;
  /** `null` when the runtime said nothing about it. */
  readonly usage: TerminalInferenceUsage | null;
}

/** Tells of each turn that ended. `bots/turn-log.ts` gives it. */
export interface TurnLog {
  /**
   * Call it before the board starts. The board shows the end of the turn already when the listener hears it, and
   * the next turn is told when the listener is done. It can hear a turn again after a restart, or when it throws, so it
   * works by the id of the turn. `HostStore.loggedTurns` has the turn only after every listener is done.
   *
   * Turns of one thread can end in another order than their `ordinal`, because the owner can stop one that waits.
   */
  onEnded(listener: (ended: EndedTurn) => Promise<void>): void;
}

/** What only the running attempts know. `activity/live.ts` gives it: `new AttemptWatch({ host, toolOf })`. */
export interface LiveTurns {
  /** The board says which attempts run now. It lets go of all others, after the turn log has read them. */
  follow(running: ReadonlyMap<AttemptId, RunningTurn>): void;
  /** Nothing asked and no list for an attempt that nobody follows. */
  of(attempt: AttemptId): { readonly approvals: readonly ToolApprovalView[]; readonly todo: TodoProgress | null };
  onChanged(listener: () => void): void;
  /** Hears of each tool that the owner allowed or refused. No row keeps it, so a channel topic writes it down. */
  onDecided(listener: (decided: DecidedApproval) => void): void;
}

export interface RunningTurn {
  readonly bot: BotId;
  readonly thread: ThreadId;
  readonly turn: TurnId;
  /** The position of the turn in its thread, from 1 on. */
  readonly ordinal: number;
  readonly run: RunId;
}

export interface DecidedApproval {
  readonly bot: BotId;
  readonly thread: ThreadId;
  readonly turn: TurnId;
  readonly approvalId: string;
  readonly kind: 'approve' | 'decline';
  /** What the agent asked for. */
  readonly question: string;
  /** Epoch ms. */
  readonly at: number;
}

/**
 * What the work of a topic has cost, with everything that its turns started. `bots/product.ts` gives it. The limits of a
 * start and the budget that the owner sees both count with it.
 */
export interface TopicSpend {
  of(topic: string): Promise<Spent>;
}

/** The watches, when this build has them. `watch/plugin.ts` gives it, so that nothing else imports the watch packages. */
export interface WatchPlugin {
  /** Before the first turn: which Bots may use the connection. */
  prepare(input: { readonly enabledBots: () => readonly string[] }): Promise<void>;
  bind(port: WatchPort): Promise<void>;
  /** For the registry. The deps are only those that every group has. */
  readonly actions: ActionGroupFactory<object>;
  /** Answers the tool that lists the watches of a Bot. `lateWatchRoute()` of `bots/watch-tool.ts` binds it. */
  listHandler(callers: TaskCallers): (request: Request) => Promise<Response>;
  connected(): boolean;
  /** A watch started this turn. */
  hasHitTurn(turnId: string): boolean;
  /** Sends the hits that wait for the end of a turn. */
  drainPendingHits(): void;
  /** The actions that the owner can allow for good. */
  standingRuleActions(): readonly string[];
  liveWatches(botId?: string): readonly unknown[];
  view(): { readonly connection: { readonly state: 'none' | 'interrupted' | 'connected' | 'upgrade_needed' } };
  credentialsChanged(): Promise<void>;
  /** Why the connection cannot be switched off now. */
  switchExportRefusal(): string | undefined;
  createDomain(): Promise<HostDomain<WatchMethods>>;
  close(): Promise<void>;
}

/** `createWatchPlugin` of `watch/plugin.ts` makes one for `HostCompositionOptions.watchPlugin`. */
export interface WatchPluginFactory {
  (input: {
    readonly hostStorageRoot: string;
    readonly changed: () => void;
    readonly onEvent?: (event: HostBridgeEvent) => void;
    readonly cloudflareCli?: HostCloudflareCliProvisioning;
  }): Promise<WatchPlugin>;
  /** Makes the store of the watches in `file` from the state of the Bots of 0.57. It goes together with `upgrade/`. */
  readonly from057: (state: unknown, file: string) => void;
}

/** What the watches need of the Bots. `bots/open.ts` gives it. */
export interface WatchPort {
  /**
   * Starts a turn in the main thread of the Bot for what a watch saw. The words come from outside, so the turn may only
   * tell and ask. The same key gives the same turn.
   */
  startBotTurn(input: { readonly botId: string; readonly key: string; readonly request: string }): Promise<string>;
  /** As the newest picture of the board says. A Bot that is not there or not active takes no hits. */
  isBotActive(botId: string): boolean;
  isTurnOpen(turnId: string): boolean;
  mainThreadId(botId: string): string;
  /** Why a start that failed can never work, or `undefined` when it can be tried again. */
  classifyPermanentRefusal(error: unknown): 'superseded' | 'removed' | 'paused' | 'unknown_watch' | 'bot_inactive' | undefined;
  /** What the group of the watches offers has changed. */
  offerChanged(): Promise<void>;
}

/** The thread that talks with the owner. The id of a thread that the desktop opens by itself says what it is for. */
export const mainThread = (bot: BotId): ThreadId => threadId(`main/${bot}`);
/** The thread in which a Bot works on a topic of a channel. */
export const topicThread = (topic: string, bot: BotId): ThreadId => threadId(`topic/${topic}/${bot}`);
/** The thread in which a Bot looks for conflicts between topics. The owner sees it only when it needs him. */
export const checkThread = (bot: BotId): ThreadId => threadId(`check/${bot}`);

export type Purpose =
  | { readonly kind: 'main' }
  | { readonly kind: 'topic'; readonly topic: string; readonly bot: BotId }
  | { readonly kind: 'check' }
  /** A thread that the owner, a Bot or a routine opened. */
  | { readonly kind: 'chat' };

/**
 * What a thread is for. Every id that does not come from {@link mainThread}, {@link topicThread} or {@link checkThread} is
 * a `chat`.
 */
export function purposeOf(thread: ThreadId): Purpose {
  const [kind, ...rest] = thread.split('/');
  const bot = rest.pop();
  if (bot === undefined) return { kind: 'chat' };
  if (kind === 'main' && rest.length === 0) return { kind: 'main' };
  if (kind === 'check' && rest.length === 0) return { kind: 'check' };
  if (kind === 'topic' && rest.length > 0) return { kind: 'topic', topic: rest.join('/'), bot: botId(bot) };
  return { kind: 'chat' };
}
