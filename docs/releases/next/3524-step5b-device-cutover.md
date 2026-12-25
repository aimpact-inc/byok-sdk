## Agent result in-memory staging (#3524)

`submit_result` outcomes are now staged in memory on the live execution context rather than written to `<agent-home>/.byok/results/` on disk. The journaled `task.complete` envelope remains the sole durable terminal authority across restarts, and the `agent-result` retention class has been removed from `EXPIRING_CLASS_IDS` and `DaemonConfig.storage.retention.ttlMs`.

**Host steps:**

1. Remove any `storage.retention.ttlMs['agent-result']` entry from `DaemonConfig` or `daemon.json`; unknown retention class keys are refused by `resolveStorageConfig()` and `daemon-config.schema.json`.
2. Do not read `<agent-home>/.byok/results/` for audit or recovery; read the durable terminal document from the task result or journaled `task.complete` envelope instead.
3. Custom `LocalTaskJournal` implementations must implement `recordDeviceExecution(taskId, snapshotJson, updatedAt)` and populate `RecoverableTask.deviceExecution` for `decideDevice` Persist-first durability and restart recovery (`SqliteLocalTaskJournal` implements this automatically).
