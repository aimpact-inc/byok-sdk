## Applying and rolling back an upgrade removed (#3506)

A service installation no longer switches between versions. Removed, with no alias (0.57 had them in `@byok-sdk/client`):

- `byok-agent upgrade apply <payload-dir>`, `byok-agent upgrade rollback` and `byok-agent upgrade status`: each prints the usage and exits 1.
- `ServiceInstallation.upgrade()` and `ServiceInstallation.rollback()`.
- The `ServiceInstallationErrorCode` members `installation_absent`, `version_current` and `no_rollback`, which only those two methods threw.

Unchanged: `install`, a same-version reinstall, `uninstall`, `receipt()`, `currentVersion()`, `byok-agent upgrade check --from` and `--store`, and `recover()` (CLI: `byok-agent upgrade recover`). `recover()` still finishes an upgrade or a rollback that SDK 0.57 or older left `pending`.

**Before you update the SDK**, on a machine with an installation that was upgraded:

1. To go back to the previous version, run `byok-agent upgrade rollback` with the installed SDK now. The new SDK cannot do it.
2. To keep the stores as they were before the last upgrade, copy `<installRoot>/snapshots/<id>` to another place. `uninstall` removes it, and it may be the only copy.

**Host steps:**

1. Remove calls of `upgrade()` and `rollback()`, the CLI commands above, and any branch on the three removed codes. Remove both methods from a test double. The type `ServiceInstallation` is not exported any more: use `ReturnType<typeof createServiceInstallation>`.
2. Replace a version with `uninstall()`, then `install(newPayloadDir)`. With the CLI, pass the same `--install-root`, `--config`, `--name`, `--node-bin`, `--winsw-bin` and `--winsw-install-dir` as before. `install` over another version is still refused with `installation_exists` and changes nothing.
3. Replace `upgrade status` with `installation.currentVersion()` and `installation.receipt()`. `byok-agent upgrade recover --json` prints the same `current` and `receipt`, but it also finishes a `pending` operation, so it is not a read-only query.
4. When `install` or `uninstall` fails with `upgrade_pending`, run `recover()` first, then repeat it.

**What `uninstall`, then `install` keeps and loses:**

- Kept: the stores, the pairing in the store and in the OS credential store, and the Agent homes. The device does not pair again.
- Lost: every file under `versions/`, so keep the old payload when you may need the old version, and the snapshot in `snapshots/<id>` of an earlier upgrade.
- When the new `install` fails, it restores the stores, but nothing is installed: install the old payload again. After a healthy install no snapshot is left, and an older version may refuse a store the new one migrated.
- No service is installed between the two commands.
- It works when `installation.currentVersion()` gives the new version and the service runs.

The `previous` pointer, the version it names and `snapshots/<id>` that an earlier upgrade left stay on disk unused until `uninstall`.
