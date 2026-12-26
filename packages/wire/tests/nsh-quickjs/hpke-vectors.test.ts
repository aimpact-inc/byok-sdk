import { describe, expect, test } from "nsh/test";

import { hpkeOpenBase, hpkeSealBase } from '../../dist/crypto.js';
import {
  runIndependentInterop,
  runRfc9180A31Conformance,
  runRustHpkeVectorsConformance,
  runWycheproofAesGcmConformance,
  runWycheproofEcdhP256Conformance,
} from '../../src/__tests__/support/hpke-conformance.ts';

describe('@byok-sdk/core HPKE hardened QuickJS parity (Policy::harden)', () => {
  // ADR-0079 D4 release gate: vectors must run under Policy::harden, matching model-route-parity.test.tsx.
  test('runs under Policy::harden: no eval, no Function constructor, frozen shared prototypes', () => {
    expect(typeof (globalThis as { eval?: unknown }).eval).toBe('undefined');
    expect(() => new Function('return 1')).toThrow('the Function constructor is disabled');
    expect(Object.isFrozen(Object.prototype)).toBe(true);
    expect(Object.isFrozen(Array.prototype)).toBe(true);
  });

  test('passes RFC 9180 Appendix A.3.1 base-mode vectors', async () => {
    expect(await runRfc9180A31Conformance()).toBe(6);
  });

  test('passes bidirectional @hpke/core interop', async () => {
    await runIndependentInterop();
  });

  test('passes all 355 Project Wycheproof ECDH P-256 ecpoint vectors', async () => {
    expect(await runWycheproofEcdhP256Conformance()).toEqual({
      total: 355,
      valid: 330,
      invalid: 24,
      compressedRejected: 1,
    });
  });

  test('passes all 137 Project Wycheproof AES-GCM 128/256-bit and zero-IV vectors', async () => {
    expect(await runWycheproofAesGcmConformance()).toEqual({
      total: 137,
      aes128Valid: 40,
      aes128Invalid: 27,
      aes256Valid: 39,
      aes256Invalid: 27,
      zeroIvRejected: 4,
    });
  });

  test('opens all 4 rust-hpke 0.15.2 sealed vectors and rejects tampering', async () => {
    expect(await runRustHpkeVectorsConformance()).toBe(4);
  });

  test('round-trips built @byok-sdk/core/crypto one-shot HPKE and fails closed on tag tampering', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const recipientPublicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const info = new TextEncoder().encode('nsh-quickjs-crypto-info');
    const aad = new TextEncoder().encode('nsh-quickjs-crypto-aad');
    const plaintext = new TextEncoder().encode('hardened-quickjs-hpke-payload-é中');

    const sealed = await hpkeSealBase({ recipientPublicKey, info, aad, plaintext });
    const opened = await hpkeOpenBase({
      recipientPrivateKey: pair.privateKey,
      recipientPublicKey,
      enc: sealed.enc,
      info,
      aad,
      ciphertext: sealed.ciphertext,
    });
    expect(new TextDecoder().decode(opened)).toBe('hardened-quickjs-hpke-payload-é中');

    const tampered = new Uint8Array(sealed.ciphertext);
    tampered[tampered.byteLength - 1]! ^= 1;
    let errorCode: string | undefined;
    try {
      await hpkeOpenBase({
        recipientPrivateKey: pair.privateKey,
        recipientPublicKey,
        enc: sealed.enc,
        info,
        aad,
        ciphertext: tampered,
      });
    } catch (error) {
      errorCode = (error as { code?: string }).code;
    }
    expect(errorCode).toBe('sealed_secret_open_failed');
  });
});
