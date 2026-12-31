/** Every method of each store in `CloudStores`, which conformance compares with what a composition really has. */
import type { CloudStoreName } from './ports.js';

export const CLOUD_PORT_METHODS: Readonly<Record<CloudStoreName, readonly string[]>> = {
  agentMessageDraft: ['apply', 'read', 'delete', 'sweepExpired'],
  devices: ['register', 'get', 'revoke', 'list', 'readiness', 'recordCapabilities', 'revocations', 'forget', 'resolveByDeviceId', 'putToken', 'tokenHolder'],
  pairingCodes: ['issue', 'collectExpired'],
  pairing: ['redeemAndRegister'],
  nonces: ['issue', 'consumeIfValid', 'collectExpired', 'deleteDevice'],
  proofReceipts: ['record', 'get'],
  // `BlobContentProxy` has the methods for the bytes, and is no store.
  blobs: ['createUpload', 'observeUpload', 'getDownloadUrl'],
  rateLimiter: ['consume'],
};
