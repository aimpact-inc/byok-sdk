/** What a device counts and freezes before a run is offered. A request and its answer are written once. */
import type { InstallationId, TenantId } from '@byok-sdk/kernel';
import { type ExtensionRowStore, ByokCloudError, type RowChange, type RunStore, type Versioned, tellExtensionRow } from '@byok-sdk/store';
import { DEVICE_PLACES, DEVICE_ROW_AREAS } from '@byok-sdk/store/internal';
import {
  type AgentInputPreparationPayload,
  AgentInputPreparationPayloadSchema,
  type AgentRef,
  type InputPreparationCompletionRequest,
  type InputPreparationReadback,
} from '@byok-sdk/wire';
import { FORGOTTEN, agentKey, readRow, untilWritten } from './rows.js';

export const [, PREPARATIONS] = DEVICE_ROW_AREAS;
const PAGE = 64;

interface Record {
  readonly request: AgentInputPreparationPayload;
  readonly at: string;
  readonly completion?: InputPreparationCompletionRequest;
  readonly completedAt?: string;
}

/** The row wakes at the time from which its content is kept, see {@link prunePreparations}. */
function change(installation: InstallationId, expected: number | null, record: Record): RowChange {
  return {
    area: PREPARATIONS,
    key: agentKey(installation, record.request.agentRef, record.request.requestId),
    expected,
    wake: BigInt(Date.parse(record.completedAt ?? record.at)),
    body: JSON.stringify(record),
    places: [{ index: DEVICE_PLACES, group: installation, at: 0n }],
  };
}

/** `null` also for a forgotten one: its request id is used up. */
export async function loadPreparation(store: ExtensionRowStore, tenant: TenantId, key: string): Promise<Versioned<Record> | null> {
  const row = await readRow<Record>(store, tenant, PREPARATIONS, key);
  return row === null || row.value === 'forgotten' ? null : { revision: row.revision, value: row.value };
}

function readback(tenant: TenantId, installation: InstallationId, { request, completion, completedAt }: Record): InputPreparationReadback {
  const { requestId, agentRef, profileId, policyRevision } = request;
  const common = { tenantId: tenant, deviceId: installation, requestId, agentRef, profileId, policyRevision } as const;
  if (completion === undefined || completedAt === undefined) return { ...common, status: 'pending' };
  return completion.outcome === 'prepared'
    ? { ...common, completedAt, status: 'prepared', receipt: completion.receipt }
    : { ...common, completedAt, status: 'rejected', reason: completion.reason };
}

/** The whole request counts, so that a used id cannot come to mean another model, context or deadline. */
function isSameRequest(a: AgentInputPreparationPayload, b: AgentInputPreparationPayload): boolean {
  // The schema puts the keys in one order.
  const text = (request: AgentInputPreparationPayload) => JSON.stringify(AgentInputPreparationPayloadSchema.parse(request));
  return text(a) === text(b);
}

/** The same request again changes nothing. */
export function prepareInput(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  request: AgentInputPreparationPayload,
  at: string,
): Promise<InputPreparationReadback> {
  return untilWritten(async () => {
    const row = await readRow<Record>(store, tenant, PREPARATIONS, agentKey(installation, request.agentRef, request.requestId));
    if (row !== null) {
      if (row.value !== 'forgotten' && isSameRequest(request, row.value.request)) {
        return readback(tenant, installation, row.value);
      }
      throw new ByokCloudError(
        'input_preparation_request_conflict',
        `Input-preparation request ${request.requestId} already exists with a different immutable desired body.`,
      );
    }
    const record: Record = { request, at };
    await tellExtensionRow(store, tenant, installation, change(installation, null, record), { version: request.requestId });
    return readback(tenant, installation, record);
  });
}

export async function inputPreparation(
  store: ExtensionRowStore,
  tenant: TenantId,
  installation: InstallationId,
  agentRef: AgentRef,
  requestId: string,
): Promise<InputPreparationReadback | undefined> {
  const stored = await loadPreparation(store, tenant, agentKey(installation, agentRef, requestId));
  return stored === null ? undefined : readback(tenant, installation, stored.value);
}

export function completeInputPreparation(
  store: ExtensionRowStore,
  tenant: TenantId,
  installation: InstallationId,
  receipt: InputPreparationCompletionRequest,
  at: string,
  follow: (readback: InputPreparationReadback) => Promise<readonly RowChange[]> = async () => [],
): Promise<InputPreparationReadback> {
  return untilWritten(async () => {
    const stored = await loadPreparation(store, tenant, agentKey(installation, receipt.agentRef, receipt.requestId));
    if (stored === null) {
      throw new ByokCloudError(
        'input_preparation_request_not_found',
        `Input-preparation request ${receipt.requestId} was not found for this device.`,
      );
    }
    const { profileId, policyRevision } = stored.value.request;
    if (receipt.profileId !== profileId || receipt.policyRevision !== policyRevision) {
      throw new ByokCloudError(
        'input_preparation_receipt_mismatch',
        `Input-preparation completion ${receipt.requestId} does not exactly match its desired fact.`,
      );
    }
    if (stored.value.completion !== undefined) {
      if (JSON.stringify(stored.value.completion) === JSON.stringify(receipt)) return readback(tenant, installation, stored.value);
      throw new ByokCloudError(
        'input_preparation_completion_conflict',
        `Input-preparation request ${receipt.requestId} already has a different terminal completion.`,
      );
    }
    const record: Record = { ...stored.value, completion: receipt, completedAt: at };
    const value = readback(tenant, installation, record);
    const followed = await follow(value);
    await store.writeRows(tenant, { rows: [change(installation, stored.revision, record), ...followed] });
    return value;
  });
}

/** Empties what was asked or answered last at `until` or before, in all tenants. */
export async function prunePreparations(store: ExtensionRowStore, until: bigint): Promise<void> {
  for (;;) {
    const page = await store.wakingRows(PREPARATIONS, until, { limit: PAGE });
    if (page.length === 0) return;
    for (const { tenantId, key } of page) {
      await untilWritten(async () => {
        const stored = await loadPreparation(store, tenantId, key);
        // An answer came in between, and the row waits again.
        if (stored === null || BigInt(Date.parse(stored.value.completedAt ?? stored.value.at)) > until) return;
        await store.writeRows(tenantId, { rows: [{ area: PREPARATIONS, key, expected: stored.revision, body: FORGOTTEN }] });
      });
    }
  }
}
