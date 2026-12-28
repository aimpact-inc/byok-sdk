// `TaskRunner` members that drain a runtime session's events into progress,
// approvals, artifacts and the terminal.
import { type AgentEvent, type BlobRef, createEnvelope, validateResultOutcome } from '@byok-sdk/wire';
import { SEALED_SPLIT_TABLE } from '@byok-sdk/wire/internal';
import { projectRuntimeBoundaryFailure } from '@byok-sdk/runtime';
import { AGENT_RESULT_TOOL_NAME } from '@byok-sdk/runtime';
import { classifyToolCall, describeHighRiskToolCall } from '@byok-sdk/runtime';
import { DEFAULT_ARTIFACT_LIMITS, readArtifactBytes } from '../artifact-read.js';
import { spillOversizedEvent } from '../event-spill.js';
import { ProgressEventTooLargeError } from '../progress-batcher.js';
import { resultReplyFailureReason, type ResultReplyFailure } from '../result-reply-failure.js';
import { agentMemoryCommitRefusalReason } from './agent-memory.js';
import { activateAgentMessage, canPublishAgentMessage, sendAgentMessageRecord } from './agent-message.js';
import { ACTIVITY_INGRESS_EXCEEDED_REASON_PREFIX, MAX_OUTPUT_BYTES_EXCEEDED_REASON_PREFIX, PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX } from '@byok-sdk/kernel/internal';
import { revokeAgentResultContext, type TaskRunnerContext } from './context.js';
import {
  commitOrRetrySemanticTerminal,
  fail,
  semanticFailPlan,
  settleSemanticTerminal,
  successfulCompletionPlan,
} from './finish.js';
import { failActiveTaskForResourceLimit, teardownActiveTask } from './lifecycle.js';
import { RESULT_NOT_SUBMITTED_REASON_PREFIX, RESULT_UNREADABLE_REASON_PREFIX } from './result-reason-prefixes.js';
import {
  agentMessageSealing,
  closingReply,
  errorMessage,
  estimateEventBytes,
  MAX_INLINE_ARTIFACT_BYTES,
  NO_SEALED_SPILL,
  observePreparedCall,
  observeTerminalUsage,
  openArtifact,
  taskFinalizing,
  taskMessageAccepted,
  taskMessageSendAttempted,
  taskTearingDown,
  type ActiveTask,
} from './support.js';

export async function pump(ctx: TaskRunnerContext, active: ActiveTask): Promise<void> {
  try {
    for await (let event of active.session.events) {
      if (ctx.tasks.get(active.taskId) !== active || taskFinalizing(ctx, active.taskId)) return;
      if (event.type === 'usage') observeTerminalUsage(active, event);
      if (taskTearingDown(ctx, active.taskId)) {
        // Cancellation owns the result, but the native interrupt may still
        // deliver metering after a tool result/diagnostic. Consume only that
        // observation, never progress, artifacts, approvals or a new terminal.
        if (event.type === 'turn_end') return;
        continue;
      }
      if (ctx.tasks.get(active.taskId) !== active) return;
      if (active.memoryLane !== undefined && event.type !== 'usage' && event.type !== 'turn_end') continue;
      // Display only: a delta never reaches the batcher, the record or the reply.
      if (event.type === 'message_draft_delta') {
        active.messageDraft?.pushDelta(event.text, event.startsMessage);
        continue;
      }
      active.mcpObservations?.record(event, ctx.maxInlineEventBytes);
      // `all` classifies the full attempted input before any spill and only
      // reminds. `auto` already gates calls before dispatch.
      if (event.type === 'tool_use' && active.toolAuthorization.default === 'all') noteToolReminder(ctx, active, event);

      // DaemonConfig.maxInlineEventBytes: bound this ONE event before it is
      // counted, batched, or sent.
      event = await spillOversizedEvent(event, {
        maxInlineBytes: ctx.maxInlineEventBytes,
        // #654: a sealed task never stores a plaintext spill blob. Its
        // event keeps the preview, which is sealed with the rest of the batch.
        blobClient: ctx.deps.sealedTasks?.sealsOutput(active.taskId) ? NO_SEALED_SPILL : ctx.deps.blobClient,
        taskId: active.taskId,
        signal: active.blobAbort.signal,
        log: (message) => {
          if (!taskTearingDown(ctx, active.taskId)) console.error(`[byok/client] ${message}`);
        },
      });
      if (ctx.tasks.get(active.taskId) !== active || taskFinalizing(ctx, active.taskId)) return;
      if (taskTearingDown(ctx, active.taskId)) continue; // skip the aborted spill, then drain queued interrupt usage
      // After the spill (it reads `spill.unstoredReason`) and the teardown
      // guards, so the record ends exactly where the terminal decision is.
      active.executionRecord.observe(event);

      active.outputBytesSoFar += estimateEventBytes(event);
      if (active.outputBytesSoFar > ctx.maxTaskOutputBytes) {
        active.batcher.flush();
        await failActiveTaskForResourceLimit(
          ctx,
          active.taskId,
          `${MAX_OUTPUT_BYTES_EXCEEDED_REASON_PREFIX}: task emitted approximately ${active.outputBytesSoFar} bytes of output (serialized-event-length approximation), exceeding the configured limit of ${ctx.maxTaskOutputBytes} bytes`,
          false, // Called by this pump: it cannot await its own settlement.
        );
        return;
      }

      if (event.type === 'usage' && event.agentPath === undefined) {
        if (active.prepared !== undefined) {
          const verdict = observePreparedCall(active.prepared, event);
          if (verdict !== undefined) {
            // The observation that ended the Execution still reaches the
            // wire, ahead of the typed failure it caused.
            active.batcher.push(event);
            active.batcher.flush();
            await teardownActiveTask(ctx, active, verdict, false, false);
            return;
          }
        }
      }

      // The session hook can be stateful. Share one decision with both text lanes.
      // `progressStartsMessage` is bound exactly for a `'session'` boundary.
      const boundary = active.adapter.descriptor.progressMessageBoundary;
      const attributed = 'agentPath' in event && event.agentPath !== undefined;
      const startsMessage = !attributed && event.type === 'progress' && event.text.trim() !== ''
        && (boundary === 'event' || (active.sessionMembers.progressStartsMessage !== undefined
          && active.sessionMembers.progressStartsMessage(event)));
      if (!attributed) active.messageDraft?.push(event, startsMessage);
      if (!attributed && (event.type === 'tool_use' || event.type === 'tool_result')) {
        active.finalTextParts.length = 0;
      }

      if (event.type === 'turn_end') {
        await pumpTurnEnd(ctx, active, event);
        return;
      }
      if (!attributed && event.type === 'progress') {
        active.summaryParts.push(event.text);
        // A blank whole message must not erase the reply that came before it.
        if (startsMessage) {
          active.finalTextParts.length = 0;
        }
        active.finalTextParts.push(event.text);
      }
      if (event.type === 'artifact') await sendArtifact(ctx, active, event.name, event.contentType);
      active.batcher.push(event);
    }
    if (ctx.tasks.get(active.taskId) !== active || taskTearingDown(ctx, active.taskId)) return;
    if (active.pendingRejectedApproval !== undefined) {
      await settleSemanticTerminal(ctx, active).catch(() => undefined);
      return;
    }
    active.executionRecord.streamEnded();
    const failure = projectRuntimeBoundaryFailure(undefined, 'run');
    console.error('[byok/client] runtime adapter events iterable ended without terminal authority');
    await fail(ctx, active.taskId, failure.reason, failure.retryable, failure.failure);
  } catch (err) {
    if (ctx.tasks.get(active.taskId) !== active || taskTearingDown(ctx, active.taskId)) return;
    active.batcher.flush();
    if (active.pendingRejectedApproval !== undefined) {
      await settleSemanticTerminal(ctx, active).catch(() => undefined);
      return;
    }
    if (err instanceof ProgressEventTooLargeError) {
      await failActiveTaskForResourceLimit(
        ctx,
        active.taskId,
        `${ACTIVITY_INGRESS_EXCEEDED_REASON_PREFIX}: event requires ${err.actualBytes} UTF-8 bytes, exceeding the advertised activity ingress limit of ${err.maxBytes} bytes`,
        false,
      );
      return;
    }
    // The runner fails the task as the runtime's `run` failure below, so the
    // record counts the throw as the runtime ending its stream.
    active.executionRecord.streamEnded();
    const failure = projectRuntimeBoundaryFailure(err, 'run');
    if (failure.contractViolation) {
      // Never the error object itself (issue #395); see the start() case.
      console.error(
        `[byok/client] runtime adapter ${active.adapter.descriptor.id} events iterable or an event it yielded produced an untyped failure for task ${active.taskId}`,
      );
    }
    await fail(ctx, active.taskId, failure.reason, failure.retryable, failure.failure);
  } finally {
    active.mcpObservations?.close();
  }
}

/** The `turn_end` branch of {@link pump}; every path ends the pump. */
async function pumpTurnEnd(ctx: TaskRunnerContext, active: ActiveTask, event: Extract<AgentEvent, { type: 'turn_end' }>): Promise<void> {
  if (active.pendingRejectedApproval !== undefined) {
    // A task-terminal approval rejection already won and is retrying its `fail`
    // persist; never allow `turn_end` to draft output or select `completed`.
    active.batcher.flush();
    await settleSemanticTerminal(ctx, active).catch(() => undefined);
    return;
  }
  if (active.prepared !== undefined && active.prepared.initialPromptTokens === undefined) {
    // A prepared result nobody can check against its byte bound is not
    // a success. Fail closed rather than completing without evidence.
    active.batcher.flush();
    await commitOrRetrySemanticTerminal(
      ctx,
      active,
      semanticFailPlan(
        ctx,
        active,
        `${PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX}: this prepared Execution settled with no provider usage observed`,
        false,
      ),
    );
    return;
  }
  active.batcher.push(event);
  active.batcher.flush();
  const commitRefusal = await agentMemoryCommitRefusalReason(ctx, active);
  if (commitRefusal !== undefined) {
    if (canPublishAgentMessage(ctx, active)) {
      await commitOrRetrySemanticTerminal(ctx, active, semanticFailPlan(ctx, active, commitRefusal, false));
    }
    return;
  }
  const finalOutput = active.summaryParts.join('');
  // Resolve the result decision before Git observation and reply handoff.
  const outcome = await resolveStagedResult(ctx, active);
  if (!outcome.deliver) return; // already reported task.fail and finished
  const failureReason = outcome.failure === undefined ? undefined
    : resultReplyFailureReason(outcome.failure, active.terminalProjection!.mode === 'result-document' ? active.terminalProjection!.contract : '');
  if (outcome.failure !== undefined) active.resultReplyFailure = outcome.failure;
  if (!canPublishAgentMessage(ctx, active)) return;
  let failureRecorded = false;
  let inFlightRecordFailure: Promise<void> | undefined;
  const recordFailure = (): Promise<void> => {
    if (outcome.failure === undefined || failureRecorded) return Promise.resolve();
    if (inFlightRecordFailure !== undefined) return inFlightRecordFailure;
    if (ctx.deps.recordResultReplyFailure === undefined) {
      return Promise.reject(new Error('required reply result failure has no durable intent writer'));
    }
    const attempt = ctx.deps.recordResultReplyFailure(active.taskId, outcome.failure).then(
      () => {
        failureRecorded = true;
        inFlightRecordFailure = undefined;
      },
      (error: unknown) => {
        inFlightRecordFailure = undefined;
        throw error;
      },
    );
    inFlightRecordFailure = attempt;
    return attempt;
  };
  const beforePersistFailure = outcome.failure === undefined ? undefined : recordFailure;
  if (active.messageRequirement !== undefined && !taskMessageAccepted(ctx, active.taskId)) {
    if (active.acceptedMessageDisposition !== undefined) {
      // Outbox already accepted and deleted the draft while `message_decided`
      // persist failed; process the retained disposition BEFORE any outbox
      // lookup or draft creation so empty or nonempty `turn_end` never fails or
      // duplicates the draft.
      if (!taskMessageAccepted(ctx, active.taskId)) {
        const host = ctx.host;
        host.setMessageCompletion(active.taskId, {
          finalOutput,
          ...(failureReason === undefined ? {} : { failureReason }),
          ...(beforePersistFailure === undefined ? {} : { beforeFail: beforePersistFailure }),
          ...(outcome.document === undefined ? {} : { document: outcome.document }),
        });
        try {
          await host.dispatch(active.taskId, {
            kind: 'message_decided',
            message: active.acceptedMessageDisposition,
            accepted: true,
          });
        } catch {
          // Keep completion gate and original accepted disposition intact for redelivery retry.
          return;
        }
        if (!canPublishAgentMessage(ctx, active) || !taskMessageAccepted(ctx, active.taskId)) return;
      }
    } else {
      const outbox = active.messageOutbox;
      let refusalReason: string | undefined;
      try {
        if (outbox === undefined) {
          refusalReason = 'required Agent message lane is unavailable for this task';
          throw new Error(refusalReason);
        }
        if (outbox.get(active.taskId) === undefined && active.acceptedMessageDisposition === undefined) {
          const body = (closingReply(active) ?? finalOutput).trim();
          if (body === '') {
            refusalReason = 'runtime produced no reply text for the required Agent message';
            throw new Error(refusalReason);
          }
          try {
            await outbox.appendDraft({
              taskId: active.taskId,
              tenantId: ctx.deps.tenantId!,
              agentRef: active.agentRef,
              requirement: active.messageRequirement,
              contentType: active.messageRequirement.contentType,
              body,
              ...(outcome.failure === undefined ? {} : { recoverySessionRef: active.session.sessionRef }),
              maxPendingEvents: 64,
              maxPendingBytes: 4 * 1024 * 1024,
              ...agentMessageSealing(ctx, active.taskId),
            });
          } catch (error) {
            // An in-flight tool author may win the immutable draft or a disposition may accept it.
            if (!taskMessageAccepted(ctx, active.taskId) && active.acceptedMessageDisposition === undefined && outbox.get(active.taskId) === undefined) {
              throw error;
            }
          }
        }
        if (!canPublishAgentMessage(ctx, active)) return;
        await recordFailure();
        if (!canPublishAgentMessage(ctx, active)) return;
        if (!taskMessageAccepted(ctx, active.taskId)) {
          const host = ctx.host;
          host.setMessageCompletion(active.taskId, {
            finalOutput,
            ...(failureReason === undefined ? {} : { failureReason }),
            ...(beforePersistFailure === undefined ? {} : { beforeFail: beforePersistFailure }),
            ...(outcome.document === undefined ? {} : { document: outcome.document }),
          });
          if (active.acceptedMessageDisposition !== undefined) {
            try {
              await host.dispatch(active.taskId, {
                kind: 'message_decided',
                message: active.acceptedMessageDisposition,
                accepted: true,
              });
            } catch {
              // Keep completion gate and pending disposition intact for redelivery retry.
              return;
            }
            if (!canPublishAgentMessage(ctx, active) || !taskMessageAccepted(ctx, active.taskId)) return;
          } else {
            const activated = await activateAgentMessage(outbox, active.taskId, active.session.sessionRef,
              () => canPublishAgentMessage(ctx, active), () => taskMessageSendAttempted(ctx, active.taskId));
            if (!canPublishAgentMessage(ctx, active)) return;
            if (activated === undefined) {
              if (active.acceptedMessageDisposition !== undefined || taskMessageAccepted(ctx, active.taskId)) return;
              throw new Error('Agent message draft disappeared before activation');
            }
            await sendAgentMessageRecord(ctx, outbox, activated);
            return;
          }
        }
      } catch (err) {
        if (!canPublishAgentMessage(ctx, active)) return;
        ctx.host.clearMessageCompletion(active.taskId);
        // Never leak a journal/marker or message-delivery error into `pump`'s
        // runtime-boundary catch; fail closed through the retryable semantic boundary.
        await commitOrRetrySemanticTerminal(
          ctx,
          active,
          semanticFailPlan(
            ctx,
            active,
            failureReason ?? refusalReason ?? `failed to deliver the required Agent message: ${errorMessage(err)}`,
            false,
          ),
        );
        return;
      }
    }
  }
  await commitOrRetrySemanticTerminal(
    ctx,
    active,
    failureReason !== undefined
      ? semanticFailPlan(ctx, active, failureReason, false)
      : successfulCompletionPlan(ctx, active, finalOutput, outcome.document),
    beforePersistFailure,
  );
  return;
}

async function resolveStagedResult(
  ctx: TaskRunnerContext,
  active: ActiveTask,
): Promise<{ deliver: true; document?: unknown; failure?: ResultReplyFailure } | { deliver: false }> {
  const selection = active.terminalProjection;
  if (selection?.mode !== 'result-document') return { deliver: true };
  const context = ctx.resultContextByTask.get(active.taskId);
  const submitAttempted = context?.submitAttempted === true;
  const record = context?.staged;
  const resultContract = active.resultContract ?? context?.resultContract
    ?? Object.freeze({ contract: selection.contract, schema: selection.schema });
  revokeAgentResultContext(ctx, active.taskId);
  if (ctx.tasks.get(active.taskId) !== active || taskTearingDown(ctx, active.taskId)) return { deliver: false };
  if (record === undefined) {
    const empty = submitAttempted ? undefined : validateResultOutcome(resultContract, {});
    if (empty?.ok === true) return { deliver: true, document: empty.canonical };
    if (active.messageRequirement !== undefined) return { deliver: true, failure: 'required-reply-result-missing' };
    await commitOrRetrySemanticTerminal(
      ctx,
      active,
      semanticFailPlan(
        ctx,
        active,
        `${RESULT_NOT_SUBMITTED_REASON_PREFIX}: the offer requires result contract ${resultContract.contract}, but the runtime ended its turn without a staged ${AGENT_RESULT_TOOL_NAME} outcome`,
        false,
      ),
    );
    return { deliver: false };
  }
  if (record.contract !== resultContract.contract || record.tenantId !== ctx.deps.tenantId
    || record.agentRef.agentId !== active.agentRef.agentId
    || record.agentRef.profileRevision !== active.agentRef.profileRevision) {
    if (active.messageRequirement !== undefined) return { deliver: true, failure: 'required-reply-result-unreadable' };
    await commitOrRetrySemanticTerminal(
      ctx,
      active,
      semanticFailPlan(ctx, active, `${RESULT_UNREADABLE_REASON_PREFIX}: the staged result does not belong to this task's contract and Agent`, false),
    );
    return { deliver: false };
  }
  return { deliver: true, document: record.outcome };
}

export async function publishSuccessfulCompletion(ctx: TaskRunnerContext, active: ActiveTask, finalOutput: string, document?: unknown): Promise<void> {
  await settleSemanticTerminal(ctx, active, successfulCompletionPlan(ctx, active, finalOutput, document));
}

export async function sendArtifact(ctx: TaskRunnerContext, active: ActiveTask, name: string, contentType: string): Promise<void> {
  const opened = await openArtifact(active.workspaceDir, name);
  if (!opened.ok) {
    reportArtifactError(ctx, active, name, opened.reason);
    return;
  }

  let bytes: Buffer;
  try {
    const limits = ctx.deps.artifactLimits ?? DEFAULT_ARTIFACT_LIMITS;
    const remaining = limits.maxTaskBytes - (active.artifactBytesSoFar ?? 0);
    bytes = await readArtifactBytes(opened.handle, Math.min(limits.maxFileBytes, remaining),
      active.blobAbort.signal, count => { active.artifactBytesSoFar = (active.artifactBytesSoFar ?? 0) + count; });
  } catch (err) {
    reportArtifactError(ctx, active, name, `failed to read artifact "${name}": ${errorMessage(err)}`);
    return;
  } finally {
    await opened.handle.close().catch(() => {});
  }

  if (ctx.tasks.get(active.taskId) !== active || active.blobAbort.signal.aborted || taskTearingDown(ctx, active.taskId)) return;
  const sealedTasks = ctx.deps.sealedTasks;
  if (sealedTasks?.sealsOutput(active.taskId)) {
    // #654 decision 12b: a sealed task's artifact is sealed inline content.
    // It is never uploaded as a plaintext blob.
    const inline = bytes.toString('base64');
    if (Buffer.byteLength(inline, 'utf8') > SEALED_SPLIT_TABLE['task.artifact'].limits.inline) {
      reportArtifactError(ctx, active, name, `artifact "${name}" is over the sealed inline limit and was not sent`);
      return;
    }
    try {
      const sealed = await sealedTasks.sealArtifact(active.taskId, { name, contentType, inline });
      if (ctx.tasks.get(active.taskId) !== active || active.blobAbort.signal.aborted || taskTearingDown(ctx, active.taskId)) return;
      if (sealed === undefined) reportArtifactError(ctx, active, name, `artifact "${name}" was not sent: no sealing key`);
      else ctx.deps.send(sealed);
    } catch (err) {
      reportArtifactError(ctx, active, name, `failed to seal artifact "${name}": ${errorMessage(err)}`);
    }
    return;
  }
  if (bytes.length <= MAX_INLINE_ARTIFACT_BYTES) {
    const inline = bytes.toString('base64');
    if (new TextEncoder().encode(inline).length <= MAX_INLINE_ARTIFACT_BYTES) {
      ctx.deps.send(createEnvelope('task.artifact', { name, contentType, inline }, { taskId: active.taskId }));
      return;
    }
  }

  try {
    const blobRef: BlobRef = await ctx.deps.blobClient.uploadArtifact(bytes, contentType, {
      signal: active.blobAbort.signal,
    });
    if (ctx.tasks.get(active.taskId) !== active || active.blobAbort.signal.aborted || taskTearingDown(ctx, active.taskId)) return;
    ctx.deps.send(createEnvelope('task.artifact', { name, contentType, blobRef }, { taskId: active.taskId }));
  } catch (err) {
    reportArtifactError(ctx, active, name, `failed to upload artifact "${name}": ${errorMessage(err)}`);
  }
}

export function reportArtifactError(ctx: TaskRunnerContext, active: ActiveTask, name: string, reason: string): void {
  if (active.blobAbort.signal.aborted || taskTearingDown(ctx, active.taskId)) return;
  // The name and reason go to the task's own progress stream; stderr is a
  // service log and gets sizes only (issue #395).
  console.error(
    `[byok/client] artifact for task ${active.taskId} dropped: nameBytes=${Buffer.byteLength(name, 'utf8')} reasonBytes=${Buffer.byteLength(reason, 'utf8')}`,
  );
  active.batcher.push({ type: 'error', message: reason });
}

function noteToolReminder(ctx: TaskRunnerContext, active: ActiveTask, event: Extract<AgentEvent, { type: 'tool_use' }>): void {
  const input = event.input !== null && typeof event.input === 'object' && !Array.isArray(event.input)
    ? event.input as Record<string, unknown> : {};
  const call = { toolName: event.tool, input, cwd: active.workspaceDir, ...(event.mcp === undefined ? {} : { mcp: event.mcp }) };
  const risk = classifyToolCall(call, active.workspaceDir, undefined, active.toolAuthorization.rules);
  const identity = { taskId: active.taskId, toolName: call.toolName,
    ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }) };
  try {
    if (risk.level === 'normal') {
      if (risk.suppressedReasons !== undefined && risk.suppressedReasons.length > 0) {
        ctx.deps.onToolAuthorizationDecision?.(Object.freeze({
          ...identity, decision: 'allow', authorization: risk.authorization, reasons: Object.freeze([]),
          suppressedReasons: risk.suppressedReasons,
        }));
      }
      return;
    }
    ctx.deps.onToolReminder?.(Object.freeze({
      ...identity,
      reasons: risk.reasons, authorization: risk.authorization, summary: describeHighRiskToolCall(call, risk.reasons, risk.authorization),
    }));
  } catch (error) {
    console.error(`[byok/client] tool authorization observer failed for task ${active.taskId}: ${errorMessage(error)}`);
  }
}
