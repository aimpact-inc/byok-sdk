/**
 * Auth v2 (docs/protocol.md §6): pair, challenge, token.
 *
 * Byte-for-byte the same request/response DTOs the daemon already speaks,
 * because they come from `@byok-sdk/protocol` rather than from a hosted copy of
 * them. The behavior differences a hosted surface DOES make are two, both
 * narrowing:
 *
 * - a pairing code that is unknown, expired, or already used gets one typed
 *   401 body, and a stale registration fence one typed 409 body (§6.1);
 * - an unknown device and a revoked device were already indistinguishable on
 *   the reference server, and stay so here.
 */
import type { Context } from 'hono';
import {
  type ChallengeResponse,
  type DeviceNotRegisteredResponse,
  type PairResponse,
  type PairSupersededResponse,
  type PairingCodeInvalidResponse,
  type TokenResponse,
} from '@byok-sdk/wire';
import {
  ChallengeRequestSchema,
  DEVICE_NOT_REGISTERED_CODE,
  PAIRING_CODE_INVALID_CODE,
  PAIRING_SUPERSEDED_CODE,
  PairRequestSchema,
  PairResponseSchema,
  TokenRequestSchema,
} from '@byok-sdk/wire/internal';
import type { AuthPlane } from '../auth/plane.js';
import { readBoundedJsonBody } from './shared.js';

const AUTH_JSON_BODY_MAX_BYTES = 16 * 1024;
/** One body for an unknown and a revoked device alike, so the code is no existence oracle. */
const DEVICE_NOT_REGISTERED: DeviceNotRegisteredResponse = {
  error: 'unknown or revoked device',
  code: DEVICE_NOT_REGISTERED_CODE,
};
/** One body for an unknown, an expired and a used code alike. */
const PAIRING_CODE_INVALID: PairingCodeInvalidResponse = {
  error: 'invalid pairing code',
  code: PAIRING_CODE_INVALID_CODE,
};

export interface AuthRouteDeps {
  readonly auth: AuthPlane;
}

export function pairHandler(deps: AuthRouteDeps) {
  return async (c: Context): Promise<Response> => {
    const body = await readBoundedJsonBody(c, AUTH_JSON_BODY_MAX_BYTES);
    if (body.tooLarge) return c.json({ error: 'request body too large' }, 413);
    const parsed = PairRequestSchema.safeParse(body.body);
    if (!parsed.success) {
      return c.json(
        {
          error:
            'pairingCode, deviceName, and devicePublicKey are required strings; optional machineId must be 64 lowercase hex characters; expectedDeviceDigest is required (a device digest or null)',
        },
        400,
      );
    }

    const enrollment = await deps.auth.redeemAndRegister(parsed.data);
    if (enrollment.outcome === 'code_invalid') return c.json(PAIRING_CODE_INVALID, 401);
    if (enrollment.outcome === 'conflict') {
      const superseded: PairSupersededResponse = {
        error: 'pairing superseded',
        code: PAIRING_SUPERSEDED_CODE,
        currentDeviceDigest: enrollment.currentDeviceDigest,
      };
      return c.json(superseded, 409);
    }
    const { device } = enrollment;

    const { accessToken, expiresIn } = await deps.auth.mintAccessToken(device);
    // The authenticated device row is the only tenant authority after
    // redemption. Validate the projection at the wire boundary so a malformed
    // custom store cannot emit an unbounded or otherwise invalid tenant shape.
    const response: PairResponse = PairResponseSchema.parse({
      deviceId: device.deviceId,
      accessToken,
      expiresIn,
      tenantId: device.tenantId,
    });
    return c.json(response, 200);
  };
}

export function challengeHandler(deps: AuthRouteDeps) {
  return async (c: Context): Promise<Response> => {
    const body = await readBoundedJsonBody(c, AUTH_JSON_BODY_MAX_BYTES);
    if (body.tooLarge) return c.json({ error: 'request body too large' }, 413);
    const parsed = ChallengeRequestSchema.safeParse(body.body);
    if (!parsed.success) return c.json({ error: 'deviceId is required' }, 400);

    // Pre-tenant by construction: `ChallengeRequest` is the pinned wire
    // contract and carries only a deviceId, so the ROW is what tells this
    // deployment which tenant the device belongs to.
    const device = await deps.auth.resolveDevice(parsed.data.deviceId);
    if (device === undefined) return c.json(DEVICE_NOT_REGISTERED, 401);

    const response: ChallengeResponse = { nonce: await deps.auth.issueNonce(device) };
    return c.json(response, 200);
  };
}

export function tokenHandler(deps: AuthRouteDeps) {
  return async (c: Context): Promise<Response> => {
    const body = await readBoundedJsonBody(c, AUTH_JSON_BODY_MAX_BYTES);
    if (body.tooLarge) return c.json({ error: 'request body too large' }, 413);
    const parsed = TokenRequestSchema.safeParse(body.body);
    if (!parsed.success) return c.json({ error: 'deviceId, nonce, and signature are required' }, 400);
    const { deviceId, nonce, signature } = parsed.data;

    const device = await deps.auth.resolveDevice(deviceId);
    if (device === undefined) return c.json(DEVICE_NOT_REGISTERED, 401);

    // Domain-separated (`byok-nonce-v1\n`, `auth/verify.ts`): a raw signature
    // over the bare nonce is invalid here, with no second accepted form.
    if (!(await deps.auth.verifySignature(device, nonce, signature))) {
      return c.json({ error: 'invalid signature' }, 401);
    }
    // Atomic consumption follows a fully verified signature (§6.2), so an
    // invalid signature cannot burn the legitimate device's nonce and only
    // one concurrent valid caller can reach token minting.
    if (!(await deps.auth.consumeNonceIfValid(device, nonce))) {
      return c.json({ error: 'invalid, expired, or already-used nonce' }, 401);
    }

    const { accessToken, expiresIn } = await deps.auth.mintAccessToken(device);
    const response: TokenResponse = { accessToken, expiresIn };
    return c.json(response, 200);
  };
}
