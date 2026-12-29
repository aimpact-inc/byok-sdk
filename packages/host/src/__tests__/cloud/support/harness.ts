/**
 * Test support for the cloud handler suites.
 *
 * Two things this file is allowed to do that the shipped source is not: import
 * `node:crypto` (a device's private key lives on a real machine, and the tests
 * play that role) and read the source tree. The shipped source's freedom from
 * both is what `constraints.test.ts` asserts.
 *
 * Requests go straight through `cloud.fetch` — no HTTP server. The handlers
 * are WHATWG fetch handlers, so a `Request` in and a `Response` out is the
 * whole contract; the end-to-end proof that a REAL daemon over a REAL socket
 * cannot tell this from `@byok-sdk/server` lives in
 * `packages/client/src/__tests__/real-cloud-longpoll.test.ts`.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { type AttemptId, type TenantId, attemptId, installationId, runId, tenantId } from '@byok-sdk/kernel';
import {
  type AgentMessagePublishPlainPayload,
  type AgentRef,
  type Envelope,
  type EventsPollResponse,
  ExecutionTargetSchema,
  type HarnessInfo,
  type MessagesSendResponse,
  type PairResponse,
  createEnvelope,
  parseMessage,
} from '@byok-sdk/wire';
import { pairDeviceDigest } from '@byok-sdk/wire';
import { EventsPollResponseSchema } from '@byok-sdk/wire/internal';
import { createInProcessMailboxWake } from '@byok-sdk/store';
import type { Work } from '../../../runs/work.js';
import { NONCE_SIGNING_DOMAIN } from '../../../auth/verify';
import {
  type SqliteApp,
  type SqliteAppOptions,
  type SqliteByokCloud,
  type SqliteByokCloudOptions,
  createSqliteApp,
  createSqliteByokCloud,
} from './sqlite-cloud';

export const TENANT_A = tenantId('tenant-a');
export const TENANT_B = tenantId('tenant-b');
export const PRODUCT_ID = 'test-product';

// The in-process fake runs device-default tasks without a subprocess.
export const TEST_HARNESSES: readonly HarnessInfo[] = ['pi', 'claude', 'codex'].map(id => ({
  id, capabilities: { selectionModes: ['device-default'], effort: false },
}));

/** Advertise the executor named by a corpus offer used in a test about another gate. */
export function corpusOfferInventory(payload: { target?: unknown }): readonly HarnessInfo[] {
  const target = ExecutionTargetSchema.parse(payload.target);
  if (target.lane === 'auto') return TEST_HARNESSES;
  const { harnessId, selection } = target;
  return [{ id: harnessId, capabilities: {
    selectionModes: [selection.mode], effort: target.effort !== undefined,
    ...(selection.mode === 'byok' ? { byokProviderId: selection.providerId } : {}),
  } }];
}

export const CLOUD_ORIGIN = 'http://cloud.test';

export interface DeviceKeys {
  readonly publicKeyBase64Url: string;
  /** Signs `byok-nonce-v1\n` + nonce, exactly as the daemon does. */
  signNonce(nonce: string): string;
  /** Signs the BARE nonce — the pre-domain-separation encoding, which must never verify. */
  signRawNonce(nonce: string): string;
}

export function createDeviceKeys(): DeviceKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string };
  const x = jwk.x;
  if (x === undefined) throw new Error('ed25519 public key has no JWK x coordinate');
  return {
    publicKeyBase64Url: x,
    signNonce: (nonce) =>
      sign(null, Buffer.from(NONCE_SIGNING_DOMAIN + nonce, 'utf8'), privateKey).toString('base64url'),
    signRawNonce: (nonce) => sign(null, Buffer.from(nonce, 'utf8'), privateKey).toString('base64url'),
  };
}

export interface PairedDevice {
  readonly tenant: TenantId;
  readonly deviceId: string;
  readonly accessToken: string;
  readonly keys: DeviceKeys;
  readonly authorization: { readonly authorization: string };
}

/** What both compositions can be asked in a test. */
interface Requests {
  request(path: string, init?: RequestInit): Promise<Response>;
  json(path: string, init?: RequestInit): Promise<{ readonly status: number; readonly body: unknown }>;
  /**
   * `machineId` is the optional client-hashed physical machine identity
   * (protocol §6.1) — omitted from the body entirely when not supplied. The
   * fence names the machine's current device, as a client holding that
   * enrollment would, so a re-pair supersedes it.
   */
  pairDevice(tenant: TenantId, productId?: string, machineId?: string): Promise<PairedDevice>;
}

export type CloudHarness = SqliteByokCloud & Requests;
export type AppHarness = SqliteApp & Requests;

export function createHarness(options: SqliteByokCloudOptions = {}): CloudHarness {
  const composition = createSqliteByokCloud({ longPollHoldMs: 20, mailboxWake: createInProcessMailboxWake({ fallbackMs: 5 }), ...options });
  return withRequests(composition, composition.cloud);
}

export function createAppHarness(options: SqliteAppOptions = {}): AppHarness {
  const composition = createSqliteApp({ longPollHoldMs: 20, rereadMs: 5, ...options });
  return withRequests(composition, composition.app);
}

function withRequests<T extends Pick<SqliteApp, 'core' | 'stores'>>(
  composition: T,
  front: Pick<SqliteApp['app'], 'fetch' | 'createPairingCode'>,
): T & Requests {

  const request = (path: string, init: RequestInit = {}): Promise<Response> =>
    Promise.resolve(front.fetch(new Request(`${CLOUD_ORIGIN}${path}`, init)));

  return {
    ...composition,
    request,
    async json(path, init) {
      const response = await request(path, init);
      const text = await response.text();
      return { status: response.status, body: text.length > 0 ? JSON.parse(text) : undefined };
    },
    async pairDevice(tenant, productId = PRODUCT_ID, machineId?: string) {
      if ((await composition.core.quota.readEntitlement(tenant)) === undefined) {
        await composition.core.quota.writeEntitlement(tenant, {
          version: 1n,
          hardLimitBytes: 1_000_000_000n,
          maxObjectBytes: 100_000_000n,
          maxInlineBytes: 1_000_000n,
          mailboxLimitBytes: 100_000_000n,
          retentionPolicyId: 'test',
        });
      }
      const keys = createDeviceKeys();
      const pairing = await front.createPairingCode(tenant, { productId });
      const current = machineId === undefined
        ? undefined
        : (await composition.stores.devices.list(tenant))
          .find((device) => device.productId === productId && device.machineId === machineId);
      const expectedDeviceDigest = current === undefined
        ? null
        : await pairDeviceDigest({ tenantId: tenant, productId, deviceId: current.deviceId });
      const response = await request('/byok/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          pairingCode: pairing.code,
          deviceName: 'test-device',
          devicePublicKey: keys.publicKeyBase64Url,
          ...(machineId === undefined ? {} : { machineId }),
          expectedDeviceDigest,
        }),
      });
      if (response.status !== 200) throw new Error(`pairing failed: HTTP ${response.status}`);
      const body = (await response.json()) as PairResponse;
      return {
        tenant,
        deviceId: body.deviceId,
        accessToken: body.accessToken,
        keys,
        authorization: { authorization: `Bearer ${body.accessToken}` },
      };
    },
  };
}

/** The Agent of {@link offerPayload}. Wire v4 offers are Agent-bound. */
export const TEST_AGENT_REF = { agentId: 'test-agent', profileRevision: 'rev-1' } as const;

/**
 * The minimal Host Agent resume payload for `enqueueAgentOffer`. Cloud admits
 * any `sessionRef`; only a daemon checks that the session exists.
 */
export function offerPayload(instruction = 'do the thing') {
  return { instruction, agentRef: TEST_AGENT_REF, session: { mode: 'resume', sessionRef: 'test-session' }, target: { lane: 'auto' } } as const;
}

/** Gives the device a run whose first attempt is `<run>.1`, the task id that it sees. */
export async function submitRun(
  { runs, clock }: AppHarness,
  device: Pick<PairedDevice, 'tenant' | 'deviceId'>,
  run: string,
  work: Partial<Work> = {},
): Promise<string> {
  await runs.submit(device.tenant, {
    run: runId(run), installation: installationId(device.deviceId), offer: offerPayload(), home: { access: 'writer' },
    wait: 86_400_000n, retry: { delays: [], failures: false }, ...work,
  }, BigInt(clock.now().getTime()));
  return `${run}.1`;
}

/** Sends messages of a device and gives the outcome of each. */
export async function say(harness: AppHarness, device: PairedDevice, ...messages: readonly Envelope[]): Promise<readonly string[]> {
  const response = await harness.request('/byok/messages', {
    method: 'POST', headers: { ...device.authorization, 'content-type': 'application/json' }, body: JSON.stringify({ messages }),
  });
  if (response.status !== 200) throw new Error(`the messages failed: HTTP ${response.status}`);
  const { outcomes } = await response.json() as MessagesSendResponse;
  return outcomes!.map(({ outcome, reason }) => (reason === undefined ? outcome : `${outcome}: ${reason}`));
}

export const claimOf = (device: PairedDevice, taskId: string): Envelope =>
  createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId });

export const startedOf = (taskId: string): Envelope => createEnvelope('task.started', {}, { taskId });

type PayloadOf<T extends Envelope['type']> = Extract<Envelope, { type: T }>['payload'];

export const completeOf = (taskId: string, more: Partial<PayloadOf<'task.complete'>> = {}) => createEnvelope('task.complete', {
  executor: { id: 'pi' }, summary: 'done', sessionRef: 'test-session', agentRef: TEST_AGENT_REF, ...more,
} as PayloadOf<'task.complete'>, { taskId });

export const failOf = (taskId: string, more: Partial<PayloadOf<'task.fail'>> = {}) => createEnvelope('task.fail', {
  executor: { id: 'pi' }, reason: 'failed', retryable: false, agentRef: TEST_AGENT_REF, ...more,
} as PayloadOf<'task.fail'>, { taskId });

/** The time of a harness, as the methods of `Runs` take it. */
export const nowOf = ({ clock }: Pick<AppHarness, 'clock'>): bigint => BigInt(clock.now().getTime());

/** Like {@link submitRun}, and the device has started the work. */
export async function runningRun(harness: AppHarness, device: PairedDevice, run: string, work: Partial<Work> = {}): Promise<AttemptId> {
  const task = attemptId(await submitRun(harness, device, run, work));
  const claim = claimOf(device, task);
  const agentRef = work.offer?.agentRef ?? TEST_AGENT_REF;
  const outcomes = await say(harness, device, { ...claim, payload: { ...claim.payload, agentRef } } as Envelope, startedOf(task));
  if (outcomes.some((outcome) => outcome !== 'accepted')) throw new Error(`the run did not start: ${outcomes.join(', ')}`);
  return task;
}

/** Records what the device can do. Every offer needs the home of an agent. */
export async function grant({ stores }: Pick<SqliteApp, 'stores'>, { tenant, deviceId }: PairedDevice, ...capabilities: readonly string[]): Promise<void> {
  await stores.devices.recordCapabilities(tenant, { deviceId, capabilities: ['agent-home-contract', ...capabilities], harnesses: TEST_HARNESSES });
}

export const EGRESS_CAPABILITIES = ['agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'agent-message-egress'];

/** Work whose agent owes the user a message of at most 64 bytes. */
export const MESSAGE_WORK = {
  offer: {
    ...offerPayload(),
    egressPolicy: {
      policyRevision: 'policy',
      activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
      reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4_096, maxPendingBytesPerTenant: 8_192 },
      transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
    },
    messageEgress: { mode: 'required', contract: 'reply.v1', contentType: 'text/plain', maxBytes: 64 },
  },
  messageContext: { destinationBinding: 'conversation' },
} satisfies Partial<Work>;

export const messageOf = (taskId: string, body = 'hello', more: Partial<AgentMessagePublishPlainPayload> = {}) => createEnvelope('agent.message.publish', {
  agentRef: TEST_AGENT_REF, sessionRef: 'test-session', contract: 'reply.v1', messageId: '10000000-0000-4000-8000-000000000099', cursor: 1,
  contentType: 'text/plain', body, byteCount: Buffer.byteLength(body), contentHash: `sha256:${'a'.repeat(64)}`, ...more,
}, { taskId });

export const draftOf = (taskId: string, text: string, offset = 0, revision = 1, agentRef: AgentRef = TEST_AGENT_REF) =>
  createEnvelope('agent.message.draft', { agentRef, revision, offset, text }, { taskId });

/** The messages that wait for a device after a position. */
export async function polled(harness: AppHarness, device: PairedDevice, cursor = 0): Promise<readonly Envelope[]> {
  const { status, body } = await harness.json(`/byok/events?cursor=${cursor}`, { headers: device.authorization });
  if (status !== 200) throw new Error(`the poll failed: HTTP ${status}`);
  return decodeEventsPage(body).events;
}

/** Adds the Agent-home capability to the device's recorded capabilities, which every offer needs. */
export async function grantAgentHome(harness: Pick<SqliteApp, 'stores'>, tenant: TenantId, deviceId: string): Promise<void> {
  const device = await harness.stores.devices.get(tenant, deviceId);
  const current = device?.capabilities ?? [];
  if (current.includes('agent-home-contract')) return;
  await harness.stores.devices.recordCapabilities(tenant, {
    deviceId, capabilities: [...current, 'agent-home-contract'], harnesses: device?.harnesses ?? TEST_HARNESSES,
  });
}

/** An events page whose entries were each decoded on their own, as the daemon does (#386). */
export type DecodedEventsPage = Omit<EventsPollResponse, 'events'> & { readonly events: Envelope[] };

/**
 * Decode a `GET /byok/events` body: the page with `EventsPollResponseSchema`,
 * each entry with `parseMessage`. An entry must decode to exactly its wire
 * value, so a field the decoder would strip still fails the suite instead of
 * disappearing before a byte-level assertion sees it.
 */
export function decodeEventsPage(body: unknown): DecodedEventsPage {
  const page = EventsPollResponseSchema.parse(body);
  const events = page.events.map((entry, index) => {
    const envelope = parseMessage(entry);
    if (!isDeepStrictEqual(envelope, entry)) throw new Error(`events page entry ${index} does not decode to its wire value`);
    return envelope;
  });
  return { ...page, events };
}
