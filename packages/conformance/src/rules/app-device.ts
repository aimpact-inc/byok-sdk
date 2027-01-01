/** A device and a Host for the tests of `app-rules.ts`. Test data only. */
import { type AttemptId, type InstallationId, type TenantId } from '@byok-sdk/kernel';
import type { AgentMessageConsumers, App, AppOptions, Follower, Runs, Work } from '@byok-sdk/host';
import type { CloudStores, CoreStores, RunStore } from '@byok-sdk/store';
import type { createMutableClock } from '@byok-sdk/store/internal';
import {
  type Envelope,
  type HostOfferPlainPayload,
  type MessageType,
  type TaskOfferSealedPayload,
  createEnvelope,
} from '@byok-sdk/wire';
import { expect } from 'vitest';

/** What one process of a Host opens. */
export interface AppProcess {
  readonly store: RunStore;
  readonly cloud: CloudStores;
  readonly core: CoreStores;
  readonly proofReceiptAuthority: AppOptions['proofReceiptRetention']['authority'];
  close(): Promise<void>;
}

export interface AppDatabase {
  readonly clock: ReturnType<typeof createMutableClock>;
  open(): Promise<AppProcess>;
  /** Everything in the database as text. No process has it open. */
  dump(): Promise<string>;
  dispose(): Promise<void>;
}

export const PRODUCT = 'product';
export const AGENT = { agentId: 'agent', profileRevision: 'revision' };
export const DAY = 86_400_000;
export const KEEP = BigInt(7 * DAY);
export const NO_RETRY = { delays: [], failures: false };
const HARNESS = { id: 'codex', capabilities: { selectionModes: ['device-default' as const], effort: false } };
export const CAPABILITIES = [
  'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session',
  'agent-home-readers', 'sealed-content-v2', 'agent-memory-selection',
];

export const OFFER: HostOfferPlainPayload = {
  instruction: 'private instruction',
  target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } },
  agentRef: AGENT,
  session: { mode: 'fresh' },
  egressPolicy: {
    policyRevision: 'policy',
    activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
    reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4_096, maxPendingBytesPerTenant: 8_192 },
    transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
  },
};

const base64Url = (bytes: number): string => Buffer.alloc(bytes).toString('base64url');

export const PADDED = 294_912;

/** Sealed content above the inline limit travels as a blob. The Host opens neither. */
export function sealed<Category extends 'task-input' | 'task-output' | 'agent-message'>(category: Category, blobHash?: string) {
  const paddedLength = blobHash === undefined ? 256 : PADDED;
  return {
    v: 2 as const,
    suite: 'byok-sealed-v1.hkdf-sha256.aes-256-gcm' as const,
    category,
    scope: { id: 'scope', epoch: 1, keyId: base64Url(16) },
    chainHead: { seq: 1, hash: `sha256:${'c'.repeat(64)}` },
    sender: base64Url(32),
    salt: base64Url(32),
    nonce: base64Url(12),
    paddedLength,
    contentMac: `hmac-sha256:${'d'.repeat(64)}`,
    sig: base64Url(64),
    ...(blobHash === undefined
      ? { ciphertext: base64Url(paddedLength + 16) }
      : { ciphertextRef: { blobId: 'blob', contentHash: blobHash, size: paddedLength + 16, contentType: 'application/octet-stream' } }),
  };
}

const SEALED_INPUT = { scopeId: 'scope', epoch: 1, categories: ['task-input' as const] };
export const SEALED_TASK = { scopeId: 'scope', epoch: 1, categories: ['task-input' as const, 'task-output' as const] };

export function sealedOffer(blobHash?: string, sealing: typeof SEALED_INPUT | typeof SEALED_TASK = SEALED_INPUT): TaskOfferSealedPayload {
  const { instruction: _, ...terms } = OFFER;
  return { ...terms, sealing, sealed: sealed('task-input', blobHash) } as TaskOfferSealedPayload;
}

export interface Poll {
  readonly status: number;
  readonly body: { readonly events: readonly Envelope[]; readonly cursor: number; readonly error?: string };
  readonly text: string;
}

export interface Host extends AppProcess {
  readonly app: App;
  readonly runs: Runs;
}

export class Device {
  constructor(readonly tenant: TenantId, readonly id: InstallationId, readonly token: string) {}

  request(host: Host, path: string, init: RequestInit = {}): Promise<Response> {
    return Promise.resolve(host.app.fetch(new Request(`http://host.test${path}`, {
      ...init, headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
    })));
  }

  async poll(host: Host, query = '', signal?: AbortSignal): Promise<Poll> {
    const response = await this.request(host, `/byok/events${query}`, signal === undefined ? {} : { signal });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as Poll['body'], text };
  }

  async say(host: Host, ...messages: readonly Envelope[]) {
    const response = await this.request(host, '/byok/messages', { method: 'POST', body: JSON.stringify({ messages }) });
    expect(response.status).toBe(200);
    const body = await response.json() as { outcomes: { outcome: string; reason?: string }[] };
    return body.outcomes.map(({ outcome, reason }) => (reason === undefined ? outcome : `${outcome}: ${reason}`));
  }

  greet(host: Host, capabilities: readonly string[] = CAPABILITIES) {
    return this.say(host, createEnvelope('conn.hello', {
      protocolVersions: [10], capabilities: [...capabilities], deviceId: this.id, productId: PRODUCT, harnesses: [HARNESS],
    }));
  }
}

export function about<T extends MessageType>(type: T, attempt: AttemptId | string, payload: Parameters<typeof createEnvelope<T>>[1]): Envelope {
  return createEnvelope(type, payload, { taskId: attempt } as never) as Envelope;
}

export const EXECUTOR = { id: 'codex' };
export const claim = (device: Device, attempt: string): Envelope => about('task.claim', attempt, {
  deviceId: device.id, executor: EXECUTOR, agentRef: AGENT, capabilities: { steer: true },
});
export const started = (attempt: string): Envelope => about('task.started', attempt, {});
export const complete = (attempt: string, summary = 'private result'): Envelope => about('task.complete', attempt, {
  executor: EXECUTOR, summary, sessionRef: 'session', agentRef: AGENT,
});
export const fail = (attempt: string, reason = 'private failure'): Envelope => about('task.fail', attempt, {
  executor: EXECUTOR, reason, retryable: true, agentRef: AGENT,
});

/** What the cases of the messages need of the suite. */
export interface Stage {
  readonly host: Host;
  readonly clock: AppDatabase['clock'];
  now(): bigint;
  at(): string;
  /** A new process of the Host over the same database. Nothing of the old one is left. */
  restart(options?: Opened): Promise<void>;
  pair(tenant: TenantId, machine?: { readonly machineId: string; readonly expectedDeviceDigest: string | null }, isGreeting?: boolean): Promise<Device>;
  submit(device: Device, run: string, more?: Partial<Work>): Promise<unknown>;
  conclusion(device: Device, run: string): Promise<unknown>;
  offered(poll: Poll): readonly string[];
  commitBlob(tenant: TenantId, digit: string): Promise<{ readonly hash: string; references(): Promise<number | undefined> }>;
  dump(): Promise<string>;
  /** The rows of a tenant in a dump that have text of a user or a device. */
  privateRows(text: string, tenant: TenantId): readonly string[];
}

export interface Opened extends Partial<AppOptions> {
  readonly follower?: Follower;
  readonly agentMessage?: AgentMessageConsumers;
  /** Changes what this process sees of its store. */
  readonly wrap?: (store: RunStore) => RunStore;
}
