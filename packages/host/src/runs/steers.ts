/** Text of the user for a turn that is under way. A steer changes nothing about its attempt, and neither does its refusal. */
import { type AttemptId, type TenantId } from '@byok-sdk/kernel';
import type { Attempt } from '@byok-sdk/kernel/attempt';
import { type Applied, type BlobHold, type RowChange, type RunStore, type Versioned } from '@byok-sdk/store';
import { changedFacts, loadFacts } from './facts.js';
import { type PayloadOf, loadAttempt, readRow, untilWritten } from './rows.js';
import { sameSealedProjection } from './sealed-comparison.js';

export const STEERS = 'steer';
const BY_ATTEMPT = 'attempt';
const REFUSED = 'refused';
const PAGE = 64;

export type SteerPayload = PayloadOf<'task.steer'>;

export interface SteerRefusal {
  /** The id of the steer. */
  readonly message: string;
  readonly reason: string;
  readonly recordedAt: string;
  /** Counts from 1 for each attempt, without a gap. */
  readonly revision: number;
}

interface Record {
  readonly at: string;
  /** Goes with the content of the run. */
  readonly payload?: SteerPayload;
  readonly refusal?: Omit<SteerRefusal, 'message'>;
}

/** Why an attempt takes no steer now. */
export type SteerRejection = 'task_terminal' | 'task_not_running' | 'steer_unsupported_runtime';

/** The attempt takes no steer now. Nothing was written. */
export class SteerNotTakenError extends Error {
  constructor(readonly attempt: AttemptId, readonly code: SteerRejection) {
    super(`Attempt ${attempt} takes no steer: ${code}`);
    this.name = 'SteerNotTakenError';
  }
}

/** The same steer id already names another text. */
export class SteerReusedError extends Error {
  constructor(readonly steer: string) {
    super(`Steer ${steer} already has a different content`);
    this.name = 'SteerReusedError';
  }
}

const keyOf = (attempt: AttemptId, message: string): string => `${attempt}/${message}`;

function change(attempt: AttemptId, message: string, expected: number | null, record: Record): RowChange {
  return {
    area: STEERS,
    key: keyOf(attempt, message),
    expected,
    body: JSON.stringify(record),
    places: [
      ...(record.payload === undefined ? [] : [{ index: BY_ATTEMPT, group: attempt, at: BigInt(Date.parse(record.at)) }]),
      ...(record.refusal === undefined ? [] : [{ index: REFUSED, group: attempt, at: BigInt(record.refusal.revision) }]),
    ],
  };
}

async function load(store: RunStore, tenant: TenantId, key: string): Promise<Versioned<Record> | null> {
  const row = await readRow<Record>(store, tenant, STEERS, key);
  if (row?.value === 'forgotten') throw new Error(`Steer ${key} has no body`);
  return row as Versioned<Record> | null;
}

/** Only the claim says whether the running program takes a steer. */
async function assertTakesSteer(store: RunStore, tenant: TenantId, { id, phase }: Attempt): Promise<void> {
  if (phase.phase === 'settled') throw new SteerNotTakenError(id, 'task_terminal');
  if (phase.phase !== 'running') throw new SteerNotTakenError(id, 'task_not_running');
  if ((await loadFacts(store, tenant, id)).value.capabilities?.steer !== true) {
    throw new SteerNotTakenError(id, 'steer_unsupported_runtime');
  }
}

/** The same steer under the same id is `replayed`. Its first ciphertext stays. */
export function sendSteer(
  store: RunStore,
  tenant: TenantId,
  id: AttemptId,
  message: string,
  payload: SteerPayload,
  options: { readonly holds: (attempt: Attempt) => Promise<readonly BlobHold[]>; readonly at: string },
): Promise<Applied> {
  return untilWritten(async () => {
    const existing = await load(store, tenant, keyOf(id, message));
    if (existing !== null) {
      // `clean` removed its text, so nothing can say whether this is the same one.
      if (existing.value.payload === undefined) throw new SteerNotTakenError(id, 'task_terminal');
      if (sameSealedProjection(existing.value.payload, payload)) return 'replayed';
      throw new SteerReusedError(message);
    }
    const { attempt, unchanged } = await loadAttempt(store, tenant, id);
    await assertTakesSteer(store, tenant, attempt);
    const row = change(id, message, null, { at: options.at, payload });
    await store.commit(tenant, {
      runs: [],
      checks: [unchanged],
      rows: [row],
      holds: await options.holds(attempt),
      mail: { installation: attempt.installation, mail: { area: STEERS, key: row.key, version: message, attempt: id } },
    });
    return 'committed';
  });
}

/** Records the first refusal of a steer. `unknown` when none was sent under this id. */
export function refuseSteer(
  store: RunStore,
  tenant: TenantId,
  attempt: AttemptId,
  message: string,
  reason: string,
  at: string,
): Promise<Applied | 'unknown'> {
  return untilWritten(async () => {
    const steer = await load(store, tenant, keyOf(attempt, message));
    if (steer === null) return 'unknown';
    if (steer.value.refusal !== undefined) return 'replayed';
    const facts = await loadFacts(store, tenant, attempt);
    const revision = (facts.value.steerRefusals ?? 0) + 1;
    await store.writeRows(tenant, {
      rows: [
        change(attempt, message, steer.revision, { ...steer.value, refusal: { reason, recordedAt: at, revision } }),
        changedFacts(attempt, facts, { steerRefusals: revision }),
      ],
    });
    return 'committed';
  });
}

export async function loadSteer(store: RunStore, tenant: TenantId, attempt: AttemptId, message: string): Promise<Record | null> {
  return (await load(store, tenant, keyOf(attempt, message)))?.value ?? null;
}

/** The refusals after a revision, in order. */
export async function steerRefusals(
  store: RunStore,
  tenant: TenantId,
  attempt: AttemptId,
  after: number,
  limit: number,
): Promise<readonly SteerRefusal[]> {
  // No key is empty, so this is right before the next revision.
  const places = await store.places(tenant, STEERS, REFUSED, attempt, { after: { at: BigInt(after) + 1n, key: '' }, limit });
  return Promise.all(places.map(async ({ key }) => {
    const refusal = (await load(store, tenant, key))?.value.refusal;
    if (refusal === undefined) throw new Error(`Steer ${key} has no refusal`);
    return { message: key.slice(attempt.length + 1), ...refusal };
  }));
}

/** The steers of an attempt without their text. The refusals stay, so a repeated one is still a duplicate. */
export async function forgottenSteers(store: RunStore, tenant: TenantId, attempt: AttemptId): Promise<readonly RowChange[]> {
  const rows: RowChange[] = [];
  let after: { readonly at: bigint; readonly key: string } | undefined;
  do {
    const page = await store.places(tenant, STEERS, BY_ATTEMPT, attempt, { ...(after === undefined ? {} : { after }), limit: PAGE });
    for (const { key } of page) {
      const steer = await load(store, tenant, key);
      if (steer === null) throw new Error(`Steer ${key} has no row`);
      const { payload: _, ...rest } = steer.value;
      rows.push(change(attempt, key.slice(attempt.length + 1), steer.revision, rest));
    }
    after = page.at(-1);
  } while (after !== undefined);
  return rows;
}
