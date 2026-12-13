/**
 * Custody addressing for the Host's remote-control static P-256 signing & KEM keys
 * in `platformSecretStore` (`ADR-0079 D3/D4`, `#3091`). Private keys stay strictly
 * in `platformSecretStore` — never in `HostStore`, JSON files, logs, or S1 snapshots.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';

export const remoteHostSecretName = (productId: string): string =>
  `remote-host-${createHash('sha256').update(productId).digest('hex')}`;

/** Non-secret marker recording only the public `hostKeyId` beside `host/remote-port`. */
export const remoteHostKeyIdFile = (hostStorageRoot: string): string =>
  path.join(hostStorageRoot, 'host', 'remote-key-id');
