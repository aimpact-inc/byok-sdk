import type { ByokCloud, ByokCloudOptions, EnqueuedAgentControl } from '../cloud.js';
import { requiredReceiverCapabilities } from '@byok-sdk/wire';
import type { ControlPlanePrincipal, TenantId } from '@byok-sdk/kernel';
import {
  AgentHomeProjectionPayloadSchema,
  AgentInputPreparationPayloadSchema,
  type AgentRef,
  type Envelope,
  createEnvelope,
} from '@byok-sdk/wire';
import { AgentContentReadPayloadSchema } from '@byok-sdk/wire/internal';
import { ByokCloudError } from '@byok-sdk/store';
import { agentHomeProjectionRequestKey, sameAgentHomeProjectionRequest } from '../agent-home-projections.js';
import { inputPreparationRequestKey, sameInputPreparationRequest } from '../input-preparations.js';
import { agentReliabilityKey } from '../offer-identity.js';
import { type CloudRootStores, tenantStoresFor } from '@byok-sdk/store';

interface Dependencies {
  root: CloudRootStores;
  controlPlane: (tenant: TenantId) => ControlPlanePrincipal;
  options: ByokCloudOptions;
  assertAgentCapabilities: (tenant: TenantId, deviceId: string, required: readonly string[]) => Promise<void>;
  enqueueAgentControlEnvelope: (tenant: TenantId, deviceId: string, messageId: string, buildEnvelope: (seq: number) => Envelope) => Promise<EnqueuedAgentControl>;
  agentControlEnvelopeId: (domain: string, tenant: TenantId, deviceId: string, agentRef: AgentRef, logicalRequestId: string) => Promise<string>;
  getAgentHomeProjectionStatus: ByokCloud['getAgentHomeProjectionStatus'];
  getInputPreparationStatus: ByokCloud['getInputPreparationStatus'];
}

export function createAgentControlsApi({
  root,
  controlPlane,
  options,
  assertAgentCapabilities,
  enqueueAgentControlEnvelope,
  agentControlEnvelopeId,
  getAgentHomeProjectionStatus,
  getInputPreparationStatus,
}: Dependencies): Pick<ByokCloud,
  | 'enqueueAgentContentRead'
  | 'enqueueAgentHomeProjection'
  | 'enqueueInputPreparation'
> {
  return {
    async enqueueAgentContentRead(tenant, deviceId, input) {
      const payload = AgentContentReadPayloadSchema.parse(input.payload);
      await assertAgentCapabilities(tenant, deviceId, requiredReceiverCapabilities('agent.content.read', payload));
      const stores = tenantStoresFor(controlPlane(tenant), root);
      const persisted = await stores.receipts.record({
        key: agentReliabilityKey('agent-content-request', deviceId, payload.agentRef, payload.requestId),
        body: JSON.stringify(payload),
      });
      if (!persisted.created && persisted.receipt.body !== JSON.stringify(payload)) {
        throw new ByokCloudError(
          'agent_content_request_mismatch',
          `Request ${payload.requestId} already exists with a different immutable content-read body.`,
        );
      }
      const messageId = await agentControlEnvelopeId(
        'byok:agent-content-read',
        tenant,
        deviceId,
        payload.agentRef,
        payload.requestId,
      );
      const control = await enqueueAgentControlEnvelope(tenant, deviceId, messageId, (seq) =>
        createEnvelope('agent.content.read', payload, { id: messageId, seq }),
      );
      if (
        control.envelope.type !== 'agent.content.read' ||
        JSON.stringify(control.envelope.payload) !== JSON.stringify(payload)
      ) {
        throw new ByokCloudError(
          'agent_content_request_mismatch',
          `Request ${payload.requestId} already exists with a different immutable content-read body.`,
        );
      }
      return control;
    },

    async enqueueAgentHomeProjection(tenant, deviceId, input) {
      // Validate the bounded opaque request before durable capability admission
      // or receipt/mailbox allocation. A malformed control can therefore never
      // leave an immutable desired fact or delivery row behind.
      const payload = AgentHomeProjectionPayloadSchema.parse(input);
      await assertAgentCapabilities(tenant, deviceId, requiredReceiverCapabilities('agent.home.projection', payload));
      const stores = tenantStoresFor(controlPlane(tenant), root);
      const requestBody = JSON.stringify(payload);
      const persisted = await stores.receipts.record({
        key: agentHomeProjectionRequestKey(deviceId, payload.agentRef, payload.requestId),
        body: requestBody,
      });
      const persistedPayload = AgentHomeProjectionPayloadSchema.parse(JSON.parse(persisted.receipt.body));
      if (!sameAgentHomeProjectionRequest(payload, persistedPayload)) {
        throw new ByokCloudError(
          'agent_home_projection_request_conflict',
          `Agent-home projection request ${payload.requestId} already exists with a different immutable desired body.`,
        );
      }
      const messageId = await agentControlEnvelopeId(
        'byok:agent-home-projection',
        tenant,
        deviceId,
        payload.agentRef,
        payload.requestId,
      );
      const control = await enqueueAgentControlEnvelope(tenant, deviceId, messageId, (seq) =>
        createEnvelope('agent.home.projection', payload, { id: messageId, seq }),
      );
      if (
        control.envelope.type !== 'agent.home.projection' ||
        !sameAgentHomeProjectionRequest(payload, control.envelope.payload)
      ) {
        throw new ByokCloudError(
          'agent_home_projection_request_conflict',
          `Mailbox request ${payload.requestId} does not match its immutable Agent-home projection fact.`,
        );
      }
      const status = await getAgentHomeProjectionStatus(tenant, deviceId, {
        requestId: payload.requestId,
        agentRef: payload.agentRef,
        projectionHash: payload.projectionHash,
      });
      if (status === undefined) {
        throw new ByokCloudError(
          'agent_home_projection_receipt_invalid',
          `Agent-home projection request ${payload.requestId} disappeared after durable allocation.`,
        );
      }
      return { ...control, status };
    },

    async enqueueInputPreparation(tenant, deviceId, input) {
      // Validate the strict control body BEFORE durable capability admission or
      // any receipt/mailbox allocation, so a malformed request can never leave
      // an immutable desired fact or a delivery row behind.
      const payload = AgentInputPreparationPayloadSchema.parse(input);
      await assertAgentCapabilities(tenant, deviceId, requiredReceiverCapabilities('agent.input.preparation', payload));
      const stores = tenantStoresFor(controlPlane(tenant), root);
      const requestBody = JSON.stringify(payload);
      const persisted = await stores.receipts.record({
        key: inputPreparationRequestKey(deviceId, payload.agentRef, payload.requestId),
        body: requestBody,
      });
      const persistedPayload = AgentInputPreparationPayloadSchema.parse(JSON.parse(persisted.receipt.body));
      if (!sameInputPreparationRequest(payload, persistedPayload)) {
        throw new ByokCloudError(
          'input_preparation_request_conflict',
          `Input-preparation request ${payload.requestId} already exists with a different immutable desired body.`,
        );
      }
      // The mailbox message id is DERIVED from the logical request identity, so
      // a retried enqueue under the same requestId reuses the existing row
      // instead of appending a second delivery of the same desired fact.
      const messageId = await agentControlEnvelopeId(
        'byok:agent-input-preparation',
        tenant,
        deviceId,
        payload.agentRef,
        payload.requestId,
      );
      const control = await enqueueAgentControlEnvelope(tenant, deviceId, messageId, (seq) =>
        createEnvelope('agent.input.preparation', payload, { id: messageId, seq }),
      );
      if (
        control.envelope.type !== 'agent.input.preparation' ||
        !sameInputPreparationRequest(payload, control.envelope.payload)
      ) {
        throw new ByokCloudError(
          'input_preparation_request_conflict',
          `Mailbox request ${payload.requestId} does not match its immutable input-preparation fact.`,
        );
      }
      const status = await getInputPreparationStatus(tenant, deviceId, {
        requestId: payload.requestId,
        agentRef: payload.agentRef,
      });
      if (status === undefined) {
        throw new ByokCloudError(
          'input_preparation_receipt_invalid',
          `Input-preparation request ${payload.requestId} disappeared after durable allocation.`,
        );
      }
      return { ...control, status };
    },
  };
}
