/**
 * Opaque access token conformance: only SHA-256 hashes are stored with
 * `expiresAt`, expired tokens (`expiresAt <= now`) are invisible, non-32-byte
 * hashes fail closed, and device revocation or machine supersession deletes
 * tokens atomically before the clock advances.
 */
import { installationId } from '@byok-sdk/kernel';
import { describe, expect, it } from 'vitest';
import { deviceDigest, registration, TENANT_A } from './fixtures';
import { withCloudComposition, type CloudCompositionFactory } from './harness';

const hashByte = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const MACHINE = 'a'.repeat(64);
const TOKEN_TTL_MS = 60_000n;

export function runAccessTokenConformance(factory: CloudCompositionFactory): void {
  describe('access tokens', () => {
    it('stores a hashed token for an active device and stops resolving at expiresAt', async () => {
      await withCloudComposition(factory, async (handle) => {
        const { stores } = handle;
        const registered = await stores.devices.register(TENANT_A, registration('token-device'));
        if (registered.outcome !== 'registered') throw new Error(`unexpected outcome: ${registered.outcome}`);
        const nowMs = BigInt(Date.parse(handle.now()));
        const hash = hashByte(1);
        const expiresAt = nowMs + TOKEN_TTL_MS;

        expect(await stores.devices.putToken(TENANT_A, installationId('token-device'), { hash, expiresAt }, nowMs)).toBe(true);
        await expect(stores.devices.putToken(TENANT_A, installationId('token-device'), { hash, expiresAt }, nowMs)).rejects.toThrow();
        expect(await stores.devices.tokenHolder(hash, nowMs)).toEqual(registered.device);
        expect(await stores.devices.tokenHolder(hash, expiresAt - 1n)).toEqual(registered.device);
        expect(await stores.devices.tokenHolder(hash, expiresAt)).toBeUndefined();
        expect(await stores.devices.tokenHolder(hashByte(2), nowMs)).toBeUndefined();
      });
    });

    it('rejects non-32-byte hashes and refuses tokens for unknown or revoked devices', async () => {
      await withCloudComposition(factory, async (handle) => {
        const { stores } = handle;
        const nowMs = BigInt(Date.parse(handle.now()));
        const badHash = new Uint8Array(31).fill(9);

        await expect(stores.devices.putToken(TENANT_A, installationId('missing-device'), { hash: badHash, expiresAt: nowMs + TOKEN_TTL_MS }, nowMs))
          .rejects.toThrow(RangeError);
        expect(await stores.devices.tokenHolder(badHash, nowMs)).toBeUndefined();
        expect(await stores.devices.putToken(TENANT_A, installationId('missing-device'), { hash: hashByte(3), expiresAt: nowMs + TOKEN_TTL_MS }, nowMs))
          .toBe(false);

        await stores.devices.register(TENANT_A, registration('revoked-device'));
        const hash = hashByte(4);
        expect(await stores.devices.putToken(TENANT_A, installationId('revoked-device'), { hash, expiresAt: nowMs + TOKEN_TTL_MS }, nowMs)).toBe(true);
        await stores.devices.revoke(TENANT_A, 'revoked-device');

        expect(await stores.devices.tokenHolder(hash, nowMs)).toBeUndefined();
        expect(await stores.devices.putToken(TENANT_A, installationId('revoked-device'), { hash: hashByte(5), expiresAt: nowMs + TOKEN_TTL_MS }, nowMs))
          .toBe(false);
      });
    });

    it('invalidates the replaced device token atomically on machine supersession', async () => {
      await withCloudComposition(factory, async (handle) => {
        const { stores } = handle;
        const nowMs = BigInt(Date.parse(handle.now()));
        const firstHash = hashByte(6);
        const secondHash = hashByte(7);

        await stores.devices.register(TENANT_A, registration('machine-old', { machineId: MACHINE }));
        expect(await stores.devices.putToken(TENANT_A, installationId('machine-old'), { hash: firstHash, expiresAt: nowMs + TOKEN_TTL_MS }, nowMs)).toBe(true);

        const replaced = await stores.devices.register(TENANT_A, registration('machine-new', {
          machineId: MACHINE,
          expectedDeviceDigest: await deviceDigest(TENANT_A, 'machine-old'),
        }));
        if (replaced.outcome !== 'registered') throw new Error(`unexpected outcome: ${replaced.outcome}`);
        expect(await stores.devices.tokenHolder(firstHash, nowMs)).toBeUndefined();

        expect(await stores.devices.putToken(TENANT_A, installationId('machine-new'), { hash: secondHash, expiresAt: nowMs + TOKEN_TTL_MS }, nowMs)).toBe(true);
        expect(await stores.devices.tokenHolder(secondHash, nowMs)).toEqual(replaced.device);
      });
    });
  });
}
