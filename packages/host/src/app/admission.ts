import { type InstallationId, type TenantId, installationId } from '@byok-sdk/kernel';
import { type CloudStores, StoreNotRegisteredError } from '@byok-sdk/store';
import type { Context } from 'hono';
import { type BearerAuthDeps, authenticateBearer } from '../auth/bearer.js';
import { rateLimited } from '../handlers/shared.js';

/** Hears of a device, see `AppOptions.onContact`. */
export interface ContactDeps {
  readonly onContact?: (tenant: TenantId, installation: InstallationId) => Promise<void>;
}

export interface AdmissionDeps {
  readonly bearer: BearerAuthDeps;
  readonly rateLimiter: CloudStores['rateLimiter'];
}

/** The device behind a bearer token. Its row is the authority, not the token. */
export interface Caller {
  readonly tenant: TenantId;
  readonly installation: InstallationId;
  readonly product: string;
}

export function unauthorized(c: Context): Response {
  return c.json({ error: 'unauthorized' }, 401);
}

/** `undefined` for every reason alike, so that an answer never tells which one it was. */
export async function authenticate(c: Context, deps: AdmissionDeps): Promise<Caller | undefined> {
  const device = await authenticateBearer(c.req.header('authorization'), deps.bearer);
  return device === undefined
    ? undefined
    : { tenant: device.tenantId, installation: installationId(device.deviceId), product: device.productId };
}

/** The answer to a device that was revoked while its request ran. Any other error is thrown again. */
export async function refuseRevoked(c: Context, deps: AdmissionDeps, error: unknown): Promise<Response> {
  // The error can also be about another device, for which the product started work.
  if (error instanceof StoreNotRegisteredError && await authenticate(c, deps) === undefined) return unauthorized(c);
  throw error;
}

/** Spends `count` units of the budget of the device. */
export async function spend(
  c: Context,
  deps: AdmissionDeps,
  caller: Caller,
  unit: 'request' | 'envelope',
  count: number,
): Promise<Response | undefined> {
  const admission = await deps.rateLimiter.consume(caller.tenant, caller.installation, unit, count);
  return admission.allowed ? undefined : rateLimited(c, admission.retryAfterMs);
}
