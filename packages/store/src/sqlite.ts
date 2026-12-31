export {
  SQLITE_USER_OBJECT,
  SqliteReadOnlyOpenError,
  SqliteSnapshotError,
  closeSqliteOnInitFailure,
  copySqliteStoreFiles,
  readSqliteFileUnchanged,
  readSqliteSnapshot,
  secureSqliteFiles,
  sqliteFileProbe,
  sqliteFileUri,
  sqliteOpenPath,
} from './sqlite-node.js';
export {
  SqliteOwnershipError,
  SqliteSchemaError,
  SqliteUnavailableError,
  isSqliteAvailable,
  loadSqliteModule,
  openSqliteDatabase,
} from './sqlite-support.js';
export type { SqliteSchemaErrorCode } from './sqlite-support.js';
export { composeFacadeStores, serverTenantId } from './sqlite/facade-stores.js';
export type { FacadeStoreComposition } from './sqlite/facade-stores.js';
export { inspectSqliteStore } from './sqlite/store-compatibility.js';
export {
  JournalHandleCleanupError,
  openJournalConnection,
  openJournalDatabase,
  openSqliteCopyReadOnly,
  secureJournalFilePermissions,
} from './util/sqlite-support.js';
export type { JournalOpenFaultSeam } from './util/sqlite-support.js';
