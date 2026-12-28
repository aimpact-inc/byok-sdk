import type { AgentEgressRecord, AgentEgressStore } from '../ports.js';
import { type TenantId } from '@byok-sdk/kernel';
import { tenantKey } from '@byok-sdk/kernel/internal';
import type { Clock } from '../../stores.js';

type AgentRef = AgentEgressRecord['payload']['agentRef'];

function recordKey(tenant: TenantId, deviceId: string, agentRef: AgentRef, eventId: string): string {
  return tenantKey(tenant, JSON.stringify([deviceId, agentRef.agentId, agentRef.profileRevision, eventId]));
}

/** Agent egress facts of this process; a restart loses them. Duplicate event ids return, never overwrite, the first receipt. */
export class ProcessLocalAgentEgressStore implements AgentEgressStore {
  readonly #records = new Map<string, AgentEgressRecord>();
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async record(
    tenant: TenantId,
    input: Omit<AgentEgressRecord, 'tenantId' | 'recordedAt'>,
  ): Promise<{ readonly record: AgentEgressRecord; readonly created: boolean }> {
    const key = recordKey(tenant, input.deviceId, input.payload.agentRef, input.payload.eventId);
    const existing = this.#records.get(key);
    if (existing !== undefined) return { record: existing, created: false };
    const record: AgentEgressRecord = {
      tenantId: tenant,
      deviceId: input.deviceId,
      payload: input.payload,
      receiptId: input.receiptId,
      recordedAt: this.#clock.now().toISOString(),
    };
    this.#records.set(key, record);
    return { record, created: true };
  }

  async get(
    tenant: TenantId,
    deviceId: string,
    agentRef: AgentRef,
    eventId: string,
  ): Promise<AgentEgressRecord | undefined> {
    return this.#records.get(recordKey(tenant, deviceId, agentRef, eventId));
  }
}
