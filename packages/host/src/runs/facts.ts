import type { AttemptId, Change, TenantId } from '@byok-sdk/kernel';
import type { RowChange, RunStore, Versioned } from '@byok-sdk/store';
import type { Envelope, RuntimeCapabilities } from '@byok-sdk/wire';
import { readRow, untilWritten } from './rows.js';

const AREA = 'attempt.facts';

/** What the Host records beside the state of an attempt. Each fact is written once, in the commit that it describes. */
export interface AttemptFacts {
  readonly offeredAt: string;
  readonly claimedAt?: string;
  /** The first message or draft with text after the claim. `task.progress` is not output. */
  readonly firstOutputAt?: string;
  readonly terminalAt?: string;
  /** What the claiming adapter said about itself. The steer gate reads it. */
  readonly capabilities?: RuntimeCapabilities;
  /** How many steers the device refused. */
  readonly steerRefusals?: number;
}

export async function readFacts(store: RunStore, tenant: TenantId, attempt: AttemptId): Promise<AttemptFacts | null> {
  return (await readRow<AttemptFacts>(store, tenant, AREA, attempt) as Versioned<AttemptFacts> | null)?.value ?? null;
}

/** Every attempt has facts from the commit that offers it. */
export async function loadFacts(store: RunStore, tenant: TenantId, attempt: AttemptId): Promise<Versioned<AttemptFacts>> {
  const row = await readRow<AttemptFacts>(store, tenant, AREA, attempt);
  if (row === null || row.value === 'forgotten') throw new Error(`Attempt ${attempt} has no facts`);
  return { revision: row.revision, value: row.value };
}

export function changedFacts(attempt: AttemptId, facts: Versioned<AttemptFacts>, news: Partial<AttemptFacts>): RowChange {
  return { area: AREA, key: attempt, expected: facts.revision, body: JSON.stringify({ ...facts.value, ...news }) };
}

/** Remembers that the claimed work said something, if it is the first time. */
export async function recordFirstOutput(store: RunStore, tenant: TenantId, attempt: AttemptId, at: string): Promise<void> {
  await untilWritten(async () => {
    const facts = await loadFacts(store, tenant, attempt);
    if (facts.value.claimedAt === undefined || facts.value.firstOutputAt !== undefined || facts.value.terminalAt !== undefined) return;
    await store.writeRows(tenant, { rows: [changedFacts(attempt, facts, { firstOutputAt: at })] });
  });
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
    rows.push(changedFacts(attempt.id, await loadFacts(store, tenant, attempt.id), {
      ...(phase === 'settled' ? { terminalAt: at } : { claimedAt: at }),
      ...(said?.type === 'task.claim' && said.payload.capabilities !== undefined ? { capabilities: said.payload.capabilities } : {}),
    }));
  }
  return rows;
}
