/**
 * The product bridge domain (#3290, ADR-0091 D2): the one method a fork's sidebar pages use to reach the Host methods its
 * extension declared (`productMethods` in `extensions/host.ts`). The Host serves only declared methods; a remote client
 * reaches one only when its declaration says `remote: true`.
 */
import type { JsonValue as Json } from '@byok-sdk/core';
import type { BridgeDomain } from '../domain.ts';

export interface ProductMethods {
  /**
   * Calls method `method` of product extension `extensionId` with `params` and answers what it returned. `invalid_params`:
   * an undeclared extension or method; `method_failed`: the method threw.
   */
  'product.call': { params: { extensionId: string; method: string; params?: Json }; result: Json };
}

export const PRODUCT_DOMAIN = {
  renderer: ['product.call'], main: [], shellToHost: [],
} as const satisfies BridgeDomain<ProductMethods>;
