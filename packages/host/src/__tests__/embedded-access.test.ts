/** Who gets into an embedded Host. */
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteDeviceDirectory } from '../../../store/src/stores/sqlite/device-directory.js';
import { createDeviceKeys } from './cloud/support/harness';
import { closeHosts, hostFile, openHost, pair, poll, postJson } from './embedded-support';

afterEach(closeHosts);

it('an unknown, revoked, or other-product token tells nothing about any device or tenant', async () => {
  const path = hostFile();
  const other = await openHost({ path, productId: 'other-product' });
  const foreign = await pair(other);
  await other.close();

  const host = await openHost({ path });
  const [device, revoked] = [await pair(host), await pair(host)];
  await host.app.revokeDevice(host.tenant, revoked.deviceId);
  const as = async (token: string) => {
    const response = await poll(host, { ...device, authorization: { authorization: `Bearer ${token}` } });
    return [response.status, await response.text()];
  };
  const answers = [await as(foreign.accessToken), await as('no-such-token'), await as(revoked.accessToken)];
  for (const answer of answers) {
    expect(answer).toEqual(answers[0]);
    expect(answer[0]).toBe(401);
    expect(answer[1]).not.toMatch(new RegExp([device.deviceId, foreign.deviceId, host.tenant, other.tenant].join('|')));
  }
  expect((await as(device.accessToken))[0]).toBe(200);
});

it('a pairing whose answer failed gives the same device to the same request only', async () => {
  const host = await openHost();
  const { code: pairingCode } = await host.createPairingCode();
  const request = { pairingCode, deviceName: 'device', devicePublicKey: createDeviceKeys().publicKeyBase64Url, expectedDeviceDigest: null };
  const ask = (more: object = {}) => postJson(host, '/byok/pair', { ...request, ...more });
  vi.spyOn(SqliteDeviceDirectory.prototype, 'putToken').mockRejectedValueOnce(new Error('store down'));
  expect((await ask()).status).toBe(500);

  const answer = await ask();
  expect(answer.status).toBe(200);
  const { deviceId, tenantId: tenant } = await answer.json() as { deviceId: string; tenantId: string };
  expect(tenant).toBe(host.tenant);
  expect((await ask({ devicePublicKey: createDeviceKeys().publicKeyBase64Url })).status).toBe(401);
  expect(await (await ask()).json()).toMatchObject({ deviceId, tenantId: tenant });
  expect(await host.app.listDevices(host.tenant)).toHaveLength(1);
});
