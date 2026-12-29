/** The Host side of the activity bridge domain (`src/bridge/domains/activity.ts`). */
import { BotError } from '@byok-sdk/bot-collaboration/next';
import { type AttemptId, attemptId } from '@byok-sdk/kernel';
import type { ActivityMethods } from '../../bridge/domains/activity.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { runLocalCommitUnderPhoneFence } from '../connect/commit-fence.ts';
import type { HostDomain } from '../domains.ts';
import type { PermissionsController } from '../permissions/domain.ts';
import type { AttemptWatch } from './live.ts';

export interface ActivityDomainDeps {
  readonly live: Pick<AttemptWatch, 'cards' | 'card' | 'decide' | 'of'>;
  readonly permissions: Pick<PermissionsController, 'allowTool'>;
}

const APPROVE = 'activity.approve needs { taskId: string, approvalId: string, always?: boolean }';
const REJECT = 'activity.reject needs { taskId: string, approvalId: string, reason?: string }';

/** The fields of a call of the window. Any other field is refused. */
function fieldsOf(params: unknown, names: readonly string[], needs: string): Readonly<Record<string, unknown>> {
  if (typeof params !== 'object' || params === null || Object.keys(params).some(name => !names.includes(name))) {
    throw new BridgeError('invalid_params', needs);
  }
  return { ...params };
}

function idOf(value: unknown, needs: string): string {
  if (typeof value !== 'string' || value === '') throw new BridgeError('invalid_params', needs);
  return value;
}

function taskOf(value: unknown, needs: string): AttemptId {
  const id = idOf(value, needs);
  try {
    return attemptId(id);
  } catch {
    throw new BridgeError('invalid_params', needs);
  }
}

/** A task that works for no turn of the owner does not exist for the window. */
async function known<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (error) {
    throw error instanceof BotError && error.code === 'not_found' ? new BridgeError('invalid_params', 'There is no such task') : error;
  }
}

export function createActivityDomain({ live, permissions }: ActivityDomainDeps): HostDomain<ActivityMethods> {
  return {
    handlers: {
      'activity.cards': () => live.cards(),
      'activity.card': async params => {
        const needs = 'activity.card needs { taskId: string }';
        return known(live.card(taskOf(fieldsOf(params, ['taskId'], needs).taskId, needs)));
      },
      'activity.approve': async params => {
        const { taskId, approvalId, always } = fieldsOf(params, ['taskId', 'approvalId', 'always'], APPROVE);
        const [task, approval] = [taskOf(taskId, APPROVE), idOf(approvalId, APPROVE)];
        if (always !== undefined && typeof always !== 'boolean') throw new BridgeError('invalid_params', APPROVE);
        // Asked before the answer, because nothing waits after it.
        const tool = always ? live.of(task).approvals.find(waiting => waiting.approvalId === approval)?.tool : undefined;
        if (always && !tool) throw new BridgeError('invalid_params', 'Only a tool that Settings, Permissions knows can be allowed for good');
        await known(runLocalCommitUnderPhoneFence(() => live.decide(task, approval, { decision: 'approve' })));
        if (tool) {
          const saved = await permissions.allowTool(tool.server, tool.tool);
          if (!saved.ok) throw new Error(saved.message);
        }
        return null;
      },
      'activity.reject': async params => {
        const { taskId, approvalId, reason } = fieldsOf(params, ['taskId', 'approvalId', 'reason'], REJECT);
        const [task, approval] = [taskOf(taskId, REJECT), idOf(approvalId, REJECT)];
        if (reason !== undefined && typeof reason !== 'string') throw new BridgeError('invalid_params', REJECT);
        await known(runLocalCommitUnderPhoneFence(() => live.decide(task, approval, { decision: 'reject', ...(reason === undefined ? {} : { reason }) })));
        return null;
      },
    },
  };
}
