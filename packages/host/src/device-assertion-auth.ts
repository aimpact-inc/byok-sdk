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
  type AssertionKind,
  type DeviceAssertionClaims,
  type DeviceKeyRow,
  type ExpectedBinding,
  type ProofEnvelope,
  type TaskAssertionAgentRef,
  ProofVerifyError,
  deviceAssertion,
  taskAssertion,
} from '@byok-sdk/wire';
import type { DeviceAssertionReplayAuthority, DeviceRecord } from '@byok-sdk/store';
import { type DevicePrincipal, tenantId } from '@byok-sdk/kernel';

/** The key row of a directory record. The one projection every device signature is checked against. */
export function deviceKeyRow(record: DeviceRecord): DeviceKeyRow {
  return {
    tenantId: record.tenantId,
    productId: record.productId,
    deviceId: record.deviceId,
    publicKey: record.devicePublicKey,
    proofKeyId: record.proofKeyId,
    proofKeyEpoch: record.proofKeyEpoch,
    revoked: record.revoked,
  };
}

export interface AuthenticateDeviceAssertionDeps {
  /** Your own current row of the claimed device, or `undefined` for an unknown one. */
  readonly lookupDevice: (deviceId: string) => Promise<DeviceKeyRow | undefined> | DeviceKeyRow | undefined;
  readonly replay: DeviceAssertionReplayAuthority;
  /** What this deployment serves, compared exactly. */
  readonly expected: ExpectedBinding;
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

/**
 * Verify one assertion of `kind` and atomically consume its `jti`.
 *
 * `undefined` for every refusal alike. A failure of the lookup or of the replay
 * store rejects: a store outage must never read as a refused credential, nor
 * degrade to signature-only acceptance. The `jti` is burned only after every
 * check passed, under the schema id of the kind.
 */
async function authenticate<C extends DeviceAssertionClaims>(
  kind: AssertionKind<C>,
  input: unknown,
  deps: AuthenticateDeviceAssertionDeps,
): Promise<{ readonly claims: C; readonly base: AuthenticatedAssertionBase } | undefined> {
  let envelope: ProofEnvelope<C>;
  try {
    envelope = kind.decode(input);
  } catch {
    return undefined;
  }
  const claims = envelope.protected;
  const row = await deps.lookupDevice(claims.deviceId);
  if (row === undefined || row === null) return undefined;
  try {
    await kind.verify(envelope, deps.expected, row, deps.now, deps.maxLifetimeMs);
  } catch (error) {
    if (error instanceof ProofVerifyError) return undefined;
    throw error;
  }

  const device: DevicePrincipal = {
    kind: 'device',
    tenantId: tenantId(row.tenantId),
    productId: row.productId,
    deviceId: row.deviceId,
  };
  const { issuer, audience, jti, issuedAt, expiresAt } = claims;
  const consumed = await deps.replay.consume({
    schema: kind.schema,
    tenantId: device.tenantId,
    issuer,
    productId: device.productId,
    deviceId: device.deviceId,
    audience,
    jti,
    expiresAt,
  });
  return consumed ? { claims, base: { device, issuer, audience, jti, issuedAt, expiresAt } } : undefined;
}

/**
 * Authenticate one device assertion and atomically consume its `jti`.
 * `undefined` for every refusal; a failing lookup or replay store rejects.
 */
export async function authenticateDeviceAssertion(
  input: unknown,
  deps: AuthenticateDeviceAssertionDeps,
): Promise<AuthenticatedDeviceAssertion | undefined> {
  const verified = await authenticate(deviceAssertion, input, deps);
  return verified && { lane: 'device', ...verified.base };
}

/**
 * The same for one TASK assertion. Either lane refuses the other's envelope.
 *
 * What this does NOT decide is contract §8.2(3): that the claimed `taskId`,
 * device and AgentRef belong to a live execution whose frozen offer still
 * authorizes `toolsetId`. That recheck needs the host's own stores and tool
 * registry, and a verified assertion is not a substitute for it.
 */
export async function authenticateTaskAssertion(
  input: unknown,
  deps: AuthenticateDeviceAssertionDeps,
): Promise<AuthenticatedTaskAssertion | undefined> {
  const verified = await authenticate(taskAssertion, input, deps);
  if (verified === undefined) return undefined;
  const { taskId, agentRef, toolsetId } = verified.claims;
  return { lane: 'task', ...verified.base, taskId, agentRef, toolsetId };
}
