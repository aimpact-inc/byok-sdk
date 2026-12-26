/**
 * Store port for single-use device/task assertion replay tracking.
 *
 * Separated from the wire envelope and verifier (`device-assertion.ts`) so
 * store implementations (`in-memory`, SQLite, Postgres) and maintenance depend
 * only on store/kernel types rather than importing wire modules.
 */
import type { CollectExpiredInput, CollectExpiredResult } from '@byok-sdk/kernel';
import type { TenantId } from '@byok-sdk/kernel';

/**
 * The envelope kinds that share one replay authority.
 *
 * A closed union with no default: contract §8.2(2) requires the replay key to
 * carry an envelope-kind discriminator so the same `jti` presented as a device
 * assertion and as a task assertion occupies two key slots and neither lane can
 * burn the other's. A defaulted or optional field would reintroduce exactly the
 * collision the discriminator exists to prevent, so every caller states its
 * lane and a caller that forgets does not compile.
 */
export type DeviceAssertionReplaySchemaId =
  | 'byok-device-assertion-v1'
  | 'byok-task-assertion-v1';

/** One replay key. Every field is derived from verified claims/current authority. */
export interface DeviceAssertionReplayConsumeInput {
  /** Which signed envelope kind produced this key. Required; never inferred, never defaulted. */
  readonly schema: DeviceAssertionReplaySchemaId;
  readonly tenantId: TenantId;
  readonly issuer: string;
  readonly productId: string;
  readonly deviceId: string;
  readonly audience: string;
  readonly jti: string;
  readonly expiresAt: string;
}

/**
 * Atomic single-use authority. `true` means this caller inserted the key;
 * `false` means it was already consumed. Operational failures throw and must
 * never be translated into authenticated success.
 */
export interface DeviceAssertionReplayAuthority {
  collectExpired(tenant: TenantId, input: CollectExpiredInput): Promise<CollectExpiredResult>;
  consume(input: DeviceAssertionReplayConsumeInput): Promise<boolean>;
}
