// The `./host-kit` entry: the L modules a Host adapter composes (model, channel, delivery, routines, team,
// migration, retention, dreaming, adapter steps). It does not load the L Host or @byok-sdk/client, so a Worker
// can bundle it.
import { botTurnInstruction as buildBotTurnInstruction, type BotHistoryState, type ContextTurn, type CoordinatorContext, type InstructionLimits } from './rules/context.js';
import { outcomeSchema, promptActions, type CheckedOffer, type ContextRoutine, type ContextState, type ProviderSummary } from './rules/schema.js';
import type { Json, Turn } from './rules/turn.js';
import type { ThreadOverviewMeta } from './rules/threads.js';
import type { CrossBotResourcePolicy } from './rules/context-scope.js';

/** Inputs used by sync to freeze a Bot Turn's instruction. */
export interface BotTurnInstructionOptions<R extends ContextRoutine = ContextRoutine> {
  state: ContextState & BotHistoryState; turn: Turn; limits: InstructionLimits; models: readonly string[];
  providers?: readonly string[]; providerSummaries?: readonly ProviderSummary[]; threadOverviewMeta?: Readonly<Record<string, ThreadOverviewMeta>>;
  routines?: readonly R[]; injected?: readonly ContextTurn[]; offer?: CheckedOffer;
  crossBotResourcePolicy?: CrossBotResourcePolicy;
  /** The `instruction` of the Bot's execution template, which sync puts after the role prompt (`withHostInstruction`). */
  hostInstruction?: string;
  /** Optional plugin-neutral extra top-level JSON sections merged into this Turn's `ContextPack`. */
  extraContext?: Readonly<Record<string, Json>>;
}
/** Compute the instruction sync freezes, with the same history, routines and offer. */
export function botTurnInstruction<R extends ContextRoutine>(options: BotTurnInstructionOptions<R>): { instruction: string } {
  const routines = options.routines ?? [];
  const historyTurnIds = options.injected ? new Set(options.injected.map(row => row.id)) : undefined;
  const schema = outcomeSchema(options.turn.botId, options.state, options.turn, options.models, routines, options.offer, undefined,
    historyTurnIds, options.providers ?? [], options.threadOverviewMeta);
  const coordinator: CoordinatorContext | undefined = options.providerSummaries || options.threadOverviewMeta
    ? { ...(options.providerSummaries ? { providers: options.providerSummaries } : {}),
      ...(options.threadOverviewMeta ? { threadMeta: options.threadOverviewMeta } : {}) } : undefined;
  const { instruction } = buildBotTurnInstruction(options.state, options.turn, options.limits, routines, options.injected,
    promptActions(schema, options.offer), undefined, options.crossBotResourcePolicy, coordinator,
    undefined, options.hostInstruction, options.extraContext);
  return { instruction };
}
export type { InstructionLimits } from './rules/context.js';
export { HostIntentError } from './rules/cancel.js';
export { forwardTurnId, ThreadError, turnReactionRefs } from './rules/threads.js';
export { IntentOutcomeError } from './adapter-steps.js';
export { RetentionRefused, retainRoots } from './retention.js';
export type { RetentionFacts, RetentionInput, RetentionRefusedCode, RetentionLimits, RetentionResult, RetentionStore } from './retention.js';
export { refuseRetired, retiredIdentity, RetiredIdentityError, type AdmittedIds, type RetiredNamespace } from './rules/commands.js';
export type { TurnCancelResult } from './rules/cancel.js';
export type { MessageDisposition } from './rules/message.js';
export { contextTurns, historyRowFromTurn, type ContextTurn } from './rules/context.js';
export { classifyInbound, inboundKey } from './channel.js';
export type { ChannelOptions, ChannelPort, Conversation, Delivery, DeliveryState, InboundClass, InboundMessage, Principal, PushRoute, ReplyRoute, ThreadNeedsYouNotice } from './channel.js';
export { DEFAULT_INSTRUCTION_MAX_BYTES, minimumInstructionBytes } from './rules/context.js';
export { COORDINATOR_SYSTEM_PROMPT, EXECUTOR_SYSTEM_PROMPT, SYSTEM_PROMPT, SYSTEM_PROMPT_MAX, applyDraftChoices, confirmableSpecOf, contextPack, outcomeOffer, outcomeSchema,
  runDeadlineOf, turnRole, DEFAULT_CONTEXT_MAX_BYTES, DEFAULT_CONTEXT_TURN_LIMIT, DEFAULT_HANDOFF_BUDGETS, DRAFT_CHOICE_MAX_LENGTH,
  DRAFT_CHOICE_VALUES_MAX } from './schema.js';
export type { CheckedOffer, ConfirmableSpec, CoordinatorContext, DraftChoices, MainAction, OutcomeOffer, PromptRole, ProviderSummary, TurnAction, TurnRole } from './schema.js';
export type {
  Card,
  CardConfirmer,
  CollaborationState,
  InputBatch,
  MessageRef,
  Outcome,
  PendingCard,
  SealReason,
  StandingRulesState,
  StoredStandingRule,
  Thread,
  ThreadOrigin,
  Turn,
  TurnSource,
  UserInput,
} from './model.js';
export { activeStandingRules, allowStoredStandingRule, confirmableActionDigest, defaultActionDigest, matchStoredStandingRule, NO_ACCOUNT_TARGET, PROPOSE_RULE_ACTION, revokeStoredStandingRule, sameStandingRuleTarget, standingRuleKey, type MatchStandingRule, type ProposeRuleDraft, type StandingRuleScope, type StandingRuleTarget } from './rules/standing-rules.js';
export { renderThreadReportSummary } from './rules/mailbox.js';
export { botCollaborationRowCodec, k8RowPlaces, k8RowWake } from './row-codec.js';
export * from './row-store/index.js';
export { threadFacts } from './thread-status.js';
export { BOT_DREAM, BOT_ROUTINE, botRoutines } from './routines.js';
export { DEFAULT_DREAM_MAX_DURATION_MS, DREAM_WAIT_MS, type DreamBot, type DreamingOptions, type DreamRecord, type DreamSkip, type DreamState, type OpenDream } from './dream.js';
export {
  type CardConnector,
  type CardStart,
  CommitConflict,
  type Find,
  commitInLedger,
  retainInLedger,
  revisionOf,
  supersedeWaitingRoutine,
} from './commit.js';
export type { Command, CommandPorts, CommitRequest, CommitResult, Disposition, OutboxIntent } from './commit.js';
export type { BotRoutine, BotRoutineInput, RoutineSummary } from './routines.js';
export type { BotProfile, TeamState } from './team-model.js';
export { TEAM_NOTE_LIMIT } from './team.js';
export { DEFAULT_AUTONOMY, autonomyOf, wouldDoRows, type Autonomy, type WouldDo, type WouldDoAction } from './rules/autonomy.js';
export { inboundDisposition, inboundDispositions, type InboundDisposition, type InboundRow, type InboundState } from './rules/inbound.js';
export { DEVICE_CONCURRENCY, SLOTS_FOR_MAIN, WORKERS_PER_BOT } from './rules/priority.js';
export { DeviceModeError, type DeviceTopology, type SwitchWork } from './topology.js';
export { SWITCH_EXPORT_VERSION, SWITCH_SECTIONS, SwitchExportError, sealSwitchExport, switchAttempts, verifySwitchExport, type ArchivedRecord, type ExecutionRecord, type IntentRecord, type MessageReceipt,
  type OccurrenceRecord, type OutboxRecord, type RoutineRecord, type SwitchContent, type SwitchDevice, type SwitchExport, type SwitchExportRefusal,
  type SwitchManifest, type SwitchSection, type TombstoneRecord } from './migration.js';
export { DeviceSwitchingError, SwitchExportedError, SwitchImportedError, type SwitchReceipt } from './migration.js';
export { botOutcomePorts, outcomeFailure, routeTerminal, runHostIntentHandler, syncHead, syncTail } from './adapter-steps.js';
export { isOwner, verified } from './channel.js';
export { admitUserInput } from './coalesce.js';
export { acceptDeliveryEcho, readbackDelivery, recoverDelivery, settleDelivery, startDelivery, supersededDeliveryIds, unknownDelivery } from './delivery.js';
export { cleanReplyTokens, deliveryRoute, echoCandidates, enablePush, promoteStaged, queueDelivery, queueNeedsYouNotice, refuseRoute, rememberInbound, resendUnknown,
  revokePush, withholdTaskStaged, type IntentConclusions } from './delivery-routing.js';
export { checkDreamInstruction, dreamHolds, dreamIntentIds, dreamPolicy, dreamYield, reconcileDreamRoutines, recordDream, syncDreams, type DreamSync } from './dream.js';
export { exportMarkOf, type SwitchExportMark, type SwitchHeader } from './migration.js';
export { stateOf } from './model.js';
export { concludeRoutineTurn, createDefinition, endable, owned, resealDefinition, ROUTINE_LATE_AFTER_MS, ROUTINE_WAIT_MS, routineCalendar,
  routineOccurrence, routineTurn, sealedDefinition, sealedTemplate, SealedRoutineVersionError, updateDefinition,
  type SealedRoutineAction } from './routines.js';
export { sealLedger } from './switch.js';
export { applyHomeTerminal, applyManagement, applyModels, checkHomeReadback, failHomeFlush, homeEnqueued, homeHead, homeRequests, planHomeRetry,
  updateBot, writeSnapshotBot, type BotProfileUpdate, type HomeReadback } from './team.js';

export { clearFreshReaderSession, executionStartedAt, failureOfTerminal, memoryWarningOfTerminal, retryDeclinedResume, retryOnAnotherAccount,
  usageOfExecution } from './rules/terminal-facts.js';
export { turnForIntent, turnIntentKey } from './rules/turn.js';
export { assignThreadProviders, availableProviderModels, availableProviders, boundThreadProvider, resolveTurnExecution, runtimeIdOf,
  selectThreadProviders, threadChoices, type BotProviderRuntimeAccess, type ThreadProviderSelection } from './providers.js';
export { threadHead } from './thread-scheduling.js';
