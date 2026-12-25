import type { Envelope } from '@byok-sdk/protocol';
import type { AgentRef } from '../agent-home.js';
import type { AgentMemoryAuditWarning } from './agent-memory.js';
import type { ApprovalDecision, ApprovalKind } from './approvals.js';
import type {
  AgentResultDescribeParams,
  AgentResultDescribeResult,
  AgentResultSubmitParams,
  AgentResultSubmitResult,
  TaskQueueWatermark,
} from './control-protocol.js';
import type { StuckStartupRecord } from './startup-ownership.js';
import type { DaemonTaskMcpObservations } from './task-mcp-observations.js';
import {
  recallAgentMemory,
  revokeAgentMemoryContext,
  saveAgentMemory,
} from './task-runner/agent-memory.js';
import {
  cancelRecoveredAgentMessage,
  describeAgentResult,
  hasPendingRecoveredAgentMessage,
  publishAgentMessage,
  recoverAgentMessageOutboxes,
  recoveredAgentMessageState,
  retryRecoveredAgentMessages,
  revokeAgentMessageContext,
  revokeAgentResultContext,
  submitAgentResult,
} from './task-runner/agent-message.js';
import {
  requestApproval,
  resolveApprovalLocally,
} from './task-runner/approvals.js';
import { createTaskRunnerContext, releaseHomeHolder, type TaskRunnerContext } from './task-runner/context.js';
import type { HostToolsetContextLookup, TaskRunnerDeps } from './task-runner/deps.js';
import { handleEnvelope } from './task-runner/envelope.js';
import {
  retryTerminalFinalization,
  waitForHomeProjectionFinalizations,
} from './task-runner/finish.js';
import {
  shutdownActiveTasks,
  stopAcceptingOffers,
} from './task-runner/lifecycle.js';
import {
  deleteHostToolsetContexts,
  hostToolsetContext,
  revokeHostToolsetContexts,
} from './task-runner/mcp-contexts.js';
import {
  declineExpiredSealedOffer,
  offerHasOwner,
} from './task-runner/offer-admission.js';

/**
 * Per-connection task orchestration facade: offer -> (decline | prepare -> seal ->
 * claim -> prepared operation -> started) -> seq-ordered progress batches ->
 * complete/fail/cancelled, plus approve/reject/cancel/steer handling.
 *
 * Member implementations live by concern in `./task-runner/*.ts` and share the
 * explicit typed {@link TaskRunnerContext}.
 */
export class TaskRunner {
  private readonly ctx: TaskRunnerContext;

  constructor(deps: TaskRunnerDeps) {
    this.ctx = createTaskRunnerContext(this, deps, {
      revokeHostToolsetContexts: (ctx, taskId) => revokeHostToolsetContexts(ctx, taskId),
      onStartupDisposed: async (ctx, taskId) => {
        ctx.deps.runtimeOwnership?.runtimeDisposed(taskId);
        ctx.pendingMessageTasks.delete(taskId);
        revokeAgentMessageContext(ctx, taskId);
        revokeAgentResultContext(ctx, taskId);
        revokeAgentMemoryContext(ctx, taskId);
        deleteHostToolsetContexts(ctx, taskId);
        releaseHomeHolder(ctx, taskId);
        const current = ctx.host.current(taskId);
        if (current?.phase.phase === 'ending' && current.phase.open !== 'answer') {
          await ctx.host.dispatch(taskId, { kind: 'worker_stopped' }, { suppressWireSettle: true }).catch(() => undefined);
        }
        const settled = current === undefined || current.phase.phase === 'ending' || current.phase.phase === 'ended';
        ctx.host.endTask(taskId, settled);
      },
    });
  }

  get activeTaskCount(): number {
    return this.ctx.tasks.size + this.ctx.startupOwnership.count;
  }

  getStuckStartups(): readonly StuckStartupRecord[] {
    return this.ctx.startupOwnership.stuckRecords();
  }

  getQueueWatermarks(): TaskQueueWatermark[] {
    const host = this.ctx.host;
    return [...this.ctx.tasks.values()].map((active) => {
      const current = host.current(active.taskId);
      const pendingApprovals = current?.phase.phase === 'running' ? current.phase.approvals.length : 0;
      return {
        taskId: active.taskId,
        progressBatcherPending: active.batcher.pendingCount,
        pendingApprovals,
      };
    });
  }

  hasPublishedExecutionRecord(taskId: string): boolean {
    return this.ctx.tasks.get(taskId)?.executionRecordPublished === true;
  }

  offerHasOwner(taskId: string): boolean {
    return offerHasOwner(this.ctx, taskId);
  }

  declineExpiredSealedOffer(envelope: Extract<Envelope, { type: 'task.offer' }>): Promise<void> {
    return declineExpiredSealedOffer(this.ctx, envelope);
  }

  publishAgentMessage(input: {
    readonly contextToken: string;
    readonly body: string;
  }): Promise<{ messageId: string; state: 'staged' | 'pending' }> {
    return publishAgentMessage(this.ctx, input);
  }

  describeAgentResult(input: AgentResultDescribeParams): AgentResultDescribeResult {
    return describeAgentResult(this.ctx, input);
  }

  submitAgentResult(input: AgentResultSubmitParams): Promise<AgentResultSubmitResult> {
    return submitAgentResult(this.ctx, input);
  }

  recallAgentMemory(input: {
    readonly contextToken: string;
    readonly path: string;
    readonly ifRevision?: string;
  }): Promise<{ path: string; revision: string; content: string; auditWarning?: AgentMemoryAuditWarning }> {
    return recallAgentMemory(this.ctx, input);
  }

  saveAgentMemory(input: {
    readonly contextToken: string;
    readonly op: 'replace' | 'delete';
    readonly path: string;
    readonly expectedRevision: string;
    readonly content?: string;
  }): Promise<{ path: string; revision?: string; deleted: boolean }> {
    return saveAgentMemory(this.ctx, input);
  }

  recoverAgentMessageOutboxes(
    agentsRoot: string,
    resultFailureTasks?: ReadonlyMap<string, { agentRef: AgentRef; contract: string }>,
    isCancelled?: (taskId: string) => Promise<boolean>,
  ): Promise<void> {
    return recoverAgentMessageOutboxes(this.ctx, agentsRoot, resultFailureTasks, isCancelled);
  }

  hasPendingRecoveredAgentMessage(taskId: string): boolean {
    return hasPendingRecoveredAgentMessage(this.ctx, taskId);
  }

  cancelRecoveredAgentMessage(taskId: string, persist: () => Promise<void>): Promise<void> {
    return cancelRecoveredAgentMessage(this.ctx, taskId, persist);
  }

  recoveredAgentMessageState(taskId: string): 'pending' | 'held' | 'refused' | 'missing' {
    return recoveredAgentMessageState(this.ctx, taskId);
  }

  retryRecoveredAgentMessages(): void {
    retryRecoveredAgentMessages(this.ctx);
  }

  stopAcceptingOffers(): void {
    stopAcceptingOffers(this.ctx);
  }

  readTaskMcpObservations(taskId: string): DaemonTaskMcpObservations {
    return this.ctx.tasks.get(taskId)?.mcpObservations?.read() ?? { status: 'unavailable' };
  }

  waitForTaskMcpObservations(taskId: string, afterRevision: number, signal: AbortSignal): Promise<void> {
    return this.ctx.tasks.get(taskId)?.mcpObservations?.wait(afterRevision, signal) ?? Promise.resolve();
  }

  closeTaskMcpObservations(): void {
    for (const task of this.ctx.tasks.values()) task.mcpObservations?.close();
  }

  shutdownActiveTasks(reason: string, interruptTimeoutMs?: number): Promise<void> {
    return shutdownActiveTasks(this.ctx, reason, interruptTimeoutMs);
  }

  handleEnvelope(envelope: Envelope): Promise<void> {
    return handleEnvelope(this.ctx, envelope);
  }

  hostToolsetContext(contextToken: string): HostToolsetContextLookup {
    return hostToolsetContext(this.ctx, contextToken);
  }

  requestApproval(
    taskId: string,
    summary: string,
    signal?: AbortSignal,
    kind: ApprovalKind = 'task-terminal',
  ): Promise<{ approved: boolean; reason?: string }> {
    return requestApproval(this.ctx, taskId, summary, signal, kind);
  }

  resolveApprovalLocally(
    taskId: string,
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string,
  ): Promise<void> {
    return resolveApprovalLocally(this.ctx, taskId, approvalId, decision, reason);
  }

  async retryTerminalFinalization(taskId: string): Promise<void> {
    await retryTerminalFinalization(this.ctx, taskId);
  }

  waitForHomeProjectionFinalizations(agentRef: AgentRef, signal: AbortSignal): Promise<void> {
    return waitForHomeProjectionFinalizations(this.ctx, agentRef, signal);
  }
}
