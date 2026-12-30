import { generateKeyPairSync, sign } from 'node:crypto';
import { installationId, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store/internal';
import { deviceProof, type DeviceProofClaims } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticateDeviceProof } from '../../auth/device-proof';
import { MAX_DEVICE_PROOF_CLOCK_SKEW_MS } from '@byok-sdk/store/internal';
import { PROOF_RECEIPT_RETENTION_FLOOR_MS } from '../../../../store/src/maintenance.js';
import { createWebCrypto } from '../../auth/web-crypto';
import type { DeviceDirectory } from '@byok-sdk/store';
import { createSqliteStores } from './support/sqlite-cloud';

const TENANT = tenantId('tenant-a');
const BODY = new TextEncoder().encode('{"value":"truth"}');
const PATH = '/byok/records/memory/profile';
const NOW = '2026-08-09T00:00:00.000Z';
const MAX_LIFETIME_MS = 15 * 60_000;

/** The header of any value, a malformed one included. */
const headerOf = (proof: unknown) => Buffer.from(JSON.stringify(proof)).toString('base64url');

function keyPair() {
  const pair = generateKeyPairSync('ed25519');
  const publicJwk = pair.publicKey.export({ format: 'jwk' });
  if (publicJwk.x === undefined) throw new Error('Ed25519 JWK has no x');
  return { privateKey: pair.privateKey, publicKey: publicJwk.x };
}

describe('device proof authentication (I3)', () => {
  const crypto = createWebCrypto();
  const clock = createMutableClock(new Date(NOW));
  const keys = keyPair();
  let devices: DeviceDirectory;
  let bodyHash = '';

  beforeEach(async () => {
    clock.set(new Date(NOW));
    bodyHash = await crypto.sha256(BODY);
    devices = createSqliteStores(clock).cloud.devices;
    await devices.register(TENANT, {
      productId: 'product-a',
      deviceId: installationId('device-a'),
      deviceName: 'daemon',
      devicePublicKey: keys.publicKey,
      proofKeyId: 'identity',
      proofKeyEpoch: 0,
      expectedDeviceDigest: null,
    });
  });

  function claims(
    overrides: Partial<DeviceProofClaims> = {},
  ): DeviceProofClaims {
    return {
      version: 1,
      tenantId: TENANT,
      productId: 'product-a',
      deviceId: 'device-a',
      keyId: 'identity',
      keyEpoch: 0,
      requestId: 'request-a',
      operation: 'truth.write',
      resource: 'memory/profile',
      method: 'PUT',
      path: PATH,
      bodySha256: bodyHash,
      bodySize: BODY.byteLength,
      issuedAt: NOW,
      ...overrides,
    };
  }

  function envelope(protectedClaims: DeviceProofClaims = claims()) {
    return {
      schema: deviceProof.schema,
      algorithm: 'ed25519' as const,
      protected: protectedClaims,
      signature: sign(null, deviceProof.signingInput(protectedClaims), keys.privateKey).toString(
        'base64url',
      ),
    };
  }

  function verify(
    proof: unknown,
    requestOverrides: Partial<{
      method: string;
      path: string;
      operation: string;
      resource: string;
      body: Uint8Array;
    }> = {},
  ) {
    return authenticateDeviceProof(
      headerOf(proof),
      {
        method: 'PUT',
        path: PATH,
        operation: 'truth.write',
        resource: 'memory/profile',
        body: BODY,
        ...requestOverrides,
      },
      { devices, clock },
    );
  }

  it('verifies Node-signed canonical bytes through the Workers-safe WebCrypto path', async () => {
    await expect(verify(envelope())).resolves.toEqual({
      device: {
        kind: 'device',
        tenantId: TENANT,
        productId: 'product-a',
        deviceId: 'device-a',
      },
      requestId: 'request-a',
      operation: 'truth.write',
      resource: 'memory/profile',
      bodySha256: bodyHash,
      bodySize: BigInt(BODY.byteLength),
      keyId: 'identity',
      keyEpoch: 0,
    });
  });

  it.each([
    ['wrong tenant', () => envelope(claims({ tenantId: 'tenant-b' })), {}],
    ['wrong product', () => envelope(claims({ productId: 'product-b' })), {}],
    ['old key epoch', () => envelope(claims({ keyEpoch: 1 })), {}],
    ['key not found', () => envelope(claims({ keyId: 'rotated' })), {}],
    ['resource altered', () => envelope(), { resource: 'memory/other' }],
    ['path altered', () => envelope(), { path: '/byok/records/memory/other' }],
    ['method altered', () => envelope(), { method: 'POST' }],
    ['body altered', () => envelope(), { body: new TextEncoder().encode('{"value":"evil"}') }],
  ] as const)('rejects a valid signature with %s', async (_name, proof, binding) => {
    await expect(verify(proof(), binding)).resolves.toBeUndefined();
  });

  it('rejects a revoked row and a bad signature identically', async () => {
    const valid = envelope();
    await devices.revoke(TENANT, 'device-a');
    await expect(verify(valid)).resolves.toBeUndefined();

    devices = createSqliteStores(clock).cloud.devices;
    await devices.register(TENANT, {
      productId: 'product-a',
      deviceId: installationId('device-a'),
      deviceName: 'daemon',
      devicePublicKey: keys.publicKey,
      proofKeyId: 'identity',
      proofKeyEpoch: 0,
      expectedDeviceDigest: null,
    });
    const corrupted = `${valid.signature[0] === 'A' ? 'B' : 'A'}${valid.signature.slice(1)}`;
    await expect(verify({ ...valid, signature: corrupted })).resolves.toBeUndefined();
  });

  it('rejects clock skew, invalid expiry ordering and excessive proof lifetime', async () => {
    const outsideSkew = new Date(
      Date.parse(NOW) - 60_000 - 1,
    ).toISOString();
    await expect(verify(envelope(claims({ issuedAt: outsideSkew })))).resolves.toBeUndefined();
    await expect(
      verify(envelope(claims({ expiresAt: '2026-08-08T23:59:59.000Z' }))),
    ).resolves.toBeUndefined();
    await expect(
      verify(envelope(claims({ expiresAt: '2026-08-09T00:05:00.001Z' }))),
    ).resolves.toBeUndefined();
  });

  // A receipt recorded at NOW binds a proof issued no later than NOW + skew.
  it('refuses, at the proof receipt retention floor, every proof a receipt recorded at NOW can bind', async () => {
    const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
    const latest = envelope(claims({ issuedAt: at(MAX_DEVICE_PROOF_CLOCK_SKEW_MS) }));
    const longest = envelope(claims({ issuedAt: at(MAX_DEVICE_PROOF_CLOCK_SKEW_MS), expiresAt: at(MAX_DEVICE_PROOF_CLOCK_SKEW_MS + MAX_LIFETIME_MS) }));
    const deps = { devices, clock, clockSkewMs: MAX_DEVICE_PROOF_CLOCK_SKEW_MS, maxLifetimeMs: MAX_LIFETIME_MS };
    const request = { method: 'PUT', path: PATH, operation: 'truth.write', resource: 'memory/profile', body: BODY };
    clock.set(new Date(at(2 * MAX_DEVICE_PROOF_CLOCK_SKEW_MS)));
    // The floor counts on this bound of the store being the one the verifier refuses above.
    await expect(authenticateDeviceProof(headerOf(latest), request, { ...deps, clockSkewMs: MAX_DEVICE_PROOF_CLOCK_SKEW_MS + 1 })).resolves.toBeUndefined();
    await expect(authenticateDeviceProof(headerOf(latest), request, deps)).resolves.toBeDefined();
    await expect(authenticateDeviceProof(headerOf(longest), request, deps)).resolves.toBeDefined();
    clock.set(new Date(at(2 * MAX_DEVICE_PROOF_CLOCK_SKEW_MS + 1)));
    await expect(authenticateDeviceProof(headerOf(latest), request, deps)).resolves.toBeUndefined();
    await expect(authenticateDeviceProof(headerOf(longest), request, deps)).resolves.toBeUndefined();
    clock.set(new Date(at(Number(PROOF_RECEIPT_RETENTION_FLOOR_MS))));
    await expect(authenticateDeviceProof(headerOf(latest), request, deps)).resolves.toBeUndefined();
  });

  it('rejects malformed canonical values before row lookup or verification', async () => {
    const proof = envelope();
    await expect(
      verify({ ...proof, protected: { ...proof.protected, bodySize: 1.5 } }),
    ).resolves.toBeUndefined();
    await expect(
      verify({ ...proof, protected: { ...proof.protected, tenantId: ' tenant-a' } }),
    ).resolves.toBeUndefined();
  });

  it('rejects operationId proofs on an HTTP request instead of accepting two request forms', async () => {
    const { method: _method, path: _path, ...withoutRequestLine } = claims();
    const operationBound = {
      ...withoutRequestLine,
      operationId: 'truth.writeMemory',
    } as DeviceProofClaims;
    await expect(verify(envelope(operationBound))).resolves.toBeUndefined();
  });

  it('verifies a body larger than 1 MiB without changing the proof contract', async () => {
    const large = new Uint8Array(1024 * 1024 + 1);
    large.fill(7);
    const largeHash = await crypto.sha256(large);
    const proof = envelope(claims({ bodySha256: largeHash, bodySize: large.byteLength }));
    await expect(verify(proof, { body: large })).resolves.toBeDefined();
  });

  it('accepts insertion-order permutations because verification rebuilds canonical bytes', async () => {
    const base = claims();
    const reversed = Object.fromEntries(Object.entries(base).reverse()) as DeviceProofClaims;
    await expect(verify(envelope(reversed))).resolves.toBeDefined();
  });
});

describe('device retirement cleanup (#2237)', () => {
  it('a revoke whose state cleanup rejects is recovered by revoking again', async () => {
    const clock = createMutableClock(new Date(NOW));
    const { devices, nonces } = createSqliteStores(clock).cloud;
    vi.spyOn(nonces, 'deleteDevice').mockRejectedValueOnce(new Error('injected nonce cleanup failure'));
    await devices.register(TENANT, {
      productId: 'product-1', deviceId: installationId('device-1'), deviceName: 'device-1',
      devicePublicKey: 'pk-device-1', proofKeyId: 'identity', proofKeyEpoch: 0,
      expectedDeviceDigest: null,
    });
    const [kept, other] = [await nonces.issue(TENANT, 'device-1'), await nonces.issue(TENANT, 'device-1')];

    await expect(devices.revoke(TENANT, 'device-1')).rejects.toThrow('injected nonce cleanup failure');
    await expect(devices.get(TENANT, 'device-1')).resolves.toBeUndefined();
    await expect(nonces.consumeIfValid(TENANT, 'device-1', kept)).resolves.toBe(true);

    await devices.revoke(TENANT, 'device-1');
    await expect(nonces.consumeIfValid(TENANT, 'device-1', other)).resolves.toBe(false);
  });
});
