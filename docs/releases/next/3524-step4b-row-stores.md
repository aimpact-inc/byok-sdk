## Row-based Host run and extension stores (#3524)

### Row-based Host Run and Extension stores (T4 + T13)

A Host keeps runs, their requests, queues and all other state in rows (`runs`, `requests`, `queues`, `extension_rows`, `extension_places`), in SQLite and in Postgres. `RunStore` and `ExtensionRowStore` of `@byok-sdk/store` are the ports, and one commit writes several rows together. `HostLedger` and its tables are gone; follow "New databases for a Host".
