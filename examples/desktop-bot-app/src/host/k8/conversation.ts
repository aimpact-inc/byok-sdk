import { createHash } from 'node:crypto';
import {
  type BotExecutionTemplate,
  type BotRuntimeAccess,
  type ProviderConfiguration,
  type RoutineSummary,
  botLedgerOptions,
} from '@byok-sdk/bot-collaboration';
import {
  type AgentMessageInput,
  BotCollaboration,
  type BotOptions,
  type MessageServer,
} from '@byok-sdk/bot-collaboration/node';
import {
  TeamModeError,
  type TeamSnapshot,
  teamSnapshot as checkTeamSnapshot,
} from '@byok-sdk/bot-collaboration';
import {
  type CardStart,
  type CollaborationState,
  RetentionRefused,
  SwitchExportedError,
  stateOf,
} from '@byok-sdk/bot-collaboration';
import {
  type Autonomy,
  type Card,
  type ConfirmableSpec,
  type ContextTurn,
  type DraftChoices,
  type MessageRef,
  type OutcomeOffer,
  PROPOSE_RULE_ACTION,
  type PendingCard,
  ThreadError,
  historyRowFromTurn,
  turnForIntent,
  turnIntentKey,
} from '@byok-sdk/bot-collaboration/host-kit';
import { personalHostLedgerTenant } from '../personal-host.ts';
import {
  ACTIVE_THREADS_MAX,
  RUN_MAX_MS,
  RUN_MIN_MS,
  type RootBudgetPolicy,
} from '@byok-sdk/bot-collaboration/rules';
import { logicalId } from '@byok-sdk/host';
import type { ByokServer } from '@byok-sdk/host/node';
import type { DueWake } from '@byok-sdk/store';
import { readTerminalTodoProgress, type TodoProgress } from '../activity/cards.ts';
import { type Json, type LedgerState, taskId as k4TaskId } from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import type { CliConnectors } from '../cli-connectors/domain.ts';
import { guardPhoneLedgerTransaction, assertPhoneCommitAuthorized } from '../connect/commit-fence.ts';
import { createRemoteSetupConnector, REMOTE_SETUP_BRANCH, type RemoteOnboardingService } from '../connect/remote-onboarding.ts';
import { REMOTE_SETUP_ACTION } from '../connect/remote-onboarding-guidance.ts';
import type { ExtensionCardPreview } from '../conversation/cards.ts';
import { CREATE_BOT_BRANCH } from '../conversation/create-bot.ts';
import { CREATE_BOT_ACTION } from '../conversation/create-bot-guidance.ts';
import { splitReply } from '../conversation/next-prompt.ts';
import { cardDecisionRecord, questionDecisionRecord, toolApprovalDecisionRecord } from '../channels/decisions.ts';
import type { NotionService } from '../notion/service.ts';
import { INSTALL_PLUGIN_ACTION, INSTALL_PLUGIN_BRANCH } from '../plugins/creator-protocol.ts';
import { StandingRulesService } from '../rules/service.ts';
import type { HostStore } from '../store/store.ts';
import { declineReasonOf } from '../threads/project.ts';
import type { TurnUsageSink } from '../usage/types.ts';
import type { ResolvedToolApproval, TaskOwner } from '../task-links.ts';
import type { BotProfile, HiddenRootKind, InputEntry, Roster, TurnExecutionFacts, TurnProjection, WidgetActionSubmission, WidgetCaller } from '../store/types.ts';

/** K8's side of a card connector (watch and Cloudflare cards), bound after K8 exists. */
export interface CardPort {
  /** The Bot and Turn of a card, or undefined when K8 has no such card or its Bot is archived. */
  owner(cardId: string): { readonly botId: string; readonly turnId: string } | undefined;
  /** K8 `settleCard`. A refusal (`card_not_running`: cancelled, past its deadline) needs nothing more. */
  settle(cardId: string, outcome: { result: Json } | { error: string }): Promise<unknown>;
}

type BotServer = ConstructorParameters<typeof BotCollaboration>[0] & MessageServer & {
  readonly tasks: MessageServer['tasks'] & Pick<ByokServer['tasks'], 'approval'> & Partial<Pick<ByokServer['tasks'], 'deviceTerminal' | 'events' | 'get'>>;
};

/** The principal of every owner command of this Host: the one person at this device. Its last viewed positions decide `ready_for_review`. */
export const OWNER_PRINCIPAL = 'owner';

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
  /** Optional connector for confirmed `install_plugin` cards. */
  readonly pluginInstaller?: (port: CardPort) => (card: CardStart, signal: AbortSignal) => boolean;
  /** Optional guided mobile remote-access onboarding controller for confirmed `remote_setup` cards (#3093). */
  readonly remoteOnboarding?: () => RemoteOnboardingService | undefined;
  /** Optional product-supplied K8 `confirmable_action` branches and their isolated connectors. */
  readonly confirmableExtensions?: readonly ConversationConfirmable[];
  /** Standing auto-confirm rules service (ADR-0084); defaults to a service over `store`. */
  readonly standingRules?: StandingRulesService;
  /** Disabled plugin filters: omit disabled entries from K8's `TeamSnapshot` while preserving Bots' stored lists. */
  readonly isToolsetDisabled?: (id: string) => boolean;
  readonly isSkillDisabled?: (id: string) => boolean;
  /** True when any plugin is installed, on or off: the two filters above then depend on state outside the store. */
  readonly hasPlugins?: () => boolean;
  /** Signalled after outbox projections reach the store, so views reading it refresh. */
  readonly changed?: () => void;
  /** Optional live in-process todo progress reader from the activity domain. */
  readonly todoProgress?: (taskId: string) => TodoProgress | undefined;
  readonly now?: () => number;
}

/** Built-in Host and K8 confirmable action names that product extensions may never claim or shadow. */
export const RESERVED_CONFIRMABLE_ACTIONS: ReadonlySet<string> = new Set([
  CREATE_BOT_ACTION,
  INSTALL_PLUGIN_ACTION,
  REMOTE_SETUP_ACTION,
  PROPOSE_RULE_ACTION,
  'cloudflare_put_secret',
  'watch_create',
  'watch_update',
  'watch_pause',
  'watch_resume',
  'watch_remove',
]);

/** Reserved extension namespace prefixes that product confirmable extensions may never claim (#3214, #3217). */
export const RESERVED_CONFIRMABLE_PREFIXES: ReadonlySet<string> = new Set([
  'byok', 'host', 'system', 'watch', 'k8', 'rule', 'bot', 'remote',
]);

export const CONFIRMABLE_ACTION_MAX_LENGTH = 128;

/** Context handed to `ConfirmableExtension.preview()` to project a structured, Host-sanitized card preview. */
export interface ConfirmableExtensionPreviewContext {
  readonly card: Card;
  readonly botId: string;
  readonly store: HostStore;
}

/** Context handed to `ConfirmableExtension.checkBeforeConfirm()` on `thread.decideCard(..., 'confirmed')`. */
export interface ConfirmableExtensionConfirmCheckContext {
  readonly card: Card;
  readonly botId: string;
  readonly store: HostStore;
}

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
  /** Logical extension namespace (`logicalId`, excluding reserved prefixes). Every branch action must use `${extensionId}/${actionId}`. */
  readonly extensionId: string;
  /** One or more K8 `confirmable_action` branch specs (`action`, closed object draft JSON Schema, `runDeadlineMs`). */
  readonly branches: readonly ConfirmableSpec[];
  /** Mandatory structured, sanitized preview projector; unknown or invalid previews cannot be confirmed. */
  preview(context: ConfirmableExtensionPreviewContext): ExtensionCardPreview | undefined;
  /** Optional synchronous draft validator run before K8 stages a card; return a refusal reason string to reject. */
  readonly validateDraft?: (action: string, draft: Json) => string | undefined;
  /** Optional confirm-time authorization/target check run by `thread.decideCard`; return a coded refusal string to reject. */
  readonly checkBeforeConfirm?: (context: ConfirmableExtensionConfirmCheckContext) => string | undefined;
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
  readonly extensionId: string;
  readonly branches: readonly ConfirmableSpec[];
  readonly preview: (context: ConfirmableExtensionPreviewContext) => ExtensionCardPreview | undefined;
  readonly validateDraft?: (action: string, draft: Json) => string | undefined;
  readonly checkBeforeConfirm?: (context: ConfirmableExtensionConfirmCheckContext) => string | undefined;
  readonly connector: (port: CardPort) => (card: CardStart, signal: AbortSignal) => boolean;
}

const isPlainSchemaObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function validateClosedDraftSchema(action: string, draft: ConfirmableSpec['draft']): void {
  if (!isPlainSchemaObject(draft) || draft.type !== 'object' || draft.additionalProperties !== false) {
    throw new Error(`Confirmable extension action ${JSON.stringify(action)} must declare a closed object draft schema (additionalProperties: false)`);
  }
  if ('patternProperties' in draft && draft.patternProperties !== undefined) {
    throw new Error(`Confirmable extension action ${JSON.stringify(action)} draft schema must not use patternProperties`);
  }
  const properties = draft.properties;
  if (!isPlainSchemaObject(properties)) {
    throw new Error(`Confirmable extension action ${JSON.stringify(action)} draft schema must declare properties`);
  }
  if (draft.required !== undefined) {
    if (!Array.isArray(draft.required) || !draft.required.every(key => typeof key === 'string' && Object.hasOwn(properties, key))) {
      throw new Error(`Confirmable extension action ${JSON.stringify(action)} draft required keys must exist in properties`);
    }
  }
}

/**
 * Validates custom confirmable extensions fail-closed (#3214, #3217):
 * - Enforces `${extensionId}/${actionId}` namespace (`logicalId` segments, `<= 128` chars)
 * - Rejects reserved prefixes (`byok`, `host`, `system`, `watch`, `k8`, `rule`, `bot`, `remote`) and built-ins
 * - Rejects duplicate actions, empty branches, non-closed draft schemas, invalid `runDeadlineMs`, and missing `preview`/`connector`.
 */
export interface ConfirmableExtensionSpecInput {
  readonly extensionId: string;
  readonly branches: readonly ConfirmableSpec[];
  readonly preview: unknown;
  readonly connector: unknown;
  readonly draftChoices?: unknown;
  readonly validateDraft?: unknown;
  readonly checkBeforeConfirm?: unknown;
}

export function validateConfirmableExtensions(
  extensions: readonly ConfirmableExtensionSpecInput[] | undefined,
): ConfirmableSpec[] {
  if (extensions === undefined || extensions.length === 0) return [];
  const seen = new Set<string>();
  const specs: ConfirmableSpec[] = [];
  for (const extension of extensions) {
    if (!isPlainSchemaObject(extension)) {
      throw new Error('Confirmable extension entry must be an object');
    }
    const { extensionId, branches, preview, connector } = extension;
    if (!logicalId(extensionId)) {
      throw new Error(`Confirmable extension id ${JSON.stringify(extensionId)} must be a valid logical id`);
    }
    const extensionHead = extensionId.split(/[._-]/u)[0] ?? '';
    if (RESERVED_CONFIRMABLE_PREFIXES.has(extensionId) || RESERVED_CONFIRMABLE_PREFIXES.has(extensionHead)) {
      throw new Error(`Confirmable extension id ${JSON.stringify(extensionId)} uses a reserved Host prefix`);
    }
    if (!Array.isArray(branches) || branches.length === 0) {
      throw new Error(`Confirmable extension ${JSON.stringify(extensionId)} must declare at least one branch`);
    }
    if (typeof preview !== 'function') {
      throw new Error(`Confirmable extension ${JSON.stringify(extensionId)} must provide a preview function`);
    }
    if (typeof connector !== 'function') {
      throw new Error(`Confirmable extension ${JSON.stringify(extensionId)} must provide a connector function`);
    }
    if (extension.draftChoices !== undefined && typeof extension.draftChoices !== 'function') {
      throw new Error(`Confirmable extension ${JSON.stringify(extensionId)} draftChoices must be a function`);
    }
    if (extension.validateDraft !== undefined && typeof extension.validateDraft !== 'function') {
      throw new Error(`Confirmable extension ${JSON.stringify(extensionId)} validateDraft must be a function`);
    }
    if (extension.checkBeforeConfirm !== undefined && typeof extension.checkBeforeConfirm !== 'function') {
      throw new Error(`Confirmable extension ${JSON.stringify(extensionId)} checkBeforeConfirm must be a function`);
    }
    for (const branch of branches) {
      if (!isPlainSchemaObject(branch)) {
        throw new Error(`Confirmable extension ${JSON.stringify(extensionId)} contains an invalid branch`);
      }
      const spec = branch as unknown as ConfirmableSpec;
      const action = spec.action;
      if (typeof action !== 'string' || action.trim() === '' || action.length > CONFIRMABLE_ACTION_MAX_LENGTH) {
        throw new Error('Confirmable extension branch action must be a non-empty string up to 128 characters');
      }
      if (RESERVED_CONFIRMABLE_ACTIONS.has(action) || action.startsWith('watch_')) {
        throw new Error(`Confirmable extension action ${JSON.stringify(action)} collides with a built-in Host action`);
      }
      const parts = action.split('/');
      if (parts.length !== 2 || parts[0] !== extensionId || !logicalId(parts[1])) {
        throw new Error(`Confirmable extension action ${JSON.stringify(action)} must use namespace "${extensionId}/<logical-action-id>"`);
      }
      if (seen.has(action)) {
        throw new Error(`Duplicate confirmable extension action ${JSON.stringify(action)}`);
      }
      if (!Number.isSafeInteger(spec.runDeadlineMs) || spec.runDeadlineMs < RUN_MIN_MS || spec.runDeadlineMs > RUN_MAX_MS) {
        throw new Error(`Confirmable extension action ${JSON.stringify(action)} needs runDeadlineMs from ${RUN_MIN_MS} to ${RUN_MAX_MS}`);
      }
      validateClosedDraftSchema(action, spec.draft);
      seen.add(action);
      specs.push(spec);
    }
  }
  return specs;
}

/** The watch plugin's narrow composition surface into `Conversation`: per-Bot context, per-Bot guidance, per-Bot confirmable branches, async dry-run, and card connector. */
export interface ConversationWatches {
  /** While connected, the watch plugin adds its `watch_*` and Cloudflare branches for enabled Bots (ADR-059 D9/D14). */
  connected(): boolean;
  /** Per-Bot confirmable branches (`watch_*` scoped to `botId`'s own watches + `cloudflare_put_secret`). */
  confirmable(botId: string): readonly ConfirmableSpec[];
  /** Optional per-Bot `ContextPack.watches` section (omitted for disabled Bots, ADR-059 D14). */
  contextSection?(botId: string): Readonly<Record<string, Json>> | undefined;
  /** Optional per-Bot dynamic watch prompt guidance (omitted for disabled Bots, ADR-059 D9/D14). */
  extraInstruction?(botId: string): string | undefined;
  /** Optional synchronous pre-staging draft validator for watch/Cloudflare cards. */
  validateDraft?(
    action: string,
    draft: Json,
    botId?: string,
    openCards?: readonly { readonly id: string; readonly botId: string; readonly action: string; readonly draft: Json }[],
  ): string | undefined;
  /** Optional predicate selecting drafts that require async pre-staging checks (e.g. pull `/v1/dry-run`). */
  needsPrepare?(action: string, draft: Json, botId: string): boolean;
  /** Optional async pre-staging check run outside the ledger transaction before staging a card. */
  prepareCard?(card: PendingCard, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  /** Optional Switch Export admission refusal when plugin-owned watch state blocks Topology L -> H export (`R4`). */
  switchExportRefusal?(): string | undefined;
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

function teamSnapshot(roster: Roster, filter?: Pick<ConversationOptions, 'isToolsetDisabled' | 'isSkillDisabled'>): TeamSnapshot {
  return {
    revision: roster.revision,
    // K8 has no preset field; strip it at the snapshot boundary and omit disabled plugin entries.
    bots: roster.bots.map(({ preset: _preset, toolsets, skills, ...bot }) => {
      const t = filter?.isToolsetDisabled ? toolsets?.filter(id => !filter.isToolsetDisabled!(id)) : toolsets;
      const s = filter?.isSkillDisabled ? skills?.filter(id => !filter.isSkillDisabled!(id)) : skills;
      return { ...bot, ...(t?.length ? { toolsets: t } : {}), ...(s?.length ? { skills: s } : {}), mainBot: false };
    }),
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
export function hostOffer(
  options: Pick<ConversationOptions, 'timeZones' | 'watches' | 'remoteOnboarding' | 'confirmableExtensions'>,
  botId?: string,
): OutcomeOffer {
  const watching = botId !== undefined && options.watches?.connected() === true;
  const confirmable: ConfirmableSpec[] = [
    CREATE_BOT_BRANCH,
    INSTALL_PLUGIN_BRANCH,
    ...(options.remoteOnboarding === undefined ? [] : [REMOTE_SETUP_BRANCH]),
    ...(watching ? options.watches!.confirmable(botId) : []),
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
    const ledger = new HostLedger(options.ledgerFile, personalHostLedgerTenant(options.productId), botLedgerOptions);
    const rawLedgerTransaction = ledger.transaction.bind(ledger);
    ledger.transaction = ((work, ...rest) => guardPhoneLedgerTransaction(() => rawLedgerTransaction(work, ...rest))) as typeof ledger.transaction;
    const rawRowTransaction = ledger.rowTransaction.bind(ledger);
    ledger.rowTransaction = ((work, ...rest) => guardPhoneLedgerTransaction(() => rawRowTransaction(work, ...rest))) as typeof ledger.rowTransaction;
    const rawK4OpenTransaction = ledger.k4OpenTransaction.bind(ledger);
    ledger.k4OpenTransaction = ((work, ...rest) => guardPhoneLedgerTransaction(() => rawK4OpenTransaction(work, ...rest))) as typeof ledger.k4OpenTransaction;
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
        ...(options.watches ? {
          confirmableForBot: (botId: string, base: readonly ConfirmableSpec[]) =>
            options.watches!.connected() ? [...base, ...options.watches!.confirmable(botId)] : base,
          ...(options.watches.contextSection ? { contextSections: (botId: string) => options.watches!.contextSection!(botId) } : {}),
          ...(options.watches.extraInstruction ? { extraInstruction: (botId: string) => options.watches!.extraInstruction!(botId) } : {}),
          ...(options.watches.switchExportRefusal ? { checkExportForSwitch: () => options.watches!.switchExportRefusal!() } : {}),
        } : {}),
        matchStandingRule: (botId, action, actionDigest, target, storedRules) =>
          rules.match(botId, action, actionDigest, target, storedRules),
        connector: (() => {
          const port: CardPort = {
            owner: cardId => cardOwner(bound().bot, cardId),
            settle: (cardId, outcome) => bound().bot.settleCard(cardId, outcome),
          };
          const extensionByAction = new Map<string, { readonly extension: ConversationConfirmable; readonly branch: ConfirmableSpec }>();
          for (const extension of options.confirmableExtensions ?? []) {
            for (const branch of extension.branches) {
              extensionByAction.set(branch.action, { extension, branch });
            }
          }
          const scopedPort = (allowed: ReadonlySet<string>): CardPort => ({
            owner: cardId => {
              const card = bound().bot.snapshot().cards[cardId];
              if (!card || !allowed.has(card.action.action)) return undefined;
              return cardOwner(bound().bot, cardId);
            },
            settle: (cardId, outcome) => {
              const card = bound().bot.snapshot().cards[cardId];
              if (!card || !allowed.has(card.action.action)) {
                return Promise.reject(new Error(`cross_action_refused: Card ${cardId} does not belong to this extension`));
              }
              return bound().bot.settleCard(cardId, outcome);
            },
          });
          const chain = [
            ...(options.watches ? [options.watches.connector(port)] : []),
            options.botCreator(port, bound),
            ...(options.pluginInstaller ? [options.pluginInstaller(port)] : []),
            ...(options.remoteOnboarding
              ? [createRemoteSetupConnector(options.remoteOnboarding, port, () => conversation?.closed ?? true)]
              : []),
            ...(options.confirmableExtensions ?? []).map(extension => {
              const allowed = new Set(extension.branches.map(branch => branch.action));
              const handle = extension.connector(scopedPort(allowed));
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
            validateDraft: (action, draft, botId, openCards) => {
              const watchRefusal = options.watches?.validateDraft?.(action, draft, botId, openCards);
              if (watchRefusal !== undefined) return watchRefusal;
              const entry = extensionByAction.get(action);
              if (entry === undefined) return undefined;
              if (!isPlainSchemaObject(draft)) {
                return `card_invalid_draft: Draft for ${action} must be an object`;
              }
              const allowedProps = entry.branch.draft.properties ?? {};
              for (const key of Object.keys(draft)) {
                if (!Object.hasOwn(allowedProps, key)) {
                  return `card_undisclosed_params: Undeclared parameter ${key} for ${action}`;
                }
              }
              return entry.extension.validateDraft?.(action, draft);
            },
            ...(options.watches?.needsPrepare ? {
              needsPrepare: (action: string, draft: Json, botId: string) => options.watches!.needsPrepare!(action, draft, botId),
            } : {}),
            ...(options.watches?.prepareCard ? {
              prepareCard: (card: PendingCard, signal: AbortSignal) => options.watches!.prepareCard!(card, signal),
            } : {}),
          } satisfies BotOptions['connector'];
        })(),
        history: input => bound().history(input),
        onOutbox: signal => bound().settle(signal),
        ...(options.now ? { now: options.now } : {}),
      });
    } catch (error) {
      ledger.close();
      throw error;
    }
    conversation = new Conversation(options, bot);
    rules.bindBot(bot);
    options.onBotCreated?.(bot);
    try {
      // The Host can stop between a plugin change and its roster, and K8 refuses other Bots at a revision it knows.
      const applied = bot.snapshot().team.external, roster = options.store.roster();
      await conversation.applyRoster(applied && roster.revision > 0 && options.hasPlugins?.()
        ? options.store.raiseRevision(applied.revision) : roster);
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
  private async sendInput({ actionId, botId, threadId, text, turnId: bound, refused }: InputEntry, rootBudget?: RootBudgetPolicy): Promise<string> {
    if (bound !== undefined) return bound;
    if (refused !== undefined) throw new ThreadError(refused as ThreadError['code'], 'K8 refused this input');
    // The Host wrote the text of a hidden root itself, so it is not the owner's word.
    const hidden = this.options.store.botHiddenInputs(botId).some(input => input.actionId === actionId);
    const target = { threadId, ...(hidden ? { authority: 'bot' as const } : {}), ...(rootBudget === undefined ? {} : { rootBudget }) };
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
      checkTeamSnapshot(teamSnapshot(candidate, this.options));
      if (prior?.model !== profile.model && !Object.hasOwn(this.models, profile.model)) throw new Error(`Unavailable model: ${profile.model}`);
    }));
  }

  async detachBotEntries(skillIds: readonly string[], toolsetIds: readonly string[]): Promise<void> {
    const next = this.options.store.detachBotEntries(skillIds, toolsetIds);
    if (next !== undefined) await this.applyRoster(next);
  }

  /** Seeds unmarked plugin entries and pushes the filtered roster to K8 at a raised revision. */
  async syncPluginBots(
    entries: { readonly skillIds: readonly string[]; readonly toolsetIds: readonly string[] },
    canTake: (kind: 'skills' | 'toolsets', bot: BotProfile, id: string, current: readonly string[]) => boolean,
  ): Promise<void> {
    const seeded = this.options.store.seedPluginDefaults(entries, canTake);
    if (seeded !== undefined) { await this.applyRoster(seeded); return; }
    const current = this.options.store.roster();
    if (current.revision === 0) return;
    await this.applyRoster(this.options.store.raiseRevision(current.revision));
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
   * The Bot and Turn of each requested `taskId`: prefers live K4 intents on `snapshot` (or the current ledger),
   * and reads only missing ids from `HostStore` via `turns_task` so compacted intents stay attributed without scanning history.
   */
  taskOwners(taskIds: Iterable<string>, snapshot?: LedgerState): Map<string, TaskOwner> {
    const wanted = new Set(taskIds);
    const owners = new Map<string, TaskOwner>();
    if (wanted.size === 0) return owners;
    const ledger = snapshot ?? this.bot.ledger.snapshot();
    const { turns } = stateOf(ledger.application);
    for (const intent of Object.values(ledger.intents)) {
      if (!wanted.has(intent.taskId)) continue;
      const turn = turns[intent.key];
      owners.set(intent.taskId, turn
        ? { botId: turn.botId, turnId: turn.id, ...(turn.ordinal === undefined ? {} : { turnOrdinal: turn.ordinal }) }
        : { botId: intent.execution.payload.agentRef.agentId });
    }
    const missing = [...wanted].filter(id => !owners.has(id));
    if (missing.length > 0) {
      for (const [taskId, owner] of this.options.store.turnTaskOwners(missing)) {
        owners.set(taskId, owner);
      }
    }
    return owners;
  }

  /** Open Turns only (unfinished intents), excluding idle Bot selections. */
  openTurnToolsetUses(): { botId: string; toolsets: readonly string[] }[] {
    const { intents, executions } = this.bot.ledger.snapshot();
    return Object.values(intents).filter(intent => intent.conclusion === undefined).map(({ execution, taskId }) => ({
      botId: execution.payload.agentRef.agentId,
      toolsets: [...(execution.payload.requiredToolsets ?? []), ...(executions[taskId]?.input.payload.requiredToolsets ?? [])],
    }));
  }

  /** K8 can retain a Bot execution when its model disappears, and open work keeps its frozen toolsets. */
  activeToolsetUses(): { botId: string; toolsets: readonly string[] }[] {
    const { bots } = this.bot.snapshot().team;
    return [
      ...Object.values(bots).filter(bot => !bot.archived).map(bot => ({
        botId: bot.id,
        toolsets: [...(bot.toolsets ?? []), ...(bot.execution.payload.requiredToolsets ?? [])],
      })),
      ...this.openTurnToolsetUses(),
    ];
  }

  /** Open Turns only (unfinished intents), excluding idle Bot selections. */
  openTurnSkillUses(): { botId: string; skills: readonly string[] }[] {
    const { intents, executions } = this.bot.ledger.snapshot();
    return Object.values(intents).filter(intent => intent.conclusion === undefined).map(({ execution, taskId }) => ({
      botId: execution.payload.agentRef.agentId,
      skills: [...(execution.payload.requiredSkills ?? []), ...(executions[taskId]?.input.payload.requiredSkills ?? [])],
    }));
  }

  /** A retained model or unfinished intent can still use a skill after its saved selection changes. */
  activeSkillUses(): { botId: string; skills: readonly string[] }[] {
    const { bots } = this.bot.snapshot().team;
    return [
      ...Object.values(bots).filter(bot => !bot.archived).map(bot => ({
        botId: bot.id,
        skills: [...(bot.skills ?? []), ...(bot.execution.payload.requiredSkills ?? [])],
      })),
      ...this.openTurnSkillUses(),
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

  /** Current clock epoch ms (injected test clock when provided, else `Date.now()`). */
  now(): number { return (this.options.now ?? Date.now)(); }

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
      await this.bot.applyTeam(teamSnapshot(roster, this.options));
    } catch (error) {
      if (!(error instanceof TeamModeError) || error.code !== 'stale_team') throw error;
      await this.bot.applyTeam(teamSnapshot(this.options.store.raiseRevision(this.bot.snapshot().team.external!.revision), this.options));
    }
  }

  /**
   * K8 `history`: the thread's ended Turns after the thread's clear epoch, with the reply the user saw; `threadId: null`
   * (a dream) reads every thread. Projections flush first. On main, a channel topic's Turn reads only that topic's Turns and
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
      if (turn?.source === 'answer' && turn.root === turn.id && topic !== undefined) {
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
      .map(turn => historyRowFromTurn({ ...turn.projection, ...(turn.reply === undefined ? {} : { reply: splitReply(turn.reply).text }) }));
  }

  /** The roots of the Bot's `main` Turns that channel topics started, each with its topic (ADR-0080). */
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
    if (turnId === undefined) turnId = this.options.store.turnByTaskId(taskId)?.turnId;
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

  /** Drains projections, completes ready thread cleanups after daemon unpin, retains ended roots, and compacts settled K4 intents. */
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
    if (signal?.aborted || this.closed) return;
    try {
      await this.bot.compact({ now: (this.options.now ?? Date.now)(), tombstoneRetentionMs: RETENTION_MS });
    } catch (error) {
      if (
        signal?.aborted
        || this.closed
        || error instanceof SwitchExportedError
        || (error instanceof Error && error.message === 'Bot Host is closed')
      ) return;
      throw error;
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
    pin(bot.execution.deviceId, bot.execution.payload.agentRef, [...refs].slice(0, ACTIVE_THREADS_MAX));
  }

  /**
   * One projection. `question:*:answered` and decided `card:*` projections under a topic root persist into
   * `topic_decisions` (and owner answer roots persist into `topic_forwards`) so topic decisions survive K8 retention.
   * A `bot-turn:` value updates the Turn record; its reply joins the transcript only when the intent concluded
   * `succeeded` with the reply's task id (#1499 R1). A throw keeps the projection for the next flush.
   */
  private async deliver(id: string, value: Json): Promise<void> {
    if (id.startsWith('question:') && id.endsWith(':answered')) {
      const question = value as unknown as CollaborationState['questions'][string];
      const owner = this.topicOfTurn(question.turnId);
      if (owner !== undefined) {
        // An owner's answer starts its own root; an expiry default stays under the asking root, which the topic already owns.
        if (question.answeredBy === 'owner') this.options.store.recordTopicForward(hash(['answer', question.id]), owner.topicId, owner.botId, 'answer');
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
    if (turn.source === 'answer' && turn.root === turn.id) {
      const topicId = this.topicRoots(turn.botId).get(turn.root);
      if (topicId !== undefined) this.options.store.recordTopicForward(turn.root, topicId, turn.botId, 'answer');
    }
    const conclusion = turn.conclusion;
    const terminalState = conclusion === 'succeeded' ? 'complete' : conclusion === 'failed' || conclusion === 'cancelled' ? conclusion : undefined;
    const ledger = this.bot.ledger.snapshot();
    const liveTurn = stateOf(ledger.application).turns[turn.id] ?? turn;
    const intent = ledger.intents[hash(turnIntentKey(liveTurn))] ?? this.bot.core.intent(turn.id);
    let facts: TurnExecutionFacts | undefined;
    if (intent) {
      if (turn.conclusion === undefined) {
        facts = { taskId: intent.taskId };
      } else {
        const task = await this.options.server.tasks.get?.(intent.taskId);
        const terminal = ledger.executions[intent.taskId]?.terminal?.envelope;
        const declineReason = declineReasonOf(terminal);
        const hasTerminal = task?.result !== undefined && task.terminalAt !== undefined;
        const progress = this.options.todoProgress?.(intent.taskId)
          ?? (hasTerminal ? await readTerminalTodoProgress(this.options.server.tasks.events, intent.taskId) : undefined);
        facts = {
          taskId: intent.taskId,
          ...(hasTerminal ? { terminalAt: Date.parse(task.terminalAt!) } : {}),
          ...(hasTerminal && task.result!.reason !== undefined ? { terminalReason: task.result!.reason } : {}),
          ...(declineReason === undefined ? {} : { declineReason }),
          ...(progress === undefined ? {} : { todoProgress: progress }),
        };
      }
    }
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
      this.options.store.recordTurn(turn, undefined, facts);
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
    this.options.store.recordTurn(turn, { taskId: intent.taskId, text: payload.body }, facts);
  }
}
