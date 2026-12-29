import { type AgentRef, type UpdateRoutineAction } from '@byok-sdk/wire';
import { PROVIDER_ENUM_MAX } from '@byok-sdk/wire/internal';
import type { HandoffPackBudgets } from './handoff-pack.js';
import { utf8ByteLength } from './rules/utf8.js';
import type { CreateByokServerOptions } from '@byok-sdk/host';
import type { ByokServer } from '@byok-sdk/host/node';
import type { DueWake } from '@byok-sdk/store';
import type { Intent, IntentInput } from '@byok-sdk/host';
import {
  type ExecutionServer,
  HostExecutionCore,
  type HostOptions,
  type HostRowTransaction,
  type MessageTransaction,
  type OutcomeTransaction,
} from '@byok-sdk/host/node';
import type { HostJobHandler, Routine } from '@byok-sdk/host';
import { type Conclusion, time } from '@byok-sdk/host';
import { MIN_TOMBSTONE_RETENTION_MS } from '@byok-sdk/host';
import { type CompactionResult, HostLedger } from '@byok-sdk/host/node';
import type { Json, LedgerState } from '@byok-sdk/host';
import type { ApplicationRows } from '@byok-sdk/host/node';
import { canonical, hash } from '@byok-sdk/kernel';
import { archiveSettledSchemas, settledCompactionTargets, settledSchemaTurnIds, unchangedCompaction } from './compaction.js';
import { stateOf, type Budget, type CollaborationState, type MessageRef, type PendingCard, type Thread, type ThreadCleanupIntent, type Turn } from './model.js';
import { newBudget } from './rules/turn.js';
import { mainThreadId, threadOf, threadStatus, type ThreadRuntimeFacts, type ThreadStatus } from './rules/threads.js';
import { completeThreadCleanup, readyThreadCleanups } from './rules/thread-actions.js';
import { threadFacts } from './thread-status.js';
import { confirmableSpecOf, outcomeOffer, type CheckedOffer, type ConfirmableSpec, type ContextTurn, type DraftChoices, type OutcomeOffer } from './schema.js';
import { rootBudgetOverride, rootBudgetPolicy, rootBudgetSpent, type RootBudgetPolicy } from './rules/budget.js';
import type { IntentCancelResult, TurnCancelResult } from './rules/cancel.js';
import type { Command, CommandPorts, KeylessCommand } from './rules/commands.js';
import type { OutcomePorts } from './rules/outcome.js';
import { activeStandingRules, confirmableActionDigest, NO_ACCOUNT_TARGET, type MatchStandingRule, type StandingRuleScope, type StandingRuleTarget, type StoredStandingRule } from './rules/standing-rules.js';
import { type MessageDisposition } from './rules/message.js';
import { commitInRows, retainInLedger, writeLedger, type CardConnector, type CardStart, type CommitResult } from './commit.js';
import type { CardSettle, CardSettleResult } from './rules/cards.js';
import { retainableRoots, type RetentionInput, type RetentionResult } from './retention.js';
import { botRoutines, type RoutineSummary } from './routines.js';
import { nextDreamAt, type DreamPolicy, type DreamingOptions } from './dream.js';
import { autonomyOf, wouldDoRows, type Autonomy, type WouldDo } from './rules/autonomy.js';
import type { IntentOutcomeError } from './adapter-steps.js';
import { type TeamSnapshot } from './rules/team.js';
import { type HomeServer } from './home-projections.js';
import { deviceRefusal, deviceTopology, type DeviceTopology, type SwitchWork } from './topology.js';
import { refuseExported } from './switch.js';
import { type SwitchExport } from './migration.js';
import { type CoalescePolicy, type InputFields } from './coalesce.js';
import { isOwner, verified, type ChannelOptions, type Conversation, type InboundClass, type InboundMessage, type Principal, type PrincipalArg } from './channel.js';
import { inboundDispositionsOf } from './inbound.js';
import { availableProviders, clearQuotaFailure, selectThreadProviders, type BotExecutionTemplate, type BotRuntimeAccess, type ProviderConfiguration } from './providers.js';
import type { InboundDisposition } from './rules/inbound.js';
import { bootstrapHostLedger, checkedHostOffer, checkHostModelInstructions, createHostExecutionCore, modelsOf, validateHostConfig } from './host-config.js';
import {
  answerHostQuestion,
  applyHostTeam,
  closeHostThread,
  decideHostCard,
  endHostRoutine,
  listHostRoutines,
  openHostThread,
  readInputRoot,
  recoverHost,
  resolveHostOfferOptions,
  setHostModels,
  setHostProviderConfiguration,
  setHostRoutineLifecycle,
  updateHostRoutine,
  type HostCommandContext,
} from './host-commands.js';
import {
  admitsDeviceSlot,
  admitsThreadSubmit,
  applyHostMessage,
  applyHostOutcome,
  askFromTaskInHost,
  cancelHostIntentInHost,
  cancelHostIntentsInHost,
  cancelOneTurnInHost,
  commitBotOutcomeInHost,
  commitOwnerCommand,
  deliverPendingTurnCancels,
  deliverPortForHost,
  enqueueHostIntentInHost,
  failStuckIntentInHost,
  inputCommandId,
  reportHostIntentFailures,
  turnOf,
  valueOf,
} from './host-intents.js';
import {
  computeNextTimerDelayMs,
  mayFreezeTurn,
  observeThreadTerminalInHost,
  pinBotThreadSessions,
  readExternalHistory,
  schedulerFactsForThread,
  syncCollaborationLedger,
  type HostSyncContext,
  type InjectedHistory,
} from './host-sync.js';
import {
  flushHostCards,
  flushHostDeliveries,
  reapCardRuns,
  receiveInboundMessage,
  refreshAccountQuota,
  refreshToolApprovals,
  runHostPass,
  settleHostCard,
  startHostCard,
  type HostFlushContext,
} from './host-flush.js';
import {
  appendK8AuditRow,
  completeK8ThreadCleanup,
  computeNextTimerDelayMsFromRows,
  isK8Exported,
  readK8Autonomy,
  readK8ReadyThreadCleanups,
  readK8RootBudgetSpent,
  readK8StandingRules,
  readK8Threads,
  readK8Topology,
  reapK8CardRuns,
  refuseK8Exported,
  syncCollaborationFromRows,
  usesK8RowStore,
  writeK8RootBudget,
} from './k8-row-ops.js';
import {
  abortDomainSwitch,
  commitDomainSwitch,
  drainDeviceForSwitch,
  exportDomainForSwitch,
  freezeDeviceForSwitch,
  type HostSwitchContext,
} from './host-switch.js';

export interface BotOptions {
  botId: string; execution: BotExecutionTemplate; now?: () => number;
  /** Owner principal id (#552 R2). Default `owner`. Only the human principal with this id passes the owner checks. */
  owner?: string;
  /** Optional Host IM outbox. Push stays off until an owner enables a route. */
  channel?: ChannelOptions;
  /**
   * Host-owned model templates. New Bots stay on the selected template's device. Construction and `setModels` apply each
   * template by model name to every unarchived Bot. A Bot whose model has none keeps its Turns blocked (`Unavailable model`).
   */
  models?: Record<string, BotExecutionTemplate>;
  /** Initial provider configuration. The ledger owns subsequent edits. */
  providers?: ProviderConfiguration;
  /** Device runtime capabilities, K8 Turn admission and daemon controls. */
  runtime?: BotRuntimeAccess;
  /** Local resource folders granted to reader Turns of this Bot. */
  resourceFolders?: (botId: string) => readonly { readonly path: string; readonly access: 'read' | 'write' }[];
  /**
   * The connector of confirmed cards (ADR-058 D4). The Host claims each card's one `start` in the ledger before it calls it,
   * outside the Host queue, so a long effect never holds the pass. `start` returns once the connector has taken the card over;
   * a throw means it did not, and the card fails with that error. The connector reports the end of the effect with
   * `settleCard`. `signal` aborts when the start outlasts `connectorStartTimeoutMs`, the owner cancels the card, its run
   * deadline passes, or the Host closes; each of these ends the card with `CONNECTOR_OUTCOME_UNKNOWN`. The optional
   * synchronous `validateDraft` runs in the Turn's outcome transaction after the frozen schema check. Its returned
   * reason rejects the action before staging and goes to the Bot's next Turn in the same thread.
   */
  connector: CardConnector & Pick<OutcomePorts, 'needsPrepare'> & {
    /**
     * Optional synchronous draft validator run inside the Turn outcome transaction after the frozen schema check.
     * Receives live in-transaction open cards (`pending`, unsettled `confirmed`, and `pendingCards`) as the optional
     * 4th argument so plugins can enforce reservation limits atomically.
     */
    validateDraft?: (
      action: string,
      draft: Json,
      botId?: string,
      openCards?: readonly { readonly id: string; readonly botId: string; readonly action: string; readonly draft: Json }[],
    ) => string | undefined;
    /**
     * Optional asynchronous pre-staging check run outside the ledger transaction for drafts where `needsPrepare` returned
     * `true`. Returning `{ ok: true }` stages the visible `Card` (and applies standing rules); returning `{ ok: false, reason }`
     * records a Bot-facing `Rejection` on the Turn's thread without staging a card.
     */
    prepareCard?: (card: PendingCard, signal: AbortSignal) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  };
  /** How long `start` may take before the card ends as `start_timeout`. Default 5_000. */
  connectorStartTimeoutMs?: number;
  /** How long `prepareCard` may take before rejecting with `card_prepare_timeout`. Default 15_000. */
  cardPrepareTimeoutMs?: number;
  contextMaxBytes?: number;
  contextTurnLimit?: number;
  /**
   * Bytes of the Bot history in a ContextPack. Default: `DEFAULT_HANDOFF_BUDGETS`. Construction checks it against an empty
   * pack only, so a `totalBytes` that cannot hold the digits of the turn count throws `RangeError` at sync.
   */
  handoff?: HandoffPackBudgets;
  /** UTF-8 bound of a whole Bot Turn instruction. Construction refuses a value below the proven minimum. */
  instructionMaxBytes?: number;
  /**
   * Merge consecutive user inputs to a busy Bot into one Turn before K4 enqueue (#551). Absent means off.
   * Defaults: windowMs 10_000, maxItems 8, maxBytes 8192. Construction refuses a value outside
   * windowMs 1000 to 60_000, maxItems 2 to 16, or maxBytes 1024 to contextMaxBytes / 4.
   */
  coalesce?: Partial<CoalescePolicy>;
  /**
   * Handlers for the Host's own K4 Host job routines. They share the core with Bot routines,
   * so their rules use the same calendar: a `RoutineSchedule` whose `tz` is the definition time zone.
   */
  hostJobs?: Readonly<Record<string, HostJobHandler>>;
  /**
   * Handlers of the Host's own K4 intents (#882), by name. `enqueueHostIntent` stores the name with the intent.
   * At a `task.complete` terminal, the handler runs synchronously in the terminal transaction with the result document.
   * An intent whose execution has `messageEgress` also needs a handler of the same name in `hostIntentMessages`.
   */
  hostIntents?: Readonly<Record<string, HostIntentHandler>>;
  /**
   * Agent message handlers of Host intents (#1356), by the `hostIntents` name. The handler runs synchronously in the K4
   * message transaction and decides the message. K8 records an accepted message without its body and does not deliver it.
   * A Host intent whose name has no message handler refuses its messages with `binding_mismatch`.
   */
  hostIntentMessages?: Readonly<Record<string, HostIntentMessageHandler>>;
  /**
   * Dreaming (#1475, ADR-0049 D2). Absent or `false`: off for the whole Host, and open dream routines end.
   * Supply `{}` or options to opt in (one dream per Bot per day that had a completed Turn, at 03:00 local time).
   */
  dreaming?: DreamingOptions | false;
  /** Passed to the K4 core. Default 100. */
  reconcileMs?: number;
  /** Passed to the K4 core: a coalesced hint after a commit that wrote the outbox. */
  onOutbox?: HostOptions['onOutbox'];
  /**
   * External history authority (#739 Q4). Absent: the ContextPack reads this ledger's Turns.
   * Present: before a Bot Turn freezes its offer, the Host reads the Bot's earlier history here, oldest first,
   * in the ContextPack row shape. The rows replace the stored Turns in that ContextPack and are not stored;
   * the Turn keeps only their hash. Cards, questions and rejected actions stay Host state.
   * A read that throws, returns another shape or is still open after `historyTimeoutMs` leaves the Turn queued, and the timer
   * tries again. ADR-057 D4: each read names a thread, and every row must carry that `threadId`, or the whole read is refused.
   * The first Turn of a `bot` thread also reads its parent thread as background. A dream (#1475) reads here too, with
   * `threadId: null` for every thread of its Bot and `turnId` set to the dream's intent key. A failed read skips that day.
   */
  history?: (input: { botId: string; threadId: string | null; turnId: string }) => Promise<readonly ContextTurn[]>;
  /**
   * How long a `history` read may stay open before it counts as failed. The reads run one after another
   * in the Host queue, so this bounds how long a stalled authority holds it. The read is not aborted. Default 10_000.
   */
  historyTimeoutMs?: number;
  /**
   * External team authority (#739 Q4c). Absent: this Host creates the Main Bot (Captain) and owns its local team.
   * `external`: the constructor creates no Bot. `applyTeam` writes the authority's Bot snapshots, and
   * `setMainBot` refuses with `external_team`. The mode is stored
   * in the ledger, so a ledger cannot change its mode at a restart.
   */
  team?: 'external';
  /**
   * Host persona mode (#879), only with `team: 'external'`. The Host projects each Bot's Agent home itself. A snapshot
   * Bot carries the Host's `profileRevision`, which becomes its agentRef revision, and K8 queues no persona projection.
   * The Host reports an applied revision with `personaReady`. `retryPersona` refuses with `external_persona`.
   * The ledger stores the mode, so a restart cannot change it.
   */
  persona?: 'external';
  /**
   * Outcome offer (#881): allowlists of actions by Turn kind, the IANA time zones of routine actions, and the
   * `confirmable_action` branches. Each field only narrows the default. It applies to Turns frozen after construction,
   * until `setOffer` replaces it.
   */
  outcome?: OutcomeOffer;
  /**
   * Per-Bot draft enum choices (ADR-058 D2). When a Turn's outcome schema freezes, the Host reads the choices of the Turn's
   * Bot, and each named top-level draft property takes the given values in place of its static `enum` in that frozen
   * schema only, for example a browser draft's `basedOn`: the Bot session's latest observation id and `fresh`. Synchronous,
   * inside the pass's write transaction. A choice that names an action the offer lacks or a property its draft does not
   * declare as a string enum, an empty, over-long or duplicate list, or a throw fails the pass, and `drain()` rejects.
   * Absent: every draft keeps its static enums.
   */
  draftChoices?: (botId: string) => DraftChoices;
  /**
   * Optional per-Bot confirmable branch resolver evaluated on Turn freeze and card claim, receiving the Bot id and the
   * global offer's `confirmable` branches. Validated via `outcomeOffer` fail-closed.
   */
  confirmableForBot?: (botId: string, base: readonly ConfirmableSpec[]) => readonly ConfirmableSpec[];
  /**
   * Optional plugin-neutral extra top-level JSON sections merged into each frozen Turn's `ContextPack`
   * (non-reserved keys only; reserved core keys throw fail-closed). Evaluated lazily per Bot when a Turn freezes.
   */
  contextSections?: (botId: string) => Readonly<Record<string, Json>> | undefined;
  /**
   * Optional plugin-neutral per-Bot guidance text appended to the Host base instruction when a Turn freezes.
   * Evaluated lazily per Bot so disabled Bots never receive another plugin's guidance.
   */
  extraInstruction?: (botId: string) => string | undefined;
  /**
   * The concurrent task limit of each device (#1229 item 1), as the daemon's `maxConcurrentTasks`. Default 16.
   * The Host leaves one slot free for main-thread work; submitted work is never cancelled to make room.
   */
  deviceConcurrency?: number;
  /**
   * User-adjustable per-root execution duration and token budget.
   * Defaults to `maxDurationMs = 2 * 60 * 60 * 1000` (2 hours).
   */
  rootBudget?: RootBudgetPolicy;
  /**
   * Optional restrictive Host filter for standing auto-confirm rules (ADR-0084 §4, Settled #12).
   * Invoked inside staging (immediate and prepared) and card claim only after canonical stored-rule validation
   * finds an active rule in the Bot row store; auto-confirmation and claim require the filter to return the exact
   * validated stored rule id. Never called for `propose_rule` cards or `'outside'` authority turns.
   */
  matchStandingRule?: MatchStandingRule;
  /**
   * Optional plugin-neutral admission check called inside `exportForSwitch` before sealing an export.
   * Return a non-empty refusal reason string when plugin-owned state outside the ledger blocks switching topologies;
   * causes `exportForSwitch` to throw `SwitchExportError('open_work', ...)`.
   */
  checkExportForSwitch?: () => string | undefined;
}
/** Synchronous. A throw or a thenable leaves the intent open, and `drain()` rejects. */
export type HostIntentHandler = (document: unknown, transaction: OutcomeTransaction) => void;
/** Synchronous. A throw rolls the message transaction back, and a thenable or another result throws. */
export type HostIntentMessageHandler = (input: AgentMessageInput, transaction: MessageTransaction) => MessageDisposition;
/**
 * The cancel answer of a Host intent (K8 `IntentCancelResult`). `conclusion` is optional: an in-flight intent awaits its
 * terminal, and an unsubmitted intent may await a successful drain after a `drainError` or `wakePending` result.
 */
export type HostIntentCancelResult = IntentCancelResult<Conclusion> & { wakePending?: true; drainError?: unknown };
/** Reply readback port (§3.3). The Host acceptance record stays the body authority. */
export type MessageServer = { tasks: Partial<Pick<ByokServer['tasks'], 'agentMessage' | 'get'>> };
export type AgentMessageInput = Parameters<NonNullable<CreateByokServerOptions['agentMessage']>['consume']>[0];

interface HostContexts {
  readonly cmd: HostCommandContext;
  readonly sync: HostSyncContext;
  readonly flush: HostFlushContext;
  readonly sw: HostSwitchContext;
}

const hostContexts = new WeakMap<BotCollaboration, HostContexts>();

/** The local K8 Host. Use one instance per ledger tenant. */
export class BotCollaboration {
  readonly core: HostExecutionCore;
  private chain: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private passQueued = false;
  private readonly now: () => number;
  private readonly connectorStartTimeoutMs: number;
  /** The card runs this Host started, by card id. A running card that is not here started before a restart. */
  private readonly runs = new Map<string, AbortController>();
  private readonly deliveryTimeoutMs: number;
  private readonly historyTimeoutMs: number;
  private readonly contextMaxBytes: number;
  private readonly contextTurnLimit: number;
  private readonly handoff: HandoffPackBudgets;
  private readonly dreaming: DreamPolicy | undefined;
  private readonly instructionMaxBytes: number;
  private readonly promptBound: string;
  private readonly deviceConcurrency: number;
  /** User-adjustable per-root duration/cost budget. */
  private rootBudget: RootBudgetPolicy;
  private readonly coalesce?: CoalescePolicy;
  /** The current outcome offer. Turns frozen before keep their schema; card claims read the current one. */
  private offer: CheckedOffer;
  /** The default principal of the owner APIs: the caller that the Host authenticated as the owner. */
  private readonly owner: Principal;
  /** History mode: Turns whose history read failed in this pass. The timer reads them again. */
  private unread = new Set<string>();
  private readonly hostIntentHandlers: ReadonlyMap<string, HostIntentHandler>;
  private readonly hostIntentMessageHandlers: ReadonlyMap<string, HostIntentMessageHandler>;
  /** Terminals that could not apply in the current K4 drain, by intent key. K4 also drains from its own timer. */
  private readonly intentFailures = new Map<string, IntentOutcomeError>();
  /** The last audited reason of each refused key, so a stuck intent adds one audit row and not one per pass. */
  private readonly auditedFailures = new Map<string, string>();
  /** Queued unsubmitted Turn intents that the idle auto-close asked the Host to cancel in K4. */
  private readonly pendingTurnCancels = new Set<string>();
  private readonly sessionPins = new Map<string, string>();
  private approvals = new Map<string, NonNullable<ThreadRuntimeFacts['toolApproval']>>();
  constructor(readonly server: ExecutionServer & HomeServer & MessageServer & Partial<Pick<ByokServer, 'machines'>>, readonly ledger: HostLedger, private readonly options: BotOptions) {
    const config = validateHostConfig(ledger, options);
    options = this.options = config.options;
    this.hostIntentHandlers = config.hostIntentHandlers;
    this.hostIntentMessageHandlers = config.hostIntentMessageHandlers;
    this.owner = config.owner;
    this.now = config.now;
    this.connectorStartTimeoutMs = config.connectorStartTimeoutMs;
    this.deliveryTimeoutMs = config.deliveryTimeoutMs;
    this.historyTimeoutMs = config.historyTimeoutMs;
    this.contextMaxBytes = config.contextMaxBytes;
    this.contextTurnLimit = config.contextTurnLimit;
    this.handoff = config.handoff;
    this.coalesce = config.coalesce;
    this.offer = config.offer;
    this.instructionMaxBytes = config.instructionMaxBytes;
    this.promptBound = config.promptBound;
    this.dreaming = config.dreaming;
    this.rootBudget = config.rootBudget;
    this.deviceConcurrency = config.deviceConcurrency;
    this.core = createHostExecutionCore(server, ledger, options, {
      now: this.now,
      commitCallback: (st, rows, id, cmd, ports) => this.commitCallback(st, rows, id, cmd, ports),
      applyMessage: (input, tx) => this.applyMessage(input, tx),
      applyOutcome: (document, tx) => this.applyOutcome(document, tx),
      onSettled: () => this.schedulePass(),
      admitsThreadSubmit: (intent, state, tx) => this.admitsThreadSubmit(intent, state, tx),
      admitsDeviceSlot: (intent, state, tx) => this.admitsDeviceSlot(intent, state, tx),
    });
    const models = () => this.models();
    const offer = () => this.offer;
    const snapshot = () => this.snapshot();
    const write = <T,>(apply: (state: LedgerState, rows: ApplicationRows) => T) => this.write(apply);
    const process = () => this.process();
    const providersFor = (l: LedgerState, st: CollaborationState, botId: string, now?: number, limit?: number) => this.providersFor(l, st, botId, now, limit);
    const selectProviders = (st: CollaborationState, botId: string, now?: number) => this.selectProviders(st, botId, now);
    const commitOwner = (id: string, cmd: Command, extra?: (s: LedgerState, state: CollaborationState) => Partial<CommandPorts>) => this.commitOwner(id, cmd, extra);
    const pinThreadSessions = (ledger?: LedgerState) => this.pinThreadSessions(ledger);
    hostContexts.set(this, {
      cmd: {
        ledger, core: this.core, options: this.options, now: this.now, models, offer, snapshot, write,
        checkHostInstructions: next => this.checkHostInstructions(next), selectProviders, commitOwner,
        refreshQuota: () => this.refreshQuota(), pinThreadSessions,
        schedulePass: () => this.schedulePass(),
        sync: (s, rows) => this.sync(s, rows), process,
      },
      sync: {
        server, ledger, options: this.options, now: this.now, models, providersFor, owner: this.owner,
        offer, coalesce: this.coalesce, dreaming: this.dreaming,
        historyTimeoutMs: this.historyTimeoutMs, contextMaxBytes: this.contextMaxBytes, contextTurnLimit: this.contextTurnLimit,
        instructionMaxBytes: this.instructionMaxBytes, handoff: this.handoff, deviceConcurrency: this.deviceConcurrency,
        rootBudget: () => this.rootBudget, approvals: () => this.approvals, unread: this.unread,
        pendingTurnCancels: this.pendingTurnCancels, sessionPins: this.sessionPins,
      },
      flush: {
        server, ledger, core: this.core, options: this.options, now: this.now, models, snapshot, write,
        exclusive: work => this.exclusive(work), isClosed: () => this.closed, owner: this.owner,
        ownerOnly: (by, action, target) => this.ownerOnly(by, action, target), commitOwner,
        deliverPort: (s, st, taskId) => this.deliverPort(s, st, taskId),
        offer, connectorStartTimeoutMs: this.connectorStartTimeoutMs,
        deliveryTimeoutMs: this.deliveryTimeoutMs, runs: this.runs, unread: this.unread, intentFailures: this.intentFailures,
        setApprovals: next => { this.approvals = next; },
        deliverTurnCancels: () => this.deliverTurnCancels(), syncWithHistory: ledger => this.syncWithHistory(ledger),
        pinThreadSessions, reportIntentFailures: () => this.reportIntentFailures(),
        mayFreeze: (s, st, turn) => this.mayFreeze(s, st, turn), process,
        syncCtx: () => hostContexts.get(this)!.sync,
      },
      sw: {
        ledger, snapshot, write, topology: deviceId => this.topology(deviceId), cancelOneTurn: id => this.cancelOneTurn(id), process,
        ...(options.checkExportForSwitch ? { checkExportForSwitch: options.checkExportForSwitch } : {}),
      },
    });
    // An exported domain stays as it was exported (#975), also across a restart.
    if (!config.exported) {
      try {
        bootstrapHostLedger(ledger, options, this.models(), config.configuration, this.now);
      } catch (error) {
        this.closed = true;
        void this.core.close().catch(() => {});
        throw error;
      }
    }
  }
  private models(): Record<string, BotExecutionTemplate> { return modelsOf(this.options); }
  private checkHostInstructions(models: Readonly<Record<string, BotExecutionTemplate>>): void {
    checkHostModelInstructions(models, this.promptBound, this.instructionMaxBytes);
  }
  /** Replaces the Host's model templates at run time (#1357). */
  setModels(models: Readonly<Record<string, BotExecutionTemplate>>): Promise<void> {
    return this.exclusive(() => setHostModels(hostContexts.get(this)!.cmd, models));
  }
  /** ADR-064 D3, D6: replace the stored App defaults and Bot overrides. */
  setProviderConfiguration(configuration: ProviderConfiguration, ...by: PrincipalArg): Promise<void> {
    return this.exclusive(() => {
      this.ownerOnly(by, 'setProviderConfiguration', this.options.botId);
      return setHostProviderConfiguration(hostContexts.get(this)!.cmd, configuration);
    });
  }
  /** ADR-064 D5: clear a provider's runtime exhaustion mark on the named device. */
  clearProviderExhaustion(deviceId: string, provider: string, ...by: PrincipalArg): Promise<void> {
    return this.exclusive(async () => {
      this.ownerOnly(by, 'clearProviderExhaustion', provider);
      this.write(s => clearQuotaFailure(stateOf(s.application), deviceId, provider));
      await this.process();
    });
  }
  /** Supply this callback to the device's DaemonConfig for local-only offer options. */
  readonly resolveOfferOptions: (offer: {
    readonly taskId: string;
    readonly agentRef: AgentRef;
  }) => { readonly resourceFolders?: readonly { readonly path: string; readonly access: 'read' | 'write' }[] } | undefined = input => resolveHostOfferOptions(this.ledger, this.options, input);
  private providersFor(ledger: LedgerState, state: CollaborationState, botId: string, now = this.now(), limit = PROVIDER_ENUM_MAX) {
    return availableProviders(ledger, state, botId, this.models(), this.options.runtime, now,
      deviceId => deviceRefusal(state, deviceId) === undefined, limit);
  }
  private selectProviders(state: CollaborationState, botId: string, now = this.now()) {
    return selectThreadProviders(state, botId, this.models(), this.options.runtime, now,
      deviceId => deviceRefusal(state, deviceId) === undefined);
  }
  /** Replaces the Host's outcome offer at run time. */
  setOffer(offer: OutcomeOffer): Promise<void> {
    return this.exclusive(async () => { this.offer = this.checkedOffer(offer); await this.process(); });
  }
  /** Replaces the user-adjustable Host-wide default per-root budget policy at run time (ADR-0085). */
  setRootBudget(policy: RootBudgetPolicy): Promise<void> {
    return this.exclusive(async () => {
      this.rootBudget = rootBudgetPolicy(policy);
      await this.process();
    });
  }
  /** ADR-0085: updates or clears (`null`) an existing root's cap in the ledger (e.g. raising, tightening, or clearing after creation; `input`/`forward` `target.rootBudget` sets a new root's initial cap before its first `process()`). */
  setRootLimit(root: string, policy: RootBudgetPolicy | null): Promise<void> {
    return this.exclusive(async () => {
      if (!root) throw new Error('Root id must be a non-empty string');
      if (this.writeRootBudget(root, policy)) await this.process();
    });
  }
  /** Cumulative spent + live active duration and tokens for `root`, including retained roots (ADR-0085, #3524). */
  rootBudgetSpent(root: string): { durationMs: number; tokens: number; settledDurationMs: number; settledTokens: number } {
    if (usesK8RowStore(this.ledger)) return readK8RootBudgetSpent(this.ledger, root, this.now());
    const state = this.snapshot();
    if (Object.hasOwn(state.budgets, root)) return rootBudgetSpent(state, root, this.now());
    const archived = this.ledger.transaction((_, rows) => rows.get('budgets', root) as Budget | undefined);
    if (!archived) return { durationMs: 0, tokens: 0, settledDurationMs: 0, settledTokens: 0 };
    return rootBudgetSpent({ budgets: { [root]: archived } }, root, this.now());
  }
  private writeRootBudget(root: string, policy: RootBudgetPolicy | null): boolean {
    if (usesK8RowStore(this.ledger)) return writeK8RootBudget(this.ledger, root, policy);
    const next = policy === null ? undefined : rootBudgetOverride(policy);
    return this.write((s, rows) => {
      if (rows.isRetired('root', root)) return false;
      const state = stateOf(s.application);
      const existing = state.budgets[root];
      if (canonical(existing?.policy ?? null) === canonical(next ?? null)) return false;
      if (next === undefined) {
        if (existing) delete existing.policy;
      } else {
        (state.budgets[root] ??= newBudget()).policy = next;
      }
      return true;
    });
  }
  private checkedOffer(offer: OutcomeOffer): CheckedOffer {
    return checkedHostOffer(this.options.botId, this.models(), offer);
  }
  snapshot(): CollaborationState { return stateOf(this.ledger.snapshot().application); }
  private write<T>(apply: (state: LedgerState, rows: ApplicationRows) => T): T { return writeLedger(this.ledger, apply); }
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Bot Host is closed'));
    const next = this.chain.then(work);
    this.chain = next.catch(() => {});
    return next;
  }
  /**
   * Returns the id of the Turn (or coalesced batch) that answers this input (ADR-057 D7). The input has owner authority;
   * a Host passes `authority: 'bot'` for text that it wrote itself, and `coalesce: false` to bypass input coalescing and
   * guarantee an independent durable Turn immediately.
   */
  input(key: string, input: string | Pick<InputFields, 'request' | 'images'>, target: { threadId: string; authority?: 'bot'; coalesce?: false; rootBudget?: RootBudgetPolicy }, ...by: PrincipalArg): Promise<string> {
    return this.exclusive(async () => {
      const { threadId, authority, coalesce, rootBudget } = target, principal = this.ownerOnly(by, 'input', threadId);
      const override = rootBudget === undefined ? undefined : rootBudgetOverride(rootBudget);
      const { request, images } = typeof input === 'string' ? { request: input } : input;
      const result = this.commitOwner(inputCommandId(key, threadId), { kind: 'input', threadId, key, request, sender: principal.id,
        ...(authority === undefined ? {} : { authority }), ...(coalesce === false ? { coalesce: false } : {}),
        ...(images === undefined ? {} : { images }) });
      const turnId = turnOf(result);
      if (override !== undefined) this.writeRootBudget(this.snapshot().turns[turnId]?.root ?? turnId, override);
      await this.process();
      return turnId;
    });
  }
  /** The id of a Bot's `main` thread (ADR-057 D1). Every Bot has one from its creation. */
  mainThreadId(botId = this.options.botId): string { return mainThreadId(botId); }
  /** The threads of one Bot, or of every Bot, in creation order. */
  threads(botId?: string): Thread[] {
    if (usesK8RowStore(this.ledger)) return readK8Threads(this.ledger, botId);
    return Object.values(this.snapshot().threads).filter(thread => botId === undefined || thread.botId === botId);
  }
  /**
   * ADR-064 D4: the provider keys `openThread(botId, { provider })` accepts now, in the order an unpinned thread binds
   * them (its first entry). The same list `open_thread` checks a pin against, so a key read here is refused only when
   * state changes before the call (a quota read, an exhaustion mark, a sign-out). Empty for an unknown Bot.
   */
  threadProviders(botId: string): string[] {
    const ledger = this.ledger.snapshot();
    return this.selectProviders(stateOf(ledger.application), botId, this.now()).providers.map(provider => provider.key);
  }
  /** ADR-057 D7: opens an `owner` thread of `botId` and returns its id. */
  openThread(botId: string, input: { requestId: string; title: string; provider?: string }, ...by: PrincipalArg): Promise<string> {
    return this.exclusive(() => { this.ownerOnly(by, 'openThread', botId); return openHostThread(hostContexts.get(this)!.cmd, botId, input); });
  }
  /** ADR-057 D4a: closes a thread and cancels its open work. */
  closeThread(threadId: string, ...by: PrincipalArg): Promise<void> {
    return this.exclusive(async () => {
      this.ownerOnly(by, 'closeThread', threadId);
      await closeHostThread(hostContexts.get(this)!.cmd, { kind: 'close_thread', threadId });
    });
  }
  /** ADR-057 D9: apply a direct owner inbox choice only while its result is still eligible. */
  reviewThread(threadId: string, endSeq: number, action: 'close' | 'park' | 'later' | 'resume', ...by: PrincipalArg): Promise<boolean> {
    return this.exclusive(() => {
      const viewer = this.ownerOnly(by, 'reviewThread', threadId).id;
      // Runtime blockers (including tool approvals) are only visible in the Host.
      if (action !== 'resume' && this.threadStatus(threadId, viewer).status !== 'ready_for_review') return Promise.resolve(false);
      return closeHostThread(hostContexts.get(this)!.cmd, { kind: 'review_thread', threadId, endSeq, action, viewer });
    });
  }
  /** ADR-057 D4a: reopens a closed thread. Nothing that the close disposed of comes back. */
  reopenThread(threadId: string, ...by: PrincipalArg): Promise<void> {
    return this.exclusive(async () => { this.ownerOnly(by, 'reopenThread', threadId); this.commitKeyless({ kind: 'reopen_thread', threadId }); this.pinThreadSessions(); this.armTimer(); });
  }
  /** ADR-057 D9 / D11: owner command renaming any non-`main` thread. */
  renameThread(threadId: string, title: string, ...by: PrincipalArg): Promise<void> {
    return this.exclusive(async () => { this.ownerOnly(by, 'renameThread', threadId); this.commitKeyless({ kind: 'rename_thread', threadId, title }); });
  }
  /** ADR-057 D7: durable post-close cleanup intents ready for the daemon layer. */
  readyThreadCleanups(): ThreadCleanupIntent[] {
    if (usesK8RowStore(this.ledger)) return readK8ReadyThreadCleanups(this.ledger);
    return readyThreadCleanups(this.snapshot());
  }
  /** ADR-057 D7: removes a completed post-close cleanup intent. */
  completeThreadCleanup(cleanupId: string): Promise<boolean> {
    return this.exclusive(async () => usesK8RowStore(this.ledger)
      ? completeK8ThreadCleanup(this.ledger, cleanupId)
      : this.write(s => completeThreadCleanup(stateOf(s.application), cleanupId)));
  }
  /** ADR-057 D6 + Improvement #9: records the caller's last viewed position (or explicit `turnId`) of a thread. Returns a `sequence` value. */
  markThreadViewed(threadId: string, ...by: PrincipalArg): Promise<number>;
  markThreadViewed(threadId: string, options: { readonly turnId?: string }, ...by: PrincipalArg): Promise<number>;
  markThreadViewed(threadId: string, ...args: unknown[]): Promise<number> {
    const first = args[0];
    const hasOpts = first !== undefined && typeof first === 'object' && first !== null && !('kind' in first);
    const opts = hasOpts ? (first as { readonly turnId?: string }) : undefined;
    const by = (hasOpts ? args.slice(1) : args) as PrincipalArg;
    return this.exclusive(async () => {
      const position = valueOf<number>(this.commitKeyless({
        kind: 'mark_thread_viewed',
        threadId,
        viewer: this.ownerOnly(by, 'markThreadViewed', threadId).id,
        ...(opts?.turnId === undefined ? {} : { turnId: opts.turnId }),
      }));
      // A view or a reopen can start the idle clock (D9) without a pass, so the auto-close timer re-arms here.
      this.armTimer();
      return position;
    });
  }
  /** Settled #16: clears the `main` thread's conversation context for `botId` without dropping open cards/questions/threads. */
  clearContext(botId = this.options.botId, ...by: PrincipalArg): Promise<void> {
    return this.exclusive(async () => {
      this.ownerOnly(by, 'clearContext', botId);
      this.commitKeyless({ kind: 'clear_context', threadId: mainThreadId(botId) });
      await this.process();
    });
  }
  /** ADR-057 D4b + Settled #18: forwards an owner input or a Bot reply to `threadId` of `botId`. */
  forward(ref: MessageRef, target: { botId: string; threadId: string; note?: string; body?: string; rootBudget?: RootBudgetPolicy; requestId?: string }, ...by: PrincipalArg): Promise<string> {
    return this.exclusive(async () => {
      this.ownerOnly(by, 'forward', target.threadId);
      const { rootBudget, requestId, ...forwardTarget } = target;
      const override = rootBudget === undefined ? undefined : rootBudgetOverride(rootBudget);
      const commandId = requestId !== undefined
        ? hash(['forward', requestId])
        : hash(['forward', ref.turnId, ref.inputId ?? null, forwardTarget.threadId]);
      const result = this.commitOwner(commandId, { kind: 'forward', ref, ...forwardTarget, ...(requestId === undefined ? {} : { requestId }) });
      const turnId = turnOf(result);
      if (override !== undefined) this.writeRootBudget(this.snapshot().turns[turnId]?.root ?? turnId, override);
      await this.process();
      return turnId;
    });
  }
  /** ADR-057 D9: the status of one thread, computed from the ledger each time. */
  threadStatus(threadId: string, viewer = this.owner.id, runtime?: ThreadRuntimeFacts): ThreadStatus {
    const ledger = this.ledger.snapshot(), thread = threadOf(stateOf(ledger.application), threadId);
    return threadStatus(thread, threadFacts(ledger, threadId, viewer, botRoutines(Object.values(ledger.routines)),
      { ...this.schedulerFacts(ledger, thread), ...runtime }));
  }
  /** Read-only (#1407): the id that `input` returned for this key, or `undefined` when not committed. */
  inputRoot(key: string, target: { threadId: string }): string | undefined { return readInputRoot(this.ledger, key, target.threadId); }
  /** IM entry (#552). Classify one message that the channel adapter translated. */
  async receive(message: InboundMessage): Promise<{ kind: InboundClass; id?: string }> {
    return receiveInboundMessage(hostContexts.get(this)!.flush, message);
  }
  /** Owner opt-in for one canonical conversation. Enabling a replacement revokes its old route. */
  enablePushRoute(conversation: Conversation, channel: string, target: string, ...by: PrincipalArg): Promise<string> {
    return this.exclusive(async () => {
      const principal = this.ownerOnly(by, 'enablePushRoute', conversation.id);
      if (!this.options.channel) throw new Error('Channel is not configured');
      return valueOf<string>(this.commitKeyless({ kind: 'enable_push_route', conversation, channel, target, owner: principal.id }));
    });
  }
  revokePushRoute(id: string, ...by: PrincipalArg): Promise<void> {
    return this.exclusive(async () => { this.ownerOnly(by, 'revokePushRoute', id); this.commitKeyless({ kind: 'revoke_push_route', routeId: id }); await this.process(); });
  }
  resendDelivery(id: string, ...by: PrincipalArg): Promise<string> {
    return this.exclusive(async () => {
      this.ownerOnly(by, 'resendDelivery', id);
      if (!this.options.channel) throw new Error('Channel is not configured');
      const next = valueOf<string>(this.commitKeyless({ kind: 'resend_delivery', deliveryId: id }));
      await this.process();
      return next;
    });
  }
  private audit(line: string): void {
    if (usesK8RowStore(this.ledger)) {
      appendK8AuditRow(this.ledger, line);
      return;
    }
    this.write(s => { stateOf(s.application).audit.push(line.slice(0, 1024)); });
  }
  private verifiedOnly(principal: Principal | undefined, action: string, target: string): Principal {
    if (verified(principal)) return principal;
    this.audit(`Action refused unverified_sender: ${action} ${target}`);
    throw new Error(`unverified_sender: ${action} needs a verified principal`);
  }
  private ownerOnly(by: PrincipalArg, action: string, target: string): Principal {
    const principal = this.verifiedOnly(by.length ? by[0] : this.owner, action, target);
    if (isOwner(principal, this.owner.id)) return principal;
    this.audit(`Action refused not_owner: ${action} ${target} ${principal.kind}:${principal.id}`);
    throw new Error(`not_owner: ${action} needs the owner principal`);
  }
  private applyOutcome(document: unknown, tx: OutcomeTransaction): void {
    applyHostOutcome(document, tx, this.hostIntentHandlers, this.intentFailures,
      (state, key, taskId, doc, transaction) => this.commitBotOutcome(state, key, taskId, doc, transaction),
      this.owner.id, this.options.channel !== undefined);
  }
  private effectiveOfferForBot(botId: string): CheckedOffer {
    if (!this.options.confirmableForBot) return this.offer;
    return outcomeOffer({
      ...(this.offer.actions ? { actions: this.offer.actions } : {}),
      ...(this.offer.timeZones ? { timeZones: this.offer.timeZones } : {}),
      confirmable: this.options.confirmableForBot(botId, this.offer.confirmable ?? []),
    });
  }
  private resolveCardContract(botId: string | undefined, action: string, state?: CollaborationState): { readonly actionDigest: string; readonly target: StandingRuleTarget } | undefined {
    let spec: ConfirmableSpec | undefined;
    if (botId !== undefined) {
      spec = confirmableSpecOf(this.effectiveOfferForBot(botId), action);
    } else {
      spec = confirmableSpecOf(this.offer, action);
      if (spec === undefined && this.options.confirmableForBot) {
        const bots = Object.values((state ?? this.snapshot()).team.bots)
          .filter(bot => !bot.archived)
          .sort((a, b) => a.id.localeCompare(b.id));
        for (const bot of bots) {
          spec = confirmableSpecOf(this.effectiveOfferForBot(bot.id), action);
          if (spec !== undefined) break;
        }
      }
    }
    if (spec === undefined) return undefined;
    return {
      actionDigest: confirmableActionDigest(spec),
      target: spec.target === undefined ? NO_ACCOUNT_TARGET : spec.target,
    };
  }
  private commitBotOutcome(state: CollaborationState, key: string, taskId: string, document: unknown, tx: OutcomeTransaction): void {
    commitBotOutcomeInHost({
      ledger: this.ledger, now: this.now, owner: this.owner.id, rootBudget: this.rootBudget, connector: this.options.connector, pendingTurnCancels: this.pendingTurnCancels,
      matchStandingRule: this.options.matchStandingRule,
      resolveCardContract: (action, _draft, botId) => this.resolveCardContract(botId, action, state),
      commitCallback: (st, rows, id, cmd, ports) => this.commitCallback(st, rows, id, cmd, ports),
      deliverPort: (s, st, id) => this.deliverPort(s, st, id),
      selectProviders: (st, botId, now) => this.selectProviders(st, botId, now),
      schedulerFacts: (s, thread) => this.schedulerFacts(s, thread),
    }, state, key, taskId, document, tx);
  }
  private reportIntentFailures(): IntentOutcomeError | undefined {
    return reportHostIntentFailures(this.intentFailures, this.auditedFailures, apply => this.write(apply));
  }
  /** Host intent (#882): the Host's own work in this tenant's K4 FIFO, with Host authority. */
  enqueueHostIntent(input: IntentInput, handler: string): Promise<Intent> {
    return this.exclusive(() => enqueueHostIntentInHost(input, handler, this.hostIntentHandlers, this.hostIntentMessageHandlers,
      this.ledger, this.core, apply => this.write(apply), () => this.process()));
  }
  /** Owner API (#1320): cancels a Host intent through K4. */
  cancelHostIntent(key: string, ...by: PrincipalArg): Promise<HostIntentCancelResult> {
    return this.exclusive(() => { this.ownerOnly(by, 'cancelHostIntent', key); return cancelHostIntentInHost(key, this.ledger, this.core, () => this.process()); });
  }
  /** Cancel selected Host intents atomically without a pass. */
  cancelHostIntents(keys: readonly string[], ...by: PrincipalArg): Promise<(IntentCancelResult<Conclusion> & { result: 'cancelled' | 'already_settled'; conclusion: Conclusion })[]> {
    return this.exclusive(async () => { this.ownerOnly(by, 'cancelHostIntents', keys.join(' ')); return cancelHostIntentsInHost(keys, apply => this.write(apply)); });
  }
  /** Owner API (#882): settles as `failed` an open intent whose K4 terminal K8 refuses with `IntentOutcomeError`. */
  failStuckIntent(key: string, ...by: PrincipalArg): Promise<void> {
    return this.exclusive(() => {
      this.ownerOnly(by, 'failStuckIntent', key);
      return failStuckIntentInHost(key, this.ledger, this.core, this.intentFailures, this.auditedFailures, apply => this.write(apply), () => this.process());
    });
  }
  private deliverPort(ledgerState: LedgerState, state: CollaborationState, taskId: string): Pick<CommandPorts, 'deliver' | 'promote' | 'withholdStaged'> {
    return deliverPortForHost(ledgerState, this.options.channel, this.now, state, taskId);
  }
  private commitOwner(commandId: string, command: Command, extra?: (s: LedgerState, state: CollaborationState) => Partial<CommandPorts>): CommitResult {
    return commitOwnerCommand(this.ledger, this.now, this.coalesce, () => this.models(), commandId, command, extra);
  }
  private commitKeyless(command: KeylessCommand): CommitResult { return this.commitOwner(globalThis.crypto.randomUUID(), command); }
  private commitCallback(state: CollaborationState, rows: ApplicationRows, commandId: string, command: Command, ports: Omit<CommandPorts, 'now'>): CommitResult {
    return commitInRows(state, this.ledger.tenant, { scope: this.ledger.tenant, commandId, command }, rows, { now: this.now, ...ports });
  }
  /** Install as the server's `agentMessage.consume`. */
  async consumeMessage(input: AgentMessageInput): Promise<{ outcome: 'accepted' | 'refused'; reasonCode?: string }> {
    if (this.closed) throw new Error('Bot Host is closed');
    if (usesK8RowStore(this.ledger)) refuseK8Exported(this.ledger);
    else refuseExported(this.snapshot());
    const result = await this.core.consumeMessage(input);
    if (result.outcome === 'accepted') this.schedulePass();
    return result;
  }
  private schedulePass(): void {
    if (this.closed || this.passQueued) return;
    this.passQueued = true;
    queueMicrotask(() => { void this.exclusive(async () => { this.passQueued = false; await this.process(); }).catch(() => {}); });
  }
  private applyMessage(input: AgentMessageInput, tx: MessageTransaction): { outcome: 'accepted' | 'refused'; reasonCode?: string } {
    return applyHostMessage(input, tx, this.hostIntentMessageHandlers,
      (st, rows, id, cmd, ports) => this.commitCallback(st, rows, id, cmd, ports), (s, st, id) => this.deliverPort(s, st, id),
      this.ledger, this.options.channel !== undefined);
  }
  private admitsThreadSubmit(intent: Intent, ledger: LedgerState, tx?: HostRowTransaction): boolean { return admitsThreadSubmit(intent, ledger, this.ledger, tx); }
  private admitsDeviceSlot(intent: Intent, state: LedgerState, tx?: HostRowTransaction): boolean { return admitsDeviceSlot(intent, state, this.deviceConcurrency, this.ledger, tx); }
  private async deliverTurnCancels(): Promise<boolean> { return deliverPendingTurnCancels(this.ledger, this.core, this.pendingTurnCancels); }
  /** Host persona mode (#879): records an applied persona revision. */
  async personaReady(botId: string, revision: string): Promise<void> {
    await this.exclusive(async () => { this.commitKeyless({ kind: 'persona_ready', botId, revision }); await this.process(); });
  }
  /** Owner API. Advance the desired revision after a rejected persona delivery. */
  async retryPersona(botId: string): Promise<void> {
    await this.exclusive(async () => { this.commitKeyless({ kind: 'retry_persona', botId }); await this.process(); });
  }
  /** External team mode (#739 Q4c): apply the authority's team snapshot. */
  async applyTeam(snapshot: TeamSnapshot): Promise<void> {
    await this.exclusive(() => applyHostTeam(hostContexts.get(this)!.cmd, snapshot));
  }
  async setMainBot(botId: string, mainBot: boolean): Promise<void> {
    await this.exclusive(async () => { this.commitKeyless({ kind: 'set_main_bot', botId, mainBot }); await this.process(); });
  }
  /** The resolved autonomy of one Bot (#1229, ADR-057 D10). */
  autonomy(botId: string): Autonomy {
    if (usesK8RowStore(this.ledger)) return readK8Autonomy(this.ledger, botId);
    const bots = this.snapshot().team.bots, bot = Object.hasOwn(bots, botId) ? bots[botId] : undefined;
    if (!bot) throw new Error('Bot not found');
    return autonomyOf(bot);
  }
  /** The would-do rows of one Bot, or of every Bot, oldest first (#1229). */
  wouldDoRecords(botId?: string): WouldDo[] { return wouldDoRows(this.snapshot(), botId); }
  /** The destination of every recorded inbound human message (#1229 item 3), oldest first. */
  inboundDispositions(): InboundDisposition[] { return inboundDispositionsOf(this.snapshot()); }
  /** Owner API (#1229): switch one Bot between observe and auto. */
  setBotAutonomy(botId: string, autonomy: Autonomy, ...by: PrincipalArg): Promise<void> {
    return this.exclusive(async () => {
      this.ownerOnly(by, 'setBotAutonomy', botId);
      if (autonomy !== 'observe' && autonomy !== 'auto') throw new Error('Invalid autonomy');
      this.commitKeyless({ kind: 'set_autonomy', botId, autonomy });
      await this.process();
    });
  }
  /** A Host-controlled tool can ask in its authenticated, still-active thread Turn. */
  askFromTask(task: { taskId: string; turnId: string; botId: string; threadId: string }, reason: string): Promise<boolean> {
    return this.exclusive(async () => askFromTaskInHost(task, reason, this.now, apply => this.write(apply), (s, state, id) => this.deliverPort(s, state, id), () => this.schedulePass()));
  }
  async answer(id: string, answer: string, ...by: PrincipalArg): Promise<void> {
    await this.exclusive(() => { this.ownerOnly(by, 'answer', id); return answerHostQuestion(hostContexts.get(this)!.cmd, id, answer); });
  }
  /**
   * For IM, call it only from a verified button callback, never for a text command (R2).
   * Pass `{ always: true }` for single-commit `ApproveAlways` (Improvement #15: confirms card + writes Rule row atomically).
   */
  decide(id: string, decision: 'confirmed' | 'rejected', ...by: PrincipalArg): Promise<void>;
  decide(id: string, decision: 'confirmed' | 'rejected', options: { readonly always?: boolean }, ...by: PrincipalArg): Promise<void>;
  async decide(id: string, decision: 'confirmed' | 'rejected', ...args: unknown[]): Promise<void> {
    const first = args[0];
    const hasOpts = first !== undefined && typeof first === 'object' && first !== null && !('kind' in first);
    const opts = hasOpts ? (first as { readonly always?: boolean }) : undefined;
    const by = (hasOpts ? args.slice(1) : args) as PrincipalArg;
    await this.exclusive(() => {
      const principal = this.ownerOnly(by, 'decide', id);
      return decideHostCard(hostContexts.get(this)!.cmd, id, decision, {
        ...(opts?.always ? { always: true } : {}),
        owner: principal.id,
      });
    });
  }
  /** ADR-0084 + #3524: lists all active standing rules stored in the Bot row store. */
  standingRules(owner = this.owner.id): StoredStandingRule[] {
    if (usesK8RowStore(this.ledger)) return readK8StandingRules(this.ledger, owner);
    return activeStandingRules(this.snapshot(), owner);
  }
  /** ADR-0084 + #3524: adds or re-enables a standing rule directly in the Bot row store. */
  allowRule(
    input: { readonly scope: StandingRuleScope; readonly action: string; readonly actionDigest?: string; readonly target?: StandingRuleTarget },
    ...by: PrincipalArg
  ): Promise<StoredStandingRule> {
    return this.exclusive(async () => {
      const principal = this.ownerOnly(by, 'allowRule', input.action);
      const contract = input.actionDigest === undefined || input.target === undefined
        ? this.resolveCardContract(input.scope.scope === 'bot' ? input.scope.botId : undefined, input.action)
        : undefined;
      const actionDigest = input.actionDigest === undefined ? contract?.actionDigest : input.actionDigest;
      const target = input.target === undefined ? contract?.target : input.target;
      const result = this.commitKeyless({
        kind: 'allow_rule',
        owner: principal.id,
        scope: input.scope,
        action: input.action,
        ...(actionDigest === undefined ? {} : { actionDigest }),
        ...(target === undefined ? {} : { target }),
      });
      await this.process();
      return valueOf<StoredStandingRule>(result);
    });
  }
  /** ADR-0084 + #3524: revokes a standing rule by id in the Bot row store. */
  revokeRule(ruleId: string, ...by: PrincipalArg): Promise<boolean> {
    return this.exclusive(async () => {
      this.ownerOnly(by, 'revokeRule', ruleId);
      const result = this.commitKeyless({ kind: 'revoke_rule', ruleId });
      await this.process();
      return valueOf<boolean>(result);
    });
  }
  /** Owner view of the Bot routines of `botId`, or of every Bot, in K4 row order. */
  routines(botId?: string): RoutineSummary[] { return listHostRoutines(this.ledger, botId); }
  /** Owner view: when the next dream occurrence of `botId` is due (epoch ms). */
  nextDream(botId: string): number | undefined { return nextDreamAt(this.ledger.routines(), botId); }
  /** Owner API: pauses, resumes or completes a routine of `botId`. */
  async setRoutineLifecycle(botId: string, id: string, value: Routine['lifecycle'], ...by: PrincipalArg): Promise<void> {
    await this.exclusive(() => { this.ownerOnly(by, 'setRoutineLifecycle', id); return setHostRoutineLifecycle(hostContexts.get(this)!.cmd, () => this.routineRows(), botId, id, value); });
  }
  /** Owner API (§55c): completes any open Bot routine with this Host's Main Bot authority. */
  async endRoutine(id: string): Promise<void> {
    await this.exclusive(() => endHostRoutine(hostContexts.get(this)!.cmd, id));
  }
  /** Owner API: stages the next version of a routine of `botId`, with a new schedule or prompt. */
  async updateRoutine(botId: string, action: UpdateRoutineAction, ...by: PrincipalArg): Promise<void> {
    await this.exclusive(() => { this.ownerOnly(by, 'updateRoutine', action.routineId); return updateHostRoutine(hostContexts.get(this)!.cmd, () => this.routineRows(), botId, action); });
  }
  private routineRows(): Routine[] { return this.ledger.routines(); }
  /** K4 records routine wakes. The `bot-routine` hook writes the routine Turn in the same commit. */
  readonly consume = (wake: DueWake, signal: AbortSignal): Promise<void> => this.exclusive(async () => {
    signal.throwIfAborted();
    this.write((s, rows) => { this.sync(s, rows); });
    try { await this.core.consume(wake, signal); } finally { await this.process(); }
  });
  drain(): Promise<void> { return this.exclusive(() => this.process()); }
  /** Owner API. Cancels a Turn or an input batch. */
  cancelTurn(id: string, ...by: PrincipalArg): Promise<TurnCancelResult & { wakePending?: true; drainError?: unknown }> {
    return this.exclusive(async () => { this.ownerOnly(by, 'cancelTurn', id); return this.cancelOneTurn(id); });
  }
  private async cancelOneTurn(id: string): Promise<TurnCancelResult & { wakePending?: true; drainError?: unknown }> {
    return cancelOneTurnInHost(id, this.ledger, this.core, cmd => this.commitKeyless(cmd), () => this.process());
  }
  /** The L owner record of a device (#957, §4.1). A device with no record is L at revision 0. */
  topology(deviceId: string): DeviceTopology {
    if (usesK8RowStore(this.ledger)) return readK8Topology(this.ledger, deviceId);
    return deviceTopology(this.snapshot(), deviceId);
  }
  /** Step 1 of a switch away from L (#957, §4.1): durably freezes new work on the device. */
  freezeForSwitch(deviceId: string, expectedRevision: number): Promise<DeviceTopology> {
    return this.exclusive(async () => freezeDeviceForSwitch(hostContexts.get(this)!.sw, deviceId, expectedRevision));
  }
  /** Step 2: the device's open work, optionally cancelling open intents, Turns and batches. */
  drainForSwitch(deviceId: string, { cancel = false }: { cancel?: boolean } = {}): Promise<SwitchWork> {
    return this.exclusive(() => drainDeviceForSwitch(hostContexts.get(this)!.sw, deviceId, cancel));
  }
  /** Step 3 (#975): seals the domain's whole state into a switch export. */
  exportForSwitch(devices: { deviceId: string; expectedRevision: number }[], exportedAt = this.now()): Promise<SwitchExport> {
    return this.exclusive(async () => exportDomainForSwitch(hostContexts.get(this)!.sw, devices, exportedAt));
  }
  /** Step 5: L records that H owns the whole domain. */
  commitSwitch(deviceId: string, expectedRevision: number, receipt: string): Promise<DeviceTopology> {
    return this.exclusive(async () => commitDomainSwitch(hostContexts.get(this)!.sw, deviceId, expectedRevision, receipt));
  }
  /** A failed export or check: clears the freeze on the frozen revision, so L owns the device again. */
  abortSwitch(deviceId: string, expectedRevision: number): Promise<DeviceTopology & { wakePending?: true; drainError?: unknown }> {
    return this.exclusive(() => abortDomainSwitch(hostContexts.get(this)!.sw, deviceId, expectedRevision));
  }
  /** Explicit retention (#798). Moves every row of each acknowledged settled root out of the state. */
  retain(input: RetentionInput): Promise<RetentionResult> {
    return this.exclusive(async () => retainInLedger(this.ledger, input, { contextTurnLimit: this.contextTurnLimit, handoff: this.handoff }));
  }
  /** Retains every live root outside the ContextPack window whose Turns are settled and projection-flushed. */
  retainSettled(options: { now?: number; retentionMs?: number } = {}): Promise<RetentionResult> {
    return this.exclusive(async () => {
      const ledger = this.ledger.snapshot();
      const state = stateOf(ledger.application);
      refuseExported(state);
      const now = time(options.now ?? this.now());
      const retentionMs = time(options.retentionMs ?? MIN_TOMBSTONE_RETENTION_MS);
      if (retentionMs < MIN_TOMBSTONE_RETENTION_MS) throw new Error('Retention must be at least seven days');
      const limits = { contextTurnLimit: this.contextTurnLimit, handoff: this.handoff };
      const acknowledgedRoots = retainableRoots(ledger, limits, now);
      if (!acknowledgedRoots.length) {
        const bytes = utf8ByteLength(JSON.stringify(state));
        return {
          archivedRoots: 0, alreadyArchivedRoots: 0, archivedRows: 0, archivedCommands: 0,
          expiredCommands: 0, beforeBytes: bytes, afterBytes: bytes,
        };
      }
      return retainInLedger(this.ledger, { acknowledgedRoots, now, retentionMs }, limits);
    });
  }
  /**
   * Compacts all settled, reported, projection-flushed K4 intents (atomically per Turn) and hook-only occurrences, then
   * moves the outcome schema of each such Turn to the `schemas` application rows. A compact veto throws before any move.
   */
  compact(options: { now?: number; tombstoneRetentionMs?: number } = {}): Promise<CompactionResult> {
    return this.exclusive(async () => {
      const ledger = this.ledger.snapshot();
      refuseExported(stateOf(ledger.application));
      const now = time(options.now ?? this.now());
      const tombstoneRetentionMs = time(options.tombstoneRetentionMs ?? MIN_TOMBSTONE_RETENTION_MS);
      if (tombstoneRetentionMs < MIN_TOMBSTONE_RETENTION_MS) throw new Error('Tombstone retention must be at least seven days');
      const targets = settledCompactionTargets(ledger);
      const hasTargets = targets.acknowledgedIntentKeys.length > 0 || targets.acknowledgedOccurrenceKeys.length > 0;
      const hasSchemas = settledSchemaTurnIds(ledger, new Set(targets.acknowledgedIntentKeys)).length > 0;
      const result = hasTargets ? this.ledger.compact({ ...targets, now, tombstoneRetentionMs }) : unchangedCompaction(ledger);
      if (hasSchemas) result.afterBytes = this.write((s, rows) => archiveSettledSchemas(s, rows));
      return result;
    });
  }
  recover(): Promise<void> { return this.exclusive(() => recoverHost(hostContexts.get(this)!.cmd)); }
  private schedulerFacts(s: LedgerState, thread: Thread): ThreadRuntimeFacts { return schedulerFactsForThread(hostContexts.get(this)!.sync, s, thread); }
  private mayFreeze(s: LedgerState, state: CollaborationState, turn: Turn): boolean { return mayFreezeTurn(hostContexts.get(this)!.sync, s, state, turn); }
  private observeThreadTerminal(s: LedgerState, state: CollaborationState, turn: Turn, now: number): void { observeThreadTerminalInHost(hostContexts.get(this)!.sync, s, state, turn, now); }
  private async refreshApprovals(): Promise<void> { await refreshToolApprovals(hostContexts.get(this)!.flush); }
  private async refreshQuota(): Promise<void> { await refreshAccountQuota(hostContexts.get(this)!.flush); }
  private pinThreadSessions(ledger?: LedgerState): void { pinBotThreadSessions(hostContexts.get(this)!.sync, ledger); }
  private sync(s: LedgerState, rows: ApplicationRows, injected?: InjectedHistory): boolean { return syncCollaborationLedger(hostContexts.get(this)!.sync, s, rows, injected); }
  private flushCards(): void { flushHostCards(hostContexts.get(this)!.flush); }
  private reapRuns(): void {
    if (usesK8RowStore(this.ledger)) reapK8CardRuns(this.ledger, this.runs);
    else reapCardRuns(this.runs, () => this.snapshot());
  }
  private startCard(card: CardStart): void { startHostCard(hostContexts.get(this)!.flush, card); }
  /** Connector API (ADR-058 D4): commits a running card's result or error. */
  settleCard(cardId: string, outcome: CardSettle): Promise<CardSettleResult> {
    return this.exclusive(() => settleHostCard(hostContexts.get(this)!.flush, cardId, outcome));
  }
  /** Owner API (ADR-058 D4): cancels a running or confirmed card. */
  async cancelCard(cardId: string, ...by: PrincipalArg): Promise<void> {
    await this.exclusive(async () => { this.ownerOnly(by, 'cancelCard', cardId); this.commitKeyless({ kind: 'cancel_card', cardId }); this.reapRuns(); await this.process(); });
  }
  private async flushDeliveries(): Promise<void> { await flushHostDeliveries(hostContexts.get(this)!.flush); }
  private async syncWithHistory(ledger?: LedgerState): Promise<boolean> {
    const injected = await this.readHistory(ledger);
    const fast = syncCollaborationFromRows(
      hostContexts.get(this)!.sync,
      (s, rows, inj) => this.sync(s, rows, inj),
      injected,
    );
    if (fast.handled) return fast.value;
    return this.write((s, rows) => this.sync(s, rows, injected));
  }
  private async readHistory(ledger?: LedgerState): Promise<InjectedHistory | undefined> { return readExternalHistory(hostContexts.get(this)!.sync, ledger); }
  private async process(): Promise<void> {
    let lastLedger: LedgerState | undefined;
    try {
      lastLedger = await this.pass();
    } finally {
      this.armTimer(lastLedger);
    }
  }
  private async pass(): Promise<LedgerState | undefined> { return runHostPass(hostContexts.get(this)!.flush); }
  private armTimer(ledger?: LedgerState): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    if (ledger === undefined && usesK8RowStore(this.ledger)) {
      if (isK8Exported(this.ledger)) return;
      const delay = computeNextTimerDelayMsFromRows(hostContexts.get(this)!.sync);
      if (delay !== undefined) {
        this.timer = setTimeout(() => { void this.drain().catch(() => {}); }, delay);
        this.timer.unref?.();
      }
      return;
    }
    const current = ledger ?? this.ledger.snapshot();
    if (!stateOf(current.application).switchExport) {
      const delay = computeNextTimerDelayMs(hostContexts.get(this)!.sync, current);
      if (delay !== undefined) {
        this.timer = setTimeout(() => { void this.drain().catch(() => {}); }, delay);
        this.timer.unref?.();
      }
    }
  }
  /** A running card stays running in the ledger; the next Host ends it as `restart`. Its start signal aborts here. */
  async close(): Promise<void> {
    this.closed = true; clearTimeout(this.timer); await this.chain; clearTimeout(this.timer);
    for (const controller of this.runs.values()) controller.abort(new Error('Bot Host is closed'));
    this.runs.clear();
    await this.core.close();
  }
}
