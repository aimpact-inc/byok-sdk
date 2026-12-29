/** What the operator does from Node before a scope can work. */
import { randomBytes } from 'node:crypto';
import type { TenantId } from '@byok-sdk/kernel';
import type { CoreStores } from '@byok-sdk/store';
import type { HostScope, HostScopes } from './host-scopes';

/** Gives a tenant its storage quota. One that has a quota keeps it. */
export async function provisionEntitlement(quota: CoreStores['quota'], tenant: TenantId): Promise<void> {
  if (await quota.readEntitlement(tenant)) return;
  await quota.writeEntitlement(tenant, {
    version: 1n, hardLimitBytes: 1_000_000_000n, maxObjectBytes: 100_000_000n, maxInlineBytes: 1_000_000n, mailboxLimitBytes: 100_000_000n,
    retentionPolicyId: 'default',
  });
}

/**
 * Writes the row of a scope and returns a new session token of its owner. The token before it stops to work. Call
 * `POST /host/bots` afterwards, because only the Worker makes the Bots.
 */
export async function provisionScope(quota: CoreStores['quota'], scopes: HostScopes, scope: HostScope): Promise<string> {
  await provisionEntitlement(quota, scope.tenant);
  const token = randomBytes(24).toString('hex');
  await scopes.put(scope, token);
  return token;
}
