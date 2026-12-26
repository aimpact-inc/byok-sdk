## Task state moves to kernel

Add `@byok-sdk/kernel` at the same release as the other SDK packages. Move the state imports from both `@byok-sdk/protocol` and `@byok-sdk/protocol/constants` to this package. Other protocol imports stay where they are.

```ts
import { TASK_STATES, TASK_TRANSITIONS, type TaskState } from '@byok-sdk/kernel';
```

The values, transitions and serialized states are unchanged. Previously stored task events require no migration.
