/** Images that a product stores in an embedded Host, for the instruction of a run. */
import { createHash } from 'node:crypto';
import { attemptId, contentHash, runId } from '@byok-sdk/kernel';
import * as sqlite from '@byok-sdk/store/sqlite';
import { type BlobRef, type InputImageBlobRef, createEnvelope } from '@byok-sdk/wire';
import { MOST_IMAGE_BYTES } from '@byok-sdk/wire/internal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmacTokenSigner } from '../auth/tokens';
import type { EmbeddedHost } from '../embedded';
import type { UploadInputImage } from '../embedded-input-images';
import { type PairedDevice, claimOf, offerPayload } from './cloud/support/harness';
import { DAY, closeHosts, connect, eventsAfter, hostFile, openHost, postJson, request, say, submit } from './embedded-support';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFJ0AAAAASUVORK5CYII=', 'base64');
const IMAGE = { bytes: PNG, contentType: 'image/png' } as const;
const TAKES_IMAGES = ['agent-home-contract', 'input-images'];
const HOUR = DAY / 24;

afterEach(async () => {
  await closeHosts();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A Host together with the stores under it. */
async function openWithStores() {
  const compose = sqlite.composeFacadeStores;
  let stores!: ReturnType<typeof compose>;
  vi.spyOn(sqlite, 'composeFacadeStores').mockImplementation((options) => (stores = compose(options)));
  const host = await openHost();
  return { host, stores, usage: () => stores.core.quota.readUsage(host.tenant) };
}

const showing = (...images: InputImageBlobRef[]) => ({ offer: { ...offerPayload(), images } });

const downloadUrl = async (host: EmbeddedHost, device: PairedDevice, { blobId }: BlobRef) =>
  request(host, `/byok/blobs/${blobId}/url`, { headers: device.authorization });

/** What a device stores itself, for example an artifact. */
async function uploadOfDevice(host: EmbeddedHost, device: PairedDevice, bytes: Buffer, finalize: boolean): Promise<InputImageBlobRef> {
  const blob = { size: bytes.length, contentType: 'image/png', contentHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}` };
  const headers = { ...device.authorization, 'idempotency-key': blob.contentHash };
  const { blobId, uploadUrl } = await (await postJson(host, '/byok/blobs', blob, headers)).json() as { blobId: string; uploadUrl: string };
  expect((await request(host, uploadUrl, { method: 'PUT', body: new Uint8Array(bytes) })).status).toBe(204);
  if (finalize) expect((await request(host, `/byok/blobs/${blobId}/finalize`, { method: 'POST', headers })).status).toBe(204);
  return { blob: { ...blob, blobId }, mediaType: 'image/png' };
}

describe('uploadInputImage', () => {
  it('stores the same bytes once, also for two calls at the same time', async () => {
    const { host, usage } = await openWithStores();
    const [first, second] = await Promise.all([host.uploadInputImage(IMAGE), host.uploadInputImage(IMAGE)]);
    expect(first).toEqual(second);
    expect(await usage()).toMatchObject({ committedObjectBytes: BigInt(PNG.length), objectCount: 1n, reservedBytes: 0n });
  });

  it('loads its code again after it failed to load', async () => {
    const host = await openHost();
    vi.doMock('../input-image-upload.js', () => { throw new Error('uploader load failed'); });
    try {
      await expect(host.uploadInputImage(IMAGE)).rejects.toMatchObject({ code: 'blob_upload_failed' });
    } finally {
      vi.doUnmock('../input-image-upload.js');
    }
    await expect(host.uploadInputImage(IMAGE)).resolves.toMatchObject({ mediaType: 'image/png' });
  });

  it('reserves nothing any more after a failed write', async () => {
    const { host, stores, usage } = await openWithStores();
    vi.spyOn(stores.embeddedBlobs, 'writeReserved').mockRejectedValueOnce(new Error('write failed'));
    await expect(host.uploadInputImage(IMAGE)).rejects.toMatchObject({ code: 'blob_upload_failed' });
    expect(await usage()).toMatchObject({ reservedBytes: 0n, committedObjectBytes: 0n });
    await expect(host.uploadInputImage(IMAGE)).resolves.toHaveProperty('blob.blobId');
  });

  it('does not name an object that is about to go', async () => {
    const { host, stores } = await openWithStores();
    const { blob } = await host.uploadInputImage(IMAGE);
    await stores.core.objects.markDeletePending(host.tenant, contentHash(blob.contentHash));
    await expect(host.uploadInputImage(IMAGE)).rejects.toMatchObject({ code: 'object_state_invalid' });
  });

  it.each([
    { bytes: new Uint8Array(), contentType: 'image/png', code: 'coordination_input_invalid' },
    { bytes: PNG, contentType: 'image/svg+xml', code: 'coordination_input_invalid' },
    { bytes: PNG, contentType: 'image/jpeg', code: 'storage_integrity_mismatch' },
    { bytes: new Uint8Array(MOST_IMAGE_BYTES + 1), contentType: 'image/png', code: 'storage_object_too_large' },
  ])('refuses $bytes.length bytes as $contentType with $code', async ({ code, ...image }) => {
    const host = await openHost();
    await expect(host.uploadInputImage(image as UploadInputImage)).rejects.toMatchObject({ code });
  });

  it('takes as many bytes as the Host allows, and not one more', async () => {
    const host = await openHost({ maxBlobSizeBytes: PNG.length });
    await expect(host.uploadInputImage(IMAGE)).resolves.toMatchObject({ blob: { size: PNG.length } });
    await expect(host.uploadInputImage({ ...IMAGE, bytes: Buffer.concat([PNG, Buffer.alloc(1)]) }))
      .rejects.toMatchObject({ code: 'storage_object_too_large' });
  });
});

describe('an image in the work of a device', () => {
  it('stores the bytes of the moment of the call, and the device reads them after a restart', async () => {
    const options = { path: hostFile(), tokenSigner: createHmacTokenSigner(new Uint8Array(32), { now: () => new Date() }) };
    let host = await openHost(options);
    const view = Buffer.concat([Buffer.from('prefix'), PNG]).subarray(6);
    const upload = host.uploadInputImage({ ...IMAGE, bytes: view });
    view.fill(0);
    const image = await upload;
    const device = await connect(host, TAKES_IMAGES);
    await host.close();

    host = await openHost(options);
    expect(await host.uploadInputImage(IMAGE)).toEqual(image);
    await submit(host, device, 'look', showing(image));
    expect(await eventsAfter(host, device)).toMatchObject([{ type: 'task.offer', payload: { images: [image] } }]);
    const url = (await (await downloadUrl(host, device, image.blob)).json() as { downloadUrl: string }).downloadUrl;
    expect(Buffer.from(await (await request(host, url)).arrayBuffer())).toEqual(PNG);
  });

  it('can be bytes that the device stored, but not bytes that the Host does not have', async () => {
    const host = await openHost();
    const device = await connect(host, TAKES_IMAGES);
    const other = await openHost({ productId: 'other-product' });
    const foreign = await other.uploadInputImage(IMAGE);
    const image = await uploadOfDevice(host, device, Buffer.from('a device artifact with the type of an image'), true);
    const unfinished = await uploadOfDevice(host, await connect(host), Buffer.from('not finalized'), false);
    for (const missing of [foreign, unfinished, { ...image, blob: { ...image.blob, size: 1 } }]) {
      await expect(submit(host, device, 'look', showing(missing))).rejects.toMatchObject({ code: 'object_not_here' });
    }
    expect(await host.runs.get(host.tenant, runId('look'))).toBeNull();

    const task = await submit(host, device, 'look', showing(image));
    const claim = claimOf(device, task);
    await say(host, device, { ...claim, payload: { ...claim.payload, capabilities: { steer: true, images: true } } }, createEnvelope('task.started', {}, { taskId: task }));
    const steer = (ref: InputImageBlobRef) => host.runs.steer(host.tenant, attemptId(task), { text: 'and this one', images: [ref] }, BigInt(Date.now()));
    await expect(steer(foreign)).rejects.toMatchObject({ code: 'object_not_here' });
    const id = await steer(image);
    expect((await eventsAfter(host, device)).slice(1)).toMatchObject([{ id, type: 'task.steer', payload: { text: 'and this one', images: [image] } }]);
  });

  it('stays a day after its last upload, and with a run until the run is forgotten', async () => {
    const host = await openHost();
    const device = await connect(host, TAKES_IMAGES);
    vi.useFakeTimers({ toFake: ['Date'] });
    const begun = Date.now();
    const at = async (hours: number) => {
      vi.setSystemTime(begun + hours * HOUR);
      await host.maintain();
    };
    const [unused, used] = [await host.uploadInputImage(IMAGE), await host.uploadInputImage({ ...IMAGE, bytes: Buffer.concat([PNG, Buffer.of(1)]) })];
    const isHere = async ({ blob }: InputImageBlobRef) => await host.app.blobUrl(host.tenant, blob.blobId) !== null;
    await at(23);
    expect(await host.uploadInputImage(IMAGE)).toEqual(unused);
    await submit(host, device, 'look', { ...showing(used), wait: BigInt(HOUR) });
    await at(25);
    expect([await isHere(unused), await isHere(used)]).toEqual([true, true]);
    await at(48);
    expect([await isHere(unused), await isHere(used)]).toEqual([false, true]);

    expect(await host.runs.advance(BigInt(Date.now()))).toEqual([]);
    await at(48 + 8 * 24);
    await at(48 + 10 * 24);
    expect(await isHere(used)).toBe(false);
  });
});
