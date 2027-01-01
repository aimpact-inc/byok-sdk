/**
 * The one startup fence of the hosted composition.
 *
 * A wire major, and within it a schema that no migration leads to, starts on a
 * new database. The migration refuses a database that holds tables and records
 * both numbers in `byok_wire_epoch`. A composition reads this row before it
 * serves requests or writes anything.
 */
import type { Pool } from 'pg';

/** Matches `deploy/sql/0001_schema.sql` and is pinned to `PROTOCOL_VERSION` in `store-epoch.test.ts`. */
const STORE_WIRE_EPOCH = 10;
/** Goes up, together with `deploy/sql/0001_schema.sql`, when a schema of the same epoch needs a new database. */
const STORE_SCHEMA_GENERATION = 1;

export const POSTGRES_STORE_EPOCH_UNSUPPORTED = 'POSTGRES_STORE_EPOCH_UNSUPPORTED' as const;

/**
 * The database was not created for this build's wire major and schema. Thrown by
 * `createPostgresCloudStores` before any store is returned; the database is
 * left exactly as it was. Run the migrations on a new database.
 */
export class PostgresStoreEpochUnsupportedError extends Error {
  readonly code = POSTGRES_STORE_EPOCH_UNSUPPORTED;
  /** The epoch this build serves (`byok_wire_epoch`). */
  readonly requiredEpoch: number;
  /** The database's recorded epoch; absent when it has none (a store created before wire v7, or not migrated). */
  readonly foundEpoch?: number;
  /** The generation of the schema within the epoch that this build serves. */
  readonly requiredGeneration: number;
  /** The database's recorded generation; absent when it has none (a store of 0.57 or older, or not migrated). */
  readonly foundGeneration?: number;

  constructor(found: { readonly epoch?: number; readonly generation?: number }) {
    super(
      `The database has wire epoch ${found.epoch ?? 'none'} and schema generation ${found.generation ?? 'none'}; this build ` +
        `needs wire epoch ${STORE_WIRE_EPOCH} and schema generation ${STORE_SCHEMA_GENERATION}, which start on a new database: ` +
        'run the migrations on a new database and pair the devices again',
    );
    this.name = 'PostgresStoreEpochUnsupportedError';
    this.requiredEpoch = STORE_WIRE_EPOCH;
    this.requiredGeneration = STORE_SCHEMA_GENERATION;
    if (found.epoch !== undefined) this.foundEpoch = found.epoch;
    if (found.generation !== undefined) this.foundGeneration = found.generation;
  }
}

/** Refuse with {@link PostgresStoreEpochUnsupportedError} unless the database was created for this store schema. */
export async function assertStoreEpoch(pool: Pool): Promise<void> {
  // A statement naming a missing table fails to parse, so presence is its own read. A missing column is only an absent key of the row.
  const present = await pool.query<{ readonly present: boolean }>(`SELECT to_regclass('byok_wire_epoch') IS NOT NULL AS present`);
  const found = present.rows[0]?.present === true
    ? (await pool.query<{ readonly found: { readonly epoch: number; readonly generation?: number } }>(
        'SELECT to_jsonb(e) AS found FROM byok_wire_epoch e',
      )).rows[0]?.found
    : undefined;
  if (found?.epoch !== STORE_WIRE_EPOCH || found.generation !== STORE_SCHEMA_GENERATION) throw new PostgresStoreEpochUnsupportedError(found ?? {});
}
