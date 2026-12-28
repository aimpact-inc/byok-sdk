/**
 * Runtime-neutral HPKE conformance checks, shared by the Vitest suites (Node),
 * `hpke-bun-probe.ts` (Bun), and `tests/nsh-quickjs/hpke-vectors.test.ts`
 * (hardened NSH QuickJS `Policy::harden`). Every check throws on the first
 * mismatch so a caller can only report success after all of them ran.
 *
 * Oracles:
 * 1. RFC 9180 Appendix A.3.1 (base mode, P-256/SHA-256/AES-128-GCM) test
 *    vectors, transcribed into `../fixtures/rfc9180-a3-1-base.json`.
 * 2. `@hpke/core` — an independent HPKE implementation, a test-only
 *    devDependency — in both directions.
 * 3. Project Wycheproof (`C2SP/wycheproof`, commit `c0cfeee0654850a5f407628a00381e6e685227cd`,
 *    Apache-2.0):
 *    - `../fixtures/wycheproof-ecdh-secp256r1-ecpoint.json`
 *      (`testvectors_v1/ecdh_secp256r1_ecpoint_test.json`,
 *       sha256 `648f16d077caf2400d02331ca51f44744c72c799830c8d0595d0b18b6dd9f886`)
 *    - `../fixtures/wycheproof-aes-gcm.json`
 *      (`testvectors_v1/aes_gcm_test.json`,
 *       sha256 `985e5ecc172e181eaf49e89508b9470dcf478002eb7e8559c707eb42dc97dfe7`)
 */
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from '@hpke/core';

import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  deriveEcdhP256Bits,
  type WebCryptoKey,
} from '../../webcrypto';
import vectors from '../fixtures/rfc9180-a3-1-base.json';
import rustHpkeVectors from '../fixtures/rust-hpke-interop-vectors.json';
import wycheproofAesGcm from '../fixtures/wycheproof-aes-gcm.json';
import wycheproofEcdh from '../fixtures/wycheproof-ecdh-secp256r1-ecpoint.json';
import {
  hpkeAeadOpen,
  hpkeAeadSeal,
  hpkeNonce,
  hpkeOpenBase,
  hpkeSealBase,
  importP256PublicKey,
  setupBaseRecipient,
  setupBaseSender,
  type HpkeBaseKeySchedule,
} from '../../hpke';
import { encodeBase64Url } from '../../sealed-provider-secret';

export function fromHex(value: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(value.length / 2);
  for (let index = 0; index < out.length; index += 1) out[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function assertHex(label: string, actual: Uint8Array, expected: string): void {
  if (toHex(actual) !== expected) throw new Error(`${label} mismatch: ${toHex(actual)} != ${expected}`);
}

/** Import a raw P-256 scalar + its uncompressed public point as a WebCrypto ECDH private key. */
export async function importP256PrivateKey(skHex: string, pkHex: string, extractable = false): Promise<WebCryptoKey> {
  const pk = fromHex(pkHex);
  return crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      d: encodeBase64Url(fromHex(skHex)),
      x: encodeBase64Url(pk.subarray(1, 33)),
      y: encodeBase64Url(pk.subarray(33, 65)),
    },
    { name: 'ECDH', namedCurve: 'P-256' },
    extractable,
    ['deriveBits'],
  );
}

/** Runs every A.3.1 base-mode check; returns the number of encryptions verified. */
export async function runRfc9180A31Conformance(): Promise<number> {
  if (vectors.mode !== 0 || vectors.kem_id !== 16 || vectors.kdf_id !== 1 || vectors.aead_id !== 1) {
    throw new Error('fixture is not the A.3.1 base-mode suite');
  }
  const info = fromHex(vectors.info);
  const pkR = fromHex(vectors.pkRm);
  const sender = await setupBaseSender(pkR, info, {
    privateKey: await importP256PrivateKey(vectors.skEm, vectors.pkEm),
    publicKey: fromHex(vectors.pkEm),
  });
  assertHex('enc', sender.enc, vectors.enc);
  assertHex('shared_secret', sender.schedule.sharedSecret, vectors.shared_secret);
  assertHex('key', sender.schedule.key, vectors.key);
  assertHex('base_nonce', sender.schedule.baseNonce, vectors.base_nonce);
  assertHex('exporter_secret', sender.schedule.exporterSecret, vectors.exporter_secret);

  const recipient = await setupBaseRecipient(
    fromHex(vectors.enc),
    await importP256PrivateKey(vectors.skRm, vectors.pkRm),
    pkR,
    info,
  );
  assertHex('recipient shared_secret', recipient.sharedSecret, vectors.shared_secret);
  assertHex('recipient key', recipient.key, vectors.key);
  assertHex('recipient base_nonce', recipient.baseNonce, vectors.base_nonce);

  for (const encryption of vectors.encryptions) {
    assertHex(`nonce ${encryption.sequence}`, hpkeNonce(sender.schedule.baseNonce, encryption.sequence), encryption.nonce);
    const sealed = await hpkeAeadSeal(sender.schedule, encryption.sequence, fromHex(encryption.aad), fromHex(encryption.pt));
    assertHex(`ct ${encryption.sequence}`, sealed, encryption.ct);
    const opened = await hpkeAeadOpen(recipient, encryption.sequence, fromHex(encryption.aad), fromHex(encryption.ct));
    assertHex(`pt ${encryption.sequence}`, opened, encryption.pt);
  }
  return vectors.encryptions.length;
}

function independentSuite(): CipherSuite {
  return new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() });
}

/** Both directions against `@hpke/core`, with fresh keys and non-empty info/aad. */
export async function runIndependentInterop(): Promise<void> {
  const suite = independentSuite();
  const info = new TextEncoder().encode('byok-sdk interop info');
  const aad = new TextEncoder().encode('byok-sdk interop aad');
  const plaintext = new TextEncoder().encode('interop plaintext é中');

  // ours -> theirs
  const theirRecipient = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const theirPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', theirRecipient.publicKey));
  const ours = await hpkeSealBase({ recipientPublicKey: theirPublicRaw, info, aad, plaintext });
  const theirOpen = await suite.createRecipientContext({ recipientKey: theirRecipient.privateKey, enc: new Uint8Array(ours.enc).buffer, info: info.buffer });
  const theirPlain = new Uint8Array(await theirOpen.open(new Uint8Array(ours.ciphertext).buffer, aad.buffer));
  if (toHex(theirPlain) !== toHex(plaintext)) throw new Error('independent implementation could not open our ciphertext');

  // theirs -> ours
  const ourRecipient = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ourPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ourRecipient.publicKey));
  const sender = await suite.createSenderContext({ recipientPublicKey: ourRecipient.publicKey, info: info.buffer });
  const theirCiphertext = new Uint8Array(await sender.seal(plaintext.buffer, aad.buffer));
  const ourPlain = await hpkeOpenBase({
    recipientPrivateKey: ourRecipient.privateKey,
    recipientPublicKey: ourPublicRaw,
    enc: new Uint8Array(sender.enc),
    info,
    aad,
    ciphertext: theirCiphertext,
  });
  if (toHex(ourPlain) !== toHex(plaintext)) throw new Error('we could not open the independent implementation ciphertext');
}

/**
 * Minimal PKCS#8 DER prefix for an RFC 5915 P-256 `ECPrivateKey` (omitting the
 * optional `publicKey` field) followed directly by a 32-byte big-endian scalar.
 */
const PKCS8_P256_SCALAR_PREFIX = fromHex('3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420');

function normalizeP256Scalar(scalarHex: string): Uint8Array<ArrayBuffer> {
  let raw = fromHex(scalarHex);
  // Wycheproof encodes positive big-endian scalars with an optional leading 0x00 sign byte.
  while (raw.byteLength > 32 && raw[0] === 0) raw = raw.subarray(1) as Uint8Array<ArrayBuffer>;
  if (raw.byteLength > 32) throw new Error(`P-256 private scalar exceeds 32 bytes: ${scalarHex}`);
  const out = new Uint8Array(32);
  out.set(raw, 32 - raw.byteLength);
  return out;
}

/** Import a raw P-256 private scalar (without its public coordinates) as a WebCrypto ECDH key. */
export async function importP256PrivateKeyPkcs8(scalarHex: string, extractable = false): Promise<WebCryptoKey> {
  const scalar = normalizeP256Scalar(scalarHex);
  const der = new Uint8Array(PKCS8_P256_SCALAR_PREFIX.byteLength + 32);
  der.set(PKCS8_P256_SCALAR_PREFIX, 0);
  der.set(scalar, PKCS8_P256_SCALAR_PREFIX.byteLength);
  return crypto.subtle.importKey(
    'pkcs8',
    der,
    { name: 'ECDH', namedCurve: 'P-256' },
    extractable,
    ['deriveBits'],
  );
}

async function expectCoreErrorCode(label: string, action: () => Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await action();
  } catch (error) {
    if ((error as { code?: string }).code === expectedCode) return;
    throw new Error(`${label}: expected ByokCoreError(${expectedCode}), got ${(error as { code?: string }).code ?? String(error)}`);
  }
  throw new Error(`${label}: expected ByokCoreError(${expectedCode}), but resolved`);
}

async function expectReject(label: string, action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch {
    return;
  }
  throw new Error(`${label}: expected rejection, but resolved`);
}

export interface WycheproofEcdhSummary {
  readonly total: number;
  readonly valid: number;
  readonly invalid: number;
  readonly compressedRejected: number;
}

/**
 * Runs all 355 Project Wycheproof `ecdh_secp256r1_ecpoint_test.json` vectors
 * against `hpke.ts` (`importP256PublicKey`, `hpkeSealBase`, `setupBaseRecipient`)
 * and `webcrypto.ts` (`deriveEcdhP256Bits`).
 */
export async function runWycheproofEcdhP256Conformance(): Promise<WycheproofEcdhSummary> {
  if (wycheproofEcdh.algorithm !== 'ECDH' || wycheproofEcdh.testGroups.length !== 1) {
    throw new Error('unexpected Wycheproof ECDH fixture structure');
  }
  const group = wycheproofEcdh.testGroups[0]!;
  if (group.curve !== 'secp256r1' || group.encoding !== 'ecpoint') {
    throw new Error(`unexpected Wycheproof ECDH group: ${group.curve}/${group.encoding}`);
  }

  const privateKeyCache = new Map<string, WebCryptoKey>();
  const getPrivateKey = async (scalarHex: string): Promise<WebCryptoKey> => {
    let key = privateKeyCache.get(scalarHex);
    if (key === undefined) {
      key = await importP256PrivateKeyPkcs8(scalarHex);
      privateKeyCache.set(scalarHex, key);
    }
    return key;
  };

  const validRecipientPriv = await importP256PrivateKey(vectors.skRm, vectors.pkRm);
  const validRecipientPub = fromHex(vectors.pkRm);
  const probeInfo = new TextEncoder().encode('wycheproof-ecdh-probe');
  const probeAad = new TextEncoder().encode('wycheproof-ecdh-aad');
  const probePlaintext = new TextEncoder().encode('wycheproof-ecdh-pt');

  let valid = 0;
  let invalid = 0;
  let compressedRejected = 0;

  for (const tc of group.tests) {
    const pub = fromHex(tc.public);
    if (tc.result === 'valid') {
      const privKey = await getPrivateKey(tc.private);
      const pubKey = await importP256PublicKey(pub);
      const dh = await deriveEcdhP256Bits(privKey, pubKey);
      assertHex(`wycheproof ecdh tcId=${tc.tcId}`, dh, tc.shared);

      // Exercise the full HPKE key schedule on normal (tcId=1) and all-zero DH x-coordinate (tcId=3).
      if (tc.tcId === 1 || tc.tcId === 3) {
        const schedule = await setupBaseRecipient(pub, privKey, validRecipientPub, probeInfo);
        const sealed = await hpkeAeadSeal(schedule, 0, probeAad, probePlaintext);
        const opened = await hpkeAeadOpen(schedule, 0, probeAad, sealed);
        assertHex(`wycheproof ecdh hpke roundtrip tcId=${tc.tcId}`, opened, toHex(probePlaintext));
      }
      valid += 1;
    } else if (tc.result === 'invalid' || tc.result === 'acceptable') {
      if (tc.result === 'acceptable' && !tc.flags.includes('CompressedPoint')) {
        throw new Error(`wycheproof ecdh tcId=${tc.tcId}: unexpected acceptable vector without CompressedPoint flag`);
      }
      await expectCoreErrorCode(`wycheproof ecdh import tcId=${tc.tcId}`, () => importP256PublicKey(pub), 'sealed_secret_invalid');
      await expectCoreErrorCode(
        `wycheproof ecdh seal tcId=${tc.tcId}`,
        () => hpkeSealBase({ recipientPublicKey: pub, info: probeInfo, aad: probeAad, plaintext: probePlaintext }),
        'sealed_secret_invalid',
      );
      await expectCoreErrorCode(
        `wycheproof ecdh recipient tcId=${tc.tcId}`,
        () => setupBaseRecipient(pub, validRecipientPriv, validRecipientPub, probeInfo),
        'sealed_secret_invalid',
      );
      if (tc.result === 'acceptable') compressedRejected += 1;
      else invalid += 1;
    } else {
      throw new Error(`wycheproof ecdh tcId=${tc.tcId}: unsupported result ${String(tc.result)}`);
    }
  }

  const total = valid + invalid + compressedRejected;
  if (total !== 355 || valid !== 330 || invalid !== 24 || compressedRejected !== 1) {
    throw new Error(`unexpected Wycheproof ECDH counts: total=${total} valid=${valid} invalid=${invalid} compressedRejected=${compressedRejected}`);
  }
  return { total, valid, invalid, compressedRejected };
}

export interface WycheproofAesGcmSummary {
  readonly total: number;
  readonly aes128Valid: number;
  readonly aes128Invalid: number;
  readonly aes256Valid: number;
  readonly aes256Invalid: number;
  readonly zeroIvRejected: number;
}

const ZERO_32 = new Uint8Array(32);

/**
 * Runs Project Wycheproof `aes_gcm_test.json` vectors matching the parameter
 * space of `@byok-sdk/core`:
 * - AES-128-GCM, 96-bit IV, 128-bit tag (67 vectors) via `hpkeAeadSeal`/`hpkeAeadOpen` (seq 0)
 * - AES-256-GCM, 96-bit IV, 128-bit tag (66 vectors) via `aesGcmEncrypt`/`aesGcmDecrypt`
 * - Zero-length IV rejection (4 vectors, 128-bit and 256-bit keys) via `aesGcmEncrypt`/`aesGcmDecrypt`
 */
export async function runWycheproofAesGcmConformance(): Promise<WycheproofAesGcmSummary> {
  if (wycheproofAesGcm.algorithm !== 'AES-GCM') {
    throw new Error('unexpected Wycheproof AES-GCM fixture structure');
  }

  let aes128Valid = 0;
  let aes128Invalid = 0;
  let aes256Valid = 0;
  let aes256Invalid = 0;
  let zeroIvRejected = 0;

  for (const group of wycheproofAesGcm.testGroups) {
    if ((group.keySize !== 128 && group.keySize !== 256) || group.tagSize !== 128) continue;
    if (group.ivSize !== 96 && group.ivSize !== 0) continue;

    for (const tc of group.tests) {
      const key = fromHex(tc.key);
      const iv = fromHex(tc.iv);
      const aad = fromHex(tc.aad);
      const msg = fromHex(tc.msg);
      const ct = fromHex(tc.ct);
      const tag = fromHex(tc.tag);
      const combined = new Uint8Array(ct.byteLength + tag.byteLength);
      combined.set(ct, 0);
      combined.set(tag, ct.byteLength);

      if (group.ivSize === 0) {
        if (tc.result !== 'invalid') throw new Error(`wycheproof gcm zero-IV tcId=${tc.tcId} unexpectedly marked ${tc.result}`);
        await expectReject(`wycheproof gcm zero-IV encrypt tcId=${tc.tcId}`, () => aesGcmEncrypt({ key, nonce: iv, aad, plaintext: msg }));
        await expectReject(`wycheproof gcm zero-IV decrypt tcId=${tc.tcId}`, () => aesGcmDecrypt({ key, nonce: iv, aad, ciphertext: combined }));
        zeroIvRejected += 1;
        continue;
      }

      if (group.keySize === 128) {
        const schedule: HpkeBaseKeySchedule = {
          sharedSecret: ZERO_32,
          key,
          baseNonce: iv,
          exporterSecret: ZERO_32,
        };
        if (tc.result === 'valid') {
          const sealed = await hpkeAeadSeal(schedule, 0, aad, msg);
          assertHex(`wycheproof gcm-128 seal tcId=${tc.tcId}`, sealed, `${tc.ct}${tc.tag}`);
          const opened = await hpkeAeadOpen(schedule, 0, aad, combined);
          assertHex(`wycheproof gcm-128 open tcId=${tc.tcId}`, opened, tc.msg);
          aes128Valid += 1;
        } else if (tc.result === 'invalid') {
          await expectCoreErrorCode(
            `wycheproof gcm-128 open tcId=${tc.tcId}`,
            () => hpkeAeadOpen(schedule, 0, aad, combined),
            'sealed_secret_open_failed',
          );
          aes128Invalid += 1;
        } else {
          throw new Error(`wycheproof gcm-128 tcId=${tc.tcId}: unsupported result ${String(tc.result)}`);
        }
      } else {
        if (tc.result === 'valid') {
          const sealed = await aesGcmEncrypt({ key, nonce: iv, aad, plaintext: msg });
          assertHex(`wycheproof gcm-256 encrypt tcId=${tc.tcId}`, sealed, `${tc.ct}${tc.tag}`);
          const opened = await aesGcmDecrypt({ key, nonce: iv, aad, ciphertext: combined });
          assertHex(`wycheproof gcm-256 decrypt tcId=${tc.tcId}`, opened, tc.msg);
          aes256Valid += 1;
        } else if (tc.result === 'invalid') {
          await expectReject(
            `wycheproof gcm-256 decrypt tcId=${tc.tcId}`,
            () => aesGcmDecrypt({ key, nonce: iv, aad, ciphertext: combined }),
          );
          aes256Invalid += 1;
        } else {
          throw new Error(`wycheproof gcm-256 tcId=${tc.tcId}: unsupported result ${String(tc.result)}`);
        }
      }
    }
  }

  const total = aes128Valid + aes128Invalid + aes256Valid + aes256Invalid + zeroIvRejected;
  if (total !== 137 || aes128Valid !== 40 || aes128Invalid !== 27 || aes256Valid !== 39 || aes256Invalid !== 27 || zeroIvRejected !== 4) {
    throw new Error(
      `unexpected Wycheproof AES-GCM counts: total=${total} aes128=${aes128Valid}+${aes128Invalid} aes256=${aes256Valid}+${aes256Invalid} zeroIv=${zeroIvRejected}`,
    );
  }
  return { total, aes128Valid, aes128Invalid, aes256Valid, aes256Invalid, zeroIvRejected };
}

/**
 * Opens every `rust-hpke`-sealed golden envelope in `rust-hpke-interop-vectors.json`
 * through one-shot `hpkeOpenBase` and asserts tag, AAD, and info tampering fail closed.
 */
export async function runRustHpkeVectorsConformance(): Promise<number> {
  if (
    rustHpkeVectors.suite.mode !== 0
    || rustHpkeVectors.suite.kem_id !== 16
    || rustHpkeVectors.suite.kdf_id !== 1
    || rustHpkeVectors.suite.aead_id !== 1
  ) {
    throw new Error('rust-hpke fixture is not the base P-256/SHA-256/AES-128-GCM suite');
  }

  for (const vector of rustHpkeVectors.vectors) {
    const recipientPrivateKey = await importP256PrivateKey(vector.skRm, vector.pkRm);
    const recipientPublicKey = fromHex(vector.pkRm);
    const enc = fromHex(vector.enc);
    const info = fromHex(vector.info);
    const aad = fromHex(vector.aad);
    const ciphertext = fromHex(vector.ct);

    const opened = await hpkeOpenBase({
      recipientPrivateKey,
      recipientPublicKey,
      enc,
      info,
      aad,
      ciphertext,
    });
    assertHex(`rust-hpke vector ${vector.name}`, opened, vector.pt);

    const tamperedCt = new Uint8Array(ciphertext);
    tamperedCt[tamperedCt.byteLength - 1]! ^= 1;
    await expectCoreErrorCode(
      `rust-hpke tampered tag ${vector.name}`,
      () => hpkeOpenBase({ recipientPrivateKey, recipientPublicKey, enc, info, aad, ciphertext: tamperedCt }),
      'sealed_secret_open_failed',
    );

    const tamperedAad = new Uint8Array(aad.byteLength + 1);
    tamperedAad.set(aad, 0);
    tamperedAad[aad.byteLength] = 0xff;
    await expectCoreErrorCode(
      `rust-hpke tampered aad ${vector.name}`,
      () => hpkeOpenBase({ recipientPrivateKey, recipientPublicKey, enc, info, aad: tamperedAad, ciphertext }),
      'sealed_secret_open_failed',
    );

    const tamperedInfo = new Uint8Array(info.byteLength + 1);
    tamperedInfo.set(info, 0);
    tamperedInfo[info.byteLength] = 0x01;
    await expectCoreErrorCode(
      `rust-hpke tampered info ${vector.name}`,
      () => hpkeOpenBase({ recipientPrivateKey, recipientPublicKey, enc, info: tamperedInfo, aad, ciphertext }),
      'sealed_secret_open_failed',
    );
  }

  if (rustHpkeVectors.vectors.length !== 4) {
    throw new Error(`expected 4 rust-hpke interop vectors, got ${rustHpkeVectors.vectors.length}`);
  }
  return rustHpkeVectors.vectors.length;
}
