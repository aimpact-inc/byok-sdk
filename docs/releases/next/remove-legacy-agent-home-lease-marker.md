## Remove legacy Agent-home lease marker

The compatibility path for Agent-home lease markers and temp files written by SDK releases that recorded no `writer` is removed.

- `@byok-sdk/client` removes `'legacy-marker'` from `AgentHomeLeaseBlock` (via `AgentHomeLeaseWriterBlock`) and removes `LEGACY_LEASE_TEMP` handling for `agent-home.lease.<pid>-<seq>.tmp` files.
- A lease marker without a `writer` field is now rejected as corrupt (`AgentHomeLeaseCorruptError`), and `releaseAgentHomeLeases` / `doctor` no longer classify or automatically remove it as reclaimable.
- **Host steps:** Remove any branch handling `'legacy-marker'` on `AgentHomeLeaseBlock` (`AgentHomeLeaseHeldError.blockedBy` or `DeviceOperatorError.blockedBy`). If an Agent home still holds a pre-writer-record `agent-home.lease` file, confirm no process uses that home and delete the marker file (or remove it by name with `releaseAgentHomeLeases`).
