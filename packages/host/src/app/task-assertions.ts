import { type TenantId, attemptId, installationId } from '@byok-sdk/kernel';
import { admits_calls } from '@byok-sdk/kernel/attempt';
import { ByokCloudError } from '@byok-sdk/store';
import type { AuthenticatedTaskAssertion } from '../device-assertion-auth.js';
import {
  HostMcpTaskAssertionError,
  type TaskAssertionAuthority,
  type VerifyHostMcpTaskAssertionInput,
  assertToolsetOffered,
  authenticateTask,
} from '../task-assertion.js';
import { sameAgentRef } from '../runs/rows.js';
import type { AppOptions } from './app.js';

/** Whose task assertions a Host checks, see {@link AppOptions.taskContext}. */
export interface TaskAssertionContext {
  /** Only its devices can call a tool, and only for its own runs. */
  readonly tenant: TenantId;
  /**
   * Refuses what was issued at this time or before, in ms since 1970. It is for a
   * `deviceAssertionReplay` that forgets the used ids at a restart.
   */
  readonly issuedAfterMs?: number;
}

type Options = Pick<AppOptions, 'taskContext' | 'instanceProductId' | 'deviceAssertionReplay' | 'runs' | 'stores' | 'crypto' | 'clock' | 'signal'>;

export type VerifyTaskAssertion = (input: VerifyHostMcpTaskAssertionInput) => Promise<AuthenticatedTaskAssertion>;

/** @throws {ByokCloudError} when the Host cannot check assertions with these options. */
export function taskAssertionVerifier(options: Options): VerifyTaskAssertion {
  const { taskContext, instanceProductId, deviceAssertionReplay, signal } = options;
  if (taskContext === undefined) return async () => { throw disabled(); };
  if (instanceProductId === undefined || deviceAssertionReplay === undefined) {
    throw new ByokCloudError('coordination_input_invalid', 'taskContext needs instanceProductId and deviceAssertionReplay.');
  }
  const authority = {
    tenant: taskContext.tenant,
    productId: instanceProductId,
    devices: options.stores.devices,
    crypto: options.crypto,
    clock: options.clock,
    replay: deviceAssertionReplay,
    ...(taskContext.issuedAfterMs === undefined ? {} : { serverStartedAtMs: taskContext.issuedAfterMs }),
  };
  return async (input) => {
    if (signal?.aborted === true) throw disabled();
    return assertAtWork(options, authority, input, await authenticateTask(authority, input));
  };
}

/** The attempt runs now on the device that signed, for this Agent, and its offer has the toolset. */
async function assertAtWork(
  { runs }: Options,
  { tenant }: Pick<TaskAssertionAuthority, 'tenant'>,
  input: VerifyHostMcpTaskAssertionInput,
  authenticated: AuthenticatedTaskAssertion,
): Promise<AuthenticatedTaskAssertion> {
  const { taskId, agentRef, device } = authenticated;
  const inactive = () => new HostMcpTaskAssertionError('task_inactive', `Task ${taskId} is not at work for this device and Agent.`);
  // No attempt has such an id, and the store cannot look for it.
  if (taskId.includes('\0')) throw inactive();
  const id = attemptId(taskId);
  const offer = await runs.offer(tenant, id);
  // Last, so that a cancellation or an end that came in the meantime wins.
  const attempt = await runs.attempt(tenant, id);
  if (offer === null || attempt === null || !admits_calls(attempt, installationId(device.deviceId)).admitted
    || !sameAgentRef(offer.agentRef, agentRef)) {
    throw inactive();
  }
  assertToolsetOffered(input, authenticated, offer);
  return authenticated;
}

function disabled(): HostMcpTaskAssertionError {
  return new HostMcpTaskAssertionError('task_context_disabled', 'This Host does not check task assertions, or it stops.');
}
