// `TaskRunner` inbound wire envelope routing.
import type { Envelope } from '@byok-sdk/protocol';
import { handleAgentMessageDisposition } from './agent-message.js';
import { handleApprove, handleReject } from './approvals.js';
import type { TaskRunnerContext } from './context.js';
import { handleCancel, handleSteer, refuseSteer } from './lifecycle.js';
import { OfferAdmissionTiming } from './offer-admission-timing.js';
import { declineOfferMissingCapabilities } from './offer-admission.js';
import { handleOffer, handleSealedOffer } from './offer.js';
import { trackOffer } from './support.js';

export async function handleEnvelope(ctx: TaskRunnerContext, envelope: Envelope): Promise<void> {
  switch (envelope.type) {
    case 'task.offer': {
      const admission = new OfferAdmissionTiming();
      // The receiver half of the gates: checked on the wire payload, before
      // a sealed offer is opened. #654: a sealed offer that cannot be opened
      // is declined, not dropped, so the task does not wait for a timeout.
      if (await declineOfferMissingCapabilities(ctx, envelope, admission)) return;
      await trackOffer(ctx, envelope.payload.sealing === undefined
        ? handleOffer(ctx, envelope.task_id, envelope.payload, admission)
        : handleSealedOffer(ctx, envelope, admission));
      return;
    }
    case 'task.cancel':
      await handleCancel(ctx, envelope.task_id, envelope.payload.reason);
      return;
    case 'task.steer': {
      const taskId = envelope.task_id;
      if (envelope.payload.sealed !== undefined) {
        // #654: a sealed steer that cannot be opened is dropped.
        if (ctx.deps.sealedTasks === undefined) {
          console.error(
            `[byok/client] inbound sealed task.steer for task ${taskId} rejected: this daemon does not open sealed task input — acked without retry; this envelope should have been gated server-side`,
          );
          return;
        }
        // A steer for a task that is not active is refused unopened: the
        // refusal names the steer by id and carries no content.
        if (!ctx.tasks.has(taskId)) {
          await refuseSteer(ctx, taskId, envelope.id, 'task_not_active');
          return;
        }
        await ctx.deps.sealedTasks.applySteer(envelope, (text, images) => handleSteer(ctx, taskId, envelope.id, text, images));
        return;
      }
      // #654 §6.2: a task that seals its input takes no plaintext steer.
      if (ctx.deps.sealedTasks?.sealsInput(taskId)) {
        console.error(`[byok/client] plaintext task.steer for task ${taskId} dropped: the task seals its input`);
        return;
      }
      await handleSteer(ctx, taskId, envelope.id, envelope.payload.text, envelope.payload.images);
      return;
    }
    case 'task.approve':
      await handleApprove(ctx, envelope.task_id, envelope.payload.approvalId, 'wire');
      return;
    case 'task.reject':
      await handleReject(ctx, envelope.task_id, envelope.payload.reason, envelope.payload.approvalId, 'wire');
      return;
    case 'agent.message.disposition':
      await handleAgentMessageDisposition(ctx, envelope.task_id, envelope.payload);
      return;
    default:
      return; // conn.* and daemon->server-only types are handled elsewhere / not applicable
  }
}
