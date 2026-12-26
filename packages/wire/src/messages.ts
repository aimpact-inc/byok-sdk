import { ProviderProvisioningAvailablePayloadSchema } from './provider-provisioning.js';
import { E2eeKeyPackageAvailablePayloadSchema } from './e2ee-member.js';
import { ConnHelloPayloadSchema } from './messages-conn.js';
import { TaskOfferPayloadSchema } from './messages-task-offer.js';
import {
  AgentContentReadPayloadSchema,
  AgentContentReceiptPayloadSchema,
  AgentEgressAckPayloadSchema,
  AgentEgressReliablePayloadSchema,
  AgentHomeProjectionPayloadSchema,
  AgentInputPreparationPayloadSchema,
  AgentMemoryIntentAvailablePayloadSchema,
  AgentMessageDispositionPayloadSchema,
  AgentMessageDraftPayloadSchema,
  AgentMessagePublishPayloadSchema,
} from './messages-agent.js';
import {
  TaskApprovalResolvedPayloadSchema,
  TaskApprovePayloadSchema,
  TaskArtifactPayloadSchema,
  TaskAwaitApprovalPayloadSchema,
  TaskCancelPayloadSchema,
  TaskClaimPayloadSchema,
  TaskDeclinePayloadSchema,
  TaskProgressPayloadSchema,
  TaskRejectPayloadSchema,
  TaskStartedPayloadSchema,
  TaskSteerPayloadSchema,
  TaskSteerRefusedPayloadSchema,
} from './messages-task-lifecycle.js';
import {
  TaskCancelledPayloadSchema,
  TaskCompletePayloadSchema,
  TaskFailPayloadSchema,
} from './messages-task-terminal.js';

// ---------------------------------------------------------------------------
// registry — single source of truth mapping message type -> payload schema
// ---------------------------------------------------------------------------

/**
 * Each value is written `X as typeof X`. The assertion is type-only (no
 * runtime code). It makes declaration emit name each schema (`typeof X`)
 * instead of copying its full type, which keeps the published `.d.ts` small.
 * Every new entry follows this rule. Entries are grouped by direction.
 */
export const MESSAGE_PAYLOAD_SCHEMAS = {
  'conn.hello': ConnHelloPayloadSchema as typeof ConnHelloPayloadSchema,
  'task.offer': TaskOfferPayloadSchema as typeof TaskOfferPayloadSchema,
  'agent.egress.ack': AgentEgressAckPayloadSchema as typeof AgentEgressAckPayloadSchema,
  'agent.message.disposition': AgentMessageDispositionPayloadSchema as typeof AgentMessageDispositionPayloadSchema,
  'agent.content.read': AgentContentReadPayloadSchema as typeof AgentContentReadPayloadSchema,
  'agent.home.projection': AgentHomeProjectionPayloadSchema as typeof AgentHomeProjectionPayloadSchema,
  'agent.input.preparation': AgentInputPreparationPayloadSchema as typeof AgentInputPreparationPayloadSchema,
  'provider.provisioning.available': ProviderProvisioningAvailablePayloadSchema as typeof ProviderProvisioningAvailablePayloadSchema,
  'agent.memory.intent.available': AgentMemoryIntentAvailablePayloadSchema as typeof AgentMemoryIntentAvailablePayloadSchema,
  'task.approve': TaskApprovePayloadSchema as typeof TaskApprovePayloadSchema,
  'task.reject': TaskRejectPayloadSchema as typeof TaskRejectPayloadSchema,
  'task.cancel': TaskCancelPayloadSchema as typeof TaskCancelPayloadSchema,
  'task.steer': TaskSteerPayloadSchema as typeof TaskSteerPayloadSchema,
  'e2ee.key_package.available': E2eeKeyPackageAvailablePayloadSchema as typeof E2eeKeyPackageAvailablePayloadSchema,
  'task.claim': TaskClaimPayloadSchema as typeof TaskClaimPayloadSchema,
  'task.started': TaskStartedPayloadSchema as typeof TaskStartedPayloadSchema,
  'task.decline': TaskDeclinePayloadSchema as typeof TaskDeclinePayloadSchema,
  'task.progress': TaskProgressPayloadSchema as typeof TaskProgressPayloadSchema,
  'task.artifact': TaskArtifactPayloadSchema as typeof TaskArtifactPayloadSchema,
  'task.await_approval': TaskAwaitApprovalPayloadSchema as typeof TaskAwaitApprovalPayloadSchema,
  'task.complete': TaskCompletePayloadSchema as typeof TaskCompletePayloadSchema,
  'task.fail': TaskFailPayloadSchema as typeof TaskFailPayloadSchema,
  'task.cancelled': TaskCancelledPayloadSchema as typeof TaskCancelledPayloadSchema,
  'task.approval_resolved': TaskApprovalResolvedPayloadSchema as typeof TaskApprovalResolvedPayloadSchema,
  'task.steer_refused': TaskSteerRefusedPayloadSchema as typeof TaskSteerRefusedPayloadSchema,
  'agent.egress.reliable': AgentEgressReliablePayloadSchema as typeof AgentEgressReliablePayloadSchema,
  'agent.message.draft': AgentMessageDraftPayloadSchema as typeof AgentMessageDraftPayloadSchema,
  'agent.message.publish': AgentMessagePublishPayloadSchema as typeof AgentMessagePublishPayloadSchema,
  'agent.content.receipt': AgentContentReceiptPayloadSchema as typeof AgentContentReceiptPayloadSchema,
} as const;

export type MessageType = keyof typeof MESSAGE_PAYLOAD_SCHEMAS;

export const MESSAGE_TYPES = Object.keys(MESSAGE_PAYLOAD_SCHEMAS) as MessageType[];

/**
 * Message types the server sends to the daemon. Used by {@link EnvelopeSchema}
 * (`envelope.ts`) to decide which branches require envelope `seq` (M1
 * redelivery cursor).
 */
export const SERVER_TO_DAEMON_TYPES = [
  'task.offer',
  'agent.egress.ack',
  'agent.message.disposition',
  'agent.content.read',
  'agent.home.projection',
  'agent.input.preparation',
  'provider.provisioning.available',
  'agent.memory.intent.available',
  'task.approve',
  'task.reject',
  'task.cancel',
  'task.steer',
  'e2ee.key_package.available',
] as const satisfies readonly MessageType[];

/**
 * Message types the daemon sends to the server — the flip side of
 * {@link SERVER_TO_DAEMON_TYPES}. `conn.hello` is deliberately excluded: the
 * inbound gate handles a bearer-authenticated `conn.hello` as a capability
 * snapshot on its own, before the type-allow check.
 *
 * Used by `handleInboundEnvelope` (`@byok-sdk/cloud`'s `inbound.ts`) as the
 * type-allow gate for every inbound `POST /byok/messages` envelope (finding
 * P2): a `type` outside this set — a server -> daemon type arriving inbound,
 * or anything unrecognized — is rejected before it's dispatched to any
 * handler or counted `accepted` on the `/byok/messages` wire.
 */
export const DAEMON_TO_SERVER_TYPES = [
  'task.claim',
  'task.started',
  'task.decline',
  'task.progress',
  'task.artifact',
  'task.await_approval',
  'task.complete',
  'task.fail',
  'task.cancelled',
  'task.approval_resolved',
  'task.steer_refused',
  'agent.egress.reliable',
  'agent.message.draft',
  'agent.message.publish',
  'agent.content.receipt',
] as const satisfies readonly MessageType[];
