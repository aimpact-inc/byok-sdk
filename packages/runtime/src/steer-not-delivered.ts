// A global symbol, not `instanceof`: the adapters and the daemon are separate ESM bundles.
const STEER_NOT_DELIVERED_BRAND = Symbol.for('@byok-sdk/client/SteerNotDeliveredError/v1');

/** The turn ended, or the runtime process did, before this steer entered the conversation. */
export class SteerNotDeliveredError extends Error {
  constructor(options?: ErrorOptions) {
    super('the turn ended before the runtime took the steer into the conversation', options);
    this.name = 'SteerNotDeliveredError';
    Object.defineProperty(this, STEER_NOT_DELIVERED_BRAND, { value: true });
  }
}

export function isSteerNotDeliveredError(value: unknown): value is SteerNotDeliveredError {
  return typeof value === 'object' && value !== null
    && (value as { readonly [STEER_NOT_DELIVERED_BRAND]?: unknown })[STEER_NOT_DELIVERED_BRAND] === true;
}
