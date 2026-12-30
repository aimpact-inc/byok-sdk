import { type AttemptId, type Digest, type Report, type TenantId, digest } from '@byok-sdk/kernel';
import { sha256Hex } from '@byok-sdk/kernel/internal';
import type { RowChange, RunStore } from '@byok-sdk/store';
import { stableJson } from '@byok-sdk/store/internal';
import { type Envelope, decodeEnvelope, encodeEnvelope } from '@byok-sdk/wire';

const AREA = 'attempt.terminal';

/** The message with which a device ended an attempt. A sealed one keeps its sealed member, which a member opens. */
export interface DeviceTerminal {
  readonly envelope: Extract<Envelope, { type: 'task.complete' | 'task.fail' | 'task.decline' | 'task.cancelled' }>;
  readonly recordedAt: string;
}

export function isTerminal(envelope: Envelope): envelope is DeviceTerminal['envelope'] {
  return envelope.type === 'task.complete' || envelope.type === 'task.fail'
    || envelope.type === 'task.decline' || envelope.type === 'task.cancelled';
}

/** The message with which the device ended the attempt, with its result. `null` before that, and after the run was forgotten. */
export async function readTerminal(store: RunStore, tenant: TenantId, attempt: AttemptId): Promise<DeviceTerminal | null> {
  const row = await store.loadRow(tenant, AREA, attempt);
  if (row === null || row.value === '') return null;
  const { recordedAt, envelope } = JSON.parse(row.value) as { readonly recordedAt: string; readonly envelope: string };
  const terminal = decodeEnvelope(envelope);
  if (!isTerminal(terminal)) throw new Error(`The terminal of attempt ${attempt} is a ${terminal.type}`);
  return { envelope: terminal, recordedAt };
}

export function terminalRow(attempt: AttemptId, terminal: DeviceTerminal): RowChange {
  const body = JSON.stringify({ recordedAt: terminal.recordedAt, envelope: encodeEnvelope(terminal.envelope) });
  return { area: AREA, key: attempt, expected: null, body };
}

export async function forgottenTerminalRow(store: RunStore, tenant: TenantId, attempt: AttemptId): Promise<RowChange | null> {
  const row = await store.loadRow(tenant, AREA, attempt);
  return row === null ? null : { area: AREA, key: attempt, expected: row.revision, body: '' };
}

/** What stays of a result when the content of the run goes. */
function digestOf(result: object): Digest {
  return digest(`sha256:${sha256Hex(stableJson(result))}`);
}

/** What the kernel learns from the message. A sealed text stands there as its MAC. */
export function reportOf(envelope: DeviceTerminal['envelope']): Report {
  switch (envelope.type) {
    case 'task.complete': {
      if (envelope.payload.sealed !== undefined) {
        return {
          kind: 'completed',
          result: digestOf({ kind: 'sealed', contentMac: envelope.payload.sealed.contentMac }),
        };
      }
      return {
        kind: 'completed',
        result: digestOf({
          kind: 'plain',
          summary: envelope.payload.summary,
          ...(envelope.payload.finalMessage === undefined ? {} : { finalMessage: envelope.payload.finalMessage }),
          ...(envelope.payload.document === undefined ? {} : { document: envelope.payload.document }),
        }),
      };
    }
    case 'task.fail': {
      if (envelope.payload.recovery !== undefined) {
        return { kind: 'interrupted' };
      }
      if (envelope.payload.sealed !== undefined) {
        return {
          kind: 'failed',
          reason: envelope.payload.sealed.contentMac,
          retryable: envelope.payload.retryable ?? true,
        };
      }
      return {
        kind: 'failed',
        reason: envelope.payload.reason,
        retryable: envelope.payload.retryable ?? true,
      };
    }
    case 'task.decline': {
      if (envelope.payload.sealed !== undefined) {
        return {
          kind: 'declined',
          reason: envelope.payload.code ?? envelope.payload.sealed.contentMac,
          retryable: envelope.payload.retryable ?? false,
        };
      }
      return {
        kind: 'declined',
        reason: envelope.payload.reason,
        retryable: envelope.payload.retryable ?? false,
      };
    }
    case 'task.cancelled':
      return { kind: 'cancelled' };
  }
}
