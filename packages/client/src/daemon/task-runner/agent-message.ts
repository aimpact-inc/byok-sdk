// `TaskRunner` members for Agent message egress and the submitted result.
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createEnvelope, validateResultOutcome, type AgentMessageDispositionPayload } from '@byok-sdk/protocol';
import type { AgentRef } from '../../agent-home.js';
import { AGENT_RESULT_TOOL_DESCRIPTION, AGENT_RESULT_TOOL_NAME } from '../../sdk-reserved-mcp.js';
import { AgentMessageOutbox, type AgentMessageOutboxRecord } from '../agent-message-outbox.js';
import { sameAgentRef } from '../agent-ref-equality.js';
import type { AgentResultDescribeParams, AgentResultDescribeResult, AgentResultSubmitParams, AgentResultSubmitResult } from '../control-protocol.js';
import { revokeAgentMessageContext, revokeAgentResultContext, type TaskRunnerContext } from './context.js';
import { fail, retryPendingSemanticTerminal, settleSemanticTerminal, successfulCompletionPlan } from './finish.js';
import { agentMessageSealing, pendingCancelBeforeActive, taskMessageSendAttempted, taskTearingDown, type ActiveTask } from './support.js';

function sortedResultJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(sortedResultJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${sortedResultJson(record[key])}`).join(',')}}`;
}

function resultDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(sortedResultJson(value), 'utf8').digest('hex')}`;
}

export { revokeAgentMessageContext, revokeAgentResultContext } from './context.js';

export async function publishAgentMessage(ctx: TaskRunnerContext, input: {
  readonly contextToken: string;
  readonly body: string;
}): Promise<{ messageId: string; state: 'staged' | 'pending' }> {
  const taskId = ctx.messageContextByToken.get(input.contextToken);
  if (taskId === undefined || ctx.messageContextByTask.get(taskId) !== input.contextToken) {
    throw new Error('invalid or expired Agent message task context');
  }
  const pending = ctx.pendingMessageTasks.get(taskId);
  const active = ctx.tasks.get(taskId);
  const context = pending ?? (active?.messageRequirement && active.agentRef && active.messageOutbox
    ? { taskId, agentRef: active.agentRef, requirement: active.messageRequirement, outbox: active.messageOutbox }
    : undefined);
  if (context === undefined) throw new Error('task has no active required Agent message contract');
  const isCurrent = () => {
    if (ctx.messageContextByToken.get(input.contextToken) !== taskId
      || ctx.messageContextByTask.get(taskId) !== input.contextToken || pendingCancelBeforeActive(ctx, taskId) !== undefined) return false;
    const current = ctx.tasks.get(taskId);
    return current === undefined
      ? active === undefined && ctx.pendingMessageTasks.get(taskId) === pending
      : (active === undefined || current === active) && current.messageOutbox === context.outbox && canPublishAgentMessage(ctx, current);
  };
  if (!isCurrent()) throw new Error('invalid or expired Agent message task context');
  const record = await context.outbox.appendDraft({
    taskId,
    tenantId: ctx.deps.tenantId!,
    agentRef: context.agentRef,
    requirement: context.requirement,
    // The offer fixes the content type; the Agent only writes the body.
    contentType: context.requirement.contentType,
    body: input.body,
    maxPendingEvents: 64,
    maxPendingBytes: 4 * 1024 * 1024,
    ...agentMessageSealing(ctx, taskId),
  });
  if (!isCurrent()) throw new Error('invalid or expired Agent message task context');
  const current = ctx.tasks.get(taskId);
  if (current === undefined) return { messageId: record.messageId, state: 'staged' };
  const activated = await activateAgentMessage(context.outbox, taskId, current.session.sessionRef, isCurrent,
    () => taskMessageSendAttempted(ctx, taskId));
  if (!isCurrent()) throw new Error('invalid or expired Agent message task context');
  if (activated === undefined) throw new Error('Agent message draft disappeared before activation');
  await sendAgentMessageRecord(ctx, context.outbox, activated);
  return { messageId: activated.messageId, state: 'pending' };
}

export function describeAgentResult(ctx: TaskRunnerContext, input: AgentResultDescribeParams): AgentResultDescribeResult {
  const context = ctx.resultContextByToken.get(input.contextToken);
  if (context === undefined || ctx.resultContextByTask.get(context.taskId) !== context || pendingCancelBeforeActive(ctx, context.taskId) !== undefined) {
    throw new Error('invalid or expired Agent result task context');
  }
  return {
    name: AGENT_RESULT_TOOL_NAME,
    description: AGENT_RESULT_TOOL_DESCRIPTION,
    inputSchema: context.resultContract.schema as Record<string, unknown>,
  };
}

export async function submitAgentResult(ctx: TaskRunnerContext, input: AgentResultSubmitParams): Promise<AgentResultSubmitResult> {
  const context = ctx.resultContextByToken.get(input.contextToken);
  if (context === undefined || ctx.resultContextByTask.get(context.taskId) !== context) {
    throw new Error('invalid or expired Agent result task context');
  }
  const { taskId } = context;
  const active = ctx.tasks.get(taskId);
  const isCurrent = (): boolean => {
    if (ctx.resultContextByToken.get(input.contextToken) !== context
      || ctx.resultContextByTask.get(taskId) !== context || pendingCancelBeforeActive(ctx, taskId) !== undefined) return false;
    const current = ctx.tasks.get(taskId);
    return current === undefined ? active === undefined : (active === undefined || current === active) && canPublishAgentMessage(ctx, current);
  };
  if (!isCurrent()) throw new Error('invalid or expired Agent result task context');
  context.submitAttempted = true;
  const { agentRef, resultContract } = context;
  const tenantId = ctx.deps.tenantId;
  if (agentRef === undefined || tenantId === undefined) {
    throw new Error('the Agent result context is not bound for this task');
  }
  const check = validateResultOutcome(resultContract, input.outcome);
  if (!check.ok) {
    return {
      state: 'rejected',
      reason: check.reason,
      issues: check.issues.map((issue) => ({ pointer: issue.pointer, keyword: issue.keyword, message: issue.message })),
      truncated: check.truncated,
    };
  }
  const schemaDigest = resultDigest(resultContract.schema);
  const contentHash = resultDigest(check.canonical);
  const existing = context.staged;
  if (existing !== undefined) {
    if (existing.tenantId !== tenantId || existing.contract !== resultContract.contract
      || existing.schemaDigest !== schemaDigest || !sameAgentRef(existing.agentRef, agentRef)
      || existing.contentHash !== contentHash || !isDeepStrictEqual(existing.outcome, check.canonical)) {
      throw new Error('this task already staged a different result; a staged result is immutable');
    }
    return { state: 'staged', receiptId: existing.receiptId };
  }
  const staged = Object.freeze({
    tenantId,
    agentRef: Object.freeze({ ...agentRef }),
    contract: resultContract.contract,
    schemaDigest,
    outcome: check.canonical,
    contentHash,
    byteCount: check.bytes,
    receiptId: randomUUID(),
  });
  context.staged = staged;
  return { state: 'staged', receiptId: staged.receiptId };
}

export async function recoverAgentMessageOutboxes(
  ctx: TaskRunnerContext,
  agentsRoot: string,
  resultFailureTasks: ReadonlyMap<string, { agentRef: AgentRef; contract: string }> = new Map(),
  isCancelled?: (taskId: string) => Promise<boolean>,
): Promise<void> {
  if (ctx.deps.tenantId === undefined) throw new Error('Agent message recovery requires authenticated tenant enrollment');
  for (const outbox of await AgentMessageOutbox.recover(agentsRoot, ctx.deps.tenantId)) {
    ctx.messageOutboxesByHome.set(outbox.homeDir, Promise.resolve(outbox));
    for (let record of outbox.records()) {
      if (await isCancelled?.(record.taskId)) { await outbox.revoke(record.taskId); continue; }
      const binding = resultFailureTasks.get(record.taskId);
      if (binding !== undefined && (record.agentRef.agentId !== binding.agentRef.agentId
        || record.agentRef.profileRevision !== binding.agentRef.profileRevision || record.contract !== binding.contract)) {
        throw new Error('recovered required reply does not match its durable offer');
      }
      if (record.sessionRef === undefined && record.recoverySessionRef !== undefined && resultFailureTasks.has(record.taskId)) {
        record = await outbox.activate(record.taskId, record.recoverySessionRef) ?? record;
      }
      if (record.sessionRef === undefined && !resultFailureTasks.has(record.taskId)) continue;
      const existing = ctx.recoveredMessageOutboxes.get(record.taskId);
      if (existing !== undefined && existing !== outbox) throw new Error(`multiple Agent message outboxes claim task ${record.taskId}`);
      ctx.recoveredMessageOutboxes.set(record.taskId, outbox);
    }
  }
}

export function agentMessageOutbox(ctx: TaskRunnerContext, homeDir: string): Promise<AgentMessageOutbox> {
  const existing = ctx.messageOutboxesByHome.get(homeDir);
  if (existing !== undefined) return existing;
  const opened = AgentMessageOutbox.open(homeDir);
  ctx.messageOutboxesByHome.set(homeDir, opened);
  void opened.catch(() => {
    if (ctx.messageOutboxesByHome.get(homeDir) === opened) ctx.messageOutboxesByHome.delete(homeDir);
  });
  return opened;
}

export async function cancelRecoveredAgentMessage(ctx: TaskRunnerContext, taskId: string, persist: () => Promise<void>): Promise<void> {
  ctx.cancelledRecoveredMessages.add(taskId);
  const timer = ctx.recoveredMessageRetryTimers.get(taskId);
  if (timer !== undefined) clearTimeout(timer);
  ctx.recoveredMessageRetryTimers.delete(taskId);
  await persist();
  await ctx.recoveredMessageOutboxes.get(taskId)?.revoke(taskId);
  ctx.recoveredMessageOutboxes.delete(taskId);
}

export async function activateAgentMessage(
  outbox: AgentMessageOutbox, taskId: string, sessionRef: string, isCurrent: () => boolean,
  wasSendAttempted: () => boolean = () => false,
): Promise<AgentMessageOutboxRecord | undefined> {
  if (!isCurrent()) return undefined;
  const record = await outbox.activate(taskId, sessionRef, isCurrent);
  if (!isCurrent()) {
    if (!wasSendAttempted()) await outbox.revoke(taskId);
    return undefined;
  }
  return record;
}

export async function sendAgentMessageRecord(ctx: TaskRunnerContext, outbox: AgentMessageOutbox, record: AgentMessageOutboxRecord): Promise<void> {
  const active = ctx.tasks.get(record.taskId);
  const isAuthorized = (): boolean => active === undefined
    ? !ctx.cancelledRecoveredMessages.has(record.taskId) && ctx.recoveredMessageOutboxes.get(record.taskId) === outbox
    : ctx.tasks.get(record.taskId) === active && active.messageOutbox === outbox && canPublishAgentMessage(ctx, active);
  if (!isAuthorized() || record.sessionRef === undefined
    || !outbox.retryableRecords().some(pending => pending.messageId === record.messageId)) return;

  const armRetry = (): void => {
    if (active?.messageOutbox === outbox) {
      if (ctx.tasks.get(record.taskId) !== active) return;
      if (active.messageRetryTimer !== undefined) clearTimeout(active.messageRetryTimer);
      active.messageRetryTimer = setTimeout(() => {
        active.messageRetryTimer = undefined;
        if (ctx.tasks.get(record.taskId) !== active) return;
        const pending = outbox.get(record.taskId);
        if (pending !== undefined) void sendAgentMessageRecord(ctx, outbox, pending);
      }, 1_000);
      active.messageRetryTimer.unref?.();
      return;
    }
    if (ctx.recoveredMessageOutboxes.get(record.taskId) === outbox) {
      const prior = ctx.recoveredMessageRetryTimers.get(record.taskId);
      if (prior !== undefined) clearTimeout(prior);
      const timer = setTimeout(() => {
        ctx.recoveredMessageRetryTimers.delete(record.taskId);
        const pending = outbox.get(record.taskId);
        if (pending !== undefined && ctx.recoveredMessageOutboxes.get(record.taskId) === outbox) {
          void sendAgentMessageRecord(ctx, outbox, pending);
        }
      }, 1_000);
      timer.unref?.();
      ctx.recoveredMessageRetryTimers.set(record.taskId, timer);
    }
  };

  // Preserve immutable publish envelope identity across `say` persist and transport retries.
  const envelope = ctx.agentMessageEnvelopes.get(record) ?? createEnvelope('agent.message.publish', outbox.publishPayload(record), {
    taskId: record.taskId,
    sessionRef: record.sessionRef,
  });
  ctx.agentMessageEnvelopes.set(record, envelope);

  if (active !== undefined) {
    // Persist `say` BEFORE sending `agent.message.publish`. On persist failure,
    // send nothing and retain immutable record + retry timer until `say` commits.
    if (ctx.host.current(record.taskId)?.said === null) {
      try {
        const result = await ctx.host.dispatch(record.taskId, { kind: 'say', message: record.messageId });
        if (result.execution?.said?.message !== record.messageId) return;
      } catch {
        if (isAuthorized() && outbox.retryableRecords().some(pending => pending.messageId === record.messageId)) {
          armRetry();
        }
        return;
      }
      if (!isAuthorized() || !outbox.retryableRecords().some(pending => pending.messageId === record.messageId)) return;
    }
    active.messageDraft?.finalize(record.body);
    active.messageDraft?.stop();
  }
  ctx.deps.send(envelope);
  armRetry();
}

export async function handleAgentMessageDisposition(ctx: TaskRunnerContext, taskId: string, disposition: AgentMessageDispositionPayload): Promise<void> {
  const active = ctx.tasks.get(taskId);
  const outbox = active?.messageOutbox ?? ctx.recoveredMessageOutboxes.get(taskId);
  if (outbox === undefined) return;
  const outcome = await outbox.applyDisposition(taskId, disposition, () => ctx.deps.recordAgentMessageAccepted?.(taskId) ?? Promise.resolve());
  if (active === undefined) {
    if (outcome === 'accepted' || outcome === 'held' || outcome === 'refused') {
      const timer = ctx.recoveredMessageRetryTimers.get(taskId);
      if (timer !== undefined) clearTimeout(timer);
      ctx.recoveredMessageRetryTimers.delete(taskId);
    }
    if (outcome === 'accepted') ctx.recoveredMessageOutboxes.delete(taskId);
    return;
  }
  // Disposition persistence may race cancellation and disposal. Never create
  // a new terminal for an execution that finished while its receipt was written.
  if (ctx.tasks.get(taskId) !== active) return;
  if (outcome === 'held') {
    if (active.messageRetryTimer !== undefined) clearTimeout(active.messageRetryTimer);
    active.messageRetryTimer = undefined;
    return;
  }
  const host = ctx.host;
  const current = host.current(taskId);
  const alreadyEnding = current?.phase.phase === 'ending' || current?.phase.phase === 'ended';
  if (outcome === 'refused') {
    if (active.messageRetryTimer !== undefined) clearTimeout(active.messageRetryTimer);
    active.messageRetryTimer = undefined;
    revokeAgentMessageContext(ctx, taskId);
    await host.dispatch(taskId, {
      kind: 'message_decided',
      message: disposition.messageId ?? null,
      accepted: false,
    });
    if (alreadyEnding) return;
    await fail(ctx, taskId, 'required Agent message was refused', false);
    return;
  }
  const retryingAccepted = outcome === 'unknown'
    && active.acceptedMessageDisposition !== undefined
    && disposition.outcome === 'accepted'
    && (disposition.messageId === undefined
      || active.acceptedMessageDisposition === null
      || disposition.messageId === active.acceptedMessageDisposition);
  if (outcome !== 'accepted' && !retryingAccepted) return;
  const acceptedMessageId = retryingAccepted
    ? active.acceptedMessageDisposition!
    : (disposition.messageId ?? null);
  active.acceptedMessageDisposition = acceptedMessageId;
  if (active.messageRetryTimer !== undefined) {
    clearTimeout(active.messageRetryTimer);
    active.messageRetryTimer = undefined;
  }
  revokeAgentMessageContext(ctx, taskId);
  if (alreadyEnding) {
    // M4: cancel/terminal first; acceptance never revives the task or blocks on close.
    await host.dispatch(taskId, {
      kind: 'message_decided',
      message: acceptedMessageId,
      accepted: true,
    });
    active.acceptedMessageDisposition = undefined;
    return;
  }
  // Persist `message_decided(accepted)` BEFORE consuming the completion gate so
  // a persist failure propagates and leaves the gate + disposition retryable.
  await host.dispatch(taskId, {
    kind: 'message_decided',
    message: acceptedMessageId,
    accepted: true,
  });
  const latest = host.current(taskId);
  if (latest === undefined || latest.phase.phase === 'ending' || latest.phase.phase === 'ended') {
    active.acceptedMessageDisposition = undefined;
    return;
  }
  if (latest.said !== null && latest.said.accepted !== true) return;
  const completion = host.peekMessageCompletion(taskId);
  if (completion === undefined) {
    // Turn has not ended yet; `said.accepted === true` is durable and will
    // unblock `turn_end` directly without retaining a disposition retry.
    active.acceptedMessageDisposition = undefined;
    return;
  }
  // Keep `acceptedMessageDisposition` and the completion gate intact until
  // terminal selection commits (`revoke_tools` clears both on commit) so a
  // failed terminal persist remains retryable on disposition redelivery.
  if (completion.failureReason !== undefined) {
    // An accepted message whose staged result failed still fails the task; the
    // gate never turns that into a successful completion.
    if (active.pendingSemanticTerminal !== undefined) {
      await retryPendingSemanticTerminal(ctx, active);
      return;
    }
    if (completion.beforeFail !== undefined) await completion.beforeFail();
    await fail(ctx, taskId, completion.failureReason, false);
    return;
  }
  // M1: the open completion gate is resolved now that `said.accepted === true`.
  await settleSemanticTerminal(ctx, active, successfulCompletionPlan(
    ctx, active, completion.finalOutput, completion.document,
  ));
  return;
}

/** A recovery terminal must not close first-message admission before this durable draft has a disposition. */
export function hasPendingRecoveredAgentMessage(ctx: TaskRunnerContext, taskId: string): boolean {
  if (ctx.cancelledRecoveredMessages.has(taskId)) return false;
  return ctx.recoveredMessageOutboxes.get(taskId)?.retryableRecords()
    .some((record) => record.taskId === taskId && record.sessionRef !== undefined) === true;
}

export function recoveredAgentMessageState(ctx: TaskRunnerContext, taskId: string): 'pending' | 'held' | 'refused' | 'missing' {
  return ctx.recoveredMessageOutboxes.get(taskId)?.recoveryState(taskId) ?? 'missing';
}

/** Retry stable recovered records after a transport handshake/re-handshake. */
export function retryRecoveredAgentMessages(ctx: TaskRunnerContext): void {
  for (const [taskId, outbox] of ctx.recoveredMessageOutboxes) {
    const record = outbox.get(taskId);
    if (record?.sessionRef !== undefined && hasPendingRecoveredAgentMessage(ctx, taskId)) void sendAgentMessageRecord(ctx, outbox, record);
  }
}

export function canPublishAgentMessage(ctx: TaskRunnerContext, active: ActiveTask): boolean {
  // S6: one derivation with taskTearingDown, including its missing-entry
  // rule: a task the reducer no longer tracks is not publishable.
  return ctx.tasks.get(active.taskId) === active && !taskTearingDown(ctx, active.taskId);
}
