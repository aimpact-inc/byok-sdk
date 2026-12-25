import type { ByokCloud, ByokCloudOptions } from '../cloud.js';
import { type ControlPlanePrincipal, type TenantId } from '@byok-sdk/core';
import { createEnvelope, decodeEnvelope, encodeEnvelope } from '@byok-sdk/protocol';
import { materializeEnvelope } from './enqueue.js';
import { ByokCloudError } from '../errors.js';
import { isTaskRedactionTombstone } from '../task-redaction.js';
import { tenantStoresFor, type CloudRootStores } from '../tenant-stores.js';
import { parseCanonicalTerminalReceipt } from '../terminal-result.js';

interface Dependencies {
  root: CloudRootStores;
  controlPlane: (tenant: TenantId) => ControlPlanePrincipal;
  options: ByokCloudOptions;
}

export function createTaskCancellationApi({ root, controlPlane, options }: Dependencies): Pick<ByokCloud,
  'cancelTask'
> {
  return {
    async cancelTask(tenant, taskId, reason, cancelOptions) {
      const stores = tenantStoresFor(controlPlane(tenant), root);
      const proposedMessageId = options.crypto.randomUuid();
      const mutation = await stores.cancellations.request({
        taskId,
        proposedMessageId,
        ...(reason === undefined ? {} : { reason }),
        ...(cancelOptions?.ifUnclaimed === true ? { ifUnclaimed: true as const } : {}),
        parseTerminalReceipt: parseCanonicalTerminalReceipt,
        materialize: async (seq, messageId) => {
          const envelope = createEnvelope('task.cancel', reason === undefined ? {} : { reason }, {
            id: messageId,
            taskId,
            seq,
          });
          const body = encodeEnvelope(envelope);
          return materializeEnvelope(body, options.crypto);
        },
      });
      if (mutation === undefined) {
        throw new ByokCloudError('task_not_found', `Task ${taskId} was not found for this tenant.`);
      }
      if (mutation.refusal === 'AlreadySettled') {
        throw new ByokCloudError('task_already_settled', `Task ${taskId} is already settled and cannot be cancelled.`);
      }
      // A redacted task keeps its cancellation row with a tombstone body.
      if (mutation.message !== undefined && !isTaskRedactionTombstone(mutation.message.body)) {
        const envelope = decodeEnvelope(mutation.message.body);
        if (envelope.seq !== mutation.message.seq || envelope.type !== 'task.cancel') {
          throw new ByokCloudError(
            'mailbox_seq_mismatch',
            `Mailbox stored cancellation seq ${String(envelope.seq)} at row ${mutation.message.seq}.`,
          );
        }
      }
      return mutation.attempt;
    },
  };
}
