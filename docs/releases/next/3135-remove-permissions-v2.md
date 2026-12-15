## Remove desktop permissions.json v2 reader

The one-shot `host/permissions.json` `schemaVersion: 2 -> 3` migration reader introduced in `v0.53.0` (`#3134`) is removed (`#3135`).

- `examples/desktop-bot-app` now accepts only `schemaVersion: 3` in `host/permissions.json`.
- A `schemaVersion: 2` file is left untouched on disk and refused at Host startup with `PermissionsDamagedError` (`HostStoppedError`), matching other unsupported formats.
- **Host steps:** Upgrade through `v0.53.0` or `v0.54.0` first (which rewrites v2 to v3 once on startup), use `Start fresh` to move the old Host directory aside, or rewrite `schemaVersion` to `3` with `agent-browser/` renamed to `byok-desktop-browser/` and `cua-driver/` renamed to `byok-desktop-computer/`.
