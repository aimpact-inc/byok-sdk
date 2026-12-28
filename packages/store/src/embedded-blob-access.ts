import type { ContentHash, TenantId } from '@byok-sdk/kernel';
import type { StorageReservation } from './quota.js';

/** Plain committed blob metadata returned by the embedded store. */
export interface CommittedBlobRecord {
  readonly blobId: string;
  readonly contentHash: string;
  readonly size: number;
  readonly url?: string;
}

/** Internal operations of the embedded store over SDK-validated bytes. */
export interface EmbeddedBlobAccess {
  readCommitted(tenant: TenantId, blobId: string): Promise<CommittedBlobRecord | undefined>;
  reuseCommitted(tenant: TenantId, hash: ContentHash, size: number): Promise<string | undefined>;
  writeReserved(tenant: TenantId, reservation: StorageReservation, bytes: Uint8Array): Promise<string>;
}
