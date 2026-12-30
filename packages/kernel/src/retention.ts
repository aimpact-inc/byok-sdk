import { ByokCoreError } from './errors.js';
import { assertCanonicalTimestamp } from './time.js';

/** How long the Host keeps what only a repetition still needs, in milliseconds. */
export type Keep = bigint & { readonly __byokKeep: unique symbol };

/** The shortest time: whoever got no answer may ask again for days. */
export const DEFAULT_KEEP = (7n * 24n * 60n * 60n * 1000n) as Keep;

/** @throws {RangeError} when it is shorter than {@link DEFAULT_KEEP}. */
export function keep(ms: bigint): Keep {
  if (ms < DEFAULT_KEEP) throw new RangeError(`keepMs (${ms}) must be at least ${DEFAULT_KEEP} (7 days)`);
  return ms as Keep;
}

export interface CollectExpiredInput {
  readonly now: string;
  readonly limit: number;
}
export interface CollectExpiredCounts {
  readonly removed: number;
  readonly expired: number;
  readonly releasedBytes: bigint;
}
export interface CollectExpiredResult extends CollectExpiredCounts {
  readonly more: boolean;
}
export function assertCollectExpiredInput(input: CollectExpiredInput): void {
  assertCanonicalTimestamp(input.now, 'now');
  if (!Number.isSafeInteger(input.limit) || input.limit <= 0) {
    throw new ByokCoreError('retention_input_invalid', 'collectExpired limit must be a positive safe integer.');
  }
}
/** A committed partial result remains visible when external deletion fails. */
export class CollectExpiredFailure extends ByokCoreError {
  constructor(
    readonly committed: CollectExpiredCounts,
    readonly failedRows: number,
    readonly more?: boolean,
    options?: ErrorOptions,
  ) {
    super('retention_collect_failed', 'Retention collection did not complete.', options);
  }
}
