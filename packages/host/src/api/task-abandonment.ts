import type { ByokCloud } from '../cloud.js';
import type { ControlPlanePrincipal, TenantId } from '@byok-sdk/kernel';
import { ByokCloudError } from '@byok-sdk/store';
import { TASK_ABANDON_CAUSES, isTaskAbandonCause } from '@byok-sdk/store/internal';
import { type CloudRootStores, tenantStoresFor } from '@byok-sdk/store';
import { parseCanonicalTerminalReceipt } from '../terminal-result.js';

interface Dependencies {
  root: CloudRootStores;
  controlPlane: (tenant: TenantId) => ControlPlanePrincipal;
}

export function createTaskAbandonmentApi({ root, controlPlane }: Dependencies): Pick<ByokCloud,
  'abandonTask'
> {
  return {
    async abandonTask(tenant, taskId, cause) {
      if (!isTaskAbandonCause(cause)) {
        throw new ByokCloudError(
          'coordination_input_invalid',
          `Task abandon cause ${JSON.stringify(cause)} is not one of ${TASK_ABANDON_CAUSES.join(', ')}.`,
        );
      }
      const stores = tenantStoresFor(controlPlane(tenant), root);
      const attempt = await stores.cancellations.abandon({
        taskId,
        cause,
        parseTerminalReceipt: parseCanonicalTerminalReceipt,
      });
      if (attempt === undefined) {
        throw new ByokCloudError('task_not_found', `Task ${taskId} was not found for this tenant.`);
      }
      return attempt;
    },
  };
}
