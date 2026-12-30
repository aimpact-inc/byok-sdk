## Scratch root single device lock (`#3524`)

The device keeps the temporary files of a task only in `<storeDir>/tmp/exec/<n>`, or below `storage.scratchRoot`. It no longer falls back to a short folder `/tmp/byok-scratch-<hash>`, and it writes no owner files. The folder of a task goes when the task ends, and what a crash left goes at the next start.

**Host steps:**

1. Check the length of `<storeDir>/tmp`. A path of more than 61 bytes on macOS or 65 bytes on Linux is too long for the sockets of an AI program. The daemon then does not start, and `checkDaemonConfig` says so with `ScratchRootPathError`. Use `~/.byok/<productId>` as the store directory, or set a shorter private folder as `storage.scratchRoot`.
2. Delete branches on the value `short-root`. `HostLayout.scratchRoot.source` is always `store`, and `scratchRoot.source` of the effective configuration is `config` or `store`.
3. You can delete old folders `/tmp/byok-scratch-*` when no 0.57 daemon runs.
4. It works when `byok-agent config check` takes the configuration.

## Device member state sqlite (`#3524`)

This concerns only devices that take sealed tasks. The public state of the device as a member (its bundle, the approver and the head of the chain) is in `<storeDir>/member.db`, and no longer in the credential store of the system. The two secrets stay in the credential store.

**Host steps:**

1. The state of 0.57 is not taken over. Pair the device again with a pairing secret, as the new Host needs it anyway.
2. Copy `member.db` too when you back up the store directory.
3. It works when the device opens a sealed task.
