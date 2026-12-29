import type { TenantId } from '@byok-sdk/kernel';
import { NEWEST_FIRST, type RowChange, type RowCheck, type RunStore, StoreConflictError } from '@byok-sdk/store';
import { invalid } from './model';

/** A row as it was read. A revision of `null` says that there is none yet. */
export interface Row<T> { readonly area: string; readonly key: string; readonly revision: number | null; readonly value: T }
export interface Page<T> { readonly rows: Array<{ readonly key: string; readonly value: T }>; readonly nextCursor?: string }

/**
 * The rows of this product, in the store of its runs. A change names the revision that it read. When
 * another change came first, nothing is written, and the change is computed again from the new rows.
 */
export class Rows {
  constructor(readonly store: RunStore, readonly tenant: TenantId) {}

  async read<T>(area: string, key: string): Promise<Row<T> | null>;
  async read<T>(area: string, key: string, empty: T): Promise<Row<T>>;
  async read<T>(area: string, key: string, empty?: T): Promise<Row<T> | null> {
    const found = await this.store.loadRow(this.tenant, area, key);
    if (found !== null) return { area, key, revision: found.revision, value: JSON.parse(found.value) as T };
    return empty === undefined ? null : { area, key, revision: null, value: empty };
  }

  /** Writes all rows of one change, or none. */
  async write<T>(change: () => Promise<{ readonly result: T; readonly checks?: readonly RowCheck[]; readonly rows: readonly RowChange[] }>): Promise<T> {
    for (;;) {
      const { result, checks = [], rows } = await change();
      if (rows.length === 0) return result;
      try {
        await this.store.writeRows(this.tenant, { checks, rows });
        return result;
      } catch (error) {
        if (!(error instanceof StoreConflictError)) throw error;
      }
    }
  }

  /** The rows of one key, newest first. The cursor is opaque to callers. */
  async newest<T>(area: string, keyId: string, query: { readonly cursor?: string; readonly limit: number }): Promise<Page<T>> {
    if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 100) invalid();
    const after = query.cursor === undefined ? undefined : /^(\d{1,19})\.([a-f0-9]{64})$/.exec(query.cursor) ?? invalid();
    const places = await this.store.places(this.tenant, area, NEWEST, keyId, {
      limit: query.limit + 1, ...(after === undefined ? {} : { after: { at: BigInt(after[1]!), key: after[2]! } }) });
    const page = places.slice(0, query.limit);
    const last = page.at(-1);
    return { rows: await Promise.all(page.map(async ({ key }) => ({ key, value: (await this.read<T>(area, key))!.value }))),
      ...(places.length > query.limit && last ? { nextCursor: `${last.at}.${last.key}` } : {}) };
  }
}

const NEWEST = 'newest';
/** Where {@link Rows.newest} finds a row. */
export const newestPlace = (keyId: string, createdAt: number) => ({ index: NEWEST, group: keyId, at: NEWEST_FIRST - BigInt(createdAt) });
export const checkOf = ({ area, key, revision }: Row<unknown>): RowCheck => ({ area, key, revision });
/** The next revision of a row. Its places and its wake time are those given here, not the earlier ones. */
export function changeOf<T>({ area, key, revision }: Row<T>, value: T, rest: Pick<RowChange, 'places' | 'wake'> = {}): RowChange {
  return { area, key, expected: revision, body: JSON.stringify(value), ...rest };
}
