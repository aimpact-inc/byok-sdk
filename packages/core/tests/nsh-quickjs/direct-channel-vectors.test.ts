import { describe, expect, test } from 'nsh/test';

import * as dc from '../../dist/direct-channel/index.js';
import { checkDirectChannelNegativeVectors } from '../../src/__tests__/support/direct-channel-negative-vectors.ts';
import {
  checkClientKeyStoreVectors,
  checkGoldenHandshakeAndFramingVectors,
  checkGoldenPairingVectors,
  checkPhoneIdentityVectors,
  createMemoryKeyStore,
} from '../../src/__tests__/support/direct-channel-vectors.ts';

describe('direct-channel vectors under Policy::harden', () => {
  test('validates P-256 points, key custody, and ClientKeyStore under Policy::harden', async () => {
    expect(typeof (globalThis as { eval?: unknown }).eval).toBe('undefined');
    expect(() => new Function('return 1')).toThrow('the Function constructor is disabled');
    expect(Object.isFrozen(Object.prototype)).toBe(true);
    await checkPhoneIdentityVectors(dc);
    await checkClientKeyStoreVectors(createMemoryKeyStore(), dc);
  });

  test('passes golden QR and pairing request/confirmation vectors under Policy::harden', async () => {
    await checkGoldenPairingVectors(dc);
  });

  test('passes golden handshake KDF, cross-direction nonces, and wire frames under Policy::harden', async () => {
    await checkGoldenHandshakeAndFramingVectors(dc);
  });

  test('enforces all negative controls (trustMode, pairing, pre-activation, replay/ooo, limits, caps, PoP revocation)', async () => {
    await checkDirectChannelNegativeVectors(dc);
  });
});
