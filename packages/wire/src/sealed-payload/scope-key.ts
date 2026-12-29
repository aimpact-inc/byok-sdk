/**
 * Scope keys and key packages (#654 design §7.4, §8.1, §9.1).
 *
 * A scope key `SK(scope, epoch)` is 32 random bytes one member generates.
 * Three values derive from it:
 *
 * - `keyId`: `base64url(HMAC-SHA-256(SK, "byok-scope-key-id-v1"))[0..22]`. It
 *   commits to the key, and the Host cannot derive the key from it.
 * - the content key of one sealed content: `HKDF-SHA-256(SK, salt,
 *   "byok-sdk.sealed.v1.enc")`, with a fresh 32-byte salt per content;
 * - the MAC key of the scope epoch: `HKDF-SHA-256(SK, empty salt,
 *   "byok-sdk.sealed.v1.mac")`.
 *
 * A key package carries SK to one member: HPKE base mode with core's one suite
 * (`hpke.ts`), info `byok-sdk.scope-key.v2`, AAD the canonical JSON of the
 * package's identity fields. HPKE base mode does not authenticate the sender,
 * so the sender member also signs the package.
 *
 * The identity fields include `recipientKemEpoch`, the KEM epoch of the
 * recipient key the package is wrapped to (#654 E5b-2, owner batch §77a), so
 * the Host can refuse a package wrapped to a retired KEM key and the
 * recipient opens only a package wrapped to its current KEM key. Version 2 is
 * the only version; a version 1 package is refused as `key_package_invalid`
 * (#1789).
 */
import { z } from 'zod';

import { canonicalizeJsonBytes } from '../attestation.js';
import { ByokCoreError } from '@byok-sdk/kernel';
import { hpkeOpenBase, hpkeSealBase } from '../hpke.js';
import { safeParseTotal } from '../total-parse.js';
import type { WebCryptoKey } from '../webcrypto.js';
import { KemEpochSchema } from './member-bundle.js';
import { MEMBER_ID_PATTERN, deriveMemberId } from './member-chain.js';
import {
  base64UrlBytes,
  concat,
  decodeBase64Url,
  ecdsaSign,
  ecdsaVerify,
  encodeBase64Url,
  hkdfSha256,
  hmacSha256,
  invalidInput,
  p256PublicKeyBytes,
  randomBytes,
  utf8,
  type Bytes,
  type P256PublicJwk,
} from './primitives.js';

export const SCOPE_KEY_BYTES = 32;

export const SCOPE_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/u;

const KEY_ID_MESSAGE = 'byok-scope-key-id-v1';
const CONTENT_KEY_INFO = 'byok-sdk.sealed.v1.enc';
const MAC_KEY_INFO = 'byok-sdk.sealed.v1.mac';

/** Byte length of the per-content HKDF salt. */
export const SEALED_SALT_BYTES = 32;

export const SCOPE_KEY_PACKAGE_V2 = 2;
export const SCOPE_KEY_HPKE_INFO_V2 = 'byok-sdk.scope-key.v2';
/** Prepended to the canonical package bytes the sender signs. */
export const SCOPE_KEY_PACKAGE_V2_DOMAIN_PREFIX = 'byok-scope-key-package-v2\n';

const P256_POINT_BYTES = 65;
const AEAD_TAG_BYTES = 16;

let withBytes: <T>(key: ScopeKey, use: (secret: Bytes) => Promise<T>) => Promise<T>;
let fromBytes: (bytes: Uint8Array) => ScopeKey;

/**
 * The key of one scope epoch. The value prints nothing and has no JSON form.
 * Its owner calls {@link ScopeKey.wipe} at the end: a wiped value throws, and
 * so does a call that still reads the key then, so nothing is sealed or opened
 * with a key of zeros. {@link ScopeKey.copy} gives work in flight a key of its
 * own.
 */
export class ScopeKey {
  readonly #secret: Bytes;
  #wiped = false;

  private constructor(secret: Bytes) {
    if (secret.byteLength !== SCOPE_KEY_BYTES) throw invalidInput(`Scope key must be ${SCOPE_KEY_BYTES} bytes`);
    this.#secret = secret;
  }

  static {
    withBytes = async (key, use) => {
      const result = await use(key.#live());
      // A wipe while `use` ran can have put zeros into the result.
      key.#live();
      return result;
    };
    fromBytes = (bytes) => new ScopeKey(bytes as Bytes);
  }

  /** A fresh key from the platform CSPRNG. */
  static generate(): ScopeKey {
    return new ScopeKey(randomBytes(SCOPE_KEY_BYTES));
  }

  /** Names the key without telling anything about it. */
  async id(): Promise<string> {
    const mac = await withBytes(this, (secret) => hmacSha256(secret, utf8(KEY_ID_MESSAGE)));
    return encodeBase64Url(mac.subarray(0, 16));
  }

  /**
   * Wrap the key for one member and sign the version 2 package. `scope` says
   * what it is the key of. A signing private key that does not pair with
   * `sender.signingPublicJwk` throws `sealed_secret_invalid`.
   */
  async wrap(scope: ScopeEpoch, recipient: KemRecipient, sender: MemberSigner): Promise<ScopeKeyPackage> {
    const parsed = safeParseTotal(PackageIdentitySchema, {
      v: SCOPE_KEY_PACKAGE_V2,
      tenantId: scope.tenantId,
      scopeId: scope.scopeId,
      epoch: scope.epoch,
      keyId: await this.id(),
      recipient: recipient.memberId,
      recipientKemEpoch: recipient.kemEpoch,
      sender: await deriveMemberId(sender.signingPublicJwk),
    });
    if (!parsed.success) throw invalidInput('Scope key package input is invalid');
    const identity = parsed.data;
    const recipientPublicKey = await p256PublicKeyBytes(recipient.kemPublicJwk);
    const { enc, ciphertext } = await withBytes(this, (plaintext) =>
      hpkeSealBase({ recipientPublicKey, info: utf8(SCOPE_KEY_HPKE_INFO_V2), aad: packageAad(identity), plaintext }));
    const unsigned = { ...identity, enc: encodeBase64Url(enc), ciphertext: encodeBase64Url(ciphertext) };
    return { ...unsigned, sig: await ecdsaSign(sender.signingPublicJwk, sender.signingPrivateKey, packageSigningInput(unsigned)) };
  }

  copy(): ScopeKey {
    // `slice` of a Node Buffer would share the bytes.
    return new ScopeKey(new Uint8Array(this.#live()));
  }

  /** Overwrite the key. JavaScript has no drop, so the owner says when. */
  wipe(): void {
    this.#secret.fill(0);
    this.#wiped = true;
  }

  #live(): Bytes {
    if (this.#wiped) throw invalidInput('Scope key was wiped');
    return this.#secret;
  }
}

/**
 * A key that takes over `bytes`: {@link ScopeKey.wipe} overwrites them.
 * @internal For an opened package and for test vectors. Stripped from the published declarations.
 */
export function scopeKeyFromBytes(bytes: Uint8Array): ScopeKey {
  return fromBytes(bytes);
}

/** What a scope key is the key of. */
export interface ScopeEpoch {
  readonly tenantId: string;
  readonly scopeId: string;
  readonly epoch: number;
}

/** The KEM key to wrap to: of a member of the verified chain (a bundle fits), or this member's own next key. */
export interface KemRecipient {
  readonly memberId: string;
  readonly kemPublicJwk: P256PublicJwk;
  readonly kemEpoch: number;
}

/** The signing key pair of the member that sends. */
export interface MemberSigner {
  readonly signingPublicJwk: P256PublicJwk;
  readonly signingPrivateKey: WebCryptoKey;
}

/** The AES-256-GCM key of one sealed content. Each content has its own salt, so each key encrypts once. */
export async function deriveSealedContentKey(scopeKey: ScopeKey, salt: Uint8Array): Promise<Bytes> {
  if (salt.byteLength !== SEALED_SALT_BYTES) throw invalidInput(`Sealed content salt must be ${SEALED_SALT_BYTES} bytes`);
  return withBytes(scopeKey, (secret) => hkdfSha256(secret, salt, CONTENT_KEY_INFO, 32));
}

/**
 * The content-MAC key of one scope epoch. The design's salt is empty; HMAC
 * pads its key with zeros, so 32 zero bytes give the same output, and no
 * runtime has to accept a zero-length HKDF salt.
 */
export async function deriveSealedMacKey(scopeKey: ScopeKey): Promise<Bytes> {
  return withBytes(scopeKey, (secret) => hkdfSha256(secret, new Uint8Array(32), MAC_KEY_INFO, 32));
}

export interface ScopeKeyPackage {
  readonly v: typeof SCOPE_KEY_PACKAGE_V2;
  readonly tenantId: string;
  readonly scopeId: string;
  readonly epoch: number;
  readonly keyId: string;
  /** Member id of the member that can open the package. */
  readonly recipient: string;
  /** Member id of the member that sealed and signed the package. */
  readonly sender: string;
  /** HPKE encapsulated key: base64url of a 65-byte uncompressed P-256 point. */
  readonly enc: string;
  /** HPKE ciphertext of the scope key: base64url of 48 bytes. */
  readonly ciphertext: string;
  /** Sender's ECDSA P-256 / SHA-256 signature, base64url of the 64-byte P1363 form. */
  readonly sig: string;
  /** The KEM epoch of the recipient key the package is wrapped to. */
  readonly recipientKemEpoch: number;
}

const ScopeKeyPackageSchema = z.strictObject({
  v: z.literal(SCOPE_KEY_PACKAGE_V2),
  tenantId: z.string().min(1),
  scopeId: z.string().min(1),
  epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  keyId: z.string().regex(SCOPE_KEY_ID_PATTERN),
  recipient: z.string().regex(MEMBER_ID_PATTERN),
  sender: z.string().regex(MEMBER_ID_PATTERN),
  enc: base64UrlBytes(P256_POINT_BYTES),
  ciphertext: base64UrlBytes(SCOPE_KEY_BYTES + AEAD_TAG_BYTES),
  sig: base64UrlBytes(64),
  // Last, as the field version 2 added: the parsed identity, and so the sealed package's JSON, keep their key order.
  recipientKemEpoch: KemEpochSchema,
});

type PackageIdentity = Omit<ScopeKeyPackage, 'enc' | 'ciphertext' | 'sig'>;

/** HPKE AAD: the canonical JSON of the package's identity fields. */
function packageAad({ enc: _enc, ciphertext: _ciphertext, sig: _sig, ...identity }: PackageIdentity & Partial<ScopeKeyPackage>): Uint8Array {
  return canonicalizeJsonBytes(identity);
}

/** The bytes the sender signs: every field except `sig`, after the domain prefix. */
function packageSigningInput({ sig: _sig, ...pkg }: Omit<ScopeKeyPackage, 'sig'> & { readonly sig?: string }): Bytes {
  return concat(utf8(SCOPE_KEY_PACKAGE_V2_DOMAIN_PREFIX), canonicalizeJsonBytes(pkg));
}

const PackageIdentitySchema = ScopeKeyPackageSchema.omit({ enc: true, ciphertext: true, sig: true });

export interface OpenScopeKeyPackageInput {
  readonly package: unknown;
  /** What the caller asked the Host for. A package for anything else is refused. */
  readonly expected: ScopeEpoch;
  /** The own key pair. The package must name its KEM epoch. */
  readonly recipient: KemRecipient & { readonly kemPrivateKey: WebCryptoKey };
  /** The signing key the caller's verified chain holds for `package.sender`. */
  readonly senderSigningPublicJwk: P256PublicJwk;
}

export type ScopeKeyPackageOpenResult =
  | { readonly ok: true; readonly scopeKey: ScopeKey; readonly keyId: string }
  | {
    readonly ok: false;
    readonly reason: 'key_package_invalid' | 'key_package_signature_invalid' | 'key_package_open_failed';
  };

/**
 * Verify and open one key package, in this order: shape; addressed to this
 * recipient and its KEM epoch for the expected tenant, scope and epoch;
 * sender key matches the sender id; sender signature; HPKE open; key
 * length; and `keyId` equal to the opened key's own id. Nothing here throws
 * for hostile input.
 */
export async function openScopeKeyPackage(input: OpenScopeKeyPackageInput): Promise<ScopeKeyPackageOpenResult> {
  const parsed = safeParseTotal(ScopeKeyPackageSchema, input.package);
  if (!parsed.success) return { ok: false, reason: 'key_package_invalid' };
  const pkg = parsed.data;
  if (
    pkg.recipient !== input.recipient.memberId
    || pkg.recipientKemEpoch !== input.recipient.kemEpoch
    || pkg.tenantId !== input.expected.tenantId
    || pkg.scopeId !== input.expected.scopeId
    || pkg.epoch !== input.expected.epoch
    || pkg.sender !== (await deriveMemberId(input.senderSigningPublicJwk))
  ) {
    return { ok: false, reason: 'key_package_invalid' };
  }
  if (!(await ecdsaVerify(input.senderSigningPublicJwk, pkg.sig, packageSigningInput(pkg)))) {
    return { ok: false, reason: 'key_package_signature_invalid' };
  }
  let opened: Uint8Array;
  try {
    opened = await hpkeOpenBase({
      recipientPrivateKey: input.recipient.kemPrivateKey,
      recipientPublicKey: await p256PublicKeyBytes(input.recipient.kemPublicJwk),
      enc: decodeBase64Url(pkg.enc, 'enc'),
      info: utf8(SCOPE_KEY_HPKE_INFO_V2),
      aad: packageAad(pkg),
      ciphertext: decodeBase64Url(pkg.ciphertext, 'ciphertext'),
    });
  } catch (error) {
    if (error instanceof ByokCoreError) return { ok: false, reason: 'key_package_open_failed' };
    throw error;
  }
  if (opened.byteLength !== SCOPE_KEY_BYTES) {
    opened.fill(0);
    return { ok: false, reason: 'key_package_open_failed' };
  }
  const scopeKey = scopeKeyFromBytes(opened);
  // A signed package whose key does not match its own key id came from a
  // faulty or hostile member; it opens nothing.
  if ((await scopeKey.id()) !== pkg.keyId) {
    scopeKey.wipe();
    return { ok: false, reason: 'key_package_open_failed' };
  }
  return { ok: true, scopeKey, keyId: pkg.keyId };
}
