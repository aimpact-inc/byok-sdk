import { type DevicePrincipal, isTenantId, tenantId } from '@byok-sdk/kernel';
import type { Clock, DeviceDirectory } from '@byok-sdk/store';
import {
  type DeviceProofClaims,
  type ProofEnvelope,
  type ProofLimits,
  type ProofRequest,
  ProofVerifyError,
  deviceProof,
} from '@byok-sdk/wire';
import { deviceKeyRow } from '../device-assertion-auth.js';

export interface DeviceProofAuthDeps extends ProofLimits {
  readonly devices: DeviceDirectory;
  readonly clock: Clock;
}

export interface AuthenticatedDeviceProof {
  /** Row-derived principal; no protected claim is re-used as authority. */
  readonly device: DevicePrincipal;
  readonly requestId: string;
  readonly operation: string;
  readonly resource: string;
  readonly bodySha256: string;
  readonly bodySize: bigint;
  readonly keyId: string;
  readonly keyEpoch: number;
}

/**
 * Authenticate a request-bound proof from the value of its header. Every
 * rejected state is `undefined`, so a route has one 401 response for malformed
 * input, row misses, revocation, stale epochs, binding changes, clock failures
 * and bad signatures. A failing directory rejects.
 */
export async function authenticateDeviceProof(
  header: string,
  request: ProofRequest,
  deps: DeviceProofAuthDeps,
): Promise<AuthenticatedDeviceProof | undefined> {
  let envelope: ProofEnvelope<DeviceProofClaims>;
  try {
    envelope = deviceProof.decodeHeader(header);
  } catch {
    return undefined;
  }
  const claims = envelope.protected;
  if (!isTenantId(claims.tenantId)) return undefined;
  const row = await deps.devices.get(tenantId(claims.tenantId), claims.deviceId);
  if (row === undefined) return undefined;
  try {
    await deviceProof.verify(envelope, request, deviceKeyRow(row), deps.clock.now(), deps);
  } catch (error) {
    if (error instanceof ProofVerifyError) return undefined;
    throw error;
  }

  return {
    device: {
      kind: 'device',
      tenantId: row.tenantId,
      productId: row.productId,
      deviceId: row.deviceId,
    },
    requestId: claims.requestId,
    operation: claims.operation,
    resource: claims.resource,
    bodySha256: claims.bodySha256,
    bodySize: BigInt(claims.bodySize),
    keyId: row.proofKeyId,
    keyEpoch: row.proofKeyEpoch,
  };
}
