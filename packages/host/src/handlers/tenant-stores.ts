/**
 * The stores as a route sees them (§12.6.2, layer 2): each call is for the tenant of the device that asked, so a
 * route cannot name another one. The principal comes from the row of the device, never from what the device says.
 */
import type { DevicePrincipal, TenantId } from '@byok-sdk/kernel';
import type { CloudStores, CoreStores } from '@byok-sdk/store';

type Closed<S, M extends keyof S> = {
  readonly [K in M]: S[K] extends (tenant: TenantId, ...rest: infer A) => infer R ? (...rest: A) => R : never;
};

export interface TenantStores {
  readonly board: Closed<CoreStores['board'], 'list' | 'claim' | 'unclaim' | 'updateStatus'>;
  readonly presence: Closed<CoreStores['presence'], 'publish'>;
  readonly quota: Closed<CoreStores['quota'], 'reserve' | 'readReservation' | 'finalizeReservation' | 'abortReservation'>;
  readonly blobs: Closed<CloudStores['blobs'], 'createUpload' | 'observeUpload' | 'getDownloadUrl'>;
  readonly rateLimiter: Closed<CloudStores['rateLimiter'], 'consume'>;
}

export function tenantStoresFor(principal: DevicePrincipal, core: CoreStores, stores: CloudStores): TenantStores {
  const tenant = principal.tenantId;
  const { board, presence, quota } = core;
  const { blobs, rateLimiter } = stores;
  return {
    board: {
      list: (query) => board.list(tenant, query),
      claim: (input) => board.claim(tenant, input),
      unclaim: (input) => board.unclaim(tenant, input),
      updateStatus: (input) => board.updateStatus(tenant, input),
    },
    presence: { publish: (input) => presence.publish(tenant, input) },
    quota: {
      reserve: (input) => quota.reserve(tenant, input),
      readReservation: (id) => quota.readReservation(tenant, id),
      finalizeReservation: (input) => quota.finalizeReservation(tenant, input),
      abortReservation: (id) => quota.abortReservation(tenant, id),
    },
    blobs: {
      createUpload: (reservation) => blobs.createUpload(tenant, reservation),
      observeUpload: (id, reservation) => blobs.observeUpload(tenant, id, reservation),
      getDownloadUrl: (id) => blobs.getDownloadUrl(tenant, id),
    },
    rateLimiter: { consume: (device, unit, count) => rateLimiter.consume(tenant, device, unit, count) },
  };
}
