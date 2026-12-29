/**
 * The pairing verification secret `pv` (#654 design §7.2, D2): generation,
 * the RFC 4648 base32 text form, and the `<pairing code>.<pv>` string. The
 * expected texts come from Python's `base64.b32encode` with the padding
 * removed.
 */
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import { ByokCoreError } from '@byok-sdk/kernel';
import { canonicalizeJson, type JsonObject } from '../attestation';
import type { P256PublicJwk } from '../sealed-payload/primitives';
import type { MemberBundle } from '../sealed-payload/member-bundle';
import { PairingVerification } from '../sealed-payload/pairing-verification';

/** The secret bytes in hexadecimal, and their text. */
const VECTORS = [
  { hex: '000102030405060708090a0b0c0d0e0f', text: 'AAAQEAYEAUDAOCAJBIFQYDIOB4' },
  { hex: 'ff'.repeat(16), text: '77777777777777777777777774' },
  { hex: Buffer.from('byok-pv-vector!!').toString('hex'), text: 'MJ4W62ZNOB3C25TFMN2G64RBEE' },
  { hex: '00'.repeat(16), text: 'A'.repeat(26) },
];

// A made-up bundle: a MAC covers the text of a bundle and checks nothing in it.
const device = {
  v: 1 as const,
  memberId: 'A'.repeat(43),
  signingPublicJwk: generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }) as P256PublicJwk,
  kemPublicJwk: generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }) as P256PublicJwk,
  kemEpoch: 1,
  kemSig: 'A'.repeat(86),
  deviceId: 'device-1',
} as unknown as MemberBundle;

function expectInvalid(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ByokCoreError);
    expect((error as ByokCoreError).code).toBe('sealed_secret_invalid');
    return;
  }
  throw new Error('expected sealed_secret_invalid');
}

describe('pairing verification secret', () => {
  it('generates 128 fresh bits', () => {
    const first = PairingVerification.generate().secretText();
    expect(first).toMatch(/^[A-Z2-7]{26}$/u);
    expect(first).not.toBe(PairingVerification.generate().secretText());
  });

  it('reads and writes RFC 4648 base32 without padding', async () => {
    const data = `byok-pairing-device-mac-v1\n${canonicalizeJson({ tenantId: 'tenant-1', deviceId: 'device-1', member: device as unknown as JsonObject })}`;
    for (const { hex, text } of VECTORS) {
      const verification = PairingVerification.fromSecretText(text);
      expect(verification.secretText()).toBe(text);
      // The MAC says which bytes the text stands for.
      await expect(verification.deviceMac({ tenantId: 'tenant-1', member: device }))
        .resolves.toBe(createHmac('sha256', Buffer.from(hex, 'hex')).update(data).digest('base64url'));
    }
  });

  it('accepts lower case input and writes upper case', () => {
    const { text } = VECTORS[2]!;
    expect(PairingVerification.fromSecretText(text.toLowerCase()).secretText()).toBe(text);
  });

  it('rejects a wrong length, padding, characters outside the alphabet, and nonzero trailing bits', () => {
    const text = VECTORS[0]!.text;
    for (const bad of [
      '',
      text.slice(0, 25),
      `${text}A`,
      `${text}======`,
      `${text.slice(0, 25)}1`,
      `${text.slice(0, 25)}8`,
      ` ${text.slice(1)}`,
      // The last character carries 3 data bits and 2 bits that must be zero.
      `${text.slice(0, 25)}B`,
      `${text.slice(0, 25)}5`,
      // Unicode case mapping must not turn these into ASCII letters.
      `\u017f${text.slice(1)}`,
      `\ufb00${text.slice(2)}`,
    ]) {
      expectInvalid(() => PairingVerification.fromSecretText(bad));
    }
  });

  it('formats and parses <pairing code>.<pv>, splitting on the last dot', () => {
    const verification = PairingVerification.generate();
    for (const code of ['ABCD2345', 'product.code.with.dots', 'x']) {
      const input = verification.toInput(code);
      expect(input).toBe(`${code}.${verification.secretText()}`);
      const parsed = PairingVerification.fromInput(input);
      expect(parsed.pairingCode).toBe(code);
      expect(parsed.verification.secretText()).toBe(verification.secretText());
    }
  });

  it('requires both parts and never treats a bare pairing code as complete', () => {
    const text = VECTORS[0]!.text;
    for (const bad of [
      'ABCD2345',
      `.${text}`,
      `ABCD2345.`,
      `ABCD2345.${text.slice(0, 25)}`,
      `ABCD2345.${text}.`,
      `${text}`,
    ]) {
      expectInvalid(() => PairingVerification.fromInput(bad));
    }
    expectInvalid(() => PairingVerification.generate().toInput(''));
  });

  it('prints nothing of the secret', () => {
    const { text } = VECTORS[2]!;
    const verification = PairingVerification.fromSecretText(text);
    expect(JSON.stringify(verification)).toBe('{}');
    expect(inspect(verification, { showHidden: true })).not.toContain('Uint8Array');
  });

  it('makes and checks nothing after a wipe', async () => {
    const verification = PairingVerification.generate();
    // What a peer without the secret could compute if a wiped value still worked: a MAC under a key of zeros.
    const forged = await PairingVerification.fromSecretText('A'.repeat(26)).deviceMac({ tenantId: 'tenant-1', member: device });
    verification.wipe();
    expectInvalid(() => verification.secretText());
    await expect(verification.verifyDeviceMac({ tenantId: 'tenant-1', deviceId: 'device-1', member: device }, forged))
      .rejects.toMatchObject({ code: 'sealed_secret_invalid' });
  });

  it('refuses the result of a call that a wipe overtakes', async () => {
    const input = { tenantId: 'tenant-1', deviceId: 'device-1', member: device };
    const text = PairingVerification.generate().secretText();
    const mac = await PairingVerification.fromSecretText(text).deviceMac(input);
    const overtaken = async (call: (verification: PairingVerification) => Promise<unknown>) => {
      const verification = PairingVerification.fromSecretText(text);
      const running = call(verification);
      verification.wipe();
      await expect(running).rejects.toMatchObject({ code: 'sealed_secret_invalid' });
    };
    await overtaken((verification) => verification.deviceMac(input));
    await overtaken((verification) => verification.verifyDeviceMac(input, mac));
  });
});
