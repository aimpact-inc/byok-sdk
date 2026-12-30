## Reader run directories derived from validated IDs (#3524)

`AgentHomeManager.acquireExecution()`, now of `@byok-sdk/device`, takes no path (`runDirectory`) any more. It makes the directory of a reader itself, `<home>/.byok/runs/<name>`, from the id of the task or from the name of an earlier run. A name that ends with `.` is refused, because Windows drops the dot. This concerns you only when you call `AgentHomeManager` yourself.

**Host steps:**

1. Give `readerRunName` in place of `runDirectory`: one name, without a path, and only when a `memory-reader` execution goes on with a `sessionRef`. A fresh one takes its directory from `taskId`.
2. Do not end the id of a reader task with `.`.
3. It works when `cwd` of the execution is the directory below `<home>/.byok/runs/`.
