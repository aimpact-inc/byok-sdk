## Cursor runtime removed (#3438)

The `cursor` runtime (`cursor-agent acp`) has been removed from `@byok-sdk/client` with no compatibility alias, redirect, or migration:

- **Removed package entry and exports:** `@byok-sdk/client/adapters/cursor`, `CursorAdapter`, and `CursorAdapterOptions` (from `@byok-sdk/client`, `@byok-sdk/client/adapters`, and `@byok-sdk/client/adapters/cursor`).
- **Removed configuration and retention fields:** `DaemonConfig.runtimes.cursor` (`RuntimeAdaptersRuntimes.cursor`) and the `cursor-session-store` member of `ExpiringClassId` / `DaemonConfig.storage.retention.ttlMs` / `resolveStorageConfig()`.
- **Host steps:**
  1. Remove imports of `CursorAdapter` / `CursorAdapterOptions` / `@byok-sdk/client/adapters/cursor`, any `DaemonConfig.runtimes.cursor` block, any `storage.retention.ttlMs['cursor-session-store']` entry, and any exhaustive `ExpiringClassId` branch for `'cursor-session-store'`.
  2. Remove `'cursor'` from `DaemonConfig.toolAuthorization.byRuntime` (leaving it causes `DaemonConfigInvalidError`) and from `DaemonConfig.runtimeAllowlist`.
  3. Users with a Cursor subscription now run through `GrokAdapter` (`grok`): sign in to Grok with their Cursor account so Grok lists and runs the account's models.
  4. Move each saved Bot whose model is `cursor` to another model before upgrading. A Bot left on `cursor` stays, but its Turns are held with `Unavailable model: cursor`.
  5. Delete `<agentHome>/.byok/cursor/` when its sessions are no longer needed. It now counts as `byok-authority`, so retention no longer expires it.
