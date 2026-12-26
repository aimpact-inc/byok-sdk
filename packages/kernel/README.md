# @byok-sdk/kernel

Kernel defines task states and legal transitions. It also provides the approval,
attempt and run rules shared by SDK hosts and devices. These rules perform no I/O.

```ts
import { TASK_TRANSITIONS, type TaskState } from '@byok-sdk/kernel';

function isTerminal(state: TaskState) {
  return TASK_TRANSITIONS[state].length === 0;
}
```

An offered task can be claimed, cancelled or failed. A pre-claim decline ends
the attempt as `Failed`. Completed, failed and cancelled tasks have no outgoing
transitions.
