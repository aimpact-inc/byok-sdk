import type { AttemptId, TenantId } from '@byok-sdk/kernel';
import type { RowChange, RunStore } from '@byok-sdk/store';
import { type Envelope, decodeEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import type { DeviceTerminal } from '../terminal-result.js';

const AREA = 'attempt.terminal';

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
