import type { AttemptId, TenantId } from '@byok-sdk/kernel';
import type { Attempt } from '@byok-sdk/kernel/attempt';
import {
  type ExtensionRowStore,
  RUN_STORE_MAX_CONFLICTS,
  type RowCheck,
  RunNotFoundError,
  type RunStore,
  StoreConflictError,
  type Versioned,
} from '@byok-sdk/store';
import { RUN_ATTEMPT_EXTENSION_AREA } from '@byok-sdk/store/internal';
import type { AgentRef, Envelope } from '@byok-sdk/wire';

export type PayloadOf<T extends Envelope['type']> = Extract<Envelope, { type: T }>['payload'];

/** The body of a row that let go of its content. */
export const FORGOTTEN = '';

/** `forgotten` has a row without content, so that nothing new takes its place. */
export async function readRow<T>(
  store: ExtensionRowStore,
  tenant: TenantId,
  area: string,
  key: string,
): Promise<Versioned<T | 'forgotten'> | null> {
  const row = await store.loadRow(tenant, area, key);
  return row === null
    ? null
    : { revision: row.revision, value: row.value === FORGOTTEN ? 'forgotten' : JSON.parse(row.value) as T };
}

/** Reads and decides again after a lost race. */
export async function untilWritten<T>(write: () => Promise<T>): Promise<T> {
  for (let lost = 1; ; lost += 1) {
    try {
      return await write();
    } catch (error) {
      if (!(error instanceof StoreConflictError) || lost === RUN_STORE_MAX_CONFLICTS) throw error;
    }
  }
}

/** An attempt, and the check that it is still in this state when something about it is written. */
export async function loadAttempt(
  store: RunStore,
  tenant: TenantId,
  id: AttemptId,
): Promise<{ readonly attempt: Attempt; readonly unchanged: RowCheck }> {
  const row = await store.loadAttempt(tenant, id);
  if (row === null) throw new RunNotFoundError(id);
  return { attempt: row.value, unchanged: { area: RUN_ATTEMPT_EXTENSION_AREA, key: id, revision: row.revision } };
}

export function sameAgentRef(expected: AgentRef, actual: AgentRef | undefined): boolean {
  return actual?.agentId === expected.agentId && actual.profileRevision === expected.profileRevision;
}

/** The key of what an agent on a device has under an id of its own. */
export function agentKey(installation: string, { agentId, profileRevision }: AgentRef, id: string): string {
  return JSON.stringify([installation, agentId, profileRevision, id]);
}
