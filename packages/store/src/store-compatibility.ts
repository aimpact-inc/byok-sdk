/**
 * The result type of the store compatibility precheck (#1102).
 *
 * Each local store is inspected by the package that owns it, with that
 * package's own open path run on a private copy of the files, so the store's
 * code stays the one authority on what it accepts:
 *
 * - `bot-collaboration-ledger`: `inspectLedger` in `@byok-sdk/bot-collaboration`
 * - `server-sqlite`: `inspectSqliteStore` in `@byok-sdk/server`
 * - `keys-profile-store`: `inspectProviderProfileStore` in `@byok-sdk/keys`
 * - `client-journal` and `pi-durable`: `inspectDaemonStores` in `@byok-sdk/client`
 *
 * The ids are the `store:<id>` items of the upgrade manifest
 * (`docs/upgrade-manifest.md`). The hosted Postgres store is checked by
 * `release-pack-migrate`, not here.
 */
export type LocalStoreId = 'server-sqlite' | 'client-journal' | 'keys-profile-store' | 'pi-durable' | 'bot-collaboration-ledger';

/**
 * What the build that ran the check does when it opens the store:
 *
 * - `accepted`: it opens the store and keeps its data.
 * - `migration-required`: it does not open the store as it is, but after this
 *   build's explicit migration the store keeps all of its data and opens.
 *   Older builds cannot open the migrated store.
 * - `new-path-repair`: it refuses the store as an older format. Start on a new
 *   path and pair or provision again; the old files stay as they are.
 * - `rejected`: it refuses the store for another reason (a newer format, a
 *   damaged file, or data this build will not adopt). The operator resolves
 *   it; `code` and `reason` say what the store reported.
 * - `absent`: there is no store at the path yet, so nothing blocks the switch.
 */
export type StoreCompatibilityVerdict = 'accepted' | 'migration-required' | 'new-path-repair' | 'rejected' | 'absent';

export interface StoreCompatibility {
  readonly store: LocalStoreId;
  /** The store file that was inspected. */
  readonly path: string;
  readonly verdict: StoreCompatibilityVerdict;
  /** The error code the store reported when it refused the file. */
  readonly code?: string;
  readonly reason: string;
}

/** Storage authority of the embedded server. */
export interface ByokServerStorage {
  readonly kind: 'sqlite';
  /** File-backed SQLite database. `:memory:` is accepted for tests only. */
  readonly path: string;
  /** Lifetime of signed blob upload/download URLs. Default 15 minutes. */
  readonly urlTtlMs?: number;
}
