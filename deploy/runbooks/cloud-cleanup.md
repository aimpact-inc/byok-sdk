# Cloud cleanup and reconciliation

What a Host on Postgres and R2 has to run, and what an operator does by hand.
Authorities: `deploy/sql/0001_schema.sql`, `App.runMaintenance` and `Runs.clean`
of `@byok-sdk/host`, `PostgresCloudCleanup` of `@byok-sdk/store/postgres/migrate`,
and ADR-024.

## What the Host schedules

The SDK has no timer for a hosted Host. `openEmbeddedHost` has one, every five minutes ±20 %.

| Call | How often | What it does |
| --- | --- | --- |
| `runs.advance(now)` | at `runs.nextWake()` | Ends runs that no device took in time and starts the next attempt, in all tenants |
| `runs.clean(keepMs, now, { after })` | once a day, until `next` is `null` | Removes the content of the runs that ended at least `keepMs` ago, in all tenants |
| `runs.prunePreparations(keepMs, now)` | once a day | Removes prepared inputs after their time |
| `app.finishRevocations()` | at a start and every few minutes | Closes the runs of a revoked device when the revocation stopped half way |
| `app.runMaintenance({ tenant, now })` | every few minutes, for each tenant | The steps below |

`keepMs` is a choice of the product, at least seven days. There is no default. After that time only the outcome of a run is
left. `runs.redact(tenant, run)` removes the content of one run that ended at once.

`examples/hosted-bot-collaboration-worker/src/host.ts` shows all of it in a Worker.

## Steps of `App.runMaintenance`

`nonces`, `pairingCodes`, `presence`, `agentMessageDraft`, `deviceAssertionReplay`, `quota`, `objects` and `proofReceipts`.
Each step changes at most `limit` rows (from 1 to 5000, 500 by default) and says in `more` whether rows are left. The steps
commit on their own, and one that fails stops no other one. The call makes one pass; call it again while `more` is true.

- Nonces that are used or too old go, and pairing codes that nobody used in time. A used code stays, because it is the proof
  of the pairing. Only the erasure of a tenant removes it.
- `quota` ends reservations that nobody finished, and then removes old settled ones. A committed reservation stays.
- `objects` deletes bytes that nothing names for `objectOrphanGraceMs`, one day by default. An object that a run or a row
  names is held until the content of the run or the row goes.
- `proofReceipts` needs `AppOptions.proofReceiptRetention`, for example `PostgresProofReceiptRetentionAuthority`.
- Without `AppOptions.deviceAssertionReplay` that step answers `not-configured`.

Receipts in `device_request_receipts` (a finished pairing, a scope shred) never go on their own.

There is no bound on the number of messages or open runs of a device. A product that needs one counts in a row: the `Join`
of `Runs.apply` writes the row in the commit of the submission, and the `Follower` lowers it when the run ends.

## Reports

`runMaintenance` returns a `MaintenanceReport` with counts and codes only, and `clean` returns the runs that failed. Report
the tenant, the step, the counts and the code, never the key or the bytes of an object. Alert on a step that keeps failing
and on `more` that stays true. A step that failed in part gives its confirmed counts as `committed`.

## Deleting an object

The states are `pending` or `committed`, then `delete_pending`, then `deleted`.

The pass first writes the tombstone. Then it holds the row under `FOR UPDATE` across the delete in R2, and one statement
sets `deleted` and lowers the usage. A new upload of the same hash waits on this lock; other tenants do not. The R2 adapter
ends each HTTP attempt after `requestTimeoutMs` (10 seconds by default) and tries three times.

| Crash | What is in Postgres | Next pass |
| --- | --- | --- |
| before the tombstone | the row as it was, and the object | looks again whether it can go |
| after the tombstone, before the delete | `delete_pending`, usage unchanged | deletes again |
| after the delete, before the answer | `delete_pending`, no object | deletes again (S3 answers 204 or 404), then lowers the usage once |
| after the last statement | `deleted`, usage lowered | does nothing |

A pass tries tombstones after its cursor (`gc_cursor`) first, then new orphans, then the tombstones before the cursor, so
one object that cannot be deleted does not hold up the others.

```sql
SELECT hash, state, ref_count, updated_at, delete_pending_at,
       gc_accounted_bytes, gc_accounted_object
  FROM object_manifest
 WHERE tenant_id = $1 AND state IN ('delete_pending', 'committed')
 ORDER BY updated_at, hash;
```

## Reconciliation and ADR-024

`PostgresCloudCleanup.reconcileObjectStorage(tenant)` compares the rows with the bucket. It runs in Node, by hand:

- It asks R2 for each row (`HEAD`) and counts missing objects and other sizes.
- It lists the prefix of the tenant. An object with a valid key and no row gets a new `pending` row and is deleted by the
  `objects` step after the grace period. An invalid key is only counted; an operator has to look at it.
- A listing that is cut off without a continuation token fails the call.

`HEAD` does not check the SHA-256, so other bytes of the same size are not found. That is the accepted risk of ADR-024.

`PostgresCloudCleanup.rebuildObjectUsage(tenant)` counts the usage again from the rows with the state `committed`. Use it
when the usage looks wrong:

1. Run the reconciliation until `missingObjects`, `shapeDrift` and `operationErrors` are zero.
2. Stop maintenance and uploads of the tenant.
3. Call `rebuildObjectUsage(tenant)`.
4. Read usage and entitlement, then let the tenant go on.

## A new database over an old bucket

Release after 0.57 needs a new empty database (`migrate` refuses any other one, and changes nothing in it). When the bucket
stays the same, its objects have no row in the new database:

1. Run `reconcileObjectStorage(tenant)` for each tenant. It writes a `pending` row for each object.
2. The `objects` step deletes them after the grace period.

Do not do this while the old release still uses the bucket. A new bucket or a new `keyPrefix` needs none of it: delete the
old one when you no longer need a rollback.

## Rollback

Stop the scheduler and put the old application back, with its own database and bucket. Never rewrite tombstones by hand and
never delete objects in R2 by hand.
