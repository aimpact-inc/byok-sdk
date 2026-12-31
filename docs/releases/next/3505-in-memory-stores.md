## In-memory stores removed (#3505)

A Host keeps its runs in SQLite or in Postgres. The third copy, in memory, is gone, and there is no compatibility alias.

- **Removed:** `storage: { kind: 'memory' }`, which was the default of `createByokServer`; `createInMemoryByokCloud`, `createInMemoryCloudStores`, `createInMemoryCoreStores`, every `InMemory*` store with its types, `AllowAllRateLimiter`, `createMutableClock` and `IN_MEMORY_CLOCK_EPOCH`.
- **Host steps:**
  1. A test Host opens `openEmbeddedHost({ productId, path: ':memory:', keepMs })` and closes it at the end of the test. Each Host gets a database of its own, and closing it drops the data. To test a restart, use a file in a temporary directory and close the Host before you open the file again: one file has one owner.
  2. A product Host that ran without `storage` chooses a file as its `path`. From then on the devices, the runs and the messages survive a restart. Access token hashes are stored alongside the device directory, so tokens also survive a restart until expiry or revocation.
  3. For several tenants in one process, compose `App` and `Runs` over `@byok-sdk/store/postgres` and a test database.
  4. A Host that passed `InMemoryDeviceAssertionReplayAuthority` to `hostMcpTaskContext` deletes `replay`: the default is the same authority, with a refusal of assertions from before the start of the Host. A Host that calls `authenticateDeviceAssertion` itself implements `DeviceAssertionReplayAuthority`, or uses `PostgresDeviceAssertionReplayAuthority`.
  5. An admit-all rate limiter is `{ consume: async () => ({ allowed: true }) }`. `createMutableClock` and `IN_MEMORY_CLOCK_EPOCH` are gone: a test passes its own `Clock`, for example `{ now: () => date }`.
  6. It works when your tests pass, and a product Host knows its devices and runs after a restart.
