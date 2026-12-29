/** What a device puts before every run of an agent. One row for each agent on a device: a newer text replaces the older one. */
import type { InstallationId, TenantId } from '@byok-sdk/kernel';
import { ByokCloudError, DEVICE_PLACES, DEVICE_ROW_AREAS, type ExtensionRowStore, type RowChange, type RunStore, type Versioned, tellExtensionRow } from '@byok-sdk/store';
import type { AgentHomeProjectionCompletionRequest, AgentHomeProjectionPayload, AgentHomeProjectionReadback } from '@byok-sdk/wire';
import { compareProjectionOrder } from '@byok-sdk/wire/internal';
import {
  type AgentHomeProjectionReceiptInput,
  receiptMatchesAgentHomeProjection,
  sameAgentHomeProjectionRequest,
  statusInputMatchesAgentHomeProjection,
} from '../agent-home-projections.js';
import { sameAgentRef } from '../agent-message-disposition.js';
import { FORGOTTEN, readRow, untilWritten } from './rows.js';

export const [HOMES] = DEVICE_ROW_AREAS;

interface Record {
  readonly request: AgentHomeProjectionPayload;
  readonly at: string;
  readonly completion?: { readonly outcome: AgentHomeProjectionCompletionRequest['outcome']; readonly at: string };
}

const keyOf = (installation: InstallationId, agentId: string): string => JSON.stringify([installation, agentId]);

function change(installation: InstallationId, expected: number | null, record: Record): RowChange {
  return {
    area: HOMES,
    key: keyOf(installation, record.request.agentRef.agentId),
    expected,
    body: JSON.stringify(record),
    places: [{ index: DEVICE_PLACES, group: installation, at: 0n }],
  };
}

export async function loadHome(store: ExtensionRowStore, tenant: TenantId, key: string): Promise<Versioned<Record> | null> {
  const row = await readRow<Record>(store, tenant, HOMES, key);
  // The device was revoked. Another registration of its id starts again.
  return row === null || row.value === 'forgotten' ? null : { revision: row.revision, value: row.value };
}

function readback(tenant: TenantId, installation: InstallationId, { request, completion }: Record): AgentHomeProjectionReadback {
  return {
    tenantId: tenant,
    deviceId: installation,
    requestId: request.requestId,
    agentRef: request.agentRef,
    projectionHash: request.projectionHash,
    ...(completion === undefined ? { status: 'pending' } : { status: completion.outcome, completedAt: completion.at }),
  };
}

/** The same request again changes nothing. A text that is older than the stored one is refused, because it would replace a newer one. */
export function projectHome(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  request: AgentHomeProjectionPayload,
  at: string,
): Promise<AgentHomeProjectionReadback> {
  return untilWritten(async () => {
    const key = keyOf(installation, request.agentRef.agentId);
    const row = await store.loadRow(tenant, HOMES, key);
    const stored = await loadHome(store, tenant, key);
    if (stored !== null && stored.value.request.requestId === request.requestId) {
      if (sameAgentHomeProjectionRequest(request, stored.value.request)) return readback(tenant, installation, stored.value);
      throw new ByokCloudError(
        'agent_home_projection_request_conflict',
        `Agent-home projection request ${request.requestId} already exists with a different immutable desired body.`,
      );
    }
    if (stored !== null && compareProjectionOrder(request, stored.value.request) < 0) {
      throw new ByokCloudError(
        'agent_home_projection_request_conflict',
        `Agent-home projection request ${request.requestId} is older than the text that agent ${request.agentRef.agentId} has.`,
      );
    }
    const record: Record = { request, at };
    await tellExtensionRow(store, tenant, installation, change(installation, row?.revision ?? null, record), { version: request.requestId });
    return readback(tenant, installation, record);
  });
}

export async function homeProjection(
  store: ExtensionRowStore,
  tenant: TenantId,
  installation: InstallationId,
  input: AgentHomeProjectionReceiptInput,
): Promise<AgentHomeProjectionReadback | undefined> {
  const stored = await loadHome(store, tenant, keyOf(installation, input.agentRef.agentId));
  if (stored === null || !isAbout(stored.value, input)) return undefined;
  if (!statusInputMatchesAgentHomeProjection(stored.value.request, input)) {
    throw new ByokCloudError(
      'agent_home_projection_request_conflict',
      `Agent-home projection request ${input.requestId} does not match its immutable desired fact.`,
    );
  }
  return readback(tenant, installation, stored.value);
}

/** Stores the first answer of the device. A replaced request is not found any more. */
export function completeHomeProjection(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  receipt: AgentHomeProjectionCompletionRequest,
  at: string,
): Promise<AgentHomeProjectionReadback> {
  return untilWritten(async () => {
    const stored = await loadHome(store, tenant, keyOf(installation, receipt.agentRef.agentId));
    if (stored === null || !isAbout(stored.value, receipt)) {
      throw new ByokCloudError(
        'agent_home_projection_request_not_found',
        `Agent-home projection request ${receipt.requestId} was not found for this device.`,
      );
    }
    const { request, completion } = stored.value;
    if (!receiptMatchesAgentHomeProjection(request, receipt)) {
      throw new ByokCloudError(
        'agent_home_projection_receipt_mismatch',
        `Agent-home projection completion ${receipt.requestId} does not exactly match its desired fact.`,
      );
    }
    if (completion !== undefined) {
      if (completion.outcome === receipt.outcome) return readback(tenant, installation, stored.value);
      throw new ByokCloudError(
        'agent_home_projection_completion_conflict',
        `Agent-home projection request ${receipt.requestId} already has a different terminal completion.`,
      );
    }
    const record: Record = { ...stored.value, completion: { outcome: receipt.outcome, at } };
    await store.writeRows(tenant, { rows: [change(installation, stored.revision, record)] });
    return readback(tenant, installation, record);
  });
}

function isAbout({ request }: Record, input: { readonly requestId: string; readonly agentRef: AgentHomeProjectionPayload['agentRef'] }): boolean {
  return request.requestId === input.requestId && sameAgentRef(request.agentRef, input.agentRef);
}

/** Empties every row that hangs on a device. After an error, a repetition continues. */
export async function forgetDeviceRows(store: ExtensionRowStore, tenant: TenantId, installation: InstallationId): Promise<void> {
  for (const area of DEVICE_ROW_AREAS) {
    for (;;) {
      const [place] = await store.places(tenant, area, DEVICE_PLACES, installation, { limit: 1 });
      if (place === undefined) break;
      await untilWritten(async () => {
        const row = await store.loadRow(tenant, area, place.key);
        if (row === null) throw new Error(`Place ${area}/${place.key} has no row`);
        await store.writeRows(tenant, { rows: [{ area, key: place.key, expected: row.revision, body: FORGOTTEN }] });
      });
    }
  }
}
