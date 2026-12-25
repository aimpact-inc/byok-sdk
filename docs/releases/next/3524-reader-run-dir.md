## Reader run directories derived from validated IDs (#3524)

`AgentHomeManager.acquireExecution()` no longer accepts a caller-supplied filesystem path (`runDirectory`), and `AgentHomeExecutionLeaseManager.acquire()` no longer accepts a raw `cwd` override. Both derive reader run directories exclusively from validated task or run names under `<home>/.byok/runs/<name>`, and reject trailing `.` characters for Windows parity with `byok-rust`.

**Host steps:**

1. Replace any `runDirectory` argument passed to `AgentHomeManager.acquireExecution()` with `readerRunName` (a single validated run segment, allowed only on resumed `memory-reader` executions with `sessionRef`). Fresh `memory-reader` executions derive their directory from `taskId`.
2. Replace any `cwd` argument passed to `AgentHomeExecutionLeaseManager.acquire()` with `readerRunName` (optional; defaults to `taskId` for `memory-reader` executions).
3. Ensure reader task IDs do not end with `.`.
