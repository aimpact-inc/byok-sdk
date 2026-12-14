/**
 * Custody addressing for the Host's remote-control static P-256 signing & KEM keys
 * in `platformSecretStore` (`ADR-0079 D3/D4`, `#3091`). Private keys stay strictly
 * in `platformSecretStore` — never in `HostStore`, JSON files, logs, or S1 snapshots.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';

export const remoteHostSecretName = (productId: string): string =>
  `remote-host-${createHash('sha256').update(productId).digest('hex')}`;

/** Custody addressing for remote-access tunnel provider credentials in `platformSecretStore` (#3093). */
export const remoteTunnelSecretName = (
  productId: string,
  provider: 'cloudflare',
  kind: 'cert' | 'token',
): string =>
  `remote-tunnel-${provider}-${kind}-${createHash('sha256').update(productId).digest('hex')}`;

/** All remote-control & tunnel secret keys owned by this productId in `platformSecretStore`. */
export const allRemoteSecretNames = (productId: string): readonly string[] => [
  remoteHostSecretName(productId),
  remoteTunnelSecretName(productId, 'cloudflare', 'cert'),
  remoteTunnelSecretName(productId, 'cloudflare', 'token'),
];

/** Non-secret marker recording only the public `hostKeyId` beside `host/remote-port`. */
export const remoteHostKeyIdFile = (hostStorageRoot: string): string =>
  path.join(hostStorageRoot, 'host', 'remote-key-id');

/** Non-secret persisted onboarding progress outside `host/` so S1 snapshot restore never rolls it back. */
export const remoteOnboardingFile = (hostStorageRoot: string): string =>
  path.join(hostStorageRoot, 'remote', 'onboarding.json');
