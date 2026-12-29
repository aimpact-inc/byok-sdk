import type { ControlPlanePrincipal, TenantId, Verdict } from '@byok-sdk/kernel';
import { createEnvelope, decodeEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import { uuidFromSha256 } from '@byok-sdk/wire/internal';
import type { ByokCloud, ByokCloudOptions, EnqueuedAgentControl, RejectTaskOptions } from '../cloud.js';
import { ByokCloudError } from '@byok-sdk/store';
import { type PendingApproval, StaleApprovalError } from '@byok-sdk/store';
import { materializeEnvelope } from './enqueue.js';
import type { TaskAttempt } from '@byok-sdk/store';
import { type CloudRootStores, tenantStoresFor } from '@byok-sdk/store';
import { parseCanonicalTerminalReceipt } from '../terminal-result.js';

interface Dependencies {
  root: CloudRootStores;
  controlPlane: (tenant: TenantId) => ControlPlanePrincipal;
  options: ByokCloudOptions;
}

export function createApprovalsApi({
  root,
  controlPlane,
  options,
}: Dependencies): Pick<ByokCloud, 'approveTask' | 'rejectTask'> {
  async function approvalDecisionMessageId(
    tenant: TenantId,
    taskId: string,
    attempt: TaskAttempt,
    pending: PendingApproval,
    verdict: Verdict,
  ): Promise<string> {
    return uuidFromSha256(
      await options.crypto.sha256(
        new TextEncoder().encode(
          JSON.stringify({
            domain: 'byok:approval-decision',
            tenant,
            taskId,
            deviceId: attempt.deviceId,
            ownerDeviceId: attempt.ownerDeviceId,
            agentRef: attempt.agentRef,
            requestSourceEnvelopeId: pending.sourceEnvelopeId,
            requestRevision: pending.revision,
            decision: verdict.decision,
          }),
        ),
      ),
    );
  }

  async function resolveApproval(
    tenant: TenantId,
    taskId: string,
    verdict: Verdict,
    opts: RejectTaskOptions | undefined,
  ): Promise<EnqueuedAgentControl | undefined> {
    const stores = tenantStoresFor(controlPlane(tenant), root);
    const decided = await stores.approvals.decide({
      taskId,
      ...(opts?.approvalId === undefined ? {} : { approvalId: opts.approvalId }),
      verdict,
      parseTerminalReceipt: parseCanonicalTerminalReceipt,
      deriveMessageId: (pending, attempt) =>
        approvalDecisionMessageId(tenant, taskId, attempt, pending, verdict),
      materialize: async (seq, messageId, approvalId, chosen) => {
        const envelope =
          chosen.decision === 'approve'
            ? createEnvelope('task.approve', { approvalId }, { id: messageId, taskId, seq })
            : createEnvelope(
                'task.reject',
                {
                  approvalId,
                  ...(chosen.reason === undefined ? {} : { reason: chosen.reason }),
                },
                { id: messageId, taskId, seq },
              );
        return materializeEnvelope(encodeEnvelope(envelope), options.crypto);
      },
    });

    switch (decided.outcome) {
      case 'not_found':
        throw new ByokCloudError('task_not_found', `Task ${taskId} was not found for this tenant.`);
      case 'stale':
        throw new StaleApprovalError(taskId, decided.requestedApprovalId, decided.currentApprovalId);
      case 'refused':
        if (decided.refusal === 'Conflict') {
          throw new ByokCloudError(
            'coordination_input_invalid',
            `Task ${taskId} already has a conflicting approval decision.`,
          );
        }
        throw new ByokCloudError(
          'task_not_awaiting_approval',
          `Task ${taskId} has no pending approval to ${verdict.decision} (${decided.refusal}).`,
        );
      case 'replayed_local':
        // Device already resolved this head approval locally with matching
        // decision polarity; per ADR-0019 §4, replay without enqueueing mail.
        return undefined;
      case 'committed':
      case 'replayed': {
        if (decided.message === undefined) return undefined;
        const envelope = decodeEnvelope(decided.message.body);
        if (envelope.seq !== decided.message.seq) {
          throw new ByokCloudError(
            'mailbox_seq_mismatch',
            `Mailbox stored approval seq ${String(envelope.seq)} at row ${decided.message.seq}.`,
          );
        }
        return { seq: decided.message.seq, envelope };
      }
    }
  }

  return {
    approveTask(tenant, taskId, opts) {
      return resolveApproval(tenant, taskId, { decision: 'approve' }, opts);
    },

    rejectTask(tenant, taskId, opts) {
      return resolveApproval(
        tenant,
        taskId,
        {
          decision: 'reject',
          ...(opts?.reason === undefined ? {} : { reason: opts.reason }),
        },
        opts,
      );
    },
  };
}
