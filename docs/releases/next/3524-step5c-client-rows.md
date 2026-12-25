## Scratch root single device lock (`#3524`)

Execution scratch directories no longer fall back to a second `/tmp/byok-scratch-<hash>` (or `/private/tmp/byok-scratch-<hash>`) short root, no longer write `owner.json` or `scratch-owner.json` ownership records, and no longer leave `released` marker files behind after disposal:

- Default scratch always resolves to `<storeDir>/tmp` (validated against the platform Unix socket path budget). If a configured `storeDir` produces a `<storeDir>/tmp` path longer than the platform limit (61 bytes on macOS, 65 bytes on Linux), daemon startup and `checkDaemonConfig` now fail closed with `ScratchRootPathError` instead of creating a hidden short root under `/tmp`. Use the recommended `~/.byok/<productId>` store directory or configure a shorter private `storage.scratchRoot`.
- `HostLayout.scratchRoot.source` is now `'store'`, and `DaemonEffectiveConfig.directories.scratchRoot.source` is now `'config' | 'store'`.
- Each execution allocates a sequential `<scratchRoot>/exec/<n>` directory; `release()` removes both `sdk/` and the execution directory immediately (still preserving any refreshed Grok `sdk/grok-home/auth.json`), and daemon startup clears stale execution directories under the device owner lease.

## Device member state sqlite (`#3524`)

Public E2EE device member state (`DeviceMemberState`: registered bundle, pinned approver anchor, and verified chain head) is now stored as a single atomic SQLite row in `<storeDir>/member.db` (WAL, `synchronous=FULL`, mode `0600`) instead of a third OS credential store entry (`device-member-state-v1`).

- OS credential custody now holds only secret entries (`device-member-p256-v1` and `device-member-pairing-v1`).
- Existing E2EE-enrolled devices upgrading from an earlier build that kept public member state only in the OS keychain should re-pair with a pairing verification secret so `<storeDir>/member.db` is initialized cleanly.
