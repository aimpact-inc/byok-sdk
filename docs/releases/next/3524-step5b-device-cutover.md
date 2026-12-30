## Agent result in-memory staging (#3524)

The device keeps what an Agent gives to `submit_result` in memory until the task ends. It no longer writes it to `<agent-home>/.byok/results/`. The journal has the final report, and it survives a restart.

**Host steps:**

1. Remove `storage.retention.ttlMs['agent-result']` from the configuration of the daemon. The configuration is refused while it is there.
2. Do not read `<agent-home>/.byok/results/`. Take the result from the report of the task, for example with `runs.terminal`. You can delete the old folder.
3. A journal of your own needs `recordDeviceExecution(taskId, snapshotJson, updatedAt)`, and gives the snapshot back as `deviceExecution` of a task that it recovers. `SqliteLocalTaskJournal` has both. The type `LocalTaskJournal` is not exported any more.
4. It works when `byok-agent config check` takes the configuration and the Host gets the result of a task.
