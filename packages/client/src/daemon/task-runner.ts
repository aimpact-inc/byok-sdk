import type {
  ActivityIngress,
  AgentMessageDispositionPayload,
  AgentMessageEgressRequirement,
  ClaimedExecutor,
  Envelope,
  ExecutionTarget,
  InputImageBlobRef,
  SealedDeclineCode,
  SteerRefusalReason,
  TaskFailure,
  TerminalAgentHomeMemoryChange,
  TerminalAgentHomeProjection,
  TerminalInferenceUsage,
  TerminalPreparedObservation,
  TerminalProjectionSelection,
  TerminalResidentMemoryOverLimit,
} from '@byok-sdk/protocol';
import type { AgentRef } from '../agent-home.js';
import type { AgentHomeAccessMode } from '../agent-home-readers.js';
import type { McpLoopbackGateway } from '../mcp/loopback-gateway.js';
import type { McpServerConfig, RuntimeAdapterDescriptor, RuntimeTaskInput } from '../types.js';
import type { AgentMemoryAuditWarning, AgentMemoryTaskContext } from './agent-memory.js';
import type { AgentMemoryFilesystem } from './agent-memory-filesystem.js';
import type { AgentMessageOutbox, AgentMessageOutboxRecord } from './agent-message-outbox.js';
import type { AgentResultStore } from './agent-result-store.js';
import type { AgentTerminalCause } from './agent-session-handoff-store.js';
import type { ApprovalDecision, ApprovalKind, ApprovalOrigin } from './approvals.js';
import type {
  AgentResultDescribeParams,
  AgentResultDescribeResult,
  AgentResultSubmitParams,
  AgentResultSubmitResult,
  TaskQueueWatermark,
} from './control-protocol.js';
import { DEFAULT_MAX_INLINE_EVENT_BYTES } from './event-spill.js';
import type { ResultReplyFailure } from './result-reply-failure.js';
import type { ExecutionScratch } from './retention/scratch.js';
import { StartupOwnership } from './startup-ownership.js';
import type { DaemonTaskMcpObservations } from './task-mcp-observations.js';
import {
  activeMemoryContext,
  agentMemoryMcpAdmitted,
  bindAgentMemoryFilesystem,
  closeAgentMemoryFilesystem,
  quiesceAgentMemory,
  recallAgentMemory,
  revokeAgentMemoryContext,
  runMemoryOperation,
  saveAgentMemory,
} from './task-runner/agent-memory.js';
import {
  activateAgentMessage,
  agentMessageOutbox,
  agentResultStore,
  cancelRecoveredAgentMessage,
  canPublishAgentMessage,
  describeAgentResult,
  handleAgentMessageDisposition,
  hasPendingRecoveredAgentMessage,
  publishAgentMessage,
  recoverAgentMessageOutboxes,
  recoveredAgentMessageState,
  retryRecoveredAgentMessages,
  revokeAgentMessageContext,
  revokeAgentResultContext,
  sendAgentMessageRecord,
  submitAgentResult,
} from './task-runner/agent-message.js';
import {
  handleApprove,
  handleReject,
  requestApproval,
  resolveApprovalLocally,
  sendApprovalResolved,
} from './task-runner/approvals.js';
import {
  DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME,
  DEFAULT_MAX_CONCURRENT_TASKS,
  DEFAULT_MAX_TASK_OUTPUT_BYTES,
} from './task-runner/constants.js';
import type { AcceptedOfferPayload, HostToolsetContextLookup, TaskRunnerDeps } from './task-runner/deps.js';
import { handleEnvelope } from './task-runner/envelope.js';
import { publishSuccessfulCompletion, pump, reportArtifactError, sendArtifact } from './task-runner/event-pump.js';
import {
  fail,
  failClaimedAgent,
  finish,
  finishOnce,
  homeFinalizations,
  publishExecutionRecord,
  releasePreparationPin,
  retryTerminalFinalization,
  settleSemanticTerminal,
  waitForHomeProjectionFinalizations,
  type TerminalPlan,
} from './task-runner/finish.js';
import { hostFor } from './task-runner/host.js';
import {
  armMaxDurationTimer,
  awaitActiveSessionClose,
  closeActiveSession,
  failActiveTaskForResourceLimit,
  handleCancel,
  handleSteer,
  interruptBounded,
  refuseSteer,
  shutdownActiveTasks,
  shutdownTask,
  stopAcceptingOffers,
  teardownActiveTask,
} from './task-runner/lifecycle.js';
import {
  closeTaskMcpGateway,
  deleteHostToolsetContexts,
  hostToolsetContext,
  resolveMcpServers,
  revokeAllHostToolsetContexts,
  revokeHostToolsetContexts,
  withAgentMemoryMcp,
  withAgentMessageMcp,
  withAgentResultMcp,
  withHostToolsetContext,
  type ResolvedMcpServers,
} from './task-runner/mcp-contexts.js';
import type { OfferAdmissionTiming } from './task-runner/offer-admission-timing.js';
import {
  admitOfferLimits,
  declineOfferMissingCapabilities,
  declineSealedOffer,
  handleSealedOffer,
  reserveOfferHome,
} from './task-runner/offer-admission.js';
import { pickAdapter, prepareOfferRuntime } from './task-runner/offer-runtime.js';
import { handleOffer } from './task-runner/offer.js';
import type {
  ActiveTask,
  AgentResultContext,
  ClaimedAgentFailureContext,
  HostToolsetContextEntry,
  OfferPhaseContext,
  OfferRuntimeInput,
  PendingMessageTask,
  PickResult,
  RuntimeRequirements,
} from './task-runner/support.js';
import {
  agentTerminalPayload,
  measureReaderMemoryChange,
  persistAgentTerminalEvidence,
  preparedObservationPayload,
  reportAgentTerminalEvidenceFailure,
  resolveStagedResult,
  retryAgentTerminalEvidence,
  terminalInferenceUsagePayload,
} from './task-runner/terminal-evidence.js';

/**
 * Per-connection task orchestration facade: offer -> (decline | prepare -> seal ->
 * claim -> prepared operation -> started) -> seq-ordered progress batches ->
 * complete/fail/cancelled, plus approve/reject/cancel/steer handling.
 *
 * Member implementations live by concern in `./task-runner/*.ts`; this class
 * owns the per-runner registries and delegates each operation so test spies and
 * internal `this['...']` member calls observe every boundary.
 */
export class TaskRunner {
  private readonly tasks = new Map<string, ActiveTask>();
  private readonly pendingMessageTasks = new Map<string, PendingMessageTask>();
  private readonly messageOutboxesByHome = new Map<string, Promise<AgentMessageOutbox>>();
  private readonly messageContextByToken = new Map<string, string>();
  private readonly messageContextByTask = new Map<string, string>();
  /** Per-task `submit_result` authority, minted at injection and revoked at `turn_end` or teardown. */
  private readonly resultContextByToken = new Map<string, AgentResultContext>();
  private readonly resultContextByTask = new Map<string, AgentResultContext>();
  private readonly resultStoresByHome = new Map<string, Promise<AgentResultStore>>();
  private readonly memoryContextByToken = new Map<string, { readonly taskId: string; readonly agentRef: AgentRef; readonly mode: 'read' | 'read-write' }>();
  private readonly memoryContextByTask = new Map<string, string>();
  private readonly memoryInFlightByTask = new Map<string, Set<Promise<unknown>>>();
  // Memory calls that arrived during their task's start window; see task-runner/agent-memory.ts.
  private readonly memoryStartWaits = new Map<string, { readonly started: Promise<void>; readonly settle: () => void }>();
  private readonly memoryClosingTasks = new Set<string>();
  private readonly memoryFilesystemByTask = new Map<string, Promise<AgentMemoryFilesystem>>();
  // Host toolset nonce registry (contract §8.1): entries stay revoked until task cleanup so refusals distinguish context_revoked from context_token_invalid.
  private readonly hostToolsetContextByToken = new Map<string, HostToolsetContextEntry>();
  private readonly hostToolsetContextTokensByTask = new Map<string, Set<string>>();
  private readonly mcpGatewaysByTask = new Map<string, McpLoopbackGateway>();
  private readonly recoveredMessageOutboxes = new Map<string, AgentMessageOutbox>();
  private readonly cancelledRecoveredMessages = new Set<string>();
  private readonly recoveredMessageRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Retries resend one envelope id per record (#693); the cloud replays the disposition per arrival. */
  private readonly agentMessageEnvelopes = new WeakMap<AgentMessageOutboxRecord, Envelope>();
  /** `taskId` -> pinned preparation record id; released only at the Execution's terminal. */
  private readonly preparationPinsByTask = new Map<string, string>();
  /** Task IDs inside handleOffer, used to drop a second delivery of the same offer. */
  private readonly inFlightOffers = new Set<string>();
  /** Sealed offers being opened, so a redelivery during the open is not opened twice. */
  private readonly sealedOpening = new Set<string>();
  /** The adapter id each task claimed during its offer, so a terminal sent before the task is active echoes `executor`. */
  private readonly claimedExecutorIds = new Map<string, string>();
  private readonly homeReservations = new Map<string, number>();
  /** Offers admitted past the device-wide task cap that are not yet active; cleared when `handleOffer` returns. */
  private readonly deviceTaskReservations = new Set<string>();
  private readonly startupOwnership: StartupOwnership;
  /** Blob I/O before an offer becomes an active task still belongs to that offer's cancellation authority. */
  private readonly inFlightBlobAborts = new Map<string, AbortController>();
  private readonly finalizationAttempts = new Map<string, Promise<boolean>>();

  private get stoppingOffers(): boolean {
    // SH1 owns the gate; this is a derived read, not a second write.
    return !hostFor(this).runnerSnapshot().acceptingOffers;
  }

  constructor(private readonly deps: TaskRunnerDeps) {
    // Startup and admission can revoke contexts before a terminal plan exists.
    hostFor(this).registerHandler('revoke.host_contexts', (_envelope, context) => {
      if (context.taskId !== undefined) this.revokeHostToolsetContexts(context.taskId);
    });
    this.startupOwnership = new StartupOwnership({
      isOfferInFlight: taskId => this.inFlightOffers.has(taskId),
      allowRetry: () => !this.stoppingOffers,
      awaitTerminalCommit: taskId => this.deps.awaitTerminalCommit?.(taskId),
      onRegistered: taskId => this.deps.runtimeOwnership?.runtimeHeld(taskId),
      onDisposed: taskId => {
        this.deps.runtimeOwnership?.runtimeDisposed(taskId);
        this.pendingMessageTasks.delete(taskId);
        this.revokeAgentMessageContext(taskId);
        this.revokeAgentResultContext(taskId);
        this.revokeAgentMemoryContext(taskId);
        this.deleteHostToolsetContexts(taskId);
        // SH5 records the successful startup disposal; failed disposal retains startup ownership.
        void hostFor(this).dispatchOrReject({ type: 'startup.disposed', taskId, atMs: Date.now(), ok: true });
      },
      onDisposalFailure: (taskId, runtimeId, failure) => this.deps.onRuntimeDisposalFailure?.({
        taskId, runtimeId, stage: failure.stage, reason: failure.message,
      }),
    });
  }

  get activeTaskCount(): number {
    return this.tasks.size + this.startupOwnership.count;
  }

  private get maxTaskOutputBytes(): number {
    return this.deps.maxTaskOutputBytes ?? DEFAULT_MAX_TASK_OUTPUT_BYTES;
  }

  private get ingressBudget(): Readonly<ActivityIngress> {
    return this.deps.getIngressBudget();
  }

  private get maxInlineEventBytes(): number {
    return Math.min(this.deps.maxInlineEventBytes ?? DEFAULT_MAX_INLINE_EVENT_BYTES, this.ingressBudget.activityMaxBytes - 2);
  }

  private get maxConcurrentReaderAttemptsPerAgentHome(): number {
    return this.deps.maxConcurrentReaderAttemptsPerAgentHome
      ?? DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME;
  }

  private get maxConcurrentTasks(): number {
    return this.deps.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS;
  }

  getQueueWatermarks(): TaskQueueWatermark[] {
    const host = hostFor(this);
    return [...this.tasks.values()].map((active) => {
      const approval = host.current(active.taskId)?.approval;
      return {
        taskId: active.taskId,
        progressBatcherPending: active.batcher.pendingCount,
        pendingApprovals: (approval?.pending !== undefined ? 1 : 0) + (approval?.queue.length ?? 0),
      };
    });
  }

  publishAgentMessage(input: {
    readonly contextToken: string;
    readonly body: string;
  }): Promise<{ messageId: string; state: 'staged' | 'pending' }> {
    return publishAgentMessage.call(this, input);
  }

  describeAgentResult(input: AgentResultDescribeParams): AgentResultDescribeResult {
    return describeAgentResult.call(this, input);
  }

  submitAgentResult(input: AgentResultSubmitParams): Promise<AgentResultSubmitResult> {
    return submitAgentResult.call(this, input);
  }

  recallAgentMemory(input: { readonly contextToken: string; readonly path: string; readonly ifRevision?: string }): Promise<{ path: string; revision: string; content: string; auditWarning?: AgentMemoryAuditWarning }> {
    return recallAgentMemory.call(this, input);
  }

  saveAgentMemory(input: { readonly contextToken: string; readonly op: 'replace' | 'delete'; readonly path: string; readonly expectedRevision: string; readonly content?: string }): Promise<{ path: string; revision?: string; deleted: boolean }> {
    return saveAgentMemory.call(this, input);
  }

  recoverAgentMessageOutboxes(agentsRoot: string, resultFailureTasks?: ReadonlyMap<string, { agentRef: AgentRef; contract: string }>, isCancelled?: (taskId: string) => Promise<boolean>): Promise<void> {
    return recoverAgentMessageOutboxes.call(this, agentsRoot, resultFailureTasks, isCancelled);
  }

  private agentMessageOutbox(homeDir: string): Promise<AgentMessageOutbox> {
    return agentMessageOutbox.call(this, homeDir);
  }

  hasPendingRecoveredAgentMessage(taskId: string): boolean {
    return hasPendingRecoveredAgentMessage.call(this, taskId);
  }

  cancelRecoveredAgentMessage(taskId: string, persist: () => Promise<void>): Promise<void> {
    return cancelRecoveredAgentMessage.call(this, taskId, persist);
  }

  recoveredAgentMessageState(taskId: string): 'pending' | 'held' | 'refused' | 'missing' {
    return recoveredAgentMessageState.call(this, taskId);
  }

  retryRecoveredAgentMessages(): void {
    return retryRecoveredAgentMessages.call(this);
  }

  private canPublishAgentMessage(active: ActiveTask): boolean {
    return canPublishAgentMessage.call(this, active);
  }

  private activateAgentMessage(
    outbox: AgentMessageOutbox, taskId: string, sessionRef: string, isCurrent: () => boolean,
    wasSendAttempted?: () => boolean,
  ): Promise<AgentMessageOutboxRecord | undefined> {
    return activateAgentMessage.call(this, outbox, taskId, sessionRef, isCurrent, wasSendAttempted);
  }

  private sendAgentMessageRecord(outbox: AgentMessageOutbox, record: AgentMessageOutboxRecord): void {
    return sendAgentMessageRecord.call(this, outbox, record);
  }

  private handleAgentMessageDisposition(taskId: string, disposition: AgentMessageDispositionPayload): Promise<void> {
    return handleAgentMessageDisposition.call(this, taskId, disposition);
  }

  stopAcceptingOffers(): void {
    return stopAcceptingOffers.call(this);
  }

  readTaskMcpObservations(taskId: string): DaemonTaskMcpObservations {
    return this.tasks.get(taskId)?.mcpObservations?.read() ?? { status: 'unavailable' };
  }

  waitForTaskMcpObservations(taskId: string, afterRevision: number, signal: AbortSignal): Promise<void> {
    return this.tasks.get(taskId)?.mcpObservations?.wait(afterRevision, signal) ?? Promise.resolve();
  }

  closeTaskMcpObservations(): void {
    for (const task of this.tasks.values()) task.mcpObservations?.close();
  }

  shutdownActiveTasks(reason: string, interruptTimeoutMs?: number): Promise<void> {
    return shutdownActiveTasks.call(this, reason, interruptTimeoutMs);
  }

  private closeActiveSession(active: ActiveTask): Promise<void> {
    return closeActiveSession.call(this, active);
  }

  private awaitActiveSessionClose(active: ActiveTask): Promise<boolean> {
    return awaitActiveSessionClose.call(this, active);
  }

  private interruptBounded(active: ActiveTask, drainEvents?: boolean, interruptTimeoutMs?: number): Promise<void> {
    return interruptBounded.call(this, active, drainEvents, interruptTimeoutMs);
  }

  private teardownActiveTask(
    active: ActiveTask, reason: string, retryable: boolean, drainEvents?: boolean, interruptTimeoutMs?: number,
  ): Promise<boolean> {
    return teardownActiveTask.call(this, active, reason, retryable, drainEvents, interruptTimeoutMs);
  }

  private shutdownTask(active: ActiveTask, reason: string, interruptTimeoutMs?: number): Promise<void> {
    return shutdownTask.call(this, active, reason, interruptTimeoutMs);
  }

  private failActiveTaskForResourceLimit(taskId: string, reason: string, drainEvents = true): Promise<void> {
    return failActiveTaskForResourceLimit.call(this, taskId, reason, drainEvents);
  }

  private armMaxDurationTimer(active: ActiveTask, maxDurationMs: number): void {
    return armMaxDurationTimer.call(this, active, maxDurationMs);
  }

  handleEnvelope(envelope: Envelope): Promise<void> {
    return handleEnvelope.call(this, envelope);
  }

  private handleOffer(taskId: string, payload: AcceptedOfferPayload, admission: OfferAdmissionTiming): Promise<void> {
    const outcome = handleOffer.call(this, taskId, payload, admission);
    // Archive non-active offer state once settled without disrupting an in-flight first delivery.
    void outcome
      .finally(() => {
        if (!this.tasks.has(taskId) && !this.startupOwnership.has(taskId) && !this.inFlightOffers.has(taskId)) {
          hostFor(this).endOffer(taskId);
        }
      })
      .catch(() => undefined);
    return outcome;
  }

  private reserveOfferHome(
    phase: OfferPhaseContext,
    agentRef: AgentRef,
    readerAttempt: boolean,
    sessionRef: string | undefined,
    homeAccess: AgentHomeAccessMode,
  ): Promise<true | undefined> {
    return reserveOfferHome.call(this, phase, agentRef, readerAttempt, sessionRef, homeAccess);
  }

  private admitOfferLimits(phase: OfferPhaseContext, payload: AcceptedOfferPayload, agentRef: AgentRef) {
    return admitOfferLimits.call(this, phase, payload, agentRef);
  }

  private prepareOfferRuntime(phase: OfferPhaseContext, input: OfferRuntimeInput) {
    return prepareOfferRuntime.call(this, phase, input);
  }

  private withAgentMessageMcp(
    existing: Readonly<Record<string, McpServerConfig>> | undefined,
    taskId: string,
    requirement: Readonly<AgentMessageEgressRequirement> | undefined,
    scratch: ExecutionScratch,
  ): Promise<Readonly<Record<string, McpServerConfig>> | undefined> {
    return withAgentMessageMcp.call(this, existing, taskId, requirement, scratch);
  }

  private withAgentResultMcp(
    existing: Readonly<Record<string, McpServerConfig>> | undefined,
    taskId: string,
    selection: Readonly<TerminalProjectionSelection> | undefined,
    scratch: ExecutionScratch,
  ): Promise<Readonly<Record<string, McpServerConfig>> | undefined> {
    return withAgentResultMcp.call(this, existing, taskId, selection, scratch);
  }

  private revokeAgentResultContext(taskId: string): void {
    return revokeAgentResultContext.call(this, taskId);
  }

  private agentResultStore(homeDir: string): Promise<AgentResultStore> {
    return agentResultStore.call(this, homeDir);
  }

  private revokeAgentMessageContext(taskId: string): void {
    return revokeAgentMessageContext.call(this, taskId);
  }

  private agentMemoryMcpAdmitted(): boolean {
    return agentMemoryMcpAdmitted.call(this);
  }

  private withAgentMemoryMcp(
    existing: Readonly<Record<string, McpServerConfig>> | undefined,
    taskId: string,
    agentRef: AgentRef,
    mode: 'read' | 'read-write',
    bin: { command: string; args: readonly string[] },
    toolList: 'granted' | 'complete',
    scratch: ExecutionScratch,
  ): Promise<Readonly<Record<string, McpServerConfig>>> {
    return withAgentMemoryMcp.call(this, existing, taskId, agentRef, mode, bin, toolList, scratch);
  }

  private activeMemoryContext(contextToken: string): AgentMemoryTaskContext {
    return activeMemoryContext.call(this, contextToken);
  }

  private runMemoryOperation<T>(contextToken: string, required: 'read' | 'write', operation: (context: AgentMemoryTaskContext) => Promise<T>): Promise<T> {
    return (runMemoryOperation<T>).call(this, contextToken, required, operation);
  }

  private quiesceAgentMemory(active: ActiveTask): Promise<void> {
    return quiesceAgentMemory.call(this, active);
  }

  private bindAgentMemoryFilesystem(context: AgentMemoryTaskContext): Promise<AgentMemoryTaskContext> {
    return bindAgentMemoryFilesystem.call(this, context);
  }

  private closeAgentMemoryFilesystem(taskId: string): Promise<void> {
    return closeAgentMemoryFilesystem.call(this, taskId);
  }

  private revokeAgentMemoryContext(taskId: string): void {
    return revokeAgentMemoryContext.call(this, taskId);
  }

  private withHostToolsetContext(
    resolved: Extract<ResolvedMcpServers, { ok: true }>,
    taskId: string,
    agentRef: AgentRef,
    scratch: ExecutionScratch,
    prepared: boolean,
  ): Promise<Readonly<Record<string, McpServerConfig>>> {
    return withHostToolsetContext.call(this, resolved, taskId, agentRef, scratch, prepared);
  }

  private closeTaskMcpGateway(taskId: string): void {
    return closeTaskMcpGateway.call(this, taskId);
  }

  private revokeHostToolsetContexts(taskId: string): void {
    return revokeHostToolsetContexts.call(this, taskId);
  }

  private revokeAllHostToolsetContexts(): void {
    return revokeAllHostToolsetContexts.call(this);
  }

  private deleteHostToolsetContexts(taskId: string): void {
    return deleteHostToolsetContexts.call(this, taskId);
  }

  hostToolsetContext(contextToken: string): HostToolsetContextLookup {
    return hostToolsetContext.call(this, contextToken);
  }

  private async resolveInstruction(instruction: RuntimeTaskInput['instruction'], signal: AbortSignal): Promise<string> {
    if (typeof instruction === 'string') return instruction;
    return this.deps.blobClient.resolveInstruction(instruction.blobRef, { signal });
  }

  private resolveMcpServers(
    requiredToolsets: readonly string[],
    snapshot: ReturnType<NonNullable<TaskRunnerDeps['getMcpToolsetSnapshot']>> | undefined,
  ): ResolvedMcpServers {
    return resolveMcpServers(requiredToolsets, snapshot);
  }

  private pump(active: ActiveTask): Promise<void> {
    return pump.call(this, active);
  }

  private publishSuccessfulCompletion(active: ActiveTask, finalOutput: string, document?: unknown): Promise<void> {
    return publishSuccessfulCompletion.call(this, active, finalOutput, document);
  }

  private sendArtifact(active: ActiveTask, name: string, contentType: string): Promise<void> {
    return sendArtifact.call(this, active, name, contentType);
  }

  private reportArtifactError(active: ActiveTask, name: string, reason: string): void {
    return reportArtifactError.call(this, active, name, reason);
  }

  private handleCancel(taskId: string, reason: string | undefined): Promise<void> {
    return handleCancel.call(this, taskId, reason);
  }

  private handleSteer(taskId: string, steerMessageId: string, text: string, images?: readonly InputImageBlobRef[]): Promise<void> {
    return handleSteer.call(this, taskId, steerMessageId, text, images);
  }

  private refuseSteer(taskId: string, steerMessageId: string, reason: SteerRefusalReason): Promise<void> {
    return refuseSteer.call(this, taskId, steerMessageId, reason);
  }

  requestApproval(taskId: string, summary: string, signal?: AbortSignal, kind: ApprovalKind = 'task-terminal'): Promise<{ approved: boolean; reason?: string }> {
    return requestApproval.call(this, taskId, summary, signal, kind);
  }

  private sendApprovalResolved(taskId: string, approvalId: string, decision: ApprovalDecision): void {
    return sendApprovalResolved.call(this, taskId, approvalId, decision);
  }

  private handleApprove(taskId: string, approvalId: string, decidedBy: ApprovalOrigin = 'wire'): Promise<void> {
    return handleApprove.call(this, taskId, approvalId, decidedBy);
  }

  private handleReject(taskId: string, reason: string | undefined, approvalId: string, decidedBy: ApprovalOrigin = 'wire'): Promise<void> {
    return handleReject.call(this, taskId, reason, approvalId, decidedBy);
  }

  resolveApprovalLocally(taskId: string, approvalId: string, decision: ApprovalDecision, reason?: string): Promise<void> {
    return resolveApprovalLocally.call(this, taskId, approvalId, decision, reason);
  }

  private handleSealedOffer(envelope: Envelope, admission: OfferAdmissionTiming): Promise<void> {
    return handleSealedOffer.call(this, envelope, admission);
  }

  private declineOfferMissingCapabilities(envelope: Extract<Envelope, { type: 'task.offer' }>, admission: OfferAdmissionTiming): boolean {
    return declineOfferMissingCapabilities.call(this, envelope, admission);
  }

  private declineSealedOffer(taskId: string, admission: OfferAdmissionTiming, agentRef: AgentRef | undefined, code: SealedDeclineCode): void {
    return declineSealedOffer.call(this, taskId, admission, agentRef, code);
  }

  private fail(taskId: string, reason: string, retryable: boolean, failure?: TaskFailure): Promise<void> {
    return fail.call(this, taskId, reason, retryable, failure);
  }

  private failClaimedAgent(
    taskId: string,
    reason: string,
    retryable: boolean,
    context: ClaimedAgentFailureContext,
    failure?: TaskFailure,
  ): Promise<boolean> {
    return failClaimedAgent.call(this, taskId, reason, retryable, context, failure);
  }

  private terminalInferenceUsagePayload(active: ActiveTask): { usage?: TerminalInferenceUsage } {
    return terminalInferenceUsagePayload.call(this, active);
  }

  private preparedObservationPayload(active: ActiveTask): { preparedObservation?: TerminalPreparedObservation } {
    return preparedObservationPayload.call(this, active);
  }

  private agentTerminalPayload(
    active: ActiveTask,
  ): {
    executor: ClaimedExecutor;
    agentRef?: AgentRef;
    agentHomeProjection?: TerminalAgentHomeProjection;
    agentHomeMemoryChange?: TerminalAgentHomeMemoryChange;
    residentMemoryOverLimit?: TerminalResidentMemoryOverLimit;
  } {
    return agentTerminalPayload.call(this, active);
  }

  private resolveStagedResult(
    active: ActiveTask,
  ): Promise<{ deliver: true; document?: unknown; failure?: ResultReplyFailure } | { deliver: false }> {
    return resolveStagedResult.call(this, active);
  }

  private persistAgentTerminalEvidence(
    active: ActiveTask,
    cause: AgentTerminalCause,
    reason?: string,
  ): Promise<boolean> {
    return persistAgentTerminalEvidence.call(this, active, cause, reason);
  }

  private measureReaderMemoryChange(active: ActiveTask): Promise<void> {
    return measureReaderMemoryChange.call(this, active);
  }

  private retryAgentTerminalEvidence(
    write: () => Promise<unknown>,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown }> {
    return retryAgentTerminalEvidence.call(this, write);
  }

  private reportAgentTerminalEvidenceFailure(input: {
    taskId: string;
    agentRef: AgentRef;
    runtimeId: string;
    cwd: string;
    cause: AgentTerminalCause;
    reason?: string;
    error: unknown;
  }): void {
    return reportAgentTerminalEvidenceFailure.call(this, input);
  }

  async retryTerminalFinalization(taskId: string): Promise<void> {
    await retryTerminalFinalization.call(this, taskId);
  }

  private homeFinalizations(canonicalHome: string, homeAccess: AgentHomeAccessMode): Promise<boolean>[] {
    return homeFinalizations.call(this, canonicalHome, homeAccess);
  }

  waitForHomeProjectionFinalizations(agentRef: AgentRef, signal: AbortSignal): Promise<void> {
    return waitForHomeProjectionFinalizations.call(this, agentRef, signal);
  }

  private finish(taskId: string): Promise<boolean> {
    return finish.call(this, taskId);
  }

  private finishOnce(taskId: string, envelope?: Envelope): Promise<boolean> {
    return finishOnce.call(this, taskId, envelope);
  }

  private publishExecutionRecord(active: ActiveTask, envelope?: Envelope): void {
    return publishExecutionRecord.call(this, active, envelope);
  }

  private settleSemanticTerminal(active: ActiveTask, plan?: TerminalPlan): Promise<boolean> {
    return settleSemanticTerminal.call(this, active, plan);
  }

  private releasePreparationPin(taskId: string): Promise<void> {
    return releasePreparationPin.call(this, taskId);
  }

  private pickAdapter(
    target: ExecutionTarget,
    requirements: RuntimeRequirements,
    withheld: (descriptor: RuntimeAdapterDescriptor) => boolean,
    signal: AbortSignal,
  ): Promise<PickResult> {
    return pickAdapter.call(this, target, requirements, withheld, signal);
  }
}
