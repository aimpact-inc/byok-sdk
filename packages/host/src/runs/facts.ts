import type { AttemptId, Change, TenantId } from '@byok-sdk/kernel';
import type { RowChange, RunStore } from '@byok-sdk/store';
import type { Envelope, RuntimeCapabilities } from '@byok-sdk/wire';

const AREA = 'attempt.facts';

/** What the Host records beside the state of an attempt. Each fact is written once, in the commit that it describes. */
export interface AttemptFacts {
  readonly offeredAt: string;
  readonly claimedAt?: string;
  readonly terminalAt?: string;
  /** What the claiming adapter said about itself. The steer gate reads it. */
  readonly capabilities?: RuntimeCapabilities;
}

export async function readFacts(store: RunStore, tenant: TenantId, attempt: AttemptId): Promise<AttemptFacts | null> {
  const row = await store.loadRow(tenant, AREA, attempt);
  return row === null ? null : JSON.parse(row.value) as AttemptFacts;
}

/** The facts that follow from the changes of one commit. `said` is the message of the device that caused it. */
export async function factRows(
  store: RunStore,
  tenant: TenantId,
  changes: readonly Change[],
  said: Envelope | undefined,
  at: string,
): Promise<readonly RowChange[]> {
  const rows: RowChange[] = [];
  for (const { attempt, started } of changes) {
    if (started !== null) {
      rows.push({ area: AREA, key: started.id, expected: null, body: JSON.stringify({ offeredAt: at } satisfies AttemptFacts) });
    }
    const phase = attempt?.phase.phase;
    if (attempt === null || (phase !== 'claimed' && phase !== 'settled')) continue;
    const row = await store.loadRow(tenant, AREA, attempt.id);
    if (row === null) throw new Error(`Attempt ${attempt.id} has no facts`);
    const facts: AttemptFacts = {
      ...JSON.parse(row.value) as AttemptFacts,
      ...(phase === 'settled' ? { terminalAt: at } : { claimedAt: at }),
      ...(said?.type === 'task.claim' && said.payload.capabilities !== undefined ? { capabilities: said.payload.capabilities } : {}),
    };
    rows.push({ area: AREA, key: attempt.id, expected: row.revision, body: JSON.stringify(facts) });
  }
  return rows;
}
