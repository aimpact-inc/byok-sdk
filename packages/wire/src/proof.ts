/**
 * What a device signs with its Ed25519 identity key: the request-bound device
 * proof, the device assertion and the task assertion.
 *
 * All three are one envelope over canonical claims under a domain prefix. The
 * caller names the kind it expects, `deviceProof`, `deviceAssertion` or
 * `taskAssertion`; an envelope never selects it. There is no fourth kind, so
 * nothing else signs under these domains.
 *
 * `decode` checks the shape only. `verify` checks the authority: it takes the
 * verifier's own current device row, never a key or a revocation state from the
 * envelope, and throws a `ProofVerifyError` for every refusal. An object that
 * `decode` or `sign` did not make is a mistake of the caller, a `ByokCoreError`.
 * This module reads no clock and no store. Success does not consume `requestId`
 * or `jti`: single use is the caller's.
 */
import type { z } from 'zod';
import { ByokCoreError, isTenantId } from '@byok-sdk/kernel';
import {
  canonicalizeJson,
  DEVICE_PROOF_DOMAIN_PREFIX,
  DEVICE_PROOF_SCHEMA_ID,
  DeviceProofClaimsSchema,
  MAX_DEVICE_PROOF_CLOCK_SKEW_MS,
  MAX_DEVICE_PROOF_HEADER_BYTES,
  MAX_DEVICE_PROOF_LIFETIME_MS,
  type DeviceProofClaims,
  type JsonObject,
} from './attestation.js';
import {
  DEVICE_ASSERTION_AUDIENCE_MAX_BYTES,
  DEVICE_ASSERTION_DOMAIN_PREFIX,
  DEVICE_ASSERTION_MAX_TTL_MS,
  DEVICE_ASSERTION_SCHEMA_ID,
  DeviceAssertionClaimsSchema,
  TASK_ASSERTION_DOMAIN_PREFIX,
  TASK_ASSERTION_SCHEMA_ID,
  TaskAssertionClaimsSchema,
  type DeviceAssertionClaims,
} from './device-assertion.js';
import { frozen } from './plain-json.js';
import { decodeBase64Url, encodeBase64Url } from './sealed-provider-secret.js';
import { safeParseTotal } from './total-parse.js';
import { sha256, signEd25519, verifyEd25519, type WebCryptoKey } from './webcrypto.js';

const ALGORITHM = 'ed25519';
/** Raw 64-byte Ed25519 signature, base64url unpadded. */
const ASSERTION_SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** An unpadded base64url Ed25519 public key, the JWK `x` form of the device registry. */
const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;

declare const decoded: unique symbol;

/**
 * A claim set with its signature, from `decode` or `sign`. The mark is only in
 * the type, so its JSON is the wire form. The claims are unverified until
 * `verify` succeeds; their ids are what the caller looks the row up by. It is
 * frozen, and `verify` takes no copy of it.
 */
export interface ProofEnvelope<C> {
  readonly [decoded]: true;
  readonly schema: string;
  readonly algorithm: typeof ALGORITHM;
  readonly protected: C;
  readonly signature: string;
}

/** The verifier's own current row of the device. The claims are lookup keys; this row is the authority. */
export interface DeviceKeyRow {
  readonly tenantId: string;
  readonly productId: string;
  readonly deviceId: string;
  /** JWK `x` of the registered Ed25519 key. */
  readonly publicKey: string;
  readonly proofKeyId: string;
  readonly proofKeyEpoch: number;
  readonly revoked: boolean;
}

/** The request a proof must be bound to, as the server received it. */
export interface ProofRequest {
  readonly method: string;
  /** Origin-relative, with the query string when there is one. */
  readonly path: string;
  readonly operation: string;
  readonly resource: string;
  readonly body: Uint8Array;
}

export interface ProofLimits {
  /** At most five minutes. Default one minute. */
  readonly clockSkewMs?: number;
  /** Bounds `issuedAt` to `expiresAt`. At most fifteen minutes. Default five minutes. */
  readonly maxLifetimeMs?: number;
}

/** What the verifying deployment serves, compared exactly. */
export interface ExpectedBinding {
  readonly issuer: string;
  readonly productId: string;
  readonly audience: string;
}

/** Why a verification refused. A server answers all of them alike. */
export type ProofRefusal =
  /** The time, the clock skew or the lifetime limit is outside what is allowed. */
  | 'limits'
  /** The expected deployment binding is malformed. */
  | 'expected'
  | 'operation'
  | 'resource'
  /** The proof binds an operation id, and the request is bound by method and path. */
  | 'operation_id'
  | 'method'
  | 'path'
  | 'body_size'
  | 'body_hash'
  | 'tenant'
  | 'device'
  | 'product'
  | 'issuer'
  | 'audience'
  | 'revoked'
  | 'key_id'
  | 'key_epoch'
  | 'not_yet_valid'
  | 'expired'
  | 'expiry_order'
  | 'lifetime'
  /** The registered public key is malformed. */
  | 'malformed_key'
  | 'signature';

export class ProofVerifyError extends Error {
  constructor(readonly code: ProofRefusal) {
    super(`The device signature is refused: ${code}`);
    this.name = 'ProofVerifyError';
  }
}

function ensure(valid: boolean, code: ProofRefusal): void {
  if (!valid) throw new ProofVerifyError(code);
}

/** One of the three claim sets a device signs. */
export interface ProofKind<C> {
  readonly schema: string;
  /** Prepended to the canonical claims under the signature. No prefix is a prefix of another one. */
  readonly domainPrefix: string;
  /** The checked claims, or a throw with the code of a refused envelope. */
  claims(input: unknown): C;
  /** The exact bytes under the signature. */
  signingInput(claims: C): Uint8Array;
  sign(claims: C, privateKey: WebCryptoKey): Promise<ProofEnvelope<C>>;
  /** Throws `proof_envelope_invalid` or `assertion_envelope_invalid`. */
  decode(input: unknown): ProofEnvelope<C>;
}

interface KindRules<S extends z.ZodType> {
  readonly schema: string;
  readonly domainPrefix: string;
  readonly claimsSchema: S;
  readonly signature: RegExp;
  readonly errorCode: 'proof_envelope_invalid' | 'assertion_envelope_invalid';
}

function kindOf<S extends z.ZodType<object>>(rules: KindRules<S>): ProofKind<z.output<S>> {
  type C = z.output<S>;
  const refuse = (reason: string) =>
    new ByokCoreError(rules.errorCode, `Invalid ${rules.schema} envelope: ${reason}`);

  const claims = (input: unknown): C => {
    const parsed = safeParseTotal(rules.claimsSchema, input);
    if (parsed.success) return parsed.data;
    throw refuse(parsed.error?.issues.map((issue) => `${issue.path.join('.') || '<claims>'}: ${issue.message}`).join('; ') ?? 'unreadable claims');
  };

  const signingInput = (value: C): Uint8Array => {
    // An absent optional claim is not signed; `undefined` has no canonical form.
    const present = Object.fromEntries(Object.entries(value).filter(([, claim]) => claim !== undefined));
    return new TextEncoder().encode(rules.domainPrefix + canonicalizeJson(present as JsonObject));
  };

  const decode = (input: unknown): ProofEnvelope<C> => {
    const members = readMembers(input);
    if (members === undefined) throw refuse('not an object of schema, algorithm, protected and signature');
    // Before the claims, so another kind of envelope is named as such.
    if (members.schema !== rules.schema) throw refuse('another schema id');
    if (members.algorithm !== ALGORITHM) throw refuse('the signature algorithm is not admitted');
    const { signature } = members;
    if (typeof signature !== 'string' || !rules.signature.test(signature)) {
      throw refuse('the signature is not unpadded base64url of the expected length');
    }
    return envelope(claims(members.protected), signature);
  };

  const envelope = (checked: C, signature: string) => {
    const made = frozen({ schema: rules.schema, algorithm: ALGORITHM, protected: checked, signature }) as ProofEnvelope<C>;
    MADE.set(made, rules.schema);
    return made;
  };

  return {
    schema: rules.schema,
    domainPrefix: rules.domainPrefix,
    claims,
    signingInput,
    decode,
    sign: async (value, privateKey) => {
      const checked = claims(value);
      return envelope(checked, encodeBase64Url(await signEd25519(privateKey, signingInput(checked))));
    },
  };
}

/** The envelopes that `decode` and `sign` made, each with its schema id. */
const MADE = new WeakMap<object, string>();

/**
 * A copy has the type of the original, but it is not frozen: its claims could
 * change after the check. So only the checked and frozen object verifies.
 */
function ensureMade(kind: { readonly schema: string }, envelope: object, code: KindRules<z.ZodType>['errorCode']): void {
  if (MADE.get(envelope) !== kind.schema) {
    throw new ByokCoreError(code, `Not an envelope that decode or sign of ${kind.schema} gave`);
  }
}

const MEMBERS = ['algorithm', 'protected', 'schema', 'signature'];

/** The four members, read once. `undefined` for any other shape, a hostile getter included. */
function readMembers(input: unknown): Record<string, unknown> | undefined {
  try {
    if (input === null || typeof input !== 'object') return undefined;
    const members = { ...input } as Record<string, unknown>;
    return Object.keys(members).sort().join() === MEMBERS.join() ? members : undefined;
  } catch {
    return undefined;
  }
}

/** The rules of the row that hold for every kind. Only an exact `false` is "not revoked". */
function checkRow(row: DeviceKeyRow, deviceId: string): void {
  ensure(isTenantId(row.tenantId), 'tenant');
  ensure(row.deviceId === deviceId, 'device');
  ensure(row.revoked === false, 'revoked');
}

async function checkSignature<C>(kind: ProofKind<C>, envelope: ProofEnvelope<C>, publicKey: string): Promise<void> {
  ensure(typeof publicKey === 'string' && PUBLIC_KEY.test(publicKey), 'malformed_key');
  let signature: Uint8Array;
  try {
    signature = decodeBase64Url(envelope.signature, 'signature');
  } catch {
    throw new ProofVerifyError('signature');
  }
  ensure(await verifyEd25519(publicKey, signature, kind.signingInput(envelope.protected)), 'signature');
}

// ---------------------------------------------------------------------------
// Device proof
// ---------------------------------------------------------------------------

const proofKind = kindOf({
  schema: DEVICE_PROOF_SCHEMA_ID,
  domainPrefix: DEVICE_PROOF_DOMAIN_PREFIX,
  claimsSchema: DeviceProofClaimsSchema,
  signature: BASE64URL,
  errorCode: 'proof_envelope_invalid',
});

export interface DeviceProofKind extends ProofKind<DeviceProofClaims> {
  /**
   * Throws a `ProofVerifyError`, or `proof_envelope_invalid` for an envelope that `decode` or `sign` did not make.
   * The caller's ledger makes `requestId` single-use.
   */
  verify(
    envelope: ProofEnvelope<DeviceProofClaims>,
    request: ProofRequest,
    row: DeviceKeyRow,
    now: Date,
    limits?: ProofLimits,
  ): Promise<void>;
  /** The value of `DEVICE_PROOF_HEADER`. Throws for one that `decodeHeader` would refuse for its length. */
  encodeHeader(envelope: ProofEnvelope<DeviceProofClaims>): string;
  decodeHeader(value: string): ProofEnvelope<DeviceProofClaims>;
}

/** `byok-device-proof-v1`: a signature bound to one request. */
export const deviceProof: DeviceProofKind = Object.freeze({
  ...proofKind,

  async verify(envelope, request, row, now, limits = {}) {
    ensureMade(proofKind, envelope, 'proof_envelope_invalid');
    const { clockSkewMs = 60_000, maxLifetimeMs = 5 * 60_000 } = limits;
    const nowMs = now.getTime();
    ensure(
      Number.isFinite(nowMs) && isBound(clockSkewMs, MAX_DEVICE_PROOF_CLOCK_SKEW_MS) && isBound(maxLifetimeMs, MAX_DEVICE_PROOF_LIFETIME_MS),
      'limits',
    );
    const claims = envelope.protected;
    ensure(claims.operation === request.operation, 'operation');
    ensure(claims.resource === request.resource, 'resource');
    ensure(claims.operationId === undefined, 'operation_id');
    ensure(claims.method === request.method, 'method');
    ensure(claims.path === request.path, 'path');
    ensure(claims.bodySize === request.body.byteLength, 'body_size');
    ensure(claims.bodySha256 === (await contentHashOf(request.body)), 'body_hash');
    ensure(row.tenantId === claims.tenantId, 'tenant');
    checkRow(row, claims.deviceId);
    ensure(row.productId === claims.productId, 'product');
    ensure(row.proofKeyId === claims.keyId, 'key_id');
    ensure(row.proofKeyEpoch === claims.keyEpoch, 'key_epoch');

    const issuedAt = Date.parse(claims.issuedAt);
    ensure(issuedAt >= nowMs - clockSkewMs, 'expired');
    ensure(issuedAt <= nowMs + clockSkewMs, 'not_yet_valid');
    if (claims.expiresAt !== undefined) {
      const expiresAt = Date.parse(claims.expiresAt);
      // Unlike an assertion, a proof may expire the instant it is issued.
      ensure(expiresAt >= issuedAt, 'expiry_order');
      ensure(expiresAt - issuedAt <= maxLifetimeMs, 'lifetime');
      ensure(nowMs <= expiresAt + clockSkewMs, 'expired');
    }
    await checkSignature(proofKind, envelope, row.publicKey);
  },

  encodeHeader(envelope) {
    const header = encodeBase64Url(new TextEncoder().encode(JSON.stringify(envelope)));
    if (header.length > MAX_DEVICE_PROOF_HEADER_BYTES) {
      throw new ByokCoreError('proof_envelope_invalid', 'The device proof header would be over the limit');
    }
    return header;
  },

  decodeHeader(value) {
    let json: unknown;
    try {
      if (value.length === 0 || value.length > MAX_DEVICE_PROOF_HEADER_BYTES) throw new RangeError('length');
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64Url(value, 'header')));
    } catch {
      throw new ByokCoreError('proof_envelope_invalid', 'The device proof header is empty, too long or not base64url of JSON');
    }
    return proofKind.decode(json);
  },
} satisfies DeviceProofKind);

function isBound(value: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

async function contentHashOf(body: Uint8Array): Promise<string> {
  let hex = '';
  for (const byte of await sha256(body)) hex += byte.toString(16).padStart(2, '0');
  return `sha256:${hex}`;
}

// ---------------------------------------------------------------------------
// Device and task assertion
// ---------------------------------------------------------------------------

export interface AssertionKind<C> extends ProofKind<C> {
  readonly schema: typeof DEVICE_ASSERTION_SCHEMA_ID | typeof TASK_ASSERTION_SCHEMA_ID;
  /**
   * Throws a `ProofVerifyError`, or `assertion_envelope_invalid` for an envelope that `decode` or `sign` did not make.
   * The caller burns `jti`, keyed by `schema` as well.
   */
  verify(
    envelope: ProofEnvelope<C>,
    expected: ExpectedBinding,
    row: DeviceKeyRow,
    now: Date,
    /** Bounds `issuedAt` to `expiresAt`. At most, and by default, `DEVICE_ASSERTION_MAX_TTL_MS`. */
    maxLifetimeMs?: number,
  ): Promise<void>;
}

function assertionKind<S extends z.ZodType<DeviceAssertionClaims>>(
  schema: AssertionKind<unknown>['schema'],
  domainPrefix: string,
  claimsSchema: S,
): AssertionKind<z.output<S>> {
  const kind = kindOf({
    schema,
    domainPrefix,
    claimsSchema,
    signature: ASSERTION_SIGNATURE,
    errorCode: 'assertion_envelope_invalid',
  });
  return Object.freeze({
    ...kind,
    schema,
    async verify(envelope, expected, row, now, maxLifetimeMs = DEVICE_ASSERTION_MAX_TTL_MS) {
      ensureMade(kind, envelope, 'assertion_envelope_invalid');
      ensure(isExact(expected.issuer) && isExact(expected.productId) && isAudience(expected.audience), 'expected');
      const nowMs = now.getTime();
      ensure(Number.isFinite(nowMs) && isBound(maxLifetimeMs, DEVICE_ASSERTION_MAX_TTL_MS) && maxLifetimeMs > 0, 'limits');
      const claims = envelope.protected;
      checkRow(row, claims.deviceId);

      // No clock skew, and `[issuedAt, expiresAt)` is half open: the short window is the margin.
      const issuedAt = Date.parse(claims.issuedAt);
      const expiresAt = Date.parse(claims.expiresAt);
      ensure(expiresAt > issuedAt, 'expiry_order');
      ensure(expiresAt - issuedAt <= maxLifetimeMs, 'lifetime');
      ensure(nowMs >= issuedAt, 'not_yet_valid');
      ensure(nowMs < expiresAt, 'expired');

      ensure(claims.issuer === expected.issuer, 'issuer');
      ensure(claims.productId === expected.productId && row.productId === expected.productId, 'product');
      ensure(claims.audience === expected.audience, 'audience');
      await checkSignature(kind, envelope, row.publicKey);
    },
  } satisfies AssertionKind<z.output<S>>);
}

/** `byok-device-assertion-v1`: a paired device's short-lived statement about itself, for one audience. */
export const deviceAssertion = assertionKind(
  DEVICE_ASSERTION_SCHEMA_ID,
  DEVICE_ASSERTION_DOMAIN_PREFIX,
  DeviceAssertionClaimsSchema,
);

/** `byok-task-assertion-v1`: the same, for one task of one Agent. The two never stand in for each other. */
export const taskAssertion = assertionKind(
  TASK_ASSERTION_SCHEMA_ID,
  TASK_ASSERTION_DOMAIN_PREFIX,
  TaskAssertionClaimsSchema,
);

function isExact(text: unknown): text is string {
  return typeof text === 'string' && text.length > 0 && text.trim() === text;
}

/** A verifier serves no audience with spaces around it. */
function isAudience(text: unknown): boolean {
  return isExact(text) && new TextEncoder().encode(text).length <= DEVICE_ASSERTION_AUDIENCE_MAX_BYTES;
}
