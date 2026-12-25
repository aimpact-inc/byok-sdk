## Fresh empty-DB schema cutover, HeadApproval (ADR-0019), LiveProgressBuffer (ADR-0018), and T39/T42/T48/T55

This release performs the planned fresh empty-DB storage cutover for embedded SQLite (`SQLITE_SCHEMA_VERSION = '12'`) and hosted Postgres (`deploy/sql/0001_schema.sql`), replaces persistent activity/approval timeline tables with bounded in-memory live progress (ADR-0018) and `HeadApproval` in `extension_rows` (ADR-0019), moves object `content_type` to reference rows (T42) with unified SQLite blob storage (T39), removes Postgres `pg_advisory_xact_lock` registration locks (T48), and persists typed `settlement_kind` on `task_attempt` (T55).

### Fresh empty-DB storage cutover

- **Embedded SQLite (`store:server-sqlite`)**: `SQLITE_SCHEMA_VERSION` advances from `'11'` to `'12'`. Pre-v12 SQLite stores fail closed (`SQLITE_SCHEMA_MISMATCH`, `new-path-repair` acceptance). Drain in-flight work on the previous release, then start with a fresh SQLite store path.
- **Hosted Postgres (`store:cloud-dataplane-postgres`)**: `deploy/sql/0001..0044` are replaced by a single fresh baseline `deploy/sql/0001_schema.sql` that fails closed on pre-existing relations and co-freezes the Step 4 row tables (`runs`, `requests`, `queues`, `extension_rows`, `extension_places`, `actions`) while dropping retired tables (`skill_pack`, `skill_pack_file`, `agent_memory_projection_*`, `task_agentless_retired`, `activity_log_*`, `approval_timeline_tail`). Provision a fresh empty database and run `migrate(pool, migrationsDir())`.
- **`TENANT_ERASURE_TABLES`**: Updated to match the exact tenant-scoped schema inventory of `0001_schema.sql` (removing dropped tables and adding the Step 4 row tables).

### HeadApproval (ADR-0019) and bounded live progress (ADR-0018)

- Persistent `activity_log_head`, `activity_log_entry`, `approval_timeline_tail`, `ActivityStore`, `ApprovalTimelineStore`, `PostgresActivityStore`, `PostgresApprovalTimelineStore`, `timeline-fold/*`, `ByokCloud.readActivity`, `ByokCloud.readApprovalTimeline`, `ByokServer.tasks.timeline`, `ByokServer.tasks.approvals`, and `todoProgress` are removed.
- Tool approval coordination is now governed by the pure kernel `decideHeadApproval` / `decideHeadApprovalWithHistory` (`@byok-sdk/core`) backed by `TaskApprovalStore` / `PostgresTaskApprovalStore` in `extension_rows` (`area = 'approvals'`, `key = taskId`), atomically closed on cancel, settle, retire, and abandon. Embedders read durable approval state via `ByokCloud.readApproval` or `ByokServer.tasks.approval` (with `pendingApproval` and `TaskApprovalRecord`).
- `task.progress` and plaintext `task.artifact` frames are buffered solely in memory by `LiveProgressBuffer` (0 DB writes) and streamed via `ByokServer.tasks.events` / `TaskHandle.events()`. Hosts needing UI step lists or todo progress fold `tasks.events` in memory.

### Unified blob lifecycle (T39), reference-side `content_type` (T42), lock-free device registration (T48), and attempt settlement (T55)

- `ObjectManifestInput`, `ObjectManifestEntry`, `ObjectCommitInput`, `StorageFinalizeInput`, `BlobObservation`, and `BlobContent` no longer store or check `contentType` on the content-addressed manifest row; per-reference MIME types live on `ObjectReference` / `ObjectReferenceInput` (`object_reference.content_type`), and raw blob content routes serve `application/octet-stream`.
- Embedded SQLite drops the separate `blob` table and stores inline bytes on `object_manifest.data` keyed by deterministic tenant-scoped `blobId`.
- Postgres device registration drops `pg_advisory_xact_lock` in favor of row locks, unique active-machine indexing, and bounded `23505` retry.
- `task_attempt` persists `settlement_kind` (`'installation' | 'host' | 'retired'`), and `readTaskResult` / `task-reads` no longer copy `cancellation.reason` into `terminalCause` or mutate `TerminalResult` upon retirement or abandonment.
