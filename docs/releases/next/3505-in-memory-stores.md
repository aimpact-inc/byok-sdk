## In-memory stores removed (#3505)

A Host keeps its tasks in SQLite or in Postgres. The third copy, in memory, is gone, and there is no compatibility alias.

- **Removed from `@byok-sdk/server`:** `storage: { kind: 'memory' }`, and memory as the default. `storage` is required. Without it, or with another kind, `createByokServer` throws a `TypeError` that names the option.
- **Removed from `@byok-sdk/cloud`:** `createInMemoryByokCloud`, `createInMemoryCloudStores`, `createInMemoryBlobBytes`, `AllowAllRateLimiter`, every `InMemory*` store and their types. The in-process wakes, `NONCE_TTL_MS`, `DEDUP_RING_CAPACITY` and `BLOB_URL_TTL_MS` stay.
- **Removed from `@byok-sdk/core`:** `createInMemoryCoreStores`, `createInMemoryCoreCompositionWithClock`, every `InMemory*` store and their types, `InMemoryDeviceAssertionReplayAuthority` and `IN_MEMORY_CLOCK_EPOCH`. `createMutableClock` stays.
- **Renamed in `@byok-sdk/cloud/experimental/saas-host`:** `InMemorySaasHostStore` is `ProcessLocalSaasHostStore`, and `createInMemorySaasHostStore` is `createProcessLocalSaasHostStore`. It is still the default, and a restart still loses it.
- **Host steps:**
  1. A test Host that passed `{ kind: 'memory' }`, or no `storage`, takes these two lines, the first where it made the server and the second at the end of the test. Each server gets a database of its own, and closing it drops the data:

     ```ts
     const server = createByokServer({ productId, storage: { kind: 'sqlite', path: ':memory:' } });
     await server.close();
     ```

     To test a restart, use a file in a temporary directory and close the server before you open the file again: one file has one owner.
  2. A product Host that ran without `storage` chooses a file: `storage: { kind: 'sqlite', path: './byok.sqlite' }`. Devices pair once more, because the memory of the old process is gone. From then on enrollments, tasks and the mailbox survive a restart. Pass a stable `tokenSigner` too, or each device renews its token after a restart.
  3. A Host that already uses SQLite changes nothing. The file keeps its schema, and a restart keeps and loses what it did before.
  4. `createInMemoryByokCloud` has no replacement with several tenants in one process. For one tenant, use `createByokServer` with `:memory:`. For several, use the Postgres stores of `@byok-sdk/cloud-dataplane` against a test database.
  5. A Host that passed `InMemoryDeviceAssertionReplayAuthority` to `hostMcpTaskContext` deletes `replay`: the default is the same authority, with a refusal of assertions from before the server start. A Host that calls `authenticateDeviceAssertion` or `authenticateTaskAssertion` itself implements `DeviceAssertionReplayAuthority`, or uses `PostgresDeviceAssertionReplayAuthority`.
  6. A test or a composition that built one of the removed stores by itself uses the store of a Host, or its own implementation of the port in `@byok-sdk/cloud` or `@byok-sdk/core`. An admit-all rate limiter is `{ consume: async () => ({ allowed: true }) }`. `createMutableClock` takes a start date in place of `IN_MEMORY_CLOCK_EPOCH`.
