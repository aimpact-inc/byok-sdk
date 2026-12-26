# @byok-sdk/kernel

Task lifecycle states and legal transitions shared by the client and the server.
The package has no runtime dependencies and performs no I/O.

```ts
import { TASK_TRANSITIONS, type TaskState } from '@byok-sdk/kernel';

function isTerminal(state: TaskState) {
  return TASK_TRANSITIONS[state].length === 0;
}
```
