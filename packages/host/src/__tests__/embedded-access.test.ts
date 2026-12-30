/** Who gets into an embedded Host. */
import { tenantId } from '@byok-sdk/kernel';
import { afterEach, expect, it, vi } from 'vitest';
import { createHmacTokenSigner } from '../auth/tokens';
import { createDeviceKeys } from './cloud/support/harness';
import { PRODUCT, closeHosts, openHost, pair, poll, postJson } from './embedded-support';

afterEach(closeHosts);

const signer = () => createHmacTokenSigner(new Uint8Array(32).fill(7), { now: () => new Date() });

it('a token with another tenant tells nothing about the device that it names', async () => {
  const tokenSigner = signer();
  const host = await openHost({ tokenSigner });
  const [device, revoked] = [await pair(host), await pair(host)];
  await host.app.revokeDevice(host.tenant, revoked.deviceId);
  const as = async (deviceId: string, tenant: string) => {
    const token = await tokenSigner.sign({ deviceId, tenantId: tenantId(tenant), productId: PRODUCT }, 3_600);
    const response = await poll(host, { ...device, authorization: { authorization: `Bearer ${token}` } });
    return [response.status, await response.text()];
  };
  const answers = [
    await as(device.deviceId, 'product:other'), await as('no-such-device', host.tenant), await as('no-such-device', 'no-such-tenant'),
    await as(revoked.deviceId, host.tenant),
  ];
  for (const answer of answers) {
    expect(answer).toEqual(answers[0]);
    expect(answer[0]).toBe(401);
    expect(answer[1]).not.toMatch(new RegExp([device.deviceId, host.tenant, 'product:other'].join('|')));
  }
  expect((await as(device.deviceId, host.tenant))[0]).toBe(200);
});

it('a pairing whose answer failed gives the same device to the same request only', async () => {
  const tokenSigner = signer();
  const host = await openHost({ tokenSigner });
  const { code: pairingCode } = await host.createPairingCode();
  const request = { pairingCode, deviceName: 'device', devicePublicKey: createDeviceKeys().publicKeyBase64Url, expectedDeviceDigest: null };
  const ask = (more: object = {}) => postJson(host, '/byok/pair', { ...request, ...more });
  vi.spyOn(tokenSigner, 'sign').mockRejectedValueOnce(new Error('no key'));
  expect((await ask()).status).toBe(500);

  const answer = await ask();
  expect(answer.status).toBe(200);
  const { deviceId, tenantId: tenant } = await answer.json() as { deviceId: string; tenantId: string };
  expect(tenant).toBe(host.tenant);
  expect((await ask({ devicePublicKey: createDeviceKeys().publicKeyBase64Url })).status).toBe(401);
  expect(await (await ask()).json()).toMatchObject({ deviceId, tenantId: tenant });
  expect(await host.app.listDevices(host.tenant)).toHaveLength(1);
});
