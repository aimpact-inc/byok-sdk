## Require journal_envelope_task on daemon journals

The pre-0.43.0 compatibility exception (`OPTIONAL_JOURNAL_OBJECT`) in `@byok-sdk/client` `SqliteLocalTaskJournal` is removed.

- `SqliteLocalTaskJournal` now requires `index journal_envelope_task` on every existing `daemon.db` and no longer creates it on first open of an older journal.
- A daemon store written before `0.43.0` is refused before any write with `JournalUnavailableError`, leaving its files unchanged. Stores written by `0.43.0` or later already contain `journal_envelope_task` and open unchanged.
- **Host steps:** Daemon stores written before `0.43.0` must **Start fresh** — preserve or export any needed evidence, move the old daemon store directory aside, and pair or enroll on a fresh store.

## Desktop MCP toolsets v1 removal and Bridge 35

`examples/desktop-bot-app` removes the `host/mcp-toolsets.json` `schemaVersion < 2` retirement path (`mcp-toolsets.v1-retired.json`) and removes `ToolsetRegistryView.notice` (`'custom_tools_readd'`) from the settings bridge contract, moving `BRIDGE_VERSION` / `EXPECTED_BRIDGE_VERSION` from **34** to **35** (`src/bridge/protocol.ts`, `src/bridge/bridge-contract.json`, `native/byok-shell/src/contract.rs`).

- An earlier-version `host/mcp-toolsets.json` is left untouched on disk and stops Host startup with `McpToolsetsDamagedError` (`HostStoppedError`), matching other malformed files.
- **Host steps:** Rebuild and ship the JavaScript Host and native Rust shell (`byok-shell`) together at Bridge 35, and remove any renderer or fork handling of `ToolsetRegistryView.notice`. If an installation still has a `schemaVersion: 1` `host/mcp-toolsets.json`, confirm **Start fresh** or remove/replace that file before starting.
