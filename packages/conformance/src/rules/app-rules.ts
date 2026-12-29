/** A Host from a request to its result, over a real database: `Runs` for the product, `App` for the device. */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  type AttemptId,
  type InstallationId,
  type Run,
  type TenantId,
  attemptId,
  contentHash,
  installationId,
  lane,
  runConclusion,
  runId,
  tenantId,
} from '@byok-sdk/kernel';
import {
  App,
  type AppOptions,
  type Follower,
  Runs,
  type Work,
  createHmacTokenSigner,
  createWebCrypto,
} from '@byok-sdk/host';
import {
  type CloudStores,
  type CoreStores,
  JoinRefusedError,
  RunIdReusedError,
  type RunStore,
  StoreNotRegisteredError,
  type createMutableClock,
} from '@byok-sdk/store';
import {
  type Envelope,
  type HostOfferPlainPayload,
  type MessageType,
  type TaskOfferSealedPayload,
  createEnvelope,
} from '@byok-sdk/wire';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** What one process of a Host opens. */
export interface AppProcess {
  readonly store: RunStore;
  readonly cloud: CloudStores;
  readonly objects: CoreStores['objects'];
  close(): Promise<void>;
}

export interface AppDatabase {
  readonly clock: ReturnType<typeof createMutableClock>;
  open(): Promise<AppProcess>;
  /** Everything in the database as text. No process has it open. */
  dump(): Promise<string>;
  dispose(): Promise<void>;
}

const PRODUCT = 'product';
const AGENT = { agentId: 'agent', profileRevision: 'revision' };
const DAY = 86_400_000;
const KEEP = BigInt(7 * DAY);
const NO_RETRY = { delays: [], failures: false };
const HARNESS = { id: 'codex', capabilities: { selectionModes: ['device-default' as const], effort: false } };
const COMMIT = 'agent-memory-commit-on-success';
const CAPABILITIES = [
  'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session',
  'agent-home-readers', 'sealed-content-v2', 'agent-memory-selection',
];

const OFFER: HostOfferPlainPayload = {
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

/** Sealed input above the inline limit travels as a blob. The Host opens neither. */
function sealedOffer(blobHash?: string): TaskOfferSealedPayload {
  const paddedLength = blobHash === undefined ? 256 : 294_912;
  const { instruction: _, ...terms } = OFFER;
  return {
    ...terms,
    sealing: { scopeId: 'scope', epoch: 1, categories: ['task-input'] },
    sealed: {
      v: 2,
      suite: 'byok-sealed-v1.hkdf-sha256.aes-256-gcm',
      category: 'task-input',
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
    },
  } as TaskOfferSealedPayload;
}

interface Poll {
  readonly status: number;
  readonly body: { readonly events: readonly Envelope[]; readonly cursor: number; readonly error?: string };
  readonly text: string;
}

interface Host extends AppProcess {
  readonly app: App;
  readonly runs: Runs;
}

class Device {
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
      protocolVersions: [9], capabilities: [...capabilities], deviceId: this.id, productId: PRODUCT, harnesses: [HARNESS],
    }));
  }
}

function about<T extends MessageType>(type: T, attempt: AttemptId | string, payload: Parameters<typeof createEnvelope<T>>[1]): Envelope {
  return createEnvelope(type, payload, { taskId: attempt } as never) as Envelope;
}

const EXECUTOR = { id: 'codex' };
const claim = (device: Device, attempt: string) => about('task.claim', attempt, {
  deviceId: device.id, executor: EXECUTOR, agentRef: AGENT, capabilities: { steer: true },
});
const started = (attempt: string) => about('task.started', attempt, {});
const complete = (attempt: string, summary = 'private result') => about('task.complete', attempt, {
  executor: EXECUTOR, summary, sessionRef: 'session', agentRef: AGENT,
});
const fail = (attempt: string, reason = 'private failure') => about('task.fail', attempt, {
  executor: EXECUTOR, reason, retryable: true, agentRef: AGENT,
});

export function runAppConformance(name: string, create: () => Promise<AppDatabase>, options: { readonly sharesDatabase: boolean }): void {
  describe(`Host [${name}]`, () => {
    let database: AppDatabase;
    let host: Host;
    const secret = crypto.getRandomValues(new Uint8Array(32));

    async function open(more: Partial<AppOptions> & { readonly follower?: Follower } = {}): Promise<Host> {
      const process = await database.open();
      const { follower, ...appOptions } = more;
      const runs = new Runs(process.store, { devices: process.cloud.devices, ...(follower === undefined ? {} : { follower }) });
      const app = new App({
        runs, stores: process.cloud, crypto: createWebCrypto(), clock: database.clock,
        tokenSigner: createHmacTokenSigner(secret, database.clock), accessTokenTtlSeconds: 1_000 * 86_400, longPollHoldMs: 0, ...appOptions,
      });
      return { ...process, app, runs };
    }

    /** A new process of the Host over the same database. Nothing of the old one is left. */
    async function restart(...more: Parameters<typeof open>): Promise<void> {
      await host.close();
      host = await open(...more);
    }

    async function pair(tenant: TenantId): Promise<Device> {
      const { code } = await host.app.createPairingCode(tenant, { productId: PRODUCT });
      const jwk = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
      const response = await host.app.fetch(new Request('http://host.test/byok/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairingCode: code, deviceName: 'Device', devicePublicKey: jwk.x, expectedDeviceDigest: null }),
      }));
      expect(response.status).toBe(200);
      const { deviceId, accessToken } = await response.json() as { deviceId: string; accessToken: string };
      const device = new Device(tenant, installationId(deviceId), accessToken);
      expect(await device.greet(host)).toEqual(['accepted']);
      return device;
    }

    const now = () => BigInt(database.clock.now().getTime());
    const at = () => database.clock.now().toISOString();
    const work = (device: Device, run: string, more: Partial<Work> = {}): Work => ({
      run: runId(run), installation: device.id, offer: OFFER, home: { access: 'writer' }, wait: BigInt(DAY), retry: NO_RETRY, ...more,
    });
    const submit = (device: Device, run: string, more?: Partial<Work>) => host.runs.submit(device.tenant, work(device, run, more), now());
    const conclusion = async (device: Device, run: string) =>
      runConclusion(await host.runs.get(device.tenant, runId(run)) as Run);
    const offered = (poll: Poll) => poll.body.events.map(({ type, task_id }) => `${type} ${task_id}`);

    beforeAll(async () => {
      database = await create();
      host = await open();
    }, 60_000);

    afterAll(async () => {
      await host.close();
      await database.dispose();
    });

    it('carries one request to its result, with a new process after every commit, and then forgets the content', async () => {
      const device = await pair(tenantId('app-path'));
      const offeredAt = at();
      expect(await submit(device, 'path', { offer: { ...OFFER, target: { lane: 'auto' } } })).toBe('committed');
      await restart();

      const first = await device.poll(host);
      expect(first.body).toMatchObject({ cursor: 1, events: [{ type: 'task.offer', task_id: 'path.1', seq: 1, ts: offeredAt }] });
      expect(first.body.events[0]!.payload).toEqual({ ...OFFER, target: { lane: 'auto' } });
      database.clock.advance(1_000);
      expect((await device.poll(host)).text).toBe(first.text);

      expect(await device.say(host, claim(device, 'path.1'))).toEqual(['accepted']);
      const claimedAt = at();
      await restart();
      expect(await device.say(host, claim(device, 'path.1'), started('path.1'))).toEqual(['duplicate', 'accepted']);
      await restart();
      database.clock.advance(1_000);
      const done = complete('path.1');
      expect(await device.say(host, done)).toEqual(['accepted']);
      const terminalAt = at();
      await restart();
      expect(await device.say(host, done, complete('path.1', 'another result'))).toEqual(['duplicate', 'rejected: state_conflict']);

      const attempt = attemptId('path.1');
      expect(await conclusion(device, 'path')).toMatchObject({ kind: 'completed' });
      expect(await host.runs.terminal(device.tenant, attempt)).toEqual({ envelope: done, recordedAt: terminalAt });
      expect(await host.runs.facts(device.tenant, attempt)).toEqual({ offeredAt, claimedAt, terminalAt, capabilities: { steer: true } });
      expect((await device.poll(host, '?cursor=1')).body).toMatchObject({ events: [], cursor: 1 });

      // The period starts at the end of the run.
      database.clock.advance(7 * DAY - 1);
      expect(await host.runs.clean(KEEP, now())).toEqual({ next: null, failed: [] });
      expect(await host.runs.offer(device.tenant, attempt)).not.toBeNull();
      database.clock.advance(1);
      expect(await host.runs.clean(KEEP, now())).toEqual({ next: null, failed: [] });
      expect(await host.runs.offer(device.tenant, attempt)).toBeNull();
      expect(await host.runs.terminal(device.tenant, attempt)).toBeNull();
      expect((await device.poll(host)).body).toMatchObject({ events: [], cursor: 0 });
      expect(await device.say(host, claim(device, 'path.1'), done, complete('path.1', 'another result')))
        .toEqual(['rejected: state_conflict', 'duplicate', 'rejected: state_conflict']);
      expect(await submit(device, 'path', { offer: { ...OFFER, target: { lane: 'auto' } } })).toBe('replayed');
    });

    it('leaves no text of a request, a result, a failure or a cancellation in the database after clean', async () => {
      const device = await pair(tenantId('app-clean'));
      await submit(device, 'clean-done');
      await device.say(host, claim(device, 'clean-done.1'), complete('clean-done.1'));
      await submit(device, 'clean-failed');
      await device.say(host, claim(device, 'clean-failed.1'), fail('clean-failed.1'));
      await submit(device, 'clean-cancelled');
      await host.runs.cancel(device.tenant, runId('clean-cancelled'), 'private cancellation', now());
      await device.say(host, about('task.cancelled', 'clean-cancelled.1', { reason: 'private stop', agentRef: AGENT }));
      expect(await conclusion(device, 'clean-failed')).toEqual({ kind: 'failed', reason: 'private failure' });
      expect(await conclusion(device, 'clean-cancelled')).toEqual({ kind: 'cancelled', reason: 'private cancellation' });
      await submit(device, 'clean-open', { offer: { ...OFFER, instruction: 'open work' }, wait: BigInt(30 * DAY) });
      const dump = async () => {
        await host.close();
        const text = await database.dump();
        host = await open();
        return text;
      };
      expect(await dump()).toContain('private ');

      database.clock.advance(7 * DAY);
      expect((await host.runs.clean(KEEP, now())).failed).toEqual([]);
      const text = await dump();
      expect(text.split('\n').filter((row) => row.includes('private '))).toEqual([]);
      expect(text).toContain('open work');
      expect(offered(await device.poll(host))).toEqual(['task.offer clean-open.1']);
    });

    it('offers the same request again after a failure that can pass', async () => {
      const device = await pair(tenantId('app-retry'));
      await submit(device, 'retry', { retry: { delays: [5_000n], failures: true } });
      const first = await device.poll(host);
      await device.say(host, claim(device, 'retry.1'), fail('retry.1'));
      expect(await host.runs.nextWake()).toBe(now() + 5_000n);
      expect((await device.poll(host, '?cursor=1')).body.events).toEqual([]);

      database.clock.advance(5_000);
      await restart();
      expect(await host.runs.advance(now())).toEqual([]);
      const second = await device.poll(host, '?cursor=1');
      expect(offered(second)).toEqual(['task.offer retry.2']);
      expect(second.body.events[0]!.payload).toEqual(first.body.events[0]!.payload);
      expect(second.body.events[0]!.id).not.toBe(first.body.events[0]!.id);
      expect(await host.runs.facts(device.tenant, attemptId('retry.2'))).toEqual({ offeredAt: at() });
      await device.say(host, claim(device, 'retry.2'), complete('retry.2'));
      expect(await conclusion(device, 'retry')).toMatchObject({ kind: 'completed' });
    });

    it('withholds a cancelled offer, and finds the message behind a page of them', async () => {
      const device = await pair(tenantId('app-cancel'));
      const readers = ['a', 'b', 'c'].map((key) => `cancel-${key}`);
      for (const run of readers) {
        await submit(device, run, { home: { access: 'reader', lane: lane(run) } });
      }
      await submit(device, 'cancel-live');
      // Before the cancellations are stored: three offers of cancelled work, then the live one, then three cancels.
      for (const run of readers) await host.runs.cancel(device.tenant, runId(run), 'not needed', now());
      await restart({ eventsPageLimit: 2 });
      const live = await device.poll(host);
      expect(offered(live)).toEqual(['task.offer cancel-live.1']);
      expect(live.body.cursor).toBe(4);
      const cancels = await device.poll(host, '?cursor=0&afterSeq=4');
      expect(offered(cancels)).toEqual(['task.cancel cancel-a.1', 'task.cancel cancel-b.1']);
      expect(cancels.body.events[0]!.payload).toEqual({ reason: 'not needed' });
      expect((await device.poll(host, '?cursor=0&afterSeq=4')).text).toBe(cancels.text);

      expect(await device.say(host, claim(device, 'cancel-a.1'))).toEqual(['rejected: state_conflict']);
      expect(await device.say(host, about('task.cancelled', 'cancel-a.1', { agentRef: AGENT }))).toEqual(['accepted']);
      expect(await conclusion(device, 'cancel-a')).toEqual({ kind: 'cancelled', reason: 'not needed' });
    });

    it('takes a repeated submission as what it meant, whatever the device advertises by now', async () => {
      const device = await pair(tenantId('app-repeat'));
      await device.greet(host, [...CAPABILITIES, COMMIT]);
      const conditional = { offer: { ...OFFER, agentMemory: 'read-write' as const, agentMemoryCommit: 'on-success-if-advertised' as const } };
      expect(await submit(device, 'repeat', conditional)).toBe('committed');
      expect((await device.poll(host)).body.events[0]!.payload).toMatchObject({ agentMemoryCommit: 'on-success' });
      await device.greet(host, []);
      expect(await submit(device, 'repeat', conditional)).toBe('replayed');
      await expect(submit(device, 'repeat', { offer: { ...conditional.offer, instruction: 'other' } })).rejects.toBeInstanceOf(RunIdReusedError);
      await expect(submit(device, 'repeat-new')).rejects.toMatchObject({ code: 'agent_capability_missing' });
      expect(await host.runs.get(device.tenant, runId('repeat-new'))).toBeNull();
      await expect(submit(new Device(device.tenant, installationId('nobody'), ''), 'repeat-nobody')).rejects.toBeInstanceOf(StoreNotRegisteredError);
    });

    it('refuses a retry of input that is sealed for one attempt, and holds the blob of a sealed offer', async () => {
      const device = await pair(tenantId('app-sealed'));
      const retry = { delays: [1_000n], failures: false };
      await expect(submit(device, 'sealed', { offer: sealedOffer(), retry })).rejects.toMatchObject({ code: 'coordination_input_invalid' });
      await submit(device, 'sealed', { offer: sealedOffer() });
      const first = await device.poll(host);
      expect(first.body.events[0]!.payload).toEqual(sealedOffer());
      expect((await device.poll(host)).text).toBe(first.text);
      await device.say(host, claim(device, 'sealed.1'), complete('sealed.1'));

      const hash = contentHash(`sha256:${'b'.repeat(64)}`);
      const byteSize = 294_928n;
      await expect(submit(device, 'sealed-blob', { offer: sealedOffer(hash) })).rejects.toMatchObject({ code: 'object_not_here' });
      await host.objects.putManifest(device.tenant, { hash, byteSize });
      await host.objects.commit(device.tenant, { hash, observedByteSize: byteSize });
      await submit(device, 'sealed-blob', { offer: sealedOffer(hash) });
      const references = async () => (await host.objects.get(device.tenant, hash))?.refCount;
      expect(await references()).toBe(1);
      await device.say(host, claim(device, 'sealed-blob.1'), complete('sealed-blob.1'));
      expect(await references()).toBe(1);
      database.clock.advance(7 * DAY);
      await host.runs.clean(KEEP, now());
      expect(await references()).toBe(0);
    });

    it('commits what a join and a follower add with the step, and nothing after a refusal', async () => {
      const followed: string[] = [];
      await restart({
        follower: {
          follow: ({ step, said, change }) => {
            followed.push(`${step.kind} ${said?.type ?? '-'}`);
            return change.attempt?.phase.phase === 'settled'
              ? { rows: [{ area: 'product', key: `end-${change.attempt.id}`, expected: null, body: '{}' }] }
              : {};
          },
        },
      });
      const device = await pair(tenantId('app-join'));
      const refused = host.runs.apply(device.tenant, { kind: 'submit', work: work(device, 'joined') }, now(), () => {
        throw new JoinRefusedError('later');
      });
      await expect(refused).rejects.toMatchObject({ code: 'join_refused', refusal: 'later' });
      expect(await host.runs.get(device.tenant, runId('joined'))).toBeNull();

      await host.runs.apply(device.tenant, { kind: 'submit', work: work(device, 'joined') }, now(), () => ({
        rows: [{ area: 'product', key: 'joined', expected: null, body: '{"turn":1}' }],
        work: [work(device, 'chained', { home: { access: 'reader', lane: lane('other') } })],
      }));
      expect((await host.store.loadRow(device.tenant, 'product', 'joined'))?.value).toBe('{"turn":1}');
      expect(offered(await device.poll(host))).toEqual(['task.offer joined.1', 'task.offer chained.1']);
      expect(await host.runs.facts(device.tenant, attemptId('chained.1'))).toEqual({ offeredAt: at() });
      await device.say(host, claim(device, 'joined.1'), complete('joined.1'));
      expect(await host.store.loadRow(device.tenant, 'product', 'end-joined.1')).not.toBeNull();
      expect(followed).toEqual(['submit -', 'report task.claim', 'report task.complete']);
      await restart();
    });

    it('answers a device only about its own work', async () => {
      const tenant = tenantId('app-own');
      const [device, other, stranger] = [await pair(tenant), await pair(tenant), await pair(tenantId('app-own-other'))];
      await submit(device, 'own');
      expect(offered(await other.poll(host))).toEqual([]);
      for (const outsider of [other, stranger]) {
        expect(await outsider.say(host, claim(outsider, 'own.1'), complete('own.1'))).toEqual(['rejected: not_permitted', 'rejected: not_permitted']);
      }
      const claimed = claim(device, 'own.1') as Extract<Envelope, { type: 'task.claim' }>;
      const with_ = (payload: Partial<typeof claimed.payload>) => ({ ...claimed, id: randomUUID(), payload: { ...claimed.payload, ...payload } });
      expect(await device.say(
        host,
        complete('own.1'),
        about('task.progress', 'own.1', { seq: 1, events: [] }),
        with_({ deviceId: other.id }),
        with_({ agentRef: { ...AGENT, profileRevision: 'older' } }),
        with_({ executor: { id: 'claude' } }),
        about('task.claim', 'no-such-task', claimed.payload),
        { ...claimed, task_id: 'nul\0byte' },
        createEnvelope('task.offer', (await host.runs.offer(tenant, attemptId('own.1')))!, { taskId: 'own.1', seq: 1 }),
      )).toEqual([
        'rejected: not_permitted', 'rejected: not_permitted', 'rejected: not_permitted', 'rejected: not_permitted',
        'rejected: not_permitted', 'rejected: not_permitted', 'rejected: payload_invalid', 'rejected: unsupported',
      ]);
      expect(await device.say(host, claimed, about('task.progress', 'own.1', { seq: 1, events: [] }))).toEqual(['accepted', 'accepted']);
    });

    it('checks the position of a poll', async () => {
      const device = await pair(tenantId('app-position'));
      await submit(device, 'position');
      const answers = [];
      for (const query of ['?cursor=x', '?cursor=-1', '?cursor=1&afterSeq=0', '?cursor=0&afterSeq=4097', '?cursor=2', '?cursor=1&afterSeq=2']) {
        const { status, body } = await device.poll(host, query);
        answers.push(`${status} ${body.error}`);
      }
      expect(answers).toEqual([
        '400 invalid cursor', '400 invalid cursor', '400 invalid read-ahead offset', '400 invalid read-ahead offset',
        '409 cursor exceeds delivered watermark', '409 read offset exceeds delivered watermark',
      ]);
      expect((await new Device(device.tenant, device.id, 'forged').poll(host)).status).toBe(401);
      await host.cloud.devices.revoke(device.tenant, device.id);
      expect((await device.poll(host)).status).toBe(401);
    });

    it('holds a poll until there is a message', async () => {
      await restart({ longPollHoldMs: 5_000 });
      const device = await pair(tenantId('app-hold'));
      const held = device.poll(host);
      const from = performance.now();
      await submit(device, 'hold');
      expect(offered(await held)).toEqual(['task.offer hold.1']);
      expect(performance.now() - from).toBeLessThan(4_000);

      const gone = new AbortController();
      const waiting = device.poll(host, '?cursor=1', gone.signal);
      gone.abort();
      expect((await waiting).body.events).toEqual([]);
    });

    it.runIf(options.sharesDatabase)('finds what another process wrote while it holds a poll', async () => {
      await restart({ longPollHoldMs: 5_000, rereadMs: 50 });
      const device = await pair(tenantId('app-processes'));
      const held = device.poll(host);
      const other = await open();
      await other.runs.submit(device.tenant, work(device, 'elsewhere'), now());
      expect(offered(await held)).toEqual(['task.offer elsewhere.1']);
      const revoked = device.poll(host, '?cursor=1');
      await other.cloud.devices.revoke(device.tenant, device.id);
      expect((await revoked).status).toBe(401);
      await other.close();
    });
  });
}
