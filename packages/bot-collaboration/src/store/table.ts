/** One kind of row: where it stands in the store, and how to read and write it. */
import type { TenantId } from '@byok-sdk/kernel';
import {
  type ExtensionRowStore, type HeldObject, type Place, RUN_STORE_MAX_CONFLICTS, type RowChange, type RowCheck, StoreConflictError, type Versioned,
  type WakingRow,
} from '@byok-sdk/store';

/** So many rows at a time, when a caller does not say. */
export const PAGE = 64;

/** The stored JSON is the row as it is. */
export interface Table<T> {
  readonly area: string;
  key(row: T): string;
  places?(row: T): readonly Place[];
  /** When somebody has to look at the row, in milliseconds since 1970. */
  wake?(row: T): number | null;
  /** The objects that the row names. The store keeps them as long as it does. */
  holds?(row: T): readonly HeldObject[];
}

export async function load<T>(store: ExtensionRowStore, tenant: TenantId, { area }: Table<T>, key: string): Promise<Versioned<T> | null> {
  const row = await store.loadRow(tenant, area, key);
  return row === null ? null : { revision: row.revision, value: JSON.parse(row.value) as T };
}

/** Nobody has changed the row since this revision. */
export function check<T>(table: Table<T>, row: T, revision: number): RowCheck {
  return { area: table.area, key: table.key(row), revision };
}

/** `expected` is the revision that the row was made from, or `null` for a new one. */
export function change<T>(table: Table<T>, row: T, expected: number | null): RowChange {
  const wake = table.wake?.(row) ?? null;
  return {
    area: table.area,
    key: table.key(row),
    expected,
    body: JSON.stringify(row),
    places: table.places?.(row) ?? [],
    wake: wake === null ? null : BigInt(wake),
    ...(table.holds === undefined ? {} : { holds: table.holds(row) }),
  };
}

/** `false` after a lost race. */
export async function write(
  store: ExtensionRowStore, tenant: TenantId, input: { readonly checks?: readonly RowCheck[]; readonly rows: readonly RowChange[] },
): Promise<boolean> {
  try {
    await store.writeRows(tenant, input);
    return true;
  } catch (error) {
    if (error instanceof StoreConflictError) return false;
    throw error;
  }
}

/** The rows of a caller are as it read them. */
export async function isUnchanged(store: ExtensionRowStore, tenant: TenantId, basis: readonly RowCheck[]): Promise<boolean> {
  for (const { area, key, revision } of basis) {
    if (((await store.loadRow(tenant, area, key))?.revision ?? null) !== revision) return false;
  }
  return true;
}

/** Loads, decides and writes again after a lost race, as often as a step of a run does. */
export async function untilWritten<T>(attempt: () => Promise<T>): Promise<T> {
  for (let lost = 1; ; lost += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof StoreConflictError) || lost === RUN_STORE_MAX_CONFLICTS) throw error;
    }
  }
}

/** The first rows of a group, in the order of its index. */
export async function newest<T>(
  store: ExtensionRowStore, tenant: TenantId, table: Table<T>, index: string, group: string, limit: number,
): Promise<readonly T[]> {
  const rows: T[] = [];
  for (const { key } of await store.places(tenant, table.area, index, group, { limit })) {
    const row = await load(store, tenant, table, key);
    if (row) rows.push(row.value);
  }
  return rows;
}

/** All rows whose time has come, in all tenants. */
export async function allDue<T>(store: ExtensionRowStore, { area }: Table<T>, now: bigint): Promise<readonly WakingRow[]> {
  const all: WakingRow[] = [];
  for (;;) {
    const after = all.at(-1);
    const page = await store.wakingRows(area, now, { limit: PAGE, ...(after ? { after } : {}) });
    if (page.length === 0) return all;
    all.push(...page);
  }
}
