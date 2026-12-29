## What a task still takes after its end (`#3524`)

The Host decides each step of a task with the rules of byok-rust (`@byok-sdk/kernel/attempt`), in one transaction. The calls of a Host are in "The Host is `App` and `Runs`".

- **Host steps:**
  - `runs.cancel` of a run that ended is refused with `RunRefusedError` (`Ended`). Catch it when a late cancellation is normal for you. A repeated cancellation changes nothing.
  - A device that sends another terminal, a decline after its claim, or a claim after the end gets `state_conflict`. Before, the Host took some of them.
