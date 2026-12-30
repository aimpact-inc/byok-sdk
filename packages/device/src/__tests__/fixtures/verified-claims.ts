import type { AssertionKind, DeviceAssertionClaims, ProofEnvelope } from '@byok-sdk/wire';

/** The claims, after a verification against a row of the device they name with this registered key. */
export async function verifiedClaims<C extends DeviceAssertionClaims>(
  kind: AssertionKind<C>,
  envelope: ProofEnvelope<C>,
  publicKey: string,
): Promise<C> {
  const { issuer, productId, audience, deviceId, issuedAt } = envelope.protected;
  const row = { tenantId: 'tenant-a', productId, deviceId, publicKey, proofKeyId: 'identity', proofKeyEpoch: 0, revoked: false };
  await kind.verify(envelope, { issuer, productId, audience }, row, new Date(issuedAt));
  return envelope.protected;
}
