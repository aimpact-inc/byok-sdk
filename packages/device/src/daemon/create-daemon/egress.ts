import type { AgentReliableEgressRecord } from '../agent-egress-spool.js';
import { createEnvelope } from '@byok-sdk/wire';
import { AgentContentReceiptPayloadSchema } from '@byok-sdk/wire/internal';
import type { AgentEgressReliablePayload } from '@byok-sdk/wire';
import type { DaemonScope } from './scope.js';

/** Reliable Agent egress dispatch (#926). */

export function dispatchReliableRecord(daemonScope: DaemonScope, record: AgentReliableEgressRecord): void {
  const { daemonState, reliableEnvelopes } = daemonScope;
  if (record.sessionRef === undefined) {
    daemonState.agentEgress.noteTransportDrop('invalid_envelope');
    return;
  }
  // With no connection the append stays durable; every session open sends it
  // again (`start-connection.ts`). It is never republished through
  // latest-value activity.
  if (daemonState.connection === undefined) return;
  const envelope = reliableEnvelopes.get(record) ?? (record.wireType === 'agent.egress.reliable'
    ? createEnvelope('agent.egress.reliable', {
        agentRef: record.agentRef,
        sessionRef: record.sessionRef,
        policyRevision: record.policyRevision,
        eventId: record.eventId,
        cursor: record.cursor,
        payload: record.payload as AgentEgressReliablePayload['payload'],
        contentHash: record.payloadHash,
        byteCount: record.byteCount,
      }, {
        ...(record.taskId === undefined ? {} : { taskId: record.taskId }),
        sessionRef: record.sessionRef,
      })
    : createEnvelope(
        'agent.content.receipt',
        AgentContentReceiptPayloadSchema.parse(record.payload),
        {
          ...(record.taskId === undefined ? {} : { taskId: record.taskId }),
          sessionRef: record.sessionRef,
        },
      ));
  reliableEnvelopes.set(record, envelope);
  daemonState.connection.send(envelope);
}
