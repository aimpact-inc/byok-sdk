import type { ContentHash, StorageReservation, TenantId } from '@byok-sdk/core';
import type { BlobRef } from '@byok-sdk/protocol';

/** Internal operations of the embedded store over SDK-validated bytes. */
export interface EmbeddedBlobAccess {
  readCommitted(tenant: TenantId, blobId: string): Promise<BlobRef | undefined>;
  reuseCommitted(tenant: TenantId, hash: ContentHash, size: number, contentType: string): Promise<string | undefined>;
  writeReserved(tenant: TenantId, reservation: StorageReservation, bytes: Uint8Array): Promise<string>;
}
