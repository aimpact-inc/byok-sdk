/**
 * One piece of work whose every text holds a canary of its own: the offer,
 * progress, an Agent message, an artifact and the result. A scan of the stores
 * then says where the content of each run is.
 */
import { randomUUID } from 'node:crypto';
import { type ContentHash, type TenantId, attemptId, contentHash, runId } from '@byok-sdk/kernel';
import { createWebCrypto } from '@byok-sdk/host';
import type { AppOptions } from '@byok-sdk/host';
import type { BlobRef, Envelope, HostOfferPlainPayload } from '@byok-sdk/wire';
import { BYOK_BLOBS_PATH, byokBlobFinalizePath } from '@byok-sdk/wire/internal';
import { expect } from 'vitest';
import { pairDevice } from '../../../../conformance/src/cloud/host';
import {
  AGENT, CAPABILITIES, DAY, type Device, EXECUTOR, type Host, NO_RETRY, OFFER, about, claim, started,
} from '../../../../conformance/src/rules/app-device';
import { createMutableClock } from '../../clock.js';
import type { ByokPool } from '../../pool';
import type { ObjectStorageScope } from './dataplane';
import { type Needle, canaryNeedles } from './plaintext-scan';
import { openPostgresHost } from './run-host';

const MESSAGE_EGRESS = { mode: 'required', contract: 'reply.v1', contentType: 'text/markdown', maxBytes: 262_144 } as const;
export const MESSAGE_OFFER: HostOfferPlainPayload = { ...OFFER, messageEgress: MESSAGE_EGRESS };

export interface Canary {
  /** Needs no JSON escaping, so it survives every JSON layer. */
  readonly core: string;
  /** The text the flow carries; its JSON-escaped form differs from its UTF-8 form. */
  readonly text: string;
  readonly needles: readonly Needle[];
}

export function createCanary(label: string): Canary {
  const core = `byokcanary${label}${randomUUID().replaceAll('-', '')}`;
  const text = `${core} "quoted" back\\slash ✓`;
  return { core, text, needles: canaryNeedles(core, text) };
}

export interface ContentHost extends Host {
  readonly clock: ReturnType<typeof createMutableClock>;
  /** Each plain message that the product received. */
  readonly consumed: readonly string[];
}

export async function openContentHost(
  pool: ByokPool,
  storage: ObjectStorageScope,
  options: Partial<AppOptions> = {},
): Promise<ContentHost> {
  const clock = createMutableClock();
  const consumed: string[] = [];
  const host = await openPostgresHost(pool, clock, storage.config, {
    agentMessage: {
      consume: async ({ payload }) => {
        consumed.push(payload.body);
        return { outcome: 'accepted' };
      },
      consumeSealed: async () => ({ outcome: 'accepted' }),
    },
    ...options,
  });
  return { ...host, clock, consumed };
}

export async function pairContentDevice(host: Host, tenant: TenantId, deviceName?: string): Promise<Device> {
  await host.core.quota.writeEntitlement(tenant, {
    version: 1n,
    hardLimitBytes: 1_000_000_000n,
    maxObjectBytes: 100_000_000n,
    maxInlineBytes: 1_000_000n,
    mailboxLimitBytes: 100_000_000n,
    retentionPolicyId: 'test',
  });
  const device = await pairDevice(host, tenant, deviceName);
  expect(await device.greet(host, [...CAPABILITIES, 'agent-message-egress', 'sealed-payload-v2'])).toEqual(['accepted']);
  return device;
}

/** Every run of these tests is for one agent, so each one ends before the next one starts. */
export function submit(host: ContentHost, device: Device, run: string, offer: Parameters<Host['runs']['submit']>[1]['offer']) {
  return host.runs.submit(device.tenant, {
    run: runId(run), installation: device.id, offer, home: { access: 'writer' }, wait: BigInt(DAY), retry: NO_RETRY,
    ...('messageEgress' in offer ? { messageContext: { destinationBinding: 'conversation', freshnessCursor: 'turn-1' } } : {}),
  }, BigInt(host.clock.now().getTime()));
}

/** Uploads one blob over the routes of a device. The bytes go straight to the object store. */
export async function uploadObject(host: Host, device: Device, bytes: Uint8Array, contentType: string): Promise<BlobRef & { readonly contentHash: ContentHash }> {
  const hash = contentHash(await createWebCrypto().sha256(bytes));
  const headers = { authorization: `Bearer ${device.token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() };
  const post = (path: string, body?: string) => host.app.fetch(new Request(`http://host.test${path}`, { method: 'POST', headers, ...(body === undefined ? {} : { body }) }));
  const created = await post(BYOK_BLOBS_PATH, JSON.stringify({ size: bytes.byteLength, contentType, contentHash: hash }));
  expect(created.status, await created.clone().text()).toBe(200);
  const { blobId, uploadUrl } = await created.json() as { blobId: string; uploadUrl: string };
  const uploaded = await fetch(uploadUrl, { method: 'PUT', body: bytes, headers: { 'content-type': contentType } });
  expect(uploaded.ok, await uploaded.text()).toBe(true);
  expect((await post(byokBlobFinalizePath(blobId))).status).toBe(204);
  return { blobId, contentHash: hash, size: bytes.byteLength, contentType };
}

export const objectKey = (tenant: TenantId, hash: string): string => `tenants/${tenant}/objects/sha256/${hash.slice('sha256:'.length)}`;

export const progress = (attempt: string, seq: number, text: string): Envelope => about('task.progress', attempt, {
  seq,
  events: [
    { type: 'progress', text: `progress ${text}` },
    { type: 'tool_result', tool: 'read_file', output: `tool output ${text}` },
  ],
});

export async function publish(attempt: string, text: string, messageId: string = randomUUID()): Promise<Envelope> {
  const body = `message ${text}`;
  const bytes = new TextEncoder().encode(body);
  return about('agent.message.publish', attempt, {
    agentRef: AGENT, sessionRef: 'session', contract: MESSAGE_EGRESS.contract, messageId, cursor: 1, contentType: MESSAGE_EGRESS.contentType,
    body, contentHash: await createWebCrypto().sha256(bytes), byteCount: bytes.byteLength,
  });
}

export const result = (attempt: string, text: string, artifact: BlobRef): Envelope => about('task.complete', attempt, {
  agentRef: AGENT, executor: EXECUTOR, sessionRef: 'session', summary: `summary ${text}`, finalMessage: `final ${text}`,
  document: { note: `document ${text}` }, artifactRefs: [artifact],
});

export interface ContentRun {
  readonly messageId: string;
  readonly artifact: BlobRef;
  readonly result: Envelope;
}

export async function startRun(host: ContentHost, device: Device, run: string, canary: Canary): Promise<string> {
  await submit(host, device, run, { ...MESSAGE_OFFER, instruction: `instruction ${canary.text}` });
  const attempt = attemptId(`${run}.1`);
  const messageId = randomUUID();
  expect((await device.poll(host)).body.events.map(({ type, task_id }) => `${type} ${task_id}`)).toContain(`task.offer ${attempt}`);
  expect(await device.say(
    host, claim(device, attempt), started(attempt), progress(attempt, 1, canary.text), await publish(attempt, canary.text, messageId),
  )).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);
  return messageId;
}

/** Ends a run that {@link startRun} started, and takes every message that the Host still has for it. */
export async function finishRun(host: ContentHost, device: Device, run: string, canary: Canary, messageId: string): Promise<ContentRun> {
  const artifact = await uploadObject(host, device, new TextEncoder().encode(`artifact ${canary.text}\n`), 'text/plain');
  const done = result(`${run}.1`, canary.text, artifact);
  expect(await device.say(host, done)).toEqual(['accepted']);
  const { cursor } = (await device.poll(host)).body;
  await device.poll(host, `?cursor=${cursor}`);
  return { messageId, artifact, result: done };
}
