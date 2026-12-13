import { describe, expect, it } from 'vitest';

import * as dc from '@byok-sdk/core/direct-channel';
import {
  checkClientKeyStoreVectors,
  checkGoldenHandshakeAndFramingVectors,
  checkGoldenPairingVectors,
  checkPhoneIdentityVectors,
  createMemoryKeyStore,
  expectDirectChannelError,
} from './support/direct-channel-vectors';

describe('direct-channel vectors and pairing', () => {
  it('validates P-256 points, key records, and qr-pinned trustContextBytes', async () => {
    await checkPhoneIdentityVectors(dc);
  });

  it('exercises ClientKeyStore opaque blob contract and custody helpers', async () => {
    await checkClientKeyStoreVectors(createMemoryKeyStore(), dc);
  });

  it('passes golden QR, pairing request/confirmation, and live pairing round trip', async () => {
    await checkGoldenPairingVectors(dc);
  });

  it('passes golden handshake KDF, cross-direction nonces, and byte-exact AEAD wire frames', async () => {
    await checkGoldenHandshakeAndFramingVectors(dc);
  });

  it('validates P-256 JWK <-> raw conversions and rejects malformed inputs', async () => {
    const phoneRecord = await dc.generatePhoneIdentityKeyRecord();
    const phoneKeys = await dc.openPhoneIdentityKeys(phoneRecord);
    const jwk = await dc.p256BytesToPublicJwk(phoneKeys.signingPublicKey);
    expect(await dc.p256PublicJwkToBytes(jwk)).toEqual(phoneKeys.signingPublicKey);

    const hostRecord = await dc.generateHostStaticKeyRecord();
    const hostKeys = await dc.openHostStaticKeys(hostRecord);
    expect(await dc.deriveHostKeyId(hostKeys.signingPublicKey, hostKeys.kemPublicKey)).toBe(hostKeys.hostKeyId);

    await expectDirectChannelError('same host keys', () =>
      dc.deriveHostKeyId(hostKeys.signingPublicKey, hostKeys.signingPublicKey), 'invalid_public_key');
    await expectDirectChannelError('http URL rejected', () =>
      dc.encodeQrPairingPayload({
        hostUrl: 'http://remote.example.test',
        hostSignPublicKey: hostKeys.signingPublicKey,
        hostKemPublicKey: hostKeys.kemPublicKey,
        pairingSecret: dc.generatePairingSecret(),
      }), 'pairing_invalid');
    await expectDirectChannelError('query param rejected in hostUrl', () =>
      dc.encodeQrPairingPayload({
        hostUrl: 'https://remote.example.test/?a=1',
        hostSignPublicKey: hostKeys.signingPublicKey,
        hostKemPublicKey: hostKeys.kemPublicKey,
        pairingSecret: dc.generatePairingSecret(),
      }), 'pairing_invalid');
  });

  it('extracts claimed phoneId purely syntactically without crypto', () => {
    const valid = 'A'.repeat(43);
    expect(dc.extractClaimedPhoneId({ type: 'client_hello', phoneId: valid })).toBe(valid);
    expect(dc.extractClaimedPhoneId({ phoneId: 'short' })).toBeNull();
    expect(dc.extractClaimedPhoneId({ phoneId: `${'A'.repeat(42)}=` })).toBeNull();
    expect(dc.extractClaimedPhoneId(null)).toBeNull();
  });
});
