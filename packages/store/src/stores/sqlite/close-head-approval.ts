import { type TenantId } from '@byok-sdk/kernel';
import { APPROVAL_EXTENSION_AREA, closedHeadApprovalBody } from '@byok-sdk/kernel/internal';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Atomically writes the closed `HeadApproval` tombstone into `extension_rows`
 * inside the caller's attempt-settlement / cancellation / retirement
 * transaction (ADR-0019). Returns the number of rows changed (0 when already closed).
 */
export function closeHeadApprovalInTx(
  db: DatabaseSync,
  tenant: TenantId,
  taskId: string,
): number {
  const result = db
    .prepare(
      `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
       VALUES (?, ?, ?, 1, NULL, ?)
       ON CONFLICT (tenant_id, area, key) DO UPDATE SET
         revision = extension_rows.revision + 1,
         wake = NULL,
         body = excluded.body
       WHERE extension_rows.body <> excluded.body`,
    )
    .run(tenant, APPROVAL_EXTENSION_AREA, taskId, closedHeadApprovalBody());
  return Number(result.changes);
}
