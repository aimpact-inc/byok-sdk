/**
 * Sealed content v2 (#654 design §8.1, §8.2, §8.6, §9.1).
 *
 * A member seals the fields one category moves out of a payload. The result is
 * a header the Host may read — version, suite, category, scope, chain head,
 * sender, salt, nonce, padded length, content MAC and signature — and the
 * ciphertext bytes. {@link Sealer} puts a short ciphertext into the message and
 * gives a long one back as a {@link PendingUpload}.
 *
 * The plaintext is the canonical JSON of the moved fields. It is framed before
 * encryption: `u32be(contentLength) || content || zeros`, padded in 256-byte
 * steps up to 16 KiB and with Padmé above. The frame is inside the AEAD, so the
 * length and the padding are authenticated, and one content has exactly one
 * legal padded length.
 *
 * The AAD binds every identity the Host could otherwise swap: tenant, scope,
 * epoch, key id, chain head, sender, message family, direction, the write's
 * identity, target device, Agent, the task's sealing categories, padded length
 * and content MAC. Envelope `id`, `seq` and `ts` stay out, so an envelope that
 * a dead-letter replay re-encodes still opens.
 *
 * `sig` is the sender's own signature over the AAD, the salt, the nonce and the
 * SHA-256 of the ciphertext. The receiver verifies it with the signing key its
 * verified member chain holds for the sender, before it asks for a scope key.
 *
 * `contentMac` is a keyed MAC over category, family, identity and plaintext. The
 * Host compares two submissions of one identity by it, without a key.
 *
 * A blob field is sealed by the same frame and key rule, before its outer
 * content. Its AAD is the outer AAD without `paddedLength` and `contentMac`,
 * plus its own `paddedLength` and the JSON Pointer `fieldPath` to its BlobRef.
 * The outer content names it by the SHA-256 of its ciphertext, so the outer
 * signature covers it too.
 */
import { z } from 'zod';

import { canonicalizeJson, canonicalizeJsonBytes, type JsonObject } from '../attestation.js';
import { ByokCoreError } from '@byok-sdk/kernel';
import { safeParseTotal } from '../total-parse.js';
import { aesGcmDecrypt, aesGcmEncrypt } from '../webcrypto.js';
import type { SealedPayload } from '../sealed-payload.js';
import { SEALED_INLINE_MAX_PADDED_LENGTH, WIRE_CONTENT_HASH_PATTERN, isWireCanonicalTimestamp } from '../wire-scalars.js';
import { MEMBER_ID_PATTERN, deriveMemberId } from './member-chain.js';
import {
  base64UrlBytes,
  concat,
  decodeBase64Url,
  ecdsaSign,
  ecdsaVerify,
  encodeBase64Url,
  hex,
  hmacSha256,
  invalidInput,
  randomBytes,
  sha256,
  utf8,
  type Bytes,
  type P256PublicJwk,
} from './primitives.js';
import {
  SCOPE_KEY_ID_PATTERN,
  SEALED_SALT_BYTES,
  deriveSealedContentKey,
  deriveSealedMacKey,
  type MemberSigner,
  type ScopeKey,
} from './scope-key.js';
import { canonicalizeSealedJson } from './sealed-json.js';

export const SEALED_CONTENT_VERSION = 2;

/** The key derivation and the cipher; v2 kept those of v1. A new suite is a new constant and a new capability, never a parser branch. */
export const SEALED_CONTENT_SUITE = 'byok-sealed-v1.hkdf-sha256.aes-256-gcm';

/** C1–C4, in their canonical order. A task's sealing categories are listed in this order. */
export const SEALED_CATEGORIES = ['task-input', 'agent-message', 'task-output', 'memory-projection'] as const;
export type SealedCategory = (typeof SEALED_CATEGORIES)[number];

export const SEALED_DIRECTIONS = ['server-to-daemon', 'daemon-to-server'] as const;
export type SealedDirection = (typeof SEALED_DIRECTIONS)[number];

export const SEALED_NONCE_BYTES = 12;
const SEALED_SIGNATURE_BYTES = 64;

/** @internal Shared with `sealed-blob.ts`. Stripped from the published declarations. */
export const AEAD_TAG_BYTES = 16;
const FRAME_HEADER_BYTES = 4;
const ALIGNED_FRAME_LIMIT = 16 * 1024;
const FRAME_ALIGNMENT = 256;
const MAX_CONTENT_LENGTH = 0xffff_ffff;

/** Prepended to the signed bytes, so a content signature never verifies as another signed object. */
const SIGNATURE_DOMAIN_PREFIX = 'byok-sealed-content-v2\n';
const CONTENT_MAC_PREFIX = 'byok-content-mac-v1\n';
const CONTENT_MAC_PATTERN = /^hmac-sha256:[0-9a-f]{64}$/u;

/** Dot-separated lowercase words, e.g. `task.offer`. It can never hold the MAC's `\n` separator. */
const FAMILY_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u;
const IDENTITY_FIELD_PATTERN = /^[a-z][A-Za-z0-9]*$/u;
/** The one family that binds no device (design §6.3). */
const ROUTINE_TEMPLATE_FAMILY = 'routine.template';

// ---------------------------------------------------------------------------
// Padding and framing (§8.1, §8.6)
// ---------------------------------------------------------------------------

/** `floor(log2(value))` for a positive safe integer, without floating-point logarithms. */
function floorLog2(value: number): number {
  let exponent = 0;
  for (let remaining = value; remaining >= 2; remaining = Math.floor(remaining / 2)) exponent += 1;
  return exponent;
}

/**
 * The one legal padded length of a frame whose unpadded length is
 * `frameLength` (`4 + contentLength`). Up to 16 KiB: the next multiple of 256.
 * Above: Padmé — `E = floor(log2 n)`, `S = floor(log2 E) + 1`, rounded up to a
 * multiple of `2^(E − S)`, which adds less than 6.25%.
 */
export function sealedPaddedLength(frameLength: number): number {
  if (!Number.isSafeInteger(frameLength) || frameLength < FRAME_HEADER_BYTES) {
    throw invalidInput('Sealed frame length must be a safe integer of at least 4');
  }
  if (frameLength <= ALIGNED_FRAME_LIMIT) return Math.ceil(frameLength / FRAME_ALIGNMENT) * FRAME_ALIGNMENT;
  const exponent = floorLog2(frameLength);
  const step = 2 ** (exponent - (floorLog2(exponent) + 1));
  return Math.ceil(frameLength / step) * step;
}

/**
 * Total on any number: zod runs this refinement even after the integer checks fail.
 * @internal Shared with `sealed-blob.ts`. Stripped from the published declarations.
 */
export function isLegalPaddedLength(paddedLength: number): boolean {
  return Number.isSafeInteger(paddedLength)
    && paddedLength >= FRAME_ALIGNMENT
    && sealedPaddedLength(paddedLength) === paddedLength;
}

/** `u32be(contentLength) || content || zeros`, as long as {@link sealedPaddedLength} says. */
export function encodeSealedFrame(content: Uint8Array): Bytes {
  if (content.byteLength > MAX_CONTENT_LENGTH) throw invalidInput('Sealed content exceeds the 32-bit frame length');
  const frame = new Uint8Array(sealedPaddedLength(FRAME_HEADER_BYTES + content.byteLength));
  new DataView(frame.buffer).setUint32(0, content.byteLength, false);
  frame.set(content, FRAME_HEADER_BYTES);
  return frame as Bytes;
}

/**
 * The content of a decrypted frame, or `undefined` when one of the five
 * receiver checks fails: frame length equals `paddedLength`; the content fits;
 * `paddedLength` is the padded length of exactly this content; every padding
 * byte is zero; the content is within the message type's plaintext limit.
 */
export function decodeSealedFrame(frame: Uint8Array, paddedLength: number, maxContentLength: number): Uint8Array | undefined {
  if (frame.byteLength !== paddedLength || paddedLength < FRAME_HEADER_BYTES) return undefined;
  const contentLength = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, false);
  if (contentLength > paddedLength - FRAME_HEADER_BYTES) return undefined;
  if (sealedPaddedLength(FRAME_HEADER_BYTES + contentLength) !== paddedLength) return undefined;
  if (contentLength > maxContentLength) return undefined;
  for (let index = FRAME_HEADER_BYTES + contentLength; index < paddedLength; index += 1) {
    if (frame[index] !== 0) return undefined;
  }
  return frame.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + contentLength);
}

// ---------------------------------------------------------------------------
// Header and binding
// ---------------------------------------------------------------------------

const NonEmptyStringSchema = z.string().min(1);
/** @internal Shared with `sealed-blob.ts`. Stripped from the published declarations. */
export const PositiveIntegerSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** What the Host may read of one sealed content. The ciphertext travels next to it. */
export const SealedContentHeaderV2Schema = z.strictObject({
  v: z.literal(SEALED_CONTENT_VERSION),
  suite: z.literal(SEALED_CONTENT_SUITE),
  category: z.enum(SEALED_CATEGORIES),
  scope: z.strictObject({
    id: NonEmptyStringSchema,
    epoch: PositiveIntegerSchema,
    keyId: z.string().regex(SCOPE_KEY_ID_PATTERN),
  }),
  chainHead: z.strictObject({
    seq: PositiveIntegerSchema,
    hash: z.string().regex(WIRE_CONTENT_HASH_PATTERN),
  }),
  sender: z.string().regex(MEMBER_ID_PATTERN),
  salt: base64UrlBytes(SEALED_SALT_BYTES),
  nonce: base64UrlBytes(SEALED_NONCE_BYTES),
  paddedLength: PositiveIntegerSchema.refine(isLegalPaddedLength, 'must be a legal padded frame length'),
  contentMac: z.string().regex(CONTENT_MAC_PATTERN),
  /** ECDSA P-256 / SHA-256 by the sender's signing key, base64url of the 64-byte P1363 form. */
  sig: base64UrlBytes(SEALED_SIGNATURE_BYTES),
});
export type SealedContentHeaderV2 = z.infer<typeof SealedContentHeaderV2Schema>;
const UnsignedHeaderSchema = SealedContentHeaderV2Schema.omit({ sig: true });

function isCanonicalCategoryList(categories: readonly SealedCategory[]): boolean {
  return categories.every((category, index) =>
    index === 0 || SEALED_CATEGORIES.indexOf(categories[index - 1]!) < SEALED_CATEGORIES.indexOf(category));
}

/**
 * What the receiver knows from its own context and the payload's plaintext
 * fields. The receiver builds it; the sealed bytes never supply it.
 */
export interface SealedBinding {
  readonly tenantId: string;
  /** Message family, e.g. `task.offer`, or `routine.template`. */
  readonly family: string;
  readonly direction: SealedDirection;
  /** The write's identity: `{ taskId }`, `{ messageId }`, … or `{ routineId, definitionVersion }`. */
  readonly identity: { readonly [field: string]: string | number };
  /** Target device. `null` only for the `routine.template` family, which binds no device. */
  readonly deviceId: string | null;
  readonly agentRef: { readonly agentId: string; readonly profileRevision: string } | null;
  /** The task's `sealing.categories`, unique and in {@link SEALED_CATEGORIES} order. */
  readonly categories: readonly SealedCategory[];
  /** A `routine.template`'s expiry; `null` for every other family. */
  readonly notAfter: string | null;
}

/** @internal Shared with `sealed-blob.ts`. Stripped from the published declarations. */
export const SealedBindingSchema = z
  .strictObject({
    tenantId: NonEmptyStringSchema,
    family: z.string().regex(FAMILY_PATTERN),
    direction: z.enum(SEALED_DIRECTIONS),
    identity: z
      .record(
        z.string().regex(IDENTITY_FIELD_PATTERN),
        z.union([NonEmptyStringSchema, z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)]),
      )
      .refine((identity) => Object.keys(identity).length > 0, 'identity must name at least one field'),
    deviceId: z.union([z.null(), NonEmptyStringSchema]),
    agentRef: z.union([z.null(), z.strictObject({ agentId: NonEmptyStringSchema, profileRevision: NonEmptyStringSchema })]),
    categories: z.array(z.enum(SEALED_CATEGORIES)).min(1).refine(isCanonicalCategoryList, 'categories must be unique and in canonical order'),
    notAfter: z.union([z.null(), z.string().refine(isWireCanonicalTimestamp, 'must be a canonical UTC instant')]),
  })
  .superRefine((binding, ctx) => {
    const template = binding.family === ROUTINE_TEMPLATE_FAMILY;
    if ((binding.deviceId === null) !== template || (binding.notAfter === null) === template) {
      ctx.addIssue({
        code: 'custom',
        path: ['deviceId'],
        message: 'a routine template binds an expiry and no device; every other family binds a device and no expiry',
      });
    }
  });
/** @internal Shared with `sealed-blob.ts`. Stripped from the published declarations. */
export type ParsedBinding = z.infer<typeof SealedBindingSchema>;

/** @internal Shared with `sealed-blob.ts`. Stripped from the published declarations. */
export function parseBinding(binding: SealedBinding): ParsedBinding {
  const parsed = safeParseTotal(SealedBindingSchema, binding);
  if (!parsed.success) throw invalidInput('Sealed content binding is invalid');
  return parsed.data;
}

/** @internal Shared with `sealed-blob.ts`. Stripped from the published declarations. */
export function assertMaxContentLength(maxContentLength: number): void {
  if (!Number.isSafeInteger(maxContentLength) || maxContentLength < 0 || maxContentLength > MAX_CONTENT_LENGTH) {
    throw invalidInput('Sealed content limit must be a non-negative 32-bit integer');
  }
}

/**
 * The header fields that do not depend on the plaintext. A blob is sealed before its outer content, so it knows only these.
 * @internal Shared with `sealed-blob.ts`. Stripped from the published declarations.
 */
export type SealedAadContext = Pick<SealedContentHeaderV2, 'v' | 'suite' | 'category' | 'scope' | 'chainHead' | 'sender'>;

/**
 * The 16 AAD members that the outer content and its blobs share (§8.2, §8.1).
 * @internal Shared with `sealed-blob.ts`. Stripped from the published declarations.
 */
export function bindingAad(header: SealedAadContext, binding: ParsedBinding) {
  return {
    v: header.v,
    suite: header.suite,
    category: header.category,
    tenantId: binding.tenantId,
    scopeId: header.scope.id,
    epoch: header.scope.epoch,
    keyId: header.scope.keyId,
    chainHead: { seq: header.chainHead.seq, hash: header.chainHead.hash },
    sender: header.sender,
    family: binding.family,
    direction: binding.direction,
    identity: binding.identity,
    deviceId: binding.deviceId,
    agentRef: binding.agentRef === null
      ? null
      : { agentId: binding.agentRef.agentId, profileRevision: binding.agentRef.profileRevision },
    categories: [...binding.categories],
    notAfter: binding.notAfter,
  };
}

/** The header before it is signed. */
type UnsignedHeader = Omit<SealedContentHeaderV2, 'sig'>;

function aadBytes(header: UnsignedHeader, binding: ParsedBinding): Uint8Array {
  return canonicalizeJsonBytes({ ...bindingAad(header, binding), paddedLength: header.paddedLength, contentMac: header.contentMac });
}

/** The canonical AAD bytes of a header under a binding (§8.2). */
export function sealedContentAad(header: SealedContentHeaderV2, binding: SealedBinding): Uint8Array {
  const parsed = safeParseTotal(SealedContentHeaderV2Schema, header);
  if (!parsed.success) throw invalidInput('Sealed content header is invalid');
  return aadBytes(parsed.data, parseBinding(binding));
}

/**
 * `SIGNATURE_DOMAIN_PREFIX || AAD || salt || nonce || SHA-256(ciphertext)`.
 * Everything after the AAD has a fixed length, so the input splits one way.
 */
async function signingInput(header: UnsignedHeader, aad: Uint8Array, ciphertext: Uint8Array): Promise<Bytes> {
  return concat(
    utf8(SIGNATURE_DOMAIN_PREFIX),
    aad,
    decodeBase64Url(header.salt, 'salt'),
    decodeBase64Url(header.nonce, 'nonce'),
    await sha256(ciphertext),
  );
}

// ---------------------------------------------------------------------------
// Plaintext and content MAC (§9.1)
// ---------------------------------------------------------------------------

function isNonEmptyPlainObject(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.keys(value).length > 0;
}

/** The plaintext text, with the RFC 8785 number rule (#786). The AAD and the MAC identity keep `canonicalizeJson`. */
function canonicalPlaintext(plaintext: JsonObject): string {
  try {
    if (isNonEmptyPlainObject(plaintext)) return canonicalizeSealedJson(plaintext);
  } catch (cause) {
    // A throwing getter or proxy trap reaches here too, from either check; the caller sees one typed error.
    throw new ByokCoreError('sealed_secret_invalid', 'Sealed plaintext is not canonical JSON', { cause });
  }
  throw invalidInput('Sealed plaintext must be a non-empty plain JSON object');
}

/** Decoded content, only when it is the canonical JSON text of a non-empty plain object. */
function parseCanonicalPlaintext(content: Uint8Array): { readonly value: JsonObject; readonly text: string } | undefined {
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
    value = JSON.parse(text);
    if (!isNonEmptyPlainObject(value) || canonicalizeSealedJson(value as JsonObject) !== text) return undefined;
  } catch {
    return undefined;
  }
  return { value: value as JsonObject, text };
}

/**
 * `"hmac-sha256:" + hex(HMAC-SHA-256(K_mac, "byok-content-mac-v1\n" || category
 * || "\n" || family || "\n" || canonicalJson(identity) || "\n" || plaintext))`.
 * No field before the plaintext can hold a raw `\n`, so the input splits one way.
 */
async function contentMacOf(scopeKey: ScopeKey, category: SealedCategory, binding: ParsedBinding, plaintextText: string): Promise<string> {
  const macKey = await deriveSealedMacKey(scopeKey);
  try {
    const input = `${CONTENT_MAC_PREFIX}${category}\n${binding.family}\n${canonicalizeJson(binding.identity)}\n${plaintextText}`;
    return `hmac-sha256:${hex(await hmacSha256(macKey, utf8(input)))}`;
  } finally {
    macKey.fill(0);
  }
}

/** The content MAC of one plaintext under one scope key (§9.1). */
export async function sealedContentMac(input: {
  readonly scopeKey: ScopeKey;
  readonly category: SealedCategory;
  readonly binding: SealedBinding;
  readonly plaintext: JsonObject;
}): Promise<string> {
  return contentMacOf(input.scopeKey, input.category, parseBinding(input.binding), canonicalPlaintext(input.plaintext));
}

// ---------------------------------------------------------------------------
// Seal and open
// ---------------------------------------------------------------------------

/** @internal Shared with `sealed-blob.ts`. Stripped from the published declarations. */
export async function aesGcm(
  mode: 'encrypt' | 'decrypt',
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  data: Uint8Array,
): Promise<Bytes> {
  return mode === 'encrypt'
    ? aesGcmEncrypt({ key, nonce, aad, plaintext: data })
    : aesGcmDecrypt({ key, nonce, aad, ciphertext: data });
}

/** What one member seals one category of one write with. */
export interface SealerParts {
  readonly scopeKey: ScopeKey;
  readonly scopeId: string;
  /** The epoch of `scopeKey`. */
  readonly epoch: number;
  /** The member chain head the sender verified before sealing. */
  readonly chainHead: { readonly seq: number; readonly hash: string };
  /** The header names its member id, and the key signs the content. */
  readonly sender: MemberSigner;
  readonly category: SealedCategory;
  readonly binding: SealedBinding;
}

/**
 * The salt and nonce of one seal, for test vectors only.
 * @internal Stripped from the published declarations.
 */
export interface SealedContentRandomness {
  readonly salt: Uint8Array;
  readonly nonce: Uint8Array;
}

/** A content that is ready for its message, or that is too long for one, so its ciphertext is uploaded first. */
export type SealedContent =
  | { readonly kind: 'inline'; readonly fields: SealedPayload & { readonly ciphertext: string } }
  | { readonly kind: 'blob'; readonly upload: PendingUpload };

let pendingUpload: (header: SealedContentHeaderV2, ciphertext: Uint8Array, reference: { readonly contentHash: string; readonly size: number }) => PendingUpload;

/** A sealed content whose ciphertext has no blob yet. Only {@link Sealer.seal} makes one. */
export class PendingUpload {
  /** The bytes to upload: the padded frame followed by the 16-byte tag. */
  readonly ciphertext: Uint8Array;
  readonly #header: SealedContentHeaderV2;
  /** Taken at the seal: an upload can detach the buffer of the ciphertext. */
  readonly #reference: { readonly contentHash: string; readonly size: number };

  private constructor(header: SealedContentHeaderV2, ciphertext: Uint8Array, reference: { readonly contentHash: string; readonly size: number }) {
    this.ciphertext = ciphertext;
    this.#header = header;
    this.#reference = reference;
  }

  static {
    pendingUpload = (header, ciphertext, reference) => new PendingUpload(header, ciphertext, reference);
  }

  /** Names the blob that holds {@link PendingUpload.ciphertext}. The hash and the size are the ones of the sealed bytes. */
  finish(blob: { readonly blobId: string; readonly contentType: string }): SealedPayload & { readonly ciphertextRef: object } {
    return {
      ...this.#header,
      ciphertextRef: { ...this.#reference, blobId: blob.blobId, contentType: blob.contentType },
    };
  }
}

async function contentHashOf(bytes: Uint8Array): Promise<string> {
  return `sha256:${hex(await sha256(bytes))}`;
}

/** Seals and signs the contents of one category of one write. */
export class Sealer {
  readonly #parts: SealerParts;

  constructor(parts: SealerParts) {
    this.#parts = parts;
  }

  /**
   * Seals the fields that the category moves out of a payload. `maxBytes` is
   * the limit of the message type, in UTF-8 bytes of their canonical JSON. A
   * retry must resend the result, never seal again (§9.2). A signing private
   * key that does not pair with its public key throws `sealed_secret_invalid`.
   */
  async seal(content: JsonObject, maxBytes: number): Promise<SealedContent> {
    const { header, ciphertext } = await sealContentWithRandomness(this.#parts, content, maxBytes, {
      salt: randomBytes(SEALED_SALT_BYTES),
      nonce: randomBytes(SEALED_NONCE_BYTES),
    });
    if (header.paddedLength <= SEALED_INLINE_MAX_PADDED_LENGTH) {
      return { kind: 'inline', fields: { ...header, ciphertext: encodeBase64Url(ciphertext) } };
    }
    return { kind: 'blob', upload: pendingUpload(header, ciphertext, { contentHash: await contentHashOf(ciphertext), size: ciphertext.byteLength }) };
  }
}

/**
 * One seal with a caller-chosen salt and nonce. Only {@link Sealer} and the
 * test vectors call it: a reused nonce under one content key breaks AES-GCM.
 * @internal Stripped from the published declarations.
 */
export async function sealContentWithRandomness(
  input: SealerParts,
  plaintext: JsonObject,
  maxContentLength: number,
  randomness: SealedContentRandomness,
): Promise<{ readonly header: SealedContentHeaderV2; readonly ciphertext: Uint8Array }> {
  const binding = parseBinding(input.binding);
  assertMaxContentLength(maxContentLength);
  if (!binding.categories.includes(input.category)) {
    throw invalidInput('Sealed content category is not one of the task sealing categories');
  }
  const plaintextText = canonicalPlaintext(plaintext);
  const content = utf8(plaintextText);
  if (content.byteLength > maxContentLength) throw invalidInput('Sealed content exceeds its plaintext limit');
  const frame = encodeSealedFrame(content);
  const { salt, nonce } = randomness;
  const parsed = safeParseTotal(UnsignedHeaderSchema, {
    v: SEALED_CONTENT_VERSION,
    suite: SEALED_CONTENT_SUITE,
    category: input.category,
    scope: { id: input.scopeId, epoch: input.epoch, keyId: await input.scopeKey.id() },
    chainHead: { seq: input.chainHead.seq, hash: input.chainHead.hash },
    sender: await deriveMemberId(input.sender.signingPublicJwk),
    salt: encodeBase64Url(salt),
    nonce: encodeBase64Url(nonce),
    paddedLength: frame.byteLength,
    contentMac: await contentMacOf(input.scopeKey, input.category, binding, plaintextText),
  });
  if (!parsed.success) throw invalidInput('Sealed content header input is invalid');
  const contentKey = await deriveSealedContentKey(input.scopeKey, salt);
  try {
    const aad = aadBytes(parsed.data, binding);
    const ciphertext = await aesGcm('encrypt', contentKey, nonce, aad, frame);
    const { signingPublicJwk, signingPrivateKey } = input.sender;
    const sig = await ecdsaSign(signingPublicJwk, signingPrivateKey, await signingInput(parsed.data, aad, ciphertext));
    return { header: { ...parsed.data, sig }, ciphertext };
  } finally {
    contentKey.fill(0);
    frame.fill(0);
    content.fill(0);
  }
}

/** The receiver failure codes of design §8.3. */
export type SealedContentOpenFailure =
  | 'sealed_key_unavailable'
  | 'sealed_open_failed'
  | 'sealed_content_mac_mismatch'
  | 'sealing_policy_mismatch';

/** An opened content, with the header that its sender signed. */
export type SealedContentOpenResult =
  | { readonly ok: true; readonly plaintext: JsonObject; readonly header: SealedContentHeaderV2 }
  | { readonly ok: false; readonly reason: SealedContentOpenFailure };

/** A content whose sender is certain, or the reason that it is refused. */
export type SealedContentVerifyResult =
  | { readonly ok: true; readonly verified: Verified }
  | { readonly ok: false; readonly reason: SealedContentOpenFailure };

/** What the receiver of a content knows: the frozen policy of the task (§6.2) and its own binding. */
export interface OpenerParts {
  readonly scopeId: string;
  /** The lowest epoch the task accepts: the epoch of the offer's C1 content. */
  readonly minEpoch: number;
  readonly binding: SealedBinding;
}

const OpenerPartsSchema = z.strictObject({ scopeId: NonEmptyStringSchema, minEpoch: PositiveIntegerSchema, binding: SealedBindingSchema });
const SealedFieldsSchema = SealedContentHeaderV2Schema.extend({ ciphertext: z.string().optional(), ciphertextRef: z.looseObject({}).optional() });

/** @internal Shared with `sealed-blob.ts`. Stripped from the published declarations. */
export function failure(reason: SealedContentOpenFailure): { readonly ok: false; readonly reason: SealedContentOpenFailure } {
  return { ok: false, reason };
}

/** Whether the member with this signing key is the header's sender and signed the content. Never throws. */
async function isSignedBy(sender: { readonly signingPublicJwk: P256PublicJwk }, header: SealedContentHeaderV2, aad: Uint8Array, ciphertext: Uint8Array): Promise<boolean> {
  try {
    const { signingPublicJwk } = sender;
    return (await deriveMemberId(signingPublicJwk)) === header.sender
      && await ecdsaVerify(signingPublicJwk, header.sig, await signingInput(header, aad, ciphertext));
  } catch {
    return false;
  }
}

interface VerifiedParts {
  readonly header: SealedContentHeaderV2;
  readonly binding: ParsedBinding;
  readonly aad: Uint8Array;
  readonly ciphertext: Uint8Array;
}

/**
 * Opens the contents of one place, fail closed. A refusal is a value, and
 * nothing here throws for hostile input. There is no plaintext fallback.
 */
export class Opener {
  readonly #parts: OpenerParts;

  /** The Host writes a part of these values, so {@link Opener.verify} checks them. */
  constructor(parts: OpenerParts) {
    this.#parts = parts;
  }

  /**
   * Checks that `sender` wrote the content for this place. `sender` is the
   * member that the verified chain holds for the id in the header; the caller
   * decides first whether that member may send in this scope. `downloaded` is
   * the ciphertext when the fields name a blob, and absent when they carry it.
   *
   * In order: the parts of this opener (`sealing_policy_mismatch`); the shape
   * of the fields (`sealed_open_failed`); a category that the task seals, and
   * the scope of the task at its epoch or later (`sealing_policy_mismatch`);
   * the ciphertext, whose hash and size a reference must name, and the
   * signature (`sealed_open_failed`).
   */
  async verify(fields: unknown, sender: { readonly signingPublicJwk: P256PublicJwk }, downloaded?: Uint8Array): Promise<SealedContentVerifyResult> {
    const parts = safeParseTotal(OpenerPartsSchema, this.#parts);
    if (!parts.success) return failure('sealing_policy_mismatch');
    const parsed = safeParseTotal(SealedFieldsSchema, fields);
    if (!parsed.success) return failure('sealed_open_failed');
    const { ciphertext: inline, ciphertextRef, ...header } = parsed.data;
    const { scopeId, minEpoch, binding } = parts.data;
    if (!binding.categories.includes(header.category) || header.scope.id !== scopeId || header.scope.epoch < minEpoch) {
      return failure('sealing_policy_mismatch');
    }
    const ciphertext = await ciphertextOf(header.paddedLength, inline, ciphertextRef, downloaded);
    const aad = aadBytes(header, binding);
    if (ciphertext === undefined || !(await isSignedBy(sender, header, aad, ciphertext))) {
      return failure('sealed_open_failed');
    }
    // The caller reads the header of a verified content, so it stays the one that was signed.
    Object.freeze(header.scope);
    Object.freeze(header.chainHead);
    Object.freeze(header);
    return { ok: true, verified: verifiedContent({ header, binding, aad, ciphertext }) };
  }
}

/** The ciphertext when it is in the one place that its length allows, as a copy that the caller cannot change. */
async function ciphertextOf(
  paddedLength: number,
  inline: string | undefined,
  reference: Readonly<Record<string, unknown>> | undefined,
  downloaded: Uint8Array | undefined,
): Promise<Uint8Array | undefined> {
  try {
    if (paddedLength <= SEALED_INLINE_MAX_PADDED_LENGTH) {
      return inline === undefined || reference !== undefined || downloaded !== undefined ? undefined : decodeBase64Url(inline, 'ciphertext');
    }
    if (inline !== undefined || reference === undefined || downloaded === undefined) return undefined;
    // `from` copies a byte array and gives nothing for a raw buffer, where the constructor would share it.
    const ciphertext = Uint8Array.from(downloaded);
    return ciphertext.byteLength === reference.size && (await contentHashOf(ciphertext)) === reference.contentHash ? ciphertext : undefined;
  } catch {
    return undefined;
  }
}

let verifiedContent: (parts: VerifiedParts) => Verified;

/** A content whose sender is certain, and that is not open yet. Only {@link Opener.verify} makes one. */
export class Verified {
  readonly #parts: VerifiedParts;

  private constructor(parts: VerifiedParts) {
    this.#parts = parts;
  }

  static {
    verifiedContent = (parts) => new Verified(parts);
  }

  /** The header that the sender signed. Its scope names the key that {@link Verified.open} needs. */
  get header(): SealedContentHeaderV2 {
    return this.#parts.header;
  }

  /**
   * Opens the content as a whole or not at all. `scopeKey` is the key the
   * receiver holds for the scope and epoch of the header. In order: its key id
   * (`sealed_key_unavailable`); the ciphertext length, the AEAD under the
   * rebuilt AAD, the five frame checks and the canonical JSON of a plain
   * object (`sealed_open_failed`); the content MAC
   * (`sealed_content_mac_mismatch`).
   */
  async open(scopeKey: ScopeKey, maxBytes: number): Promise<SealedContentOpenResult> {
    assertMaxContentLength(maxBytes);
    const { header, binding, aad, ciphertext } = this.#parts;
    if ((await scopeKey.id()) !== header.scope.keyId) return failure('sealed_key_unavailable');
    if (ciphertext.byteLength !== header.paddedLength + AEAD_TAG_BYTES) return failure('sealed_open_failed');
    const contentKey = await deriveSealedContentKey(scopeKey, decodeBase64Url(header.salt, 'salt'));
    let frame: Bytes;
    try {
      frame = await aesGcm('decrypt', contentKey, decodeBase64Url(header.nonce, 'nonce'), aad, ciphertext);
    } catch {
      return failure('sealed_open_failed');
    } finally {
      contentKey.fill(0);
    }
    try {
      const content = decodeSealedFrame(frame, header.paddedLength, maxBytes);
      const plaintext = content === undefined ? undefined : parseCanonicalPlaintext(content);
      if (plaintext === undefined) return failure('sealed_open_failed');
      if ((await contentMacOf(scopeKey, header.category, binding, plaintext.text)) !== header.contentMac) {
        return failure('sealed_content_mac_mismatch');
      }
      return { ok: true, plaintext: plaintext.value, header };
    } finally {
      frame.fill(0);
    }
  }
}
