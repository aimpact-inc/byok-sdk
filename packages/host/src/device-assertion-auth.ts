/**
 * Host-side authentication and single-use replay consumption for device and
 * task assertions.
 *
 * Separated from `device-assertion.ts` (wire envelope/signature verification)
 * and `device-assertion-replay.ts` (store port) because authenticating a
 * request combines wire verification, store replay consumption, and kernel
 * principal minting — a host concern.
 */
import {
  DEVICE_ASSERTION_SCHEMA_ID,
  type DeviceAssertionDeviceRow,
  type DeviceAssertionVerifier,
  TASK_ASSERTION_SCHEMA_ID,
  type TaskAssertionAgentRef,
} from '@byok-sdk/wire';
import {
  DEVICE_ASSERTION_AUDIENCE_MAX_BYTES,
  verifyDeviceAssertion,
  verifyTaskAssertion,
} from '@byok-sdk/wire/internal';
import type { DeviceAssertionReplayAuthority } from '@byok-sdk/store';
import type { DevicePrincipal } from '@byok-sdk/kernel';
import { type TenantId, isTenantId } from '@byok-sdk/kernel';

/** The verifier's complete current row. Claims remain lookup keys, never authority. */
export interface DeviceAssertionAuthorityRow extends DeviceAssertionDeviceRow {
  readonly tenantId: TenantId;
  readonly productId: string;
  readonly deviceId: string;
}

/** Trusted deployment values the host compares with exact string equality. */
export interface DeviceAssertionExpectedBinding {
  readonly issuer: string;
  readonly productId: string;
  readonly audience: string;
}

export interface AuthenticateDeviceAssertionDeps {
  readonly verifier: DeviceAssertionVerifier;
  readonly lookupDevice: (
    deviceId: string,
  ) => Promise<DeviceAssertionAuthorityRow | undefined> | DeviceAssertionAuthorityRow | undefined;
  readonly replay: DeviceAssertionReplayAuthority;
  readonly expected: DeviceAssertionExpectedBinding;
  readonly now: Date;
  readonly maxLifetimeMs?: number;
}

/**
 * What both lanes' results carry: the current-authority principal plus the
 * audit fields of the credential that was spent. Every result names one
 * lane; a consumer that serves both states that union explicitly.
 */
interface AuthenticatedAssertionBase {
  readonly device: DevicePrincipal;
  readonly issuer: string;
  readonly audience: string;
  readonly jti: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

/**
 * Audit-safe result of a consumed DEVICE assertion; no credential or signature
 * is retained.
 *
 * `lane` is the discriminator contract §8.1 requires the result to carry. The
 * two lanes have zero interchange, so a consumer that serves only one of them
 * has to be able to say which — and "which fields are present" is not that
 * statement: a structural check drifts the moment either claim set grows, and
 * an extension relationship would make a task credential satisfy every
 * device-lane type check for free.
 */
export interface AuthenticatedDeviceAssertion extends AuthenticatedAssertionBase {
  readonly lane: 'device';
}

/**
 * Audit-safe result of a consumed TASK assertion; no credential or signature is
 * retained.
 *
 * Separate from {@link AuthenticatedDeviceAssertion}: task authority must
 * never be assignable to device authority (§8.1). The results share audit
 * fields through {@link AuthenticatedAssertionBase} and differ in `lane`;
 * a consumer that accepts both states that union explicitly.
 */
export interface AuthenticatedTaskAssertion extends AuthenticatedAssertionBase {
  readonly lane: 'task';
  readonly taskId: string;
  readonly agentRef: TaskAssertionAgentRef;
  readonly toolsetId: string;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isNonEmptyExactString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function isAuthorityRow(row: unknown, requestedDeviceId: string): row is DeviceAssertionAuthorityRow {
  if (row === null || typeof row !== 'object') return false;
  const candidate = row as Partial<DeviceAssertionAuthorityRow>;
  return (
    isTenantId(candidate.tenantId) &&
    isNonEmptyExactString(candidate.productId) &&
    candidate.deviceId === requestedDeviceId
  );
}

/**
 * Authenticate one device assertion and atomically consume its JTI.
 *
 * All invalid authentication states collapse to `undefined`. Replay-store
 * operational failures reject the promise, allowing a host to return an
 * availability error without ever degrading to signature-only acceptance.
 */
export async function authenticateDeviceAssertion(
  input: unknown,
  deps: AuthenticateDeviceAssertionDeps,
): Promise<AuthenticatedDeviceAssertion | undefined> {
  if (
    !isNonEmptyExactString(deps.expected.issuer) ||
    !isNonEmptyExactString(deps.expected.productId) ||
    !isNonEmptyExactString(deps.expected.audience) ||
    utf8ByteLength(deps.expected.audience) > DEVICE_ASSERTION_AUDIENCE_MAX_BYTES
  ) {
    return undefined;
  }

  let authorityRow: DeviceAssertionAuthorityRow | undefined;
  const claims = await verifyDeviceAssertion(input, {
    verifier: deps.verifier,
    lookupDevice: async (deviceId) => {
      const row = await deps.lookupDevice(deviceId);
      if (!isAuthorityRow(row, deviceId)) return undefined;
      authorityRow = row;
      return { publicKeyJwkX: row.publicKeyJwkX, revoked: row.revoked };
    },
    now: deps.now,
    ...(deps.maxLifetimeMs === undefined ? {} : { maxLifetimeMs: deps.maxLifetimeMs }),
  });
  if (claims === undefined || authorityRow === undefined) return undefined;

  if (
    claims.issuer !== deps.expected.issuer ||
    claims.productId !== deps.expected.productId ||
    claims.audience !== deps.expected.audience ||
    authorityRow.productId !== deps.expected.productId ||
    authorityRow.deviceId !== claims.deviceId
  ) {
    return undefined;
  }

  const consumed = await deps.replay.consume({
    schema: DEVICE_ASSERTION_SCHEMA_ID,
    tenantId: authorityRow.tenantId,
    issuer: claims.issuer,
    productId: authorityRow.productId,
    deviceId: authorityRow.deviceId,
    audience: claims.audience,
    jti: claims.jti,
    expiresAt: claims.expiresAt,
  });
  if (!consumed) return undefined;

  return {
    lane: 'device',
    device: {
      kind: 'device',
      tenantId: authorityRow.tenantId,
      productId: authorityRow.productId,
      deviceId: authorityRow.deviceId,
    },
    issuer: claims.issuer,
    audience: claims.audience,
    jti: claims.jti,
    issuedAt: claims.issuedAt,
    expiresAt: claims.expiresAt,
  };
}

/**
 * Authenticate one task assertion and atomically consume its JTI under the
 * `byok-task-assertion-v1` replay segment.
 *
 * Identical in shape and failure discipline to
 * {@link authenticateDeviceAssertion}: every invalid state collapses to
 * `undefined`, and a replay-store operational failure REJECTS rather than
 * degrading to signature-only acceptance (§8.2(2): an unavailable replay store
 * fails, it does not downgrade authentication).
 *
 * Consumption is the last step, after every binding comparison, so a rejected
 * assertion never burns a key — the "reject before side effects" ordering AC11
 * requires. The frozen-offer check (`taskId`/`agentRef`/`toolsetId` belong to
 * this Execution) is deliberately NOT here: that authority lives in the Host,
 * and a core function that accepted it as an argument would be inviting a
 * caller to synthesize it.
 */
export async function authenticateTaskAssertion(
  input: unknown,
  deps: AuthenticateDeviceAssertionDeps,
): Promise<AuthenticatedTaskAssertion | undefined> {
  if (
    !isNonEmptyExactString(deps.expected.issuer) ||
    !isNonEmptyExactString(deps.expected.productId) ||
    !isNonEmptyExactString(deps.expected.audience) ||
    utf8ByteLength(deps.expected.audience) > DEVICE_ASSERTION_AUDIENCE_MAX_BYTES
  ) {
    return undefined;
  }

  let authorityRow: DeviceAssertionAuthorityRow | undefined;
  const claims = await verifyTaskAssertion(input, {
    verifier: deps.verifier,
    lookupDevice: async (deviceId) => {
      const row = await deps.lookupDevice(deviceId);
      if (!isAuthorityRow(row, deviceId)) return undefined;
      authorityRow = row;
      return { publicKeyJwkX: row.publicKeyJwkX, revoked: row.revoked };
    },
    now: deps.now,
    ...(deps.maxLifetimeMs === undefined ? {} : { maxLifetimeMs: deps.maxLifetimeMs }),
  });
  if (claims === undefined || authorityRow === undefined) return undefined;

  if (
    claims.issuer !== deps.expected.issuer ||
    claims.productId !== deps.expected.productId ||
    claims.audience !== deps.expected.audience ||
    authorityRow.productId !== deps.expected.productId ||
    authorityRow.deviceId !== claims.deviceId
  ) {
    return undefined;
  }

  const consumed = await deps.replay.consume({
    schema: TASK_ASSERTION_SCHEMA_ID,
    tenantId: authorityRow.tenantId,
    issuer: claims.issuer,
    productId: authorityRow.productId,
    deviceId: authorityRow.deviceId,
    audience: claims.audience,
    jti: claims.jti,
    expiresAt: claims.expiresAt,
  });
  if (!consumed) return undefined;

  return {
    lane: 'task',
    device: {
      kind: 'device',
      tenantId: authorityRow.tenantId,
      productId: authorityRow.productId,
      deviceId: authorityRow.deviceId,
    },
    issuer: claims.issuer,
    audience: claims.audience,
    jti: claims.jti,
    issuedAt: claims.issuedAt,
    expiresAt: claims.expiresAt,
    taskId: claims.taskId,
    agentRef: claims.agentRef,
    toolsetId: claims.toolsetId,
  };
}
