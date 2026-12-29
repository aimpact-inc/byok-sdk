## Attempt transitions follow decideAttempt

Each change of an attempt is decided by the pure rules of `@byok-sdk/kernel/attempt`, in one transaction, with the results of byok-rust (`attempt.json`). The calls of a Host are in "The Host is `App` and `Runs`".

- **Host steps:**
  - `Runs.cancel` of a run that ended is refused with `RunRefusedError` (`Ended`). Catch it when a late cancellation is normal for you. A repeated cancellation changes nothing.
  - A device that sends another terminal, a decline after its claim, or a claim after the end gets `state_conflict`. Before, the Host took some of them.
