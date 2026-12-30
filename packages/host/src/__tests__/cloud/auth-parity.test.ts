/**
 * The S1 auth matrix, ported to the hosted surface.
 *
 * Every negative here exists because it was a real decision on the reference
 * server: claims are lookup keys, a pairing code redeems once, a nonce is
 * single-use and domain-separated, and unknown/revoked answer identically. If
 * any one of them drifted, a hosted deployment would be weaker than the
 * self-hosted one against the same attack — which is exactly the failure this
 * slice exists to make impossible.
 */
import { installationId, tenantId } from '@byok-sdk/kernel';
import { type Clock } from '@byok-sdk/store';
import { type ChallengeResponse, type PairResponse, type TokenResponse } from '@byok-sdk/wire';
import { pairDeviceDigest } from '@byok-sdk/wire';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PAIRING_CODE_PRODUCT_ID_MAX_LENGTH, type AuthPlane } from '../../auth/plane';
import { ACCESS_TOKEN_TTL_SECONDS, createHmacTokenSigner } from '../../auth/tokens';
import { tokenHandler } from '../../handlers/auth';
import { createMutableClock, NONCE_TTL_MS } from '@byok-sdk/store/internal';
import {
  CLOUD_ORIGIN,
  PRODUCT_ID,
  TENANT_A,
  TENANT_B,
  createDeviceKeys,
  createAppHarness,
  type AppHarness,
} from './support/harness';

async function challenge(harness: AppHarness, deviceId: string): Promise<{ status: number; nonce?: string }> {
  const response = await harness.request('/byok/challenge', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId }),
  });
  if (response.status !== 200) return { status: response.status };
  const body = (await response.json()) as ChallengeResponse;
  return { status: response.status, nonce: body.nonce };
}

function token(harness: AppHarness, body: unknown): Promise<Response> {
  return harness.request('/byok/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('pairing (§6.1)', () => {
  let harness: AppHarness;

  beforeEach(() => {
    harness = createAppHarness();
  });

  it('takes the device tenant and product from the redeemed code, never from the request', async () => {
    const device = await harness.pairDevice(TENANT_A);

    const row = await harness.stores.devices.get(TENANT_A, device.deviceId);
    expect(row?.tenantId).toBe(TENANT_A);
    expect(row?.productId).toBe(PRODUCT_ID);
    // The same deviceId under another tenant is not a different view of the
    // same row — it is nothing at all.
    expect(await harness.stores.devices.get(TENANT_B, device.deviceId)).toBeUndefined();
  });

  it('replays an exact completed pairing and writes no second device row', async () => {
    const pairing = await harness.app.createPairingCode(TENANT_A, { productId: PRODUCT_ID });
    const keys = createDeviceKeys();
    const body = JSON.stringify({
      pairingCode: pairing.code,
      deviceName: 'twice',
      devicePublicKey: keys.publicKeyBase64Url,
      expectedDeviceDigest: null,
    });
    const headers = { 'content-type': 'application/json' };

    const first = await harness.request('/byok/pair', { method: 'POST', headers, body });
    const second = await harness.request('/byok/pair', { method: 'POST', headers, body });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ deviceId: (await first.json() as { deviceId: string }).deviceId });
    expect(await harness.app.listDevices(TENANT_A)).toHaveLength(1);
  });

  it('keeps a pairing code redeemable when its first device registration fails', async () => {
    const pairing = await harness.app.createPairingCode(TENANT_A, { productId: PRODUCT_ID });
    const keys = createDeviceKeys();
    const headers = { 'content-type': 'application/json' };
    const body = JSON.stringify({
      pairingCode: pairing.code,
      deviceName: 'retry-after-registration-failure',
      devicePublicKey: keys.publicKeyBase64Url,
      expectedDeviceDigest: null,
    });
    const pair = () => harness.request('/byok/pair', { method: 'POST', headers, body });

    vi.spyOn(harness.stores.devices, 'register').mockRejectedValueOnce(
      new Error('injected devices.register failure'),
    );

    const first = await pair();
    expect(first.status).toBe(500);
    expect(await harness.app.listDevices(TENANT_A)).toHaveLength(0);

    const retry = await pair();
    expect(retry.status).toBe(200);
    expect(await harness.app.listDevices(TENANT_A)).toHaveLength(1);
  });

  it('answers unknown, expired, and already-used codes identically — no oracle', async () => {
    const clock = createMutableClock();
    const expiring = createAppHarness({ clock });
    const pairing = await expiring.app.createPairingCode(TENANT_A, { productId: PRODUCT_ID });
    const used = await expiring.app.createPairingCode(TENANT_A, { productId: PRODUCT_ID });
    const usedKeys = createDeviceKeys();
    const usedResponse = await expiring.request('/byok/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: used.code,
        deviceName: 'used',
        devicePublicKey: usedKeys.publicKeyBase64Url,
        expectedDeviceDigest: null,
      }),
    });
    expect(usedResponse.status).toBe(200);

    clock.advance(11 * 60 * 1000);

    const answers = await Promise.all(
      [pairing.code, used.code, 'NEVERMINTED'].map(async (code) =>
        expiring.json('/byok/pair', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pairingCode: code, deviceName: 'd', devicePublicKey: 'x', expectedDeviceDigest: null }),
        }),
      ),
    );

    expect(answers.map((answer) => answer.status)).toEqual([401, 401, 401]);
    expect(new Set(answers.map((answer) => JSON.stringify(answer.body))).size).toBe(1);
    expect(answers[0]?.body).toEqual({ error: 'invalid pairing code', code: 'pairing_code_invalid' });
  });

  it('400s a request missing a required field, without consuming the code', async () => {
    const pairing = await harness.app.createPairingCode(TENANT_A, { productId: PRODUCT_ID });
    const bad = await harness.json('/byok/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairingCode: pairing.code, deviceName: 'no key' }),
    });
    expect(bad.status).toBe(400);

    const keys = createDeviceKeys();
    const retry = await harness.request('/byok/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: pairing.code,
        deviceName: 'valid-after-bad-request',
        devicePublicKey: keys.publicKeyBase64Url,
        expectedDeviceDigest: null,
      }),
    });
    expect(retry.status).toBe(200);
  });

  it('409s a stale registration fence with the current device digest, without consuming the code (#2045)', async () => {
    const machineId = 'a'.repeat(64);
    const current = await harness.pairDevice(TENANT_A, PRODUCT_ID, machineId);
    const pairing = await harness.app.createPairingCode(TENANT_A, { productId: PRODUCT_ID });
    const keys = createDeviceKeys();
    const pair = (expectedDeviceDigest: string | null) => harness.json('/byok/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairingCode: pairing.code, deviceName: 'successor', devicePublicKey: keys.publicKeyBase64Url, machineId, expectedDeviceDigest }),
    });
    const currentDeviceDigest = await pairDeviceDigest({ tenantId: TENANT_A, productId: PRODUCT_ID, deviceId: current.deviceId });

    expect(await pair(null)).toEqual({
      status: 409,
      body: { error: 'pairing superseded', code: 'pairing_superseded', currentDeviceDigest },
    });
    const retry = await pair(currentDeviceDigest);
    expect(retry.status).toBe(200);
    expect((await harness.app.listDevices(TENANT_A)).map((device) => device.deviceId))
      .toEqual([(retry.body as PairResponse).deviceId]);
  });

  it('mints a pairing code only for a productId of at most PAIRING_CODE_PRODUCT_ID_MAX_LENGTH characters', async () => {
    await expect(harness.app.createPairingCode(TENANT_A, { productId: 'p'.repeat(PAIRING_CODE_PRODUCT_ID_MAX_LENGTH) }))
      .resolves.toMatchObject({ code: expect.any(String) });
    await expect(harness.app.createPairingCode(TENANT_A, { productId: 'p'.repeat(PAIRING_CODE_PRODUCT_ID_MAX_LENGTH + 1) }))
      .rejects.toMatchObject({ code: 'pairing_product_id_invalid' });
  });
});

describe('token renewal (§6.2)', () => {
  let harness: AppHarness;

  beforeEach(() => {
    harness = createAppHarness();
  });

  it('mints a fresh token for a correctly domain-separated signature', async () => {
    const device = await harness.pairDevice(TENANT_A);
    const { nonce } = await challenge(harness, device.deviceId);
    expect(nonce).toBeDefined();

    const response = await token(harness, {
      deviceId: device.deviceId,
      nonce,
      signature: device.keys.signNonce(nonce ?? ''),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as TokenResponse;
    expect(body.accessToken).toBeTypeOf('string');
    expect(body.expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS);
  });

  it('pair and token responses carry the configured TTL as expiresIn and no absolute expiry (#1114)', async () => {
    const ttlSeconds = 900;
    const clock = createMutableClock();
    const configured = createAppHarness({ clock, accessTokenTtlSeconds: ttlSeconds });
    const pairing = await configured.app.createPairingCode(TENANT_A, { productId: PRODUCT_ID });
    const keys = createDeviceKeys();
    const pairResponse = await configured.request('/byok/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairingCode: pairing.code, deviceName: 'relative-ttl', devicePublicKey: keys.publicKeyBase64Url, expectedDeviceDigest: null }),
    });
    expect(pairResponse.status).toBe(200);
    const paired = (await pairResponse.json()) as PairResponse;
    expect(paired.expiresIn).toBe(ttlSeconds);
    expect(paired).not.toHaveProperty('refreshHint');

    clock.advance(5_000);
    const { nonce } = await challenge(configured, paired.deviceId);
    const response = await token(configured, { deviceId: paired.deviceId, nonce, signature: keys.signNonce(nonce ?? '') });
    expect(response.status).toBe(200);
    const body = (await response.json()) as TokenResponse;
    expect(body).toEqual({ accessToken: expect.any(String), expiresIn: ttlSeconds });
  });

  it.each([0, -60, 0.5])('refuses to compose with an access-token TTL of %s seconds, which expiresIn cannot carry', (accessTokenTtlSeconds) => {
    expect(() => createAppHarness({ accessTokenTtlSeconds })).toThrow('accessTokenTtlSeconds must be a positive safe integer');
  });

  it('rejects a raw, undomained signature over the bare nonce', async () => {
    const device = await harness.pairDevice(TENANT_A);
    const { nonce } = await challenge(harness, device.deviceId);

    const response = await token(harness, {
      deviceId: device.deviceId,
      nonce,
      signature: device.keys.signRawNonce(nonce ?? ''),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid signature' });
  });

  it('does not burn the nonce on a failed signature check', async () => {
    const device = await harness.pairDevice(TENANT_A);
    const { nonce } = await challenge(harness, device.deviceId);

    const failed = await token(harness, {
      deviceId: device.deviceId,
      nonce,
      signature: device.keys.signRawNonce(nonce ?? ''),
    });
    expect(failed.status).toBe(401);

    // The legitimate device's own nonce still works: an attacker cannot burn
    // it by attempting a bad signature against it.
    const succeeded = await token(harness, {
      deviceId: device.deviceId,
      nonce,
      signature: device.keys.signNonce(nonce ?? ''),
    });
    expect(succeeded.status).toBe(200);
  });

  it('burns the nonce on success, so a replay of the whole triple fails', async () => {
    const device = await harness.pairDevice(TENANT_A);
    const { nonce } = await challenge(harness, device.deviceId);
    const payload = {
      deviceId: device.deviceId,
      nonce,
      signature: device.keys.signNonce(nonce ?? ''),
    };

    expect((await token(harness, payload)).status).toBe(200);
    const replay = await token(harness, payload);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: 'invalid, expired, or already-used nonce' });
  });

  it('allows exactly one concurrent valid request to mint from a nonce', async () => {
    let minted = 0;
    let consumed = false;
    const device = {
      tenantId: TENANT_A,
      productId: PRODUCT_ID,
      deviceId: installationId('dev_atomic-nonce'),
      deviceName: 'atomic-nonce',
      devicePublicKey: 'test-key',
      proofKeyId: 'identity',
      proofKeyEpoch: 0,
      revoked: false,
    };
    const auth: AuthPlane = {
      createPairingCode: async () => {
        throw new Error('not used by token route test');
      },
      redeemAndRegister: async () => {
        throw new Error('not used by token route test');
      },
      resolveDevice: async () => device,
      issueNonce: async () => {
        throw new Error('not used by token route test');
      },
      verifySignature: async () => true,
      consumeNonceIfValid: async () => {
        if (consumed) return false;
        consumed = true;
        return true;
      },
      mintAccessToken: async () => ({ accessToken: `token-${++minted}`, expiresIn: 3600 }),
    };
    const app = new Hono();
    app.post('/byok/token', tokenHandler({ auth }));
    const request = () =>
      app.fetch(
        new Request(`${CLOUD_ORIGIN}/byok/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId: device.deviceId, nonce: 'same-nonce', signature: 'valid' }),
        }),
      );

    const responses = await Promise.all([request(), request()]);

    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 401)).toHaveLength(1);
    expect(minted).toBe(1);
  });

  it('expires a nonce after its TTL', async () => {
    const clock = createMutableClock();
    const expiring = createAppHarness({ clock });
    const device = await expiring.pairDevice(TENANT_A);
    const { nonce } = await challenge(expiring, device.deviceId);

    clock.advance(NONCE_TTL_MS + 1);

    const response = await token(expiring, {
      deviceId: device.deviceId,
      nonce,
      signature: device.keys.signNonce(nonce ?? ''),
    });
    expect(response.status).toBe(401);
  });

  it('refuses a nonce issued to a different device', async () => {
    const mine = await harness.pairDevice(TENANT_A);
    const other = await harness.pairDevice(TENANT_A);
    const { nonce } = await challenge(harness, other.deviceId);

    const response = await token(harness, {
      deviceId: mine.deviceId,
      nonce,
      signature: mine.keys.signNonce(nonce ?? ''),
    });
    expect(response.status).toBe(401);
  });

  it('answers an unknown device and a revoked device identically on both pre-tenant routes', async () => {
    const revoked = await harness.pairDevice(TENANT_A);
    await harness.app.revokeDevice(TENANT_A, revoked.deviceId);

    const revokedChallenge = await harness.json('/byok/challenge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: revoked.deviceId }),
    });
    const unknownChallenge = await harness.json('/byok/challenge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev_does-not-exist' }),
    });

    expect(revokedChallenge).toEqual(unknownChallenge);
    expect(revokedChallenge.status).toBe(401);
    expect(revokedChallenge.body).toEqual({ error: 'unknown or revoked device', code: 'device_not_registered' });

    const revokedToken = await token(harness, { deviceId: revoked.deviceId, nonce: 'n', signature: 's' });
    const unknownToken = await token(harness, { deviceId: 'dev_does-not-exist', nonce: 'n', signature: 's' });
    expect(revokedToken.status).toBe(unknownToken.status);
    const revokedTokenBody: unknown = await revokedToken.json();
    expect(revokedTokenBody).toEqual(await unknownToken.json());
    expect(revokedTokenBody).toEqual({ error: 'unknown or revoked device', code: 'device_not_registered' });
  });
});

describe('bearer authentication', () => {
  it('rejects a revoked device on a device-class route, even with a still-unexpired token', async () => {
    const harness = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);

    expect((await harness.request('/byok/events', { headers: device.authorization })).status).toBe(200);
    await harness.app.revokeDevice(TENANT_A, device.deviceId);

    const response = await harness.json('/byok/events', { headers: device.authorization });
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'unauthorized' });
  });

  it('rejects an expired token', async () => {
    const clock = createMutableClock();
    const harness = createAppHarness({ clock });
    const device = await harness.pairDevice(TENANT_A);

    clock.advance((ACCESS_TOKEN_TTL_SECONDS + 1) * 1000);

    expect((await harness.request('/byok/events', { headers: device.authorization })).status).toBe(401);
  });

  it('rejects a token forged under a different signing secret', async () => {
    const harness = createAppHarness();
    const foreign = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);
    const impostor = await foreign.pairDevice(TENANT_A);

    // A structurally perfect token, signed by a deployment this one never
    // shared a secret with, naming a device this one does know.
    expect(impostor.accessToken).not.toBe(device.accessToken);
    const response = await harness.request('/byok/events', {
      headers: { authorization: `Bearer ${impostor.accessToken}` },
    });
    expect(response.status).toBe(401);
  });

  it('rejects a missing and a malformed authorization header identically', async () => {
    const harness = createAppHarness();
    const none = await harness.json('/byok/events');
    const malformed = await harness.json('/byok/events', { headers: { authorization: 'Token abc' } });
    const empty = await harness.json('/byok/events', { headers: { authorization: 'Bearer ' } });

    expect(none).toEqual(malformed);
    expect(none).toEqual(empty);
    expect(none.status).toBe(401);
  });

  it('refuses a validly signed token whose tenant claim core would not mint', async () => {
    const clock: Clock = { now: () => new Date() };
    const signer = createHmacTokenSigner(new Uint8Array(32).fill(7), clock);
    const harness = createAppHarness({ tokenSigner: signer, clock });
    const device = await harness.pairDevice(TENANT_A);

    // Signed by this deployment's own key, naming a device it really has —
    // and a tenant string core refuses to mint (leading/trailing whitespace).
    expect(() => tenantId(` ${TENANT_A} `)).toThrow();
    expect(() => tenantId('a\nb')).toThrow(expect.objectContaining({ code: 'tenant_id_invalid' }));
    const forged = await signer.sign(
      { deviceId: device.deviceId, tenantId: ` ${TENANT_A} `, productId: PRODUCT_ID },
      60,
    );

    const response = await harness.json('/byok/events', { headers: { authorization: `Bearer ${forged}` } });
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'unauthorized' });
  });
});
