/**
 * What an agent reports beside its runs: reliable events, and the answers to content reads. Each is
 * stored once, in the commit that tells the device so. A repetition is answered again.
 */
import type { InstallationId, TenantId } from '@byok-sdk/kernel';
import { type Applied, ByokCloudError, type ExtensionRowStore, type RowChange, type RunStore, tellExtensionRow } from '@byok-sdk/store';
import type { AgentContentReceiptPayload, AgentEgressAckPayload, AgentEgressReliablePayload, AgentRef } from '@byok-sdk/wire';
import {
  AGENT_CONTENT_ARTIFACT_READ_CAPABILITY,
  AGENT_CONTENT_TRANSCRIPT_READ_CAPABILITY,
  AGENT_CONTENT_WORKSPACE_READ_CAPABILITY,
} from '@byok-sdk/wire/internal';
import { type PayloadOf, agentKey, readRow, sameAgentRef, untilWritten } from './rows.js';

export const EGRESS = 'agent-egress';
export const CONTENT_READS = 'content-reads';
/** The message that tells of the answer. The question has its request id as the version. */
export const ACK = 'ack';

type ContentRead = PayloadOf<'agent.content.read'>;

export interface EgressRecord {
  readonly payload: AgentEgressReliablePayload;
  readonly receiptId: string;
  readonly recordedAt: string;
}

export interface ContentRecord {
  readonly digest: string;
  readonly at: string;
  /** Goes when the answer is there. */
  readonly request?: ContentRead;
  readonly receipt?: AgentContentReceiptPayload;
  readonly receivedAt?: string;
}

/** What a device needs to answer a read of this kind. */
export function contentReadCapability(surface: AgentContentReceiptPayload['surface']): string {
  switch (surface) {
    case 'workspace':
      return AGENT_CONTENT_WORKSPACE_READ_CAPABILITY;
    case 'transcript':
      return AGENT_CONTENT_TRANSCRIPT_READ_CAPABILITY;
    case 'artifact':
      return AGENT_CONTENT_ARTIFACT_READ_CAPABILITY;
  }
}

function isSameEvent(a: AgentEgressReliablePayload, b: AgentEgressReliablePayload): boolean {
  return sameAgentRef(a.agentRef, b.agentRef)
    && a.sessionRef === b.sessionRef
    && a.policyRevision === b.policyRevision
    && a.eventId === b.eventId
    && a.cursor === b.cursor
    && a.contentHash === b.contentHash
    && a.byteCount === b.byteCount
    && JSON.stringify(a.payload) === JSON.stringify(b.payload);
}

/** The answer repeats everything about the question that a permission can hang on. */
function isAnswerTo(request: ContentRead, receipt: AgentContentReceiptPayload): boolean {
  return request.requestId === receipt.requestId
    && request.surface === receipt.surface
    && request.actor.kind === receipt.actor.kind
    && request.actor.id === receipt.actor.id
    && sameAgentRef(request.agentRef, receipt.agentRef)
    && request.sessionRef === receipt.sessionRef
    && request.runtime === receipt.runtime
    && request.cwd === receipt.cwd
    && request.policyRevision === receipt.policyRevision
    && request.target === receipt.target
    && request.mimeType === receipt.mimeType
    && request.decodeAs === receipt.decodeAs;
}

/** The row whose content a stored message is about. No row of these areas is emptied. */
export async function loadReport<T>(store: ExtensionRowStore, tenant: TenantId, area: string, key: string): Promise<T | null> {
  const row = await readRow<T>(store, tenant, area, key);
  if (row?.value === 'forgotten') throw new Error(`Row ${area}/${key} has no body`);
  return row === null ? null : row.value as T;
}

export function ackOf(payload: AgentEgressReliablePayload | AgentContentReceiptPayload, receiptId: string): AgentEgressAckPayload {
  const { agentRef, sessionRef, policyRevision, eventId, cursor } = payload;
  return { agentRef, sessionRef, policyRevision, eventId, cursor, receiptId };
}

/** Another event under the same id is a `conflict`. */
export function recordEgress(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  payload: AgentEgressReliablePayload,
  at: string,
): Promise<Applied | 'conflict'> {
  return untilWritten(async () => {
    const key = agentKey(installation, payload.agentRef, payload.eventId);
    const stored = await loadReport<EgressRecord>(store, tenant, EGRESS, key);
    if (stored !== null) {
      if (!isSameEvent(stored.payload, payload)) return 'conflict';
      await tellAgain(store, tenant, installation, EGRESS, key);
      return 'replayed';
    }
    const record: EgressRecord = { payload, receiptId: crypto.randomUUID(), recordedAt: at };
    await tellExtensionRow(
      store, tenant, installation, { area: EGRESS, key, expected: null, body: JSON.stringify(record) }, { version: ACK },
    );
    return 'committed';
  });
}

export function egress(
  store: ExtensionRowStore,
  tenant: TenantId,
  installation: InstallationId,
  agentRef: AgentRef,
  eventId: string,
): Promise<EgressRecord | null> {
  return loadReport(store, tenant, EGRESS, agentKey(installation, agentRef, eventId));
}

export function readContent(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  request: ContentRead,
  digest: string,
  at: string,
): Promise<Applied> {
  return untilWritten(async () => {
    const key = agentKey(installation, request.agentRef, request.requestId);
    const stored = await loadReport<ContentRecord>(store, tenant, CONTENT_READS, key);
    if (stored !== null) {
      if (stored.digest === digest) return 'replayed';
      throw new ByokCloudError(
        'agent_content_request_mismatch',
        `Request ${request.requestId} already exists with a different immutable content-read body.`,
      );
    }
    await tellExtensionRow(store, tenant, installation, contentRow(key, null, { digest, at, request }), { version: request.requestId });
    return 'committed';
  });
}

export function completeContentRead(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  receipt: AgentContentReceiptPayload,
  at: string,
): Promise<Applied | 'unknown' | 'mismatch' | 'conflict'> {
  return untilWritten(async () => {
    const key = agentKey(installation, receipt.agentRef, receipt.requestId);
    const row = await readRow<ContentRecord>(store, tenant, CONTENT_READS, key);
    if (row === null || row.value === 'forgotten') return 'unknown';
    const { request, ...rest } = row.value;
    if (rest.receipt !== undefined) {
      if (JSON.stringify(rest.receipt) !== JSON.stringify(receipt)) return 'conflict';
      await tellAgain(store, tenant, installation, CONTENT_READS, key);
      return 'replayed';
    }
    if (request === undefined) throw new Error(`Content read ${key} has neither a question nor an answer`);
    if (!isAnswerTo(request, receipt)) return 'mismatch';
    await tellExtensionRow(
      store, tenant, installation, contentRow(key, row.revision, { ...rest, receipt, receivedAt: at }), { version: ACK },
    );
    return 'committed';
  });
}

function contentRow(key: string, expected: number | null, record: ContentRecord): RowChange {
  return { area: CONTENT_READS, key, expected, body: JSON.stringify(record) };
}

/** The first message can be gone, because the device acknowledged it and then lost what it knew. */
function tellAgain(store: RunStore, tenant: TenantId, installation: InstallationId, area: string, key: string): Promise<void> {
  return store.commit(tenant, { runs: [], checks: [], rows: [], mail: { installation, mail: { area, key, version: ACK } } });
}
