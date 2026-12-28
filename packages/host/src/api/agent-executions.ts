import type { ByokCloud, ByokCloudOptions, EnqueuedOffer } from '../cloud.js';
import type { TenantId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import {
  AgentExecutionInputSchema,
  SealedAgentExecutionInputSchema,
  type AgentExecutionInput,
  type SealedAgentExecutionInput,
} from '../agent-execution.js';
import { ByokCloudError } from '@byok-sdk/store';
import { assertProviderProfileModelOverride, refuseSealedFields, type EnqueuePaths } from './enqueue.js';

interface Dependencies {
  options: ByokCloudOptions;
  resolveOfferPayload: EnqueuePaths['resolveOfferPayload'];
  enqueueTaskEnvelope: EnqueuePaths['enqueueTaskEnvelope'];
  resolveAgentMessageOfferBody: EnqueuePaths['resolveAgentMessageOfferBody'];
}

export function createAgentExecutionsApi({
  options,
  resolveOfferPayload,
  enqueueTaskEnvelope,
  resolveAgentMessageOfferBody,
}: Dependencies): Pick<ByokCloud,
  | 'submitAgentExecution'
  | 'submitSealedAgentExecution'
> {
  async function submitAgentExecution(
    tenant: TenantId, input: AgentExecutionInput,
  ): Promise<EnqueuedOffer> {
    refuseSealedFields((input as { payload?: unknown } | undefined)?.payload, ['sealing', 'sealed'], 'submitSealedAgentExecution');
    assertProviderProfileModelOverride(input?.payload);
    return submitExecution(tenant, AgentExecutionInputSchema.parse(input));
  }

  async function submitSealedAgentExecution(
    tenant: TenantId, input: SealedAgentExecutionInput,
  ): Promise<EnqueuedOffer> {
    assertProviderProfileModelOverride(input?.payload);
    return submitExecution(tenant, SealedAgentExecutionInputSchema.parse(input));
  }

  /** One fresh Agent execution on the plaintext or the sealed lane; `validated` is the lane's parsed input. */
  async function submitExecution(
    tenant: TenantId,
    validated: AgentExecutionInput | SealedAgentExecutionInput,
  ): Promise<EnqueuedOffer> {
    const { deviceId, payload: requested } = validated;
    // A task that seals its message needs `consumeSealed` instead; resolveAgentMessageOfferBody checks it.
    const sealsMessage = requested.sealing?.categories.includes('agent-message') === true;
    if (requested.messageEgress !== undefined && !sealsMessage && typeof options.agentMessage?.consume !== 'function') {
      throw new ByokCloudError('agent_message_consumer_missing', 'Agent execution with messageEgress requires a registered Agent message consumer.');
    }
    const agentMessageOfferBody = resolveAgentMessageOfferBody(requested, validated.agentMessageContext);
    const payload = await resolveOfferPayload(tenant, deviceId, requested, validated.taskId);
    return enqueueTaskEnvelope(
      tenant,
      deviceId,
      validated.taskId,
      payload.agentRef,
      (taskId, seq, messageId) => createEnvelope('task.offer', payload, { id: messageId, taskId, seq }),
      agentMessageOfferBody,
    );
  }

  return { submitAgentExecution, submitSealedAgentExecution };
}
