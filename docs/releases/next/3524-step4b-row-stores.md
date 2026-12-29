## Row-based Host run and extension stores (#3524)

Host runs and extension state move from whole-tenant JSON blobs into row tables (`runs`, `requests`, `queues`, `extension_rows`, `extension_places`), in embedded SQLite and in hosted Postgres.

### Row-based Host Run and Extension stores (T4 + T13)

- **Unified SQLite & Postgres row stores**: `@byok-sdk/core` exports the pure `decideRun` state machine and `RunStore` / `ExtensionRowStore` interfaces (`RowChange`, `RowCheck`, `RunCommit`, `validateRunCommit`). Embedded SQLite (`@byok-sdk/server/execution-core`) and hosted Postgres (`@byok-sdk/cloud-dataplane` `PostgresRunStore` / `PostgresExtensionRowStore`) commit Run, Queue, and Extension row mutations atomically in a single transaction.
- **`HostLedger` cutover (`K4_FORMAT = 2`)**: `HostLedger` drops whole-tenant JSON blob tables (`host_ledger`, `host_retired_memory_intent`, `host_application_row`) in favor of `runs`, `requests`, `queues`, `extension_rows`, and `extension_places`. `HostLedgerOptions` and `LedgerDump` reflect row-based persistence and optional `ApplicationRowCodec` / `ExtensionRowMetrics`. Open a fresh store path (empty-DB cutover, no legacy migrator).
