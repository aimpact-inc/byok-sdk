/**
 * The pairing verification secret `pv` (#654 design §7.2, D2).
 *
 * The client generates `pv` when it shows a pairing code, and shows
 * `<pairing code>.<pv>`. The user gives that string to the device. The device
 * sends only the pairing code to the Host and keeps `pv`. The Host never sees
 * `pv`, so it cannot replace a member public key during pairing.
 *
 * Text form: RFC 4648 base32 of the 16 bytes, without padding. That is 26
 * characters. The encoder writes upper case. The decoder also accepts lower
 * case, because a person may type the string. The two unused low bits of the
 * last character must be zero, so one value has one upper-case text form.
 *
 * The parser splits on the LAST `.`, because base32 has no `.` and a pairing
 * code may contain one. It requires `pv`: the daemon decides from its own
 * configuration that a pairing needs `pv`, and never infers it from the text.
 *
 * The two pairing MACs (§7.2 steps 3 and 4) key HMAC-SHA-256 with `pv`. The
 * design writes their inputs with `||`. Here each input is a domain tag and
 * the canonical JSON of named fields, so field boundaries are unambiguous and
 * a device MAC never verifies as a client MAC.
 */
import { z } from 'zod';

import { canonicalizeJsonBytes } from '../attestation.js';
import { safeParseTotal } from '../total-parse.js';
import { hmacSha256Verify } from '../webcrypto.js';
import { WIRE_CONTENT_HASH_PATTERN } from '../wire-scalars.js';
import type { MemberBundle } from './member-bundle.js';
import { MemberBundleSchema } from './member-bundle.js';
import {
  base64UrlBytes,
  concat,
  decodeBase64Url,
  encodeBase64Url,
  hmacSha256,
  invalidInput,
  randomBytes,
  utf8,
  type Bytes,
} from './primitives.js';

const SECRET_BYTES = 16;
const SECRET_TEXT_LENGTH = 26;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
// Checked on the raw text, before upper-casing: Unicode case mapping turns
// some non-ASCII characters into ASCII letters (`ſ` to `S`, `ﬀ` to `FF`).
const SECRET_TEXT_PATTERN = /^[A-Za-z2-7]{26}$/u;

function encodeSecret(secret: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of secret) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return out + BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
}

function decodeSecret(text: string): Bytes {
  if (!SECRET_TEXT_PATTERN.test(text)) {
    throw invalidInput(`Pairing verification secret must be ${SECRET_TEXT_LENGTH} base32 characters`);
  }
  const upper = text.toUpperCase();
  const out = new Uint8Array(SECRET_BYTES);
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (const char of upper) {
    buffer = (buffer << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (buffer >>> bits) & 0xff;
    }
    buffer &= (1 << bits) - 1;
  }
  if (buffer !== 0) throw invalidInput('Pairing verification secret has nonzero trailing bits');
  return out as Bytes;
}

/** Domain tag of the MAC the device sends: step 3, `HMAC(pv, device bundle, tenantId, deviceId)`. */
export const DEVICE_PAIRING_MAC_DOMAIN = 'byok-pairing-device-mac-v1\n';
/** Domain tag of the MAC the client sends: step 4, `HMAC(pv, client bundle, chain head)`. */
export const CLIENT_PAIRING_MAC_DOMAIN = 'byok-pairing-client-mac-v1\n';

/** A pairing MAC on the wire: base64url of the 32-byte HMAC-SHA-256 tag. */
const PairingMacSchema = base64UrlBytes(32);

export interface DeviceMacInput {
  readonly tenantId: string;
  /** The device's own bundle. It names the device id. */
  readonly member: MemberBundle;
}

export interface ClientMacInput {
  /** The client's own bundle. A client bundle has no `deviceId`. */
  readonly member: MemberBundle;
  /** The chain head after the client signed `add(device)`. */
  readonly chainHead: { readonly seq: number; readonly hash: string };
}

const ChainHeadSchema = z.strictObject({
  seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  hash: z.string().regex(WIRE_CONTENT_HASH_PATTERN),
});

/** The caller data of the two MAC inputs, read once into plain values. */
const DeviceMacInputSchema = z.object({ tenantId: z.string().min(1), member: MemberBundleSchema });
const ExpectedDeviceSchema = z.object({ deviceId: z.string().min(1) });
const ClientMacInputSchema = z.object({ member: MemberBundleSchema, chainHead: ChainHeadSchema });

function deviceMacInput(input: DeviceMacInput, expected?: { readonly deviceId: string }): Bytes {
  const parsed = safeParseTotal(DeviceMacInputSchema, input);
  const deviceId = parsed.success ? parsed.data.member.deviceId : undefined;
  if (!parsed.success || deviceId === undefined) throw invalidInput('Device pairing MAC input must hold a device member');
  if (expected !== undefined) {
    const named = safeParseTotal(ExpectedDeviceSchema, expected);
    if (!named.success || named.data.deviceId !== deviceId) throw invalidInput('The device member does not name the expected device id');
  }
  const { tenantId, member } = parsed.data;
  return concat(utf8(DEVICE_PAIRING_MAC_DOMAIN), canonicalizeJsonBytes({ tenantId, deviceId, member }));
}

function clientMacInput(input: ClientMacInput): Bytes {
  const parsed = safeParseTotal(ClientMacInputSchema, input);
  if (!parsed.success || parsed.data.member.deviceId !== undefined) {
    throw invalidInput('Client pairing MAC input must hold a client member and a chain head');
  }
  const { member, chainHead } = parsed.data;
  return concat(utf8(CLIENT_PAIRING_MAC_DOMAIN), canonicalizeJsonBytes({ member, chainHead: { seq: chainHead.seq, hash: chainHead.hash } }));
}

/**
 * The verification secret of one pairing. The value prints nothing and has no
 * JSON form. Call {@link PairingVerification.wipe} when the pairing is over: a
 * wiped value throws, and so does a call that still reads the secret, so no MAC
 * is made or checked with a key of zeros.
 */
export class PairingVerification {
  readonly #secret: Bytes;
  #wiped = false;

  private constructor(secret: Bytes) {
    this.#secret = secret;
  }

  /** 128 fresh CSPRNG bits. */
  static generate(): PairingVerification {
    return new PairingVerification(randomBytes(SECRET_BYTES));
  }

  /** Split `<pairing code>.<secret>` on the last `.`. Only the pairing code may go to the Host. */
  static fromInput(text: string): { readonly pairingCode: string; readonly verification: PairingVerification } {
    const dot = text.lastIndexOf('.');
    if (dot <= 0) throw invalidInput('Pairing input must be <pairing code>.<verification secret>');
    return { pairingCode: text.slice(0, dot), verification: PairingVerification.fromSecretText(text.slice(dot + 1)) };
  }

  /** The 26 characters of {@link PairingVerification.secretText}, as the device keeps them until the client answers. */
  static fromSecretText(text: string): PairingVerification {
    return new PairingVerification(decodeSecret(text));
  }

  /** `<pairing code>.<secret>`, the string that the client shows and the user gives to the device. */
  toInput(pairingCode: string): string {
    if (pairingCode.length === 0) throw invalidInput('Pairing code must not be empty');
    return `${pairingCode}.${this.secretText()}`;
  }

  /** The secret alone, in upper case. It never goes to the Host. */
  secretText(): string {
    return encodeSecret(this.#key());
  }

  /** What a device sends: its own bundle, bound to the tenant and to the device id in the bundle. */
  async deviceMac(input: DeviceMacInput): Promise<string> {
    return encodeBase64Url(await this.#with((key) => hmacSha256(key, deviceMacInput(input))));
  }

  /**
   * Check a received device MAC. `deviceId` is the one that the caller
   * expects. Parse the bundle with `parseMemberBundle` first. Returns
   * `false` for a wrong or malformed MAC, or a bundle of another device.
   */
  async verifyDeviceMac(input: DeviceMacInput & { readonly deviceId: string }, mac: unknown): Promise<boolean> {
    return this.#with((key) => hmacVerify(key, () => deviceMacInput(input, input), mac));
  }

  /** What a client sends: its own bundle and the chain head after it added the device. */
  async clientMac(input: ClientMacInput): Promise<string> {
    return encodeBase64Url(await this.#with((key) => hmacSha256(key, clientMacInput(input))));
  }

  /**
   * Check a received client MAC. Parse the bundle with `parseMemberBundle`
   * first. Returns `false` for a wrong or malformed MAC, a device bundle, or a
   * malformed chain head.
   */
  async verifyClientMac(input: ClientMacInput, mac: unknown): Promise<boolean> {
    return this.#with((key) => hmacVerify(key, () => clientMacInput(input), mac));
  }

  /** Overwrite the secret. JavaScript has no drop, so the owner says when. */
  wipe(): void {
    this.#secret.fill(0);
    this.#wiped = true;
  }

  async #with<T>(use: (key: Bytes) => Promise<T>): Promise<T> {
    const result = await use(this.#key());
    this.#key();
    return result;
  }

  #key(): Bytes {
    if (this.#wiped) throw invalidInput('Pairing verification secret was wiped');
    return this.#secret;
  }
}

async function hmacVerify(key: Uint8Array, buildData: () => Bytes, mac: unknown): Promise<boolean> {
  const parsed = safeParseTotal(PairingMacSchema, mac);
  if (!parsed.success) return false;
  let data: Bytes;
  try {
    data = buildData();
  } catch {
    return false;
  }
  return hmacSha256Verify(key, decodeBase64Url(parsed.data, 'mac'), data);
}
