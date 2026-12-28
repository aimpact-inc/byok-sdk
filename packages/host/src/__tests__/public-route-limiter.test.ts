import type { Server as HttpServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { VERSION, createEnvelope } from '@byok-sdk/wire';
import { BYOK_CAPABILITIES_PATH, BYOK_CHALLENGE_PATH, BYOK_PAIR_PATH, BYOK_TOKEN_PATH } from '@byok-sdk/wire/internal';
import { createByokServer, type ByokServer, type CreateByokServerOptions } from '../server';
import {
  generateFakeDeviceIdentity,
  PI_RUNTIME_INFO,
  startServer,
  stopServer,
  testPairingClaims,
} from './test-support';

const PRODUCT_ID = 'acme';
const SHORT_HOLD_MS = 100;

type PublicRouteLimiter = NonNullable<CreateByokServerOptions['publicRouteLimiter']>;
type ObservedRoute = Parameters<PublicRouteLimiter>[0];

function jsonPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

describe('CreateByokServerOptions.publicRouteLimiter', () => {
  let server: HttpServer | undefined;
  let byok: ByokServer | undefined;

  afterEach(async () => {
    await byok?.close();
    byok = undefined;
    if (server) await stopServer(server);
    server = undefined;
  });

  async function startWithLimiter(
    opts: Partial<CreateByokServerOptions> = {},
  ): Promise<{ byok: ByokServer; baseUrl: string }> {
    const instance = createByokServer({
      storage: { kind: 'sqlite', path: ':memory:' },
      productId: PRODUCT_ID,
      longPollHoldMs: SHORT_HOLD_MS,
      ...opts,
    });
    byok = instance;
    const started = await startServer(instance);
    server = started.server;
    return { byok: instance, baseUrl: started.baseUrl };
  }

  it('denies all four public routes synchronously with 429 and does not redeem pairing codes', async () => {
    const seen: ObservedRoute[] = [];
    let allow = false;
    const { byok: instance, baseUrl } = await startWithLimiter({
      publicRouteLimiter: (route) => {
        seen.push(route);
        return allow;
      },
    });

    const { code } = await instance.pairing.createPairingCode(testPairingClaims(PRODUCT_ID));
    const identity = generateFakeDeviceIdentity();

    const pairRes = await fetch(
      `${baseUrl}${BYOK_PAIR_PATH}`,
      jsonPost({
        pairingCode: code,
        deviceName: 'denied-device',
        devicePublicKey: identity.publicKeyBase64Url,
        expectedDeviceDigest: null,
      }),
    );
    expect(pairRes.status).toBe(429);
    expect(await pairRes.json()).toEqual({ error: 'rate limit exceeded' });

    const challengeRes = await fetch(
      `${baseUrl}${BYOK_CHALLENGE_PATH}`,
      jsonPost({ deviceId: 'dev-1' }),
    );
    expect(challengeRes.status).toBe(429);
    expect(await challengeRes.json()).toEqual({ error: 'rate limit exceeded' });

    const tokenRes = await fetch(
      `${baseUrl}${BYOK_TOKEN_PATH}`,
      jsonPost({ deviceId: 'dev-1', nonce: 'n', signature: 's' }),
    );
    expect(tokenRes.status).toBe(429);
    expect(await tokenRes.json()).toEqual({ error: 'rate limit exceeded' });

    const capsRes = await fetch(`${baseUrl}${BYOK_CAPABILITIES_PATH}`);
    expect(capsRes.status).toBe(429);
    expect(await capsRes.json()).toEqual({ error: 'rate limit exceeded' });

    expect(seen).toEqual([
      { method: 'POST', path: BYOK_PAIR_PATH },
      { method: 'POST', path: BYOK_CHALLENGE_PATH },
      { method: 'POST', path: BYOK_TOKEN_PATH },
      { method: 'GET', path: BYOK_CAPABILITIES_PATH },
    ]);

    // Denied POST /byok/pair must not have consumed the single-use pairing code.
    allow = true;
    const retriedPair = await fetch(
      `${baseUrl}${BYOK_PAIR_PATH}`,
      jsonPost({
        pairingCode: code,
        deviceName: 'allowed-after-retry',
        devicePublicKey: identity.publicKeyBase64Url,
        expectedDeviceDigest: null,
      }),
    );
    expect(retriedPair.status).toBe(200);
  });

  it('supports async allow and deny and passes the incoming Request to the limiter', async () => {
    const seen: { route: ObservedRoute; url: string; probeHeader: string | null }[] = [];
    let allow = false;
    const { byok: instance, baseUrl } = await startWithLimiter({
      publicRouteLimiter: async (route, request) => {
        seen.push({
          route,
          url: request.url,
          probeHeader: request.headers.get('x-limiter-probe'),
        });
        await Promise.resolve();
        return allow;
      },
    });

    const deniedCaps = await fetch(`${baseUrl}${BYOK_CAPABILITIES_PATH}?client=mobile`, {
      headers: { 'x-limiter-probe': 'caps-deny' },
    });
    expect(deniedCaps.status).toBe(429);
    expect(await deniedCaps.json()).toEqual({ error: 'rate limit exceeded' });

    const deniedPair = await fetch(
      `${baseUrl}${BYOK_PAIR_PATH}`,
      jsonPost({}, { 'x-limiter-probe': 'pair-deny' }),
    );
    expect(deniedPair.status).toBe(429);
    expect(await deniedPair.json()).toEqual({ error: 'rate limit exceeded' });

    const deniedChallenge = await fetch(
      `${baseUrl}${BYOK_CHALLENGE_PATH}`,
      jsonPost({ deviceId: 'dev-async' }, { 'x-limiter-probe': 'challenge-deny' }),
    );
    expect(deniedChallenge.status).toBe(429);
    expect(await deniedChallenge.json()).toEqual({ error: 'rate limit exceeded' });

    const deniedToken = await fetch(
      `${baseUrl}${BYOK_TOKEN_PATH}`,
      jsonPost({ deviceId: 'dev-async', nonce: 'n', signature: 's' }, { 'x-limiter-probe': 'token-deny' }),
    );
    expect(deniedToken.status).toBe(429);
    expect(await deniedToken.json()).toEqual({ error: 'rate limit exceeded' });

    expect(seen).toEqual([
      {
        route: { method: 'GET', path: BYOK_CAPABILITIES_PATH },
        url: `${baseUrl}${BYOK_CAPABILITIES_PATH}?client=mobile`,
        probeHeader: 'caps-deny',
      },
      {
        route: { method: 'POST', path: BYOK_PAIR_PATH },
        url: `${baseUrl}${BYOK_PAIR_PATH}`,
        probeHeader: 'pair-deny',
      },
      {
        route: { method: 'POST', path: BYOK_CHALLENGE_PATH },
        url: `${baseUrl}${BYOK_CHALLENGE_PATH}`,
        probeHeader: 'challenge-deny',
      },
      {
        route: { method: 'POST', path: BYOK_TOKEN_PATH },
        url: `${baseUrl}${BYOK_TOKEN_PATH}`,
        probeHeader: 'token-deny',
      },
    ]);

    allow = true;
    const allowedCaps = await fetch(`${baseUrl}${BYOK_CAPABILITIES_PATH}`);
    expect(allowedCaps.status).toBe(200);
    const capsJson = (await allowedCaps.json()) as { capabilities: string[] };
    expect(Array.isArray(capsJson.capabilities)).toBe(true);

    const { code } = await instance.pairing.createPairingCode(testPairingClaims(PRODUCT_ID));
    const identity = generateFakeDeviceIdentity();
    const pairRes = await fetch(
      `${baseUrl}${BYOK_PAIR_PATH}`,
      jsonPost({
        pairingCode: code,
        deviceName: 'async-allowed',
        devicePublicKey: identity.publicKeyBase64Url,
        expectedDeviceDigest: null,
      }),
    );
    expect(pairRes.status).toBe(200);
    const { deviceId } = (await pairRes.json()) as { deviceId: string };

    const challengeRes = await fetch(
      `${baseUrl}${BYOK_CHALLENGE_PATH}`,
      jsonPost({ deviceId }),
    );
    expect(challengeRes.status).toBe(200);
    const { nonce } = (await challengeRes.json()) as { nonce: string };

    const tokenRes = await fetch(
      `${baseUrl}${BYOK_TOKEN_PATH}`,
      jsonPost({ deviceId, nonce, signature: identity.signNonce(nonce) }),
    );
    expect(tokenRes.status).toBe(200);
    const { accessToken } = (await tokenRes.json()) as { accessToken: string };
    expect(accessToken).toBeTruthy();
  });

  it('supports synchronous allow and distinguishes routes cleanly', async () => {
    const seenPaths: string[] = [];
    const { byok: instance, baseUrl } = await startWithLimiter({
      publicRouteLimiter: (route) => {
        seenPaths.push(`${route.method} ${route.path}`);
        if (route.path === BYOK_CAPABILITIES_PATH) {
          expect(route.method).toBe('GET');
          return false;
        }
        return true;
      },
    });

    const capsRes = await fetch(`${baseUrl}${BYOK_CAPABILITIES_PATH}`);
    expect(capsRes.status).toBe(429);
    expect(await capsRes.json()).toEqual({ error: 'rate limit exceeded' });

    const { code } = await instance.pairing.createPairingCode(testPairingClaims(PRODUCT_ID));
    const identity = generateFakeDeviceIdentity();
    const pairRes = await fetch(
      `${baseUrl}${BYOK_PAIR_PATH}`,
      jsonPost({
        pairingCode: code,
        deviceName: 'sync-allowed',
        devicePublicKey: identity.publicKeyBase64Url,
        expectedDeviceDigest: null,
      }),
    );
    expect(pairRes.status).toBe(200);
    const { deviceId } = (await pairRes.json()) as { deviceId: string };

    const challengeRes = await fetch(
      `${baseUrl}${BYOK_CHALLENGE_PATH}`,
      jsonPost({ deviceId }),
    );
    expect(challengeRes.status).toBe(200);
    const { nonce } = (await challengeRes.json()) as { nonce: string };

    const tokenRes = await fetch(
      `${baseUrl}${BYOK_TOKEN_PATH}`,
      jsonPost({ deviceId, nonce, signature: identity.signNonce(nonce) }),
    );
    expect(tokenRes.status).toBe(200);

    expect(seenPaths).toEqual([
      `GET ${BYOK_CAPABILITIES_PATH}`,
      `POST ${BYOK_PAIR_PATH}`,
      `POST ${BYOK_CHALLENGE_PATH}`,
      `POST ${BYOK_TOKEN_PATH}`,
    ]);
  });

  it('fails closed (500) when the limiter throws synchronously or rejects asynchronously', async () => {
    const syncThrowServer = createByokServer({
      storage: { kind: 'sqlite', path: ':memory:' },
      productId: PRODUCT_ID,
      longPollHoldMs: SHORT_HOLD_MS,
      publicRouteLimiter: () => {
        throw new Error('limiter unavailable');
      },
    });
    byok = syncThrowServer;

    expect((await syncThrowServer.hono.request(BYOK_CAPABILITIES_PATH)).status).toBe(500);
    expect(
      (
        await syncThrowServer.hono.request(
          BYOK_CHALLENGE_PATH,
          jsonPost({ deviceId: 'dev-1' }),
        )
      ).status,
    ).toBe(500);
    await syncThrowServer.close();
    byok = undefined;

    const asyncRejectServer = createByokServer({
      storage: { kind: 'sqlite', path: ':memory:' },
      productId: PRODUCT_ID,
      longPollHoldMs: SHORT_HOLD_MS,
      publicRouteLimiter: async () => {
        await Promise.resolve();
        throw new Error('async limiter down');
      },
    });
    byok = asyncRejectServer;

    expect((await asyncRejectServer.hono.request(BYOK_CAPABILITIES_PATH)).status).toBe(500);
    expect(
      (
        await asyncRejectServer.hono.request(
          BYOK_TOKEN_PATH,
          jsonPost({ deviceId: 'dev-1', nonce: 'n', signature: 's' }),
        )
      ).status,
    ).toBe(500);
  });

  it('leaves /healthz and authenticated device routes unaffected by publicRouteLimiter', async () => {
    let denyPublic = false;
    const seenByDeniedLimiter: ObservedRoute[] = [];
    const { byok: instance, baseUrl } = await startWithLimiter({
      healthzRoute: true,
      publicRouteLimiter: (route) => {
        if (denyPublic) {
          seenByDeniedLimiter.push(route);
          return false;
        }
        return true;
      },
    });

    const { code } = await instance.pairing.createPairingCode(testPairingClaims(PRODUCT_ID));
    const identity = generateFakeDeviceIdentity();
    const pairRes = await fetch(
      `${baseUrl}${BYOK_PAIR_PATH}`,
      jsonPost({
        pairingCode: code,
        deviceName: 'authed-device',
        devicePublicKey: identity.publicKeyBase64Url,
        expectedDeviceDigest: null,
      }),
    );
    expect(pairRes.status).toBe(200);
    const { deviceId, accessToken } = (await pairRes.json()) as {
      deviceId: string;
      accessToken: string;
    };

    // Now deny all public routes.
    denyPublic = true;

    const healthzRes = await fetch(`${baseUrl}/healthz`);
    expect(healthzRes.status).toBe(200);
    expect(await healthzRes.json()).toMatchObject({ ok: true });

    const capsRes = await fetch(`${baseUrl}${BYOK_CAPABILITIES_PATH}`);
    expect(capsRes.status).toBe(429);
    expect(await capsRes.json()).toEqual({ error: 'rate limit exceeded' });

    // Unauthenticated device route returns 401 from bearer auth, not 429 from publicRouteLimiter.
    const unauthedEvents = await fetch(`${baseUrl}/byok/events?cursor=0`);
    expect(unauthedEvents.status).toBe(401);

    // Authenticated device routes still succeed without invoking publicRouteLimiter.
    const authedMessages = await fetch(`${baseUrl}/byok/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        messages: [
          createEnvelope('conn.hello', {
            protocolVersions: [VERSION],
            capabilities: ['agent-home-contract'],
            deviceId,
            productId: PRODUCT_ID,
            harnesses: [PI_RUNTIME_INFO],
          }),
        ],
      }),
    });
    expect(authedMessages.status).toBe(200);

    const authedEvents = await fetch(`${baseUrl}/byok/events?cursor=0`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(authedEvents.status).toBe(200);

    expect(seenByDeniedLimiter).toEqual([{ method: 'GET', path: BYOK_CAPABILITIES_PATH }]);
  });

  it('leaves all public routes unthrottled by default when publicRouteLimiter is omitted', async () => {
    const { byok: instance, baseUrl } = await startWithLimiter();

    const capsRes = await fetch(`${baseUrl}${BYOK_CAPABILITIES_PATH}`);
    expect(capsRes.status).toBe(200);
    const capsJson = (await capsRes.json()) as { capabilities: string[] };
    expect(Array.isArray(capsJson.capabilities)).toBe(true);

    const { code } = await instance.pairing.createPairingCode(testPairingClaims(PRODUCT_ID));
    const identity = generateFakeDeviceIdentity();
    const pairRes = await fetch(
      `${baseUrl}${BYOK_PAIR_PATH}`,
      jsonPost({
        pairingCode: code,
        deviceName: 'default-device',
        devicePublicKey: identity.publicKeyBase64Url,
        expectedDeviceDigest: null,
      }),
    );
    expect(pairRes.status).toBe(200);
    const { deviceId } = (await pairRes.json()) as { deviceId: string };

    const challengeRes = await fetch(
      `${baseUrl}${BYOK_CHALLENGE_PATH}`,
      jsonPost({ deviceId }),
    );
    expect(challengeRes.status).toBe(200);
    const { nonce } = (await challengeRes.json()) as { nonce: string };

    const tokenRes = await fetch(
      `${baseUrl}${BYOK_TOKEN_PATH}`,
      jsonPost({ deviceId, nonce, signature: identity.signNonce(nonce) }),
    );
    expect(tokenRes.status).toBe(200);
  });
});
