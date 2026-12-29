/**
 * The claims of the device assertion and the task assertion.
 *
 * A device assertion is a short-lived, audience-scoped statement a *paired
 * device* makes about itself — "this device, paired to this product against
 * this server, wants to talk to `<audience>` for the next two minutes" — signed
 * with the same Ed25519 device identity key `attestation.ts`'s device proof
 * uses. A sibling CLI installed alongside the daemon presents one to the host's
 * cloud, which exchanges it for a product session. It is NOT a request-bound
 * proof (`attestation.ts`) and the two must never be interchangeable; see the
 * domain prefix below.
 *
 * Three decisions this file encodes, none of them re-litigable here:
 *
 * 1. **A custom JSON signing envelope, not JWS.** The domain prefix has to be
 *    *inside* the signed bytes. JWS puts its type tag in a header that no
 *    verifier is required to check, which is a fail-open shape: a token minted
 *    for one purpose verifies for another as long as the key matches. So this
 *    clones the mechanism `attestation.ts` already froze — RFC 8785-subset
 *    canonicalization (`canonicalizeJson`, imported, never re-implemented) plus
 *    a golden fixture pinning the exact bytes.
 * 2. **What the claims deliberately do NOT carry.** No `devicePublicKey`: a
 *    verifier must resolve the key from its own device directory by `deviceId`,
 *    or the envelope becomes self-authenticating. No caller identity: every
 *    process under the same UID can reach the control socket, so a "who asked"
 *    field would be synthesized authority, not evidence. No `keyId`: there is
 *    no key-rotation story for this envelope yet, and a field nothing populates
 *    honestly is a structure that invites a verifier to trust it.
 * 3. **`audience` is a single string, never an array.** A multi-audience token
 *    forces every verifier to agree on the same containment rule; one string
 *    compared with `===` cannot be got wrong.
 *
 * Only the claims live here. `proof.ts` signs and verifies them, for the device
 * proof as well.
 */
import { z } from 'zod';

/** Envelope schema id, self-consistent with the domain prefix below. */
export const DEVICE_ASSERTION_SCHEMA_ID = 'byok-device-assertion-v1';

/**
 * Domain separation prefix, prepended to the canonical claim bytes before
 * signing.
 *
 * Must remain mutually NON-PREFIX with the other three things this same Ed25519
 * device key signs — `byok-nonce-v1\n` (challenge/token renewal, see
 * `@byok-sdk/device`'s `device-keys.ts`), `byok-device-proof-v1\n`
 * (`attestation.ts`), and `byok-task-assertion-v1\n` ({@link
 * TASK_ASSERTION_DOMAIN_PREFIX}) — so no signature over one domain can ever be
 * reinterpreted as a signature over another. `proof.test.ts` asserts the
 * property across the three prefixes of this package, and
 * `packages/cli/src/__tests__/device-assertion-broker.test.ts` across all four.
 */
export const DEVICE_ASSERTION_DOMAIN_PREFIX = 'byok-device-assertion-v1\n';

export const DEVICE_ASSERTION_VERSION = 1;

/**
 * Envelope schema id of the task-scoped assertion (contract §8.1), kept beside
 * the device one so the two are read — and reviewed — together.
 */
export const TASK_ASSERTION_SCHEMA_ID = 'byok-task-assertion-v1';

/**
 * Domain separation prefix for `byok-task-assertion-v1`.
 *
 * Joins the mutually NON-PREFIX set the ONE Ed25519 device key signs under:
 * `byok-nonce-v1\n`, `byok-device-proof-v1\n`,
 * `byok-device-assertion-v1\n`, and this. Contract §8.1 requires the old and
 * new envelopes to be non-interchangeable, and domain separation is the half of
 * that which holds even when both envelopes parse: a device-lane signature can
 * never be reinterpreted as a task-lane one, because the signed bytes differ in
 * their first line. See {@link DEVICE_ASSERTION_DOMAIN_PREFIX}
 * for the tests.
 */
export const TASK_ASSERTION_DOMAIN_PREFIX = 'byok-task-assertion-v1\n';

export const TASK_ASSERTION_VERSION = 1;

/**
 * Default assertion lifetime. Short on purpose: the daemon keeps no `jti`
 * ledger (it is not on the verification path and could not stop a real replay
 * anyway), so a narrow expiry window plus a burn-on-use verifier is the whole
 * replay story.
 */
export const DEVICE_ASSERTION_DEFAULT_TTL_MS = 120_000;

/**
 * Hard ceiling on the lifetime, enforced at BOTH ends: a daemon refuses to be
 * configured above it, and `verify` refuses an envelope
 * whose own `issuedAt`→`expiresAt` span exceeds it regardless of who minted it.
 */
export const DEVICE_ASSERTION_MAX_TTL_MS = 300_000;

/** Bound on the `audience` claim, in UTF-8 bytes — an allowlist entry is a short identifier, not a document. */
export const DEVICE_ASSERTION_AUDIENCE_MAX_BYTES = 256;

/** base64url of 16 CSPRNG bytes (128 bits), unpadded. */
const JTI_PATTERN = /^[A-Za-z0-9_-]{22}$/;

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * The one `audience` validator both envelope kinds parse through.
 *
 * Declared once rather than restated per schema: a second copy is a second
 * place the byte bound could be relaxed, and `byok-task-assertion-v1` inherits
 * the bound by construction rather than by a reviewer noticing.
 */
const ASSERTION_AUDIENCE = z
  .string()
  .min(1)
  .refine((value) => utf8ByteLength(value) <= DEVICE_ASSERTION_AUDIENCE_MAX_BYTES, {
    message: `audience must be at most ${DEVICE_ASSERTION_AUDIENCE_MAX_BYTES} UTF-8 bytes`,
  });

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

/**
 * The signed claim set. `strictObject` with every member REQUIRED: an optional
 * claim is a claim a verifier may or may not see, and this envelope is small
 * enough that there is no honest reason for one.
 *
 * `issuer` is the paired server's origin (scheme + host + port, normalized) —
 * it binds the assertion to the deployment the device is actually paired
 * against, so an assertion minted by a device paired to a staging server cannot
 * be presented to production.
 */
export const DeviceAssertionClaimsSchema = z.strictObject({
  version: z.literal(DEVICE_ASSERTION_VERSION),
  /** The paired server's origin, normalized (`new URL(serverUrl).origin`). */
  issuer: z.string().min(1),
  productId: z.string().min(1),
  /** The device row this assertion claims to be. A lookup key, never authority — the row is the authority. */
  deviceId: z.string().min(1),
  /** Exactly one audience, compared with `===` by every verifier. Never an array, never a prefix. */
  audience: ASSERTION_AUDIENCE,
  /** 128-bit CSPRNG token, base64url unpadded. The verifier burns it; the signer never reuses one. */
  jti: z.string().regex(JTI_PATTERN),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

export type DeviceAssertionClaims = z.infer<typeof DeviceAssertionClaimsSchema>;

// ---------------------------------------------------------------------------
// Task assertion (`byok-task-assertion-v1`) — contract §8.1 / §8.2(2)
// ---------------------------------------------------------------------------

/**
 * The task-scoped assertion: a separate envelope, NOT a device assertion with
 * extra claims.
 *
 * Contract §8.1 fixes the property this section exists to hold: the old and new
 * envelopes are not interchangeable in either direction. Three independent
 * mechanisms carry it, and none of them is "the verifier remembers to check":
 *
 * 1. **Different signed bytes.** {@link TASK_ASSERTION_DOMAIN_PREFIX} is
 *    non-prefix with every other domain this device key signs under, so a
 *    signature made in one lane cannot be reinterpreted in another even if the
 *    claim sets were made to coincide.
 * 2. **Different strict schemas.** `schema` is a literal and `protected` is a
 *    `strictObject`, so a device envelope fails
 *    the task `decode` on its missing `taskId`/`agentRef`/
 *    `toolsetId` and a task envelope fails
 *    the device `decode` on those same claims being unknown.
 * 3. **Different replay keys.** {@link DeviceAssertionReplayConsumeInput}
 *    carries a required `schema` segment (§8.2(2)), so the two lanes' ledgers
 *    are distinguishable and neither can burn the other's `jti`.
 *
 * What is deliberately NOT duplicated: `jti`/signature encodings, the audience
 * byte bound, {@link DEVICE_ASSERTION_MAX_TTL_MS}, the window rule and the
 * device-row rule are the SAME validators the device lane uses, referenced not
 * copied. Contract §8.1: the task lane inherits the SDK's existing limits and
 * does not define a second, looser set.
 *
 * The claim set carries no caller identity for the reason stated at the top of
 * this file — under one UID every process can reach the control socket, so a
 * self-reported "who asked" is synthesized authority. The task/AgentRef binding
 * here is authority precisely because the daemon signs it after checking its
 * own local registry, not because a caller sent it.
 */

/** Bound on each AgentRef scalar, in UTF-8 bytes. Mirrors `AGENT_REF_MAX_BYTES` in `@byok-sdk/protocol`. */
export const TASK_ASSERTION_AGENT_REF_MAX_BYTES = 160;

/** Bound on `toolsetId`. Mirrors the `ToolsetIdSchema` bound in `@byok-sdk/protocol`. */
export const TASK_ASSERTION_TOOLSET_ID_MAX_LENGTH = 128;

/**
 * AgentRef scalar, restated from the SDK's authoritative `AgentRefSchema`
 * (`@byok-sdk/protocol`'s `messages.ts`) rather than imported.
 *
 * Core may not grow an edge to protocol — the §12.1 invariant that
 * `packages/core/src/__tests__/constraints.test.ts` enforces on shipped source
 * AND tests — so this lane cannot import the authority it must not weaken. The
 * falsifier for the restatement is therefore a BEHAVIOURAL drift test in the
 * client suite (`device-assertion-broker.test.ts`), which imports the real
 * `AgentRefSchema`/`ToolsetIdSchema` alongside these and asserts the two agree
 * on every candidate. A weakened copy here turns that suite red; it does not
 * quietly widen the task lane.
 */
const AGENT_REF_VALUE = z
  .string()
  .min(1)
  .max(TASK_ASSERTION_AGENT_REF_MAX_BYTES)
  .refine((value) => utf8ByteLength(value) <= TASK_ASSERTION_AGENT_REF_MAX_BYTES, {
    message: `AgentRef values must not exceed ${TASK_ASSERTION_AGENT_REF_MAX_BYTES} UTF-8 bytes`,
  })
  .regex(/^[^\u0000-\u001f\u007f\r\n]+$/u, 'AgentRef values must not contain control characters');

const WINDOWS_RESERVED_AGENT_SEGMENT = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

/** The frozen offer's Agent identity. Same shape and same rules as the SDK's `AgentRefSchema`. */
export const TaskAssertionAgentRefSchema = z
  .object({
    agentId: AGENT_REF_VALUE.regex(/^[^\\/:<>"|?*]+$/u, 'agentId must be one portable pathname segment')
      .refine((value) => value !== '.' && value !== '..', 'agentId must not be a dot segment')
      .refine(
        (value) => !/[. ]$/u.test(value) && !WINDOWS_RESERVED_AGENT_SEGMENT.test(value),
        'agentId must be a portable Windows-safe pathname segment',
      ),
    /**
     * From the FROZEN offer. Contract §8.1 forbids substituting the current
     * revision read from a working directory's `profile.json`; this module
     * cannot enforce that (it never reads a file) — the signer's contract does.
     */
    profileRevision: AGENT_REF_VALUE,
  })
  .strict();

export type TaskAssertionAgentRef = z.infer<typeof TaskAssertionAgentRefSchema>;

/** Logical, host-owned toolset id. Restated from `@byok-sdk/protocol`'s `ToolsetIdSchema`; see {@link TaskAssertionAgentRefSchema}. */
const TOOLSET_ID_VALUE = z
  .string()
  .min(1)
  .max(TASK_ASSERTION_TOOLSET_ID_MAX_LENGTH)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u, 'toolset ids must be lowercase logical identifiers');

/**
 * The wire's task id shape: the same `z.string().min(1)` the protocol envelope's
 * `task_id` routing key is built from. Contract §8.1 makes `taskId` the sole
 * execution locator, so this lane must accept exactly what the wire routes —
 * neither inventing a narrower bound nor admitting an empty one.
 */
const TASK_ID_VALUE = z.string().min(1);

/**
 * The signed task claim set: the device claim set plus the three bindings that
 * make the assertion task-scoped, every member required for the same reason the
 * device claims are.
 */
export const TaskAssertionClaimsSchema = z.strictObject({
  version: z.literal(TASK_ASSERTION_VERSION),
  /** The paired server's origin, normalized (`new URL(serverUrl).origin`). */
  issuer: z.string().min(1),
  productId: z.string().min(1),
  /** The device row this assertion claims to be. A lookup key, never authority. */
  deviceId: z.string().min(1),
  /** Exactly one audience, compared with `===`. Participates in the replay key (§8.2(2)). */
  audience: ASSERTION_AUDIENCE,
  /** Same 128-bit CSPRNG token shape the device lane uses; burned once per `schema` segment. */
  jti: z.string().regex(JTI_PATTERN),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  /** The only execution locator (§8.1). No attemptId is minted beside it. */
  taskId: TASK_ID_VALUE,
  /** The frozen offer's Agent identity, at the SDK's full AgentRef strength. */
  agentRef: TaskAssertionAgentRefSchema,
  /** The frozen toolset this invocation belongs to (the wire's `toolset` field). */
  toolsetId: TOOLSET_ID_VALUE,
});

export type TaskAssertionClaims = z.infer<typeof TaskAssertionClaimsSchema>;
