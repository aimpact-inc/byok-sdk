## Fresh empty-DB schema cutover, HeadApproval (ADR-0019), LiveProgressBuffer (ADR-0018), and T39/T42/T48/T55

### Fresh empty-DB storage cutover

A Host opens only a database that this release made. Follow "New databases for a Host". `deploy/sql/0001_schema.sql` is the only migration, and `migrate` refuses a database that has any table. `TENANT_ERASURE_TABLES` lists the tables of today.

### HeadApproval (ADR-0019) and bounded live progress (ADR-0018)

- The stored activity and the timeline of approvals are gone, with `ActivityStore`, `ApprovalTimelineStore`, their Postgres stores, `timeline-fold/*` and `todoProgress`.
- An attempt has one row for its approvals, with the rules of `@byok-sdk/kernel/approval`. `Runs.approval` gives the one that waits. It closes with the end of the output.
- `task.progress` and plaintext `task.artifact` are stored nowhere. `App.watch` shows them in the process that received them, and the `observer` hears of them. A page that shows steps or a list of things to do makes them from this output.

### Unified blob lifecycle (T39), reference-side `content_type` (T42), lock-free device registration (T48), and attempt settlement (T55)

- `ObjectManifestInput`, `ObjectManifestEntry`, `ObjectCommitInput`, `StorageFinalizeInput`, `BlobObservation` and `BlobContent` have no `contentType` any more. The reference has it (`ObjectReference`, `ObjectReferenceInput`), and the routes that carry the bytes of a blob say `application/octet-stream`.
- SQLite keeps the bytes in `object_manifest.data`, and the table `blob` is gone.
- Postgres registers a device with row locks and a unique index in place of `pg_advisory_xact_lock`.
