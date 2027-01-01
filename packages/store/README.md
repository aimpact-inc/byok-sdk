# @byok-sdk/store

The stores of a Host: runs, rows, devices, members, blobs, board and truth records, for SQLite and for Postgres with R2.
A tenant is the first argument of every call that reads or writes for one.

```ts
import type { RunStore } from '@byok-sdk/store';
import { PostgresRunStore, createByokPool, createPostgresCloudStores, createPostgresCoreStores } from '@byok-sdk/store/postgres';
import { migrate, migrationsDir } from '@byok-sdk/store/postgres/migrate';
import { inspectSqliteStore } from '@byok-sdk/store/sqlite';
```

| Entry | Contents |
| --- | --- |
| `@byok-sdk/store` | The ports, for example `RunStore`, their errors, and the steps that write a run. Runs without Node |
| `@byok-sdk/store/postgres` | The stores on Postgres and R2, for Workers and Node |
| `@byok-sdk/store/postgres/migrate` | `migrate` for an empty database, `PostgresCloudCleanup` and `PostgresTenantErasure`. Node only |
| `@byok-sdk/store/sqlite` | The stores of `openEmbeddedHost` in one file, and tools to look at such a file. Node only |

**One commit.** `RunStore.commit` writes runs, rows, messages for a device and holds on blobs together, or nothing. Every
change names the revision that it read, so a change of somebody else in between is a `StoreConflictError`, and the caller
reads again. A product keeps rows of its own in `extension_rows`, under an area with its name.

**No older data.** `migrate` takes an empty database and refuses any other one, and a SQLite file of another schema version
is refused and stays as it is. See [#3611](https://github.com/aimpact-inc/byok-sdk/issues/3611) for the upgrade from 0.57.

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
