import type { TenantId } from '@byok-sdk/kernel';
import type { MaintenanceReport } from '@byok-sdk/store';
import type { AgentHomeProjectionReadback, Envelope, MessageType } from '@byok-sdk/wire';
import type { InboundRefusalReason } from './refusals.js';

/** A message of a device whose write is committed. */
export interface InboundCommitted {
  readonly tenantId: TenantId;
  readonly deviceId: string;
  readonly envelope: Envelope;
}

/** A message that the Host refused. `envelopeId` and `type` are what the device said, so they prove nothing. */
export interface InboundRefused {
  readonly tenantId: TenantId;
  readonly deviceId: string;
  readonly envelopeId: string;
  readonly type: MessageType;
  readonly reason: InboundRefusalReason;
}

/**
 * Hears what a Host did, after it did it. Each method runs within the request, so it returns fast. It decides
 * nothing: an error that it throws is dropped.
 */
export interface ByokCloudObserver {
  /** Not told about a message that only repeats an earlier one. */
  onInboundCommitted(input: InboundCommitted): void;
  onInboundRefused?(input: InboundRefused): void;
  /** Also told when the device repeats its answer. */
  onAgentHomeProjectionCompleted?(readback: AgentHomeProjectionReadback): void;
  onMaintenance?(report: MaintenanceReport): void;
}
