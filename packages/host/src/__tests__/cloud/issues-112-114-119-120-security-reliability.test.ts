import { describe, expect, it } from 'vitest';
import { CLOUD_ORIGIN, PRODUCT_ID, TENANT_A, createAppHarness, createDeviceKeys } from './support/harness';

describe('requests that a client repeats or lies about', () => {
  it('pairs one device when the same request comes twice at the same time', async () => {
    const harness = createAppHarness();
    const { code } = await harness.app.createPairingCode(TENANT_A, { productId: PRODUCT_ID });
    const request = { pairingCode: code, deviceName: 'device', devicePublicKey: createDeviceKeys().publicKeyBase64Url, expectedDeviceDigest: null };
    const pair = (body: object) => harness.json('/byok/pair', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const [first, second] = await Promise.all([pair(request), pair(request)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect((second.body as { deviceId: string }).deviceId).toBe((first.body as { deviceId: string }).deviceId);
    expect((await pair({ ...request, deviceName: 'another device' })).status).toBe(401);
    expect(await harness.app.listDevices(TENANT_A)).toHaveLength(1);
  });

  it('takes no more bytes for a blob than were declared, whatever Content-Length says', async () => {
    const harness = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);
    const { body } = await harness.json('/byok/blobs', {
      method: 'POST',
      headers: { ...device.authorization, 'content-type': 'application/json', 'idempotency-key': 'one' },
      body: JSON.stringify({ size: 1, contentType: 'text/plain', contentHash: `sha256:${'a'.repeat(64)}` }),
    });
    const bytes = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0]));
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    const response = await harness.app.fetch(new Request(`${CLOUD_ORIGIN}${(body as { uploadUrl: string }).uploadUrl}`, {
      method: 'PUT', headers: { 'content-length': '1' }, body: bytes, duplex: 'half',
    } as RequestInit));
    expect(response.status).toBe(413);
  });
});
