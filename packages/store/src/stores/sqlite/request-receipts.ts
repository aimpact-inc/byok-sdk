import { type CollectExpiredResult, type TenantId, assertCollectExpiredInput } from '@byok-sdk/kernel';
import { assertCanonicalTimestamp } from '@byok-sdk/kernel/internal';
import type { Clock } from '../../stores.js';
import type { ReceiptCollectExpiredInput, RequestReceipt, RequestReceiptStore } from '../ports.js';
import type { DatabaseSync } from 'node:sqlite';
import type { SqliteCoordinator } from './coordinator.js';

export const RECEIPT_SCHEMA = `
CREATE TABLE request_receipt (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  body TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, key)
);
`;

/** Receipts are lifetime facts: mailbox retirement must never delete them. */
export class SqliteRequestReceiptStore implements RequestReceiptStore {
  constructor(private readonly coordinator: SqliteCoordinator, private readonly clock: Clock) {}

  collectExpired(tenant: TenantId, input: ReceiptCollectExpiredInput): Promise<CollectExpiredResult> {
    assertCollectExpiredInput(input);
    assertCanonicalTimestamp(input.requestBefore, 'requestBefore');
    // No receipt family expires here: every SDK receipt is an identity fence.
    return Promise.resolve({ removed: 0, expired: 0, releasedBytes: 0n, more: false });
  }

  record(tenant: TenantId, input: { key: string; body: string }): Promise<{ receipt: RequestReceipt; created: boolean }> {
    // The INSERT is atomic; rows are immutable and never deleted, so the
    // following read cannot observe a different winner. No async lock is held.
    return this.coordinator.run((db) => {
      const result = db.prepare(
        `INSERT INTO request_receipt (tenant_id, key, body, recorded_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (tenant_id, key) DO NOTHING`,
      ).run(tenant, input.key, input.body, this.clock.now().toISOString());
      return { receipt: this.#read(db, tenant, input.key)!, created: Number(result.changes) === 1 };
    });
  }

  get(tenant: TenantId, key: string): Promise<RequestReceipt | undefined> {
    return this.coordinator.run((db) => this.#read(db, tenant, key));
  }

  #read(db: DatabaseSync, tenant: TenantId, key: string): RequestReceipt | undefined {
    const row = db.prepare('SELECT body, recorded_at FROM request_receipt WHERE tenant_id = ? AND key = ?')
      .get(tenant, key) as { body: string; recorded_at: string } | undefined;
    return row === undefined ? undefined : { tenantId: tenant, key, body: row.body, recordedAt: row.recorded_at };
  }
}
