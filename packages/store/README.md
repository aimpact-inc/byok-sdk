# @byok-sdk/store

Tenant-first store ports, in-memory reference stores, SQLite local stores, and Postgres/R2 hosted stores with schema migrations and truth committers.

```ts
import { createInProcessMailboxWake, createProcessLocalSaasHostStore } from '@byok-sdk/store';
import { createByokPool, createPostgresCoreStores } from '@byok-sdk/store/postgres';
import { migrate, migrationsDir } from '@byok-sdk/store/postgres/migrate';
import { readSqliteSnapshot } from '@byok-sdk/store/sqlite';
```

Subpaths: root (Worker-safe, zero Node built-ins), `./postgres` (Workers + Node), `./postgres/migrate` (Node-only), `./sqlite` (Node-only).

Apache-2.0 licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).
