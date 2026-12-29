import { type InstallationId, type TenantId, installationId } from '@byok-sdk/kernel';
import type { CloudStores } from '@byok-sdk/store';
import type { Context } from 'hono';
import { type BearerAuthDeps, authenticateBearer } from '../auth/bearer.js';
import { rateLimited } from '../handlers/shared.js';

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

/** Authenticates, and spends `count` units of the budget of the device. */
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
