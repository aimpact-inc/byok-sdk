## verifyMigrations refuses synchronous_commit = off

`verifyMigrations`, now of `@byok-sdk/store/postgres/migrate`, also reads `synchronous_commit` and throws `MigrationStateMismatchError` with a `synchronous_commit_off` issue when it is `off`. `on`, `local`, `remote_write` and `remote_apply` pass. The SDK does not set the value.

- **Host steps:**
  - Call `verifyMigrations` with a pool that uses the role and database of the stores. A Host that does not call it is not checked.
  - When it reports `synchronous_commit_off`, run the `ALTER ROLE` statement in `issue.correction`, then restart the Host's pool and any connection pooler: existing connections keep the old value.
  - Add the case `synchronous_commit_off` to an exhaustive `switch` over `kind` of `MigrationStateMismatchError.issues`. The type `MigrationStateIssue` is not exported any more; take it from there.
  - It works when `verifyMigrations` resolves with the pool of the Host.
