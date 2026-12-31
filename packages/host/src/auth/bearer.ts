/**
 * The single bearer check every device-facing route shares.
 *
 * The token is an opaque random string whose SHA-256 hash resolves directly
 * against `DeviceDirectory.tokenHolder`. Unknown, malformed, expired, revoked,
 * and wrong-product tokens all return `undefined` identically, so no route can
 * turn a 401 into a cross-tenant or cross-product existence oracle.
 *
 * The returned {@link DevicePrincipal} carries the device row's minted
 * `TenantId`, which is the only legal input to `tenantStoresFor`
 * (`../handlers/tenant-stores.ts`).
 */
import type { DevicePrincipal } from '@byok-sdk/kernel';
import type { Clock, DeviceDirectory } from '@byok-sdk/store';
import { hashAccessToken } from './tokens.js';

export interface BearerAuthDeps {
  readonly devices: DeviceDirectory;
  readonly clock: Clock;
  /**
   * The ONE product this deployment serves, when it serves exactly one.
   *
   * Two deployment shapes, two explicit authorities: a multi-product hosted
   * control plane leaves this absent, and the row is the product authority.
   * A single-product instance (such as `openEmbeddedHost({ productId })`)
   * supplies it so a device registered for another product cannot authenticate
   * on this instance's bearer routes.
   */
  readonly instanceProductId?: string;
}

export function extractBearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1];
}

export async function authenticateBearer(
  header: string | undefined,
  deps: BearerAuthDeps,
): Promise<DevicePrincipal | undefined> {
  const token = extractBearerToken(header);
  if (token === undefined) return undefined;

  const hash = await hashAccessToken(token);
  const device = await deps.devices.tokenHolder(hash, BigInt(deps.clock.now().getTime()));
  if (device === undefined || device.revoked) return undefined;
  if (deps.instanceProductId !== undefined && device.productId !== deps.instanceProductId) {
    return undefined;
  }

  return {
    kind: 'device',
    tenantId: device.tenantId,
    productId: device.productId,
    deviceId: device.deviceId,
  };
}
