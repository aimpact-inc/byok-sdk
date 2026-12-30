/**
 * The Postgres composition of `CoreStores`. Everything that reads time reads the injected clock, never `now()` of the
 * database, so that a test can move it.
 */
import type { Clock, CoreStores } from '../../stores.js';
import type { ByokPool } from '../../pool.js';
import { assertByokPool } from '../../pool-brand.js';
import { R2ObjectMaintenanceStore, type R2ObjectMaintenanceOptions } from '../r2-blobs.js';
import { PostgresPresenceStore } from './presence.js';
import { PostgresBoardStore } from './board.js';
import { PostgresObjectStore } from './objects.js';
import { PostgresQuotaStore } from './quota.js';
import { PostgresTruthStore } from './truth.js';

export { PostgresBoardStore } from './board.js';
export { PostgresTruthStore } from './truth.js';
export { PostgresPresenceStore } from './presence.js';
export { PostgresObjectStore } from './objects.js';
export { PostgresQuotaStore } from './quota.js';

export interface PostgresCoreStoreOptions {
  readonly objectStorage: R2ObjectMaintenanceOptions;
  readonly pool: ByokPool;
  /**
   * The clock every TTL and timestamp in this composition reads. Injected, not
   * the database's `now()`: expiry has to be assertable under a test clock, and
   * a store that asks the server for the time cannot be.
   */
  readonly clock: Clock;
}

export function createPostgresCoreStores(options: PostgresCoreStoreOptions): CoreStores {
  const { pool, clock } = options;
  assertByokPool(pool, 'createPostgresCoreStores');
  return {
    board: new PostgresBoardStore(pool, clock),
    truth: new PostgresTruthStore(pool, clock),
    presence: new PostgresPresenceStore(pool, clock),
    objects: new PostgresObjectStore(pool, clock, new R2ObjectMaintenanceStore(options.objectStorage)),
    quota: new PostgresQuotaStore(pool, clock),
  };
}
